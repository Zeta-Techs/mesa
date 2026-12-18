import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  MessageSquarePlus,
  PanelBottomOpen,
  PenLine,
  Terminal,
  TriangleAlert,
  X,
} from "lucide-react";
import type { DecisionPreview } from "../chat-channel";
import { IS_MAC } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import { formatReviewAnnotations, splitPlanSections, type ReviewAnnotation } from "../inline-review";
import type { WaitKey } from "../terminal-wait";
import type { AskAction, AskQuestion, AskReview, ClaudeAsk } from "../tui-ask";
import ChatMarkdown from "./ChatMarkdown";
import { DiffView, OutputView } from "./ConversationView";
import {
  DECISION_DELIVERY_TIMEOUT_MS,
  beginDecisionDelivery,
  completeDecisionDelivery,
  createDecisionDeliveryState,
  releaseDeliveredDecisionLock,
  syncDecisionDeliveryKey,
  timeoutDecisionDelivery,
  type DecisionDeliveryState,
} from "../chat-decision";

export type DecisionOptionTone = "default" | "deny" | "quiet";
export type DecisionActionResult = void | boolean | Promise<boolean | void>;

export interface DecisionOption {
  label: string;
  /** primary = 推荐 / CLI 当前高亮那项（琥珀主按钮）；其余按次按钮 / 低调 / 拒绝分级 */
  primary?: boolean;
  /** 次要动作分级：deny = 拒绝/退出（静默灰字，悬停微红）；quiet = 跳过/暂不（静默无框）；default = 细线次按钮 */
  tone?: DecisionOptionTone;
  title?: string;
  /** 点了之后卡上留的一行回执（lockOnReply 的卡用）：「已允许，等它接着做」 */
  receipt?: string;
  onClick: () => DecisionActionResult;
}

export interface ChatDecision {
  /** 稳定键：换了一个问题才重新滚到底 */
  key: string;
  /** 卡片语气：error 用于启动失败 / 连接故障（顶部红微光与红横标），默认 Mesa 琥珀 */
  tone?: "default" | "error";
  title: string;
  detail?: string | null;
  /** detail 用等宽单行省略渲染（文件路径类），完整原文放 detailTitle 悬停查看 */
  detailMono?: boolean;
  detailTitle?: string | null;
  hint?: string | null;
  /** 要你批准的是什么：命令原文 / 要改的差异 / 参数（结构化旁路给的，chat-channel.ts approvalPreview） */
  preview?: DecisionPreview | null;
  /** 风险提示（approval-risk.ts）：删文件、强推、项目外路径、看不见的字符…；一条一行，写在预览上面 */
  risk?: string[] | null;
  /** 经官方通道回的审批：点了就锁住按钮、底栏换成一行回执，等通道把这一问收掉（防连点、看得见点了什么） */
  lockOnReply?: boolean;
  /** 卡片开着时输入框里写的话交给这张卡（原生 Claude 审批 = 带着这句话拒绝，它照着换做法）；输入框占位随之改 */
  onReplyText?: ((text: string) => DecisionActionResult) | null;
  options: DecisionOption[];
  /** Claude 的提问表单（tui-ask.ts）：有它时照表单画——选项竖排带说明、能自己写答案、多选打勾，不用 options */
  ask?: {
    form: ClaudeAsk;
    /** 刚点过、终端还没换到新画面：按钮先停用，免得按键从旧光标位置算 */
    pending: boolean;
    onAction: (action: AskAction) => void;
  } | null;
  /** Claude 计划模式的方案确认（plan-approval.ts）：有它时画整篇方案 + 开工 / 改方案，不用 options */
  plan?: PlanDecision | null;
  /** 「终端在等你」通用卡（terminal-wait.ts）：终端原文摘录 + 按键；有它时 options 只当额外按钮 */
  screen?: ScreenDecision | null;
}

export interface ScreenDecision {
  /** 终端里那一块的原文（terminal-wait.ts waitScreenOf） */
  lines: string[];
  /** 摘录跟着终端实时变（启动失败卡是退出那一刻的定格） */
  live: boolean;
  /** 屏上带序号的选项数：给同样多的数字键 */
  numbered: number;
  links: string[];
  /** 屏上在等人输入一段文字：默认展开输入框 */
  typeIn: boolean;
  /** 屏上有横向选择 / 翻页提示：给 ← / → 键 */
  horizontal?: boolean;
  /** 屏上有复选框或 Space 提示：给 空格 键 */
  multiSelect?: boolean;
  /** 屏上有 Tab 切换提示：给 Tab 键 */
  tabKey?: boolean;
  /** 屏上有 (y/n) / [Y/n] 提示：给 Y / N 键 */
  yesNo?: boolean;
  /** 给方向键 / 回车一排（启动失败卡不给） */
  keys: boolean;
  /** 给 Esc（Grok 非输入态按 Esc 是退出确认，不给） */
  esc: boolean;
  onKey: (key: WaitKey) => void;
  onOpenLink: (url: string) => void;
}

export interface PlanDecision {
  /** 方案原文（Markdown）；没写方案文件时为 null */
  text: string | null;
  /** 方案是从终端屏上读的（旁路、会话文件都给不出）：终端排过版、可能只有屏上那一截，按原样分行显示 */
  fromScreen?: boolean;
  /** 方案文件路径（标题下灰字） */
  path: string | null;
  cwd?: string | null;
  /** 开工的几项（照终端顺序），primary = 终端当前高亮那项 */
  go: Array<DecisionOption & { description?: string | null }>;
  /** 其余不开工的项（「先不开工」「结束计划模式，先不开工」） */
  others: DecisionOption[];
  /** 「接着改方案」：意见写进终端那一行再回车；这一屏没有能打字的那一行时为 null */
  onRevise: ((text: string) => DecisionActionResult) | null;
  /** 交了意见之后卡上留的回执（原生模式经通道交回、一次就收；读屏按键的不给，按键可能没生效） */
  reviseReceipt?: string | null;
}

/** 主按钮的键帽：Mac ⌘↵，其余 Ctrl ↵ */
const PRIMARY_KEY = IS_MAC ? "⌘↵" : "Ctrl ↵";

const DECISION_PRIMARY_CLS =
  "ccode-decision-primary inline-flex h-7 items-center justify-center rounded-md border border-cta-bd bg-cta px-3 text-xs font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50";
const DECISION_SECONDARY_CLS =
  "inline-flex h-7 items-center justify-center rounded-md border border-hairline bg-canvas/55 px-2.5 text-xs text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-50";
const DECISION_QUIET_CLS =
  "inline-flex h-7 items-center justify-center rounded-md px-2.5 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-50";
const DECISION_DENY_CLS =
  "inline-flex h-7 items-center justify-center rounded-md px-2.5 text-xs text-l3 transition-colors hover:bg-err-text/10 hover:text-err-text disabled:cursor-not-allowed disabled:opacity-50";

/** 未显式标注 tone 的次要按钮，按常见中文拒绝 / 跳过文案归入对应低调档，避免底栏并排重边框灰盒 */
function resolveOptionTone(opt: Pick<DecisionOption, "label" | "tone">): DecisionOptionTone {
  if (opt.tone) return opt.tone;
  const t = opt.label.trim();
  if (t === "拒绝" || t === "不信任，退出") return "deny";
  if (
    t === "取消" ||
    t === "知道了" ||
    t === "先不换" ||
    t === "先不用" ||
    t === "先不管" ||
    t === "先不开工" ||
    t === "整组不答"
  ) {
    return "quiet";
  }
  return "default";
}

