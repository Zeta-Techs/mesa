/**
 * 审批卡上的风险提示（2026-11-29，参照 Zed / VS Code / T3 Code / Codex / Claude Code 的审批卡）：
 * 删文件、强推、丢改动、提权、下载即执行、改写磁盘、删库这类命令，项目目录外的路径，以及命令里看不见的字符，
 * 在卡上写明一句风险；有风险时不给「本会话都允许」（成熟客户端只在规则安全、看得全时才给「以后都允许」）。
 * 纯函数，只看审批里的命令与路径，不改 CLI 给的选项原文与顺序。
 */
import { displayCommand, type ChannelApproval } from "./chat-channel.ts";
import { pathWithin } from "./path-utils.ts";

interface CommandRule {
  test: RegExp;
  note: string;
}

// 命令按「段」查：&& / || / ; / | / 换行切开后逐段对（git 子命令、rm 旗标都在段内）
const SEGMENT_RULES: CommandRule[] = [
  {
    // 段首就是删除命令（sh / PowerShell / cmd；`git rm` 不在段首，git 里还能找回，不算），或 find … -delete
    // 外面再套一层 `cmd /c "…"` / `powershell -c "…"` 时段首对不上：递归删除与 Remove-Item 不论位置都认
    test: /^(sudo\s+)?(rm|unlink|shred|Remove-Item|ri|del|erase|rd|rmdir)(\s|$)|\bfind\b.*\s-delete\b|\b(rd|rmdir)\s+\/s\b|\bRemove-Item\b/i,
    note: "会删除文件，删掉后不能撤销",
  },
  {
    test: /\bgit\s+(?:-[^\s]+\s+)*push\b.*\s(--force(-with-lease)?|-f)(\s|$|=)/,
    note: "会强制推送，可能覆盖远端已有的提交",
  },
  {
    test: /\bgit\s+(?:-[^\s]+\s+)*(reset\s+.*--hard|clean\s+(?:[^\s]+\s+)*?-[a-zA-Z]*f|checkout\s+(?:--\s+)?\.(\s|$)|restore\s+(?:[^\s]+\s+)*?\.(\s|$)|stash\s+(drop|clear))/,
    note: "会丢掉还没提交的改动",
  },
  { test: /(^|\s)(sudo|doas|runas)\s/i, note: "要用管理员权限运行" },
  { test: /(^|\s)(mkfs(\.\w+)?|diskpart|fdisk)\b|(^|\s)dd\s+.*\bof=|(^|\s)format\s+[a-z]:/i, note: "会改写磁盘或分区" },
  { test: /\b(chmod|chown)\s+(?:[^\s]+\s+)*?-[a-zA-Z]*R/, note: "会批量改文件权限" },
  { test: /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i, note: "会删除数据库里的数据" },
];

// 整条命令查：下载后直接交给 shell 执行（跨段的管道）
const PIPE_TO_SHELL = /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b|\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|]*\|\s*(iex|Invoke-Expression)\b/i;

// 看不见的字符：零宽、双向控制（可让显示与实际执行不一致）、BOM，以及除制表 / 换行外的控制字符
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function isAbsolute(p: string): boolean {
  return /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(p) || p.startsWith("~");
}

/** 命令的风险说法（去重，按规则顺序） */
export function commandRisks(command: string): string[] {
  const notes: string[] = [];
  const add = (n: string) => {
    if (!notes.includes(n)) notes.push(n);
  };
  // Codex 等会把命令再包一层 `sh -lc '…'` / PowerShell -Command：剥掉再按段看
  const cmd = displayCommand(command);
  if (PIPE_TO_SHELL.test(cmd)) add("会下载网上的脚本并直接执行");
  for (const seg of cmd.split(/&&|\|\||[;|\n]/)) {
    const s = seg.trim();
    if (!s) continue;
    for (const r of SEGMENT_RULES) if (r.test.test(s)) add(r.note);
  }
  return notes;
}

// 浏览器 MCP 工具风险识别（Playwright MCP / Chrome DevTools MCP / Puppeteer）：
// 仅对访问外部网站（非 localhost/127.0.0.1）、页面内执行脚本、上传本机文件三类高风险动作给提示并禁「本会话都允许」，
// 本机 localhost 点击/截屏/读控制台不误报。
const BROWSER_TOOL_RE =
  /(?:playwright|chrome[-_]?devtools|puppeteer|browser_(?:navigate|evaluate|run_code|file_upload|click|type|fill|snapshot|take_screenshot)|navigate_page|evaluate_script|upload_file|new_page)/i;
const BROWSER_EVAL_RE = /(?:^|__|:|\.)(?:browser_evaluate|browser_run_code|evaluate_script)$/i;
const BROWSER_UPLOAD_RE = /(?:^|__|:|\.)(?:browser_file_upload|upload_file)$/i;
const HTTP_URL_RE = /https?:\/\/[^\s"'`<>)}\]]+/gi;

function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export function browserMcpRisks(a: ChannelApproval): string[] {
  const tool = (a.toolName ?? "").trim();
  if (!tool || !BROWSER_TOOL_RE.test(tool)) return [];
  const notes: string[] = [];
  const add = (n: string) => {
    if (!notes.includes(n)) notes.push(n);
  };
  if (BROWSER_EVAL_RE.test(tool)) add("会在网页里执行脚本代码");
  if (BROWSER_UPLOAD_RE.test(tool)) add("会把本机文件上传到网页");
  const hay = [a.command, a.path, a.detail].filter(Boolean).join(" ");
  for (const m of hay.matchAll(HTTP_URL_RE)) {
    if (!isLoopbackUrl(m[0])) {
      add("会访问本机以外的外部网页");
      break;
    }
  }
  return notes;
}

const DB_TOOL_RE =
  /(?:^|__)(?:dbhub|postgres|postgresql|sqlite|mysql|mariadb|mssql|duckdb)(?:__|$)|(?:^|__|_)(?:execute_sql|run_sql|sql_query|write_query|read_query|query)(?:$)/i;
const SQL_DDL_DESTRUCTIVE_RE =
  /(?:^|;)\s*(?:DROP|TRUNCATE|ALTER)\b|\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW)|TRUNCATE\s+TABLE)\b/i;
