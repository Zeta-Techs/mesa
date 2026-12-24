/**
 * 右侧工作副屏（Scheme D · 按需动态标签 + 空态启动页 + 概览浮层）纯逻辑模块。
 * 与 DOM / React 解耦，可直接用 `node --test tests/right-pane.test.ts` 单测。
 */
import type { BlockDto, ChatMessageDto, PortInfoDto } from "./types.ts";
import type { ChannelBackgroundTask, ChannelLiveTool } from "./chat-channel.ts";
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

export type RightPaneModule =
  | "overview"
  | "files"
  | "git"
  | "terminal"
  | "preview"
  | "aside"
  | "compare"
  | "tasks"
  | "schedules"
  | "research";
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

const VALID_MODULES = new Set<string>([
  "overview",
  "files",
  "git",
  "terminal",
  "preview",
  "aside",
  "compare",
  "tasks",
  "schedules",
  "research",
]);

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

/**
 * 顶栏「工作概览」点击判定（独立无标签窄概览侧栏 vs 右栏忙碌时轻量浮窗）：
 * - 右侧任务工作栏关闭时（`!open`）：切换独立无标签窄概览侧栏（`toggle_drawer`），不打开带标签条的任务栏；
 * - 右侧任务工作栏已打开时（`open`）：自动转为右上角轻量浮窗（`toggle_popover`），不顶掉当前侧栏任务也不挤出双侧栏。
 */
export type OverviewTriggerAction = "toggle_drawer" | "toggle_popover";