function secondaryButtonClass(tone: DecisionOptionTone): string {
  if (tone === "deny") return DECISION_DENY_CLS;
  if (tone === "quiet") return DECISION_QUIET_CLS;
  return DECISION_SECONDARY_CLS;
}

/**
 * 「等你决定」卡片（docs/design-chat-layer.md §5；2026-11-27 升级贴合 Mesa 聊天三层）：
 * 信任目录、切换 / 启动警告的确认菜单、工具审批、提问表单、方案确认、终端提示 / 面板、连接出错统一一个外壳
 * （--color-composer 卡片底 + Mesa 琥珀 `▁` 横标与主动作，与上方「M▁ 等你决定」及下方发送块呼应）。
 */
/** 纯协议原生运行时（没有可操作终端）：收起「露出终端」与「打开终端」，右上角不放去处 */
const NativeRuntimeContext = createContext(false);

export default function ChatDecisionCard({
  decision,
  onOpenTerminal,
  onPeek,
  nativeRuntime = false,
}: {
  decision: ChatDecision;
  onOpenTerminal: () => void;
  /** 露出下方终端（选项更多 / 按键无效时） */
  onPeek?: () => void;
  /** 纯协议原生模式运行中：右上角不出「露出终端 / 打开终端」（2026-11-29 起也不出「查看日志」） */
  nativeRuntime?: boolean;
}) {
  return (
    <NativeRuntimeContext.Provider value={nativeRuntime}>
      <DecisionBody decision={decision} onOpenTerminal={onOpenTerminal} onPeek={nativeRuntime ? undefined : onPeek} />
    </NativeRuntimeContext.Provider>
  );
}

function DecisionBody({
  decision,
  onOpenTerminal,
  onPeek,
}: {
  decision: ChatDecision;
  onOpenTerminal: () => void;
  onPeek?: () => void;
}) {
  if (decision.plan) {
    return (
      <PlanCard
        requestKey={decision.key}
        title={decision.title}
        hint={decision.hint}
        plan={decision.plan}
        onOpenTerminal={onOpenTerminal}
        onPeek={onPeek}
      />
    );
  }
  if (decision.screen) {
    return (
      <ScreenCard
        key={decision.key}
        decision={decision}
        screen={decision.screen}
        onOpenTerminal={onOpenTerminal}
        onPeek={onPeek}
      />
    );
  }
  if (decision.ask) {
    return (
      <AskCard
        key={decision.key}
        form={decision.ask.form}
        pending={decision.ask.pending}
        onAction={decision.ask.onAction}
        onOpenTerminal={onOpenTerminal}
        onPeek={onPeek}
      />
    );
  }
  return <OptionsCard key={decision.key} decision={decision} onOpenTerminal={onOpenTerminal} onPeek={onPeek} />;
}

function isThenable(value: unknown): value is PromiseLike<boolean | void> {
  return value != null && typeof (value as PromiseLike<unknown>).then === "function";
}

/**
 * 审批与方案批注四态投递（M05 / R04：idle -> sending -> delivered | failed）：
 * - 发送中锁定按钮与输入防连点，但绝不提前清空草稿或批注；
 * - 仅在当前 `requestKey + attemptId` 收到真实成功确认（`!== false`）后才触发 `onConfirmed` 清空输入并展示回执；
 * - 返回 `false`、抛错或超时进入 `failed`，保留原内容可继续编辑重发；请求切换后的迟到回执一律丢弃。
 */
function useDecisionDelivery(requestKey: string, hasPendingDraft = false) {
  const [delivery, setDelivery] = useState<DecisionDeliveryState>(() =>
    createDecisionDeliveryState(requestKey),
  );
  const stateRef = useRef(delivery);
  const mountedRef = useRef(true);
  const timersRef = useRef<Set<number>>(new Set());

  const updateState = (next: DecisionDeliveryState) => {
    stateRef.current = next;
    if (mountedRef.current) setDelivery(next);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const id of timersRef.current) window.clearTimeout(id);
      timersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (stateRef.current.requestKey !== requestKey) {
      updateState(syncDecisionDeliveryKey(stateRef.current, requestKey, hasPendingDraft));
    }
  }, [requestKey, hasPendingDraft]);

  const scheduleTimer = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, ms);
    timersRef.current.add(id);
    return id;
  };

  const submit = (
    receipt: string | null,
    action: () => DecisionActionResult,
    onConfirmed?: () => void,
  ) => {
    const cur =
      stateRef.current.requestKey === requestKey
        ? stateRef.current
        : syncDecisionDeliveryKey(stateRef.current, requestKey, hasPendingDraft);
    const begun = beginDecisionDelivery(cur, receipt);
    if (!begun.accepted) return;
    const capturedKey = cur.requestKey;
    const attemptId = begun.attemptId;
    updateState(begun.next);

    let timeoutTimer: number | null = null;
    const finish = (ok: boolean, errorMessage?: string | null) => {
      if (timeoutTimer !== null) {
        window.clearTimeout(timeoutTimer);
        timersRef.current.delete(timeoutTimer);
        timeoutTimer = null;
      }
      const res = completeDecisionDelivery(
        stateRef.current,
        capturedKey,
        attemptId,
        ok,
        errorMessage,
      );
      if (!res.matched) return;
      updateState(res.next);
      if (res.delivered) {
        onConfirmed?.();
        if (res.next.status === "delivered") {
          scheduleTimer(() => {
            updateState(releaseDeliveredDecisionLock(stateRef.current, capturedKey, attemptId));
          }, DECISION_DELIVERY_TIMEOUT_MS);
        }
      }
    };

    try {
      const out = action();
      if (isThenable(out)) {
        timeoutTimer = scheduleTimer(() => {
          updateState(timeoutDecisionDelivery(stateRef.current, capturedKey, attemptId));
        }, DECISION_DELIVERY_TIMEOUT_MS);
        out.then(
          (ok) => finish(ok !== false, null),
          (err) => finish(false, err instanceof Error ? err.message : String(err)),
        );
      } else {
        finish(out !== false, null);
      }
    } catch (err) {
      finish(false, err instanceof Error ? err.message : String(err));
    }
  };

  return {
    delivery,
    isSending: delivery.status === "sending",
    isDelivered: delivery.status === "delivered",
    isLocked: delivery.status === "sending" || delivery.status === "delivered",
    submit,
  };
}

function SendingLine() {
  return (
    <span className="ml-auto inline-flex h-7 items-center gap-1.5 text-xs text-l3" role="status">
      正在送达…
    </span>
  );
}

