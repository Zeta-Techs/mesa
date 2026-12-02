import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowLeft,
  ArrowUp,
  Check,
  FileText,
  FolderTree,
  Info,
  PanelRightClose,
  PanelRightOpen,
  X,
} from "lucide-react";
import { absTime, relTime } from "../rel-time";
import {
  formatThreadCost,
  type GroupThreadDetailDto,
  type GroupThreadStepDto,
} from "../project-group";
import { confirmDialog } from "./ConfirmDialog";
import { toast } from "../toast";
import RunCaret from "./RunCaret";
import GroupActionLine, { type GroupActionHandlers } from "./GroupActionLine";
import ProjectFilePreview from "./ProjectFilePreview";
import {
  compactPrimaryActionClass,
  ghostActionClass,
  iconActionClass,
  LoadingRows,
} from "./PageFrame";

function absUnderRoot(root: string, relOrAbs: string): string {
  const trimmed = relOrAbs.trim();
  if (/^([a-zA-Z]:[\\/]|\/)/.test(trimmed)) return trimmed;
  const cleanRoot = root.replace(/[\\/]+$/, "");
  const cleanRel = trimmed.replace(/^\.\/+/, "").replace(/^\/+/, "");
  const sep = cleanRoot.includes("\\") && !cleanRoot.includes("/") ? "\\" : "/";
  return `${cleanRoot}${sep}${cleanRel}`;
}

function stepStatusTone(status: GroupThreadStepDto["status"]): string {
  switch (status) {
    case "done":
      return "text-ok-text";
    case "review":
    case "confirm":
      return "text-warn-text font-medium";
    case "failed":
      return "text-err-text font-medium";
    case "working":
    case "active":
      return "text-l1";
    default:
      return "text-l4";
  }
}

/**
 * 线程详情页（主区打开 + 方案 D 右栏「基础信息 / 文件」，方案 A）：
 * - 全页仅在当前处于「等你审」的那一行放 1 枚主 CTA「去评审」，底栏不重复放主 CTA；
 * - 负责人开口气泡紧跟 Mesa 核对动作行，话与事实并排；
 * - 底部可围绕这件事直接问项目助手，右侧放轻量幽灵钮「停掉这件事」。
 */
