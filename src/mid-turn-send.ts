/**
 * 聊天层「AI 还在干活时又发一句」：各家 CLI 收到这句后怎么处理、怎么让它「立即处理」（2026-10-22）。
 * 聊天层发送就是往终端写正文 + 回车，排不排、何时交给模型都是 CLI 自己的事——这里只把各家的真实行为写成表，
 * 排队气泡写准「什么时候处理」，「立即发送」按的就是这家终端里提示的那个键。
 *
 * 依据：本机假网关逐家实测（scripts/e2e-model-routing/chat-capture.py 的 QUEUE_* 一幕，看那句出现在哪个请求里），
 * 版本与结论记在 docs/agent-integration-matrix.md「生成中再发一句」。CLI 升级改了行为，改这张表。
 *   - next_step：它做完手头这一步（工具调用）就看到这句，插进这一轮；这一轮没有下一步（纯文字回复）时等说完再处理
 *   - after_turn：排到这一轮说完之后，当下一轮的提问
 */

export type MidTurnDelivery = "next_step" | "after_turn" | "mesa_queue" | "blocked" | "unknown";

export interface MidTurnSendNow {
  /** 写进终端的键 */
  keys: string;
  /** 气泡下按钮上的字 */
  label: string;
  title: string;
  /** 输入框里的快捷说法（⌘↩ 后面那半句） */
  hint: string;
}

export interface MidTurnSpec {
  delivery: MidTurnDelivery;
  sendNow: MidTurnSendNow | null;
}

const ESC_NOW: MidTurnSendNow = {
  keys: "\x1b",
  label: "立即发送",
  title: "停下手头这一步，马上处理这句（等于在终端里按 Esc）",
  hint: "立即发送",
};

/**
 * agentId → 这家的规矩。csiU = 终端开了 kitty 键盘（Kimi 起来就开，Ctrl+S 要按 CSI-u 写）。
 * 原生模式（channelKind / nativeMode）不往终端敲 Esc / Ctrl+S：
 *   - ACP（Kimi / Gemini / CodeBuddy / Grok / Cursor / Antigravity / Qwen 原生）：由 Mesa 侧队列暂存（mesa_queue），
 *     当前轮结束后自动按序发出；发出前支持原地编辑、撤回与「立即发送」（先 session/cancel 停本轮再发）
 *   - Claude 原生（-p 双向 stream-json）：新消息自动在下一步并入这一轮，没有 Esc 立即发送
 *   - Codex 原生：回合中直接走 turn/steer 插进这一轮，不需要 Esc 立即发送
 * 没核实过的家（Cursor 兼容模式）delivery = unknown、不给「立即发送」
 */
export function midTurnSpec(
  agentId: string | null | undefined,
  opts: { csiU: boolean; channelKind?: string | null; nativeMode?: boolean },
): MidTurnSpec {
  if (opts.channelKind === "acp") {
    return { delivery: "mesa_queue", sendNow: null };
  }
  if (opts.channelKind === "claude-native") {
    return { delivery: "next_step", sendNow: null };
  }
  if (opts.channelKind === "codex" && opts.nativeMode) {
    return { delivery: "next_step", sendNow: null };
  }
  switch (agentId) {
    // Claude 2.1.292：回车 = 排上（「Press up to edit queued messages」），下一步工具调用结束时一起交给模型；
    // Esc / Ctrl+Enter 都是打断并马上发
    case "claude-code":
    // Codex 0.163：回车 = steer（「Messages to be submitted after next tool call」），Esc = 打断并马上发
    case "codex":
    // CodeBuddy 2.170：同 Codex 的提示与行为
    case "codebuddy":
      return { delivery: "next_step", sendNow: ESC_NOW };
    // Qwen 0.25：回车 = steer；Esc 是取消这一轮，排着的那句不发——没有「立即发送」
    case "qwen":
    // OpenCode 1.19：QUEUED，下一步工具结果回来时一起交；Esc 要按两次才打断，打断后发不发没核实
    case "opencode":
      return { delivery: "next_step", sendNow: null };
    // Gemini 0.65：「Queued (press ↑ to edit)」，这一轮说完再发；Esc 取消这一轮并马上发排着的那句
    case "gemini":
      return {
        delivery: "after_turn",
        sendNow: { ...ESC_NOW, title: "停下这一轮，马上处理这句（等于在终端里按 Esc）" },
      };
    // Grok 1.0.62：「Queued · Enter to send now」，输入框空着再按回车 = 马上交给它（正在跑的命令照常跑完）
    case "grok":
      return {
        delivery: "after_turn",
        sendNow: {
          keys: "\r",
          label: "立即发送",
          title: "马上交给它，不用等这一轮说完；正在跑的命令照常跑完（等于在终端里再按一次回车）",
          hint: "立即发送",
        },
      };
    // Kimi 2.2：排到这一轮之后；Ctrl+S「steer immediately」= 插进这一轮（下一步就看到），不打断
    case "kimi":
      return {
        delivery: "after_turn",
        sendNow: {
          keys: opts.csiU ? "\x1b[115;5u" : "\x13",
          label: "插进这一轮",
          title: "不等这一轮说完，它做完手头这一步就会看到这句（等于在终端里按 Ctrl+S）",
          hint: "插进这一轮",
        },
      };
    // Antigravity CLI 1.5.8：回复中发的消息进 user-queued 队列，当前回合结束后自动取出处理
    case "agy":
      return { delivery: "after_turn", sendNow: null };
    default:
      return { delivery: "unknown", sendNow: null };
  }
}

