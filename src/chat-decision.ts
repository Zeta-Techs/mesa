/**
 * 聊天层「等你决定」卡片的纯逻辑部分（ChatDecisionCard 渲染；tests/chat-decision.test.ts）。
 */
import type { ChatDecision } from "./components/ChatDecisionCard";
import type { ConnIssueState } from "./pages/TerminalPage";
import type { ChatMessageDto } from "./types";

/** 没有可换的连接时，按错误种类给的另一条路 */
const NO_ALT_TAIL: Record<ConnIssueState["kind"], string> = {
  quota: "或等额度恢复后再接着聊",
  rate_limit: "或稍等一会儿再发",
  auth: "或检查这条连接的钥匙",
  timeout: "或稍后再试",
  network: "或检查网络后再发",
  model_missing: "或在输入框右下换一个模型",
  other: "或稍后再试",
};

/**
 * Grok 官方登录过期卡住发消息的确认卡（2026-10-26，grok_login.rs）：用 API 连接启动的 Grok 也会先去续期本地存着的
 * xAI 官方登录，这台电脑连不上登录服务器就每条消息卡半分钟以上。退出官方登录后改用连接里的钥匙，接回原对话。
 */
export function grokLoginDecision(actions: { onLogout: () => void; onDismiss: () => void }): ChatDecision {
  return {
    key: "grok-login-stuck",
    title: "Grok 卡在续期官方登录上，消息发不出去",
    detail: "这台电脑存着一个已过期的 xAI 官方登录，Grok 每发一条消息前都要先去 auth.x.ai 续期，现在连不上",
    hint: "退出官方登录后 Grok 改用这条连接的钥匙，会停下再接回这段对话，聊过的不丢。以后要用官方账号，开着代理重新登录就行",
    options: [
      {
        label: "退出官方登录，接着这段对话",
        primary: true,
        title: "停下 Grok，运行 grok logout，再接回原来这段对话",
        receipt: "已退出官方登录，正在接回这段对话",
        onClick: actions.onLogout,
      },
      { label: "先不管", tone: "quiet", title: "这次启动不再提示（比如你要开代理让它续上）", onClick: actions.onDismiss },
    ],
  };
}

/**
 * 连接出问题的确认卡（2026-10-18，与「Mesa内嵌终端优化」会话的终端顶栏同一份 connIssue）：标题是给人看的一句话，
 * 说明是网关原文；按钮把同家其他连接逐个摆出来，点了 = 停下 AI、换连接、按原会话接回（聊过的不丢）。
 * 没有可换的连接时只给「去添加连接」；「先不换」= 这条错误记作看过，同一个错误不再提示。
 */
export function connIssueDecision(
  issue: ConnIssueState,
  agent: string,
  actions: {
    onSwitch: (profileId: string) => void;
    onDismiss: () => void;
    onOpenProfiles?: () => void;
    /** 去「设置 → 网络」填出网代理（只有官方账号启动才吃这份代理，网络不通的卡才给） */
    onOpenNetwork?: () => void;
  },
): ChatDecision {
  // 卡片只摆前三条（同家连接多时一行排不下）；更多的在终端顶栏 / 启动栏里换
  const alts = issue.alternatives.slice(0, 3);
  const network = issue.kind === "network";
  const hint = network
    ? `官方账号要直接联网，国内常连不上：到「设置 → 网络」填出网代理，保存后重新启动这个标签；${
        alts.length ? `也可以换到别的连接接着聊（会停下 ${agent} 再接回，聊过的不丢）` : "现在没有别的连接可换"
      }`
    : alts.length
    ? `换连接会停下 ${agent}，再用新连接接回这段对话，聊过的内容不会丢${
        issue.retrying ? `；不换的话 ${agent} 会自己再试几次` : ""
      }`
    : `${agent} 没有别的可用连接${issue.retrying ? "，它还在自己重试" : ""}；可以去「连接」页添加一条，${NO_ALT_TAIL[issue.kind]}`;
  return {
    key: `conn:${issue.sig}`,
    tone: "error",
    title: issue.text,
    detail: issue.detail || issue.message || null,
    hint,
    options: [
      ...(network && actions.onOpenNetwork
        ? [{ label: "去设置出网代理", primary: true, title: "打开 设置 → 网络，填好后重新启动这个标签", onClick: actions.onOpenNetwork }]
        : []),
      ...alts.map((a, i) => ({
        label: `换到 ${a.label}，接着这段对话`,
        primary: i === 0 && !(network && actions.onOpenNetwork),
        title: `停下 ${agent}，换成「${a.label}」后接回原来这段对话`,
        // 换连接会停下再接回：点了就锁，免得连点两个连接
        receipt: `已换到 ${a.label}，正在接回这段对话`,
        onClick: () => actions.onSwitch(a.profileId),
      })),
      ...(alts.length === 0 && !network && actions.onOpenProfiles
        ? [{ label: "去添加连接", primary: true, onClick: actions.onOpenProfiles }]
        : []),
      { label: "先不换", tone: "quiet", title: "这条错误记作看过，同一个错误不再提示", onClick: actions.onDismiss },
    ],
  };
}

/**
 * 这一轮只是 AI 在正文末尾问了你一句（会话尾部以问句收尾，sessions.rs ends_with_question），不是终端里有待批准的操作。
 * 会话尾部的「等你确认」对问句也成立（标签黄点、通知照常提醒你回话），但聊天层不能为它出「批准 / 拒绝」卡——
 * 那两个键会打进 Claude 的输入框（2026-11-06 用户：精读对话一进去就是「Claude Code 在等你确认」，终端里其实停在输入框）。
 * 口径同后端：从末尾找最近一条有正文或工具调用的助手消息，它之后没有你发的话、没有工具调用，最后一段正文以 ? / ？ 收尾
 */
