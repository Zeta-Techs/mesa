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
      return `语音识别服务暂时连接不上，请稍后重试（${sysTip}）`;
    default:
      return `语音听写未能启动（${code || "当前窗口不支持"}），${sysTip}`;
  }
}

/** 可选 AI 深度顺句提示词（保留原意与全部专业术语/路径，只去口语冗余与补顺标点） */
export function buildVoicePolishPrompt(text: string): string {
  return (
    "请将下面这段语音口述转成的文字整理为通顺、简洁的书面提问或指令。" +
    "严格保留原意、全部文件名、代码标识符、专有名词与数字，不要擅自扩写或回答问题，只输出整理后的最终文本：\n\n" +
    text.trim()
  );
}