function DeliveryFeedbackBanner({
  error,
  staleNotice,
}: {
  error: string | null;
  staleNotice: string | null;
}) {
  const message = error ?? staleNotice;
  if (!message) return null;
  return (
    <div
      role="alert"
      className={`mx-4 mb-2 flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-micro ${
        error
          ? "border-err-text/30 bg-err-text/10 text-err-text"
          : "border-cta/35 bg-cta/10 text-l2"
      }`}
    >
      <TriangleAlert size={12} className="shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}

function ReceiptLine({ text }: { text: string }) {
  return (
    <span className="ml-auto inline-flex h-7 items-center gap-1.5 text-xs text-l3" role="status">
      <Check size={13} strokeWidth={2} className="text-done" aria-hidden="true" />
      {text}
    </span>
  );
}

/** 这一项点了要不要锁、回执写什么；不锁返回 null */
function receiptOf(opt: DecisionOption, lockAll: boolean | undefined): string | null {
  if (opt.receipt) return opt.receipt;
  return lockAll ? `已选「${opt.label}」` : null;
}

/** 通用卡：标题 + 风险 + 预览 + 选项（一排按钮或整行列表）；一次性动作经确认送达后换成一行回执 */
function OptionsCard({
  decision,
  onOpenTerminal,
  onPeek,
}: {
  decision: ChatDecision;
  onOpenTerminal: () => void;
  onPeek?: () => void;
}) {
  const { delivery, isSending, isDelivered, isLocked, submit } = useDecisionDelivery(decision.key);
  const pick = (opt: DecisionOption) => () => {
    submit(receiptOf(opt, decision.lockOnReply), () => opt.onClick());
  };
  const primary = decision.options.find((o) => o.primary) ?? null;
  const asRows = decisionShowsNumbers(decision);
  return (
    <CardShell
      label={decision.title}
      tone={decision.tone}
      title={decision.title}
      detail={decision.detail}
      detailMono={decision.detailMono}
      detailTitle={decision.detailTitle}
      hint={decision.hint}
      risk={decision.risk}
      busy={isLocked}
      onOpenTerminal={onOpenTerminal}
      onPeek={onPeek}
      onPrimary={primary && !isLocked ? pick(primary) : null}
      footerDivider={asRows}
      footer={
        isSending ? (
          <SendingLine />
        ) : isDelivered && delivery.receipt ? (
          <ReceiptLine text={delivery.receipt} />
        ) : !asRows && decision.options.length > 0 ? (
          <>
            {decision.options
              .filter((o) => o !== primary)
              .map((opt, i) => (
                <SecondaryButton
                  key={`${i}-${opt.label}`}
                  tone={resolveOptionTone(opt)}
                  title={opt.title}
                  className={!primary && i === 0 ? "ml-auto" : ""}
                  onClick={pick(opt)}
                >
                  {opt.label}
                </SecondaryButton>
              ))}
            {primary && (
              <PrimaryButton className="ml-auto" title={primary.title} onClick={pick(primary)}>
                {primary.label}
              </PrimaryButton>
            )}
          </>
        ) : null
      }
    >
      <DeliveryFeedbackBanner error={delivery.error} staleNotice={delivery.staleNotice} />
      {decision.preview && (
        <div className="ccode-decision-preview px-4 pb-2.5">
          {decision.preview.kind === "diff" ? (
            <DiffView lines={decision.preview.lines} />
          ) : (
            <OutputView
              command={decision.preview.kind === "command" ? decision.preview.text : null}
              text={decision.preview.kind === "text" ? decision.preview.text : undefined}
            />
          )}
        </div>
      )}
      {asRows && (
        <div role="list">
          {decision.options.map((opt, i) => (
            <OptionRow
              key={`${i}-${opt.label}`}
              mark={<NumberMark index={i} on={Boolean(opt.primary)} />}
              label={opt.label}
              title={opt.title}
              trailing={opt.primary ? <KeyCap>{PRIMARY_KEY}</KeyCap> : null}
              disabled={isLocked}
              onClick={pick(opt)}
            />
          ))}
        </div>
      )}
    </CardShell>
  );
}

/** 选项多或长时摆成带序号的整行列表（序号同终端菜单）；这时在输入框里只打一个序号就是选那一项（ChatSurface） */
export function decisionShowsNumbers(decision: ChatDecision): boolean {
  if (decision.plan || decision.ask || decision.screen) return false;
  return decision.options.length > 3 || decision.options.some((o) => labelWidth(o.label) > 28);
}

/** 估一行字有多宽（中日韩字算两格）：决定选项摆成一排按钮还是整行列表 */
function labelWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += /[⺀-鿿＀-￯]/.test(ch) ? 2 : 1;
  return w;
}

/**
 * 所有卡片同一个外壳：Mesa `▁` 横标 + 标题区 + 右上角翻页/日志工具钮、正文预览/选项列表、分级底栏。
 * onPrimary：卡片显示着时按 ⌘↵（Ctrl+Enter）= 主按钮；光标在写了字的输入框里时不抢（那是要发的话 / 写的答案）
 */
function CardShell({
  label,
  tone = "default",
  eyebrow,
  title,
  detail,
  detailMono = false,
  detailTitle,
  hint,
  risk,
  meta,
  busy,
  onOpenTerminal,
  onPeek,
  onPrimary,
  footerDivider = false,
  footer,
  children,
}: {
  label: string;
  tone?: "default" | "error";
  eyebrow?: ReactNode;
  title: string;
  detail?: string | null;
  detailMono?: boolean;
  detailTitle?: string | null;
  hint?: string | null;
  risk?: string[] | null;
  meta?: ReactNode;
  busy?: boolean;
  onOpenTerminal: () => void;
  onPeek?: () => void;
  onPrimary?: (() => void) | null;
  footerDivider?: boolean;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const nativeRuntime = useContext(NativeRuntimeContext);
  const primaryRef = useRef(onPrimary);
  primaryRef.current = onPrimary;
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Enter" || e.shiftKey || e.altKey || !(IS_MAC ? e.metaKey : e.ctrlKey)) return;
      const run = primaryRef.current;
      const card = ref.current;
      if (!run || !card) return;
      // 只认焦点在这张卡所在的聊天区里（输入框或卡片上）：分屏时两边的卡都显示着，别的标签页里的卡藏着
      const scope = card.closest("[data-chat-host]") ?? card.parentElement ?? card;
      const active = document.activeElement;
      if (!active || !scope.contains(active)) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest('[role="search"], .ccode-chat-composer[data-has-draft="true"]')) return;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT") && (t as HTMLInputElement).value.trim()) return;
      e.preventDefault();
      e.stopPropagation();
      run();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const dashColor = tone === "error" ? "bg-err-text" : "bg-cta";
  return (
    <section
      ref={ref}
      role="group"
      aria-label={label}
      aria-busy={busy || undefined}
      data-tone={tone === "error" ? "error" : undefined}
      className="ccode-decision-card mb-3 overflow-hidden rounded-xl"
    >
      <header className="flex items-start gap-3 px-4 pb-2.5 pt-3">
        {eyebrow ? (
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex items-center gap-2">
              <span className={`h-[3px] w-2.5 shrink-0 rounded-sm ${dashColor}`} aria-hidden="true" />
              <div className="min-w-0 flex-1">{eyebrow}</div>
            </div>
            <div className="break-words text-sm font-medium leading-5 text-l1">{title}</div>
            {detail && <DetailText detail={detail} mono={detailMono} title={detailTitle} top="mt-1" />}
            {hint && <div className="mt-1 break-words text-micro leading-4 text-l4">{hint}</div>}
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <span className={`mt-2 h-[3px] w-2.5 shrink-0 rounded-sm ${dashColor}`} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="break-words text-sm font-medium leading-5 text-l1">{title}</div>
              {detail && <DetailText detail={detail} mono={detailMono} title={detailTitle} top="mt-0.5" />}
              {hint && <div className="mt-1 break-words text-micro leading-4 text-l4">{hint}</div>}
            </div>
          </div>
        )}
        {/* 全站 button { font: inherit } 会吞掉按钮自己的 text-*：字号挂在外层 */}
        <div className="-mr-1.5 -mt-0.5 flex shrink-0 items-center gap-0.5 text-micro">
          {meta}
          {onPeek && !nativeRuntime && (
            <button
              type="button"
              onClick={onPeek}
              title="露出下方终端，对照原样"
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-l4 transition-colors hover:bg-hover hover:text-l2"
            >
              <PanelBottomOpen size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>露出终端</span>
            </button>
          )}
          {/* 纯协议原生模式没有终端画面，卡片右上角不放任何去处（2026-11-29 用户：「查看日志」没什么实际用途） */}
          {!nativeRuntime && (
            <button
              type="button"
              onClick={onOpenTerminal}
              title="选项更多或按键没反应时，去终端里直接操作"
              aria-label="打开终端"
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-l4 transition-colors hover:bg-hover hover:text-l2"
            >
              <Terminal size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>打开终端</span>
            </button>
          )}
        </div>
      </header>
      {risk && risk.length > 0 && (
        // 风险写在要批准的内容上面：左细条 + 柔底 + 仅警示图标用暖沙色、风险正文保持中性浅白灰（方向 A，不整段亮黄刺眼）
        <ul
          aria-label="风险提示"
          className="mx-4 mb-2.5 space-y-0.5 rounded-lg border border-warn-text/22 border-l-2 border-l-warn-text bg-warn/50 px-3 py-1.5 text-xs leading-5 text-l2"
        >
          {risk.map((note) => (
            <li key={note} className="flex items-start gap-1.5">
              <TriangleAlert size={12} strokeWidth={2} className="mt-1 shrink-0 text-warn-text" aria-hidden="true" />
              <span className="min-w-0 break-words">{note}</span>
            </li>
          ))}
        </ul>
      )}
      {children}
      {footer && (
        <footer
          className={`flex flex-wrap items-center gap-2 px-4 text-xs ${
            footerDivider ? "border-t border-hairline bg-canvas/35 py-2.5" : "pb-3 pt-0.5"
          }`}
        >
          {footer}
        </footer>
      )}
    </section>
  );
}

/** 说明超过这么多行 / 字就先收起（网关报错原文、长说明），给「展开」 */
const DETAIL_CLAMP_LINES = 4;
const DETAIL_CLAMP_CHARS = 240;

/**
 * 标题下的说明：路径类等宽单行省略（悬停看全）；长说明先收成 4 行、行尾给「展开 / 收起」
 * （T3 Code 长文本只露头尾、VS Code 报错折叠同一用意：卡片不被一大段原文撑开，按钮还在视线里）
 */
function DetailText({ detail, mono, title, top }: { detail: string; mono?: boolean; title?: string | null; top: string }) {
  const [open, setOpen] = useState(false);
  if (mono) {
    return (
      <div title={title ?? undefined} className={`${top} truncate font-mono text-micro leading-4 text-l3`}>
        {detail}
      </div>
    );
  }
  const long = detail.length > DETAIL_CLAMP_CHARS || detail.split("\n").length > DETAIL_CLAMP_LINES;
  return (
    <div className={top}>
      <div
        title={title ?? undefined}
        className={`whitespace-pre-line break-words text-xs leading-5 text-l3 ${long && !open ? "line-clamp-4" : ""}`}
      >
        {detail}
      </div>
      {long && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="mt-0.5 text-micro leading-4 text-l4 transition-colors hover:text-l2"
        >
          <span className="text-micro">{open ? "收起" : "展开全部"}</span>
        </button>
      )}
    </div>
  );
}

