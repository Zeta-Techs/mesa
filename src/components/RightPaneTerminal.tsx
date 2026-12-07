import { useCallback, useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  ArrowDownToLine,
  ArrowRightToLine,
  CornerUpLeft,
  Eraser,
  MessagesSquare,
  Plus,
  RotateCw,
  X,
} from "lucide-react";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { pasteGuardPlan } from "../paste-guard";
import { useAppStore } from "../store";
import { buildXtermTheme } from "../pages/TerminalView";
import { monoFallbackStack, terminalFontStack } from "../terminal-font";
import { macLineEditKey } from "../terminal-input";
import { DEFAULT_THEME_ID } from "../themes";
import { confirmDialog } from "./ConfirmDialog";
import { iconActionClass } from "./PageFrame";

interface ShellTab {
  id: string;
  label: string;
  cwd: string;
  initialCommand?: string;
  exitedCode: number | null;
  error: string | null;
}

export interface AuxTerminalRunRequest {
  name: string;
  command: string;
  cwd?: string;
  seq: number;
}

const OUTPUT_ACK_CHUNK = 16_384;

function AuxShellInstance({
  shell,
  active,
  visible,
  dock,
  onStatusChange,
  onSelectionChange,
}: {
  shell: ShellTab;
  active: boolean;
  visible: boolean;
  dock: "right" | "bottom";
  onStatusChange: (id: string, patch: Partial<Pick<ShellTab, "exitedCode" | "error">>) => void;
  onSelectionChange: (id: string, text: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const activeRef = useRef(active);
  activeRef.current = active;
  const [restartTick, setRestartTick] = useState(0);

  const settings = useAppStore((s) => s.settings);
  const themeId = settings?.theme ?? DEFAULT_THEME_ID;
  const paletteId = settings?.terminalPalette;
  const customTheme = settings?.customTheme ?? null;
  const fontSize = Math.max(11, Math.min(18, (settings?.terminalFontSize ?? 13) - 1));
  const fontFamily = terminalFontStack(
    settings?.terminalFontFamily,
    monoFallbackStack(),
  );

  // 初始化 xterm 并绑定交互、选区上报与缩放
  useEffect(() => {
    mountedRef.current = true;
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize,
      fontFamily,
      lineHeight: 1.35,
      scrollback: 3000,
      scrollSensitivity: IS_MAC ? 3 : 1,
      fastScrollSensitivity: IS_MAC ? 8 : 5,
      macOptionClickForcesSelection: true,
      minimumContrastRatio: 4.5,
      theme: buildXtermTheme(themeId, paletteId, customTheme),
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const unicode11 = new Unicode11Addon();
    term.loadAddon(unicode11);
    term.unicode.activeVersion = "11";
    term.loadAddon(
      new WebLinksAddon((_ev, uri) => {
        void openUrl(uri).catch(() => {});
      }),
    );
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;

    // 与主终端同口径粘贴防线：250ms 去重 + bracketedPasteMode 包裹 + shell 多行确认与去尾回车
    let lastPaste: { data: string; at: number } | null = null;
    const writeAuxPaste = (data: string) => {
      const id = ptyIdRef.current;
      if (!id || !data) return;
      const now = performance.now();
      if (lastPaste && lastPaste.data === data && now - lastPaste.at < 250) return;
      lastPaste = { data, at: now };
      const wrapped = term.modes.bracketedPasteMode ? `\x1b[200~${data}\x1b[201~` : data;
      void invoke("pty_write", { ptyId: id, data: wrapped }).catch(() => {});
    };
    const handleAuxTextPaste = (text: string) => {
      const plan = pasteGuardPlan({
        text,
        kind: "shell",
        alternateScreen: term.buffer.active.type === "alternate",
      });
      if (plan.action === "confirm") {
        void confirmDialog(
          `${plan.trimmed ? "首尾换行已去掉。" : ""}要粘贴 ${plan.lines} 行内容，确认粘贴？`,
          { danger: true },
        ).then((ok) => {
          if (ok) writeAuxPaste(plan.data);
        });
        return;
      }
      if (plan.data) writeAuxPaste(plan.data);
    };
    const pasteFromClipboard = async () => {
      const area = term.textarea;
      if (area) {
        area.focus();
        try {
          if (document.execCommand("paste")) return;
        } catch {
          /* WKWebView 不支持或被拒时回退 readText */
        }
      }
      if (navigator.clipboard?.readText) {
        try {
          const text = await navigator.clipboard.readText();
          if (text) handleAuxTextPaste(text);
        } catch {
          /* 忽略无权限报错 */
        }
      }
    };
    const onPasteCapture = (ev: ClipboardEvent) => {
      const text = ev.clipboardData?.getData("text/plain") ?? "";
      if (!text) return;
      ev.preventDefault();
      ev.stopPropagation();
      handleAuxTextPaste(text);
    };
    host.addEventListener("paste", onPasteCapture, true);

    // 常用复制/粘贴、行内编辑与窗口快捷键放行（对齐主终端 macOS 手感）
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      // 放行 ⌃` 给外层窗口切换辅助终端显隐，避免 xterm 吃掉并写入 NUL
      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && (ev.key === "`" || ev.code === "Backquote")) {
        return false;
      }
      const mod = IS_MAC ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
      if (mod && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "c" && term.hasSelection()) {
        ev.preventDefault();
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        // Windows 的 Ctrl+C 兼复制与打断须清选区；macOS ⌘C 按系统习惯保留选区
        if (IS_WINDOWS) term.clearSelection();
        return false;
      }
      if (mod && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "v") {
        if (IS_MAC) {
          // macOS 走原生 Edit→Paste / execCommand("paste") → onPasteCapture，避免与 WKWebView 双贴或弹权限钮
          void pasteFromClipboard();
          return false;
        }
        ev.preventDefault();
        void pasteFromClipboard();
        return false;
      }
      if (IS_MAC) {
        const lineEdit = macLineEditKey(ev, false);
        if (lineEdit) {
          const id = ptyIdRef.current;
          if (id) void invoke("pty_write", { ptyId: id, data: lineEdit }).catch(() => {});
          return false;
        }
      }
      return true;
    });

    const dataSub = term.onData((data) => {
      const id = ptyIdRef.current;
      if (id) void invoke("pty_write", { ptyId: id, data }).catch(() => {});
    });
    const selSub = term.onSelectionChange(() => {
      onSelectionChange(shell.id, term.getSelection().trim());
    });

    let resizeTimer: number | null = null;
    const doFit = () => {
      try {
        fit.fit();
        const id = ptyIdRef.current;
        if (id && term.cols > 0 && term.rows > 0) {
          void invoke("pty_resize", { ptyId: id, cols: term.cols, rows: term.rows }).catch(() => {});
        }
      } catch {
        /* 隐藏容器为 0x0 时跳过 */
      }
    };
    const ro = new ResizeObserver(() => {
      if (resizeTimer != null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(doFit, 120);
    });
    ro.observe(host);

    return () => {
      mountedRef.current = false;
      if (resizeTimer != null) window.clearTimeout(resizeTimer);
      host.removeEventListener("paste", onPasteCapture, true);
      ro.disconnect();
      dataSub.dispose();
      selSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 主题/字号变化实时同步
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = buildXtermTheme(themeId, paletteId, customTheme);
    term.options.fontSize = fontSize;
    term.options.fontFamily = fontFamily;
    if (visible && active) {
      try {
        fitRef.current?.fit();
      } catch {
        /* ignore */
      }
    }
  }, [themeId, paletteId, customTheme, fontSize, fontFamily, visible, active]);

  // 同步后端 PTY 可见门控（pty.rs 默认 visible=false 积压 backlog，设为 true 立即补发并持续流式推送）
  useEffect(() => {
    const id = ptyIdRef.current;
    if (id) {
      void invoke("pty_set_visible", { ptyId: id, visible: visible && active }).catch(() => {});
    }
    if (!visible || !active) return;
    const raf = window.requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
        const curId = ptyIdRef.current;
        const term = termRef.current;
        if (curId && term && term.cols > 0 && term.rows > 0) {
          void invoke("pty_resize", { ptyId: curId, cols: term.cols, rows: term.rows }).catch(() => {});
        }
        term?.focus();
      } catch {
        /* ignore */
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [visible, active, dock]);

  // 启动登录 Shell 并挂接 PTY 流控通道
  useEffect(() => {
    let cancelled = false;
    let unlistenExit: (() => void) | null = null;
    let spawnedId: string | null = null;
    const output = new Channel<string | ArrayBuffer>();
    const decoder = new TextDecoder();
    let drawnUnacked = 0;

    onStatusChange(shell.id, { exitedCode: null, error: null });

    void (async () => {
      // 等一帧拿到真实容器行列
      await new Promise((r) => window.requestAnimationFrame(() => r(undefined)));
      if (cancelled) return;
      let cols = 80;
      let rows = 24;
      try {
        fitRef.current?.fit();
        if (termRef.current && termRef.current.cols > 10 && termRef.current.rows > 4) {
          cols = termRef.current.cols;
          rows = termRef.current.rows;
        }
      } catch {
        /* 使用默认 80x24 */
      }
      try {
        const ptyId = await invoke<string>("shell_spawn", {
          cwd: shell.cwd,
          cols,
          rows,
        });
        if (cancelled || !mountedRef.current) {
          void invoke("pty_kill", { ptyId }).catch(() => {});
          return;
        }
        spawnedId = ptyId;
        ptyIdRef.current = ptyId;
        output.onmessage = (msg) => {
          const text = typeof msg === "string" ? msg : decoder.decode(msg, { stream: true });
          const term = termRef.current;
          if (!term) return;
          term.write(text, () => {
            drawnUnacked += text.length;
            if (drawnUnacked >= OUTPUT_ACK_CHUNK) {
              const done = drawnUnacked;
              drawnUnacked = 0;
              void invoke("pty_ack", { ptyId, units: done }).catch(() => {});
            }
          });
        };
        unlistenExit = await listen<number>(`pty-exit-${ptyId}`, (e) => {
          if (ptyIdRef.current === ptyId) ptyIdRef.current = null;
          onStatusChange(shell.id, { exitedCode: e.payload ?? 0 });
        });
        if (cancelled || !mountedRef.current) {
          unlistenExit();
          unlistenExit = null;
          void invoke("pty_kill", { ptyId }).catch(() => {});
          return;
        }
        await invoke("pty_subscribe", { ptyId, channel: output, replay: false });
        // 关键：后端 spawn_tracked 默认 visible=false，必须在订阅通道后显式置可见才会刷出提示符与实时输出
        const isShown = visibleRef.current && activeRef.current;
        await invoke("pty_set_visible", { ptyId, visible: isShown });
        if (shell.initialCommand) {
          const cmd = shell.initialCommand;
          window.setTimeout(() => {
            if (!cancelled && ptyIdRef.current === ptyId) {
              void invoke("pty_write", { ptyId, data: `${cmd}\r` }).catch(() => {});
            }
          }, 180);
        }
        if (isShown) {
          window.requestAnimationFrame(() => {
            try {
              fitRef.current?.fit();
              const term = termRef.current;
              if (term && term.cols > 0 && term.rows > 0) {
                void invoke("pty_resize", { ptyId, cols: term.cols, rows: term.rows }).catch(() => {});
              }
              term?.focus();
            } catch {
              /* ignore */
            }
          });
        }
      } catch (err) {
        if (!cancelled) {
          onStatusChange(shell.id, { error: String(err) });
        }
      }
    })();

    return () => {
      cancelled = true;
      output.onmessage = () => {};
      if (unlistenExit) unlistenExit();
      const id = spawnedId ?? ptyIdRef.current;
      ptyIdRef.current = null;
      if (id) void invoke("pty_kill", { ptyId: id }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shell.id, shell.cwd, restartTick]);

  // 暴露清屏与重启事件
  useEffect(() => {
    const onClear = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === shell.id) termRef.current?.clear();
    };
    const onRestart = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === shell.id) {
        termRef.current?.reset();
        setRestartTick((n) => n + 1);
      }
    };
    window.addEventListener("mesa:aux-shell-clear", onClear);
    window.addEventListener("mesa:aux-shell-restart", onRestart);
    return () => {
      window.removeEventListener("mesa:aux-shell-clear", onClear);
      window.removeEventListener("mesa:aux-shell-restart", onRestart);
    };
  }, [shell.id]);

  return (
    <div className={active ? "relative flex min-h-0 flex-1 flex-col bg-canvas" : "hidden"}>
      {shell.error && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline bg-err px-3 py-1.5 text-xs text-err-text">
          <span className="min-w-0 flex-1 truncate">启动终端失败：{shell.error}</span>
          <button
            type="button"
            onClick={() => setRestartTick((n) => n + 1)}
            className="shrink-0 rounded-md border border-current/30 px-2 py-0.5 hover:bg-hover"
          >
            重试
          </button>
        </div>
      )}
      {shell.exitedCode != null && !shell.error && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline bg-strip px-3 py-1.5 text-xs text-l3">
          <span>终端进程已退出（代码 {shell.exitedCode}）</span>
          <button
            type="button"
            onClick={() => {
              termRef.current?.reset();
              setRestartTick((n) => n + 1);
            }}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-field bg-inset px-2 text-xs text-l1 hover:bg-hover"
          >
            <RotateCw size={11} strokeWidth={1.8} aria-hidden="true" />
            重新启动
          </button>
        </div>
      )}
      {/* 内边距挂在外层容器：避免 FitAddon 按 border-box 算高把 padding 当内容区导致底栏末行被裁 */}
      <div className="flex min-h-0 flex-1 flex-col px-2 py-1.5">
        <div ref={hostRef} className="min-h-0 w-full flex-1 overflow-hidden" />
      </div>
    </div>
  );
}