/** 排队气泡下那一行 */
export function queuedNote(spec: MidTurnSpec): { text: string; title: string } {
  switch (spec.delivery) {
    case "next_step":
      return {
        text: "下一步时交给它",
        title: "它做完手头这一步（比如正在跑的命令）就会看到这句，不用等这一轮说完；这一轮没有下一步时，等它说完再处理",
      };
    case "after_turn":
      return {
        text: "排队中 · 这一轮结束后处理",
        title: "已经交给 AI，它这一轮说完就接着处理；要撤回请到终端里改掉排着的那条",
      };
    case "mesa_queue":
      return {
        text: "排队中 · 这一轮结束后发送",
        title: "暂存在 Mesa 队列里，这一轮结束后自动发送；发出前随时可以立即发送、编辑或撤回",
      };
    case "blocked":
      return {
        text: "请等这一轮结束",
        title: "原生模式下当前回合结束前不能插话，等它说完或先停止再发",
      };
    default:
      return { text: "已发送 · 处理时机由 AI 决定", title: "已经交给 AI，由它自己决定什么时候处理" };
  }
}

/** 生成中输入框里停止块旁那组「排队 + 发送块」的字（2026-10-22 输入框第二版的发送区） */
export function queueSendHint(spec: MidTurnSpec): { label: string; title: string; blocked?: boolean } {
  if (spec.delivery === "blocked") {
    return {
      label: "等这轮结束",
      title: "原生模式下当前回合结束前不能插话，请等它说完或先停止",
      blocked: true,
    };
  }
  if (spec.delivery === "mesa_queue") {
    return {
      label: "排队",
      title: "排队：这一轮结束后自动发送；发出前随时可以编辑或撤回（Enter 也是）",
    };
  }
  if (spec.delivery === "unknown") return { label: "发送", title: "发送给 AI，由它决定何时处理（Enter 也是）" };
  if (spec.delivery === "next_step") {
    return { label: "下一步交给它", title: "发出去，它做完手头这一步就会看到（Enter 也是）" };
  }
  return {
    label: "排队",
    title: spec.delivery === "after_turn" ? "排队：这一轮结束后处理（Enter 也是）" : "排队：它空下来就处理（Enter 也是）",
  };
}

/** 停止块的悬停说明：走官方停止接口时写明经官方通道停，不再写「往终端发 Esc」 */
export function stopTitle(
  spec: MidTurnSpec,
  agentId?: string | null,
  opts?: { viaChannel?: boolean },
): string {
  if (agentId === "opencode") return "请求 OpenCode 停止这一轮（会话保留）；实时通道不可用时请到终端处理";
  if (opts?.viaChannel) {
    return spec.delivery === "mesa_queue"
      ? "经官方协议请求停止这一轮（会话保留；排着的话会先暂停，不会自动发出）"
      : "经官方协议请求停止这一轮（会话保留，可继续输入）";
  }
  const base = "暂停当前生成（往终端发送 Esc；会话保留，可继续输入）";
  return spec.sendNow?.keys === "\x1b" ? `${base}。有排着的话时，它会马上处理那句` : base;
}

/** 生成中输入框的占位字；mod = 输入框认「立即发送」快捷键时的平台修饰键写法（Mac「⌘」、Windows「Ctrl+」），不认传 null */
export function runningPlaceholder(spec: MidTurnSpec, mod: string | null): string {
  if (spec.delivery === "blocked") {
    return "这一轮还在回复，等它结束或先点停止再发";
  }
  if (spec.delivery === "mesa_queue") {
    return mod
      ? `还在回复；现在发的话会排队，这一轮结束后发送（${mod}↩ 立即发送，发出前可编辑或撤回）`
      : "还在回复；现在发的话会排队，这一轮结束后发送（发出前可编辑或撤回）";
  }
  const base =
    spec.delivery === "next_step"
      ? "还在回复；现在发的话它下一步就会看到"
      : spec.delivery === "unknown"
      ? "还在回复；现在发的话由它决定何时处理"
      : "还在回复；现在发的话会排队，这一轮结束后处理";
  return spec.sendNow && mod ? `${base}，${mod}↩ ${spec.sendNow.hint}` : base;
}
