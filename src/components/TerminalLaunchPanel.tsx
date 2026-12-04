import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  FolderOpen,
  Play,
  SendHorizontal,
  SquareTerminal,
  X,
} from "lucide-react";
import { AGENTS, type ProjectDto } from "../types";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import { readCombos, type LaunchCombo } from "../launch-combos";
import { nextPermissionTier, rememberChatPermission } from "../chat-permission";
import { resolveChatCwd, starterContextFor } from "../chat-empty-start";
import { cwdChipLabel, welcomeCwdShown } from "../terminal-welcome";
import ChatModelMenu from "./ChatModelMenu";
import ChatPermissionBadge, {
  confirmPermissionChoice,
  type PermissionTier,
} from "./ChatPermissionBadge";
import ChatProjectPicker, { type DirPick } from "./ChatProjectPicker";
import ChatBranchPicker from "./ChatBranchPicker";
import ChatQuotaRing from "./ChatQuotaRing";
import { AgentMark } from "./RelayPicker";
import ComposerAura, { disableComposerEffectWithToast, useComposerMeterPreview } from "./ComposerAura";
import { FULL_ACCESS_SURGE_MS } from "../composer-aura";
import { useAppStore } from "../store";
import type { LaunchPickState, NativePermissionMode } from "../pages/TerminalPage";

export interface TerminalLaunchPanelProps {
  /** 面板可见且处于当前焦点（用于自动聚焦输入框） */
  activeFocus: boolean;
  /** 是否在进程退出后浮于终端回滚区之上 */
  exited: boolean;
  exitBadge?: { label: string; toneClass: string; title: string } | null;
  onDismissExited?: () => void;
  restored: boolean;
  resuming: boolean;
  customRuntimeId?: string | null;
  customRuntimeLabel?: string | null;
  readOnly: boolean;
  cwd: string;
  homeDir: string;
  projects: ProjectDto[];
  recentRepos: readonly { path: string; name?: string; lastActive?: string | null }[];
  cwdIssue: string | null;
  cwdChecking: boolean;
  onChooseCwd: () => void;
  onReturnHome: () => void;
  onRecheckCwd: () => void;
  onPickDir: (pick: DirPick) => void;
  onNewProject: () => void;
  launchPick: LaunchPickState;
  agentProfilesCount: number;
  profileSlotMissing: boolean;
  profileIds: Set<string>;
  onGoProfiles: () => void;
  onPickAgent: (id: string) => void;
  onPickProfile: (id: string) => void;
  onPickModel: (model: string) => void;
  onPickEffort: (level: string) => void;
  onPickPermission: (permission: "discuss" | "write_tree", mode?: NativePermissionMode | null) => void;
  onPickCombo: (combo: LaunchCombo) => void;
  promptText: string;
  onPromptChange: (value: string) => void;
  launching: boolean;
  onLaunch: () => void;
  onOpenShell: () => void;
  insertMenu?: ReactNode;
  hasWorkspacePorts?: boolean;
  modelWarning?: string | null;
  error?: string | null;
  notice?: string | null;
}

/**
 * 终端模式未启动时的居中启动与配置面板（2026-11-30）：
 * 取代顶部拥挤的五段启动条 + 孤立的中央「现在运行」卡，复用聊天层的模型菜单（Agent · 连接 · 模型 · 思考 + 最近搭配）、
 * 权限菜单与项目选择器，并直接提供首条指令输入框——输入首句按 Enter 立即启动终端并发送，留空按 ⌘/Ctrl+Enter 或点按钮直接进交互终端。
 */