/**
 * 「终端在等你」通用卡（2026-10-27 用户拍板，取代自动弹出底部终端；样稿 .claude/mockups/terminal-waits.html）：
 * 终端里那一块原样贴出来、跟着屏实时变，下面一排按键直接发给终端；要输入文字时给输入框，屏上的网址做成按钮。
 * 想看整个终端点右上角「露出终端 / 打开终端」——由人点，不自动弹
 */
function ScreenCard({
  decision,
  screen,
  onOpenTerminal,
  onPeek,
}: {
  decision: ChatDecision;
  screen: ScreenDecision;
  onOpenTerminal: () => void;
  onPeek?: () => void;
}) {
  const [text, setText] = useState("");
  const [showInput, setShowInput] = useState(false);
  const { delivery, isSending, isDelivered, isLocked, submit } = useDecisionDelivery(decision.key);
  const screenImeRef = useRef(createImeLock());
  useEffect(() => () => screenImeRef.current.dispose(), []);
  const inputVisible = screen.typeIn || showInput;
  const primary = decision.options.find((o) => o.primary) ?? null;
  const tone = decision.tone ?? (!screen.live && !screen.keys ? "error" : "default");
  const pick = (opt: DecisionOption) => () => {
    submit(receiptOf(opt, decision.lockOnReply), () => opt.onClick());
  };
  // 终端原文跟着屏变：要你处理的那几行多在最底下，摘录默认贴底（T3 Code 长文本尾框同一用意）；
  // 人往上翻了就不再拽回去，翻回底部再接着跟
  const preRef = useRef<HTMLPreElement>(null);
  const followRef = useRef(true);
  const linesKey = screen.lines.join("\n");
  useEffect(() => {
    const el = preRef.current;
    if (el && followRef.current) el.scrollTop = el.scrollHeight;
  }, [linesKey]);
  const send = () => {
    const t = text.trim();
    if (!t) return;
    screen.onKey(`text:${t}`);
    setText("");
  };
  const key = (k: WaitKey, label: ReactNode, title: string) => (
    <button
      key={k}
      type="button"
      onClick={() => screen.onKey(k)}
      title={title}
      className="h-7 min-w-7 rounded-md border border-b-2 border-hairline bg-canvas/75 px-2 font-mono text-xs text-l2 transition-colors hover:border-field hover:bg-hover hover:text-l1 active:translate-y-px active:border-b"
    >
      {label}
    </button>
  );
  return (
    <CardShell
      label={decision.title}
      tone={tone}
      title={decision.title}
      detail={decision.detail}
      hint={decision.hint}
      onOpenTerminal={onOpenTerminal}
      onPeek={onPeek}
      busy={isLocked}
      onPrimary={isLocked ? null : primary ? pick(primary) : screen.keys ? () => screen.onKey("enter") : null}
      footer={
        <>
          {screen.links.map((url) => (
            <SecondaryButton key={url} title={url} className="max-w-[16rem]" onClick={() => screen.onOpenLink(url)}>
              在浏览器打开{linkHost(url)}
            </SecondaryButton>
          ))}
          {screen.keys && (
            <div className="flex flex-wrap items-center gap-1.5">
              {screen.yesNo && (
                <>
                  {key("char:y", "Y", "往终端按 y")}
                  {key("char:n", "N", "往终端按 n")}
                </>
              )}
              {screen.numbered > 0 && (
                <>
                  <span className="text-micro text-l4">选</span>
                  {Array.from({ length: screen.numbered }, (_, i) =>
                    key(`digit:${i + 1}`, i + 1, `往终端按 ${i + 1}`),
                  )}
                  <span className="ml-1 text-micro text-l4">或</span>
                </>
              )}
              {key("up", "↑", "往终端按 ↑")}
              {key("down", "↓", "往终端按 ↓")}
              {screen.horizontal && key("left", "←", "往终端按 ←")}
              {screen.horizontal && key("right", "→", "往终端按 →")}
              {screen.multiSelect && key("space", <span className="font-sans">空格</span>, "往终端按空格（勾选 / 取消）")}
              {screen.tabKey && key("tab", "Tab", "往终端按 Tab")}
              {key("enter", <span className="font-sans">回车</span>, "往终端按回车")}
              {screen.esc && key("esc", <span className="font-sans">Esc</span>, "往终端按 Esc")}
              {!screen.typeIn && (
                <button
                  type="button"
                  onClick={() => setShowInput((v) => !v)}
                  title="在聊天层直接输入文字发给终端"
                  className={DECISION_QUIET_CLS}
                >
                  {showInput ? "收起输入" : "输入文字"}
                </button>
              )}
            </div>
          )}
          {isSending ? (
            <SendingLine />
          ) : isDelivered && delivery.receipt ? (
            <ReceiptLine text={delivery.receipt} />
          ) : (
            <>
              {decision.options
                .filter((o) => o !== primary)
                .map((opt, i) => (
                  <SecondaryButton
                    key={`${i}-${opt.label}`}
                    tone={resolveOptionTone(opt)}
                    title={opt.title}
                    onClick={pick(opt)}
                  >
                    {opt.label}
                  </SecondaryButton>
                ))}
              {primary && (
                <PrimaryButton className="ml-auto" title={primary.title} onClick={pick(primary)}>
                  {primary.label}
                </PrimaryButton>
              )}
            </>
          )}
        </>
      }
    >
      <DeliveryFeedbackBanner error={delivery.error} staleNotice={delivery.staleNotice} />
      <div className="mx-4 mb-2.5 overflow-hidden rounded-lg border border-hairline bg-canvas">
        <div className="flex items-center gap-1.5 border-b border-hairline/80 bg-composer/40 px-3 py-1 text-micro text-l4">
          {screen.live && <span className="size-1.5 rounded-full bg-done" aria-hidden="true" />}
          {screen.live ? "终端原文 · 实时" : "终端原文"}
        </div>
        <pre
          ref={preRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
          }}
          className="ccode-chat-scroll max-h-56 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs leading-5 text-l2"
        >
          {screen.lines.join("\n")}
        </pre>
      </div>
      {inputVisible && (
        <form
          className="mx-4 mb-2.5 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            onCompositionStart={screenImeRef.current.onCompositionStart}
            onCompositionEnd={screenImeRef.current.onCompositionEnd}
            onKeyDown={(e) => {
              if (e.key === "Enter" && screenImeRef.current.blocksKey(e)) e.preventDefault();
            }}
            placeholder="要输入到终端的内容（如浏览器里给的代码）"
            spellCheck={false}
            className="h-7 min-w-0 flex-1 rounded-md border border-hairline bg-canvas px-2.5 font-mono text-xs text-l1 caret-l1 outline-none transition-colors focus:border-cta/70"
          />
          <button type="submit" disabled={!text.trim()} className={`${DECISION_PRIMARY_CLS} shrink-0`}>
            <span className="text-xs">发给终端</span>
          </button>
        </form>
      )}
    </CardShell>
  );
}

