import type { ProjectFilePreviewKind } from "./project-files";

export interface DocVisualPageDto {
  page: number;
  path: string;
  width: number;
  height: number;
  chars: number;
}

export interface DocVisualRenderDto {
  inputPath: string;
  outputDir: string;
  renderer: string;
  totalPages: number;
  renderedPages: number[];
  images: DocVisualPageDto[];
  truncated: boolean;
}

const SLIDE_EXT_RE = /\.(?:pptx?|odp)$/i;

/** 右侧文件预览中支持「视觉自检」的文档形态（PDF / Word / PPT） */
export function isVisualCheckableKind(kind: ProjectFilePreviewKind | null): boolean {
  return kind === "pdf" || kind === "docx" || kind === "slides" || kind === "legacy-doc";
}

/** 是否为幻灯片文档，用于给 AI 补充 PPT 专属排版排查项 */
export function isSlideDocPath(path: string): boolean {
  return SLIDE_EXT_RE.test(path.trim());
}

/** 渲染报错是否指向 Python / PyMuPDF 缺失（界面可给一键跳去「设置 → 诊断」） */
export function isMissingDepVisualError(err: string): boolean {
  return /PyMuPDF|Python|fitz/i.test(err);
}

function formatPageRange(pages: readonly number[]): string {
  if (pages.length === 0) return "";
  if (pages.length === 1) return `第 ${pages[0]} 页`;
  const contiguous = pages.every((p, i) => i === 0 || p === pages[i - 1]! + 1);
  if (contiguous) return `第 ${pages[0]}–${pages[pages.length - 1]} 页`;
  return `第 ${pages.join("、")} 页`;
}

/** 构造发给当前对话的「成品文档视觉自检」指令，直接带上预渲染好的高清页面图路径 */
export function buildDocVisualCheckPrompt(res: DocVisualRenderDto): string {
  const isSlides = isSlideDocPath(res.inputPath);
  const rangeText = formatPageRange(res.renderedPages);
  const lines: string[] = [
    `请用 doc-visual-check 规范对这份成品文档做逐页视觉排版自检（只读检查，先不要直接修改源文件）：`,
    `- 源文档：\`${res.inputPath}\`（共 ${res.totalPages} 页，Mesa 已预渲染${rangeText}）`,
    `- 已渲染页面图片：`,
    ...res.images.map((img) => `  - 第 ${img.page} 页：\`${img.path}\``),
  ];

  lines.push(
    "",
    "请逐张查看上面的页面图片，重点排查：",
    "1. 文字与图片/表格/页脚重叠、内容溢出页边距或被裁切；",
    "2. 数学公式乱码、未渲染的 LaTeX/引用源码（如 `$...$`、`[@key]`）、中英混排掉字或方块乱码；",
    "3. 表格跨页未重复表头或列宽过窄折行难看、图与图注分离或图片模糊看不清；",
    "4. 小标题孤立在页尾、异常大块留白、页眉页脚错位或空白页/占位符残留；",
  );
  if (isSlides) {
    lines.push("5. PPT 幻灯片专项：单页字太多拥挤成墙、元素对齐参差、浅色字配浅底导致对比度不足。");
  }
  if (res.truncated && res.renderedPages.length < res.totalPages) {
    const nextStart = (res.renderedPages[res.renderedPages.length - 1] ?? 0) + 1;
    lines.push(
      `6. 文档共 ${res.totalPages} 页，若需继续检查第 ${nextStart}–${res.totalPages} 页或放大某页细节，可调用 doc-visual-check 随包 scripts/render_pages.py 续渲染。`,
    );
  }
  lines.push(
    "",
    "请按「阻断级问题 / 建议优化项 / 检查范围」简洁汇报，并在回复里写出有问题页面的完整 PNG 路径以便我直接在对话中放大核对。",
  );
  return lines.join("\n");
}
