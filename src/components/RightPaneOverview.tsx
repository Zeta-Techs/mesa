import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Brain,
  Check,
  CheckCircle2,
  CircleDashed,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Clock3,
  FileDiff,
  FileText,
  Folder,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Globe,
  Loader2,
  MessagesSquare,
  MinusCircle,
  Play,
  Plus,
  RefreshCw,
  Smartphone,
  Sparkles,
  Terminal as TerminalIcon,
  X,
  XCircle,
} from "lucide-react";
import { defaultCommitMessage } from "../git-commit-message";
import { IS_MAC } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import type { MobileWorkbenchStatusDto } from "../mobile-workbench";
import {
  filterGitBranches,
  LAST_EXTERNAL_EDITOR_KEY,
  pickPreferredEditor,
  validateRunScriptDraft,
  type ExternalEditorDto,
  type GitBranchDto,
  type ProjectRunScript,
} from "../overview-actions";
import type {
  RightPaneModule,
  SessionBackgroundTaskItem,
  SessionSubagentItem,
  SessionTouchedFile,
  SessionWorkStatus,
} from "../right-pane";
import { frequencyLabel, nextRunLabel } from "../schedule-tasks";
import { useAppStore } from "../store";
import { toast } from "../toast";
import type {
  CodingOpDto,
  GitCommitResultDto,
  McpServerDto,
  PortInfoDto,
  RunDto,
  ScheduleDto,
} from "../types";
import ExternalEditorIcon from "./ExternalEditorIcon";
import { FileTypeGlyph } from "./FileTypeMark";
import type { GitSummary } from "./GitPanel";
import { openOverviewQuickModal } from "./OverviewQuickModals";
import { Toggle } from "./PageFrame";
import type { RightPaneLiveSummary } from "./RightPaneTabBar";
import type { RightPaneTaskFilter } from "./RightPaneTasks";

export interface RightPaneOverviewGitContext {
  cwd: string;
  isScratch: boolean;
  summary: GitSummary | null;
  /** Agent 正在回复或等待审批时禁写 Git，防止把半成品提交进历史 */
  agentBusy: boolean;
  onRefreshGit: () => void;
  onOpenReview?: (cwd: string) => void;
  onOpenPr?: (cwd: string) => void | Promise<void>;
}

export interface RightPaneOverviewWorkContext {
  subagents: readonly SessionSubagentItem[];
  backgroundTasks: readonly SessionBackgroundTaskItem[];
  runs: readonly RunDto[];
  ports: readonly PortInfoDto[];
  onOpenTasks: (opts?: { filter?: RightPaneTaskFilter; itemId?: string }) => void;
}

export interface RightPaneOverviewSchedulesContext {
  items: readonly ScheduleDto[];
}

function OverviewStatusIcon({ status, unknown }: { status: SessionWorkStatus; unknown?: boolean }) {
  if (unknown) {
    return <CircleDashed size={13} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />;
  }
  if (status === "running") {
    return <Loader2 size={13} strokeWidth={2} className="shrink-0 animate-spin text-cta-pill-text" aria-hidden="true" />;
  }
  if (status === "failed") {
    return <XCircle size={13} strokeWidth={1.8} className="shrink-0 text-err-text" aria-hidden="true" />;
  }
  if (status === "cancelled") {
    return <MinusCircle size={13} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />;
  }
  return <CheckCircle2 size={13} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />;
}

/**
 * 主对话顶栏「工作概览」浮层（零废话实况 + 底部情境 Git 轻操作）：
 * - 右侧不填任何空态占位字或快捷键噪音，只在存在真实数据时显示简洁信号（+N −M、:PORT、思考中、运行数）；
 * - 底部按仓库状态自适应给出轻操作（就地单行提交框 + AI 生成说明、推送/拉取、工作区评审/PR、非随手聊项目初始化 Git）；
 * - 随手聊非 Git 目录完全隐藏 Git 区，保持极致清爽。
 */
