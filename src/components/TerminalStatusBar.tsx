import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, GitBranch, GitMerge } from "lucide-react";
import { fmtTokensZh, usageTitle, usageTotal } from "../token-format";
import { invoke } from "@tauri-apps/api/core";
import { AGENTS } from "../types";
import { isTerminalIdle } from "../terminal-welcome";
import { useRuntimeModelEffort } from "../runtime-model-effort";
import ContextRing from "./ContextRing";
import { contextTarget } from "../auto-compact";
import type { ChatChannelSnapshot } from "../chat-channel";
import type { ContextSnapshot } from "../composer-assist";
import {
  breakdownRequest,
  contextUsageSupported,
  estimateLocalBreakdown,
  type LocalBreakdownMessage,
} from "../context-breakdown";
import { slashCommandsFor } from "../slash-commands";
import type { DetectResult, GitCommitResultDto, SessionUsageDto } from "../types";
import type { GitSummary } from "./GitPanel";
import type { TabStatus } from "../pages/TerminalPage";
import { pollEvery } from "../polling";

/**
 * 终端底部状态栏（胶囊化）：32px 固置于终端 pane 内部下缘，与终端同底同色。
 * 未启动（无 PTY）只留状态点 + 目录胶囊——agent/配置/模型与启动栏去重，切模型芯片
 * 启动后才出现（未启动点了也无效）。进程存活后：
 * 左区 = 状态圆点 + agent · 配置 · 模型（可点切）+ 思考强度 step 滑块；
 * 中区 = git 连体胶囊（分支/变更 + Commit & Push：AI 生成提交信息→提交并推送→Toast 预览）；
 * 右区 = 运行时长 · 本会话 token（等宽小字）。
 * 切换类控件只写 TUI 命令、不回读 CLI 内部状态——模型名按用户切的选择显示（内存态）。
 * chat 变体（2026-09-13）：聊天页（非 peek）不再沿用「与 xterm 同底」的终端语言——
 * 底色改涂 var(--color-canvas) 与聊天画布同源（消除两套深色相接的色差缝），
 * 内容与输入卡同一条中轴（.ccode-chat-column），模型胶囊统一成目录胶囊的灰调（蓝色强调只留给状态点）；
 * 几何不变（32px 恒定，切层不改终端行列数），终端模式完全不动。
 */

/** 状态栏配色（取自建端主题的 buildXtermTheme 结果，与终端画面同底同色） */
export interface StatusBarColors {
  background: string;
  foreground: string;
  green: string;
  red: string;
  yellow: string;
  blue: string;
}

/** token 计数紧凑格式化（状态栏与右栏会话底条共用） */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** 状态栏窄于这个宽度按窄栏排（阅读区右栏默认约 450px，终端页单栏远宽于此） */
const STATUS_BAR_NARROW_PX = 560;

