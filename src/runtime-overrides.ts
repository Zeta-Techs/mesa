/** 单条连接的运行环境高级覆盖纯逻辑（自定义程序路径 / 配置目录 / 额外启动参数） */

import type { RuntimeOverrides } from "./types";

export interface ConfigDirMeta {
  envVar: string;
  placeholder: string;
  note?: string;
}

/** 与后端 agents::config_dir_env_for_agent 双端对齐的已实证配置目录搬迁变量 */
const CONFIG_DIR_META: Record<string, ConfigDirMeta> = {
  "claude-code": { envVar: "CLAUDE_CONFIG_DIR", placeholder: "~/.claude-work" },
  codex: { envVar: "CODEX_HOME", placeholder: "~/.codex-work" },
  gemini: {
    envVar: "GEMINI_CLI_HOME",
    placeholder: "~/.gemini-work",
    note: "会作为家目录根路径，Gemini CLI 在其下读写 .gemini/",
  },
  qwen: { envVar: "QWEN_HOME", placeholder: "~/.qwen-work" },
  opencode: { envVar: "OPENCODE_CONFIG_DIR", placeholder: "~/.config/opencode-work" },
  kimi: { envVar: "KIMI_CODE_HOME", placeholder: "~/.kimi-work" },
  codebuddy: { envVar: "CODEBUDDY_CONFIG_DIR", placeholder: "~/.codebuddy-work" },
  grok: { envVar: "GROK_HOME", placeholder: "~/.grok-work" },
};

export function configDirMetaFor(agentId: string): ConfigDirMeta | null {
  return CONFIG_DIR_META[agentId] ?? null;
}

/**
 * 把一行命令行参数拆成参数数组（支持单引号、双引号与反斜杠转义空格，不经 shell 执行）。
 * 例：`--sandbox workspace-write -c 'foo="a b"'` → `["--sandbox", "workspace-write", "-c", "foo=\"a b\""]`
 */
export function parseCliArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
        cur += raw[i + 1];
        i++;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length && /\s/.test(raw[i + 1])) {
      cur += raw[i + 1];
      hasToken = true;
      i++;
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
  if (hasToken) out.push(cur);
  return out;
}

/** 把参数数组格式化回可编辑的单行文本（含空格或引号的参数自动加双引号） */
export function formatCliArgs(args: string[] | undefined | null): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => {
      if (!arg) return '""';
      if (/[\s"'\\]/.test(arg)) {
        return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(" ");
}

export function normalizeRuntimeOverrides(input: {
  binaryPath?: string | null;
  homeDir?: string | null;
  extraArgsText?: string | null;
}): RuntimeOverrides {
  const binaryPath = input.binaryPath?.trim() || undefined;
  const homeDir = input.homeDir?.trim() || undefined;
  const extraArgs = parseCliArgs(input.extraArgsText ?? "");
  return {
    ...(binaryPath ? { binaryPath } : {}),
    ...(homeDir ? { homeDir } : {}),
    ...(extraArgs.length > 0 ? { extraArgs } : {}),
  };
}

export function countRuntimeOverrides(ro?: RuntimeOverrides | null): number {
  if (!ro) return 0;
  let n = 0;
  if (ro.binaryPath?.trim()) n++;
  if (ro.homeDir?.trim()) n++;
  if (ro.extraArgs && ro.extraArgs.some((a) => a.trim().length > 0)) n++;
  return n;
}

export function runtimeOverridesSummary(agentId: string, ro?: RuntimeOverrides | null): string[] {
  if (!ro) return [];
  const lines: string[] = [];
  if (ro.binaryPath?.trim()) lines.push(`程序路径：${ro.binaryPath.trim()}`);
  if (ro.homeDir?.trim()) {
    const meta = configDirMetaFor(agentId);
    lines.push(`${meta ? meta.envVar : "配置目录"}：${ro.homeDir.trim()}`);
  }
  if (ro.extraArgs && ro.extraArgs.length > 0) {
    lines.push(`启动参数：${ro.extraArgs.join(" ")}`);
  }
  return lines;
}