export default function TerminalLaunchPanel({
  activeFocus,
  exited,
  exitBadge = null,
  onDismissExited,
  restored,
  resuming,
  customRuntimeId = null,
  customRuntimeLabel = null,
  readOnly,
  cwd,
  homeDir,
  projects,
  recentRepos,
  cwdIssue,
  cwdChecking,
  onChooseCwd,
  onReturnHome,
  onRecheckCwd,
  onPickDir,
  onNewProject,
  launchPick,
  agentProfilesCount,
  profileSlotMissing,
  profileIds,
  onGoProfiles,
  onPickAgent,
  onPickProfile,
  onPickModel,
  onPickEffort,
  onPickPermission,
  onPickCombo,
  promptText,
  onPromptChange,
  launching,
  onLaunch,
  onOpenShell,
  insertMenu = null,
  hasWorkspacePorts = false,
  modelWarning = null,
  error = null,
  notice = null,
}: TerminalLaunchPanelProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imeRef = useRef(createImeLock());
  useEffect(() => () => imeRef.current.dispose(), []);
  const [toneFlash, setToneFlash] = useState(false);
  const toneFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (toneFlashTimerRef.current !== null) clearTimeout(toneFlashTimerRef.current);
    },
    [],
  );
  const composerEffectOn = useAppStore((s) => s.settings?.composerEffect ?? true);
  const {
    preview: composerMeterPreview,
    showPreview: showComposerMeter,
    clearPreview: clearComposerMeter,
  } = useComposerMeterPreview();

  const agentLabel =
    AGENTS.find((a) => a.id === launchPick.agentId)?.label ?? launchPick.agentId;
  const isResumeMode = Boolean((restored || resuming) && !customRuntimeId);
  const canEditAgentAndDir = Boolean(launchPick.editable && !customRuntimeId && !exited);
  const showPromptBox = !customRuntimeId && agentProfilesCount > 0;
  const hasPrompt = promptText.trim().length > 0;
  const canLaunch =
    !launching &&
    !cwdChecking &&
    (Boolean(customRuntimeId) || (Boolean(launchPick.profileId) && !profileSlotMissing));

  const [resolvedGitRepo, setResolvedGitRepo] = useState<string | null>(null);
  const projectDisplayCwd = (canEditAgentAndDir || customRuntimeId) && resolvedGitRepo ? resolvedGitRepo : cwd;
  const resolvedCwd = resolveChatCwd(projectDisplayCwd, homeDir);
  const workContext = useMemo(
    () => starterContextFor(resolvedCwd, projects, IS_WINDOWS),
    [resolvedCwd, projects],
  );
  const cwdLabel = useMemo(
    () =>
      cwdChipLabel({
        cwd: projectDisplayCwd,
        home: homeDir,
        projectPaths: projects.map((p) => p.path),
        recentRepos: recentRepos.map((r) => ({ path: r.path, name: r.name ?? "" })),
        isWindows: IS_WINDOWS,
      }),
    [projectDisplayCwd, homeDir, projects, recentRepos],
  );
  const combos = useMemo(
    () =>
      canEditAgentAndDir && resolvedCwd
        ? readCombos(resolvedCwd, IS_WINDOWS).filter((c) => profileIds.has(c.profileId))
        : [],
    [canEditAgentAndDir, resolvedCwd, profileIds, launchPick.agentId, launchPick.profileId],
  );

  const effectiveTier: PermissionTier | null =
    launchPick.permission === "discuss"
      ? "discuss"
      : (launchPick.permissionMode ?? launchPick.permissionNote?.tier ?? null);

  // 自动增高输入框：始终保持左右贴底单排，文本在中列自然长高（与 ChatComposer 同一节奏）
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const h = Math.min(176, Math.max(34, el.scrollHeight));
    el.style.height = `${h}px`;
  }, [promptText, showPromptBox]);

  // 刚切到终端新对话时把光标交给输入框，直接开打或按快捷键启动
  useEffect(() => {
    if (!activeFocus || !showPromptBox || exited) return;
    const id = requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [activeFocus, showPromptBox, exited]);

  function handlePermission(
    permission: "discuss" | "write_tree",
    mode?: NativePermissionMode | null,
    chosen?: PermissionTier,
  ) {
    onPickPermission(permission, mode ?? null);
    if (launchPick.rememberPermission) {
      rememberChatPermission(
        launchPick.profileId,
        permission,
        chosen === "discuss" ? null : (chosen ?? mode),
      );
    }
    if ((chosen ?? mode) === "full") {
      if (toneFlashTimerRef.current !== null) clearTimeout(toneFlashTimerRef.current);
      setToneFlash(true);
      toneFlashTimerRef.current = setTimeout(() => {
        toneFlashTimerRef.current = null;
        setToneFlash(false);
      }, FULL_ACCESS_SURGE_MS);
    }
  }

  async function cyclePermission() {
    if (customRuntimeId || readOnly) return;
    const next = nextPermissionTier(effectiveTier, (id) =>
      id === "discuss" ? launchPick.readonlySupported : launchPick.permissionModes.includes(id),
    );
    if (!next) return;
    if (
      next === "full" &&
      !(await confirmPermissionChoice(agentLabel, "full", false, launchPick.rememberPermission))
    ) {
      return;
    }
    handlePermission(next === "discuss" ? "discuss" : "write_tree", next === "discuss" ? null : next, next);
  }

  // 恢复/续接模式下让 ChatModelMenu 锁定 Agent、保留配置/模型/思考切换
  const menuPick: LaunchPickState = useMemo(
    () =>
      !canEditAgentAndDir && !customRuntimeId
        ? { ...launchPick, resumePick: true }
        : launchPick,
    [canEditAgentAndDir, customRuntimeId, launchPick],
  );

  const shortcutHint = IS_MAC ? "⌘ + Enter" : "Ctrl + Enter";
  const ctaLabel = launching
    ? "启动中…"
    : hasPrompt
      ? isResumeMode || exited
        ? "接回发送"
        : "发送"
      : restored && !customRuntimeId
        ? "恢复"
        : resuming && !customRuntimeId
          ? "继续"
          : exited
            ? "重开"
            : "启动";
  const ctaTitle = hasPrompt
    ? isResumeMode || exited
      ? "在终端接回会话并发送（Enter）"
      : "启动终端并发送（Enter）"
    : restored && !customRuntimeId
      ? `恢复上次任务（${shortcutHint}）`
      : resuming && !customRuntimeId
        ? `直接进入终端继续对话（${shortcutHint}）`
        : exited
          ? `重新启动终端（${shortcutHint}）`
          : `直接进入交互终端（${shortcutHint}）`;

  const statusLine = error
    ? { text: error, cls: "text-err-text" }
    : modelWarning
      ? { text: modelWarning, cls: "text-warn-text" }
      : notice
        ? { text: notice, cls: "text-l3" }
        : null;

  // 底下终端有字（进程退出后留着的画面、重启后回放的上次画面）时面板要自带底，不然字从面板里透出来叠在一起
  // （2026-12-04 用户截图：恢复态面板浮在回放的确认页上）；空画布时保持无框居中
  const overCanvas = exited || restored;

  return (
    <div
      className={`pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-6 ${
        overCanvas ? "py-6" : "pb-[10vh] pt-6"
      }`}
    >
      <div
        className={`pointer-events-auto flex w-full max-w-[42rem] flex-col ${
          overCanvas
            ? "ccode-float-surface rounded-2xl border border-field p-4 shadow-lg"
            : ""
        }`}
      >
        {/* 顶行身份 + 快捷动作：简洁克制，只交代当前谁在终端里准备启动 */}
        <div className="mb-2.5 flex items-center justify-between gap-2 px-1">
          <div className="flex min-w-0 items-center gap-2">
            {customRuntimeId ? (
              <SquareTerminal size={15} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
            ) : (
              <AgentMark agentId={launchPick.agentId} className="text-base" />
            )}
            <span className="truncate text-sm font-medium text-l1">
              {customRuntimeId ? (customRuntimeLabel || "自定义运行时") : agentLabel}
            </span>
            <span className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3">
              终端
            </span>
            {exited && exitBadge && (
              <span
                className={`shrink-0 text-xs ${exitBadge.toneClass}`}
                title={exitBadge.title}
              >
                进程{exitBadge.label}
              </span>
            )}
            {hasWorkspacePorts && (
              <span className="hidden shrink-0 text-micro text-l4 sm:inline">
                工作区 · 端口段已注入
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onOpenShell}
              title="在当前目录直接打开普通终端（Shell）"
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <SquareTerminal size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>打开 Shell</span>
            </button>
            {exited && onDismissExited && (
              <button
                type="button"
                onClick={onDismissExited}
                title="收起面板，查看终端输出"
                aria-label="收起启动面板"
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
              >
                <X size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* 目录不可用告警：内联修复动作，不打断其它配置 */}
        {cwdIssue && (
          <div className="ccode-well mb-2.5 rounded-xl border border-field px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <span className="font-medium text-warn-text">工作目录不可用</span>
                <span className="ml-2 truncate font-mono text-micro text-l3" title={cwdIssue}>
                  {cwdIssue}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={onChooseCwd}
                  disabled={cwdChecking}
                  className="rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro text-cta-text disabled:opacity-50"
                >
                  选择新目录
                </button>
                <button
                  type="button"
                  onClick={onReturnHome}
                  disabled={cwdChecking}
                  className="rounded-md border border-field bg-inset px-2.5 py-1 text-micro text-l2 hover:bg-hover disabled:opacity-50"
                >
                  回到主目录
                </button>
                <button
                  type="button"
                  onClick={onRecheckCwd}
                  disabled={cwdChecking}
                  className="rounded-md px-2 py-1 text-micro text-l3 hover:bg-hover disabled:opacity-50"
                >
                  {cwdChecking ? "检查中…" : "重新检查"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 主启动输入卡：复用聊天输入框同款外壳、光学刻度尺特效、单行紧凑布局（.ccode-composer-row）与权限边框语气 */}
        <ComposerAura
          enabled={composerEffectOn}
          tone={
            !customRuntimeId && (effectiveTier === "discuss" || effectiveTier === "full")
              ? effectiveTier
              : null
          }
          toneFlash={toneFlash}
          typingText={promptText}
          meterPreview={composerMeterPreview}
          onDisable={disableComposerEffectWithToast}
        >
        <div
          data-tone={
            !customRuntimeId && (effectiveTier === "discuss" || effectiveTier === "full")
              ? effectiveTier
              : undefined
          }
          data-tone-flash={toneFlash || undefined}
          data-aura={composerEffectOn ? "on" : "off"}
          className="ccode-composer-box relative overflow-visible rounded-xl border border-composer-edge bg-composer transition-colors focus-within:border-l4"
        >
          {customRuntimeId ? (
            <div className="relative flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="text-sm text-l1">
                  {restored ? "自定义运行时不支持恢复，点击将重新启动" : "准备在终端中启动自定义运行时"}
                </div>
                <div className="mt-0.5 truncate font-mono text-xs text-l3" title={cwd}>
                  {welcomeCwdShown(cwd, homeDir, IS_WINDOWS)}
                </div>
              </div>
              <button
                type="button"
                onClick={onLaunch}
                disabled={!canLaunch}
                title={ctaTitle}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-cta-bd bg-cta px-3 text-xs font-medium text-cta-text hover:brightness-110 disabled:cursor-default disabled:opacity-50"
              >
                <Play size={11} strokeWidth={2.2} aria-hidden="true" />
                <span>{ctaLabel}</span>
              </button>
            </div>
          ) : agentProfilesCount === 0 ? (
            <div className="relative flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-l1">{agentLabel} 还没有可用连接</div>
                <div className="mt-0.5 text-xs text-l3">
                  去连接页添加一条，或点右下角菜单切换其他 Agent
                </div>
              </div>
              <button
                type="button"
                onClick={onGoProfiles}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-cta-bd bg-cta px-3 text-xs font-medium text-cta-text hover:brightness-110"
              >
                去连接页
              </button>
            </div>
          ) : (
            <div className="ccode-composer-row relative px-2 py-1.5">
              <span data-slot="add" className="flex h-[34px] min-w-0 shrink-0 items-center">
                {insertMenu}
              </span>
              <div data-slot="text" className="relative min-w-0">
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={promptText}
                  disabled={launching}
                  onChange={(e) => onPromptChange(e.target.value)}
                  onCompositionStart={imeRef.current.onCompositionStart}
                  onCompositionEnd={imeRef.current.onCompositionEnd}
                  onKeyDown={(e) => {
                    if (imeRef.current.blocksKey(e)) {
                      return;
                    }
                    if (e.key === "Tab" && e.shiftKey) {
                      e.preventDefault();
                      void cyclePermission();
                      return;
                    }
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      if (canLaunch) onLaunch();
                      return;
                    }
                    if (e.key === "Enter" && !e.shiftKey && hasPrompt) {
                      e.preventDefault();
                      if (canLaunch) onLaunch();
                    }
                  }}
                  placeholder={
                    isResumeMode || exited
                      ? "接着说点什么，或直接接回终端…"
                      : "说点什么启动终端，或直接进入…"
                  }
                  aria-label="终端启动首条指令（可选）"
                  className="block w-full resize-none bg-transparent px-1.5 py-[6px] text-sm leading-[22px] text-l1 outline-none placeholder:text-l4 disabled:opacity-60"
                />
              </div>
              <div data-slot="send" className="flex h-[34px] shrink-0 items-center">
                <button
                  type="button"
                  onClick={onLaunch}
                  disabled={!canLaunch}
                  title={ctaTitle}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-cta-bd bg-cta px-2.5 text-xs font-medium text-cta-text transition-opacity hover:brightness-110 disabled:cursor-default disabled:opacity-50"
                >
                  {hasPrompt ? (
                    <SendHorizontal size={12} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <Play size={11} strokeWidth={2.2} aria-hidden="true" />
                  )}
                  <span>{ctaLabel}</span>
                </button>
              </div>
            </div>
          )}
        </div>
        </ComposerAura>

        {/* 控制底栏：与聊天层完全同一套 权限 · 项目 | 余量 · 模型(Agent/连接/思考) */}
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-1 pt-2">
          <div className="flex min-w-0 items-center gap-1">
            {!customRuntimeId && !readOnly && (
              <ChatPermissionBadge
                agentLabel={agentLabel}
                agentId={launchPick.agentId}
                context={workContext}
                cycleHint={showPromptBox}
                permission={launchPick.permission}
                mode={launchPick.permissionMode}
                modes={launchPick.permissionModes}
                readonlySupported={launchPick.readonlySupported}
                note={launchPick.permissionNote}
                remember={launchPick.rememberPermission}
                editable
                onPermission={handlePermission}
                flash={toneFlash}
              />
            )}
            {readOnly && (
              <span
                className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 text-micro text-warn-text"
                title="当前会话为只读模式"
              >
                只读
              </span>
            )}
            {canEditAgentAndDir || customRuntimeId ? (
              <>
                <ChatProjectPicker
                  cwd={projectDisplayCwd}
                  homeDir={homeDir}
                  label={cwdLabel}
                  projects={projects}
                  recentRepos={recentRepos}
                  isWindows={IS_WINDOWS}
                  onPick={onPickDir}
                  onChooseFolder={onChooseCwd}
                  onNewProject={onNewProject}
                />
                <ChatBranchPicker
                  cwd={cwd}
                  homeDir={homeDir}
                  isWindows={IS_WINDOWS}
                  onResolvedRepo={setResolvedGitRepo}
                  onPickWorktree={(worktreePath, repoPath) =>
                    onPickDir({ kind: "worktree", path: worktreePath, repoPath })
                  }
                />
              </>
            ) : (
              <span
                className="flex min-w-0 max-w-[14rem] items-center gap-1 truncate px-1.5 text-micro text-l4"
                title={cwd}
              >
                <FolderOpen size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{cwdLabel}</span>
              </span>
            )}
          </div>
          {!customRuntimeId && (
            <div className="flex shrink-0 items-center gap-1.5">
              {launchPick.autoNote && (
                <span className="shrink-0 animate-pulse-brief text-micro text-l4">
                  {launchPick.autoNote}
                </span>
              )}
              {launchPick.profileId && (
                <ChatQuotaRing
                  profileId={launchPick.profileId}
                  onMeterPreview={showComposerMeter}
                  onMeterClear={clearComposerMeter}
                />
              )}
              <ChatModelMenu
                kind="launch"
                hideChatBeta
                pick={menuPick}
                onAgent={onPickAgent}
                onProfile={onPickProfile}
                onModel={onPickModel}
                onEffort={onPickEffort}
                onPermission={(perm, mode) => handlePermission(perm, mode)}
                combos={combos}
                combosWhere={cwdLabel || null}
                onCombo={onPickCombo}
              />
            </div>
          )}
        </div>

        {/* 仅在出错或模型配置有提示时出现一行轻反馈 */}
        {statusLine && (
          <p className={`truncate px-1 pt-1.5 text-xs ${statusLine.cls}`} title={statusLine.text}>
            {statusLine.text}
          </p>
        )}
      </div>
    </div>
  );
}