/**
 * 辅助 Shell 终端面板（懒启动、同目录、多子标签、支持选区回流主对话与右侧/底部停靠互换）。
 */
export default function RightPaneTerminal({
  cwd,
  visible,
  dock,
  runRequest = null,
  onToggleDock,
  onCloseBottom,
  onSendToChat,
  onAskAside,
}: {
  cwd: string;
  visible: boolean;
  dock: "right" | "bottom";
  /** 来自工作概览项目脚本的一键运行请求：新建带脚本名的 Shell 标签并自动执行命令 */
  runRequest?: AuxTerminalRunRequest | null;
  onToggleDock: () => void;
  onCloseBottom?: () => void;
  onSendToChat: (text: string) => void;
  onAskAside?: (text: string) => void;
}) {
  const seqRef = useRef(1);
  const lastRunSeqRef = useRef(0);
  const [activated, setActivated] = useState(false);
  const [shells, setShells] = useState<ShellTab[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [selections, setSelections] = useState<Record<string, string>>({});

  // 外部一键运行项目脚本（如工作概览 → 项目脚本）：新建专属标签并自动在对应目录执行
  useEffect(() => {
    if (!runRequest || runRequest.seq === lastRunSeqRef.current) return;
    lastRunSeqRef.current = runRequest.seq;
    setActivated(true);
    const n = seqRef.current++;
    const id = `aux-sh-${n}`;
    const label = runRequest.name.trim() || `脚本 ${n}`;
    const targetCwd = runRequest.cwd?.trim() || cwd || ".";
    setShells((prev) => [
      ...prev,
      { id, label, cwd: targetCwd, initialCommand: runRequest.command, exitedCode: null, error: null },
    ]);
    setActiveId(id);
  }, [runRequest, cwd]);

  // 懒启动：首次变为可见时才按当前目录起第一个 Shell
  useEffect(() => {
    if (!visible || activated) return;
    setActivated(true);
    const id = `aux-sh-${seqRef.current++}`;
    setShells((prev) =>
      prev.length > 0 ? prev : [{ id, label: "终端 1", cwd: cwd || ".", exitedCode: null, error: null }],
    );
    setActiveId((cur) => cur || id);
  }, [visible, activated, cwd]);

  const addShell = useCallback(() => {
    const n = seqRef.current++;
    const id = `aux-sh-${n}`;
    setShells((prev) => [...prev, { id, label: `终端 ${n}`, cwd: cwd || ".", exitedCode: null, error: null }]);
    setActiveId(id);
  }, [cwd]);

  const closeShell = useCallback((id: string) => {
    setShells((prev) => {
      const next = prev.filter((s) => s.id !== id);
      if (next.length === 0) {
        const n = seqRef.current++;
        const fresh: ShellTab = { id: `aux-sh-${n}`, label: `终端 ${n}`, cwd: cwd || ".", exitedCode: null, error: null };
        setActiveId(fresh.id);
        return [fresh];
      }
      setActiveId((cur) => (cur === id ? next[next.length - 1].id : cur));
      return next;
    });
    setSelections((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, [cwd]);

  const handleStatusChange = useCallback(
    (id: string, patch: Partial<Pick<ShellTab, "exitedCode" | "error">>) => {
      setShells((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
    },
    [],
  );

  const handleSelectionChange = useCallback((id: string, text: string) => {
    setSelections((prev) => (prev[id] === text ? prev : { ...prev, [id]: text }));
  }, []);

  const currentSelection = selections[activeId] ?? "";

  if (!activated) return null;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas">
      {/* 单一 34px 次工具条：无框子标签 + + + 清屏 / 停靠切换 */}
      <div className="flex h-8.5 shrink-0 items-center gap-1 border-b border-hairline bg-rail2 px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {shells.map((sh) => {
            const isActive = sh.id === activeId;
            return (
              <div
                key={sh.id}
                className={`group/sh flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-micro transition-colors ${
                  isActive
                    ? "border-hairline bg-inset font-medium text-l1"
                    : "border-transparent text-l3 hover:bg-hover hover:text-l1"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActiveId(sh.id)}
                  title={`${sh.label} · ${sh.cwd}`}
                  className="truncate"
                >
                  {sh.label}
                </button>
                {shells.length > 1 && (
                  <button
                    type="button"
                    onClick={() => closeShell(sh.id)}
                    aria-label={`关闭 ${sh.label}`}
                    className="-mr-0.5 flex size-3.5 items-center justify-center rounded-sm text-l4 opacity-0 transition-opacity hover:bg-hover hover:text-l1 group-hover/sh:opacity-100 focus-visible:opacity-100"
                  >
                    <X size={10} strokeWidth={2} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
          <button
            type="button"
            onClick={addShell}
            aria-label="新建辅助终端"
            title="按当前目录新建辅助 Shell"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <span className="flex shrink-0 items-center gap-0.5">
          {currentSelection && (
            <>
              <button
                type="button"
                onClick={() =>
                  onSendToChat(`请帮我排查下面这段终端输出：\n\`\`\`\n${currentSelection}\n\`\`\``)
                }
                title="把选中的终端输出填入主对话输入框"
                className="inline-flex h-6 items-center gap-1 rounded-md border border-field bg-inset px-2 text-micro text-l1 transition-colors hover:bg-hover"
              >
                <CornerUpLeft size={11} strokeWidth={1.8} aria-hidden="true" />
                <span>发给主对话</span>
              </button>
              {onAskAside && (
                <button
                  type="button"
                  onClick={() => onAskAside(`帮我看看这段终端输出：\n${currentSelection}`)}
                  title="带选中输出去侧边对话问一句"
                  className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  <MessagesSquare size={12.5} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
            </>
          )}
          <button
            type="button"
            onClick={() =>
              window.dispatchEvent(new CustomEvent("mesa:aux-shell-clear", { detail: activeId }))
            }
            title="清屏"
            aria-label="清屏"
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Eraser size={12.5} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() =>
              window.dispatchEvent(new CustomEvent("mesa:aux-shell-restart", { detail: activeId }))
            }
            title="重启当前终端"
            aria-label="重启当前终端"
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <RotateCw size={12.5} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onToggleDock}
            title={dock === "right" ? "停靠到主对话底部（视野更宽）" : "移回右侧工作栏"}
            aria-label={dock === "right" ? "停靠到主对话底部" : "移回右侧工作栏"}
            className="flex size-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            {dock === "right" ? (
              <ArrowDownToLine size={13} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <ArrowRightToLine size={13} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>
          {dock === "bottom" && onCloseBottom && (
            <button
              type="button"
              onClick={onCloseBottom}
              title="收起底部终端"
              aria-label="收起底部终端"
              className={iconActionClass}
            >
              <X size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </span>
      </div>

      {/* 终端实例宿主（全部保活，切子标签不杀进程） */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {shells.map((sh) => (
          <AuxShellInstance
            key={sh.id}
            shell={sh}
            active={sh.id === activeId}
            visible={visible}
            dock={dock}
            onStatusChange={handleStatusChange}
            onSelectionChange={handleSelectionChange}
          />
        ))}
      </div>
    </div>
  );
}
