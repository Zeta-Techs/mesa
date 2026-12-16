/**
 * 长日志首尾保留折叠、重试草稿尾部错误预算、末行连接故障回修提取与诊断样本深度脱敏
 * （R28，验收 V28A / V28B，关闭 M17）：
 * - 普通折叠态同时保留日志开头与末尾关键错误行并标明中间省略行数（解决 500 行末尾报错被前 200 行截断淹没的问题），
 *   按需支持「展开全部」与整段原文复制，搜索命中态仍展开全文（`M17`）；
 * - 「让它检查后重试」预留独立尾部错误字符预算（默认末尾 2200 字 + 开头 1400 字），并明确写出本次将发送的首尾范围；
 * - 识别末行连接/鉴权/配额错误（401/403/429/502/API Key/连接拒绝），提供直达连接配置修复再继续原动作的恢复指引（`V28A`）；
 * - 诊断样本导出前递归剥离敏感键名与内联密钥/Token/Cookie/签名查询参数（`V28B`）。
 */

export const DEFAULT_LOG_COLLAPSE_THRESHOLD = 200;
export const DEFAULT_LOG_HEAD_LINES = 120;
export const DEFAULT_LOG_TAIL_LINES = 80;
export const DEFAULT_RETRY_TOTAL_BUDGET = 4000;
export const DEFAULT_RETRY_TAIL_BUDGET = 2200;

export interface HeadTailFoldedLog {
  collapsed: boolean;
  totalLines: number;
  omittedLineCount: number;
  headText: string;
  tailText: string;
  displayText: string;
}

/** 折叠长日志时保留开头与末尾行，标出中间省略量（M17）。 */
export function foldLogKeepHeadAndTail(
  rawText: string | null | undefined,
  opts?: {
    maxCollapsedLines?: number;
    headLines?: number;
    tailLines?: number;
  },
): HeadTailFoldedLog {
  const body = rawText ?? "";
  const lines = body.split("\n");
  const maxLines = opts?.maxCollapsedLines ?? DEFAULT_LOG_COLLAPSE_THRESHOLD;
  const headCount = opts?.headLines ?? DEFAULT_LOG_HEAD_LINES;
  const tailCount = opts?.tailLines ?? DEFAULT_LOG_TAIL_LINES;

  if (lines.length <= maxLines || lines.length <= headCount + tailCount) {
    return {
      collapsed: false,
      totalLines: lines.length,
      omittedLineCount: 0,
      headText: body,
      tailText: "",
      displayText: body,
    };
  }

  const headSlice = lines.slice(0, headCount);
  const tailSlice = lines.slice(lines.length - tailCount);
  const omittedLineCount = lines.length - headSlice.length - tailSlice.length;
  const headText = headSlice.join("\n");
  const tailText = tailSlice.join("\n");
  const marker = `⋯（中间已省略 ${omittedLineCount} 行，共 ${lines.length} 行；末尾输出已保留）⋯`;

  return {
    collapsed: true,
    totalLines: lines.length,
    omittedLineCount,
    headText,
    tailText,
    displayText: `${headText}\n${marker}\n${tailText}`,
  };
}

export interface RetryDraftExcerptResult {
  promptText: string;
  omittedChars: number;
  includedHeadChars: number;
  includedTailChars: number;
  scopeNote: string;
}

