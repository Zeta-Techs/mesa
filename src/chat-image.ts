//! 聊天消息里的图片路径识别纯逻辑（tests/chat-image.test.ts）。
//! 粘贴/拖拽图片后，会话文件里记下的就是一行路径文本（终端粘贴还会带 shell 单引号包裹）——
//! 渲染层据此把「整行是图片路径」的行从正文剥离，换成内嵌图片卡。

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
/** http(s) 等 URL 不是本地路径（外链图片按惯例不加载） */
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** 一行文本是否是本地图片路径：绝对路径（/、~/、盘符）或含分隔符的相对路径，
 *  且以图片扩展名结尾；允许 shell 引号包裹（escapeShellPath 的产物：POSIX 单引号、
 *  Windows 双引号）。裸文件名（无分隔符）不识别——无法和正文短语区分。
 *  命中返回剥离引号后的路径。 */
export function imagePathFromLine(line: string): string | null {
  return localPathFromLine(line, IMAGE_EXT);
}

/** 输入框发出去的文档附件（PDF / Word / 表格 / 演示）：用户消息里整行是这类路径的，画成文件卡（2026-10-27 用户：PDF 发出去变成一行路径） */
const DOC_EXT = /\.(pdf|docx?|rtf|xlsx|xlsm|xls|ods|csv|tsv|pptx?|odp|key)$/i;

/** 一行文本是否是本地文档路径（口径同 imagePathFromLine，只换扩展名） */
export function docPathFromLine(line: string): string | null {
  return localPathFromLine(line, DOC_EXT);
}

/** 用户消息里整行的文档路径抽出来（按出现顺序），其余行拼回正文 */
export function splitDocPaths(text: string): { text: string; docs: string[] } {
  const docs: string[] = [];
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const p = docPathFromLine(line);
    if (p) docs.push(p);
    else kept.push(line);
  }
  return { text: kept.join("\n").trim(), docs };
}

function localPathFromLine(line: string, ext: RegExp): string | null {
  // 列表 / 引用里的一行（「- papers/x.pdf」「1. a.pdf」「> b.pdf」）：先剥掉列表符号，不然路径带着「- 」去找一个叫「- papers」的文件夹
  //（2026-11-06 用户：项目助手派的活，对话里 PDF 点开「文件不存在或不可读」）
  const t = line.trim().replace(/^(?:>\s*(?:(?:[-*+•]|\d{1,3}[.)])\s+)?|(?:[-*+•]|\d{1,3}[.)])\s+)/, "");
  if (!t || URL_SCHEME.test(t)) return null;
  // 剥 shell 引号包裹：单引号含 '\'' 回转，双引号含 "" 回转
  let unquoted = t;
  let quoted = false;
  if (t.length > 1 && t.startsWith("'") && t.endsWith("'")) {
    unquoted = t.slice(1, -1).replace(/'\\''/g, "'");
    quoted = true;
  } else if (t.length > 1 && t.startsWith('"') && t.endsWith('"')) {
    unquoted = t.slice(1, -1).replace(/""/g, '"');
    quoted = true;
  }
  if (!ext.test(unquoted)) return null;
  const isAbs =
    unquoted.startsWith("/") ||
    unquoted.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(unquoted);
  const hasSep = unquoted.includes("/") || unquoted.includes("\\");
  if (!isAbs && !hasSep) return null;
  if (!quoted) {
    // 未加引号的普通句子（含中文句读、冒号空格、带空格的斜杠「A / B」或相对路径首段含空白，如「2. 检查 PDF/Word 或 output/endnote.docx」）
    // 不得整行吃掉变成文件附件卡（2026-11-21 用户截图）
    if (/[，。、；：？！「」『』【】]/.test(unquoted) || /\s\/\s|:\s|[;?!]/.test(unquoted)) {
      return null;
    }
    if (!isAbs && /\s/.test(unquoted.split(/[\\/]/)[0])) {
      return null;
    }
  }
  return unquoted;
}

/**
 * 改图消息里带图的两种行（2026-10-25）：「原图：路径」「标注图：路径」。
 * 不写成单独一行的路径，是因为 Claude Code 会把单独一行的图片路径升级成图片附件发给模型——看不了图的模型就报错，
 * 而改图时 AI 只要拿路径去调出图工具，不用自己看图（2026-10-25 九家逐个实测，只有 Claude Code 升级，带前缀的行九家都按文字发）
 */
const LABELED_IMAGE = /^(原图|标注图)：(.+)$/;

/** 一行是不是改图的带前缀图片行：是就返回前缀与路径 */
export function labeledImageFromLine(line: string): { label: "原图" | "标注图"; path: string } | null {
  const m = LABELED_IMAGE.exec(line.trim());
  if (!m) return null;
  const path = imagePathFromLine(m[2]);
  return path ? { label: m[1] as "原图" | "标注图", path } : null;
}

/**
 * 输入框里一张图发出去写成哪几行：普通附件一行路径（标过的换成标注图）；
 * 从对话里点进来接着改的图写「原图：」，标过再在前面加一行「标注图：」（技能 image-gen 认这两种前缀）
 */
