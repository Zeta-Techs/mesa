import { useEffect, useState } from "react";
import { invokeCommand } from "../ipc";
import { Eye, EyeOff, KeyRound, ShieldCheck, Trash2, X } from "lucide-react";
import {
  formatSecretInjectedNotice,
  validateSecretVarName,
  type SessionSecretSetResultDto,
  type SessionSecretSummaryDto,
} from "../session-secrets";

/**
 * 防泄露「临时口令输入弹层」（聊天输入框 ＋ → 注入临时口令）：
 * 明文口令只经本机内存与 0600 临时文件供脚本读取，绝不写入对话记录、不发给模型、退出 Mesa 自动清空。
 */
export default function SecretInputModal({
  open,
  scope,
  onClose,
  onInjectedNotice,
}: {
  open: boolean;
  /** 当前会话目录（为空时归入全局临时作用域） */
  scope: string | null;
  onClose: () => void;
  /** 用户勾选「顺带发一句无明文提示给 AI」时回调，只传入变量名与临时文件路径 */
  onInjectedNotice?: (notice: string) => void;
}) {
  const [list, setList] = useState<SessionSecretSummaryDto[]>([]);
  const [varName, setVarName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [showPlain, setShowPlain] = useState(false);
  const [notifyAi, setNotifyAi] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  async function reload() {
    try {
      const items = await invokeCommand<SessionSecretSummaryDto[]>("session_secret_list", {
        scope: scope ?? null,
      });
      setList(items);
    } catch {
      setList([]);
    }
  }

  useEffect(() => {
    if (!open) return;
    setError(null);
    setStatus(null);
    setSecretValue("");
    setShowPlain(false);
    void reload();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scope]);

  if (!open) return null;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const nameErr = validateSecretVarName(varName);
    if (nameErr) {
      setError(nameErr);
      return;
    }
    if (!secretValue.trim()) {
      setError("请输入要注入的口令或密钥内容");
      return;
    }
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const res = await invokeCommand<SessionSecretSetResultDto>("session_secret_set", {
        scope: scope ?? null,
        varName: varName.trim().toUpperCase(),
        value: secretValue,
      });
      setSecretValue("");
      setVarName("");
      await reload();
      setStatus(`已安全注入 $${res.summary.varName}（${res.summary.maskedTail}）`);
      if (notifyAi && onInjectedNotice) {
        onInjectedNotice(formatSecretInjectedNotice(res.summary.varName, res.envFilePath));
        onClose();
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(name: string) {
    setError(null);
    try {
      await invokeCommand("session_secret_remove", { scope: scope ?? null, varName: name });
      await reload();
      setStatus(`已撤销 $${name}`);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function handleClearAll() {
    setError(null);
    try {
      await invokeCommand("session_secret_clear_scope", { scope: scope ?? null });
      setList([]);
      setStatus("已清空本目录的全部临时口令");
    } catch (reason) {
      setError(String(reason));
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="防泄露临时口令输入卡"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-xl border border-field bg-canvas p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-hairline bg-inset text-l2">
              <KeyRound size={15} strokeWidth={1.8} aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-l1">注入临时口令（防泄露）</h2>
              <p className="mt-0.5 text-micro text-l3">
                明文仅留在本机内存和 0600 临时文件，不进对话记录、不发给模型，退出 Mesa 自动销毁。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="inline-flex size-7 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
          >
            <X size={15} strokeWidth={1.8} />
          </button>
        </header>

        <form className="mt-4 space-y-3" onSubmit={(e) => void handleSave(e)}>
          <div>
            <label className="mb-1 block text-micro font-medium text-l2" htmlFor="mesa-secret-var">
              环境变量名
            </label>
            <input
              id="mesa-secret-var"
              type="text"
              value={varName}
              onChange={(e) => setVarName(e.target.value.toUpperCase())}
              placeholder="例如 NCBI_API_KEY / HF_TOKEN / DB_PASSWORD"
              autoComplete="off"
              spellCheck={false}
              className="h-9 w-full rounded-lg border border-field bg-inset px-3 font-mono text-xs text-l1 outline-none placeholder:font-sans placeholder:text-l4 focus:border-cta"
            />
          </div>

          <div>
            <label className="mb-1 block text-micro font-medium text-l2" htmlFor="mesa-secret-val">
              口令 / 密钥内容
            </label>
            <div className="relative flex items-center">
              <input
                id="mesa-secret-val"
                type={showPlain ? "text" : "password"}
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                placeholder="粘贴后不会回显在聊天记录里"
                autoComplete="new-password"
                spellCheck={false}
                className="h-9 w-full rounded-lg border border-field bg-inset pl-3 pr-9 font-mono text-xs text-l1 outline-none placeholder:font-sans placeholder:text-l4 focus:border-cta"
              />
              <button
                type="button"
                onClick={() => setShowPlain((v) => !v)}
                aria-label={showPlain ? "隐藏明文" : "临时查看明文"}
                className="absolute right-2 inline-flex size-6 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1"
              >
                {showPlain ? <EyeOff size={13} strokeWidth={1.8} /> : <Eye size={13} strokeWidth={1.8} />}
              </button>
            </div>
          </div>

          {onInjectedNotice && (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-l2">
              <input
                type="checkbox"
                checked={notifyAi}
                onChange={(e) => setNotifyAi(e.target.checked)}
                className="accent-cta"
              />
              <span>注入后把「已就绪」无明文提示填入输入框，方便告知 AI 变量名</span>
            </label>
          )}

          {error && <p className="text-micro text-err-text">{error}</p>}
          {status && (
            <p className="flex items-center gap-1 text-micro text-ok-text">
              <ShieldCheck size={12} strokeWidth={2} aria-hidden="true" />
              {status}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="h-8 rounded-md border border-hairline px-3 text-xs text-l2 hover:bg-hover hover:text-l1"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy}
              className="h-8 rounded-md border border-cta-bd bg-cta px-3.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
            >
              {busy ? "正在注入…" : "安全注入"}
            </button>
          </div>
        </form>

        {list.length > 0 && (
          <div className="mt-4 border-t border-hairline pt-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-micro font-medium text-l3">
                当前生效的临时口令（{list.length}）
              </span>
              <button
                type="button"
                onClick={() => void handleClearAll()}
                className="text-micro text-l4 hover:text-err-text"
              >
                全部撤销
              </button>
            </div>
            <ul className="max-h-36 space-y-1.5 overflow-auto">
              {list.map((item) => (
                <li
                  key={item.varName}
                  className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-inset px-2.5 py-1.5 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono font-medium text-l1">${item.varName}</span>
                    <span className="shrink-0 font-mono text-micro text-l4">{item.maskedTail}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRemove(item.varName)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-err-text"
                  >
                    <Trash2 size={11} strokeWidth={1.8} aria-hidden="true" />
                    撤销
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