export default function TerminalStatusBar({
  status,
  fallbackCwd,
  profileId,
  profileName,
  profileModels,
  launchModel,
  modelSwitch,
  effort,
  git,
  mergeReady,
  gitCwd,
  /** TUI 的 Enter 要 CSI-u 形式（kitty 键盘协议；kimi） */
  submitCsiU,
  onOpenGit,
  onGenerateMsg,
  onCommitPush,
  onCwdChange,
  onTermLog,
  colors,
  variant = "terminal",
  onTuiCommand,
  contextUsed = null,
  contextWindowFallback = null,
  contextSnapshot = null,
  contextMessages = null,
  onRelaunch,
  tabId = null,
  channel = null,
  chatMetaRef,
  chatEmpty,
  fallbackAgentId = null,
  fallbackSessionId = null,
}: {
  /** null = 终端尚未上报（刚挂载）：显示 cwd + 未启动占位 */
  status: TabStatus | null;
  fallbackCwd: string;
  profileId: string | null;
  profileName: string | null;
  profileModels: string[];
  /** 启动时注入的模型；求交不跟 CLI 内 /model */
  launchModel: string | null;
  modelSwitch: DetectResult["modelSwitch"];
  effort: DetectResult["effort"];
  git: GitSummary | null;
  mergeReady: string[];
  /** git 胶囊操作的目标目录（gitPanelCwd：跟随文件树的根） */
  gitCwd: string;
  submitCsiU: boolean;
  onOpenGit: () => void;
  /** Commit & Push 流程第一步：AI 生成提交信息（style = 分割菜单的风格偏好，空串 = 默认） */
  onGenerateMsg: (style: string) => Promise<string>;
  /** Commit & Push 流程第二步：以确认的信息提交 + 推送，返回结果（hash 用于成功态显示） */
  onCommitPush: (msg: string) => Promise<GitCommitResultDto>;
  /** 浮层改工作目录（仅未启动时可用；运行/shell 中由 pty_get_cwd 回写跟随） */
  onCwdChange?: (cwd: string) => void;
  /** 往终端画面写一行浅灰日志（防黑盒：Commit & Push 流程的每步都回显） */
  onTermLog: (line: string) => void;
  colors: StatusBarColors;
  /** terminal（默认）= 与 xterm 画布同底无缝卡；chat = 聊天页原生变体（画布同色 + 居中列 + 灰调胶囊） */
  variant?: "terminal" | "chat";
  /** 写一条 TUI 命令（标签动作 runTuiCommand：写完盯屏，CLI 弹确认菜单时聊天层给按钮）；缺省直写 PTY */
  onTuiCommand?: (cmd: string) => void;
  /** 上一轮请求喂进去的 token（输入 + 缓存）：两种变体右区都画上下文用量圆环（聊天变体 2026-10-23 起由这里画，模型芯片挂进来时不再自己画） */
  contextUsed?: number | null;
  /** 原生通道上报的上下文窗口上限兜底（当模型能力库不知道窗口大小时，如部分 ACP 家） */
  contextWindowFallback?: number | null;
  /** 上一轮上下文快照（缓存复用 / 本步新增 / 压缩次数） */
  contextSnapshot?: ContextSnapshot | null;
  /** 当前对话消息（供悬停上下文饼盘时纯前端秒算分类明细，不起子进程） */
  contextMessages?: readonly LocalBreakdownMessage[] | null;
  /** 停下 Agent、带新模型 / 思考档接回原对话（会写回 CLI 全局配置的切换走这条，switch-strategy.ts） */
  onRelaunch?: (patch: { model?: string; effort?: string | null }) => void;
  /** 标签 id 与旁路快照：上下文圆环据此直接向 CLI 要分类 */
  tabId?: string | null;
  channel?: ChatChannelSnapshot | null;
  /**
   * 聊天变体留给聊天层的两格（2026-10-23 用户：输入框底下只要一行）：左「权限 · 项目」、右「模型 · 思考」，
   * ChatSurface 用 portal 挂进来（芯片的状态都在聊天层）。终端变体不留
   */
  chatMetaRef?: (side: "left" | "right", el: HTMLElement | null) => void;
  /** 聊天层是否处于居中空态（或空态沉底滑动中）：仅此时隐藏状态栏自身元素，其余时刻常显目录与上下文饼盘 */
  chatEmpty?: boolean;
  /** 终端尚未启动时的回退 Agent / 会话 ID（供未启动的旧对话直接悬停看本地上下文明细） */
  fallbackAgentId?: string | null;
  fallbackSessionId?: string | null;
}) {
  const agentLabel = status
    ? (AGENTS.find((a) => a.id === status.agentId)?.label ?? status.agentId)
    : null;
  const fg = colors.foreground;
  const dim = `${fg}99`; // 60% 弱化
  const faint = `${fg}66`; // 40% 最弱
  const chat = variant === "chat";
  // 浮层底：终端变体沿用 xterm 底色（与画面同源）；chat 变体走主题 raised 令牌（与聊天浮层同语言）
  const floatBg = chat ? "var(--color-raised)" : colors.background;

  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const rt = useRuntimeModelEffort({
    status,
    profileId,
    launchModel,
    modelSwitch,
    effort,
    submitCsiU,
    send: onTuiCommand,
    relaunch: onRelaunch,
  });
  const {
    shownModel,
    writeCmd,
    combo,
    effortLive,
    levels,
    knownEffort,
    effortSeenDefault,
    effortIdx,
    effortLabel,
  } = rt;
  const [effortMenuOpen, setEffortMenuOpen] = useState(false);
  function pickModel(m: string) {
    setModelMenuOpen(false);
    rt.pickModel(m);
  }

  const running = status?.running ?? false;
  const startedAt = status?.startedAt ?? null;

  // 本会话 token：60s 轮询 + 注意力跃迁时即刷；无会话关联不显示
  const [usage, setUsage] = useState<SessionUsageDto | null>(null);
  const sessionId = status?.sessionId ?? null;
  const attention = status?.attention ?? null;
  const usageAgent = status?.agentId ?? "";
  useEffect(() => {
    if (!sessionId) {
      setUsage(null);
      return;
    }
    let stale = false;
    const pull = () => {
      invoke<SessionUsageDto>("session_usage", {
        agent: usageAgent,
        sessionId,
      })
        .then((u) => {
          if (!stale) setUsage(u);
        })
        .catch(() => {});
    };
    pull();
    const unpoll = pollEvery(pull, 60_000);
    return () => {
      stale = true;
      unpoll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, usageAgent, attention]);


  // ===== Commit & Push 状态机：idle → generating → review(倒计时) → pushing → success =====
  type CpPhase = "idle" | "generating" | "review" | "pushing" | "success";
  const [phase, setPhase] = useState<CpPhase>("idle");
  const [msg, setMsg] = useState(""); // 生成的提交信息（review 里可改）
  const [editMsg, setEditMsg] = useState(""); // ✎ 编辑中的副本
  const [editing, setEditing] = useState(false);
  const [countPct, setCountPct] = useState(100); // review 倒计时进度（100→0）
  const [paused, setPaused] = useState(false); // hover 气泡暂停倒计时
  const [mode, setMode] = useState<"auto" | "dry">(() =>
    typeof localStorage !== "undefined" &&
    localStorage.getItem("ccode.commitPushMode") === "dry"
      ? "dry"
      : "auto",
  );
  const [stylePref, setStylePref] = useState(() =>
    typeof localStorage !== "undefined"
      ? (localStorage.getItem("ccode.commitStyle") ?? "")
      : "",
  );
  const [splitOpen, setSplitOpen] = useState(false);
  const [successHash, setSuccessHash] = useState<string | null>(null);
  const [errToast, setErrToast] = useState<string | null>(null);
  const snapRef = useRef({ files: 0, add: 0, del: 0 }); // 生成时的变更快照（气泡摘要）

  function switchMode(m: "auto" | "dry") {
    setMode(m);
    try {
      localStorage.setItem("ccode.commitPushMode", m);
    } catch {}
  }
  function saveStyle(s: string) {
    setStylePref(s);
    try {
      localStorage.setItem("ccode.commitStyle", s);
    } catch {}
  }

  function reset() {
    setPhase("idle");
    setEditing(false);
    setSplitOpen(false);
  }

  async function startGenerate() {
    if (phase !== "idle" || !git) return;
    snapRef.current = { files: git.files.length, add: git.add, del: git.del };
    setPhase("generating");
    onTermLog("[Agent] Analyzing git diff…");
    try {
      const m = await onGenerateMsg(stylePref);
      setMsg(m);
      setEditMsg(m);
      onTermLog(`[Agent] Commit message: "${m.split("\n")[0]}"`);
      setCountPct(100);
      setPaused(false);
      setPhase("review");
    } catch (e) {
      setErrToast(`生成提交信息失败：${String(e)}`);
      setPhase("idle");
    }
  }

  async function execute() {
    setPhase("pushing");
    onTermLog(`[Agent] Executing: git commit && git push`);
    try {
      const res = await onCommitPush(editMsg);
      if (res.failedPhase === "push") {
        // 提交已成、推送失败：不算成功态，红 Toast 告知可直接用「⇧ 推送」重试
        setErrToast("提交已完成，但推送失败——状态栏「⇧ 推送」可直接重试");
        onTermLog("[Agent] 提交完成，推送失败（可单独重试推送）");
        setPhase("idle");
        return;
      }
      setSuccessHash(res.hash);
      setPhase("success");
      onTermLog(`[Agent] ${res.message}${res.hash ? ` [${res.hash}]` : ""}`);
      setTimeout(reset, 2000);
    } catch (e) {
      setErrToast(`提交/推送失败：${String(e)}`);
      onTermLog(`[Agent] 失败：${String(e)}`);
      setPhase("idle");
    }
  }

  // review 倒计时（auto 模式 3s）：hover 气泡或编辑提交信息时暂停；Dry Run 模式停在预览不自动执行
  useEffect(() => {
    if (phase !== "review" || mode !== "auto" || paused || editing) return;
    const started = Date.now();
    const from = countPct;
    const t = setInterval(() => {
      const left = from - ((Date.now() - started) / 3000) * 100;
      if (left <= 0) {
        clearInterval(t);
        void execute();
      } else {
        setCountPct(left);
      }
    }, 50);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // editing 必须在依赖里：否则进入编辑态后旧闭包里的倒计时继续跑，到点提交旧文案
  }, [phase, mode, paused, editing]);

  // Esc 取消（generating/review）、Enter 立即执行（review）
  useEffect(() => {
    if (phase !== "generating" && phase !== "review") return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (editing) {
          // 焦点在编辑框里：交给输入框自己处理（退出编辑、还原原文），不取消整个流程；
          // 焦点已不在编辑框（点了别处）：Esc 退出编辑态，保留已改文案
          const t = e.target as HTMLElement | null;
          if (t && t.tagName === "INPUT") return;
          setEditing(false);
          return;
        }
        e.stopPropagation();
        reset();
      } else if (e.key === "Enter" && phase === "review" && !editing) {
        // 焦点在 md 预览编辑器（monaco）里：Enter 是换行/续列表的编辑键，
        // 不当「立即执行」评审动作（一次按键双动作，2026-10-14 审查补守卫）
        const t = e.target as HTMLElement | null;
        if (t && t.closest(".monaco-editor")) return;
        e.preventDefault();
        void execute();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, editing, editMsg]);

  // 纯推送（无改动有 ahead）与错误 Toast 的自动消隐
  const [pushBusy, setPushBusy] = useState(false);
  async function pushOnly() {
    if (pushBusy) return;
    setPushBusy(true);
    onTermLog("[Agent] git push");
    try {
      await invoke<string>("git_push", { cwd: gitCwd });
      onTermLog("[Agent] 已推送到远程");
    } catch (e) {
      setErrToast(`推送失败：${String(e)}`);
    } finally {
      setPushBusy(false);
    }
  }
  useEffect(() => {
    if (!errToast) return;
    const t = setTimeout(() => setErrToast(null), 4000);
    return () => clearTimeout(t);
  }, [errToast]);

  const dotColor = !status
    ? faint
    : attention === "confirm"
      ? colors.yellow
      : attention === "working" || status.running
        ? colors.blue
        : attention === "done"
          ? colors.green
          : faint;
  const dotTitle = !status
    ? "未启动"
    : attention === "confirm"
      ? "待确认"
      : attention === "working" || status.running
        ? "工作中"
        : attention === "done"
          ? "完成"
          : status.shell
            ? startedAt != null
              ? "Agent 已退出（Shell 运行中）"
              : "Shell 运行中"
            : "已退出";

  const hasGit = !!(git?.isRepo && (git.files.length > 0 || git.ahead > 0));
  // Agent 正在本标签干活时禁用提交段：中途提交会把半成品存进历史，还可能与 Agent 自己的收尾提交相撞；
  // 此前只看「有没有改动」，Agent 工作中按钮照常亮着（用户实测误以为「可提交」）。
  // 只拦「正在干」（工作中 / 等你确认），不拦「进程开着」：CLI 停在提示符等你说话时照样能提交——
  // 原先按 running（进程活着）拦，开着对话就永远提交不了（2026-10-23 用户截图）
  const agentBusy = status?.running === true && (attention === "working" || attention === "confirm");
  const hasCommittable = !!git?.isRepo && git.files.length > 0;
  // 无未提交改动但有未推送提交时，右段退化为纯推送（同改动面板「保存并推送」的推送半段）
  const canPushOnly = !hasCommittable && !!git?.isRepo && git.ahead > 0;
  const cwdRaw = status?.cwd ?? fallbackCwd;
  const cwdBase =
    cwdRaw.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? cwdRaw;
  const isScratch = /[\\/]ccode[\\/]scratch[\\/]?$/i.test(cwdRaw);
  // 目录浮层改路径：仅未启动可编辑；进程存活期间 cwd 由 pty_get_cwd 回写跟随（shell 里 cd 即可）
  const cwdLocked = !!status?.ptyId;
  const idle = isTerminalIdle(status);
  // 聊天变体处于居中空态（或空态沉底滑落中）时栏里自己的东西不画，只留给聊天层；
  // 一旦落地或打开已有历史对话，即使终端尚未启动也立刻展示目录与上下文饼盘，避免启动期消失再闪回
  const ownHidden = chat && (chatEmpty ?? !status?.ptyId);
  const chatMetaLeftRef = useCallback((el: HTMLSpanElement | null) => chatMetaRef?.("left", el), [chatMetaRef]);
  const chatMetaRightRef = useCallback((el: HTMLSpanElement | null) => chatMetaRef?.("right", el), [chatMetaRef]);
  // 上下文用量饼盘：窗口大小来自模型能力库；聊天层仅对会话记录逐轮 usage 的 7 家常显 0%（Grok / CodeBuddy / Cursor 不卡在 0%），
  // 终端变体仍只在有实际用量时画
  const effAgent = status?.agentId ?? fallbackAgentId ?? "";
  const effWindow = combo?.context ?? contextWindowFallback ?? null;
  const ring =
    effWindow && (contextUsed || (chat && contextUsageSupported(effAgent)))
      ? { ratio: Math.min(1, (contextUsed ?? 0) / effWindow), window: effWindow }
      : null;
  const localBreakdown = useMemo(
    () =>
      contextUsed && contextUsed > 0 && contextMessages && contextMessages.length > 0
        ? estimateLocalBreakdown(contextMessages, contextUsed, ring?.window ?? null)
        : null,
    [contextMessages, contextUsed, ring?.window],
  );
  const breakdownTarget = status?.sessionId
    ? status
    : fallbackAgentId && fallbackSessionId && profileId
      ? {
          agentId: fallbackAgentId,
          profileId,
          cwd: cwdRaw,
          sessionId: fallbackSessionId,
          launchModel: launchModel ?? null,
          model: shownModel || launchModel || "",
        }
      : null;
  const compact =
    running && onTuiCommand && status && slashCommandsFor(status.agentId).some((c) => c.cmd === "/compact")
      ? () => onTuiCommand("/compact")
      : null;
  // 底栏不再单写的两件事收进圆环点开的浮层（2026-10-23 进悬停，2026-11-20 挪进浮层）：这段对话累计多少、经哪条连接
  const ringTotalTokens = usage && usageTotal(usage) > 0 ? fmtTokensZh(usageTotal(usage)) : null;
  // 连接名就是 Agent 名（官方账号）时不重复写
  const ringTarget = contextTarget(tabId, status, channel);
  const ringProfileName = profileName && profileName !== agentLabel ? profileName : null;
  const [cwdMenuOpen, setCwdMenuOpen] = useState(false);
  const [cwdDraft, setCwdDraft] = useState("");

  // 窄栏（阅读区右栏、窄分屏）：一行放不下时各段不能收缩，会互相叠字——只留状态点、Agent、
  // 模型、目录、时长与上下文环，连接名 / 思考档 / token 收掉，模型与目录限宽截断。
  // 量自己的宽度（节点会被搬进阅读区右栏，搬移后 RO 照样报）
  const rootRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth > 0 && el.clientWidth < STATUS_BAR_NARROW_PX);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div
      ref={rootRef}
      className={`relative h-8 shrink-0 overflow-visible rounded-b-xl text-micro whitespace-nowrap select-none ${
        // chat 变体通栏涂画布色（上方 ChatSurface 同为 bg-canvas，接缝消失），
        // px-4 + 内层 .ccode-chat-column 与 ChatComposer 同构，内容与输入卡同一左缘。
        // 终端变体用 xterm 同源底色，下圆角和画面的上圆角拼成一张卡。
        chat ? "w-full bg-canvas px-4" : "w-full px-3"
      }`}
      style={{
        background: chat ? "var(--color-canvas)" : colors.background,
        color: fg,
      }}
    >
      <div
        // 聊天变体未启动时栏里自己的东西（目录 / git / 用量）不画（2026-10-23 运行页审查）：和输入框旁的项目芯片说的是同一件事；
        // 留给聊天层的两格照常在（芯片在居中空态时画在输入框下面，不挂进来）。高度照留，开聊时终端几何不跳
        className={`flex h-full min-w-0 items-center gap-2.5 ${
          chat ? "ccode-chat-column mx-auto w-full" : ""
        }`}
      >
      {/* 聊天层的「权限 · 项目」挂在最左（ChatSurface metaSlots）。两格都给 18px 行高：挂进来的按钮 font: inherit
          拿到状态栏 text-micro 的 15px 行高，里面 truncate 会把 Windows 字体更深的下伸部（g / y / p）裁掉
         （2026-11-16 用户 Windows 实测模型芯片「glm」） */}
      {chat && chatMetaRef && (
        <span ref={chatMetaLeftRef} className="flex min-w-0 shrink items-center gap-0.5 leading-[18px] empty:hidden" />
      )}
      {/* 左区：状态圆点 + agent · 配置 · 模型 + 思考滑块。聊天变体不画（2026-10-22 状态栏去重）：
          在回复 / 已停下对话末尾已经说了，Agent 看输入框模型芯片的品牌色圆点，模型思考在输入框里，连接挪到右边 */}
      {!chat && (
      <span
        className="flex min-w-0 items-center gap-2 font-mono"
        style={{ color: dim }}
      >
        <span
          className="inline-block size-2 shrink-0 rounded-full"
          style={{
            background: dotColor,
            boxShadow: status?.running ? `0 0 5px 1px ${dotColor}88` : "none",
          }}
          title={dotTitle}
        />
        {!idle && agentLabel && <span style={{ color: fg }}>{agentLabel}</span>}
        {!idle && profileName && !narrow && (
          <span className="truncate">· {profileName}</span>
        )}
        {/* 聊天变体不摆模型 / 思考：它们在输入框右侧的「模型 · 思考」芯片里（2026-10-17），同一件事只放一处 */}
        {!idle && !chat && shownModel &&
          ((modelSwitch || rt.modelByRelaunch) && profileModels.length > 0 ? (
            // 会写回 CLI 全局配置的家（Codex 选择器、Claude / Grok /model）改走重开接回：底栏自己列连接里的模型
            modelSwitch?.kind === "picker" && !rt.modelByRelaunch && !rt.modelDirect ? (
              /* picker 档（codex /model、opencode /models）不摆模型菜单：
                 两家 CLI 的切换命令都不吃参数（codex 源码 supports_inline_args
                 不含 Model；opencode run 无参），点哪个模型都只是唤选择器——
                 菜单长得像直选却是假的。点芯片直接唤，少一跳也不误导 */
              <button
                type="button"
                onClick={() => writeCmd(modelSwitch.command)}
                disabled={!status?.ptyId}
                title={
                  status?.ptyId
                    ? "在终端打开模型选择器（这家 CLI 不支持带参直切，模型去选择器里选）"
                    : "启动终端后可切换模型"
                }
                className={`rounded-full border-0 px-2 py-0.5 font-mono${narrow ? " max-w-[8rem] truncate align-middle" : ""}`}
                style={{
                  color: chat ? dim : fg,
                  background: `${fg}0f`,
                  opacity: status?.ptyId ? 1 : 0.5,
                  cursor: status?.ptyId ? "pointer" : "default",
                }}
              >
                {shownModel}
              </button>
            ) : (
              <span className="relative">
                <button
                  type="button"
                  onClick={() => setModelMenuOpen((v) => !v)}
                  disabled={!status?.ptyId}
                  title={
                    !status?.ptyId
                      ? "启动终端后可切换模型"
                      : rt.modelWaitsForTurn && rt.relaunchBlocked
                        ? "正在生成，等这一轮结束再换模型"
                        : rt.modelByRelaunch
                          ? "切换模型（停下 Agent，用新模型接回这段对话；不改它的全局配置）"
                          : "切换模型（写入终端执行）"
                  }
                  aria-expanded={modelMenuOpen}
                  className={`rounded-full border-0 px-2 py-0.5 font-mono${narrow ? " max-w-[8rem] truncate align-middle" : ""}`}
                  style={{
                    // 不用蓝色强调：与目录胶囊同一套灰调语法（彩色只留给状态点与增删数）
                    color: chat ? dim : fg,
                    background: chat && modelMenuOpen ? `${fg}1a` : `${fg}0f`,
                    opacity: status?.ptyId ? 1 : 0.5,
                    cursor: status?.ptyId ? "pointer" : "default",
                  }}
                >
                  {shownModel} ▾
                </button>
                {modelMenuOpen && (
                  <>
                    <div
                      className="fixed inset-0 z-40"
                      onClick={() => setModelMenuOpen(false)}
                    />
                    <ul
                      className="absolute bottom-full left-0 z-50 mb-1 max-h-56 w-56 overflow-auto rounded-md border p-1"
                      style={{
                        background: floatBg,
                        borderColor: `${fg}33`,
                      }}
                    >
                      {profileModels.map((m) => (
                        <li key={m}>
                          <button
                            type="button"
                            onClick={() => pickModel(m)}
                            disabled={rt.modelWaitsForTurn && rt.relaunchBlocked}
                            className="flex w-full items-center gap-1 rounded-sm px-2 py-1 text-left font-mono text-micro disabled:opacity-50"
                            style={{ color: m === shownModel ? fg : dim }}
                            onMouseEnter={(e) => {
                              e.currentTarget.style.background = `${fg}1a`;
                            }}
                            onMouseLeave={(e) => {
                              e.currentTarget.style.background = "transparent";
                            }}
                          >
                            {m}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </span>
            )
          ) : (
            <span className="truncate">· {shownModel}</span>
          ))}
        {/* 思考强度：档位表 ≥2 = step 滑块直切（claude）；空档位表 = chip 唤 TUI 选择器（kimi） */}
        {!idle && combo?.mixedModelsNote && (
          <span className="ml-1 truncate" style={{ color: faint }} title={combo.mixedModelsNote}>
            换模请重开
          </span>
        )}
        {/* 思考档：与模型同款胶囊，点开列档位、点一下即切（2026-11-12 用户嫌内嵌渐变滑块丑，改菜单）。
            只写命令 / 重开、不先点亮，以屏上回显为准（同输入框芯片 setEffortLevel） */}
        {!chat && !narrow && rt.effortSwitchable && running && (
          <span className="relative">
            <button
              type="button"
              onClick={() => setEffortMenuOpen((v) => !v)}
              aria-expanded={effortMenuOpen}
              title={
                knownEffort
                  ? `思考强度：${effortLabel}（点开换档，选中即写入终端生效）`
                  : "启动时没有指定思考强度，用的是 CLI 自己的默认（点开换档）"
              }
              className="rounded-full border-0 px-2 py-0.5 font-mono"
              style={{
                color: dim,
                background: effortMenuOpen ? `${fg}1a` : `${fg}0f`,
                cursor: "pointer",
              }}
            >
              思考 <span style={{ color: effortIdx >= 0 ? fg : faint }}>{effortLabel}</span> ▾
            </button>
            {effortMenuOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setEffortMenuOpen(false)} />
                <ul
                  className="absolute bottom-full left-0 z-50 mb-1 min-w-32 rounded-md border p-1"
                  style={{ background: floatBg, borderColor: `${fg}33` }}
                >
                  {rt.effortByRelaunch && (
                    <li key="__default__">
                      <button
                        type="button"
                        onClick={() => {
                          setEffortMenuOpen(false);
                          if (knownEffort !== null) rt.setEffortLevel("");
                        }}
                        className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left font-mono text-micro"
                        style={{ color: knownEffort === null ? fg : dim }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.background = `${fg}1a`;
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.background = "transparent";
                        }}
                      >
                        <span className="min-w-0 flex-1">默认</span>
                        <span className="w-3 shrink-0 text-right">{knownEffort === null ? "✓" : ""}</span>
                      </button>
                    </li>
                  )}
                  {levels.map((lv, i) => (
                    <li key={lv}>
                      <button
                        type="button"
                        onClick={() => {
                          setEffortMenuOpen(false);
                          if (i !== effortIdx) rt.setEffortLevel(lv);
                        }}
                        className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left font-mono text-micro"
                        style={{ color: i === effortIdx ? fg : dim }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.background = `${fg}1a`;
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.background = "transparent";
                        }}
                      >
                        <span className="min-w-0 flex-1">{lv}</span>
                        <span className="w-3 shrink-0 text-right">{i === effortIdx ? "✓" : ""}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </span>
        )}
        {!chat && !narrow && effortLive && running && levels.length <= 1 && (
          <button
            type="button"
            onClick={() => writeCmd(effortLive.command)}
            title={
              knownEffort
                ? `思考档位：${knownEffort}（点开终端里的选择器切换）`
                : "切换思考档位（在终端里打开选择器）"
            }
            className="cursor-pointer rounded-full border-0 px-2 py-0.5 font-mono"
            style={{ color: dim, background: `${fg}0f` }}
          >
            思考 <span style={{ color: knownEffort ? fg : faint }}>{knownEffort ?? "默认"}</span> ▾
          </button>
        )}
        {/* 底栏不能切档的 CLI（Codex / OpenCode / CodeBuddy…）也如实写出当前档：
            屏上认出的 > 本次覆盖 > 注入的开场档；屏上明写 default 写「默认」。只读，切换去 CLI 自己的入口 */}
        {!chat &&
          !narrow &&
          !effortLive &&
          !rt.effortSwitchable &&
          running &&
          combo?.thinking &&
          (knownEffort || effortSeenDefault) && (
            <span
              className="font-mono"
              style={{ color: faint }}
              title={
                knownEffort
                  ? `思考档位：${knownEffort}（这个客户端在 Mesa 底栏不能切换，到它自己的模型/思考设置里改）`
                  : "客户端显示没有指定思考档，用的是它自己的默认"
              }
            >
              思考 <span style={{ color: knownEffort ? dim : faint }}>{knownEffort ?? "默认"}</span>
            </span>
          )}
      </span>
      )}

      {/* 中区：目录胶囊常驻（点击浮层改目录，仅未启动可编辑）+ git 连体胶囊（有改动/未推送时）。
          终端内 TUI 自己那行状态是字符流删不掉，底栏侧把路径做出辨识度即是冗余的解。
          聊天变体不画目录（输入框的项目芯片管选、开聊后不能换）；不是 git 仓库时只写项目名 / 随手聊（不带图标，2026-10-23） */}
      {chat && !ownHidden && !git?.isRepo && (
        <span className="min-w-0 truncate text-l4" title={cwdRaw}>
          {isScratch ? "随手聊" : cwdBase}
        </span>
      )}
      {!chat && (
      <span className="relative">
        <button
          type="button"
          onClick={() => {
            if (cwdLocked || !onCwdChange) return;
            setCwdDraft(cwdRaw);
            setCwdMenuOpen((v) => !v);
          }}
          title={
            cwdLocked
              ? `${cwdRaw}\n运行中不能改目录（shell 里 cd 即可）`
              : `${cwdRaw}\n点击修改工作目录`
          }
          className="flex items-center gap-1 rounded-full px-2 py-0.5 font-mono"
          style={{
            background: cwdMenuOpen ? `${fg}1a` : `${fg}0f`,
            color: dim,
            cursor: cwdLocked || !onCwdChange ? "default" : "pointer",
          }}
        >
          <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          <span className={narrow ? "min-w-0 max-w-[8rem] truncate" : undefined}>{cwdBase}</span>
        </button>
        {cwdMenuOpen && !cwdLocked && onCwdChange && (
          <>
            <div
              className="fixed inset-0 z-40"
              onClick={() => setCwdMenuOpen(false)}
            />
              <div
                className="ccode-float-surface absolute bottom-full left-0 z-50 mb-1 w-72 rounded-md border p-2"
                style={{
                  borderColor: `${fg}33`,
                  background: floatBg,
                }}
              >
              <div className="mb-1" style={{ color: faint }}>
                工作目录（启动前生效，支持 ~）
              </div>
              <input
                autoFocus
                value={cwdDraft}
                onChange={(e) => setCwdDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const v = cwdDraft.trim();
                    if (v) onCwdChange(v);
                    setCwdMenuOpen(false);
                  }
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setCwdMenuOpen(false);
                  }
                }}
                placeholder="如 ~/work/myproject"
                className="w-full rounded-sm border bg-transparent px-1.5 py-1 font-mono text-micro outline-none"
                style={{ borderColor: `${fg}33`, color: fg }}
              />
            </div>
          </>
        )}
      </span>
      )}
      {((chat && !ownHidden && git?.isRepo) || (!chat && !idle && hasGit)) && (
        /* 外包一层 relative 给浮层做锚（菜单右对齐 ▾、气泡左对齐胶囊左缘）；
           内层胶囊保持 overflow-hidden 裁圆角；min-w-0 允许窄窗时收缩防溢出右栏 */
        <span className="relative min-w-0">
        {chat ? (
          /* 聊天变体（2026-10-23 用户：这些信息都要放在聊天层吗）：只留「分支 + 增删」一项，点开改动面板。
             文件数、↑↓ 未推送 / 待拉取收进悬停；「提交…」与提交设置不放聊天层——提交只在改动面板一处做
             （终端变体的提交胶囊不变）。干净时只写分支，不写「无改动」 */
          <button
            type="button"
            onClick={onOpenGit}
            title={[
              git!.files.length > 0 ? `${git!.files.length} 个文件有改动` : "没有未提交的改动",
              git!.ahead > 0 ? `${git!.ahead} 个提交还没推送` : null,
              git!.behind > 0 ? `远程有 ${git!.behind} 个新提交还没拉取` : null,
              "点击打开改动面板：看 diff、提交、推送",
            ]
              .filter(Boolean)
              .join("\n")}
            className="flex min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-l3 hover:text-l1"
          >
            <span className="flex min-w-0 items-center gap-1 text-l2">
              <GitBranch size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
              <span className="min-w-0 max-w-[10rem] truncate">{git!.branch || "HEAD"}</span>
            </span>
            {git!.files.length > 0 && (
              <span className="flex shrink-0 items-center gap-1 tabular-nums">
                <span className="text-add">+{git!.add}</span>
                <span className="text-del">−{git!.del}</span>
              </span>
            )}
          </button>
        ) : (
        <span
          className="flex items-stretch overflow-hidden rounded-full font-mono"
          style={{ border: `1px solid ${fg}22` }}
        >
          <button
            type="button"
            onClick={onOpenGit}
            title="git 状态，点击查看改动面板"
            className="flex min-w-0 cursor-pointer items-center gap-1 border-0 px-2.5 py-1 font-mono"
            style={{ background: `${fg}12`, color: fg }}
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <circle cx="5" cy="3.5" r="2" />
              <circle cx="5" cy="12.5" r="2" />
              <circle cx="11" cy="6.5" r="2" />
              <path d="M5 5.5v5M11 8.5c0 2-2 2.5-4 2.7" />
            </svg>
            <span className="min-w-0 truncate">{git!.branch || "HEAD"}</span>
            {git!.files.length > 0 && (
              <>
                {" "}
                <span style={{ color: colors.green }}>+{git!.add}</span>{" "}
                <span style={{ color: colors.red }}>-{git!.del}</span>
              </>
            )}
            {git!.ahead > 0 && (
              <span title={`比远程多出 ${git!.ahead} 个提交`}>
                {" "}
                ↑{git!.ahead}
              </span>
            )}
            {git!.behind > 0 && (
              <span title={`远程新增 ${git!.behind} 个提交`}>
                {" "}
                ↓{git!.behind}
              </span>
            )}
          </button>
          {hasCommittable && (
            <>
              {/* 分割按钮主区：随状态机换文案/配色；generating 时点击 = 取消（同 Esc）；
                  Agent 还在干活时禁用——中途提交会存下半成品（见上方 agentBusy 注释） */}
              <button
                type="button"
                onClick={() =>
                  phase === "generating" || phase === "review"
                    ? reset()
                    : void startGenerate()
                }
                disabled={phase === "pushing" || agentBusy}
                title={
                  agentBusy
                    ? "Agent 还在工作；完成后再来保存——中途提交会把半成品存进历史"
                    : phase === "idle"
                      ? "AI 生成提交信息 → 预览倒计时 → 自动提交推送（Esc 随时取消）"
                      : phase === "generating"
                        ? "生成中…点击或 Esc 取消"
                        : phase === "review"
                          ? "点击停止自动提交（信息留在预览里）"
                          : undefined
                }
                className="flex min-w-0 cursor-pointer items-center gap-1 border-0 px-2.5 py-1 font-mono font-medium disabled:cursor-wait"
                style={{
                  background:
                    phase === "idle"
                      ? `${colors.green}d9`
                      : phase === "review"
                        ? `${colors.yellow}cc`
                        : phase === "pushing"
                          ? `${colors.blue}cc`
                          : `${colors.green}55`,
                  color: colors.background,
                }}
              >
                {phase === "generating" ? (
                  <>
                    <span className="inline-block animate-spin">◌</span>
                    生成提交信息…
                  </>
                ) : phase === "review" ? (
                  // 倒计时秒数实时反馈：剩余时间 = countPct/100 × 3s，点击即 Stop
                  `(${Math.max(1, Math.ceil((countPct / 100) * 3))}) 停`
                ) : phase === "pushing" ? (
                  <>
                    <span className="inline-block animate-spin">⚙</span>{" "}
                    推送中…
                  </>
                ) : phase === "success" ? (
                  `✓ 已推送${successHash ? ` [${successHash}]` : ""}`
                ) : (
                  <>
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.1"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M9 16.5 L5.5 16.5 A2.5 2.5 0 1 1 6.03 11.55 A6 6 0 1 1 17.97 11.55 A2.5 2.5 0 1 1 18.5 16.5 L15 16.5" />
                      <polyline points="9.5 13.5 12 11 14.5 13.5" />
                      <line x1="12" y1="11" x2="12" y2="19.5" />
                    </svg>
                    <span className="min-w-0 truncate">
                      {`提交并推送${git!.files.length > 0 ? ` (+${git!.files.length})` : ""}`}
                    </span>
                  </>
                )}
              </button>
              {/* 分割下拉：模式与风格偏好 */}
              <button
                type="button"
                onClick={() => setSplitOpen((v) => !v)}
                disabled={phase !== "idle" || agentBusy}
                title="提交设置"
                aria-expanded={splitOpen}
                className="flex cursor-pointer items-center border-0 px-1.5 font-mono disabled:opacity-50"
                style={{
                  background: `${colors.green}d9`,
                  color: colors.background,
                  // 主区与 ▾ 之间一道细缝，纯色后靠它分出两个按钮
                  borderLeft: `1px solid ${colors.background}40`,
                }}
              >
                ▾
              </button>
            </>
          )}
          {canPushOnly && (
            <button
              type="button"
              onClick={() => void pushOnly()}
              disabled={pushBusy}
              title="推送到远程（无上游分支时自动建立跟踪）"
              className="flex cursor-pointer items-center gap-1 border-0 px-2.5 py-1 font-mono font-medium disabled:cursor-wait"
              style={{
                background: pushBusy ? `${colors.blue}55` : `${colors.blue}cc`,
                color: colors.background,
              }}
            >
              {pushBusy ? (
                <>
                  <span className="inline-block animate-spin">◌</span> 推送中…
                </>
              ) : (
                "⇧ 推送"
              )}
            </button>
          )}
        </span>
        )}
      {/* 分割菜单：模式（自动推送 / 只预览）+ 风格偏好 */}
      {splitOpen && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setSplitOpen(false)}
          />
          <div
            className="absolute right-0 bottom-full z-50 mb-2 w-72 rounded-md border p-2 font-mono text-micro whitespace-normal"
            style={{
              background: floatBg,
              borderColor: `${fg}33`,
              boxShadow: "0 4px 16px rgba(0,0,0,0.35)",
            }}
          >
            {/* 指向 ▾ 的 caret 小三角：旋转方块，底/右边用菜单边框色 */}
            <span
              className="absolute -bottom-[5px] right-4 block size-2 rotate-45 border-r border-b"
              style={{ background: floatBg, borderColor: `${fg}33` }}
            />
            {(
              [
                ["auto", "自动推送（默认）：生成 → 3 秒倒计时 → 自动提交推送"],
                ["dry", "只预览：只生成并停在预览，不自动执行"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                onClick={() => switchMode(m)}
                className="flex w-full items-start gap-1.5 rounded-md px-1.5 py-1 text-left leading-snug whitespace-normal"
                style={{
                  color: mode === m ? fg : dim,
                  // CSS 化 radio：选中 = 微绿浅框 + 实心点，未选中 = 浅底 + 空点
                  background: mode === m ? `${colors.green}1a` : `${fg}08`,
                  border: `1px solid ${mode === m ? `${colors.green}55` : "transparent"}`,
                }}
              >
                <span
                  className="mt-0.5 inline-block size-2 shrink-0 rounded-full"
                  style={{ background: mode === m ? colors.green : `${fg}33` }}
                />
                {label}
              </button>
            ))}
            <div
              className="mt-1.5 border-t pt-1.5"
              style={{ borderColor: `${fg}1a` }}
            >
              <div className="mb-1" style={{ color: faint }}>
                提交信息风格偏好（留空 = 默认）
              </div>
              <input
                autoFocus
                value={stylePref}
                onChange={(e) => saveStyle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") setSplitOpen(false); // Enter 保存并收起
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setSplitOpen(false);
                  }
                }}
                placeholder="如：全英文，带 emoji"
                className="w-full rounded-sm border bg-transparent px-1.5 py-1 font-mono text-micro outline-none"
                style={{ borderColor: `${fg}33`, color: fg }}
              />
            </div>
          </div>
        </>
      )}
      {/* review 气泡：预览确认（倒计时 + Esc 取消 + Enter 立即执行 + ✎ 改信息） */}
      {phase === "review" && (
        <div
          className="absolute bottom-full z-50 mb-2 w-84 overflow-hidden rounded-md border p-3 pb-4 font-mono text-micro"
          style={{
            background: floatBg,
            borderColor: `${fg}33`,
            left: 0,
            boxShadow: `0 4px 16px rgba(0,0,0,0.35), 0 0 8px ${colors.yellow}22`,
          }}
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
        >
          <div className="mb-1.5 flex items-center justify-between">
            <span style={{ color: colors.yellow }}>
              {mode === "dry" ? "预览（只预览 · 不自动执行）" : "预览确认"}
            </span>
            {!editing && (
              <button
                type="button"
                onClick={() => setEditing(true)}
                title="修改提交信息"
                className="cursor-pointer border-0 bg-transparent p-0 font-mono"
                style={{ color: colors.blue }}
              >
                ✎ 修改
              </button>
            )}
          </div>
          {editing ? (
            <input
              autoFocus
              value={editMsg}
              onChange={(e) => setEditMsg(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setEditing(false);
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setEditing(false);
                  setEditMsg(msg);
                }
              }}
              className="mb-1.5 w-full rounded-sm border bg-transparent px-1.5 py-1 outline-none"
              style={{ borderColor: colors.blue, color: fg }}
            />
          ) : (
            <div className="mb-1.5 whitespace-pre-wrap" style={{ color: fg }}>
              {editMsg}
            </div>
          )}
          <div className="mb-2" style={{ color: faint }}>
            {snapRef.current.files} files modified, +{snapRef.current.add} -
            {snapRef.current.del}
          </div>
          {mode === "auto" && (
            /* 绿色消融条贴气泡底缘（2px）：hover 暂停时定格 */
            <div
              className="absolute inset-x-0 bottom-0 h-[2px]"
              style={{ background: `${fg}1a` }}
              title={paused ? "已暂停（鼠标在气泡上）" : "倒计时结束自动提交推送"}
            >
              <div
                className="h-full"
                style={{
                  width: `${countPct}%`,
                  background: paused ? faint : colors.green,
                }}
              />
            </div>
          )}
          <div className="flex items-center gap-2" style={{ color: faint }}>
            <span
              className="rounded-sm border px-1.5 py-0.5"
              style={{ borderColor: `${fg}33`, color: colors.green }}
            >
              [Enter] 立即提交
            </span>
            <span
              className="rounded-sm border px-1.5 py-0.5"
              style={{ borderColor: `${fg}33` }}
            >
              [Esc] 取消
            </span>
          </div>
        </div>
      )}
        </span>
      )}
      {!idle && mergeReady.length > 0 &&
        (chat ? (
          <span
            className="flex shrink-0 items-center gap-1 text-l2"
            title={`可合并的工作区：${mergeReady.join("、")}（从「改动」页签进入评审合并）`}
          >
            <GitMerge size={12} strokeWidth={1.8} aria-hidden="true" />
            {mergeReady.length > 1 ? `${mergeReady.length} 个工作区可合并` : `${mergeReady[0]}可合并`}
          </span>
        ) : (
          <span
            style={{ color: colors.green }}
            title={`可合并的工作区：${mergeReady.join("、")}（从「改动」页签进入评审合并）`}
          >
            ● {mergeReady.length > 1 ? `${mergeReady.length} 个可合并` : "可合并"}
          </span>
        ))}

      {/* 右区：时长 · token（等宽小字）。聊天变体（2026-10-23 照 Claude 客户端收字）：上下文圆环 + 模型 · 思考芯片（聊天层挂进来）；
          这段对话用了多少、经哪条连接收进圆环点开的浮层。窗口大小不知道的家（如 Grok）没有圆环，照旧写 token 数 */}
      {chat ? (
        <span key="chat-right" className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5 text-l4">
          {!ownHidden && ring ? (
            <ContextRing
              showPercent
              ratio={ring.ratio}
              used={contextUsed ?? 0}
              window={ring.window}
              agentId={effAgent}
              breakdown={breakdownRequest(breakdownTarget)}
              target={ringTarget}
              onRelaunch={onRelaunch}
              localBreakdown={localBreakdown}
              running={running}
              busy={agentBusy}
              onCompact={compact}
              totalTokens={ringTotalTokens}
              profileName={ringProfileName}
              snapshot={contextSnapshot}
            />
          ) : !ownHidden && (contextSnapshot || (usage && usageTotal(usage) > 0)) ? (
            <ContextRing
              ratio={null}
              used={contextSnapshot?.used ?? (usage ? usageTotal(usage) : 0)}
              window={null}
              agentId={effAgent}
              breakdown={breakdownRequest(breakdownTarget)}
              target={ringTarget}
              onRelaunch={onRelaunch}
              localBreakdown={localBreakdown}
              running={running}
              busy={agentBusy}
              onCompact={compact}
              totalTokens={ringTotalTokens}
              profileName={ringProfileName}
              snapshot={contextSnapshot}
              tokenLabel={
                usage && usageTotal(usage) > 0
                  ? `${fmtTokensZh(usageTotal(usage))} token`
                  : undefined
              }
            />
          ) : null}
          {chatMetaRef && <span ref={chatMetaRightRef} className="flex min-w-0 items-center gap-1.5 leading-[18px] empty:hidden" />}
        </span>
      ) : (
      <span
        key="term-right"
        className="ml-auto flex min-w-0 items-center gap-3 overflow-hidden font-mono"
        style={{ color: faint }}
      >
        {/* 上下文用量（2026-10-18 与聊天层同步）：窗口大小来自模型能力库，读不到就不画 */}
        {running && ring ? (
          <span className="flex items-center gap-0.5">
            <ContextRing
              ratio={ring.ratio}
              used={contextUsed!}
              window={ring.window}
              agentId={status?.agentId ?? ""}
              breakdown={breakdownRequest(status)}
              target={ringTarget}
              onRelaunch={onRelaunch}
              percentAfter
              localBreakdown={localBreakdown}
              running={running}
              busy={agentBusy}
              onCompact={compact}
              totalTokens={ringTotalTokens}
              profileName={ringProfileName}
              color={faint}
              warnColor={colors.yellow}
              trackColor={`${fg}26`}
              className="size-4"
            />
          </span>
        ) : null}
        {/* 有圆环时 token 数收进它的悬停（2026-10-23 与聊天层同口径）；没有圆环的家照旧写 ↑↓ */}
        {!narrow && !(running && ring) && usage && usageTotal(usage) > 0 && (
          // ↑ = 喂给模型的全部输入（含读写缓存），↓ = 输出；拆分在悬停里
          <span title={usageTitle(usage, fmtTokens)}>
            {fmtTokens(usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0))}↑ {fmtTokens(usage.output)}↓
          </span>
        )}
      </span>
      )}


      </div>

      {/* 错误 Toast：红色，4s 自动消失 / 点击关闭 */}
      {errToast && (
        <button
          type="button"
          onClick={() => setErrToast(null)}
          className="absolute right-2 bottom-full z-50 mb-1 block max-w-md cursor-pointer rounded-md border px-3 py-2 text-left font-mono text-micro"
          style={{
            background: floatBg,
            borderColor: `${colors.red}66`,
            color: fg,
            boxShadow: "0 4px 16px rgba(0,0,0,0.35)",
          }}
        >
          <span style={{ color: colors.red }}>✕ </span>
          <span style={{ color: dim }}>{errToast}</span>
        </button>
      )}
    </div>
  );
}