export function attachmentLines(a: { path: string; edit?: boolean; marked?: string | null }): string[] {
  if (!a.edit) return [a.marked ?? a.path];
  const lines = a.marked ? [`标注图：${a.marked}`, `原图：${a.path}`] : [`原图：${a.path}`];
  // 示意图（schematic-forge 渲出的）：带上图纸与可编辑文件，AI 改图纸重渲或在人改过的 PPTX 上局部改，不让出图模型重画
  const src = schematicSourceOf(a.path);
  return src ? [...lines, `图纸：${src.spec}`, `可编辑文件：${src.pptx}`] : lines;
}

/**
 * 这张图是不是 schematic-forge 渲出的示意图：渲染器只把预览写成 figures/<图名>/<图名>.png（图纸 figure.json 同目录），
 * 按这个约定认，不读文件（图纸真不在时技能会照实说）。2026-11-05 科研做图拍板：示意图改字、挪框走图纸，不走出图模型
 */
export function schematicSourceOf(path: string): { spec: string; pptx: string } | null {
  const m = /^(.*[\\/])?figures([\\/](?:[^\\/]+[\\/])*)([^\\/]+)([\\/])\3\.png$/i.exec(path);
  if (!m) return null;
  const dir = path.slice(0, path.length - `${m[3]}.png`.length);
  return { spec: `${dir}figure.json`, pptx: `${dir}${m[3]}.pptx` };
}

/**
 * 仅用于目视核对的参考图 / 论文渲染页 / 临时截图（如 artifacts/du2025_p6.png、.ccode/local/、papers/、tmp/）：
 * 进标注台时不出「移除背景 / 调整画幅」和「用出图模型改图」误导文案，只留通用标注工具。
 */
export function isInspectionImage(path: string): boolean {
  const norm = path.replace(/\\/g, "/");
  if (/(?:^|\/)(?:artifacts|\.ccode|papers|tmp|temp)\//i.test(norm)) return true;
  const base = norm.split("/").pop() ?? "";
  return /(?:[_-]p\d+|page[_-]?\d+)\.(?:png|jpe?g|webp)$/i.test(base);
}

/** 进入聊天看图标注台的模式：annotate = 标出来发给当前对话 Agent（不开出图模型）；edit = 改图 / 改示意图 */
export type ImageStageMode = "annotate" | "edit";

export interface ImageStageAction {
  mode: ImageStageMode;
  label: string;
  title: string;
}

/**
 * 预览栏 / 灯箱 / 聊天图片悬停条上的进标注台入口：
 * - 示意图（schematic-forge）：只出「改示意图」（改图纸重渲，不开出图模型）
 * - 目视核对图 / 论文渲染页：只出「标出来问 AI」（发给当前对话 Agent，不开出图模型）
 * - 普通图片：明确拆成「标出来问 AI」（发给 Agent 看图分析/改代码）与「出图改图」（交给出图模型修图）两项
 */
export function imageStageActions(path: string): ImageStageAction[] {
  if (schematicSourceOf(path)) {
    return [{ mode: "edit", label: "改示意图", title: "在标注台框出要改的字、框或图标，由 AI 改图纸重渲" }];
  }
  if (isInspectionImage(path)) {
    return [{ mode: "annotate", label: "标出来问 AI", title: "在图上框出位置发给当前对话的 AI（不开出图模型）" }];
  }
  return [
    {
      mode: "annotate",
      label: "标出来问 AI",
      title: "在图上框出位置发给当前对话的 AI 分析或改脚本（不开出图模型）",
    },
    {
      mode: "edit",
      label: "出图改图",
      title: "用出图模型在这张图上直接改图（自动开启出图模式）",
    },
  ];
}

/**
 * 输入框里的图会不会让模型「看」：plain = 有单独一行的图片路径（Claude Code 会当图片附件发出）；
 * marks = 只有改图的图且标过（标注只有看得见图的模型才用得上）；null = 没图，或只有没标过的改图（只交路径，不用看图）
 */
export function composerImageKind(
  attachments: readonly { path: string; isImage: boolean; edit?: boolean; marked: boolean }[],
): "plain" | "marks" | null {
  if (attachments.some((a) => a.isImage && !a.edit)) return "plain";
  if (attachments.some((a) => a.isImage && a.edit && a.marked)) return "marks";
  return null;
}

/** 把消息文本拆成「正文 + 图片路径行」：整行是图片路径的行、改图的「原图：」「标注图：」行按出现顺序抽进 images，
 *  其余行拼回正文并去掉首尾空行。 */
export function splitImagePaths(text: string): {
  text: string;
  images: string[];
} {
  const images: string[] = [];
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    // 带前缀的先认：imagePathFromLine 会把「原图：/a.png」整行当成带分隔符的相对路径
    const p = labeledImageFromLine(line)?.path ?? imagePathFromLine(line);
    if (p) images.push(p);
    else kept.push(line);
  }
  return { text: kept.join("\n").trim(), images };
}