export function resolveOverviewTriggerAction(
  state: Pick<RightPaneState, "open" | "active">,
): OverviewTriggerAction {
  return state.open ? "toggle_popover" : "toggle_drawer";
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

export type SessionWorkStatus = "running" | "completed" | "failed" | "cancelled";

export interface SessionSubagentItem {
  id: string;
  title: string;
  detail: string | null;
  status: SessionWorkStatus;
  /** 放到后台之后这家没报过结局：status 只是「已经放出去了」，界面写「状态未知」 */
  unknown?: boolean;
  output: string | null;
  childStepCount: number;
  /** 能单独停时，停止命令要的任务号 */
  stopId?: string;
}

export interface SessionBackgroundTaskItem {
  id: string;
  title: string;
  detail: string | null;
  status: SessionWorkStatus;
  /** 同 SessionSubagentItem.unknown */
  unknown?: boolean;
  isDaemon: boolean;
  output: string | null;
  /** 能单独停时，停止命令要的任务号 */
  stopId?: string;
}

export interface SessionWorkSummary {
  subagents: SessionSubagentItem[];
  backgroundTasks: SessionBackgroundTaskItem[];
}

const SUBAGENT_SPAWN_TOOLS = new Set([
  "agent",
  "task",
  "subagent",
  "spawnagent",
  "dispatchagent",
  "invokesubagent",
]);

const COMMAND_TOOLS = new Set([
  "bash",
  "shell",
  "runshellcommand",
  "execcommand",
  "commandexecution",
  "runterminalcmd",
  "runcommand",
  "runterminalcommand",
  "localshell",
]);

const ALWAYS_BG_TOOLS = new Set(["monitor", "schedule", "runworkflow"]);

interface ToolOutcome {
  text: string;
  isError: boolean;
  taskStatus?: BlockDto["taskStatus"];
}

const BG_AGENT_RESULT_RE = /^async agent launched|running in (?:the )?background/i;

const BG_RESULT_RE =
  /running\s+(?:as\s+a\s+)?background\s+task|command\s+running\s+in\s+background|started\s+in\s+background|background\s+task\s+id/i;

function normToolName(name: string | null | undefined): string {
  return (name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseJsonObject(text: string | null | undefined): Record<string, unknown> | null {
  const s = (text ?? "").trim();
  if (!s.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function firstString(obj: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function firstLine(text: string | null | undefined, maxLen = 120): string {
  const line = (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return "";
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

function capOutput(text: string | null | undefined, maxLen = 2000): string | null {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

function isSubagentSpawn(normName: string, args: Record<string, unknown> | null): boolean {
  if (SUBAGENT_SPAWN_TOOLS.has(normName)) return true;
  if (normName === "swarm") {
    return firstString(args, ["action", "Action"])?.toLowerCase() === "add";
  }
  return false;
}

function isBackgroundCommandArgs(normName: string, args: Record<string, unknown> | null): {
  isBg: boolean;
  isDaemon: boolean;
} {
  if (ALWAYS_BG_TOOLS.has(normName)) {
    const daemon = normName === "monitor" || args?.IsDaemon === true || args?.isDaemon === true;
    return { isBg: true, isDaemon: daemon };
  }
  if (!COMMAND_TOOLS.has(normName)) return { isBg: false, isDaemon: false };
  const isDaemon = args?.IsDaemon === true || args?.isDaemon === true;
  return { isBg: isDaemon || runsInBackground(args), isDaemon };
}

function runsInBackground(args: Record<string, unknown> | null): boolean {
  return ["run_in_background", "runInBackground", "background", "isBackground"].some((k) => args?.[k] === true);
}

/** 后台任务的工具结果在放出去那一刻就回来了；对话记录里写了结局的按记录来。CLI 已经退出的，没跑完的也跟着停了 */
function recordedTaskStatus(res: ToolOutcome | undefined, sessionAlive: boolean): SessionWorkStatus | null {
  if (!res?.taskStatus) return null;
  if (res.taskStatus === "stopped") return "cancelled";
  if (res.taskStatus === "running") return sessionAlive ? "running" : "cancelled";
  return res.taskStatus;
}

function extractSubagentMeta(
  toolName: string,
  rawInput: string,
  args: Record<string, unknown> | null,
): { title: string; detail: string | null } {
  const title =
    firstLine(
      firstString(args, [
        "role",
        "Role",
        "description",
        "Description",
        "name",
        "Name",
        "nickname",
        "agent_name",
        "title",
        "task_name",
      ]),
    ) ||
    firstLine(firstString(args, ["prompt", "Prompt", "brief", "task", "instructions", "message"])) ||
    firstLine(firstString(args, ["subagent_type", "TypeName", "agent_type"])) ||
    firstLine(rawInput) ||
    toolName;
  const rawDetail = firstString(args, ["subagent_type", "TypeName", "agent_type", "model", "Model"]);
  const detail = rawDetail && rawDetail !== title ? rawDetail : null;
  return { title, detail };
}

function extractBackgroundMeta(
  toolName: string,
  rawInput: string,
  args: Record<string, unknown> | null,
): { title: string; detail: string | null } {
  const summary = firstLine(
    firstString(args, ["toolSummary", "description", "Description", "title", "Prompt", "prompt"]),
  );
  const cmd = firstLine(firstString(args, ["command", "CommandLine", "cmd", "script"]));
  const title = summary || cmd || firstLine(rawInput) || toolName;
  const detail = cmd && cmd !== title ? cmd : null;
  return { title, detail };
}

function normalizeLiveStatus(status: string | null | undefined): SessionWorkStatus {
  if (status === "running" || status === "completed" || status === "failed" || status === "cancelled") {
    return status;
  }
  return "completed";
}

function sortWorkItems<T extends { status: SessionWorkStatus }>(items: readonly T[]): T[] {
  const running: T[] = [];
  const rest: T[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.status === "running") running.push(item);
    else rest.push(item);
  }
  return [...running, ...rest];
}

/**
 * 从当前对话历史消息与实时原生通道工具流中汇总：
 * 1) 子 Agent 清单（各家 Agent / Task / invoke_subagent / spawn_agent / swarm add）；
 * 2) 当前对话内启动的后台任务 / 命令（run_in_background / IsDaemon / Monitor / 异步转后台命令）。
 * 排序规则：进行中的置顶，其余按最新优先；同 callId 去重并合并实时状态与输出尾段。
 * 后台任务的工具结果一返回就算「成功」，不等于跑完了。真实状态有两处：原生通道报的（channelTasks，优先），
 * 会话记录里写着的结局（taskStatus，Claude Code，终端里也有）；都没有的标 unknown，不说它已完成。
 */
export function extractSessionWorkItems(
  messages: readonly ChatMessageDto[],
  liveTools?: readonly ChannelLiveTool[] | null,
  opts?: {
    agentBusy?: boolean;
    sessionAlive?: boolean;
    channelTasks?: readonly ChannelBackgroundTask[] | null;
  },
): SessionWorkSummary {
  const agentBusy = Boolean(opts?.agentBusy);
  const sessionAlive = Boolean(opts?.sessionAlive ?? agentBusy);

  // 先建立全对话的 tool_result 索引（按 callId 精确匹配），并记录被显式 kill/stop 的后台任务 id
  const resultByCallId = new Map<string, ToolOutcome>();
  const killedTaskIds = new Set<string>();
  let lastUserPromptIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (
      msg.role === "user" &&
      msg.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0)
    ) {
      lastUserPromptIdx = i;
    }
    for (const b of msg.blocks) {
      if (b.kind === "tool_result" && b.callId) {
        resultByCallId.set(b.callId, { text: b.text ?? "", isError: Boolean(b.isError), taskStatus: b.taskStatus });
      } else if (b.kind === "tool_use") {
        const norm = normToolName(b.toolName);
        if (norm === "managetask" || norm === "taskstop") {
          const args = parseJsonObject(b.text);
          const action = firstString(args, ["Action", "action"])?.toLowerCase();
          if (norm === "taskstop" || action === "kill" || action === "stop") {
            const tid = firstString(args, ["TaskId", "taskId", "task_id", "id"]);
            if (tid) killedTaskIds.add(tid);
          }
        }
      }
    }
  }

  const subagentOrder: string[] = [];
  const subagentMap = new Map<string, SessionSubagentItem>();
  const bgOrder: string[] = [];
  const bgMap = new Map<string, SessionBackgroundTaskItem>();

  const upsertSubagent = (item: SessionSubagentItem) => {
    if (!subagentMap.has(item.id)) subagentOrder.push(item.id);
    subagentMap.set(item.id, item);
  };
  const upsertBg = (item: SessionBackgroundTaskItem) => {
    if (!bgMap.has(item.id)) bgOrder.push(item.id);
    bgMap.set(item.id, item);
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const inLastTurn = i > lastUserPromptIdx;
    for (let j = 0; j < msg.blocks.length; j++) {
      const b = msg.blocks[j];
      if (b.kind !== "tool_use" || !b.toolName) continue;
      const norm = normToolName(b.toolName);
      const args = parseJsonObject(b.text);
      const id = b.callId || `msg-${i}-blk-${j}`;

      // 优先按 callId 找结果，缺 callId 时看同条或下条消息里的相邻 tool_result
      let res = b.callId ? resultByCallId.get(b.callId) : undefined;
      if (!res && !b.callId) {
        const nextSame = msg.blocks[j + 1];
        if (nextSame?.kind === "tool_result" && !nextSame.callId) {
          res = { text: nextSame.text ?? "", isError: Boolean(nextSame.isError), taskStatus: nextSame.taskStatus };
        }
      }

      if (isSubagentSpawn(norm, args)) {
        const { title, detail } = extractSubagentMeta(b.toolName, b.text ?? "", args);
        const recorded = recordedTaskStatus(res, sessionAlive);
        let status: SessionWorkStatus;
        if (recorded) {
          status = recorded;
        } else if (res) {
          status = res.isError ? "failed" : "completed";
        } else {
          status = inLastTurn && agentBusy ? "running" : "cancelled";
        }
        const inBackground = Boolean(res && !res.isError) && (runsInBackground(args) || BG_AGENT_RESULT_RE.test(res!.text));
        upsertSubagent({
          id,
          title,
          detail,
          status,
          unknown: (!recorded && inBackground) || undefined,
          output: capOutput(res?.text),
          childStepCount: 0,
        });
        continue;
      }

      const bgInfo = isBackgroundCommandArgs(norm, args);
      const resultMentionsBg = Boolean(res && !res.isError && COMMAND_TOOLS.has(norm) && BG_RESULT_RE.test(res.text));
      if (bgInfo.isBg || resultMentionsBg) {
        const { title, detail } = extractBackgroundMeta(b.toolName, b.text ?? "", args);
        const taskIdMatch = res?.text ? /task\s+id[:\s]+"?([^\s"\n]+)"?/i.exec(res.text)?.[1] : undefined;
        const wasKilled = Boolean(taskIdMatch && killedTaskIds.has(taskIdMatch));
        const recorded = recordedTaskStatus(res, sessionAlive);
        let status: SessionWorkStatus;
        if (recorded) {
          status = recorded;
        } else if (wasKilled) {
          status = "cancelled";
        } else if (res) {
          if (res.isError) status = "failed";
          else if (bgInfo.isDaemon && sessionAlive) status = "running";
          else status = "completed";
        } else {
          status = inLastTurn && agentBusy ? "running" : "cancelled";
        }
        upsertBg({
          id,
          title,
          detail,
          status,
          unknown: (!recorded && Boolean(res) && status === "completed") || undefined,
          isDaemon: bgInfo.isDaemon,
          output: capOutput(res?.text),
        });
      }
    }
  }

  // 合并原生通道当前回合的 liveTools（补齐尚未落盘的实时状态、输出尾段与子 Agent 子步骤计数）
  const childCountByParent = new Map<string, { total: number; running: number; failed: number }>();
  for (const t of liveTools ?? []) {
    if (t.parentId) {
      const cur = childCountByParent.get(t.parentId) ?? { total: 0, running: 0, failed: 0 };
      cur.total += 1;
      if (t.status === "running") cur.running += 1;
      if (t.status === "failed") cur.failed += 1;
      childCountByParent.set(t.parentId, cur);
      continue;
    }

    const norm = normToolName(t.name);
    const args = parseJsonObject(t.input);
    const liveStatus = normalizeLiveStatus(t.status);

    if (isSubagentSpawn(norm, args)) {
      const existing = subagentMap.get(t.callId);
      const meta = extractSubagentMeta(t.name, t.input, args);
      const status: SessionWorkStatus =
        liveStatus === "running"
          ? "running"
          : existing?.status === "completed" || existing?.status === "failed"
            ? existing.status
            : liveStatus;
      upsertSubagent({
        id: t.callId,
        title: existing?.title || meta.title,
        detail: existing?.detail ?? meta.detail,
        status,
        unknown: status === "running" ? undefined : existing?.unknown,
        output: capOutput(t.outputTail) ?? existing?.output ?? null,
        childStepCount: existing?.childStepCount ?? 0,
      });
      continue;
    }

    const bgInfo = isBackgroundCommandArgs(norm, args);
    if (bgInfo.isBg || bgMap.has(t.callId)) {
      const existing = bgMap.get(t.callId);
      const meta = extractBackgroundMeta(t.name, t.input, args);
      const status: SessionWorkStatus =
        liveStatus === "running"
          ? "running"
          : existing?.status === "completed" || existing?.status === "failed"
            ? existing.status
            : liveStatus;
      upsertBg({
        id: t.callId,
        title: existing?.title || meta.title,
        detail: existing?.detail ?? meta.detail,
        status,
        unknown: status === "running" ? undefined : existing?.unknown,
        isDaemon: existing?.isDaemon || bgInfo.isDaemon,
        output: capOutput(t.outputTail) ?? existing?.output ?? null,
      });
    }
  }

  // 把子步骤计数与活跃状态挂到对应父子 Agent，孤立 parentId 单独汇总一条
  for (const [parentId, stats] of childCountByParent.entries()) {
    const existing = subagentMap.get(parentId);
    if (existing) {
      existing.childStepCount = stats.total;
      if (stats.running > 0) existing.status = "running";
    } else if (stats.total > 0) {
      upsertSubagent({
        id: parentId,
        title: "子 Agent",
        detail: null,
        status: stats.running > 0 ? "running" : stats.failed > 0 ? "failed" : "completed",
        output: null,
        childStepCount: stats.total,
      });
    }
  }

  for (const task of opts?.channelTasks ?? []) {
    const stopId = task.status === "running" ? task.id : undefined;
    const id = task.toolUseId ?? task.id;
    if (task.kind === "agent") {
      const existing = subagentMap.get(id);
      upsertSubagent({
        id,
        title: existing?.title || task.title || "子 Agent",
        detail: existing?.detail ?? null,
        status: task.status,
        output: capOutput(task.output) ?? existing?.output ?? null,
        childStepCount: existing?.childStepCount ?? 0,
        stopId,
      });
    } else if (task.background) {
      const existing = bgMap.get(id);
      upsertBg({
        id,
        title: existing?.title || task.title || "后台命令",
        detail: existing?.detail ?? task.detail ?? null,
        status: task.status,
        isDaemon: existing?.isDaemon ?? false,
        output: existing?.output ?? capOutput(task.output),
        stopId,
      });
    }
  }

  const subagents = sortWorkItems(
    subagentOrder.map((id) => subagentMap.get(id)!).filter(Boolean),
  );
  const backgroundTasks = sortWorkItems(
    bgOrder.map((id) => bgMap.get(id)!).filter(Boolean),
  );

  return { subagents, backgroundTasks };
}

type RightPaneModuleListener = (id: RightPaneModule) => void;
const rightPaneModuleListeners = new Set<RightPaneModuleListener>();

/** 跨页面请求运行页展开并切换到指定右栏模块（如概览、清单、文件、后台任务）。 */
export function requestRightPaneModule(id: RightPaneModule): void {
  for (const fn of rightPaneModuleListeners) {
    fn(id);
  }
}

export function subscribeRightPaneModuleRequest(listener: RightPaneModuleListener): () => void {
  rightPaneModuleListeners.add(listener);
  return () => {
    rightPaneModuleListeners.delete(listener);
  };
}
