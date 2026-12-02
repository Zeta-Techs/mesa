/**
 * 右侧工作副屏（Scheme D · 按需动态标签 + 空态启动页 + 概览浮层）纯逻辑模块。
 * 与 DOM / React 解耦，可直接用 `node --test tests/right-pane.test.ts` 单测。
 */
import type { ChatMessageDto, PortInfoDto } from "./types.ts";
import { joinRepoPath, normSep, pathWithin } from "./path-utils.ts";

/** 右侧本地预览 iframe 允许内嵌的地址：仅限本机回环（与 tauri.conf.json frame-src 白名单一致） */
export function isLoopbackPreviewUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export type RightPaneModule = "files" | "git" | "terminal" | "preview" | "aside" | "tasks";
export type RightPaneActive = RightPaneModule | "empty";

export interface RightPaneState {
  open: boolean;
  tabs: RightPaneModule[];
  active: RightPaneActive;
  /** 辅助终端停靠位置：默认在统一右栏内，支持切到主对话底部以获得更宽日志视野 */
  terminalDock: "right" | "bottom";
  /** 底部停靠时的显隐状态 */
  bottomTerminalOpen: boolean;
}

export const RIGHT_PANE_TABS_KEY = "ccode.terminal.rightPaneTabs.v1";

const VALID_MODULES = new Set<string>(["files", "git", "terminal", "preview", "aside", "tasks"]);

export function createInitialRightPaneState(opts?: {
  savedTabs?: readonly string[];
  open?: boolean;
}): RightPaneState {
  const tabs: RightPaneModule[] = [];
  for (const item of opts?.savedTabs ?? []) {
    const normalized = item === "preview_file" ? "files" : item;
    if (VALID_MODULES.has(normalized) && !tabs.includes(normalized as RightPaneModule)) {
      tabs.push(normalized as RightPaneModule);
    }
  }
  return {
    open: Boolean(opts?.open),
    tabs,
    active: tabs.length > 0 ? tabs[0] : "empty",
    terminalDock: "right",
    bottomTerminalOpen: false,
  };
}

/** 按需打开指定模块：若终端停靠在底部则只展开底栏，不挤占右栏 */
export function openRightPaneModule(state: RightPaneState, id: RightPaneModule): RightPaneState {
  if (id === "terminal" && state.terminalDock === "bottom") {
    return { ...state, bottomTerminalOpen: true };
  }
  const tabs = state.tabs.includes(id) ? state.tabs : [...state.tabs, id];
  return {
    ...state,
    open: true,
    tabs,
    active: id,
  };
}

/** 关闭单个动态标签：切到相邻标签，全关光后优雅落回空态启动页 */
export function closeRightPaneModule(state: RightPaneState, id: RightPaneModule): RightPaneState {
  const idx = state.tabs.indexOf(id);
  if (idx < 0) return state;
  const nextTabs = state.tabs.filter((t) => t !== id);
  let nextActive: RightPaneActive = state.active;
  if (state.active === id) {
    if (nextTabs.length === 0) {
      nextActive = "empty";
    } else {
      nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)];
    }
  }
  return {
    ...state,
    tabs: nextTabs,
    active: nextActive,
  };
}

/** 快捷键/按钮按模块翻转：正在看该模块则收起，否则直接打开并聚焦 */
export function toggleRightPaneModule(state: RightPaneState, id: RightPaneModule): RightPaneState {
  if (id === "terminal" && state.terminalDock === "bottom") {
    return { ...state, bottomTerminalOpen: !state.bottomTerminalOpen };
  }
  if (state.open && state.active === id) {
    return { ...state, open: false };
  }
  return openRightPaneModule(state, id);
}

/** 顶栏「右栏开关」：开着就收起；收起时恢复已有标签，无标签则进空态启动页 */
export function toggleRightPaneOpen(state: RightPaneState): RightPaneState {
  if (state.open) return { ...state, open: false };
  const active: RightPaneActive =
    state.tabs.length === 0
      ? "empty"
      : state.active !== "empty" && state.tabs.includes(state.active)
        ? state.active
        : state.tabs[state.tabs.length - 1];
  return {
    ...state,
    open: true,
    active,
  };
}

