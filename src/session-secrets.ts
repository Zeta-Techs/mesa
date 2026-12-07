export interface SessionSecretSummaryDto {
  varName: string;
  maskedTail: string;
  createdAtMs: number;
}

export interface SessionSecretSetResultDto {
  summary: SessionSecretSummaryDto;
  envFilePath: string;
}

const RESERVED_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "TERM",
  "TERM_PROGRAM",
  "COLORTERM",
  "LANG",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "PERL5OPT",
  "BASH_ENV",
  "ENV",
  "IFS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GOOGLE_API_KEY",
]);

const RESERVED_PREFIXES = [
  "LD_",
  "DYLD_",
  "LC_",
  "MESA_",
  "CCODE_",
  "OPENAI_",
  "ANTHROPIC_",
  "CLAUDE_",
  "CODEX_",
  "GEMINI_",
  "QWEN_",
  "KIMI_",
  "GROK_",
  "XAI_",
  "OPENCODE_",
  "CURSOR_",
  "CODEBUDDY_",
  "AGY_",
  "ANTIGRAVITY_",
];

export function normalizeSecretVarName(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "");
}

/** 校验脚本用环境变量名；合法返回 null，非法返回面向用户的中文说明 */
export function validateSecretVarName(raw: string): string | null {
  const name = raw.trim().toUpperCase();
  if (!name) return "请填写环境变量名（如 NCBI_API_KEY）";
  if (name.length < 2 || name.length > 64) return "变量名长度需在 2–64 个字符之间";
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
    return "变量名须以英文字母开头，只能包含字母、数字和下划线";
  }
  if (RESERVED_EXACT.has(name) || RESERVED_PREFIXES.some((p) => name.startsWith(p))) {
    return `${name} 属于系统或 Agent 保留变量，请换一个脚本专用名称`;
  }
  return null;
}

/**
 * 构造发给 AI 的无明文安全通知：只写变量名和 0600 临时文件路径，绝不携带任何口令内容。
 */
export function formatSecretInjectedNotice(varName: string, envFilePath: string): string {
  const cleanName = varName.trim().toUpperCase();
  return [
    `已通过 Mesa 防泄露口令卡注入临时环境变量 $${cleanName}（明文未写入对话记录，请勿索要或打印其值）。`,
    `新启动的脚本可直接读取环境变量 ${cleanName}；若当前会话是注入前已启动的，可在命令前执行 \`source "${envFilePath}"\`（或在脚本中读取该 0600 临时文件），使用后切勿回显明文。`,
  ].join("\n");
}
