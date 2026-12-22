import { useEffect } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, ExternalLink, FolderOpen, RefreshCw, X } from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { buildWorkspaceTerminalRequest } from "../pipeline-start";
import { projectAgentPrefs } from "../project-agents";
import { isProjectMainKeyFor } from "../quick-chat";
import { useAppStore } from "../store";
import type { WorkspaceDto } from "../types";
import {
  dismissMesaKickoffStatusCard,
  toggleMesaKickoffStatusCard,
  useMesaKickoffStatusCards,
  type MesaKickoffStatusCardItem,
} from "../kickoff-status-cards";
import type { StepKickoffController } from "../use-step-kickoff";
import KickoffConfirmDialog from "./KickoffConfirmDialog";
import {
  NoticeBar,
  compactPrimaryActionClass,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

async function enterKickoffConversation(card: MesaKickoffStatusCardItem): Promise<void> {
  const st = useAppStore.getState();
  const hit = st.terminalRunInputs.find(
    (r) =>
      (card.reuseKey && r.reuseKey === card.reuseKey) ||
      (r.cwd && samePath(r.cwd, card.worktreePath, IS_WINDOWS)),
  );
  if (hit) {
    st.setFocusTabReq(hit.tabId);
    st.setPage("terminal");
    return;
  }
  const rawWs = await invoke<WorkspaceDto[] | null>("list_workspaces").catch(() => null);
  const ws = (Array.isArray(rawWs) ? rawWs : []).find((w) =>
    samePath(w.worktreePath, card.worktreePath, IS_WINDOWS),
  );
  if (ws) {
    const req = await buildWorkspaceTerminalRequest(ws);
    useAppStore.getState().setPendingTerminal(req);
    useAppStore.getState().setPage("terminal");
    return;
  }
  st.setPendingTerminal({
    cwd: card.worktreePath,
    extraEnv: {},
    title: card.stepName,
    reuseKey: card.reuseKey,
  });
  st.setPage("terminal");
}

/**
 * 科研步骤共用开工宿主（T09，验收 A20、A21）：
 * - 项目页（ProjectGroup）、主对话 S04「直接开始」、右栏任务书「开工」三条入口共用；
 * - 统一承载 S07 原地开工方式选择、TASK.md 写入失败定位恢复条（「打开工作区目录」+「重试补写」）与 KickoffConfirmDialog 门槛弹层。
 */
export default function KickoffHost({
  controller,
  compact = false,
}: {
  controller: StepKickoffController;
  /** 右栏窄面板内渲染紧凑样式 */
  compact?: boolean;
}) {
  const {
    s07State,
    dialogState,
    activeDialogCfg,
    activeDialogProject,
    taskWriteFailure,
    kickoffError,
    startingIndex,
  } = controller;

  const dialogStep =
    dialogState && activeDialogCfg ? (activeDialogCfg.steps[dialogState.index] ?? null) : null;

  const dialogNode =
    dialogState && activeDialogCfg && dialogStep ? (
      <KickoffConfirmDialog
        projectPath={controller.projectPath}
        step={dialogStep}
        cfg={activeDialogCfg}
        taskBindings={activeDialogProject?.taskBindings ?? null}
        defaultPresets={activeDialogProject?.defaultPresets ?? null}
        {...(activeDialogProject ? projectAgentPrefs(activeDialogProject) : {})}
        originCardId={dialogState.originCardId}
        busy={startingIndex !== null}
        onCancel={controller.closeDialog}
        onConfirm={controller.confirmDialogKickoff}
        onCfgChange={controller.onCfgChange}
        unsavedUpstream={controller.unsavedUpstream}
        onOpenUpstreamReview={controller.openUpstreamReview}
        mode={dialogState.mode}
        existingWorkspace={dialogState.existingWorkspace}
      />
    ) : null;

  const portalTarget = typeof document !== "undefined" ? document.body : null;

  return (
    <>
      {taskWriteFailure && (
        <div
          data-kickoff-task-write-error="1"
          role="alert"
          className={`rounded-lg border border-err-border bg-err-bg/35 ${
            compact ? "p-2 text-micro" : "px-3.5 py-2.5 text-xs"
          } text-err-text`}
        >
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 flex-1 break-words leading-5">{taskWriteFailure.message}</p>
            <button
              type="button"
              aria-label="关闭开工错误提示"
              onClick={controller.dismissFailure}
              className="shrink-0 rounded p-0.5 text-err-text/80 hover:bg-err-bg/50 hover:text-err-text"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
          <p className="mt-1 break-all font-mono text-micro text-l3">
            工作区路径：{taskWriteFailure.workspace.worktreePath}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={startingIndex !== null}
              onClick={() => void controller.retryTaskMdRepair()}
              className={compact ? compactPrimaryActionClass : primaryActionClass}
            >
              <RefreshCw size={11} className="mr-1" aria-hidden="true" />
              {startingIndex !== null ? "补写中…" : "重试补写"}
            </button>
            <button
              type="button"
              onClick={controller.openFailedWorkspaceFolder}
              className={secondaryActionClass}
            >
              <FolderOpen size={12} className="mr-1" aria-hidden="true" />
              打开工作区目录
            </button>
          </div>
        </div>
      )}

      {!taskWriteFailure && kickoffError && (
        <NoticeBar tone="err" onDismiss={controller.dismissFailure}>
          {kickoffError}
        </NoticeBar>
      )}

      {s07State && (
        <section
          data-s07-kickoff-choice="1"
          aria-label={`选择「${s07State.step.name}」的开工方式`}
          className={`rounded-xl border border-hairline bg-canvas/85 ${
            compact ? "p-2.5 space-y-2" : "px-3.5 py-3 space-y-2.5"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <span className={`${compact ? "text-micro" : "text-xs"} font-medium text-l1`}>
                选择「{s07State.step.name}」的执行方式
              </span>
              <span className="ml-2 text-micro text-l3">下一步可按需切换模型与权限</span>
            </div>
            <button
              type="button"
              disabled={s07State.loading}
              onClick={controller.closeS07}
              className={quietActionClass}
            >
              关闭
            </button>
          </div>

          <div className="space-y-1.5">
            {s07State.options
              .filter((opt) => opt.id !== "later")
              .map((opt) => (
                <div
                  key={opt.id}
                  className={`flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3 py-2 ${
                    opt.recommended
                      ? "border-cta-bd/60 bg-cta/[0.06]"
                      : "border-hairline bg-inset/40"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    {opt.recommended && (
                      <span className="mr-1.5 inline-block rounded-full bg-cta-pill px-1.5 py-0.5 text-micro font-medium text-cta-pill-text">
                        推荐
                      </span>
                    )}
                    {opt.description && (
                      <span className="break-words text-micro leading-4 text-l3">
                        {opt.description}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    data-s07-option={opt.id}
                    disabled={s07State.loading || startingIndex !== null}
                    onClick={() => void controller.selectS07Option(opt.id)}
                    className={opt.recommended ? compactPrimaryActionClass : secondaryActionClass}
                  >
                    {s07State.loading ? "准备中…" : opt.label}
                  </button>
                </div>
              ))}
          </div>

          {s07State.options.some((opt) => opt.id === "later") && (
            <div className="flex justify-end">
              <button
                type="button"
                disabled={s07State.loading}
                onClick={() => void controller.selectS07Option("later")}
                className={secondaryActionClass}
              >
                稍后
              </button>
            </div>
          )}
        </section>
      )}

      {dialogNode && (portalTarget ? createPortal(dialogNode, portalTarget) : dialogNode)}
    </>
  );
}

/**
 * 主对话时间线上方的 Mesa 开工状态卡（T09 §07.6）：
 * - 纯界面状态卡，带明确 `Mesa` 系统标识，绝不写入 CLI 会话文件、不伪装为模型回答；
 * - 支持折叠与关闭，点「进入对话」直接切换到后台已打开的任务会话标签。
 */
export function ResearchKickoffStatusCards({
  cwd,
  tabId = null,
  reuseKey = null,
  onActiveChange,
}: {
  cwd?: string | null;
  tabId?: string | null;
  reuseKey?: string | null;
  onActiveChange?: (active: boolean) => void;
}) {
  const storeReuseKey = useAppStore((s) =>
    tabId ? (s.terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null,
  );
  const effectiveReuseKey = reuseKey ?? storeReuseKey;
  const isMainChat = Boolean(
    cwd &&
      effectiveReuseKey &&
      effectiveReuseKey.startsWith("project-main:") &&
      isProjectMainKeyFor(effectiveReuseKey, cwd, IS_WINDOWS),
  );
  const cards = useMesaKickoffStatusCards(isMainChat ? cwd : null);

  useEffect(() => {
    onActiveChange?.(cards.length > 0);
  }, [onActiveChange, cards.length]);

  useEffect(() => {
    return () => {
      onActiveChange?.(false);
    };
  }, [onActiveChange]);

  if (!isMainChat || !cwd || cards.length === 0) return null;

  return (
    <div
      data-mesa-kickoff-status-list="1"
      className="relative z-10 shrink-0 px-4 pt-2.5"
    >
      <div className="ccode-chat-column mx-auto w-full space-y-2">
        {cards.map((card) => {
          const headline =
            card.kind === "resumed"
              ? `「${card.stepName}」已在原任务对话继续`
              : `「${card.stepName}」已在新对话开始`;
          return (
            <section
              key={card.id}
              data-mesa-kickoff-status-card="1"
              role="status"
              aria-label={headline}
              className="rounded-xl border border-hairline ccode-well px-3.5 py-2.5 text-xs text-l2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    aria-expanded={!card.collapsed}
                    aria-label={card.collapsed ? "展开状态卡" : "折叠状态卡"}
                    onClick={() => toggleMesaKickoffStatusCard(cwd, card.id)}
                    className="inline-flex shrink-0 items-center text-l3 hover:text-l1"
                  >
                    {card.collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  </button>
                  <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 text-micro font-medium text-l3">
                    Mesa
                  </span>
                  <span className="truncate font-medium text-l1">{headline}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void enterKickoffConversation(card)}
                    className={compactPrimaryActionClass}
                  >
                    进入对话
                    <ExternalLink size={11} className="ml-1" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="收起此条状态提示"
                    onClick={() => dismissMesaKickoffStatusCard(cwd, card.id)}
                    className="rounded p-1 text-l4 hover:bg-hover hover:text-l2"
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
              {!card.collapsed && (
                <p className="mt-1.5 break-all pl-6 font-mono text-micro text-l3">
                  执行位置：{card.worktreePath}
                </p>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