/** 切换辅助终端停靠位置（右栏 ⇄ 对话底部） */
export function setTerminalDockMode(
  state: RightPaneState,
  dock: "right" | "bottom",
): RightPaneState {
  if (dock === state.terminalDock) return state;
  if (dock === "bottom") {
    const withoutTerm = closeRightPaneModule(state, "terminal");
    return {
      ...withoutTerm,
      terminalDock: "bottom",
      bottomTerminalOpen: true,
    };
  }
  return openRightPaneModule(
    { ...state, terminalDock: "right", bottomTerminalOpen: false },
    "terminal",
  );
}

/** 解析空态启动页或预览地址栏输入：识别本地端口 / URL 与普通文件名搜索 */
export type LauncherInputKind =
  | { kind: "empty" }
  | { kind: "url"; url: string; display: string }
  | { kind: "search"; query: string };

export function classifyLauncherInput(raw: string): LauncherInputKind {
  const s = raw.trim();
  if (!s) return { kind: "empty" };
  // 纯端口简写：":5173" 或 ":3000/app"
  const portOnly = /^:(\d{2,5})(\/.*)?$/.exec(s);
  if (portOnly) {
    const url = `http://localhost:${portOnly[1]}${portOnly[2] ?? ""}`;
    return { kind: "url", url, display: `localhost:${portOnly[1]}${portOnly[2] ?? ""}` };
  }
  // localhost / 127.0.0.1 无协议前缀
  const localHost = /^(localhost|127\.0\.0\.1)(:\d{2,5})?(\/.*)?$/i.exec(s);
  if (localHost) {
    const url = `http://${s}`;
    return { kind: "url", url, display: s };
  }
  // 完整 http(s)://
  if (/^https?:\/\/[^\s]+$/i.test(s)) {
    return { kind: "url", url: s, display: s.replace(/^https?:\/\//i, "") };
  }
  return { kind: "search", query: s };
}

/** 默认隐藏的纯构建/解释器缓存目录（点开「显示隐藏」时仍可见） */
const NOISY_CACHE_DIRS = new Set([
  "__pycache__",
  "node_modules",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
]);

export function shouldHideTreeNoise(name: string, isDir: boolean, showHidden: boolean): boolean {
  if (showHidden || !isDir) return false;
  return NOISY_CACHE_DIRS.has(name);
}

/** 从当前对话消息的工具调用里提取本轮修改/新建过的文件路径（供非 Git 目录改动回退与空态快捷芯片） */
const WRITE_TOOL_NAME =
  /^(edit|write|multiedit|multi_edit|notebookedit|notebook_edit|create_file|write_file|edit_file|replace_file_content|multi_replace_file_content|apply_patch|patch|str_replace|str_replace_editor|insert_text|update_file)$/i;

export interface SessionTouchedFile {
  path: string;
  name: string;
  rel: string;
}

function tryExtractFilePathsFromInput(input: string, out: string[]): void {
  const trimmed = input.trim();
  if (!trimmed) return;
  // 1) JSON 参数对象（Claude / Codex / ACP 常见格式）
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ["file_path", "filePath", "path", "target_file", "TargetFile", "notebook_path"]) {
        const v = obj[key];
        if (typeof v === "string" && v.trim()) out.push(v.trim());
      }
      if (typeof obj.patch === "string") {
        extractPatchPaths(obj.patch, out);
      }
      return;
    } catch {
      /* 非法 JSON 继续走下方文本抽取 */
    }
  }
  // 2) apply_patch / unified diff 文本头
  if (trimmed.includes("*** Update File:") || trimmed.includes("*** Add File:") || trimmed.includes("+++ b/")) {
    extractPatchPaths(trimmed, out);
    return;
  }
  // 3) 紧凑摘要行，如 "src/App.tsx" 或 "file_path: src/App.tsx"
  const m = /(?:file_path|path)\s*[:=]\s*["']?([^\s"',}]+)["']?/i.exec(trimmed);
  if (m?.[1]) {
    out.push(m[1]);
    return;
  }
  if (!trimmed.includes("\n") && /[./\\]/.test(trimmed) && !/\s{2,}/.test(trimmed) && trimmed.length < 260) {
    out.push(trimmed.replace(/^["']|["']$/g, ""));
  }
}

function extractPatchPaths(text: string, out: string[]): void {
  for (const line of text.split(/\r?\n/)) {
    const m1 = /^\*\*\*\s+(?:Update|Add)\s+File:\s+(.+)$/.exec(line.trim());
    if (m1?.[1]) {
      out.push(m1[1].trim());
      continue;
    }
    const m2 = /^\+\+\+\s+b\/(.+)$/.exec(line.trim());
    if (m2?.[1] && m2[1] !== "/dev/null") {
      out.push(m2[1].trim());
    }
  }
}

function resolveTouchedPath(raw: string, cwd: string | null, isWindows: boolean): string {
  const cleaned = raw.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return "";
  if (!cwd) return cleaned;
  const joined = joinRepoPath(cwd, cleaned);
  if (isWindows && cwd.includes("\\") && joined.startsWith(`${cwd.replace(/[\\/]+$/, "")}/`)) {
    return `${cwd.replace(/[\\/]+$/, "")}\\${joined.slice(cwd.replace(/[\\/]+$/, "").length + 1)}`;
  }
  return joined;
}

function baseNameOf(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function extractSessionTouchedFiles(
  messages: readonly ChatMessageDto[],
  cwd: string | null,
  isWindows = false,
  limit = 12,
): SessionTouchedFile[] {
  const seen = new Set<string>();
  const ordered: SessionTouchedFile[] = [];
  // 从最新往旧扫，优先展示刚刚动过的文件
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg?.blocks) continue;
    for (let j = msg.blocks.length - 1; j >= 0; j--) {
      const b = msg.blocks[j];
      if (b.kind !== "tool_use" || !b.toolName || !WRITE_TOOL_NAME.test(b.toolName.trim())) continue;
      const rawPaths: string[] = [];
      tryExtractFilePathsFromInput(b.text ?? "", rawPaths);
      for (const raw of rawPaths) {
        const abs = resolveTouchedPath(raw, cwd, isWindows);
        if (!abs) continue;
        const key = isWindows ? normSep(abs).toLowerCase() : normSep(abs);
        if (seen.has(key)) continue;
        seen.add(key);
        let rel = abs;
        if (cwd && pathWithin(abs, cwd, isWindows)) {
          const normCwd = normSep(cwd).replace(/\/+$/, "");
          const normAbs = normSep(abs);
          rel = normAbs.slice(normCwd.length).replace(/^\/+/, "") || baseNameOf(abs);
        }
        ordered.push({ path: abs, name: baseNameOf(abs), rel });
        if (ordered.length >= limit) return ordered;
      }
    }
  }
  return ordered;
}

/** Diff 行内批注项 → 整理为清晰可读的修改指令注入主输入框 */
export interface DiffReviewComment {
  id: string;
  file: string;
  line: number | null;
  text: string;
}

export function formatDiffReviewComments(comments: readonly DiffReviewComment[]): string {
  const clean = comments.filter((c) => c.text.trim().length > 0);
  if (clean.length === 0) return "";
  const lines = clean.map((c) => {
    const loc = c.line != null && c.line > 0 ? `${c.file}:L${c.line}` : c.file;
    return `- ${loc}：${c.text.trim()}`;
  });
  return `请按我在改动里的批注修改：\n${lines.join("\n")}`;
}

/** 构造本地预览端口 URL（仅允许合法本地端口） */
export function previewUrlForPort(port: number): string {
  return `http://localhost:${port}`;
}

/** 为「本地预览」筛选当前最可能属于开发服务的监听端口（项目/工作区优先，去重） */
export function sortPreviewPorts(ports: readonly PortInfoDto[]): PortInfoDto[] {
  const rank: Record<PortInfoDto["ownerKind"], number> = {
    workspace: 0,
    project: 1,
    range: 2,
    other: 3,
  };
  const seen = new Set<number>();
  const out: PortInfoDto[] = [];
  for (const p of [...ports].sort((a, b) => rank[a.ownerKind] - rank[b.ownerKind] || a.port - b.port)) {
    if (seen.has(p.port)) continue;
    seen.add(p.port);
    out.push(p);
  }
  return out;
}