export default function GroupThreadPage({
  projectRoot,
  threadId,
  refreshToken,
  onBack,
  onOpenReview,
  onOpenStep,
  onAskAssistant,
  onClosed,
}: {
  projectRoot: string;
  threadId: string;
  refreshToken: number;
  onBack: () => void;
  onOpenReview: (workspaceId: string) => void;
  onOpenStep: (stepN: number) => void;
  onAskAssistant: (question: string, focusTitle: string, focusDetail: string) => void;
  onClosed: () => void;
}) {
  const [detail, setDetail] = useState<GroupThreadDetailDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<"info" | "file">("info");
  const [previewRelPath, setPreviewRelPath] = useState<string | null>(null);
  const [askDraft, setAskDraft] = useState("");
  const [stopping, setStopping] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await invoke<GroupThreadDetailDto>("project_group_thread", {
        projectRoot,
        threadId,
      });
      setDetail(data);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, [projectRoot, threadId]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  function openFileInRightPane(relPath: string) {
    setPreviewRelPath(relPath);
    setRightTab("file");
    setRightOpen(true);
  }

  async function handleStopThread() {
    if (!detail) return;
    const isRework = detail.summary.source === "rework";
    const ok = await confirmDialog(
      isRework
        ? `停掉「${detail.summary.title}」的后续自动跟进？\n\n已开的轮不受影响，不会删任何文件；线程会收进「已收起」。`
        : `将「${detail.summary.title}」标记为已收起？\n\n不会打断已开的对话，随时可在已收起列表里翻看。`,
      { danger: true, confirmText: "停掉这件事" },
    );
    if (!ok) return;
    setStopping(true);
    try {
      await invoke("project_group_close", {
        projectRoot,
        threadId,
        stopChain: isRework,
      });
      toast("已停掉并收起这条线程", "info");
      onClosed();
    } catch (reason) {
      toast(`停掉失败：${String(reason)}`, "error");
    } finally {
      setStopping(false);
    }
  }

  function handleAskSubmit(e: React.FormEvent) {
    e.preventDefault();
    const q = askDraft.trim();
    if (!q || !detail) return;
    const stepSummary = detail.summary.steps
      .map((s) => `${s.shortName}（${s.statusLabel}）`)
      .join(" → ");
    setAskDraft("");
    onAskAssistant(
      q,
      `线程「${detail.summary.title}」`,
      `来源：${detail.summary.sourceLabel}；状态：${detail.summary.statusLabel}；链路：${stepSummary}；原因：${detail.summary.reason}`,
    );
  }

  const actionHandlers: GroupActionHandlers = {
    onOpenFile: openFileInRightPane,
    onOpenStep,
    onOpenReview,
  };

  if (loading && !detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-4">
        <button type="button" onClick={onBack} className={`${ghostActionClass} self-start`}>
          <ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
          返回项目群
        </button>
        <div className="mt-4">
          <LoadingRows />
        </div>
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        <button type="button" onClick={onBack} className={`${ghostActionClass} self-start`}>
          <ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
          返回项目群
        </button>
        <p className="text-sm text-err-text">{error ?? "加载线程失败"}</p>
      </div>
    );
  }

  const { summary } = detail;
  const costText = formatThreadCost(summary.costUsd, summary.mixedRound);
  // 全页至多 1 枚主 CTA「去评审」：只给第一个处于 review 且有工作区 id 的步骤
  const primaryReviewIdx = summary.steps.findIndex(
    (s) => s.status === "review" && Boolean(s.workspaceId),
  );

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden" data-group-thread-page={summary.id}>
      {/* 主列：返回栏 + 步骤链 + 时间线 + 底部提问/停掉 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* 顶栏 */}
        <header className="flex shrink-0 items-center gap-2 border-b border-hairline px-4 py-2.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
            项目群
          </button>
          <span className="text-l4">/</span>
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-l1" title={summary.title}>
            {summary.title}
          </h2>
          <span className="shrink-0 rounded-md bg-inset px-2 py-0.5 text-micro text-l3">
            {summary.sourceLabel}
          </span>
          <span
            className={`shrink-0 text-xs ${
              summary.status === "review"
                ? "font-medium text-warn-text"
                : summary.status === "done"
                  ? "text-ok-text"
                  : summary.status === "failed"
                    ? "text-err-text"
                    : "text-l3"
            }`}
          >
            {summary.statusLabel}
          </span>
          {!rightOpen && (
            <button
              type="button"
              onClick={() => setRightOpen(true)}
              aria-label="展开基础信息"
              title="展开基础信息"
              className={iconActionClass}
            >
              <PanelRightOpen size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </header>

        {/* 主滚动区 */}
        <div className="min-h-0 flex-1 space-y-5 overflow-auto px-5 py-4">
          {/* 链路步骤表 */}
          <section aria-label="这件事牵动的步骤" className="ccode-well rounded-xl p-3">
            <ul className="space-y-2">
              {summary.steps.map((step, idx) => {
                const isPrimaryReview = idx === primaryReviewIdx;
                return (
                  <li
                    key={`${step.stepName}-${idx}`}
                    className="flex flex-wrap items-center gap-2 rounded-lg bg-canvas/60 px-3 py-2 text-xs"
                  >
                    <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-hairline bg-inset text-micro font-medium text-l1">
                      {step.avatar}
                    </span>
                    <span className="font-medium text-l1">{step.shortName}</span>
                    {step.connectionLabel && (
                      <span className="truncate text-micro text-l4">{step.connectionLabel}</span>
                    )}
                    <span className="ml-auto flex items-center gap-2">
                      {step.savedAt && (
                        <span className="font-mono text-micro tabular-nums text-l4" title={absTime(step.savedAt)}>
                          保存于 {relTime(step.savedAt)}
                        </span>
                      )}
                      {!step.savedAt && step.startedAt && (
                        <span className="font-mono text-micro tabular-nums text-l4" title={absTime(step.startedAt)}>
                          开始于 {relTime(step.startedAt)}
                        </span>
                      )}
                      {(step.status === "working" || step.status === "active") && (
                        <RunCaret state="working" />
                      )}
                      {step.status === "done" && (
                        <Check size={12} strokeWidth={2.2} className="text-ok-text" aria-hidden="true" />
                      )}
                      <span className={`text-xs ${stepStatusTone(step.status)}`}>
                        {step.statusLabel}
                      </span>
                      {step.queueReason && (
                        <span className="text-micro text-l4">（{step.queueReason}）</span>
                      )}
                      {isPrimaryReview && step.workspaceId ? (
                        <button
                          type="button"
                          onClick={() => onOpenReview(step.workspaceId!)}
                          className={compactPrimaryActionClass}
                        >
                          去评审
                        </button>
                      ) : step.stepN ? (
                        <button
                          type="button"
                          onClick={() => onOpenStep(step.stepN!)}
                          className="rounded-md px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                        >
                          看步骤
                        </button>
                      ) : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 时间线：负责人开口气泡与 Mesa 核对动作行并排 */}
          <section aria-label="进展与核对记录" className="space-y-3">
            {detail.timeline.map((item) => {
              if (item.kind === "owner_reply") {
                return (
                  <article key={item.id} className="space-y-1.5" data-owner-reply>
                    <div className="flex items-center gap-2 text-xs">
                      <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-hairline bg-inset text-micro font-medium text-l1">
                        {item.actorAvatar ?? item.actorName.slice(0, 1)}
                      </span>
                      <span className="font-medium text-l1">{item.actorName}</span>
                      {item.modelLabel && (
                        <span className="text-micro text-l4">{item.modelLabel}</span>
                      )}
                      {item.at && (
                        <span className="font-mono text-micro tabular-nums text-l4" title={absTime(item.at)}>
                          {relTime(item.at)}
                        </span>
                      )}
                    </div>
                    <div className="ccode-well ml-7 rounded-xl px-3.5 py-2.5 text-sm leading-6 text-l1 whitespace-pre-wrap break-words">
                      {item.text}
                    </div>
                  </article>
                );
              }
              if (item.kind === "assistant_note") {
                return (
                  <article key={item.id} className="space-y-1">
                    <div className="flex items-center gap-2 text-xs text-l3">
                      <span className="h-[3px] w-2.5 shrink-0 rounded-sm bg-mesa-amber" aria-hidden="true" />
                      <span>{item.actorName}</span>
                      {item.at && (
                        <span className="font-mono text-micro tabular-nums text-l4" title={absTime(item.at)}>
                          {relTime(item.at)}
                        </span>
                      )}
                    </div>
                    <p className="pl-4 text-sm leading-6 text-l1 whitespace-pre-wrap break-words">
                      {item.text}
                    </p>
                  </article>
                );
              }
              return (
                <div key={item.id} className="py-0.5">
                  <GroupActionLine item={item} handlers={actionHandlers} />
                </div>
              );
            })}
          </section>
        </div>

        {/* 底栏：问项目助手 + 轻量幽灵钮「停掉这件事」（无重复主 CTA） */}
        <footer className="flex shrink-0 items-center gap-2 border-t border-hairline px-4 py-2.5">
          <form
            onSubmit={handleAskSubmit}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-hairline bg-inset px-3 py-1.5 focus-within:border-l4"
          >
            <input
              type="text"
              value={askDraft}
              onChange={(e) => setAskDraft(e.target.value)}
              placeholder="围绕这件事问项目助手…"
              aria-label="围绕这件事问项目助手"
              className="min-w-0 flex-1 bg-transparent text-sm text-l1 outline-none placeholder:text-l4"
            />
            <button
              type="submit"
              disabled={!askDraft.trim()}
              aria-label="发送"
              className="ccode-send-block"
              data-state={askDraft.trim() ? "ready" : "empty"}
            >
              <ArrowUp size={13} strokeWidth={2.4} aria-hidden="true" className="ccode-send-arrow" />
            </button>
          </form>
          {summary.canStop && (
            <button
              type="button"
              disabled={stopping}
              onClick={() => void handleStopThread()}
              className={`${ghostActionClass} shrink-0 hover:text-err-text`}
            >
              停掉这件事
            </button>
          )}
        </footer>
      </div>

      {/* 右栏：基础信息 + 文件预览（同方案 D） */}
      {rightOpen && (
        <aside
          aria-label="线程基础信息与文件"
          className="flex h-full w-[310px] shrink-0 flex-col border-l border-hairline bg-canvas"
        >
          <div className="flex h-9 shrink-0 items-center gap-1 border-b border-hairline px-2">
            <div role="tablist" className="flex min-w-0 flex-1 items-center gap-1">
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === "info"}
                onClick={() => setRightTab("info")}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors ${
                  rightTab === "info"
                    ? "border border-hairline bg-raised font-medium text-l1"
                    : "text-l3 hover:bg-hover hover:text-l1"
                }`}
              >
                <Info size={13} strokeWidth={1.8} aria-hidden="true" />
                基础信息
              </button>
              {previewRelPath && (
                <div
                  className={`inline-flex h-7 max-w-[140px] items-center rounded-md text-xs transition-colors ${
                    rightTab === "file"
                      ? "border border-hairline bg-raised font-medium text-l1"
                      : "text-l3 hover:bg-hover hover:text-l1"
                  }`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rightTab === "file"}
                    onClick={() => setRightTab("file")}
                    className="inline-flex h-full min-w-0 items-center gap-1.5 pl-2 pr-1"
                    title={previewRelPath}
                  >
                    <FolderTree size={13} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">文件</span>
                  </button>
                  <button
                    type="button"
                    aria-label="关闭文件预览"
                    onClick={() => {
                      setPreviewRelPath(null);
                      setRightTab("info");
                    }}
                    className="mr-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-l4 hover:bg-hover hover:text-l1"
                  >
                    <X size={11} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => setRightOpen(false)}
              aria-label="收起右栏"
              title="收起右栏"
              className={`${iconActionClass} shrink-0`}
            >
              <PanelRightClose size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>

          {rightTab === "file" && previewRelPath ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="border-b border-hairline bg-inset/50 px-3 py-1.5 font-mono text-micro text-l2 truncate">
                {previewRelPath}
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <ProjectFilePreview
                  key={previewRelPath}
                  path={absUnderRoot(projectRoot, previewRelPath)}
                  root={projectRoot}
                  hideFileName
                />
              </div>
            </div>
          ) : (
            <div className="min-h-0 flex-1 space-y-4 overflow-auto px-3.5 py-3 text-xs">
              <dl className="space-y-2">
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="text-l4">状态</dt>
                  <dd className="text-l1">{summary.statusLabel}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="text-l4">发起</dt>
                  <dd className="text-l2">{summary.initiator}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="text-l4">依据</dt>
                  <dd className="text-l2">{summary.authBasis}</dd>
                </div>
                {summary.createdAt && (
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="text-l4">发起时间</dt>
                    <dd className="font-mono text-micro tabular-nums text-l2" title={absTime(summary.createdAt)}>
                      {absTime(summary.createdAt)}
                    </dd>
                  </div>
                )}
                {summary.updatedAt && (
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="text-l4">最近更新</dt>
                    <dd className="font-mono text-micro tabular-nums text-l2" title={absTime(summary.updatedAt)}>
                      {relTime(summary.updatedAt)}
                    </dd>
                  </div>
                )}
                {detail.durationLabel && (
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="text-l4">用时</dt>
                    <dd className="tabular-nums text-l2">{detail.durationLabel}</dd>
                  </div>
                )}
                {costText && (
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="text-l4">花费</dt>
                    <dd className="font-mono tabular-nums text-l2">{costText}</dd>
                  </div>
                )}
              </dl>

              {detail.topics.length > 0 && (
                <div className="border-t border-hairline pt-3">
                  <h3 className="mb-1.5 text-micro font-medium text-l3">要补 / 要做的事项</h3>
                  <ul className="space-y-1 text-l2">
                    {detail.topics.map((t, i) => (
                      <li key={i} className="leading-5">
                        · {t}
                      </li>
                    ))}
                  </ul>
                  {summary.reason && (
                    <p className="mt-2 text-micro leading-5 text-l3">原因：{summary.reason}</p>
                  )}
                  {detail.clues && (
                    <p className="mt-1 text-micro leading-5 text-l3">线索：{detail.clues}</p>
                  )}
                </div>
              )}

              {detail.relatedFiles.length > 0 && (
                <div className="border-t border-hairline pt-3">
                  <h3 className="mb-1.5 text-micro font-medium text-l3">
                    相关文件 · {detail.relatedFiles.length}
                  </h3>
                  <ul className="space-y-1">
                    {detail.relatedFiles.map((file) => (
                      <li key={file}>
                        <button
                          type="button"
                          onClick={() => openFileInRightPane(file)}
                          className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left font-mono text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                          title={file}
                        >
                          <FileText size={12} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{file}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
