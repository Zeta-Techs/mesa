/** 聊天层对长回复和待确认的整理。不改会话原文。 */

export interface ReplySection {
  title: string;
  /** 标题级别：Markdown 的 # 数（1–3），冒号短行按 3 级排；首个标题前的引子为 0 */
  level: number;
  body: string;
}

const MD_HEADING = /^#{1,3}\s+\S/;
/** 冒号收尾的独立短行（「验收摘要：」「尚未验证：」这类报告小节）。
 *  句子里带句读、列表项、加粗开头的都是正文里的引子（「想象你去餐厅吃饭：」「它做的事是：」），
 *  当小标题会把下面的列表折走（2026-10-17 用户截图：解释 API 的回答被折成一串空标题）。 */
const COLON_HEADING = /^[^\s#>*\-+\d`|][^。！？.!?，,；;]{1,17}[：:]$/;

/** 回复够长才分节可折：短回答整段照常排版，折叠只帮长报告理结构 */
export const REPLY_FOLD_MIN_CHARS = 1500;

/** colonTitles = 冒号行也算小标题。回复里已经用 # 标题分节时不算：那时冒号行是正文里引出下文的话
 *  （2026-10-19 用户实测排版题：「标注语言的代码块示例如下：」被折成一节，把后面的代码块和引用收了进去） */
function isHeadingLine(line: string, colonTitles: boolean): boolean {
  const t = line.trim();
  if (MD_HEADING.test(t)) return t.length <= 64;
  return colonTitles && COLON_HEADING.test(t);
}

/** 长回复按小标题分节（两个以上才分）；短回复或标题不够返回 null，整段照常显示。 */
export function splitReplySections(text: string): ReplySection[] | null {
  if (text.length < REPLY_FOLD_MIN_CHARS) return null;
  const lines = text.split("\n");
  const sections: ReplySection[] = [];
  let title = "";
  let level = 0;
  let body: string[] = [];
  let fenced = false;
  const flush = () => {
    if (!title && body.every((line) => !line.trim())) return;
    sections.push({ title: title || "正文", level: title ? level : 0, body: body.join("\n").trim() });
    body = [];
  };
  let inFence = false;
  const hasMdHeading = lines.some((line) => {
    if (/^[ \t]*(?:```|~~~)/.test(line)) inFence = !inFence;
    return !inFence && MD_HEADING.test(line.trim());
  });
  for (const line of lines) {
    // 围栏代码块（``` / ~~~，含列表里缩进 ≥4 空格的围栏）里的行不是小标题：
    // def foo():、YAML 键、# 注释都会误判
    if (/^[ \t]*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      body.push(line);
      continue;
    }
    if (!fenced && isHeadingLine(line, !hasMdHeading)) {
      flush();
      const t = line.trim();
      const hashes = /^(#{1,3})\s/.exec(t);
      level = hashes ? hashes[1].length : 3;
      title = t.replace(/^#{1,3}\s+/, "");
      continue;
    }
    body.push(line);
  }
  flush();
  const titled = sections.filter((section) => section.title !== "正文");
  if (titled.length < 2) return null;
  return sections.filter((section) => section.title === "正文" ? section.body : true);
}

/** 聊天层能放的音频（与 reader.rs audio_mime_for 同一张表） */
const AUDIO_EXT = /\.(?:mp3|wav|m4a|aac|aiff?|aifc|flac|ogg|oga|opus)$/i;

/**
 * 回复里提到的本机音频文件（相对、绝对、~/ 都算；网址不算），聊天层在正文下给播放条——
 * 终端只能显示文字，放不了声音（2026-10-19 用户：读音能不能在聊天里直接播）。
 * 按空白、引号、括号、中文标点切词，去掉词尾英文标点与 Markdown 的 * _ 包裹。
 */
export function mentionedAudioFiles(text: string): string[] {
  const found = new Set<string>();
  for (const raw of text.split(/[\s`'"()（）<>[\]，。；：！？、「」]+/)) {
    const token = raw.replace(/^[*_]+/, "").replace(/[*_.,;:!?]+$/, "");
    if (!token || token.includes("://") || !AUDIO_EXT.test(token)) continue;
    found.add(token);
  }
  return [...found];
}

/** 聊天层给播放器的视频（与 project-files.ts VIDEO_EXTS 同一张表；mkv / avi 网页内核多半放不了，卡上提示系统打开） */
const VIDEO_EXT = /\.(?:mp4|m4v|mov|webm|ogv|mkv|avi)$/i;

/**
 * 回复里提到的本机视频（2026-10-30 用户对照 Claude 客户端：生成的视频在聊天里只有一串路径）：切词口径同 mentionedAudioFiles，
 * 裸文件名也收（多半就在会话目录下）；读不到的由视频卡自己不出卡。网址不收
 */
export function mentionedVideoFiles(text: string): string[] {
  const found = new Set<string>();
  for (const raw of text.split(/[\s`'"()（）<>[\]，。；：！？、「」]+/)) {
    const token = raw.replace(/^[*_]+/, "").replace(/[*_.,;:!?]+$/, "");
    if (!token || token.includes("://") || !VIDEO_EXT.test(token)) continue;
    found.add(token);
  }
  return [...found];
}

/** 聊天层能内嵌的图片（与 chat-image.ts / reader.rs image_mime_for 同一张表） */
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const DELIMITED_IMAGE_RE =
  /`([^`\r\n]+?\.(?:png|jpe?g|gif|webp|svg))`|"([^"\r\n]+?\.(?:png|jpe?g|gif|webp|svg))"|'([^'\r\n]+?\.(?:png|jpe?g|gif|webp|svg))'|\[[^\]]*\]\(\s*(?:<([^>\r\n]+?\.(?:png|jpe?g|gif|webp|svg))>|([^)\r\n]+?\.(?:png|jpe?g|gif|webp|svg)))\s*\)/gi;
const ABS_SPACE_IMAGE_RE =
  /(?:^|[\s:：=])((?:\/(?:Users|home|private|tmp|var|opt)|~\/|[A-Za-z]:[\\/])[^\r\n`"'<>()[\]]+?\.(?:png|jpe?g|gif|webp|svg))(?=$|[\s`"',，。；;!?！？」）)\]])/gi;

function cleanImageToken(raw: string): string | null {
  const token = raw.trim().replace(/^[*_]+/, "").replace(/[*_.,;:!?]+$/, "");
  if (!token || token.includes("://") || !IMAGE_EXT.test(token) || !/[\\/]/.test(token)) return null;
  return token;
}

function maskRange(chars: string[], start: number, end: number): void {
  for (let i = start; i < end && i < chars.length; i++) chars[i] = " ";
}

function collectImagePaths(
  text: string,
  includeEmbeddedMarkdown: boolean,
  toKey: (path: string) => string,
): string[] {
  const hits: { index: number; token: string }[] = [];
  const embedded = new Set<string>();
  const key = (path: string) => {
    try {
      return toKey(decodeURI(path));
    } catch {
      return toKey(path);
    }
  };

  // 按 UTF-16 码元拆数组，确保含 emoji 等代理对时与 RegExp m.index 严格对齐
  const chars = text.split("");
  // 0) 处理 Markdown 内嵌图 ![alt](dest)，并把已消费区间置空以保持后续偏移对齐且避免子串重复
  for (const m of text.matchAll(/!\[[^\]]*\]\(\s*(?:<([^>]*)>|([^)\r\n]+?))(?:\s+["'][^"']*["'])?\s*\)/g)) {
    const start = m.index ?? 0;
    const dest = (m[1] ?? m[2] ?? "").trim();
    maskRange(chars, start, start + m[0].length);
    if (!dest) continue;
    const token = cleanImageToken(dest);
    if (includeEmbeddedMarkdown) {
      if (token) hits.push({ index: start, token });
    } else {
      embedded.add(key(dest));
    }
  }

  // 1) 优先抽带界定符（反引号 / 引号 / Markdown 链接）的图片路径（保留目录内空格，如 macOS Application Support）
  let masked = chars.join("");
  for (const m of masked.matchAll(DELIMITED_IMAGE_RE)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "";
    const token = cleanImageToken(raw);
    // 跳过「"Saved screenshot to /Users/..."」这类引号内带前缀自然语言的情况，交给下一步 ABS_SPACE_IMAGE_RE 精准截出绝对路径
    if (!token || /\s(?:\/|~\/|[A-Za-z]:[\\/])/.test(token)) continue;
    const start = m.index ?? 0;
    hits.push({ index: start, token });
    maskRange(chars, start, start + m[0].length);
  }

  // 2) 抽裸写但可能含空格的绝对路径（如 macOS /Users/.../Application Support/.../page.png）
  masked = chars.join("");
  for (const m of masked.matchAll(ABS_SPACE_IMAGE_RE)) {
    const raw = m[1] ?? "";
    const token = cleanImageToken(raw);
    if (!token) continue;
    const matchStart = m.index ?? 0;
    const offset = m[0].indexOf(raw);
    const start = matchStart + (offset >= 0 ? offset : 0);
    hits.push({ index: start, token });
    maskRange(chars, start, start + raw.length);
  }

  // 3) 回退按空白与中文标点扫剩余文本（覆盖无空格的相对/绝对路径），保留原文出现顺序
  masked = chars.join("");
  for (const m of masked.matchAll(/[^\s`'"()（）<>[\]，。；：！？、「」]+/g)) {
    const token = cleanImageToken(m[0]);
    if (!token) continue;
    hits.push({ index: m.index ?? 0, token });
  }

  hits.sort((a, b) => a.index - b.index);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const { token } of hits) {
    const k = key(token);
    if (!includeEmbeddedMarkdown && embedded.has(k)) continue;
    if (seen.has(k)) continue;
    seen.add(k);
    found.push(token);
  }
  return found;
}

/**
 * 回复里提到的本机图片（2026-10-25 用户：出图后聊天里只有一串路径，看不到图）：切词口径同 mentionedAudioFiles，
 * 但只收带目录的路径（绝对、~/、含 / 或 \ 的相对路径）——裸文件名和正文短语分不开，且常和同一张图的完整路径重复。
 * `![…](…)` 已由 Markdown 就地内嵌：它本身不列，正文别处再提到同一张图（先写一句「已生成 `x.png`」再内嵌）也不列，
 * 否则同一张图出两张（2026-10-26 用户截图）。toKey 把路径换成比较用的键（调用方按会话目录解析成绝对路径；
 * 默认只统一斜杠、去掉开头的 ./）
 */
export function mentionedImageFiles(text: string, toKey: (path: string) => string = imagePathKey): string[] {
  return collectImagePaths(text, false, toKey);
}

/** 从工具调用原始结果（如 Playwright MCP 截屏输出）里提取可内嵌预览的本机截图路径（含 `![...](...)`） */
export function extractToolResultImagePaths(
  text: string | null | undefined,
  max = 4,
): string[] {
  if (!text) return [];
  return collectImagePaths(text, true, imagePathKey).slice(0, max);
}

function imagePathKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

/** 从路径引用尾部提取起始行号（支持 `:42` / `:42:5` / `:42-50` / `#L42` / `#L42-L50`） */
export function fileRefLine(token: string): number | null {
  const t = token.trim();
  const m = t.match(/(?::(\d+)(?:[:-]\d+)?|#L(\d+)(?:-L?\d+)?)$/i);
  if (!m) return null;
  const n = Number(m[1] ?? m[2]);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

/**
 * 一段文字是不是项目里的文件路径（回复里就地可点，md-file-links）：相对、绝对、~/ 都收，可带「:行号」或「#L行号」，
 * 返回去掉行号与 ./ 前缀的路径；网址、带空白的、没有扩展名的、音频（另有播放条）返回 null。
 * 只是长得像——真假由后端 existing_files 按会话目录核实，核实过的才变成链接。
 */
export function fileRefPath(token: string): string | null {
  let t = token.trim();
  if (!t || /\s/.test(t) || t.includes("://")) return null;
  t = t.replace(/(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)$/i, "").replace(/^\.[\\/]/, "");
  // 目录名与文件名收任意文字（\p{L}\p{N}）：「Mesa-README-综述.mp4」这种中文名原先认不出、不可点（2026-10-30 用户对照 Claude 客户端）
  if (!/^(?:~[\\/]|[\\/]|[A-Za-z]:[\\/])?(?:[\p{L}\p{N}_.@+-]+[\\/])*[\p{L}\p{N}_@+-][\p{L}\p{N}_.@+-]*\.[A-Za-z][A-Za-z0-9]{0,7}$/u.test(t)) return null;
  if (AUDIO_EXT.test(t)) return null;
  return t;
}

/** 不含空白、不超过 32 个字符的行内代码（`chat-quota`、`5h`）整体换行：浏览器会在连字符后断开，底块拆成两截；
 *  更长的路径、命令照常折行，免得撑出栏宽 */
export function isTightCodeSpan(text: string): boolean {
  return text.length > 0 && text.length <= 32 && !/\s/.test(text);
}

/**
 * 反引号里其实是中文说法、不是代码（模型爱把界面按钮名、术语也包进反引号：`随手聊`、`接着做 Ccode`）：
 * 聊天里按正文排，不上行内代码的强调色。含汉字 / 假名 / 谚文、且没有路径、点号、等号、括号这类代码符号才算；
 * `notes/笔记.md`、`f(中文)` 仍是代码。
 */
export function isProseCodeSpan(text: string): boolean {
  if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return false;
  return !/[/\\.=_(){}[\]<>$#@:;|&*~^%`'"]/.test(text);
}

export interface FileRefHit {
  /** 在原文里的起点（已跳过包裹的 * _） */
  index: number;
  /** 原文里这一段（含行号） */
  raw: string;
  path: string;
}

/**
 * 正文（不在代码里的文字）里提到的文件路径：按空白、引号、括号、中文标点切词，剥掉词尾英文标点与
 * Markdown 的 * _ 包裹。正文里只认带目录的路径（「README.md」这种单个文件名在句子里太容易误认），
 * 行内代码里的单个文件名由调用方用 fileRefPath 直接认。
 */
export function findFileRefs(text: string): FileRefHit[] {
  const hits: FileRefHit[] = [];
  for (const m of text.matchAll(/[^\s`'"()（）<>[\]{}，。；：！？、「」『』]+/g)) {
    const word = m[0];
    const lead = /^[*_]*/.exec(word)![0].length;
    let core = word.slice(lead).replace(/[*_]+$/, "");
    // 句末标点剥掉，「:12」这种行号留着
    core = core.replace(/[.,;!?]+$/, "").replace(/:$/, "");
    const path = fileRefPath(core);
    if (!path || !/[\\/]/.test(path)) continue;
    hits.push({ index: (m.index ?? 0) + lead, raw: core, path });
  }
  return hits;
}

export interface ConfirmChoice {
  key: "y" | "n" | "esc";
  label: string;
}

/** 确认条上的按钮。登录/信任/菜单类提示不是批准题：不猜 y/n，去终端里自己选。
 *  词表保持克制——「选择」这类常见词会把真 y/n 确认题也误伤掉（2026-10-11 复核）。 */
export function confirmChoices(detail: string | null | undefined): ConfirmChoice[] {
  const text = detail ?? "";
  if (
    /登录|login|trust|信任|菜单|menu|select\b/i.test(text) &&
    !/permission|批准|权限|allow/i.test(text)
  ) {
    return [];
  }
  return [
    { key: "y", label: "批准" },
    { key: "n", label: "拒绝" },
  ];
}