/** 链接按钮上的域名（「在浏览器打开 · claude.com」）；解析不了就不写 */
function linkHost(url: string): string {
  try {
    return ` · ${new URL(url).host}`;
  } catch {
    return "";
  }
}

function KeyCap({ children, inPrimary = false }: { children: ReactNode; inPrimary?: boolean }) {
  return (
    <kbd
      className={
        inPrimary
          ? "rounded-sm bg-black/10 px-1 py-px font-sans text-micro font-normal leading-none opacity-75"
          : "rounded-sm border border-hairline bg-canvas/60 px-1.5 py-px font-sans text-micro leading-4 text-l3"
      }
    >
      {children}
    </kbd>
  );
}

/** 主按钮：Mesa 琥珀（呼应上方 M▁ 等你决定与下方发送块），最右，带轻量键帽 */
function PrimaryButton({
  children,
  onClick,
  title,
  disabled,
  className = "",
}: {
  children: ReactNode;
  onClick: () => void;
  title?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      disabled={disabled}
      className={`${DECISION_PRIMARY_CLS} max-w-[20rem] gap-1.5 ${className}`}
    >
      <span className="truncate">{children}</span>
      <KeyCap inPrimary>{PRIMARY_KEY}</KeyCap>
    </button>
  );
}

/** 次要 / 拒绝 / 低调动作按钮：按 tone 区分细线次按钮与静默文字钮 */
function SecondaryButton({
  children,
  onClick,
  title,
  disabled,
  tone = "default",
  className = "",
}: {
  children: ReactNode;
  onClick: () => void;
  title?: string;
  disabled?: boolean;
  tone?: DecisionOptionTone;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      disabled={disabled}
      className={`${secondaryButtonClass(tone)} max-w-[18rem] ${className}`}
    >
      <span className="truncate">{children}</span>
    </button>
  );
}

/** 整行选项：左边标记（序号 / 单选圈 / 多选框），中间名字与说明，细线分隔 */
function OptionRow({
  mark,
  label,
  description,
  title,
  trailing,
  disabled,
  checkbox,
  checked,
  onClick,
}: {
  mark: ReactNode;
  label: string;
  description?: string | null;
  title?: string;
  trailing?: ReactNode;
  disabled?: boolean;
  checkbox?: boolean;
  checked?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role={checkbox ? "checkbox" : "listitem"}
      aria-checked={checkbox ? Boolean(checked) : undefined}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className="group flex w-full items-start gap-3 border-t border-hairline/80 px-4 py-2.5 text-left transition-colors enabled:hover:bg-hover disabled:opacity-60"
    >
      {mark}
      <span className="min-w-0 flex-1">
        <span className="block break-words text-sm leading-5 text-l1">{label}</span>
        {description && <span className="mt-0.5 block break-words text-xs leading-5 text-l3">{description}</span>}
      </span>
      {trailing && <span className="mt-0.5 shrink-0 text-l3">{trailing}</span>}
    </button>
  );
}

/** 通用菜单的序号；on = CLI 当前高亮 / 推荐那项（⌘↵ 选它，跟随当前主题克制主色） */
function NumberMark({ index, on }: { index: number; on: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`flex size-5 shrink-0 items-center justify-center rounded-md border text-micro tabular-nums transition-colors ${
        on
          ? "border-cta-bd bg-cta font-semibold text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)]"
          : "border-hairline bg-canvas/60 text-l3 group-hover:border-field group-hover:text-l1"
      }`}
    >
      {index + 1}
    </span>
  );
}

