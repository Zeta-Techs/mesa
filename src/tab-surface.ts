/**
 * 打开一段对话时先显示聊天层还是终端（2026-10-22，2026-11-30 随「工作界面」预设收口，tests/tab-surface.test.ts）。
 *
 * 设置「工作界面」（`openSurface`，缺省聊天）管所有进入 Agent 对话的入口：新对话（随手聊、项目 ＋ 新对话、
 * 连接页新对话）、问 AI、开始、跟 AI 商量、聊想法、继续、对话页接着聊、接力、精读。
 * 不跟设置走的只有没有对话可看的纯终端类入口（登录、更新、run 脚本、MCP 登录、自定义运行时、「去终端看看」），
 * 由入口自己在 pendingTerminal 上写死 `surface: "terminal"` 或 `shellOnly`。
 * 切回已经开着的标签不改它当前的显示——人在那个标签上切过的算数；但用户在设置页主动切换「工作界面」时，
 * 尚未启动、没说过话的空白对话标签会同步跟进新预设（shouldSyncBlankTabSurface）。
 */
import type { SurfaceMode } from "./types";

/** 设置值 → 默认显示层：只认 "terminal"，其余（缺省、旧值、乱值）都是聊天 */
export function openSurfaceDefault(setting: string | null | undefined): SurfaceMode {
  return setting === "terminal" ? "terminal" : "chat";
}

/**
 * 用户在设置页切换「工作界面」时，这个标签是否应该同步切到新预设：
 * 仅限尚未启动、没有会话记录的空白普通对话标签；正在运行、聊过天、等待恢复历史或纯终端/自定义运行时的标签绝不翻面。
 */
export function shouldSyncBlankTabSurface(
  tab: {
    shellOnly?: boolean;
    customRuntimeId?: string | null;
    resumeSessionId?: string | null;
    forkSessionId?: string | null;
  },
  status?: { alive?: boolean; running?: boolean; sessionId?: string | null } | null,
): boolean {
  if (tab.shellOnly || tab.customRuntimeId || tab.resumeSessionId || tab.forkSessionId) {
    return false;
  }
  if (!status) return true;
  return !status.alive && !status.running && !status.sessionId;
}

/**
 * pendingTerminal 落到标签后，这个标签该切到哪一层；null = 不动它。
 * - 纯 shell / 预填命令（登录、更新、run 脚本）：终端，什么入口都一样
 * - 入口写死了 surface：照写的
 * - 切回已开着的标签：不动
 * - 新开的标签：跟设置
 */
export function launchSurface(input: {
  surface?: SurfaceMode;
  shellOnly?: boolean;
  prefillCommand?: string | null;
  reused: boolean;
  setting: string | null | undefined;
  /** 目标标签正跑在纯协议原生模式（没有终端交互界面，只有桥日志）：「去终端回答」类入口改落聊天页点审批卡 */
  nativeRuntime?: boolean;
  /** 列表点开历史对话只看记录不立即起进程（openConversation lazy）：
   *  即使工作界面设为「终端」，也先在聊天层展示历史记录，发出第一句接回时再自动切到终端 */
  resumeLazy?: boolean;
}): SurfaceMode | null {
  if (input.shellOnly || input.prefillCommand) return "terminal";
  if (input.nativeRuntime && input.surface === "terminal") return "chat";
  if (input.surface) return input.surface;
  if (input.reused) return null;
  if (input.resumeLazy) return "chat";
  return openSurfaceDefault(input.setting);
}

export interface TopBarModeInput {
  surface: SurfaceMode;
  /** 纯 shell（登录/脚本/更新）或自定义运行时：无聊天模式 */
  terminalOnly: boolean;
  /** 运行中实态：后端实报 nativeRuntime 或通道是 acp / claude-native */
  actualNativeRuntime: boolean;
  /** 标签计划以纯协议原生方式运行（尚未起进程时预判） */
  plannedNativeRuntime: boolean;
  /** 双客户端原生（Codex / Qwen / OpenCode）：后台终端与结构化通道并存，切换不重启 */
  dualClientNative: boolean;
  /** 当前存在活跃 PTY */
  hasPty: boolean;
}

