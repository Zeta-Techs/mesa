import { useEffect, useId, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { Code2, Copy, Eye, Maximize2, Sparkles, X } from "lucide-react";
import { HTML_IFRAME_SANDBOX } from "../html-preview";
import { buildVisualSandboxDocument, type VisualBlockSpec, type VisualThemeVars } from "../visual-reply";

function readMesaThemeVars(): VisualThemeVars {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  const pick = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  const dark =
    root.classList.contains("dark") ||
    root.dataset.themeMode === "dark" ||
    cs.colorScheme.includes("dark");
  return {
    dark,
    bg: pick("--color-canvas", dark ? "#141416" : "#ffffff"),
    surface: pick("--color-inset", dark ? "#1d1d21" : "#f7f7f8"),
    text: pick("--color-l1", dark ? "#f3f4f6" : "#18181b"),
    muted: pick("--color-l3", dark ? "#a1a1aa" : "#71717a"),
    border: pick("--color-hairline", dark ? "#2e2e34" : "#e4e4e7"),
    accent: pick("--color-cta", "#3b82f6"),
  };
}

/**
 * 对话内嵌可交互 HTML / SVG 沙盒卡片：
 * 复用后端 mesa-html:// 不透明源隔离协议（connect-src 'none'，无 allow-same-origin，不碰主窗口），
 * 支持预览/源码切换、自动贴合高度、放大查看与源码一键复制。
 */
export default function ChatVisualCard({ spec }: { spec: VisualBlockSpec }) {
  const bridgeId = useId();
  const [mode, setMode] = useState<"preview" | "code">(spec.autoPreview ? "preview" : "code");
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [height, setHeight] = useState(spec.kind === "svg" ? 280 : 340);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const shouldMountFrame = mode === "preview" || expanded;

  useEffect(() => {
    if (!shouldMountFrame) return;
    let cancelled = false;
    let token: string | null = null;
    setError(null);
    const html = buildVisualSandboxDocument(spec, bridgeId, readMesaThemeVars());
    void invoke<string>("html_preview_put", { html })
      .then((put) => {
        if (cancelled) {
          void invoke("html_preview_release", { token: put });
          return;
        }
        token = put;
        setSrc(convertFileSrc(put, "mesa-html"));
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
      if (token) void invoke("html_preview_release", { token });
    };
  }, [shouldMountFrame, spec, bridgeId]);

  useEffect(() => {
    if (mode !== "preview") return;
    const onMsg = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return;
      const data = e.data as { type?: string; id?: string; height?: number } | null;
      if (!data || data.type !== "mesa-visual-height" || data.id !== bridgeId) return;
      if (typeof data.height === "number" && Number.isFinite(data.height)) {
        setHeight(Math.max(180, Math.min(640, Math.ceil(data.height) + 8)));
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [mode, bridgeId]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  function copySource() {
    void navigator.clipboard?.writeText(spec.source).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1300);
  }

  const label =
    spec.title ??
    (spec.kind === "svg" ? "矢量图预览" : spec.autoPreview ? "交互式可视化" : "HTML 可交互页面");

  return (
    <>
      <section
        className="ccode-well my-3 overflow-hidden rounded-xl border border-hairline shadow-[inset_0_1px_0_rgb(255_255_255/0.035)]"
        data-mesa-visual={spec.kind}
        aria-label={label}
      >
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2">
          <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-l1">
            <Sparkles size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            <span className="truncate">{label}</span>
            <span className="shrink-0 rounded bg-canvas px-1.5 py-px font-mono text-micro text-l4">
              {spec.kind.toUpperCase()}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <div className="inline-flex items-center gap-0.5 rounded-lg border border-hairline bg-canvas p-0.5 text-micro">
              <button
                type="button"
                onClick={() => setMode("preview")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                  mode === "preview" ? "bg-raised font-medium text-l1" : "text-l3 hover:text-l1"
                }`}
              >
                <Eye size={11} strokeWidth={1.8} aria-hidden="true" />
                交互预览
              </button>
              <button
                type="button"
                onClick={() => setMode("code")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                  mode === "code" ? "bg-raised font-medium text-l1" : "text-l3 hover:text-l1"
                }`}
              >
                <Code2 size={11} strokeWidth={1.8} aria-hidden="true" />
                看源码
              </button>
            </div>
            <button
              type="button"
              onClick={copySource}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-hairline bg-canvas/55 px-2 text-micro text-l2 hover:bg-hover hover:text-l1"
              title="复制源码"
            >
              <Copy size={11} strokeWidth={1.8} aria-hidden="true" />
              {copied ? "已复制" : "复制"}
            </button>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="inline-flex size-6 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
              title="放大查看"
              aria-label="放大查看"
            >
              <Maximize2 size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        </header>

        {mode === "preview" ? (
          error ? (
            <div className="p-3 text-xs text-err-text">沙盒预览加载失败：{error}</div>
          ) : src ? (
            <iframe
              ref={iframeRef}
              title={label}
              sandbox={HTML_IFRAME_SANDBOX}
              referrerPolicy="no-referrer"
              allow=""
              key={src}
              src={src}
              style={{ height }}
              className="block w-full border-0 bg-canvas"
            />
          ) : (
            <div className="flex h-40 items-center justify-center text-xs text-l4">
              正在沙盒中渲染交互视图…
            </div>
          )
        ) : (
          <pre className="max-h-72 overflow-auto bg-canvas p-3 font-mono text-micro leading-5 text-l2">
            <code>{spec.source}</code>
          </pre>
        )}
      </section>

      {expanded && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-label={label}
          onClick={() => setExpanded(false)}
        >
          <div
            className="flex h-[84vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-field bg-canvas shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="flex items-center justify-between gap-2 border-b border-hairline px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-l1">
                <Sparkles size={14} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                <span className="truncate">{label}</span>
                <span className="text-micro font-normal text-l4">已隔离运行 · 不联网</span>
              </div>
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="inline-flex size-7 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
                aria-label="关闭大图"
              >
                <X size={15} strokeWidth={1.8} />
              </button>
            </header>
            {src ? (
              <iframe
                title={`${label}（放大）`}
                sandbox={HTML_IFRAME_SANDBOX}
                referrerPolicy="no-referrer"
                allow=""
                src={src}
                className="min-h-0 w-full flex-1 border-0 bg-canvas"
              />
            ) : (
              <div className="flex flex-1 items-center justify-center text-xs text-l4">
                正在加载…
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