/** 单选：空心圈（点一下就选，终端光标停在哪不画——那不是推荐）；多选：方框，勾上跟随主题主色 */
function ChoiceMark({ multi, checked }: { multi: boolean; checked: boolean }) {
  if (multi) {
    return (
      <span
        aria-hidden="true"
        className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border transition-colors ${
          checked
            ? "border-cta-bd bg-cta text-cta-text"
            : "border-field bg-canvas/50 group-hover:border-l2"
        }`}
      >
        {checked && <Check size={11} strokeWidth={2.5} />}
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-0.5 size-4 shrink-0 rounded-full border border-field bg-canvas/40 transition-colors group-hover:border-l2"
    />
  );
}

/**
 * 方案确认卡（2026-10-26）：标题下整篇方案照 Markdown 排（长了在框里滚），下面几行开工选项各带「开工后怎么问你」，
 * 最后一行直接写意见 = 接着改方案；底栏左边「先不开工」，主按钮是终端当前高亮的那项开工。
 */
function PlanCard({
  requestKey,
  title,
  hint,
  plan,
  onOpenTerminal,
  onPeek,
}: {
  requestKey: string;
  title: string;
  hint?: string | null;
  plan: PlanDecision;
  onOpenTerminal: () => void;
  onPeek?: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [annotateMode, setAnnotateMode] = useState(false);
  const [activeSec, setActiveSec] = useState<string | null>(null);
  const [secDraft, setSecDraft] = useState("");
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const hasPendingInput = Boolean(draft.trim() || secDraft.trim() || annotations.length > 0);
  const { delivery, isSending, isDelivered, isLocked, submit } = useDecisionDelivery(
    requestKey,
    hasPendingInput,
  );
  const planImeRef = useRef(createImeLock());
  useEffect(() => () => planImeRef.current.dispose(), []);
  const primary = plan.go.find((o) => o.primary) ?? null;
  const hasDraft = Boolean(draft.trim());
  const planSections = plan.text && !plan.fromScreen ? splitPlanSections(plan.text) : [];
  const pick = (opt: DecisionOption) => () => {
    submit(opt.receipt ?? null, () => opt.onClick(), () => {
      setDraft("");
      setSecDraft("");
      setActiveSec(null);
      setAnnotations([]);
      setAnnotateMode(false);
    });
  };
  function sendDraft() {
    const text = draft.trim();
    const revise = plan.onRevise;
    if (!text || !revise || isLocked) return;
    submit(
      plan.reviseReceipt ?? null,
      () => revise(text),
      () => {
        setDraft("");
      },
    );
  }
  function addSectionAnnotation(sec: { id: string; heading: string; body: string }) {
    if (!secDraft.trim() || isLocked) return;
    setAnnotations((prev) => [
      ...prev,
      {
        id: `${sec.id}:${Date.now()}`,
        source: `方案 · ${sec.heading}`,
        excerpt: sec.body || sec.heading,
        comment: secDraft.trim(),
      },
    ]);
    setSecDraft("");
    setActiveSec(null);
  }
  function submitAnnotations() {
    const revise = plan.onRevise;
    if (!revise || isLocked || annotations.length === 0) return;
    const text = formatReviewAnnotations(annotations, "请按以下方案批注修改方案，先不开工：");
    if (!text) return;
    submit(
      plan.reviseReceipt ?? null,
      () => revise(text),
      () => {
        setAnnotations([]);
        setAnnotateMode(false);
      },
    );
  }
  return (
    <CardShell
      label={title}
      title={title}
      detail={plan.path ? `方案文件：${plan.path}` : null}
      detailMono={Boolean(plan.path)}
      hint={hint}
      onOpenTerminal={onOpenTerminal}
      onPeek={onPeek}
      busy={isLocked}
      onPrimary={primary && !isLocked ? pick(primary) : null}
      footerDivider
      footer={
        isSending ? (
          <SendingLine />
        ) : isDelivered && delivery.receipt ? (
          <ReceiptLine text={delivery.receipt} />
        ) : (
          <>
            {plan.onRevise && <span className="mr-auto text-micro text-l4">也可以在下面的输入框里说要改哪里</span>}
            {plan.others.map((opt, i) => (
              <SecondaryButton
                key={`${i}-${opt.label}`}
                tone={resolveOptionTone(opt)}
                title={opt.title}
                className={!plan.onRevise && i === 0 ? "mr-auto" : ""}
                onClick={pick(opt)}
              >
                {opt.label}
              </SecondaryButton>
            ))}
            {primary && (
              <PrimaryButton
                className={plan.onRevise || plan.others.length ? "" : "ml-auto"}
                title={primary.title}
                onClick={pick(primary)}
              >
                {primary.label}
              </PrimaryButton>
            )}
          </>
        )
      }
    >
      <DeliveryFeedbackBanner error={delivery.error} staleNotice={delivery.staleNotice} />
      {plan.text && (
        <div className="mx-4 mb-3 max-h-[min(24rem,45vh)] overflow-y-auto rounded-lg border border-hairline bg-canvas px-3.5 py-2.5 ccode-chat-scroll">
          {plan.onRevise && !isDelivered && planSections.length > 0 && (
            <div className="mb-2 flex items-center justify-between border-b border-hairline/70 pb-1.5 text-micro text-l4">
              <span>{annotateMode ? "点每一节右侧的「+ 批注」逐段写意见" : "方案预览"}</span>
              <button
                type="button"
                onClick={() => {
                  setAnnotateMode((v) => !v);
                  setActiveSec(null);
                }}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
              >
                <MessageSquarePlus size={12} aria-hidden="true" />
                <span>{annotateMode ? "返回阅读视图" : "逐段批注"}</span>
              </button>
            </div>
          )}
          {plan.fromScreen ? (
            <>
              <div className="whitespace-pre-wrap break-words text-sm leading-6 text-l2">{plan.text}</div>
              <div className="mt-1 text-micro text-l4">照终端里显示的抄下来；方案长时这里只有屏上那一截，全文点「露出终端」看</div>
            </>
          ) : annotateMode && planSections.length > 0 ? (
            <div data-plan-annotate-list="1" className="space-y-2.5">
              {planSections.map((sec) => (
                <div key={sec.id} className="ccode-well rounded-lg border border-hairline px-2.5 py-2">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-l1">{sec.heading}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveSec(sec.id);
                        setSecDraft("");
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                    >
                      <MessageSquarePlus size={11} aria-hidden="true" />
                      批注
                    </button>
                  </div>
                  {sec.body && (
                    <div className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-l3">
                      {sec.body}
                    </div>
                  )}
                  {activeSec === sec.id && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        addSectionAnnotation(sec);
                      }}
                      className="mt-2 flex items-center gap-1.5 border-t border-hairline pt-1.5"
                    >
                      <input
                        autoFocus
                        value={secDraft}
                        onChange={(e) => setSecDraft(e.target.value)}
                        onCompositionStart={planImeRef.current.onCompositionStart}
                        onCompositionEnd={planImeRef.current.onCompositionEnd}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && planImeRef.current.blocksKey(e)) e.preventDefault();
                        }}
                        aria-label={`批注方案：${sec.heading}`}
                        placeholder="写下对这一节的修改意见…"
                        className="h-7 min-w-0 flex-1 bg-transparent text-xs text-l1 caret-l1 outline-none placeholder:text-l4"
                      />
                      <button
                        type="submit"
                        disabled={!secDraft.trim()}
                        className="rounded border border-cta-bd bg-cta px-2 py-0.5 text-micro font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] disabled:opacity-40"
                      >
                        添加
                      </button>
                      <button
                        type="button"
                        aria-label="取消这一节批注"
                        onClick={() => setActiveSec(null)}
                        className="rounded p-1 text-l4 hover:bg-hover hover:text-l1"
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </form>
                  )}
                </div>
              ))}
              {annotations.length > 0 && (
                <div
                  data-plan-annotations="1"
                  className="ccode-well rounded-lg border border-cta/30 px-2.5 py-2 text-xs"
                >
                  <div className="mb-1 flex items-center gap-2">
                    <span className="font-medium text-l1">已添加 {annotations.length} 条方案批注</span>
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={submitAnnotations}
                      className="ml-auto rounded-md border border-cta-bd bg-cta px-2.5 py-1 text-micro font-medium text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isSending ? "正在送达…" : "按批注改方案"}
                    </button>
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => setAnnotations([])}
                      className="rounded px-1.5 py-1 text-micro text-l4 hover:bg-hover hover:text-l2 disabled:opacity-40"
                    >
                      清空
                    </button>
                  </div>
                  <ul className="space-y-0.5 text-micro text-l2">
                    {annotations.map((a) => (
                      <li key={a.id} className="flex items-start gap-1.5">
                        <span className="min-w-0 flex-1">
                          <span className="text-l3">{a.source}</span>：{a.comment}
                        </span>
                        <button
                          type="button"
                          aria-label="移除方案批注"
                          onClick={() => setAnnotations((prev) => prev.filter((x) => x.id !== a.id))}
                          className="shrink-0 rounded p-0.5 text-l4 hover:bg-hover hover:text-l1"
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <ChatMarkdown text={plan.text} cwd={plan.cwd} />
          )}
        </div>
      )}
      <div role="list">
        {plan.go.map((opt, i) => (
          <OptionRow
            key={`${i}-${opt.label}`}
            mark={<NumberMark index={i} on={Boolean(opt.primary)} />}
            label={opt.label}
            description={opt.description}
            title={opt.title}
            trailing={opt.primary ? <KeyCap>{PRIMARY_KEY}</KeyCap> : null}
            disabled={isLocked}
            onClick={pick(opt)}
          />
        ))}
      </div>
      {plan.onRevise && !isDelivered && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendDraft();
          }}
          className="flex items-center gap-3 border-t border-hairline/80 px-4 py-1.5 transition-colors focus-within:bg-hover"
        >
          <span className="flex size-5 shrink-0 items-center justify-center text-l4" aria-hidden="true">
            <PenLine size={13} strokeWidth={1.8} />
          </span>
          <input
            value={draft}
            disabled={isLocked}
            onChange={(e) => setDraft(e.target.value)}
            onCompositionStart={planImeRef.current.onCompositionStart}
            onCompositionEnd={planImeRef.current.onCompositionEnd}
            onKeyDown={(e) => {
              if (e.key === "Enter" && planImeRef.current.blocksKey(e)) e.preventDefault();
            }}
            aria-label="接着改方案：写下要改哪里"
            placeholder="接着改方案：写下要改哪里，先不开工"
            className="h-8 min-w-0 flex-1 bg-transparent text-sm text-l1 caret-l1 outline-none placeholder:text-l4 disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={!hasDraft || isLocked}
            title="把意见交回去，它照着改方案"
            aria-label="把意见交回去，它照着改方案"
            className={`flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
              hasDraft && !isLocked
                ? "border border-cta-bd bg-cta text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105"
                : "text-l4 opacity-40"
            }`}
          >
            <CornerDownLeft size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </form>
      )}
    </CardShell>
  );
}

/**
 * Claude 提问表单（2026-10-22 起按表单读，2026-11-27 贴合 Mesa 风格）：问句是标题，右上角紧凑翻页「‹ 2 / 4 ›」，
 * 当前题签伴随 Mesa `▁` 琥珀横标；选项整行、细线分隔，最后一行直接写自己的答案；底栏「先不答，直接聊」+ 琥珀主按钮。
 * 多题答完（或翻到最后）是确认页：列出每题答案，「整组不答」/「提交回答」。
 */
function AskCard({
  form,
  pending,
  onAction,
  onOpenTerminal,
  onPeek,
}: {
  form: ClaudeAsk;
  pending: boolean;
  onAction: (action: AskAction) => void;
  onOpenTerminal: () => void;
  onPeek?: () => void;
}) {
  const title = form.kind === "question" ? form.question : "确认提交这些回答？";
  const tab = form.current !== null ? form.tabs[form.current] : form.tabs.length === 1 ? form.tabs[0] : null;
  const multi = form.kind === "question" && form.multiSelect;
  const canSubmit = form.kind === "question" && multi && form.rows.some((r) => r.kind === "submit");
  // 只剩这一题没答（或只有一题）：交了就到确认页 / 交卷；否则是「下一题」
  const lastOpen =
    form.tabs.length <= 1 ||
    (form.current !== null && form.tabs.every((t, i) => i === form.current || t.answered));
  const primary =
    form.kind === "review"
      ? { label: "提交回答", run: () => onAction({ kind: "confirm" }) }
      : canSubmit
        ? { label: lastOpen ? "提交这一题" : "下一题", run: () => onAction({ kind: "submit" }) }
        : null;
  // 多题时写明还剩几题没答（Codex「Question 1/2 (2 unanswered)」同一用意），翻页胶囊只管在第几题
  const unanswered = form.tabs.length > 1 ? form.tabs.filter((t) => !t.answered).length : 0;
  return (
    <CardShell
      label={title}
      busy={pending}
      eyebrow={
        form.kind === "question" && tab ? (
          <div className="flex items-center gap-1.5 text-micro leading-4 text-l3">
            {tab.answered && <Check size={11} strokeWidth={2.2} className="text-done" aria-hidden="true" />}
            <span className="truncate">{tab.label}</span>
            {multi && <span className="text-l4">· 可多选</span>}
            {unanswered > 0 && <span className="shrink-0 text-l4">· 还有 {unanswered} 题没答</span>}
          </div>
        ) : null
      }
      title={title}
      meta={<AskPager form={form} pending={pending} onAction={onAction} />}
      onOpenTerminal={onOpenTerminal}
      onPeek={onPeek}
      onPrimary={primary && !pending ? primary.run : null}
      footerDivider
      footer={
        <>
          {form.kind === "question" && (
            <span className="mr-auto text-micro text-l4">
              {form.secret
                ? "请在上方掩码输入框中填写"
                : form.allowFree === false && form.options.length > 0
                  ? form.options.length <= 9
                    ? "点选或按序号选择"
                    : "点选上方选项"
                  : form.options.length === 0
                    ? "在上方或下面的输入框里写答案"
                    : `${form.options.length <= 9 ? "按序号选，" : ""}也可以在下面的输入框里写答案`}
            </span>
          )}
          {form.kind === "review" && form.current !== null && form.tabs.length > 1 && (
            <span className="mr-auto text-micro text-l4">点一题回去改</span>
          )}
          {form.kind === "question" && form.rows.some((r) => r.kind === "chat") && (
            <SecondaryButton
              tone="quiet"
              disabled={pending}
              onClick={() => onAction({ kind: "chat" })}
              title="这几题先不答（终端里的「Chat about this」）：它会接着往下说，你再在输入框里聊"
            >
              先不答，直接聊
            </SecondaryButton>
          )}
          {form.kind === "review" && (
            <SecondaryButton
              tone="quiet"
              disabled={pending}
              onClick={() => onAction({ kind: "cancel" })}
              title="整组都不答（终端里的「Cancel」）：这一轮会停下"
            >
              整组不答
            </SecondaryButton>
          )}
          {primary && (
            // 提问页左边已有提示占住 mr-auto，主按钮紧跟「先不答」靠右；确认页左边是「整组不答」（能回看时左边还有提示），主按钮自己推到最右
            <PrimaryButton
              className={form.kind === "review" && (form.current === null || form.tabs.length < 2) ? "ml-auto" : ""}
              disabled={pending}
              onClick={primary.run}
            >
              {primary.label}
            </PrimaryButton>
          )}
        </>
      }
    >
      {form.kind === "question" ? (
        <AskQuestionBody form={form} pending={pending} onAction={onAction} />
      ) : (
        <AskReviewBody form={form} pending={pending} onAction={onAction} />
      )}
    </CardShell>
  );
}

/** 多题时右上角翻页：‹ 2 / 4 ›，翻过最后一题是确认页；认不出当前在哪题时不给翻 */
function AskPager({ form, pending, onAction }: { form: ClaudeAsk; pending: boolean; onAction: (a: AskAction) => void }) {
  const n = form.tabs.length;
  if (n < 2) return null;
  const cur = form.current;
  const canSwitch = cur !== null && !pending;
  const go = (index: number) => onAction({ kind: "tab", index });
  const arrow =
    "flex size-6 items-center justify-center rounded-sm text-l3 transition-colors enabled:hover:bg-hover enabled:hover:text-l1 disabled:opacity-35";
  return (
    <span className="mr-1 inline-flex items-center rounded-md border border-hairline bg-canvas/50 p-0.5">
      <button type="button" aria-label="上一题" disabled={!canSwitch || cur === 0} onClick={() => go(cur! - 1)} className={arrow}>
        <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <span className="min-w-[2.75rem] px-1 text-center text-micro tabular-nums text-l2" aria-live="polite">
        {cur === null ? `共 ${n} 题` : cur >= n ? "确认" : `${cur + 1} / ${n}`}
      </span>
      <button type="button" aria-label="下一题" disabled={!canSwitch || cur! >= n} onClick={() => go(cur! + 1)} className={arrow}>
        <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </span>
  );
}

function AskQuestionBody({
  form,
  pending,
  onAction,
}: {
  form: AskQuestion;
  pending: boolean;
  onAction: (a: AskAction) => void;
}) {
  const [draft, setDraft] = useState("");
  const askImeRef = useRef(createImeLock());
  useEffect(() => () => askImeRef.current.dispose(), []);
  useEffect(() => {
    setDraft("");
  }, [form.current]);
  const multi = form.multiSelect;
  const allowFree = form.allowFree !== false || form.options.length === 0;
  const secret = form.secret === true;
  const hasDraft = Boolean(draft.trim());
  const numbered = form.options.length > 0 && form.options.length <= 9;
  const ref = useRef<HTMLDivElement>(null);
  const pickRef = useRef<(i: number) => void>(() => {});
  pickRef.current = (i: number) => {
    if (!pending && form.options[i]) onAction({ kind: "pick", index: i });
  };
  // 数字键 1-9 选项（T3 Code / VS Code 同口径）：只认焦点落在这张卡上（点过一行、Tab 进来）且不在输入框里；
  // 焦点在聊天输入框时只打一个序号再发送，ChatSurface 同样按选这一项处理
  useEffect(() => {
    if (!numbered) return;
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || !/^[1-9]$/.test(e.key)) return;
      const card = ref.current?.closest("section");
      const active = document.activeElement as HTMLElement | null;
      if (!card || !active || !card.contains(active)) return;
      if (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable) return;
      e.preventDefault();
      pickRef.current(Number(e.key) - 1);
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [numbered]);
  function sendDraft() {
    const text = draft.trim();
    if (!text || pending || !allowFree) return;
    onAction({ kind: "text", text });
    setDraft("");
  }
  return (
    <div ref={ref}>
      {form.options.map((opt, i) => (
        <OptionRow
          key={`${i}-${opt.label}`}
          mark={<ChoiceMark multi={multi} checked={Boolean(opt.checked)} />}
          label={opt.label}
          description={opt.description}
          trailing={numbered ? <KeyCap>{i + 1}</KeyCap> : null}
          disabled={pending}
          checkbox={multi}
          checked={Boolean(opt.checked)}
          onClick={() => onAction({ kind: "pick", index: i })}
        />
      ))}
      {/* 最后一项「自己写」：字写在终端那一行里，单选写完就交，多选写进去自动勾上；纯选择题（allowFree=false）隐藏 */}
      {allowFree && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendDraft();
          }}
          className="flex items-center gap-3 border-t border-hairline/80 px-4 py-1.5 transition-colors focus-within:bg-hover"
        >
          {multi && form.freeText ? (
            <ChoiceMark multi checked={Boolean(form.freeChecked)} />
          ) : (
            <span className="flex size-4 shrink-0 items-center justify-center text-l4" aria-hidden="true">
              <PenLine size={13} strokeWidth={1.8} />
            </span>
          )}
          <input
            type={secret ? "password" : "text"}
            autoComplete={secret ? "off" : undefined}
            value={draft}
            disabled={pending}
            onChange={(e) => setDraft(e.target.value)}
            onCompositionStart={askImeRef.current.onCompositionStart}
            onCompositionEnd={askImeRef.current.onCompositionEnd}
            onKeyDown={(e) => {
              if (e.key === "Enter" && askImeRef.current.blocksKey(e)) e.preventDefault();
            }}
            aria-label={secret ? "输入敏感答案" : "自己写答案"}
            placeholder={
              form.freeText
                ? secret
                  ? "已填写内容，再写会替换"
                  : `已写「${form.freeText}」，再写会替换`
                : form.options.length === 0
                  ? secret
                    ? "输入敏感内容（将掩码隐藏）"
                    : "输入你的回答"
                  : multi
                    ? "还有别的？写上会自动勾上"
                    : secret
                      ? "都不合适？输入自定义内容（掩码隐藏）"
                      : "都不合适？写你自己的答案"
            }
            className="h-8 min-w-0 flex-1 bg-transparent text-sm text-l1 caret-l1 outline-none placeholder:text-l4 disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={pending || !hasDraft}
            title={multi ? "写进去并勾上" : "就答这个"}
            aria-label={multi ? "写进去并勾上" : "就答这个"}
            className={`flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
              !pending && hasDraft
                ? "border border-cta-bd bg-cta text-cta-text shadow-[inset_0_1px_0_rgb(255_255_255/0.16)] hover:brightness-105"
                : "text-l4 opacity-40"
            }`}
          >
            <CornerDownLeft size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </form>
      )}
    </div>
  );
}

/**
 * 确认页：每题问句 + 答案一格；知道当前在哪（能翻页）时整格可点、回到那一题改（Codex「Go back」、VS Code 汇总页同一用意），
 * 没答的那格正文保持中性灰、仅跳转提示用暖沙色，不必翻回去一题题找
 */
function AskReviewBody({
  form,
  pending,
  onAction,
}: {
  form: AskReview;
  pending: boolean;
  onAction: (a: AskAction) => void;
}) {
  const canJump = form.current !== null && form.tabs.length > 1;
  return (
    <div>
      {form.warning && (
        <div className="flex items-center gap-1.5 px-4 pb-2 text-xs text-l2">
          <TriangleAlert size={12} strokeWidth={2} className="shrink-0 text-warn-text" aria-hidden="true" />
          <span>
            {/^You have not answered all questions/i.test(form.warning) || form.warning === "还有题没答"
              ? "还有题没答，没答的会空着交上去"
              : form.warning}
          </span>
        </div>
      )}
      {form.answers.map((a, i) => {
        const body = (
          <>
            <span className="block break-words text-micro leading-4 text-l4">{a.question}</span>
            {a.answer ? (
              <span className="mt-0.5 block break-words text-sm leading-5 text-l1">{a.answer}</span>
            ) : (
              <span className="mt-0.5 block text-sm leading-5 text-l2">
                没答{canJump ? <span className="text-warn-text"> · 点这里去答</span> : ""}
              </span>
            )}
          </>
        );
        return canJump && i < form.tabs.length ? (
          <button
            key={i}
            type="button"
            disabled={pending}
            onClick={() => onAction({ kind: "tab", index: i })}
            title="回到这一题改答案"
            className="group flex w-full items-start gap-3 border-t border-hairline/80 px-4 py-2.5 text-left transition-colors enabled:hover:bg-hover disabled:opacity-60"
          >
            <span className="min-w-0 flex-1">{body}</span>
            <PenLine
              size={12}
              strokeWidth={1.8}
              className="mt-1 shrink-0 text-l4 opacity-0 transition-opacity group-hover:opacity-100"
              aria-hidden="true"
            />
          </button>
        ) : (
          <div key={i} className="border-t border-hairline/80 px-4 py-2.5">
            {body}
          </div>
        );
      })}
    </div>
  );
}
