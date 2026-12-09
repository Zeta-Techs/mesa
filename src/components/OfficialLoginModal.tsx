import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  RefreshCw,
  Send,
  Terminal,
} from "lucide-react";
import { Modal } from "./Modal";
import AgentIcon from "./AgentIcon";
import { useAppStore } from "../store";
import type { OfficialLoginSessionDto } from "../types";
import {
  agentNeedsTerminalLogin,
  defaultOfficialLoginMethod,
  formatOfficialIdentity,
  officialLoginMethodsFor,
} from "../official-login";

export interface OfficialLoginTarget {
  agentId: string;
  agentLabel: string;
  bindingId?: string | null;
  accountName?: string | null;
  version?: string | null;
  connected?: boolean;
  email?: string | null;
  plan?: string | null;
}

export function OfficialLoginModal({
  target,
  onClose,
  onCompleted,
  onFallbackTerminal,
}: {
  target: OfficialLoginTarget | null;
  onClose: () => void;
  /** 登录成功后通知外层刷新官方状态与连接列表 */
  onCompleted: (agentId: string) => Promise<void> | void;
  /** 兜底：改用内嵌终端完成登录 */
  onFallbackTerminal: (target: OfficialLoginTarget) => void;
}) {
  const hasOutboundProxy = Boolean(useAppStore((s) => s.settings?.outboundProxy?.trim()));
  const [method, setMethod] = useState<string>("default");
  const [session, setSession] = useState<OfficialLoginSessionDto | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<"url" | "code" | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [sendingInput, setSendingInput] = useState(false);
  const sessionIdRef = useRef<string | null>(null);
  const completedNotifiedRef = useRef(false);

  const agentId = target?.agentId ?? "";
  const methods = target ? officialLoginMethodsFor(target.agentId) : [];
  const terminalOnly = target ? agentNeedsTerminalLogin(target.agentId) : false;

  async function cancelCurrentSession() {
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    if (!sid) return;
    await invoke("official_login_cancel", { sessionId: sid }).catch(() => {});
  }

  async function startFlow(nextTarget: OfficialLoginTarget, nextMethod: string) {
    await cancelCurrentSession();
    completedNotifiedRef.current = false;
    setSession(null);
    setStartError(null);
    setShowLogs(false);
    setShowPaste(false);
    setPasteValue("");
    setStarting(true);
    try {
      const dto = await invoke<OfficialLoginSessionDto>("official_login_start", {
        agent: nextTarget.agentId,
        bindingId: nextTarget.bindingId ?? null,
        method: nextMethod,
      });
      sessionIdRef.current = dto.status === "running" ? dto.sessionId : null;
      setSession(dto);
    } catch (e) {
      setStartError(String(e));
    } finally {
      setStarting(false);
    }
  }

  // 打开弹层时自动按默认方式拉起（仅需终端的 CLI 不自动起进程，直接显示终端按钮）
  useEffect(() => {
    if (!target) {
      void cancelCurrentSession();
      setSession(null);
      setStartError(null);
      return;
    }
    const def = defaultOfficialLoginMethod(target.agentId);
    setMethod(def);
    if (!agentNeedsTerminalLogin(target.agentId)) {
      void startFlow(target, def);
    } else {
      setSession(null);
      setStartError(null);
    }
    return () => {
      void cancelCurrentSession();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.agentId, target?.bindingId]);

  // 轮询正在进行的登录会话（切去外部浏览器登录时窗口可能失焦，不按 document.hidden 停轮询；仅加 inFlight 互斥防慢响应叠调用）
  useEffect(() => {
    if (!target || !session || session.status !== "running") return;
    let alive = true;
    let inFlight = false;
    const timer = window.setInterval(async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      try {
        const next = await invoke<OfficialLoginSessionDto>("official_login_poll", {
          sessionId: session.sessionId,
        });
        if (!alive) return;
        setSession(next);
        if (next.status !== "running") {
          sessionIdRef.current = null;
          if (next.status === "succeeded" && !completedNotifiedRef.current) {
            completedNotifiedRef.current = true;
            await onCompleted(target.agentId);
          }
        }
      } catch {
        // 会话已结束或清理
      } finally {
        inFlight = false;
      }
    }, 650);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [target, session, onCompleted]);

  if (!target) return null;

  const currentMethodMeta = methods.find((m) => m.id === method) ?? methods[0];
  const identity = formatOfficialIdentity(target.email, target.plan);
  const isRunning = starting || session?.status === "running";
  const isSucceeded = session?.status === "succeeded";
  const isFailed = session?.status === "failed" || Boolean(startError);

  async function copyText(key: "url" | "code", text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      // 忽略剪贴板权限异常
    }
  }

  async function handleSendPaste() {
    if (!session || session.status !== "running" || !pasteValue.trim()) return;
    setSendingInput(true);
    try {
      await invoke("official_login_send_input", {
        sessionId: session.sessionId,
        input: pasteValue.trim(),
      });
      setPasteValue("");
    } catch (e) {
      setStartError(String(e));
    } finally {
      setSendingInput(false);
    }
  }

  function handleClose() {
    void cancelCurrentSession();
    onClose();
  }

  return (
    <Modal
      open={Boolean(target)}
      onClose={handleClose}
      size="md"
      dismissOnBackdrop={!isRunning}
      title={
        <span className="inline-flex items-center gap-2">
          <AgentIcon agent={agentId} label={target.agentLabel} size={18} />
          <span>登录 {target.agentLabel} 官方账号</span>
          {target.version && (
            <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-micro font-normal text-l3">
              v{target.version}
            </span>
          )}
        </span>
      }
      description={
        target.accountName
          ? `账号：${target.accountName} · 由本机官方 CLI 完成认证，Mesa 不读取或保存你的登录令牌`
          : "由本机官方 CLI 完成认证，Mesa 不读取或保存你的登录令牌"
      }
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              void cancelCurrentSession();
              onFallbackTerminal(target);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Terminal size={13} />
            改用终端登录
          </button>
          <div className="flex items-center gap-2">
            {isFailed && !terminalOnly && (
              <button
                type="button"
                onClick={() => void startFlow(target, method)}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-field px-3 text-xs text-l1 hover:bg-hover"
              >
                <RefreshCw size={12} />
                重试
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              className={`h-8 rounded-md px-3.5 text-xs font-medium ${
                isSucceeded
                  ? "border border-cta-bd bg-cta text-cta-text hover:brightness-110"
                  : "border border-field text-l2 hover:bg-hover hover:text-l1"
              }`}
            >
              {isSucceeded ? "完成" : isRunning ? "取消" : "关闭"}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-3.5 text-xs">
        {/* 多方式选择（Codex 浏览器/设备码、Claude 订阅/SSO） */}
        {methods.length > 1 && (
          <div>
            <div className="mb-1.5 text-l3">登录方式</div>
            <div className="grid grid-cols-2 gap-2">
              {methods.map((opt) => {
                const active = opt.id === method;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={starting}
                    onClick={() => {
                      setMethod(opt.id);
                      if (!opt.needsTerminal) {
                        void startFlow(target, opt.id);
                      }
                    }}
                    className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                      active
                        ? "border-field bg-seg-sel/80 text-l1"
                        : "border-hairline bg-inset/60 text-l2 hover:border-field hover:bg-hover"
                    }`}
                  >
                    <div className="font-medium text-l1">{opt.label}</div>
                    <div className="mt-0.5 text-micro leading-4 text-l3">{opt.hint}</div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 仅终端登录的家（Gemini / Qwen / CodeBuddy） */}
        {terminalOnly ? (
          <div className="rounded-lg border border-hairline bg-inset/70 p-4">
            <p className="leading-relaxed text-l2">{currentMethodMeta?.hint}</p>
            <button
              type="button"
              onClick={() => onFallbackTerminal(target)}
              className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-md border border-cta-bd bg-cta px-3.5 text-xs font-medium text-cta-text hover:brightness-110"
            >
              <Terminal size={13} />
              打开内嵌登录终端
            </button>
          </div>
        ) : isSucceeded ? (
          <div className="rounded-lg border border-ok-text/30 bg-ok/20 p-4">
            <div className="flex items-center gap-2 font-medium text-ok-text">
              <Check size={15} strokeWidth={2.4} />
              <span>官方账号登录成功</span>
            </div>
            <p className="mt-1.5 text-l2">
              {identity
                ? `当前已认证身份：${identity}`
                : "连接页已自动刷新状态，可以直接用这条连接发起对话。"}
            </p>
          </div>
        ) : (
          <div className="space-y-3 rounded-lg border border-hairline bg-inset/60 p-4">
            {/* 状态头 */}
            <div className="flex items-center gap-2 text-l1">
              {isRunning ? (
                <>
                  <RefreshCw size={13} className="animate-spin text-l3" />
                  <span className="font-medium">
                    {session?.authUrl || session?.deviceCode
                      ? "请在浏览器完成认证，完成后这里会自动更新…"
                      : `正在拉起 ${target.agentLabel} 官方登录…`}
                  </span>
                </>
              ) : isFailed ? (
                <span className="font-medium text-err-text">
                  {startError ?? session?.error ?? "登录未能完成"}
                </span>
              ) : (
                <span className="text-l3">准备就绪</span>
              )}
            </div>

            {/* 一次性设备码大卡片 */}
            {session?.deviceCode && (
              <div className="rounded-md border border-field bg-canvas/80 px-3.5 py-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-micro text-l3">一次性设备码（在浏览器页面输入）</span>
                  <button
                    type="button"
                    onClick={() => void copyText("code", session.deviceCode!)}
                    className="inline-flex h-6 items-center gap-1 rounded px-2 text-micro text-l2 hover:bg-hover hover:text-l1"
                  >
                    {copiedKey === "code" ? <Check size={11} className="text-ok-text" /> : <Copy size={11} />}
                    {copiedKey === "code" ? "已复制" : "复制设备码"}
                  </button>
                </div>
                <div className="mt-1.5 select-all font-mono text-lg font-semibold tracking-widest text-l1">
                  {session.deviceCode}
                </div>
              </div>
            )}

            {/* 登录链接主按钮 */}
            {session?.authUrl && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void openUrl(session.authUrl!).catch(() => {})}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-cta-bd bg-cta px-3.5 text-xs font-medium text-cta-text hover:brightness-110"
                  >
                    <ExternalLink size={13} />
                    打开浏览器登录
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyText("url", session.authUrl!)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-field px-3 text-xs text-l2 hover:bg-hover hover:text-l1"
                  >
                    {copiedKey === "url" ? <Check size={12} className="text-ok-text" /> : <Copy size={12} />}
                    {copiedKey === "url" ? "已复制链接" : "复制链接"}
                  </button>
                </div>
                <div className="truncate rounded bg-canvas/60 px-2.5 py-1.5 font-mono text-micro text-l3">
                  {session.authUrl}
                </div>
              </div>
            )}

            {/* 无网址/无设备码的兜底提示 */}
            {isRunning && !session?.authUrl && !session?.deviceCode && (
              <p className="leading-relaxed text-l3">
                如果浏览器已经自动弹出，请直接完成授权；如果等了几秒仍没反应，可以展开下方日志查看或点左下角「改用终端登录」。
              </p>
            )}

            {/* 粘贴回调链接 / 输入验证码（远程或代理环境兜底） */}
            {isRunning && (
              <div className="border-t border-hairline/70 pt-2.5">
                <button
                  type="button"
                  onClick={() => setShowPaste((v) => !v)}
                  className="inline-flex items-center gap-1 text-micro text-l3 hover:text-l1"
                >
                  {showPaste ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  浏览器跳转完要求贴回回调地址或验证码？点这里输入
                </button>
                {showPaste && (
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      type="text"
                      value={pasteValue}
                      onChange={(e) => setPasteValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleSendPaste();
                      }}
                      placeholder="粘贴回调链接或授权码，回车提交给官方 CLI"
                      className="h-8 flex-1 rounded-md border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
                    />
                    <button
                      type="button"
                      disabled={sendingInput || !pasteValue.trim()}
                      onClick={() => void handleSendPaste()}
                      className="inline-flex h-8 items-center gap-1 rounded-md border border-field px-2.5 text-xs text-l1 hover:bg-hover disabled:opacity-45"
                    >
                      <Send size={12} />
                      提交
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 出网代理温和提示 */}
        {!hasOutboundProxy && !isSucceeded && (
          <p className="text-micro leading-relaxed text-l3">
            提示：官方账号直连厂商服务；如果浏览器打不开或长时间卡住，请先到「设置 → 网络」填写出网代理再重试。
          </p>
        )}

        {/* 折叠日志（已脱敏） */}
        {session && session.logLines.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setShowLogs((v) => !v)}
              className="inline-flex items-center gap-1 text-micro text-l3 hover:text-l1"
            >
              {showLogs ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              查看官方 CLI 过程日志（{session.logLines.length} 行）
            </button>
            {showLogs && (
              <pre className="mt-1.5 max-h-36 overflow-auto rounded-md border border-hairline bg-canvas/80 p-2.5 font-mono text-micro leading-5 text-l3 whitespace-pre-wrap break-all">
                {session.logLines.join("\n")}
              </pre>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