export function replyEndsWithQuestion(messages: readonly ChatMessageDto[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") {
      if (m.blocks.some((b) => b.kind === "text" || b.kind === "command")) return false;
      continue;
    }
    if (m.role !== "assistant") continue;
    if (m.blocks.some((b) => b.kind === "tool_use")) return false;
    const text = [...m.blocks].reverse().find((b) => b.kind === "text")?.text;
    if (text == null) continue;
    const t = text.trimEnd();
    return t.endsWith("?") || t.endsWith("？");
  }
  return false;
}

/** 审批与方案批注四态投递状态（M05 / R04：idle -> sending -> delivered | failed） */
export type DecisionDeliveryStatus = "idle" | "sending" | "delivered" | "failed";

export interface DecisionDeliveryState {
  requestKey: string;
  status: DecisionDeliveryStatus;
  attemptId: number;
  receipt: string | null;
  error: string | null;
  staleNotice: string | null;
}

export const DECISION_DELIVERY_TIMEOUT_MS = 8000;

export function createDecisionDeliveryState(requestKey: string): DecisionDeliveryState {
  return {
    requestKey,
    status: "idle",
    attemptId: 0,
    receipt: null,
    error: null,
    staleNotice: null,
  };
}

/**
 * 发起一次投递：
 * - `sending` / `delivered` 期间拒绝重复点击（`accepted = false`），保证目标请求最多收到一条；
 * - 进入 `sending` 时不清空原草稿或批注，等 `completeDecisionDelivery(..., true)` 确认后再清空。
 */
export function beginDecisionDelivery(
  state: DecisionDeliveryState,
  receipt: string | null,
): { next: DecisionDeliveryState; accepted: boolean; attemptId: number } {
  if (state.status === "sending" || state.status === "delivered") {
    return { next: state, accepted: false, attemptId: state.attemptId };
  }
  const attemptId = state.attemptId + 1;
  return {
    accepted: true,
    attemptId,
    next: {
      requestKey: state.requestKey,
      status: "sending",
      attemptId,
      receipt,
      error: null,
      staleNotice: null,
    },
  };
}

/**
 * 处理投递回执：
 * - 若请求键已切换、已超时进入 `failed`、或 `attemptId` 不匹配（迟到回执），一律忽略（`matched = false`），绝不伪造送达或清空新草稿；
 * - 真实成功（`ok = true`）才进入 `delivered`（无锁定回执的跳转动作回 `idle` 并标记 `delivered = true`）；
 * - 失败（`ok = false`）进入 `failed`，保留原草稿与批注供编辑重试。
 */
export function completeDecisionDelivery(
  state: DecisionDeliveryState,
  requestKey: string,
  attemptId: number,
  ok: boolean,
  errorMessage?: string | null,
): { next: DecisionDeliveryState; matched: boolean; delivered: boolean } {
  if (
    state.requestKey !== requestKey ||
    state.attemptId !== attemptId ||
    state.status !== "sending"
  ) {
    return { next: state, matched: false, delivered: false };
  }
  if (ok) {
    return {
      matched: true,
      delivered: true,
      next: {
        requestKey: state.requestKey,
        status: state.receipt ? "delivered" : "idle",
        attemptId: state.attemptId,
        receipt: state.receipt,
        error: null,
        staleNotice: null,
      },
    };
  }
  return {
    matched: true,
    delivered: false,
    next: {
      requestKey: state.requestKey,
      status: "failed",
      attemptId: state.attemptId,
      receipt: null,
      error: errorMessage?.trim() || "未能送达，原内容已保留，可核对后重发",
      staleNotice: null,
    },
  };
}

/** 接收端确认超时：切入 `failed` 并递增代次，使后续迟到确认无法伪造送达或清空草稿 */
export function timeoutDecisionDelivery(
  state: DecisionDeliveryState,
  requestKey: string,
  attemptId: number,
): DecisionDeliveryState {
  if (
    state.requestKey !== requestKey ||
    state.attemptId !== attemptId ||
    state.status !== "sending"
  ) {
    return state;
  }
  return {
    requestKey: state.requestKey,
    status: "failed",
    attemptId: state.attemptId + 1,
    receipt: null,
    error: "等待接收端确认超时，原内容已保留；请先核对状态后再重试",
    staleNotice: null,
  };
}

/** 已确认送达后若卡片长时仍未被后端事件收起，放开按钮锁以便用户人工复核（此前确认送达时已清理原输入） */
export function releaseDeliveredDecisionLock(
  state: DecisionDeliveryState,
  requestKey: string,
  attemptId: number,
): DecisionDeliveryState {
  if (
    state.requestKey !== requestKey ||
    state.attemptId !== attemptId ||
    state.status !== "delivered"
  ) {
    return state;
  }
  return {
    ...state,
    status: "idle",
    receipt: null,
  };
}

/**
 * 原请求键变化（请求失效或换了新方案/新审批）：
 * - 递增 `attemptId` 作废所有旧在途回执；
 * - 若有未确认送达的草稿/批注或上一条处于 `sending / failed`，保留原草稿并提示先核对新请求，绝不自动重发。
 */
export function syncDecisionDeliveryKey(
  state: DecisionDeliveryState,
  nextRequestKey: string,
  hasPendingDraft: boolean,
): DecisionDeliveryState {
  if (state.requestKey === nextRequestKey) return state;
  const preserveWarning =
    hasPendingDraft || state.status === "sending" || state.status === "failed";
  return {
    requestKey: nextRequestKey,
    status: "idle",
    attemptId: state.attemptId + 1,
    receipt: null,
    error: null,
    staleNotice: preserveWarning
      ? "原请求已变化，未送达的草稿与批注已保留；请先核对当前新请求，不会自动重发"
      : null,
  };
}
