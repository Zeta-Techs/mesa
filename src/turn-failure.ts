import { classifyConnIssue } from "./conn-issue.ts";

/** 一轮失败后给人看的说法：一句中文原因 + 需要时可展开的原文 */
export interface TurnFailureView {
  /** 不带句号的一句：出了什么、能做什么 */
  text: string;
  /** 原文；和 text 说的一样时为 null */
  raw: string | null;
}

const NETWORK =
  /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b|fetch failed|network error|connection (?:refused|reset|error)|连接被拒绝/i;
const HAN = /[\u4e00-\u9fff]/;
const MAX_TEXT = 160;

interface Parsed {
  message: string;
  code: string;
  status: number | null;
}

function asStatus(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{3}$/.test(v) ? Number(v) : NaN;
  return n >= 400 && n <= 599 ? n : null;
}

/** 从各家网关的错误 JSON 里取出那句话：{error:{message}}、{message}、{detail}、{error:"…"}，消息里再套一层 JSON 也认 */
function readJson(value: unknown, depth = 0): Parsed | null {
  if (depth > 4 || value == null) return null;
  if (typeof value === "string") {
    const inner = value.trim().startsWith("{") ? parseEmbedded(value, depth + 1) : null;
    return inner ?? (value.trim() ? { message: value.trim(), code: "", status: null } : null);
  }
  if (Array.isArray(value)) return readJson(value[0], depth + 1);
  if (typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  const code = [o.code, o.type].filter((x) => typeof x === "string").join(" ");
  const status = asStatus(o.status) ?? asStatus(o.statusCode) ?? asStatus(o.code);
  for (const key of ["error", "message", "detail", "msg"]) {
    const hit = readJson(o[key], depth + 1);
    if (hit) return { message: hit.message, code: `${hit.code} ${code}`.trim(), status: hit.status ?? status };
  }
  return null;
}

function parseEmbedded(text: string, depth = 0): Parsed | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  const end = text.lastIndexOf("}");
  if (end > start) {
    try {
      const hit = readJson(JSON.parse(text.slice(start, end + 1)), depth);
      if (hit) return hit;
    } catch {
      /* 不是完整 JSON，按下面的截断写法再认一次 */
    }
  }
  // 原文太长被截断时 JSON 不完整：仍把 message 那句取出来
  const m = /"message"\s*:\s*"((?:[^"\\]|\\.)+)/.exec(text.slice(start));
  if (!m) return null;
  let message = m[1]!;
  try {
    message = JSON.parse(`"${message}"`) as string;
  } catch {
    /* 转义被截断：用原样 */
  }
  return { message, code: /"(?:code|type)"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? "", status: null };
}

/** 失败原因的唯一翻译处：认得出的给中文原因和下一步，网关给的中文原句照用，其余只说出错、原文留给展开看 */
export function describeTurnFailure(error: string | null | undefined): TurnFailureView {
  const raw = error?.trim() ?? "";
  if (!raw) return { text: "Agent 没有给出原因，可到终端查看", raw: null };
  const parsed = parseEmbedded(raw) ?? { message: raw, code: "", status: null };
  const status =
    parsed.status ?? asStatus(/\b(?:status(?: code)?|http|error)\b[:\s(]*([45]\d\d)\b/i.exec(raw)?.[1] ?? null);
  const hay = `${parsed.code} ${parsed.message}`;
  const known = NETWORK.test(hay) ? "network" : classifyConnIssue(status, hay);
  const text = (() => {
    switch (known) {
      case "quota":
        return "这条连接的额度用完了，换一条连接，或等额度恢复后重试";
      case "rate_limit":
        return "请求太频繁，被服务限流了，稍等一会儿再重试";
      case "auth":
        return "连接的密钥没有通过验证，到「连接」核对密钥，或换一条连接";
      case "model_missing":
        return "这条连接里没有所选的模型，换一个模型后重试";
      case "network":
        return "连不上服务器，检查网络或代理后重试";
      case "timeout":
        return "服务出错或超时了，稍后重试";
      default:
        break;
    }
    const said = parsed.message.replace(/\s+/g, " ").trim();
    if (!HAN.test(said)) return "Agent 报了一个错误";
    return (said.length > MAX_TEXT ? `${said.slice(0, MAX_TEXT)}…` : said).replace(/[。.]$/, "");
  })();
  return { text, raw: raw.replace(/[。.]$/, "") === text ? null : raw };
}
