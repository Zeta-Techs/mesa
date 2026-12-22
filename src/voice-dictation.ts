/**
 * 语音口述输入与自动顺句清理纯逻辑（tests/voice-dictation.test.ts）：
 * - 实时听写经浏览器原生 SpeechRecognition / webkitSpeechRecognition（零外部录音依赖）；
 * - `cleanDictatedTranscript` 对口述文本做确定性去口语词、去结巴重复、规范标点，保留技术术语与英文词；
 * - 若当前运行环境未开放 Web 语音识别或缺少麦克风权限，返回直白中文指引（含系统听写快捷键）。
 */

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?: () => void;
}

export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    length: number;
    [index: number]: { transcript: string };
  }>;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export function getSpeechRecognitionCtor(
  win: unknown = typeof window !== "undefined" ? window : undefined,
): SpeechRecognitionCtor | null {
  if (!win || typeof win !== "object") return null;
  const rec =
    (win as Record<string, unknown>).SpeechRecognition ??
    (win as Record<string, unknown>).webkitSpeechRecognition;
  return typeof rec === "function" ? (rec as SpeechRecognitionCtor) : null;
}

/**
 * 确定性口述顺句清理：
 * - 去掉常见语气垫词（嗯、呃、啊、那个、就是说、然后呢、um、uh）；
 * - 折叠口语结巴重复（这个这个 / 就是就是 / 然后然后）；
 * - 清理多余空白与连续重复标点，不篡改英文标识符、路径与数字。
 */
export function cleanDictatedTranscript(raw: string): string {
  let s = raw.replace(/\r\n/g, "\n").trim();
  if (!s) return "";

  // 1. 去掉句首或停顿后的中文口头垫词（带标点或空格边界，不伤正文词汇如「那个文件」）
  s = s.replace(/(^|[，。！？；,\s])(?:嗯+|呃+|额+|啊+)(?=[，。！？；,\s]|$)/g, "$1");
  s = s.replace(/(^|[，。！？；,\s])(?:就是说|怎么说呢|然后呢)(?:[，,\s]+|$)/g, "$1");
  s = s.replace(/(^|[，。！？；,\s])(?:那个|就是)(?:[，,]+|\s+)(?=(?:那个|就是|然后|我|你|帮|把|请|看|改|写))/g, "$1");

  // 2. 去掉英文口语填充词（um / uh / er）
  s = s.replace(/(^|[\s,;.!?])(?:um+|uh+|er+)(?:[,\s]+|$)/gi, "$1");

  // 3. 折叠常见口语结巴重复
  s = s.replace(/(这个|那个|就是|然后|可以|帮我|需要)\1+/g, "$1");

  // 4. 清理中文字符之间误插的多余空格，保留英文单词间空格
  s = s.replace(/([\u4e00-\u9fff])[ \t]+([\u4e00-\u9fff])/g, "$1$2");
  s = s.replace(/[ \t]{2,}/g, " ");

  // 5. 合并重复标点、去掉句首孤立逗号/顿号
  s = s.replace(/([，。！？；、,.!?])\1+/g, "$1");
  s = s.replace(/^[，、,;\s]+/, "");
  s = s.replace(/\s+([，。！？；、])/g, "$1");

  return s.trim();
}

/** 将新一段听写文字自然衔接到输入框已有正文后 */
export function mergeDictatedSegment(existing: string, segment: string): string {
  const clean = segment.trim();
  if (!clean) return existing;
  if (!existing.trim()) return clean;
  const tail = existing[existing.length - 1] ?? "";
  const head = clean[0] ?? "";
  if (/[\s\n]/.test(tail)) return `${existing}${clean}`;
  // 两边都是 ASCII 字母/数字时补一个空格，避免英文单词粘连
  if (/[A-Za-z0-9]/.test(tail) && /[A-Za-z0-9]/.test(head)) {
    return `${existing} ${clean}`;
  }
  return `${existing}${clean}`;
}

/** 系统听写正在输入框里维护的那一段：`written` 是上次写入的全文，`[start, start+shown.length)` 是听写显示的那段 */
export interface DictationAnchor {
  written: string;
  start: number;
  shown: string;
  /** 上次收到的整段识别原文 */
  live: string;
  /** 用户动过听写那段后，这部分原文已归用户，不再改写 */
  consumed: string;
}

export function startDictationAnchor(base: string): DictationAnchor {
  return { written: base, start: base.length, shown: "", live: "", consumed: "" };
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i++;
  return i;
}

