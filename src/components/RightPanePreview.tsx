import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  ChevronDown,
  CornerUpLeft,
  ExternalLink,
  FileCode2,
  Globe,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  X,
} from "lucide-react";
import { IS_WINDOWS } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import { previewRoot } from "../path-utils";
import {
  classifyLauncherInput,
  isLoopbackPreviewUrl,
  previewUrlForPort,
  sortPreviewPorts,
} from "../right-pane";
import type { PortInfoDto } from "../types";
import HtmlPreview from "./HtmlPreview";
import type { SearchResultDto } from "./FileTree";

type PreviewTarget =
  | { kind: "url"; url: string; label: string }
  | { kind: "html"; path: string; name: string };

/**
 * 本地预览面板（唯一 1 条 36px 导航条，端口切换集成进地址胶囊）：
 * - 自动接入后端 `portwatch` 发现的监听端口与当前目录本地 `.html` 报告；
 * - 支持桌面 / 手机视口切换、刷新、带预览地址回流主对话、系统浏览器打开；
 * - 严守 Mesa 边界：专注本地服务与本地 HTML 预览，不做重型外网浏览器。
 */
export function buildPreviewVerifyPrompt(
  target: { kind: "url"; url: string } | { kind: "html"; path: string },
  viewport: "desktop" | "mobile",
): string {
  const vp = viewport === "mobile" ? "手机窄屏视口（375×812）" : "桌面视口";
  if (target.kind === "url") {
    return `请使用浏览器工具按 web-verify 规范验收 ${target.url}（${vp}）：检查控制台报错、失败网络请求和关键交互，并截屏保存验收结果给我看。`;
  }
  return `请使用浏览器工具按 web-verify 规范验收本地页面 ${target.path}（${vp}）：检查渲染、控制台报错与交互效果，并截屏保存验收结果给我看。`;
}

