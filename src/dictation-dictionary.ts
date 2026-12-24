/**
 * 听写词典（设置 → 通用 → 本地语音识别，2026-12-24）。
 *
 * 本地模型（SenseVoice / Whisper，经 sherpa-onnx 离线识别）不接受热词，系统听写也没有接口，
 * 所以在识别出文字之后按词典改写，两条听写路径共用。每行一个词：
 * - `PyTorch`：大小写、中间的空格和连字符不同的写法都改成它（py torch、Py-Torch）；
 * - `小肠类器官 = 小肠类七关、小肠雷器官`：等号右边是常被听错的写法。
 */
export const DICTATION_TERMS_MAX_CHARS = 8000;
const MAX_TERMS = 300;
const MAX_WORD = 60;

const LATIN = /[A-Za-z0-9]/;
const SEP = /[\s\-_.·]/g;
const keyOf = (s: string) => s.replace(SEP, "").toLowerCase();
const escape = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

export interface DictationTerm {
  word: string;
  aliases: string[];
}

export function parseDictationTerms(text: string | null | undefined): DictationTerm[] {
  const out: DictationTerm[] = [];
  for (const line of (text ?? "").slice(0, DICTATION_TERMS_MAX_CHARS).split(/\r?\n/)) {
    const [left, ...rest] = line.split(/[=＝]/);
    const word = left.trim().slice(0, MAX_WORD);
    if (!word) continue;
    const aliases = rest
      .join("=")
      .split(/[,，、;；]/)
      .map((a) => a.trim().slice(0, MAX_WORD))
      .filter((a) => keyOf(a) !== "");
    out.push({ word, aliases });
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

/** 一种写法 → 正则片段：字与字之间允许隔一个空格或连字符；英文数字两头要是词的边界 */
function pattern(form: string): string {
  const chars = Array.from(form.replace(SEP, ""));
  const body = chars.map(escape).join("[\\s\\-_.·]?");
  const head = LATIN.test(chars[0]) ? "(?<![A-Za-z0-9])" : "";
  const tail = LATIN.test(chars[chars.length - 1]) ? "(?![A-Za-z0-9])" : "";
  return `${head}${body}${tail}`;
}

/** 把识别结果按词典改写。长的写法优先，改过的不再二次替换 */
export function applyDictationTerms(text: string, terms: readonly DictationTerm[]): string {
  if (!text || terms.length === 0) return text;
  const target = new Map<string, string>();
  const forms: string[] = [];
  for (const t of terms) {
    for (const form of [t.word, ...t.aliases]) {
      const key = keyOf(form);
      if (!key || target.has(key)) continue;
      target.set(key, t.word);
      forms.push(form);
    }
  }
  if (forms.length === 0) return text;
  forms.sort((a, b) => keyOf(b).length - keyOf(a).length);
  return text.replace(new RegExp(forms.map(pattern).join("|"), "gi"), (hit) => target.get(keyOf(hit)) ?? hit);
}