const SQL_DELETE_RE = /(?:^|;)\s*DELETE\b|\bDELETE\s+FROM\b/i;
const SQL_WRITE_RE =
  /(?:^|;)\s*(?:UPDATE|INSERT|REPLACE|MERGE|GRANT|REVOKE)\b|\b(?:UPDATE\s+\S+\s+SET|INSERT\s+INTO)\b/i;

/** 剥掉单引号字符串字面量，避免 SELECT ... WHERE msg = 'DELETE FROM x' 误报 */
function stripSqlStringLiterals(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "''");
}

/** 数据库 MCP 写操作与删表风险提醒：纯 SELECT / EXPLAIN / SHOW / PRAGMA 零误报 */
export function databaseMcpRisks(a: ChannelApproval): string[] {
  const tool = (a.toolName ?? "").trim();
  if (!tool || !DB_TOOL_RE.test(tool)) return [];
  const raw = [a.command, a.detail].filter(Boolean).join("\n").trim();
  if (!raw) return [];
  const sql = stripSqlStringLiterals(raw);
  const notes: string[] = [];
  const add = (n: string) => {
    if (!notes.includes(n)) notes.push(n);
  };
  if (SQL_DDL_DESTRUCTIVE_RE.test(sql)) add("会删除或改动数据库表结构，可能无法恢复");
  if (SQL_DELETE_RE.test(sql)) add("会删除数据库里的记录，可能无法恢复");
  if (SQL_WRITE_RE.test(sql)) add("会修改数据库里的数据或权限");
  return notes;
}

const GITHUB_DELETE_RE =
  /(?:^|__|_)(?:delete_branch|delete_file|delete_release|delete_repository)(?:$)/i;
const GITHUB_PUSH_MERGE_RE =
  /(?:^|__|_)(?:merge_pull_request|push_files|create_or_update_file|update_pull_request_branch)(?:$)/i;
const GITHUB_PUBLISH_RE =
  /(?:^|__|_)(?:create_pull_request|create_issue|update_issue|add_issue_comment|create_pull_request_review|submit_pending_pull_request_review|create_release|create_repository|fork_repository)(?:$)/i;

/** GitHub MCP 对外写操作风险提醒：只读查 PR / Issue / 搜索代码零误报 */
export function githubMcpRisks(a: ChannelApproval): string[] {
  const tool = (a.toolName ?? "").trim();
  if (!tool) return [];
  const isGithubTool =
    /(?:^|__)github(?:__|$)/i.test(tool) ||
    GITHUB_DELETE_RE.test(tool) ||
    GITHUB_PUSH_MERGE_RE.test(tool) ||
    GITHUB_PUBLISH_RE.test(tool);
  if (!isGithubTool) return [];
  const notes: string[] = [];
  const add = (n: string) => {
    if (!notes.includes(n)) notes.push(n);
  };
  if (GITHUB_DELETE_RE.test(tool)) add("会在 GitHub 仓库里删除分支、文件或发布版本");
  if (GITHUB_PUSH_MERGE_RE.test(tool)) add("会直接向 GitHub 远程仓库推送或合并改动");
  if (GITHUB_PUBLISH_RE.test(tool)) add("会在 GitHub 上对外公开发布或修改评论/PR/Issue");
  return notes;
}

export interface ApprovalRisk {
  /** 卡上一条一行的风险说法；空 = 没看出风险 */
  notes: string[];
  /** 有风险就不给「本会话都允许」：这一类要每次看过再批 */
  noAlways: boolean;
}

/** 审批 → 风险提示；cwd 是这段对话的项目目录（不知道时不判目录外） */
export function approvalRisk(a: ChannelApproval | null, cwd: string | null, isWindows: boolean): ApprovalRisk {
  if (!a) return { notes: [], noAlways: false };
  const notes: string[] = [];
  if (a.command) notes.push(...commandRisks(a.command));
  for (const note of [...browserMcpRisks(a), ...databaseMcpRisks(a), ...githubMcpRisks(a)]) {
    if (!notes.includes(note)) notes.push(note);
  }
  const path = a.path?.trim() || null;
  if (path && cwd && isAbsolute(path) && !path.startsWith("~") && !pathWithin(path, cwd, isWindows)) {
    if (a.kind === "edit") notes.push("要改的文件在项目目录外");
    else if (a.kind === "read") notes.push("要读项目目录外的文件");
  }
  if (INVISIBLE.test(`${a.command ?? ""}${path ?? ""}`)) notes.push("命令或路径里有看不见的字符，显示的可能和实际执行的不一样");
  return { notes, noAlways: notes.length > 0 };
}