/** 为失败命令重试构造带独立尾部错误预算的预填草稿，并显式标明将发送的内容范围（M17）。 */
export function buildRetryDraftWithTailErrorBudget(input: {
  commandOrTarget: string;
  rawOutput: string | null | undefined;
  maxTotalChars?: number;
  tailBudgetChars?: number;
}): RetryDraftExcerptResult {
  const raw = input.rawOutput ?? "";
  const maxTotal = Math.max(400, input.maxTotalChars ?? DEFAULT_RETRY_TOTAL_BUDGET);
  const tailBudget = Math.min(
    maxTotal - 100,
    Math.max(200, input.tailBudgetChars ?? DEFAULT_RETRY_TAIL_BUDGET),
  );
  const headBudget = Math.max(100, maxTotal - tailBudget);

  if (raw.length <= maxTotal) {
    const scopeNote = `将发送完整失败输出（共 ${raw.length} 字符）`;
    return {
      promptText: `请检查这条失败命令的原因，确认影响后再决定是否重试（${scopeNote}）：\n\n${input.commandOrTarget}\n\n失败输出：\n${raw}`,
      omittedChars: 0,
      includedHeadChars: raw.length,
      includedTailChars: 0,
      scopeNote,
    };
  }

  const headPart = raw.slice(0, headBudget);
  const tailPart = raw.slice(raw.length - tailBudget);
  const omittedChars = raw.length - headPart.length - tailPart.length;
  const scopeNote = `将发送开头 ${headPart.length} 字符 + 末尾 ${tailPart.length} 字符错误详情（中间省略 ${omittedChars} 字符）`;

  return {
    promptText:
      `请检查这条失败命令的原因，确认影响后再决定是否重试（${scopeNote}）：\n\n` +
      `${input.commandOrTarget}\n\n` +
      `失败输出（开头 ${headPart.length} 字符）：\n${headPart}\n\n` +
      `…（中间省略 ${omittedChars} 字符）…\n\n` +
      `失败输出（末尾 ${tailPart.length} 字符）：\n${tailPart}`,
    omittedChars,
    includedHeadChars: headPart.length,
    includedTailChars: tailPart.length,
    scopeNote,
  };
}

export interface ConnectionFailureRecoveryHint {
  isConnectionIssue: boolean;
  tailErrorLine: string;
  reasonLabel: string;
  fixDestination: "profiles";
}

const CONNECTION_ERR_RE =
  /(401\s*unauthorized|403\s*forbidden|429\s*too many requests|502\s*bad gateway|503\s*service unavailable|invalid[_\s-]*api[_\s-]*key|authentication failed|quota exceeded|insufficient[_\s-]*quota|econnrefused|econnreset|etimedout|密钥无效|鉴权失败|配额已满|连接被拒绝)/i;

/** 从日志尾部提取连接/鉴权/配额故障，支持一键跳回连接配置修复后再回原动作继续（V28A）。 */
export function detectConnectionFailureRecoveryAction(
  rawOutput: string | null | undefined,
): ConnectionFailureRecoveryHint | null {
  const body = (rawOutput ?? "").trim();
  if (!body) return null;
  const lines = body
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const tailSlice = lines.slice(-15);
  for (let i = tailSlice.length - 1; i >= 0; i -= 1) {
    const line = tailSlice[i]!;
    if (CONNECTION_ERR_RE.test(line)) {
      return {
        isConnectionIssue: true,
        tailErrorLine: line.slice(0, 240),
        reasonLabel: "检测到连接鉴权、网关或配额错误，可先修复连接配置后再回到当前操作继续",
        fixDestination: "profiles",
      };
    }
  }
  return null;
}

const SENSITIVE_FIELD_NAME_RE =
  /^(api[_-]?key|secret|password|passwd|token|access[_-]?token|refresh[_-]?token|authorization|cookie|set-cookie|private[_-]?key|client[_-]?secret|signed[_-]?url)$/i;

const INLINE_SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [/\b(sk|rk|pk|ak|ghp|gho|github_pat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{10,}\b/g, "[REDACTED_KEY]"],
  [/([?&](?:token|api_key|apikey|key|sig|signature|secret|access_token)=)[^&\s"']+/gi, "$1[REDACTED]"],
  [/(Cookie:\s*)[^\r\n]+/gi, "$1[REDACTED]"],
];

export function redactDiagnosticString(raw: string): string {
  let out = raw;
  for (const [re, replacement] of INLINE_SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/** 递归清洗诊断样本中的敏感字段与内联密钥/Token/Cookie（V28B）。 */
export function sanitizeDiagnosticSamplePayload<T>(payload: T): T {
  if (typeof payload === "string") {
    return redactDiagnosticString(payload) as unknown as T;
  }
  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizeDiagnosticSamplePayload(item)) as unknown as T;
  }
  if (payload && typeof payload === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
      if (SENSITIVE_FIELD_NAME_RE.test(k.trim())) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeDiagnosticSamplePayload(v);
      }
    }
    return out as T;
  }
  return payload;
}
