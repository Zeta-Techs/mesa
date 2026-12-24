import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";

/** 后端 chat_channel/mcp_live.rs 的一行 */
interface LiveMcp {
  name: string;
  status: "connected" | "starting" | "failed" | "auth" | "disabled" | "unknown";
  tools?: string[];
  error?: string;
  canReconnect: boolean;
  canLogin?: boolean;
}

/** 去浏览器登录之后隔多久看一次、最多看多久 */
const LOGIN_POLL_MS = 3000;
const LOGIN_WAIT_MS = 180_000;

const STATUS: Record<LiveMcp["status"], { text: string; dot: string }> = {
  connected: { text: "已连接", dot: "bg-ok-text" },
  starting: { text: "连接中", dot: "bg-warn-text" },
  failed: { text: "没连上", dot: "bg-err-text" },
  auth: { text: "要先登录", dot: "bg-warn-text" },
  disabled: { text: "已关闭", dot: "bg-l4" },
  unknown: { text: "状态未知", dot: "bg-l4" },
};

/** 「+」菜单里这段对话的 MCP 连接：打开菜单时问一次正在跑的 CLI，没连上的可以当场重连，要登录的可以当场登录。这家问不到就不显示 */
export default function LiveMcpStatus({ tabId }: { tabId: string }) {
  const [rows, setRows] = useState<LiveMcp[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    setRows(null);
    setWaiting(null);
    void invoke<LiveMcp[] | null>("chat_channel_mcp_status", { tabId })
      .then((list) => {
        if (!stale) setRows(Array.isArray(list) ? list : null);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [tabId]);

  // 在浏览器里登录完，CLI 自己会连上：隔几秒看一次，连上或到点就停
  useEffect(() => {
    if (!waiting) return;
    const until = Date.now() + LOGIN_WAIT_MS;
    const timer = window.setInterval(() => {
      void invoke<LiveMcp[] | null>("chat_channel_mcp_status", { tabId })
        .then((list) => {
          if (!Array.isArray(list)) return;
          setRows(list);
          if (list.find((m) => m.name === waiting)?.status !== "auth") setWaiting(null);
        })
        .catch(() => {});
      if (Date.now() > until) setWaiting(null);
    }, LOGIN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [waiting, tabId]);

  if (!rows || rows.length === 0) return null;

  async function login(name: string) {
    setError(null);
    setWaiting(name);
    try {
      const url = await invoke<string | null>("chat_channel_mcp_login", { tabId, name });
      if (url) await openUrl(url);
    } catch (reason) {
      setWaiting(null);
      setError(`「${name}」没能开始登录：${String(reason)}`);
    }
  }

  async function reconnect(name: string) {
    setBusy(name);
    setError(null);
    try {
      const list = await invoke<LiveMcp[] | null>("chat_channel_mcp_reconnect", { tabId, name });
      if (Array.isArray(list)) setRows(list);
    } catch (reason) {
      setError(`「${name}」没能重连：${String(reason)}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <li className="mt-1 border-t border-hairline px-2 pb-1 pt-1.5">
      <span className="text-micro text-l4">这段对话的 MCP 连接</span>
      <ul className="mt-0.5">
        {rows.map((m) => (
          <li key={m.name} className="flex min-h-6 items-center gap-1.5 text-xs">
            <span className={`size-1.5 shrink-0 rounded-full ${STATUS[m.status].dot}`} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-l1" title={m.tools?.length ? m.tools.join("、") : m.name}>
              {m.name}
            </span>
            <span className="shrink-0 text-micro text-l4" title={m.error}>
              {STATUS[m.status].text}
              {m.tools ? ` · ${m.tools.length} 个工具` : ""}
            </span>
            {m.canLogin && (
              <button
                type="button"
                disabled={waiting !== null}
                aria-label={`登录 ${m.name}`}
                title="在浏览器里登录，完成后自动连上"
                onClick={() => void login(m.name)}
                className="h-5 shrink-0 rounded px-1.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-45"
              >
                {waiting === m.name ? "等你登录…" : "登录"}
              </button>
            )}
            {m.canReconnect && (
              <button
                type="button"
                disabled={busy !== null}
                aria-label={`重连 ${m.name}`}
                onClick={() => void reconnect(m.name)}
                className="h-5 shrink-0 rounded px-1.5 text-micro text-l3 hover:bg-hover hover:text-l1 disabled:opacity-45"
              >
                {busy === m.name ? "重连中…" : "重连"}
              </button>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-1 break-words text-micro leading-4 text-err-text">
          {error}
        </p>
      )}
    </li>
  );
}