export interface TopBarModeSpec {
  /** 顶栏原 >_ 位置：terminal = 兼容模式终端入口，none = 不显示（2026-11-29 起纯协议原生不再放「运行日志」） */
  primaryButton: "terminal" | "none";
  /** ⋯ 菜单里的单次模式切换项；null = 纯 shell / 自定义运行时不给 */
  menuSwitch: {
    label: "改用终端模式打开" | "改用聊天模式打开";
    targetSurface: SurfaceMode;
    /** true = 需停进程按会话接回（或起新进程）切换 nativeMode；false = 同进程当场切换 */
    switchNative: boolean;
  } | null;
  /** 侧边提问（/btw）仅在聊天模式显示 */
  showAsideButton: boolean;
}

/**
 * 顶栏右上角三路分流（2026-11-27 单一工作界面预设）：
 * 按「当前这段对话实际怎么跑」决定，不在界面层写死十家矩阵：
 * - 纯协议原生聊天 → 右上角不放按钮（2026-11-29 用户：运行日志没什么实际用途，去掉），⋯ 放「改用终端模式打开」（空闲重启接回）
 * - 双客户端原生聊天（Codex / Qwen / OpenCode）→ 不显示 >_，⋯ 放「改用终端模式打开」（同进程当场切）
 * - 兼容模式聊天（Claude 官方订阅 / agy 网关 / ACP 分叉或自动回落）→ 保留 >_ 终端入口，⋯ 同左
 * - 终端模式 → 去掉「回聊天」与侧边提问钮，⋯ 放「改用聊天模式打开」
 */
export function topBarModeSpec(input: TopBarModeInput): TopBarModeSpec {
  if (input.terminalOnly) {
    return { primaryButton: "none", menuSwitch: null, showAsideButton: false };
  }
  if (input.surface !== "chat") {
    return {
      primaryButton: "none",
      menuSwitch: {
        label: "改用聊天模式打开",
        targetSurface: "chat",
        switchNative: true,
      },
      showAsideButton: false,
    };
  }
  if (input.actualNativeRuntime || input.plannedNativeRuntime) {
    return {
      primaryButton: "none",
      menuSwitch: {
        label: "改用终端模式打开",
        targetSurface: "terminal",
        switchNative: true,
      },
      showAsideButton: true,
    };
  }
  if (input.dualClientNative) {
    return {
      primaryButton: "none",
      menuSwitch: {
        label: "改用终端模式打开",
        targetSurface: "terminal",
        switchNative: false,
      },
      showAsideButton: true,
    };
  }
  return {
    primaryButton: "terminal",
    menuSwitch: {
      label: "改用终端模式打开",
      targetSurface: "terminal",
      switchNative: false,
    },
    showAsideButton: true,
  };
}

/** 剥除协议桥日志中可能夹带的 ANSI CSI/OSC 控制序列，保留可读纯文本 */
export function stripAnsiLog(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

/**
 * 终端实例（xterm.js）是否推迟创建（2026-11-27 复用 deferTerminal / ensureTerminal 机制）：
 * - 终端层可见时立刻创建；
 * - 聊天层盖着且预期走纯协议原生运行（stdio-bridge 无 TUI，日志走纯文本抽屉）：即使 autoStart / resumeKick 也推迟，
 *   不白建 xterm 与 WebGL 上下文；若后端实际回落到终端（nativeRuntime=false），launch 回来后现调 ensureTerminal() 补建；
 * - 其余聊天盖着的非自动启动标签（只看不接、重启占位）照旧推迟。
 */
export function shouldDeferTerminal(opts: {
  coveredByChat: boolean;
  autoStart: boolean;
  resumeKick: boolean;
  expectPureProtocolNative: boolean;
}): boolean {
  if (!opts.coveredByChat) return false;
  if (opts.expectPureProtocolNative) return true;
  return !opts.autoStart && !opts.resumeKick;
}