/** 用户在听写期间改过输入框：听写那段没被碰到就跟着挪位置，被改过就整段归用户、后续识别接到末尾 */
function rebaseDictationAnchor(anchor: DictationAnchor, current: string): DictationAnchor {
  if (current === anchor.written) return anchor;
  if (!anchor.shown) return { ...anchor, written: current, start: current.length };
  const prefix = commonPrefixLength(anchor.written, current);
  let suffix = 0;
  const maxSuffix = Math.min(anchor.written.length, current.length) - prefix;
  while (
    suffix < maxSuffix &&
    anchor.written[anchor.written.length - 1 - suffix] === current[current.length - 1 - suffix]
  ) {
    suffix++;
  }
  const segEnd = anchor.start + anchor.shown.length;
  if (prefix >= segEnd) return { ...anchor, written: current };
  if (anchor.written.length - suffix <= anchor.start) {
    return { ...anchor, written: current, start: anchor.start + current.length - anchor.written.length };
  }
  return { written: current, start: current.length, shown: "", live: anchor.live, consumed: anchor.live };
}

/**
 * 把系统听写最新的整段识别写进**当前**草稿（不是录音开始前的草稿）：
 * 只改写听写自己显示的那一段，用户在前后补的字原样保留；`finalize` 时顺带做口语清理。
 */
export function applyLiveDictation(
  anchor: DictationAnchor,
  current: string,
  live: string,
  finalize = false,
): DictationAnchor {
  const a = rebaseDictationAnchor(anchor, current);
  const raw = a.consumed ? live.slice(commonPrefixLength(a.consumed, live)) : live;
  const piece = (finalize ? cleanDictatedTranscript(raw) || raw : raw).trim();
  const before = current.slice(0, a.start);
  const after = current.slice(a.start + a.shown.length);
  const shown = before.trim() ? mergeDictatedSegment(before, piece).slice(before.length) : piece;
  return { ...a, written: `${before}${shown}${after}`, shown, live };
}

/**
 * 合并单条语音识别片段，消除 Safari / WKWebView 在 continuous 模式下常见的
 * 「整段累计覆写」或「首尾词重叠重复」错乱（例如前一段为「帮我看」、后一段为「帮我看看代码」）。
 */
function appendDedupedVoiceChunk(acc: string, rawPiece: string): string {
  const piece = rawPiece.trim();
  if (!piece) return acc;
  if (!acc) return piece;
  // WKWebView 常把整句重发一遍并补长（或微调末尾标点）：新片段以已有文本开头时直接采用更长版本
  const accCore = acc.replace(/[，。！？、,.!?]+$/, "");
  if (piece.startsWith(acc) || (accCore.length >= 2 && piece.startsWith(accCore))) {
    return piece;
  }
  // 完全重复尾段直接略过
  if (acc.endsWith(piece)) return acc;
  // 检测局部重叠（从最长可能重叠缩到 2 字符）
  const maxOverlap = Math.min(acc.length, piece.length, 32);
  for (let len = maxOverlap; len >= 2; len--) {
    if (acc.slice(-len) === piece.slice(0, len)) {
      return acc + piece.slice(len);
    }
  }
  return mergeDictatedSegment(acc, piece);
}

/**
 * 从 SpeechRecognitionEvent.results 全量重建本次口述的实时全文（直接显示在输入框里）：
 * 不再按 resultIndex 盲目累加，避免 WKWebView 反复改写前段时出现重复词或漏词。
 */
export function assembleSpeechTranscript(
  results: SpeechRecognitionEventLike["results"],
): string {
  let acc = "";
  for (let i = 0; i < results.length; i++) {
    const piece = results[i]?.[0]?.transcript ?? "";
    acc = appendDedupedVoiceChunk(acc, piece);
  }
  return acc;
}

/** 语音识别报错转人话提示 */
export function voiceErrorMessage(code: string | undefined, isMac: boolean): string {
  const sysTip = isMac
    ? "也可直接连按两下 Fn 键使用 macOS 系统听写"
    : "也可直接按 Win + H 使用系统听写";
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return `未获得麦克风或语音识别权限，请在系统设置里允许 Mesa 访问麦克风（${sysTip}）`;
    case "audio-capture":
      return `没有检测到可用麦克风设备（${sysTip}）`;
    case "no-speech":
      return "没有听到说话声，已停止听写";
    case "network":
      return isMac
        ? `语音识别服务暂时连接不上，请稍后重试（${sysTip}）`
        : `当前窗口的网页语音识别不可用，请在「设置 → 通用 → 本地语音识别」下载离线模型（${sysTip}）`;
    default:
      return `语音听写未能启动（${code || "当前窗口不支持"}），${sysTip}`;
  }
}
