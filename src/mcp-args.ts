/**
 * MCP 参数数组无损编辑、只读与未知字段保留、目标配置差异预览及唯一版本备份还原（R17 · V17A / V17B）：
 * - 参数以 `string[]` 数组逐项维护，绝不用空白拼接拆分破坏 Windows 空格路径（`C:\Program Files\...`）、
 *   中文空格、空字符串参数（`""`）与内嵌引号；
 * - 只修改名称或任意单个字段时，100% 保留 `args`、`readonly` 只读会话属性与 `extraFields` 未知扩展字段；
 * - 封装目标配置脱敏差异预览、按 `(agent, versionId)` 唯一定位的备份查询/还原（还原前检测外部修改）与无密钥模板导出。
 */

import { invoke } from "@tauri-apps/api/core";
import type { McpEnvPair, McpServerDto } from "./types";

export interface McpConfigBackupEntryDto {
  versionId: string;
  agent: string;
  fileName: string;
  targetPath: string;
  backupFile: string;
  createdAt: string;
  preWriteSha256: string;
  postWriteSha256: string | null;
}

export interface McpTargetDiffPreviewDto {
  agent: string;
  targetPath: string;
  existsOnDisk: boolean;
  currentSha256: string | null;
  externallyModified: boolean;
  managedBlockedReason: string | null;
  beforeRedacted: string;
  afterRedacted: string;
  changed: boolean;
}

export function cloneMcpArgs(args: readonly string[] | null | undefined): string[] {
  return Array.isArray(args) ? args.map((a) => String(a)) : [];
}

export function appendMcpArg(args: readonly string[], value = ""): string[] {
  return [...args, value];
}

export function updateMcpArgAt(
  args: readonly string[],
  index: number,
  value: string,
): string[] {
  if (index < 0 || index >= args.length) return [...args];
  const next = [...args];
  next[index] = value;
  return next;
}

export function removeMcpArgAt(args: readonly string[], index: number): string[] {
  if (index < 0 || index >= args.length) return [...args];
  return args.filter((_, i) => i !== index);
}

export function moveMcpArg(
  args: readonly string[],
  fromIndex: number,
  direction: -1 | 1,
): string[] {
  const toIndex = fromIndex + direction;
  if (
    fromIndex < 0 ||
    fromIndex >= args.length ||
    toIndex < 0 ||
    toIndex >= args.length
  ) {
    return [...args];
  }
  const next = [...args];
  const [picked] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, picked);
  return next;
}

/**
 * 智能解析用户主动粘贴的一整行参数或 JSON 字符串数组：
 * - JSON 数组（如 `["-y", "C:\\Program Files\\srv.js", ""]`）直接按数组解析，100% 保留空参数与反斜杠；
 * - 命令行片段支持外层双引号/单引号包裹含空格的 Windows 路径，同时原样保留 Windows 反斜杠 `\`（仅把 `\"` 视为转义引号）。
 */
export function parsePastedMcpArgsInput(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item ?? ""));
      }
    } catch {
      /* 非合法 JSON 数组时按命令行分段回退 */
    }
  }

  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === "\\" && trimmed[i + 1] === quote) {
        cur += quote;
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) {
    out.push(cur);
  }
  return out;
}

/** 预览命令行展示：带空格、空串或引号的参数自动加直观标记，不影响底层真实 `string[]`。 */
export function formatMcpCommandPreview(
  command: string,
  args: readonly string[],
): string {
  const tokens: string[] = [];
  if (command.trim()) tokens.push(command.trim());
  for (const a of args) {
    if (a === "") {
      tokens.push('""');
    } else if (/\s/.test(a) && !(a.startsWith('"') && a.endsWith('"'))) {
      tokens.push(`"${a}"`);
    } else {
      tokens.push(a);
    }
  }
  return tokens.join(" ");
}

export interface McpEditableFormValues {
  name: string;
  kind: "stdio" | "remote";
  command: string;
  args: string[];
  cwd: string;
  env: McpEnvPair[];
  url: string;
  headers: McpEnvPair[];
  timeoutText: string;
  readonly: boolean;
  extraFields: Record<string, unknown>;
}

/**
 * 将表单值无损合并为 `McpServerDto`（V17A）：
 * 只改名称或局部字段时，严格保留参数数组（含空参数、Windows 空格路径、中文与引号）、`readonly` 只读属性与 `extraFields` 未知字段。
 */
export function buildMcpServerFromForm(
  existing: McpServerDto | null | undefined,
  form: McpEditableFormValues,
  resolvedEnv?: McpEnvPair[],
): McpServerDto {
  const timeoutSecs = parseFloat(form.timeoutText.trim());
  const startupTimeoutMs =
    form.kind === "stdio" && Number.isFinite(timeoutSecs) && timeoutSecs > 0
      ? Math.round(timeoutSecs * 1000)
      : null;

  return {
    id: existing?.id ?? "",
    name: form.name.trim(),
    kind: form.kind,
    command: form.command.trim(),
    args: cloneMcpArgs(form.args),
    cwd: form.cwd.trim(),
    env: resolvedEnv ?? form.env.filter((p) => p.key.trim()),
    url: form.url.trim(),
    headers: form.headers.filter((p) => p.key.trim()),
    apps: existing ? { ...existing.apps } : {},
    enabled: existing ? existing.enabled : true,
    origin: existing?.origin ?? "",
    readonly: Boolean(form.readonly),
    startupTimeoutMs,
    lastCheck: existing?.lastCheck ?? null,
    extraFields: { ...(existing?.extraFields ?? {}), ...(form.extraFields ?? {}) },
  };
}

export async function previewMcpTargetDiff(
  server: McpServerDto,
  agent: string,
  install = true,
): Promise<McpTargetDiffPreviewDto> {
  return invoke<McpTargetDiffPreviewDto>("preview_mcp_target_diff", {
    server,
    agent,
    install,
  });
}

export async function listMcpConfigBackups(
  agent?: string | null,
): Promise<McpConfigBackupEntryDto[]> {
  return invoke<McpConfigBackupEntryDto[]>("list_mcp_config_backups", {
    agent: agent ?? null,
  });
}

export async function restoreMcpConfigBackup(
  versionId: string,
  forceOverwriteExternal = false,
): Promise<McpConfigBackupEntryDto> {
  return invoke<McpConfigBackupEntryDto>("restore_mcp_config_backup", {
    versionId,
    forceOverwriteExternal,
  });
}

export async function exportMcpServerTemplate(id: string): Promise<string> {
  return invoke<string>("export_mcp_server_template", { id });
}