export default function RightPanePreview({
  cwd,
  visible,
  ports,
  initialUrl,
  hasBrowserMcp = true,
  onConsumeInitialUrl,
  onSendToChat,
  onOpenBrowserMcpSetup,
}: {
  cwd: string;
  visible: boolean;
  ports: readonly PortInfoDto[];
  initialUrl: string | null;
  hasBrowserMcp?: boolean;
  onConsumeInitialUrl: () => void;
  onSendToChat: (text: string) => void;
  onOpenBrowserMcpSetup?: () => void;
}) {
  const sortedPorts = sortPreviewPorts(ports);
  const [target, setTarget] = useState<PreviewTarget | null>(null);
  const [inputValue, setInputValue] = useState("");
  const [editingAddr, setEditingAddr] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [reloadKey, setReloadKey] = useState(0);
  const [htmlFiles, setHtmlFiles] = useState<SearchResultDto[]>([]);
  const [verifyHintOpen, setVerifyHintOpen] = useState(false);

  const dropRef = useRef<HTMLDivElement>(null);
  const addrInputRef = useRef<HTMLInputElement>(null);
  const imeRef = useRef(createImeLock());
  useEffect(() => () => imeRef.current.dispose(), []);

  // 响应外部指定 URL（例如从空态启动页输入 `:5173` 或从后台任务点「去预览」）
  useEffect(() => {
    if (!initialUrl) return;
    setTarget({
      kind: "url",
      url: initialUrl,
      label: initialUrl.replace(/^https?:\/\//i, ""),
    });
    setInputValue(initialUrl.replace(/^https?:\/\//i, ""));
    setEditingAddr(false);
    setDropdownOpen(false);
    onConsumeInitialUrl();
  }, [initialUrl, onConsumeInitialUrl]);

  // 首次可见且尚未选定目标时，若有发现的本地端口则自动切入首个端口
  useEffect(() => {
    if (!visible || target || sortedPorts.length === 0) return;
    const first = sortedPorts[0];
    const url = previewUrlForPort(first.port);
    setTarget({ kind: "url", url, label: `localhost:${first.port}` });
    setInputValue(`localhost:${first.port}`);
  }, [visible, target, sortedPorts]);

  // 扫描当前目录下的本地 HTML 报告供一键预览
  useEffect(() => {
    if (!visible || !cwd) return;
    let cancelled = false;
    void invoke<SearchResultDto[]>("search_files", { root: cwd, query: ".html", showHidden: false })
      .then((rows) => {
        if (!cancelled) setHtmlFiles(rows.filter((r) => !r.isDir && /\.html?$/i.test(r.name)).slice(0, 8));
      })
      .catch(() => {
        if (!cancelled) setHtmlFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, cwd, reloadKey]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const onDown = (e: MouseEvent) => {
      if (dropRef.current?.contains(e.target as Node)) return;
      setDropdownOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [dropdownOpen]);

  function commitAddress(raw: string) {
    const parsed = classifyLauncherInput(raw);
    if (parsed.kind === "url") {
      setTarget({ kind: "url", url: parsed.url, label: parsed.display });
      setInputValue(parsed.display);
      setEditingAddr(false);
      setDropdownOpen(false);
      setReloadKey((k) => k + 1);
      return;
    }
    setEditingAddr(false);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas">
      {/* 唯一 1 条 36px 导航条 */}
      <div className="relative flex h-9 shrink-0 items-center gap-1 border-b border-hairline bg-rail2 px-2">
        <button
          type="button"
          onClick={() => setReloadKey((k) => k + 1)}
          title="刷新预览"
          aria-label="刷新预览"
          className="flex size-6.5 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          <RefreshCw size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>

        {/* 胶囊地址栏：点击下拉切换本地端口与 HTML，双击或输入直达任意本地地址 */}
        <div ref={dropRef} className="relative min-w-0 flex-1">
          {editingAddr ? (
            <input
              ref={addrInputRef}
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onBlur={() => setEditingAddr(false)}
              onCompositionStart={imeRef.current.onCompositionStart}
              onCompositionEnd={imeRef.current.onCompositionEnd}
              onKeyDown={(e) => {
                if (imeRef.current.blocksKey(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitAddress(inputValue);
                } else if (e.key === "Escape") {
                  setEditingAddr(false);
                }
              }}
              placeholder="输入 :5173 或 http://localhost:3000"
              className="h-6.5 w-full rounded-full border border-field bg-inset px-3 font-mono text-micro text-l1 outline-none"
            />
          ) : (
            <div className="flex h-6.5 items-center rounded-full border border-hairline bg-inset pl-2.5 pr-1.5 transition-colors hover:border-field">
              <span
                className={`mr-1.5 size-1.5 shrink-0 rounded-full ${
                  target?.kind === "url"
                    ? "bg-ok-text"
                    : target?.kind === "html"
                      ? "bg-mesa-amber"
                      : "bg-l4"
                }`}
                aria-hidden="true"
              />
              <button
                type="button"
                onClick={() => {
                  setEditingAddr(true);
                  window.setTimeout(() => addrInputRef.current?.select(), 0);
                }}
                title="点击输入本地端口或 URL"
                className="min-w-0 flex-1 truncate text-left font-mono text-micro text-l2 hover:text-l1"
              >
                {target
                  ? target.kind === "url"
                    ? target.label
                    : target.name
                  : "输入 :5173 或选择本地服务…"}
              </button>
              <button
                type="button"
                onClick={() => setDropdownOpen((v) => !v)}
                aria-label="切换本地端口或 HTML 文件"
                title="切换发现的本地端口与 HTML 文件"
                className="ml-1 flex size-5 shrink-0 items-center justify-center rounded-full text-l4 transition-colors hover:bg-hover hover:text-l1"
              >
                <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          )}

          {dropdownOpen && (
            <div className="ccode-float-surface absolute left-0 right-0 top-full z-40 mt-1.5 rounded-xl border border-field p-1.5">
              {sortedPorts.length > 0 && (
                <>
                  <div className="px-2 py-1 text-micro text-l4">监听中的本地服务</div>
                  {sortedPorts.map((p) => (
                    <button
                      key={`${p.pid}-${p.port}`}
                      type="button"
                      onClick={() => {
                        const url = previewUrlForPort(p.port);
                        setTarget({ kind: "url", url, label: `localhost:${p.port}` });
                        setInputValue(`localhost:${p.port}`);
                        setDropdownOpen(false);
                      }}
                      className="flex h-7.5 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
                    >
                      <span className="size-1.5 shrink-0 rounded-full bg-ok-text" aria-hidden="true" />
                      <span className="font-mono">:{p.port}</span>
                      <span className="min-w-0 flex-1 truncate text-micro text-l3">
                        {p.process || p.ownerLabel}
                      </span>
                    </button>
                  ))}
                </>
              )}
              {htmlFiles.length > 0 && (
                <>
                  <div className={`px-2 py-1 text-micro text-l4 ${sortedPorts.length > 0 ? "mt-1 border-t border-hairline pt-1.5" : ""}`}>
                    当前目录的 HTML 文件
                  </div>
                  {htmlFiles.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => {
                        setTarget({ kind: "html", path: f.path, name: f.name });
                        setInputValue(f.name);
                        setDropdownOpen(false);
                      }}
                      title={f.rel}
                      className="flex h-7.5 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-l1 transition-colors hover:bg-hover"
                    >
                      <FileCode2 size={12.5} strokeWidth={1.8} className="shrink-0 text-mesa-amber" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{f.name}</span>
                      <span className="shrink-0 text-micro text-l4">沙箱</span>
                    </button>
                  ))}
                </>
              )}
              {sortedPorts.length === 0 && htmlFiles.length === 0 && (
                <p className="px-2 py-2 text-xs text-l4">未检测到本地端口或 HTML 文件，可直接点地址栏输入 :端口</p>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => setViewport((v) => (v === "desktop" ? "mobile" : "desktop"))}
          aria-pressed={viewport === "mobile"}
          title={viewport === "desktop" ? "切换到窄屏 / 手机视口（375px）" : "切回桌面全宽视口"}
          aria-label="切换预览视口"
          className={`flex size-6.5 shrink-0 items-center justify-center rounded-md transition-colors ${
            viewport === "mobile" ? "bg-seg-sel text-l1" : "text-l3 hover:bg-hover hover:text-l1"
          }`}
        >
          {viewport === "desktop" ? (
            <Monitor size={13.5} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <Smartphone size={13.5} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>

        {target && (target.kind === "html" || isLoopbackPreviewUrl(target.url)) && (
          <button
            type="button"
            onClick={() => {
              if (!hasBrowserMcp && onOpenBrowserMcpSetup) {
                setVerifyHintOpen((v) => !v);
                return;
              }
              setVerifyHintOpen(false);
              onSendToChat(buildPreviewVerifyPrompt(target, viewport));
            }}
            title="让 AI 用浏览器 MCP 打开当前页面检查报错、点验交互并截屏"
            aria-label="让 AI 浏览器验收此页"
            className={`inline-flex h-6.5 shrink-0 items-center gap-1 rounded-md px-1.5 text-micro transition-colors ${
              verifyHintOpen
                ? "bg-seg-sel text-l1"
                : "text-l3 hover:bg-hover hover:text-l1"
            }`}
          >
            <ShieldCheck size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>验收</span>
          </button>
        )}

        {target && (
          <button
            type="button"
            onClick={() =>
              onSendToChat(
                target.kind === "url"
                  ? `我正在本地预览 ${target.url}，请帮我检查/调整：`
                  : `我正在预览本地文件 ${target.path}，请帮我调整：`,
              )
            }
            title="把当前预览目标带入主对话输入框"
            aria-label="带当前预览地址问 AI"
            className="flex size-6.5 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <CornerUpLeft size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}

        {target?.kind === "url" && (
          <button
            type="button"
            onClick={() => void openUrl(target.url).catch(() => {})}
            title="在系统默认浏览器中打开（外网或需登录页面建议走系统浏览器）"
            aria-label="在系统默认浏览器打开"
            className="flex size-6.5 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <ExternalLink size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* 未启用浏览器 MCP 时的温和引导条（一键去 MCP 页开启 Playwright，不阻断直接发地址） */}
      {verifyHintOpen && !hasBrowserMcp && target && (
        <div className="flex flex-wrap items-center gap-2 border-b border-hairline bg-strip px-2.5 py-2 text-micro text-l2">
          <span className="min-w-0 flex-1 leading-relaxed">
            尚未启用浏览器验收工具（Playwright / Chrome DevTools MCP），开启后 AI 可自动打开网页、查报错并截屏。
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {onOpenBrowserMcpSetup && (
              <button
                type="button"
                onClick={() => {
                  setVerifyHintOpen(false);
                  onOpenBrowserMcpSetup();
                }}
                className="inline-flex h-6 items-center rounded-md bg-cta px-2 text-micro font-medium text-cta-text transition-colors hover:brightness-110"
              >
                去开启 Playwright
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setVerifyHintOpen(false);
                onSendToChat(buildPreviewVerifyPrompt(target, viewport));
              }}
              className="inline-flex h-6 items-center rounded-md border border-field bg-canvas px-2 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              先发给 AI
            </button>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setVerifyHintOpen(false)}
              className="flex size-5 items-center justify-center rounded text-l4 hover:bg-hover hover:text-l1"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* 预览画布 */}
      {!target ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <Globe size={22} strokeWidth={1.6} className="text-l4" aria-hidden="true" />
          <div className="space-y-1">
            <p className="text-xs font-medium text-l2">预览本地开发服务或 HTML 报告</p>
            <p className="max-w-[20rem] text-micro leading-relaxed text-l4">
              在终端启动本地服务后会自动出现在上方地址栏，也可以直接输入 <span className="font-mono text-l3">:5173</span> 回车打开。
            </p>
          </div>
          {htmlFiles.length > 0 && (
            <div className="mt-1 flex max-w-[22rem] flex-wrap justify-center gap-1.5">
              {htmlFiles.slice(0, 4).map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => {
                    setTarget({ kind: "html", path: f.path, name: f.name });
                    setInputValue(f.name);
                  }}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-hairline bg-inset px-2.5 text-xs text-l2 transition-colors hover:border-field hover:bg-raised hover:text-l1"
                >
                  <FileCode2 size={12} strokeWidth={1.8} className="text-mesa-amber" aria-hidden="true" />
                  <span className="max-w-[12rem] truncate">{f.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : target.kind === "html" ? (
        <div
          className={`flex min-h-0 flex-1 flex-col ${
            viewport === "mobile" ? "mx-auto my-3 w-[375px] max-w-full overflow-hidden rounded-xl border border-hairline" : ""
          }`}
        >
          <HtmlPreview
            key={`${target.path}-${reloadKey}`}
            html=""
            filePath={target.path}
            root={previewRoot(target.path, cwd, IS_WINDOWS)}
            truncated
          />
        </div>
      ) : !isLoopbackPreviewUrl(target.url) ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <Globe size={22} strokeWidth={1.6} className="text-l4" aria-hidden="true" />
          <div className="space-y-1">
            <p className="text-xs font-medium text-l1">外部网址不支持在右栏内嵌预览</p>
            <p className="max-w-[20rem] break-all font-mono text-micro text-l4">{target.url}</p>
            <p className="max-w-[20rem] text-micro leading-relaxed text-l4">
              为保障安全，右侧预览仅内嵌本机回环服务（localhost / 127.0.0.1）与本地 HTML；外部地址请使用系统浏览器打开。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void openUrl(target.url).catch(() => {})}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-l1 px-3 text-xs font-medium text-canvas transition-opacity hover:opacity-90"
          >
            <ExternalLink size={12} strokeWidth={1.8} aria-hidden="true" />
            在系统浏览器打开
          </button>
        </div>
      ) : (
        <div
          className={`flex min-h-0 flex-1 flex-col ${
            viewport === "mobile" ? "items-center overflow-auto bg-inset/40 p-3" : ""
          }`}
        >
          <iframe
            key={`${target.url}-${reloadKey}`}
            title="本地预览"
            src={target.url}
            className={
              viewport === "mobile"
                ? "min-h-[600px] w-[375px] max-w-full flex-1 rounded-xl border border-hairline bg-canvas"
                : "min-h-0 w-full flex-1 border-0 bg-canvas"
            }
          />
        </div>
      )}
    </div>
  );
}