export default function RightPaneOverview({
  open,
  anchorRect = null,
  triggerRef,
  variant = "popover",
  projectRoot = null,
  cwdLabel,
  summary,
  git = null,
  work = null,
  schedules = null,
  touchedFiles = [],
  onOpenFile,
  onRunScript,
  onSelect,
  onClose,
}: {
  open: boolean;
  anchorRect?: { right: number; bottom: number } | null;
  triggerRef?: RefObject<HTMLElement | null>;
  /** popover = 右栏忙碌时贴触发按钮下方的轻量浮窗；pane = 右栏关闭时 296px 独立窄概览侧栏（两者 100% 同源） */
  variant?: "popover" | "pane";
  /** 当前已登记项目根路径（随手聊为 null） */
  projectRoot?: string | null;
  /** 目录短名（如项目名或「随手聊」） */
  cwdLabel?: string;
  summary: RightPaneLiveSummary;
  git?: RightPaneOverviewGitContext | null;
  work?: RightPaneOverviewWorkContext | null;
  schedules?: RightPaneOverviewSchedulesContext | null;
  /** 本轮对话修改过的文件（非 Git 目录或需要直达查看来源时呈现） */
  touchedFiles?: readonly SessionTouchedFile[];
  onOpenFile?: (absPath: string, name: string) => void;
  /** 一键在辅助终端执行项目脚本 */
  onRunScript?: (name: string, command: string) => void;
  onSelect: (id: RightPaneModule) => void;
  onClose: () => void;
}) {
  const isPane = variant === "pane";
  const ref = useRef<HTMLDivElement>(null);
  const imeRef = useRef(createImeLock());
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [gitBusy, setGitBusy] = useState<null | "commit" | "push" | "pull" | "fetch" | "init" | "pr" | "branch">(null);
  const [gitErr, setGitErr] = useState<string | null>(null);

  // 外部编辑器探测与选择
  const [editors, setEditors] = useState<ExternalEditorDto[]>([]);
  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const [savedEditorId, setSavedEditorId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(LAST_EXTERNAL_EDITOR_KEY);
    } catch {
      return null;
    }
  });

  // 项目脚本（.ccode/settings.toml scripts.run）
  const [scripts, setScripts] = useState<ProjectRunScript[]>([]);
  const [addingScript, setAddingScript] = useState(false);
  const [scriptName, setScriptName] = useState("");
  const [scriptCmd, setScriptCmd] = useState("");
  const [scriptSaving, setScriptSaving] = useState(false);
  const [scriptErr, setScriptErr] = useState<string | null>(null);

  // Git 分支原地切换 / 新建与操作展开
  const [branchOpen, setBranchOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranchDto[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");
  const [gitActionsOpen, setGitActionsOpen] = useState(false);

  // 连接器（MCP）与手机远程工作台实况
  const [enabledMcps, setEnabledMcps] = useState<McpServerDto[]>([]);
  const [mobileStatus, setMobileStatus] = useState<MobileWorkbenchStatusDto | null>(null);
  const [mobileBusy, setMobileBusy] = useState(false);

  useEffect(() => () => imeRef.current.dispose(), []);

  // 打开浮层或侧栏时按需加载本机编辑器、项目脚本、MCP 连接器与手机远程状态
  const activeDir = git?.cwd?.trim() || "";
  const hasRealDir = Boolean(activeDir && activeDir !== "~");
  const isScratch = Boolean(git?.isScratch);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    if (hasRealDir) {
      void invoke<ExternalEditorDto[]>("list_external_editors")
        .then((list) => {
          if (!cancelled && Array.isArray(list)) setEditors(list);
        })
        .catch(() => {});
    }
    if (hasRealDir && !isScratch) {
      void invoke<{ run?: ProjectRunScript[] }>("workspace_settings", { repoPath: activeDir })
        .then((ws) => {
          if (!cancelled) setScripts(Array.isArray(ws?.run) ? ws.run : []);
        })
        .catch(() => {
          if (!cancelled) setScripts([]);
        });
    } else {
      setScripts([]);
    }
    void invoke<McpServerDto[]>("list_mcp_servers")
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setEnabledMcps(list.filter((item) => item.enabled));
        }
      })
      .catch(() => {});
    void invoke<MobileWorkbenchStatusDto>("mobile_workbench_status")
      .then((st) => {
        if (!cancelled && st && typeof st.enabled === "boolean") setMobileStatus(st);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, activeDir, hasRealDir, isScratch]);

  async function toggleMobileRemote(nextEnabled: boolean) {
    if (mobileBusy) return;
    setMobileBusy(true);
    try {
      const updated = await invoke<MobileWorkbenchStatusDto>("mobile_workbench_set_config", {
        enabled: nextEnabled,
        tunnelMode: null,
        tailscaleHttpsPort: null,
        customBaseUrl: null,
      });
      if (updated && typeof updated.enabled === "boolean") {
        setMobileStatus(updated);
      } else {
        setMobileStatus((prev) => (prev ? { ...prev, enabled: nextEnabled } : prev));
      }
      toast(
        nextEnabled ? "已开启手机远程工作台，点左侧可扫码配对" : "已关闭手机远程工作台",
        "success",
      );
    } catch (reason) {
      toast(`切换手机远程失败：${String(reason)}`, "error");
    } finally {
      setMobileBusy(false);
    }
  }

  // 展开分支选择区时拉取本地分支列表
  useEffect(() => {
    if (!open || !branchOpen || !activeDir) return;
    let cancelled = false;
    setBranchesLoading(true);
    void invoke<GitBranchDto[]>("git_list_branches", { cwd: activeDir })
      .then((list) => {
        if (!cancelled) setBranches(Array.isArray(list) ? list : []);
      })
      .catch((reason) => {
        if (!cancelled) setGitErr(String(reason));
      })
      .finally(() => {
        if (!cancelled) setBranchesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, branchOpen, activeDir]);

  // 关闭浮层时收起临时轻提交框、分支选择、脚本表单与报错
  useEffect(() => {
    if (open) return;
    setCommitOpen(false);
    setCommitMsg("");
    setGitErr(null);
    setEditorMenuOpen(false);
    setAddingScript(false);
    setScriptName("");
    setScriptCmd("");
    setScriptErr(null);
    setBranchOpen(false);
    setBranchQuery("");
    setGitActionsOpen(false);
  }, [open]);

  useEffect(() => {
    if (!open || isPane) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || triggerRef?.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // 中文输入法取消候选词时按 Esc 不得把提交框或浮层关掉（WKWebView compositionend 竞态）
        if (imeRef.current.blocksKey(e)) return;
        e.stopPropagation();
        if (commitOpen) {
          setCommitOpen(false);
          setGitErr(null);
        } else if (branchOpen) {
          setBranchOpen(false);
          setBranchQuery("");
        } else if (addingScript) {
          setAddingScript(false);
          setScriptErr(null);
        } else if (editorMenuOpen) {
          setEditorMenuOpen(false);
        } else if (gitActionsOpen) {
          setGitActionsOpen(false);
        } else {
          onClose();
        }
      }
    };
    const onResize = () => onClose();
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, isPane, commitOpen, branchOpen, addingScript, editorMenuOpen, gitActionsOpen, onClose, triggerRef]);

  if (!open || (!isPane && (!anchorRect || typeof document === "undefined"))) return null;

  const subagents = work?.subagents ?? [];
  const sessionBgTasks = work?.backgroundTasks ?? [];
  const bgRunsList = work?.runs ?? [];
  const bgPortsList = work?.ports ?? [];
  const projectSchedules = schedules?.items ?? [];
  const bgTotal = summary.bgRunCount + summary.bgPortCount;
  const detailedBgTotal = sessionBgTasks.length + bgRunsList.length + bgPortsList.length;
  const hasSchedulePreview = !isScratch && projectSchedules.length > 0;
  const hasProjectEnv = Boolean(!isScratch && projectRoot);
  const effectiveTouchedCount = Math.max(summary.touchedFileCount, touchedFiles.length);
  const hasTouchedPreview = !summary.isGitRepo && touchedFiles.length > 0;
  const hasLiveSignals =
    summary.previewPort != null ||
    summary.asideBusy ||
    summary.asideCount > 0 ||
    summary.openFileDirty;

  const MENU_W = 288;
  const winW = typeof window !== "undefined" ? window.innerWidth : 1200;
  const mainRect =
    !isPane && typeof document !== "undefined"
      ? (document.querySelector(".ccode-app-main")?.getBoundingClientRect() ?? null)
      : null;
  const minTop = mainRect && mainRect.top > 0 ? mainRect.top + 6 : 48;
  const top = anchorRect ? Math.max(minTop, anchorRect.bottom + 6) : minTop;
  const maxHeight = typeof window !== "undefined" ? Math.max(180, window.innerHeight - top - 12) : 480;
  // 贴齐触发按钮右缘向下展开（右栏打开时按钮在中间聊天列右上，绝不飞去盖住右侧任务栏）
  const rawLeft = anchorRect ? anchorRect.right - MENU_W : winW - MENU_W - 10;
  const left = Math.max(8, Math.min(rawLeft, winW - MENU_W - 10));
  const portalTarget =
    !isPane && typeof document !== "undefined"
      ? (document.querySelector(".ccode-app-shell") ?? document.body)
      : null;

  const gSum = git?.summary ?? null;
  const isGitRepo = Boolean(gSum?.isRepo);
  const hasChanges = Boolean(isGitRepo && gSum && gSum.files.length > 0);
  const ahead = isGitRepo ? (gSum?.ahead ?? 0) : 0;
  const behind = isGitRepo ? (gSum?.behind ?? 0) : 0;
  const inWorkspace = Boolean(gSum?.inWorkspace);
  const writeLocked = Boolean(git?.agentBusy || gitBusy !== null || aiBusy);
  const showNonGitInit = Boolean(
    git &&
      !git.isScratch &&
      gSum &&
      !gSum.isRepo &&
      git.cwd &&
      git.cwd !== "~",
  );
  const showGitSection = Boolean(git && (isGitRepo || showNonGitInit));

  const preferredEditor = pickPreferredEditor(editors, savedEditorId);
  const branchFiltered = filterGitBranches(branches, branchQuery);

  async function openExternal(editor: ExternalEditorDto) {
    if (!hasRealDir) return;
    try {
      await invoke("open_in_external_editor", { editorId: editor.id, path: activeDir });
      setSavedEditorId(editor.id);
      try {
        localStorage.setItem(LAST_EXTERNAL_EDITOR_KEY, editor.id);
      } catch {
        /* 忽略存储失败 */
      }
      setEditorMenuOpen(false);
      onClose();
    } catch (reason) {
      toast(String(reason), "error");
    }
  }

  async function saveNewScript() {
    if (!hasRealDir || scriptSaving) return;
    const check = validateRunScriptDraft(scriptName, scriptCmd);
    if (!check.ok) {
      setScriptErr(check.reason);
      return;
    }
    setScriptSaving(true);
    setScriptErr(null);
    try {
      await invoke("upsert_project_run_scripts", {
        repoPath: activeDir,
        scripts: [{ name: check.name, command: check.command, default: scripts.length === 0 }],
      });
      const ws = await invoke<{ run?: ProjectRunScript[] }>("workspace_settings", { repoPath: activeDir });
      setScripts(Array.isArray(ws?.run) ? ws.run : []);
      setScriptName("");
      setScriptCmd("");
      setAddingScript(false);
      toast(`已保存脚本「${check.name}」`, "success");
    } catch (reason) {
      setScriptErr(String(reason));
    } finally {
      setScriptSaving(false);
    }
  }

  async function removeScript(name: string) {
    if (!hasRealDir) return;
    try {
      await invoke("delete_project_run_script", { repoPath: activeDir, name });
      setScripts((prev) => prev.filter((s) => s.name !== name));
    } catch (reason) {
      setScriptErr(String(reason));
    }
  }

  async function switchBranch(branch: string) {
    if (!git || writeLocked) return;
    if (branch === gSum?.branch) {
      setBranchOpen(false);
      return;
    }
    setGitBusy("branch");
    setGitErr(null);
    try {
      const switched = await invoke<string>("git_switch_branch", { cwd: git.cwd, branch });
      git.onRefreshGit();
      setBranchOpen(false);
      setBranchQuery("");
      toast(`已切到分支 ${switched}`, "success");
    } catch (reason) {
      setGitErr(String(reason));
    } finally {
      setGitBusy(null);
    }
  }

  async function createBranch(name: string) {
    if (!git || writeLocked) return;
    setGitBusy("branch");
    setGitErr(null);
    try {
      const created = await invoke<string>("git_create_branch", { cwd: git.cwd, name });
      git.onRefreshGit();
      setBranchOpen(false);
      setBranchQuery("");
      toast(`已新建并切到分支 ${created}`, "success");
    } catch (reason) {
      setGitErr(String(reason));
    } finally {
      setGitBusy(null);
    }
  }

  async function genCommitMessage() {
    if (!git || !gSum || !hasChanges || writeLocked) return;
    setAiBusy(true);
    setGitErr(null);
    try {
      const paths = inWorkspace ? null : gSum.files.map((f) => f.path);
      const generated = await invoke<string>("ai_commit_message", {
        cwd: git.cwd,
        paths,
        style: null,
      });
      setCommitMsg(generated.trim());
    } catch (reason) {
      setGitErr(String(reason));
    } finally {
      setAiBusy(false);
    }
  }

  async function runCommit(push: boolean) {
    if (!git || !gSum || !hasChanges || writeLocked) return;
    setGitBusy(push ? "push" : "commit");
    setGitErr(null);
    try {
      const msg = commitMsg.trim() || defaultCommitMessage(gSum.files);
      const paths = inWorkspace ? null : gSum.files.map((f) => f.path);
      const res = await invoke<GitCommitResultDto>("git_commit", {
        cwd: git.cwd,
        message: msg,
        push,
        paths,
      });
      git.onRefreshGit();
      setCommitOpen(false);
      setCommitMsg("");
      const shortHash = res.hash ? ` ${res.hash.slice(0, 7)}` : "";
      if (push && !res.pushed) {
        setGitErr(res.output || "已提交，但推送失败，可稍后重试推送");
      } else {
        toast(push ? `已提交并推送${shortHash}` : `已提交${shortHash}`, "success");
        onClose();
      }
    } catch (reason) {
      setGitErr(String(reason));
    } finally {
      setGitBusy(null);
    }
  }

  async function runPush() {
    if (!git || writeLocked) return;
    setGitBusy("push");
    setGitErr(null);
    try {
      await invoke<string>("git_push", { cwd: git.cwd });
      git.onRefreshGit();
      toast("已推送到远程", "success");
      onClose();
    } catch (reason) {
      setGitErr(String(reason));
    } finally {
      setGitBusy(null);
    }
  }

  async function runPull() {
    if (!git || writeLocked) return;
    setGitBusy("pull");
    setGitErr(null);
    try {
      const res = await invoke<CodingOpDto>("coding_pull", { cwd: git.cwd });
      git.onRefreshGit();
      if (!res.ok) {
        setGitErr(res.message || "拉取失败");
      } else {
        toast(res.message || "已拉取远程更新", "success");
        onClose();
      }
    } catch (reason) {
      setGitErr(String(reason));
    } finally {
      setGitBusy(null);
    }
  }

  async function runFetch() {
    if (!git || gitBusy !== null) return;
    setGitBusy("fetch");
    setGitErr(null);
    try {
      await invoke<string>("coding_fetch", { cwd: git.cwd });
      git.onRefreshGit();
    } catch (reason) {
      setGitErr(String(reason));
    } finally {
      setGitBusy(null);
    }
  }

  async function runInitRepo() {
    if (!git || gitBusy !== null) return;
    setGitBusy("init");
    setGitErr(null);
    try {
      await invoke("ensure_git_repo", { path: git.cwd });
      git.onRefreshGit();
      toast("已初始化 Git 仓库", "success");
      onClose();
    } catch (reason) {
      setGitErr(String(reason));
    } finally {
      setGitBusy(null);
    }
  }

  const openProjectTab = (tab: "general" | "rules") => {
    if (!projectRoot) return;
    onClose();
    useAppStore.getState().setProjectSettingsReq({ path: projectRoot, tab, nonce: Date.now() });
  };

  const shortDir = (() => {
    if (!activeDir || activeDir === "~") return "";
    if (activeDir.length <= 28) return activeDir;
    const sep = activeDir.includes("\\") ? "\\" : "/";
    const parts = activeDir.split(/[\\/]/).filter(Boolean);
    // 留末两级：只留盘符和末级时，窄栏里会截成「C:\\…\\…」，看不出是哪个目录
    return parts.length <= 2 ? activeDir : `…${sep}${parts.slice(-2).join(sep)}`;
  })();

  const showGitChanges = Boolean(
    showGitSection &&
      isGitRepo &&
      gSum &&
      (hasChanges ||
        ahead > 0 ||
        behind > 0 ||
        (inWorkspace && Boolean(git?.onOpenReview)) ||
        Boolean(git?.onOpenPr) ||
        summary.gitAdd > 0 ||
        summary.gitDel > 0 ||
        summary.gitFileCount > 0),
  );
  const showScratchChanges = Boolean(!summary.isGitRepo && effectiveTouchedCount > 0);
  const showChangesSection = showGitChanges || showScratchChanges;
  const hasSecondaryGitActions = Boolean(
    showGitChanges &&
      git &&
      (hasChanges
        ? behind > 0 || (inWorkspace && Boolean(git.onOpenReview)) || Boolean(git.onOpenPr)
        : ahead > 0
          ? behind > 0 || (inWorkspace && Boolean(git.onOpenReview)) || Boolean(git.onOpenPr)
          : behind > 0 && (Boolean(git.onOpenPr) || (inWorkspace && Boolean(git.onOpenReview)))),
  );
  const hasBeforeSchedules = true;
  const hasBeforeSubagents = true;
  const hasBeforeBg = true;

  const modalProjectLabel = cwdLabel || "本项目";

  const content = (
    <div
      ref={ref}
      role={isPane ? "region" : "menu"}
      data-testid={isPane ? "right-pane-overview-tools" : "right-pane-overview-popover"}
      aria-label="工作栏概览"
      style={isPane ? undefined : { top, left, width: MENU_W, maxHeight }}
      className={
        isPane
          ? "space-y-1"
          : "ccode-float-surface ccode-composer-popover fixed z-40 overflow-y-auto p-2"
      }
    >
      {/* 1. 环境（对齐 Claude 风格：目录、分支、指令、记忆、手机远程开关，侧栏与浮窗 100% 同源） */}
      <div className="space-y-0.5 pb-1">
        <div className="px-2 pb-1 pt-0.5 text-micro font-medium text-l3">环境</div>

        {cwdLabel && (
          <div>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                role="menuitem"
                title={activeDir || cwdLabel}
                onClick={() => {
                  onClose();
                  onSelect("files");
                }}
                className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <Folder size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="shrink-0 font-medium">{cwdLabel}</span>
                {shortDir && (
                  <span className="min-w-0 flex-1 truncate text-micro text-l4">
                    · {shortDir}
                  </span>
                )}
              </button>
              {hasRealDir && preferredEditor && (
                <div className="flex shrink-0 items-center">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void openExternal(preferredEditor)}
                    title={`在 ${preferredEditor.label} 中打开`}
                    aria-label={`在 ${preferredEditor.label} 中打开`}
                    className="flex size-7 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <ExternalEditorIcon editorId={preferredEditor.id} size={13} />
                  </button>
                  {editors.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setEditorMenuOpen((v) => !v)}
                      title="选择其他外部应用打开"
                      aria-label="切换外部打开方式"
                      aria-expanded={editorMenuOpen}
                      className="flex size-5 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
                    >
                      <ChevronDown
                        size={11}
                        strokeWidth={1.8}
                        aria-hidden="true"
                        className={`transition-transform ${editorMenuOpen ? "rotate-180" : ""}`}
                      />
                    </button>
                  )}
                </div>
              )}
            </div>
            {editorMenuOpen && editors.length > 1 && preferredEditor && (
              <div className="mt-0.5 space-y-0.5 pl-4 pr-1 pb-1">
                {editors.map((ed) => (
                  <button
                    key={ed.id}
                    type="button"
                    role="menuitem"
                    onClick={() => void openExternal(ed)}
                    className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <ExternalEditorIcon editorId={ed.id} size={13} />
                    <span className="min-w-0 flex-1 truncate">在 {ed.label} 中打开</span>
                    {ed.id === preferredEditor.id && (
                      <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Git 分支（紧跟目录行，点击原地切换或新建分支） */}
        {showGitSection && git && isGitRepo && gSum && (
          <div className="space-y-1">
            <div className="flex items-center gap-1 pr-1">
              <button
                type="button"
                disabled={git.agentBusy || gitBusy === "branch"}
                onClick={() => {
                  setGitErr(null);
                  setBranchOpen((v) => !v);
                }}
                title={
                  git.agentBusy
                    ? "AI 正在运行，请等本轮完成后再切换分支"
                    : `当前分支 ${gSum.branch || "HEAD"}（点击切换或新建分支）`
                }
                aria-expanded={branchOpen}
                className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover disabled:opacity-50"
              >
                <GitBranch size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="min-w-0 truncate font-mono">{gSum.branch || "HEAD"}</span>
                <ChevronDown
                  size={11}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className={`shrink-0 text-l4 transition-transform ${branchOpen ? "rotate-180" : ""}`}
                />
              </button>
              {ahead > 0 && (
                <span
                  className="inline-flex shrink-0 items-center gap-0.5 font-mono text-micro tabular-nums text-l3"
                  title={`本地领先远程 ${ahead} 个提交`}
                >
                  <ArrowUp size={10} strokeWidth={2} aria-hidden="true" />
                  {ahead}
                </span>
              )}
              {behind > 0 && (
                <span
                  className="inline-flex shrink-0 items-center gap-0.5 font-mono text-micro tabular-nums text-warn-text"
                  title={`落后远程 ${behind} 个提交`}
                >
                  <ArrowDown size={10} strokeWidth={2} aria-hidden="true" />
                  {behind}
                </span>
              )}
              <button
                type="button"
                disabled={gitBusy !== null}
                onClick={() => void runFetch()}
                title="检查远程更新（git fetch）"
                aria-label="检查远程更新"
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
              >
                <RefreshCw
                  size={11}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className={gitBusy === "fetch" ? "animate-spin" : undefined}
                />
              </button>
            </div>

            {branchOpen && (
              <div className="mx-1 space-y-1.5 rounded-lg border border-hairline bg-strip/60 p-1.5">
                <input
                  autoFocus
                  value={branchQuery}
                  disabled={gitBusy === "branch"}
                  onChange={(e) => setBranchQuery(e.target.value)}
                  onCompositionStart={imeRef.current.onCompositionStart}
                  onCompositionEnd={imeRef.current.onCompositionEnd}
                  onKeyDown={(e) => {
                    if (imeRef.current.blocksKey(e)) return;
                    if (e.key === "Enter" && !writeLocked) {
                      e.preventDefault();
                      if (branchFiltered.matches.length === 1 && !branchFiltered.canCreate) {
                        void switchBranch(branchFiltered.matches[0]!.name);
                      } else if (branchFiltered.canCreate) {
                        void createBranch(branchFiltered.canCreate);
                      }
                    }
                  }}
                  placeholder="搜分支或输入新分支名…"
                  aria-label="搜索或新建分支"
                  className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3"
                />
                {branchesLoading ? (
                  <p className="px-1.5 py-1 text-micro text-l4">读取分支中…</p>
                ) : (
                  <div className="ccode-chat-scroll max-h-40 space-y-0.5 overflow-y-auto">
                    {branchFiltered.matches.map((b) => (
                      <button
                        key={b.name}
                        type="button"
                        disabled={writeLocked}
                        onClick={() => void switchBranch(b.name)}
                        className="flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left font-mono text-micro text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
                      >
                        <span className="min-w-0 flex-1 truncate">{b.name}</span>
                        {b.current && <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />}
                      </button>
                    ))}
                    {branchFiltered.canCreate && (
                      <button
                        type="button"
                        disabled={writeLocked}
                        onClick={() => void createBranch(branchFiltered.canCreate!)}
                        className="flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-micro text-l1 transition-colors hover:bg-hover disabled:opacity-40"
                      >
                        <Plus size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">
                          新建并切到分支 <span className="font-mono">{branchFiltered.canCreate}</span>
                        </span>
                      </button>
                    )}
                    {!branchFiltered.matches.length && !branchFiltered.canCreate && (
                      <p className="px-1.5 py-1 text-micro text-l4">没有匹配的分支</p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {showNonGitInit && git && (
          <button
            type="button"
            role="menuitem"
            disabled={gitBusy !== null}
            onClick={() => void runInitRepo()}
            className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
          >
            <FolderGit2 size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="whitespace-nowrap">
              {gitBusy === "init" ? "初始化中…" : "初始化 Git 仓库"}
            </span>
          </button>
        )}

        {/* 指令（点击原地弹出精简居中指令编辑窗） */}
        <button
          type="button"
          role="menuitem"
          data-testid="overview-open-instructions"
          onClick={() => {
            onClose();
            openOverviewQuickModal({
              kind: "instructions",
              projectRoot: hasProjectEnv ? projectRoot : null,
              projectLabel: modalProjectLabel,
            });
          }}
          className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
        >
          <FileText size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">指令</span>
        </button>

        {/* 记忆（点击原地弹出精简居中记忆与研究档案窗） */}
        <button
          type="button"
          role="menuitem"
          data-testid="overview-open-memory"
          onClick={() => {
            onClose();
            openOverviewQuickModal({
              kind: "memory",
              projectRoot: hasProjectEnv ? projectRoot : null,
              projectLabel: modalProjectLabel,
            });
          }}
          className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
        >
          <Brain size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">记忆</span>
        </button>

        {/* 手机远程（对齐 Remote Control：右侧直接开关手机工作台，点左侧去配对扫码） */}
        <div
          data-testid="overview-mobile-remote"
          className="flex h-8 items-center gap-1 rounded-lg pr-1.5 transition-colors hover:bg-hover"
        >
          <button
            type="button"
            role="menuitem"
            title="打开「手机与协作」配对扫码或查看远程状态"
            onClick={() => {
              onClose();
              useAppStore.getState().setSettingsSectionReq("collab");
              useAppStore.getState().setSettingsOpen(true);
            }}
            className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2 text-left text-xs text-l1"
          >
            <Smartphone size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">手机远程</span>
            {mobileStatus && mobileStatus.devices.length > 0 && (
              <span className="shrink-0 text-micro text-l4">
                {mobileStatus.devices.length} 台
              </span>
            )}
          </button>
          <Toggle
            label="手机远程开关"
            checked={Boolean(mobileStatus?.enabled)}
            disabled={mobileBusy}
            onChange={(next) => void toggleMobileRemote(next)}
          />
        </div>
      </div>

      {/* 2. 连接器（MCP 服务器实况，点击直达 MCP 管理页） */}
      <div className="my-1.5 h-px bg-hairline" />
      <div className="space-y-0.5 py-0.5">
        <div className="flex items-center justify-between gap-2 px-2 py-0.5">
          <button
            type="button"
            role="menuitem"
            data-testid="overview-open-connectors"
            onClick={() => {
              onClose();
              useAppStore.getState().setPage("mcp");
            }}
            className="inline-flex items-center gap-0.5 text-micro font-medium text-l3 transition-colors hover:text-l1"
          >
            <span>连接器</span>
            <ChevronRight size={11} strokeWidth={2} aria-hidden="true" />
          </button>
          <span className="text-micro text-l4">
            {enabledMcps.length > 0 ? `已连接 ${enabledMcps.length} 个` : "未配置"}
          </span>
        </div>
        {enabledMcps.length > 0 && (
          <div className="space-y-0.5 pt-0.5">
            {enabledMcps.slice(0, 3).map((srv) => (
              <button
                key={srv.id}
                type="button"
                role="menuitem"
                title={`${srv.name}（${srv.kind === "remote" ? srv.url || "远程 MCP" : srv.command || "本地 MCP"}）`}
                onClick={() => {
                  onClose();
                  useAppStore.getState().setPage("mcp");
                }}
                className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <span className="flex size-4 shrink-0 items-center justify-center rounded bg-inset font-mono text-micro font-medium uppercase text-l2">
                  {srv.name.slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1 truncate">{srv.name}</span>
                <span className="size-1.5 shrink-0 rounded-full bg-ok-text" aria-hidden="true" />
              </button>
            ))}
            {enabledMcps.length > 3 && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose();
                  useAppStore.getState().setPage("mcp");
                }}
                className="flex h-6 w-full items-center rounded-lg px-2 text-left text-micro text-l4 transition-colors hover:bg-hover hover:text-l1"
              >
                查看全部 {enabledMcps.length} 个连接器
              </button>
            )}
          </div>
        )}
      </div>

      {/* 3. 更改（对齐 Claude 单行 ± +N −M + 右侧组合操作胶囊；非 Git 随手聊呈现本轮改动文件） */}
      {showChangesSection && (
        <>
          <div className="my-1.5 h-px bg-hairline" />
          <div className="space-y-1.5 py-0.5">
            <div className="px-2 text-micro font-medium text-l3">更改</div>

            {showGitChanges && git && gSum ? (
              <div className="space-y-1.5 px-1">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    role="menuitem"
                    title={`查看改动详情（${IS_MAC ? "⇧⌘G" : "Ctrl+Shift+G"}）`}
                    onClick={() => {
                      onClose();
                      onSelect("git");
                    }}
                    className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 text-left text-xs text-l1 transition-colors hover:bg-hover"
                  >
                    <FileDiff size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                    {summary.gitAdd > 0 || summary.gitDel > 0 ? (
                      <span className="flex items-center gap-1 font-mono text-xs tabular-nums">
                        <span className="text-add">+{summary.gitAdd}</span>
                        <span className="text-del">−{summary.gitDel}</span>
                      </span>
                    ) : summary.gitFileCount > 0 ? (
                      <span className="text-xs tabular-nums text-l2">
                        {summary.gitFileCount} 文件
                      </span>
                    ) : (
                      <span className="text-xs text-l3">已同步</span>
                    )}
                  </button>

                  {/* 右侧主操作组合胶囊（提交… / 推送 / 创建 PR / 去评审） */}
                  {(hasChanges ||
                    ahead > 0 ||
                    behind > 0 ||
                    (inWorkspace && Boolean(git.onOpenReview)) ||
                    Boolean(git.onOpenPr)) && (
                    <div className="inline-flex shrink-0 items-center overflow-hidden rounded-lg border border-field bg-inset/70">
                      {hasChanges ? (
                        <button
                          type="button"
                          disabled={writeLocked}
                          title={
                            git.agentBusy
                              ? "AI 正在运行，请等本轮完成后再提交"
                              : `快速提交当前 ${gSum.files.length} 个改动文件`
                          }
                          onClick={() => {
                            setGitErr(null);
                            setGitActionsOpen(false);
                            setCommitOpen((v) => !v);
                          }}
                          className="inline-flex h-7 items-center gap-1 whitespace-nowrap px-2.5 text-xs font-medium text-l1 transition-colors hover:bg-hover disabled:opacity-40"
                        >
                          提交…
                        </button>
                      ) : ahead > 0 ? (
                        <button
                          type="button"
                          disabled={writeLocked}
                          onClick={() => void runPush()}
                          className="inline-flex h-7 items-center gap-1 whitespace-nowrap px-2.5 text-xs font-medium text-l1 transition-colors hover:bg-hover disabled:opacity-40"
                        >
                          <ArrowUp size={11} strokeWidth={2} aria-hidden="true" />
                          {gitBusy === "push" ? "推送中…" : `推送 ↑${ahead}`}
                        </button>
                      ) : git.onOpenPr ? (
                        <button
                          type="button"
                          disabled={gitBusy !== null}
                          onClick={() => {
                            setGitBusy("pr");
                            void Promise.resolve(git.onOpenPr!(git.cwd))
                              .then(() => onClose())
                              .catch((e) => setGitErr(String(e)))
                              .finally(() => setGitBusy(null));
                          }}
                          className="inline-flex h-7 items-center gap-1 whitespace-nowrap px-2.5 text-xs font-medium text-l1 transition-colors hover:bg-hover disabled:opacity-40"
                        >
                          {gitBusy === "pr" ? "打开中…" : "创建 PR"}
                        </button>
                      ) : inWorkspace && git.onOpenReview ? (
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            git.onOpenReview!(git.cwd);
                          }}
                          className="inline-flex h-7 items-center gap-1 whitespace-nowrap px-2.5 text-xs font-medium text-l1 transition-colors hover:bg-hover"
                        >
                          去评审
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={writeLocked}
                          onClick={() => void runPull()}
                          className="inline-flex h-7 items-center gap-1 whitespace-nowrap px-2.5 text-xs font-medium text-l1 transition-colors hover:bg-hover disabled:opacity-40"
                        >
                          {gitBusy === "pull" ? "拉取中…" : `拉取 ↓${behind}`}
                        </button>
                      )}
                      {hasSecondaryGitActions && (
                        <button
                          type="button"
                          aria-label="更多 Git 操作"
                          aria-expanded={gitActionsOpen}
                          onClick={() => setGitActionsOpen((v) => !v)}
                          className="flex h-7 w-6 items-center justify-center border-l border-field text-l3 transition-colors hover:bg-hover hover:text-l1"
                        >
                          <ChevronDown
                            size={11}
                            strokeWidth={2}
                            aria-hidden="true"
                            className={`transition-transform ${gitActionsOpen ? "rotate-180" : ""}`}
                          />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* 更多 Git 次操作条 */}
                {gitActionsOpen && hasSecondaryGitActions && (
                  <div className="flex flex-wrap items-center gap-1 px-1">
                    {behind > 0 && (
                      <button
                        type="button"
                        disabled={writeLocked}
                        onClick={() => void runPull()}
                        className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-field bg-canvas px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
                      >
                        <ArrowDown size={11} strokeWidth={2} aria-hidden="true" />
                        {gitBusy === "pull" ? "拉取中…" : `拉取 ↓${behind}`}
                      </button>
                    )}
                    {inWorkspace && git.onOpenReview && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          git.onOpenReview!(git.cwd);
                        }}
                        className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-field bg-canvas px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <ClipboardCheck size={11} strokeWidth={1.8} aria-hidden="true" />
                        去评审
                      </button>
                    )}
                    {git.onOpenPr && (
                      <button
                        type="button"
                        disabled={gitBusy !== null}
                        onClick={() => {
                          setGitBusy("pr");
                          void Promise.resolve(git.onOpenPr!(git.cwd))
                            .then(() => onClose())
                            .catch((e) => setGitErr(String(e)))
                            .finally(() => setGitBusy(null));
                        }}
                        className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-field bg-canvas px-2 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
                      >
                        <GitPullRequest size={11} strokeWidth={1.8} aria-hidden="true" />
                        {gitBusy === "pr" ? "打开中…" : "打开 PR"}
                      </button>
                    )}
                  </div>
                )}

                {/* 浮层内轻提交框 */}
                {hasChanges && commitOpen && (
                  <div className="space-y-1.5 px-1 pt-0.5">
                    <div className="flex items-center gap-1">
                      <input
                        autoFocus
                        value={commitMsg}
                        disabled={writeLocked}
                        onChange={(e) => setCommitMsg(e.target.value)}
                        onCompositionStart={imeRef.current.onCompositionStart}
                        onCompositionEnd={imeRef.current.onCompositionEnd}
                        onKeyDown={(e) => {
                          if (imeRef.current.blocksKey(e)) return;
                          if (e.key === "Enter" && !writeLocked) {
                            e.preventDefault();
                            void runCommit(false);
                          }
                        }}
                        placeholder="提交说明（留空自动生成）"
                        aria-label="提交说明"
                        className="h-7 min-w-0 flex-1 rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3 disabled:opacity-50"
                      />
                      <button
                        type="button"
                        disabled={writeLocked}
                        onClick={() => void genCommitMessage()}
                        title="AI 生成提交说明"
                        aria-label="AI 生成提交说明"
                        className={`flex size-7 shrink-0 items-center justify-center rounded-md border border-field bg-strip text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40 ${
                          aiBusy ? "animate-pulse text-cta" : ""
                        }`}
                      >
                        <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCommitOpen(false);
                          setGitErr(null);
                        }}
                        title="取消"
                        aria-label="取消提交"
                        className="flex size-7 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <X size={12} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={writeLocked}
                        onClick={() => void runCommit(false)}
                        className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md bg-cta px-2 text-xs font-medium text-cta-text transition-colors hover:brightness-110 disabled:opacity-40"
                      >
                        {gitBusy === "commit" ? "提交中…" : "提交"}
                      </button>
                      <button
                        type="button"
                        disabled={writeLocked}
                        onClick={() => void runCommit(true)}
                        className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-field bg-canvas px-2 text-xs font-medium text-l1 transition-colors hover:bg-hover disabled:opacity-40"
                      >
                        {gitBusy === "push" ? "推送中…" : "提交并推送"}
                      </button>
                    </div>
                  </div>
                )}

                {gitErr && (
                  <p className="px-1 break-words text-micro leading-relaxed text-err-text">{gitErr}</p>
                )}
              </div>
            ) : (
              <div className="space-y-0.5">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    onSelect("git");
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
                >
                  <FileDiff size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                  <span className="shrink-0 whitespace-nowrap">本轮改动</span>
                  <span className="ml-auto shrink-0 whitespace-nowrap text-micro tabular-nums text-l4">
                    本轮 {effectiveTouchedCount} 文件
                  </span>
                </button>
                {hasTouchedPreview && (
                  <div className="space-y-0.5 pl-1">
                    {touchedFiles.slice(0, 4).map((f) => (
                      <button
                        key={f.path}
                        type="button"
                        role="menuitem"
                        title={f.rel}
                        onClick={() => {
                          onClose();
                          if (onOpenFile) onOpenFile(f.path, f.name);
                          else onSelect("files");
                        }}
                        className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <FileTypeGlyph path={f.path} size={12} />
                        <span className="min-w-0 flex-1 truncate">{f.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* 4. 活跃运行态信号（仅存在未保存文件、监听端口或侧边对话时呈现） */}
      {hasLiveSignals && (
        <>
          <div className="my-1.5 h-px bg-hairline" />
          <div className="space-y-0.5">
            {summary.openFileDirty && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose();
                  onSelect("files");
                }}
                className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <span className="size-1.5 shrink-0 rounded-full bg-warn-text" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  未保存：{summary.openFileName ?? "已打开文件"}
                </span>
              </button>
            )}

            {summary.previewPort != null && (
              <button
                type="button"
                role="menuitem"
                title={`打开本地预览（${IS_MAC ? "⇧⌘B" : "Ctrl+Shift+B"}）`}
                onClick={() => {
                  onClose();
                  onSelect("preview");
                }}
                className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <Globe size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="shrink-0 whitespace-nowrap">本地预览</span>
                <span className="ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-micro text-ok-text">
                  <span className="size-1.5 rounded-full bg-ok-text" aria-hidden="true" />
                  :{summary.previewPort}
                </span>
              </button>
            )}

            {(summary.asideBusy || summary.asideCount > 0) && (
              <button
                type="button"
                role="menuitem"
                title={`打开侧边对话（${IS_MAC ? "⌘;" : "Ctrl+;"}）`}
                onClick={() => {
                  onClose();
                  onSelect("aside");
                }}
                className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <MessagesSquare size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="shrink-0 whitespace-nowrap">侧边对话</span>
                {summary.asideBusy ? (
                  <span className="ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-micro text-cta-pill-text">
                    <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-hidden="true" />
                    思考中
                  </span>
                ) : (
                  <span className="ml-auto shrink-0 whitespace-nowrap text-micro tabular-nums text-l4">
                    {summary.asideCount}
                  </span>
                )}
              </button>
            )}
          </div>
        </>
      )}

      {/* 5. 项目工作流与运行脚本（仅已登记项目） */}
      {hasProjectEnv && (
        <>
          <div className="my-1.5 h-px bg-hairline" />
          <div className="space-y-0.5">
            <div className="flex items-center justify-between gap-2 px-2 pb-0.5 pt-0.5">
              <span className="text-micro font-medium text-l3">项目</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => openProjectTab("general")}
                  className="text-micro text-l4 transition-colors hover:text-l1"
                >
                  设置
                </button>
                <button
                  type="button"
                  data-testid="inspector-open-full-overview"
                  onClick={() => {
                    onClose();
                    onSelect("overview");
                  }}
                  className="text-micro text-l4 transition-colors hover:text-l1"
                >
                  完整全貌 ›
                </button>
              </div>
            </div>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                onSelect("research");
              }}
              className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
            >
              <ClipboardCheck size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">任务清单与签字</span>
              <ChevronRight size={12} className="shrink-0 text-l4" aria-hidden="true" />
            </button>
            {!hasSchedulePreview && (
              <button
                type="button"
                role="menuitem"
                title="在右栏查看与管理本项目的定时任务"
                onClick={() => {
                  onClose();
                  onSelect("schedules");
                }}
                className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
              >
                <Clock3 size={14} strokeWidth={1.7} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">定时任务</span>
                <ChevronRight size={12} className="shrink-0 text-l4" aria-hidden="true" />
              </button>
            )}

            {hasRealDir && onRunScript && (
              <div className="pt-0.5">
                {scripts.map((sc) => (
                  <div
                    key={sc.name}
                    className="group/script flex h-7 items-center gap-1 rounded-lg pr-1 transition-colors hover:bg-hover"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      title={`在辅助终端运行：${sc.command}`}
                      onClick={() => {
                        onClose();
                        onRunScript(sc.name, sc.command);
                      }}
                      className="flex h-7 min-w-0 flex-1 items-center gap-2 px-2 text-left text-xs text-l1"
                    >
                      <Play size={11.5} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />
                      <span className="shrink-0 font-medium">{sc.name}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-micro text-l4">
                        {sc.command}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void removeScript(sc.name);
                      }}
                      title={`删除脚本「${sc.name}」`}
                      aria-label={`删除脚本「${sc.name}」`}
                      className="flex size-5 shrink-0 items-center justify-center rounded-sm text-l4 opacity-0 transition-opacity hover:bg-hover hover:text-err-text group-hover/script:opacity-100 focus-visible:opacity-100"
                    >
                      <X size={11} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                ))}

                {addingScript ? (
                  <div className="mt-1 space-y-1.5 rounded-lg border border-hairline bg-strip/60 p-2">
                    <input
                      autoFocus
                      value={scriptName}
                      disabled={scriptSaving}
                      onChange={(e) => setScriptName(e.target.value)}
                      onCompositionStart={imeRef.current.onCompositionStart}
                      onCompositionEnd={imeRef.current.onCompositionEnd}
                      placeholder="脚本名（如 dev、test）"
                      aria-label="项目脚本名称"
                      className="h-7 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3"
                    />
                    <input
                      value={scriptCmd}
                      disabled={scriptSaving}
                      onChange={(e) => setScriptCmd(e.target.value)}
                      onCompositionStart={imeRef.current.onCompositionStart}
                      onCompositionEnd={imeRef.current.onCompositionEnd}
                      onKeyDown={(e) => {
                        if (imeRef.current.blocksKey(e)) return;
                        if (e.key === "Enter" && !scriptSaving) {
                          e.preventDefault();
                          void saveNewScript();
                        }
                      }}
                      placeholder="命令（如 npm run dev）"
                      aria-label="项目脚本命令"
                      className="h-7 w-full rounded-md border border-field bg-canvas px-2 font-mono text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3"
                    />
                    {scriptErr && <p className="text-micro text-err-text">{scriptErr}</p>}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={scriptSaving}
                        onClick={() => void saveNewScript()}
                        className="inline-flex h-6 flex-1 items-center justify-center rounded-md bg-cta px-2 text-micro font-medium text-cta-text transition-colors hover:brightness-110 disabled:opacity-40"
                      >
                        {scriptSaving ? "保存中…" : "保存"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAddingScript(false);
                          setScriptErr(null);
                        }}
                        className="inline-flex h-6 items-center justify-center rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setScriptErr(null);
                      setAddingScript(true);
                    }}
                    className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <Plus size={12.5} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                    <span>添加项目脚本</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* 底部：本项目定时任务（有配置时展示最近 3 条与下次运行，点任一条或「管理」直接在右栏打开） */}
      {hasSchedulePreview && (
        <>
          {hasBeforeSchedules && <div className="my-1.5 h-px bg-hairline" />}
          <div className="px-1 py-0.5">
            <div className="mb-1 flex items-center gap-1.5 px-1">
              <span className="text-micro font-medium text-l3">定时任务</span>
              <span className="rounded-full bg-inset px-1.5 py-0.25 text-micro tabular-nums text-l3">
                {projectSchedules.length}
              </span>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose();
                  onSelect("schedules");
                }}
                className="ml-auto text-micro text-l4 transition-colors hover:text-l1"
              >
                右栏详情
              </button>
            </div>
            <div className="flex flex-col gap-0.5">
              {projectSchedules.slice(0, 3).map((sched) => {
                const timing =
                  nextRunLabel(sched) ??
                  (sched.enabled
                    ? frequencyLabel(
                        sched.frequency,
                        sched.weekday ?? null,
                        sched.hour,
                        sched.minute,
                        sched.intervalHours ?? null,
                      )
                    : "已暂停");
                return (
                  <button
                    key={sched.id}
                    type="button"
                    role="menuitem"
                    title={`${sched.name} · ${timing}`}
                    onClick={() => {
                      onClose();
                      onSelect("schedules");
                    }}
                    className="flex h-7 w-full items-center gap-2 rounded-lg px-1.5 text-left text-xs text-l1 transition-colors hover:bg-hover"
                  >
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${
                        sched.enabled ? "bg-ok-text" : "bg-l4/60"
                      }`}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">{sched.name}</span>
                    <span className="shrink-0 whitespace-nowrap text-micro text-l4">{timing}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      {/* 底部：子 Agent 清单（仅当前对话派出过子 Agent 时展示，最多 3 条） */}
      {work && subagents.length > 0 && (
        <>
          {hasBeforeSubagents && <div className="my-1.5 h-px bg-hairline" />}
          <div className="px-1 py-0.5">
            <div className="mb-1 flex items-center gap-1.5 px-1">
              <span className="text-micro font-medium text-l3">子 Agent</span>
              <span className="rounded-full bg-inset px-1.5 py-0.25 text-micro tabular-nums text-l3">
                {subagents.length}
              </span>
              {subagents.length > 3 && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    work.onOpenTasks({ filter: "subagents" });
                  }}
                  className="ml-auto text-micro text-l4 transition-colors hover:text-l1"
                >
                  查看全部
                </button>
              )}
            </div>
            <div className="flex flex-col gap-0.5">
              {subagents.slice(0, 3).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  title={item.detail ? `${item.title} (${item.detail})` : item.title}
                  onClick={() => {
                    onClose();
                    work.onOpenTasks({ filter: "subagents", itemId: item.id });
                  }}
                  className="flex h-7 w-full items-center gap-2 rounded-lg px-1.5 text-left text-xs text-l1 transition-colors hover:bg-hover"
                >
                  <OverviewStatusIcon status={item.status} unknown={item.unknown} />
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                  {item.status === "running" && item.childStepCount > 0 && (
                    <span className="shrink-0 text-micro tabular-nums text-l4">
                      {item.childStepCount} 步
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {/* 底部：后台任务与本地端口（优先展示活跃无头运行 / 后台命令 / 本地端口，最多 3 条 + 查看全部；空闲完全隐藏） */}
      {work && detailedBgTotal > 0 ? (
        <>
          {hasBeforeBg && <div className="my-1.5 h-px bg-hairline" />}
          <div className="px-1 py-0.5">
            <div className="mb-1 flex items-center gap-1.5 px-1">
              <span className="text-micro font-medium text-l3">后台任务</span>
              <span className="rounded-full bg-inset px-1.5 py-0.25 text-micro tabular-nums text-l3">
                {detailedBgTotal}
              </span>
            </div>
            <div className="flex flex-col gap-0.5">
              {(() => {
                type PreviewRow = {
                  key: string;
                  kind: "run" | "port" | "task";
                  title: string;
                  running?: boolean;
                  failed?: boolean;
                  filter: RightPaneTaskFilter;
                  itemId?: string;
                };
                const rows: PreviewRow[] = [];
                for (const run of bgRunsList) {
                  rows.push({
                    key: `run:${run.id}`,
                    kind: "run",
                    title: run.taskRef || run.projectRoot || "AI 后台任务",
                    running: true,
                    filter: "tasks",
                  });
                }
                for (const task of sessionBgTasks) {
                  if (task.status === "running") {
                    rows.push({
                      key: `task:${task.id}`,
                      kind: "task",
                      title: task.title,
                      running: true,
                      filter: "tasks",
                      itemId: task.id,
                    });
                  }
                }
                for (const port of bgPortsList) {
                  rows.push({
                    key: `port:${port.pid}-${port.port}`,
                    kind: "port",
                    title: `:${port.port} ${port.process || "本地服务"}`,
                    running: true,
                    filter: "ports",
                  });
                }
                for (const task of sessionBgTasks) {
                  if (task.status !== "running") {
                    rows.push({
                      key: `task:${task.id}`,
                      kind: "task",
                      title: task.title,
                      failed: task.status === "failed",
                      filter: "tasks",
                      itemId: task.id,
                    });
                  }
                }
                return rows.slice(0, 3).map((row) => (
                  <button
                    key={row.key}
                    type="button"
                    role="menuitem"
                    title={row.title}
                    onClick={() => {
                      onClose();
                      work.onOpenTasks({ filter: row.filter, itemId: row.itemId });
                    }}
                    className="flex h-7 w-full items-center gap-2 rounded-lg px-1.5 text-left text-xs text-l1 transition-colors hover:bg-hover"
                  >
                    {row.kind === "task" ? (
                      <TerminalIcon
                        size={13}
                        strokeWidth={1.8}
                        className={`shrink-0 ${
                          row.running
                            ? "text-cta-pill-text"
                            : row.failed
                              ? "text-err-text"
                              : "text-l4"
                        }`}
                        aria-hidden="true"
                      />
                    ) : (
                      <span
                        className={`ml-0.5 size-1.5 shrink-0 rounded-full ${
                          row.kind === "run" ? "animate-pulse bg-cta" : "bg-ok-text"
                        }`}
                        aria-hidden="true"
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate">{row.title}</span>
                  </button>
                ));
              })()}
            </div>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                work.onOpenTasks({ filter: "all" });
              }}
              className="mt-0.5 flex h-7 w-full items-center rounded-lg px-1.5 text-left text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              查看全部
            </button>
          </div>
        </>
      ) : (
        bgTotal > 0 && (
          <>
            {hasBeforeBg && <div className="my-1.5 h-px bg-hairline" />}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                onSelect("tasks");
              }}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
            >
              <Activity size={14} strokeWidth={1.8} className="shrink-0 text-ok-text" aria-hidden="true" />
              <span className="shrink-0 whitespace-nowrap">后台任务与端口</span>
              <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-micro text-ok-text">
                <span>{bgTotal} 运行中</span>
                <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />
              </span>
            </button>
          </>
        )
      )}
    </div>
  );

  return isPane ? content : portalTarget ? createPortal(content, portalTarget) : null;
}
