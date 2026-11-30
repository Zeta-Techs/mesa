/**
 * 文件改动与方案行内批注（Topic 4 / P1-B）纯逻辑：
 * - 支持在 TurnDiffCard 差异行或方案卡分段上添加多条批注；
 * - 统一打包为结构化 Markdown 意见，一键带入主输入框或直接回传给方案修改流程。
 */

export interface ReviewAnnotation {
  id: string;
  /** 来源位置（如文件名 `src/app.ts` 或方案小节 `方案 · 二、状态流转`） */
  source: string;
  /** 可选行号/片段定位标签（如 `+ 第 12 行`） */
  lineRef?: string | null;
  /** 被批注的原文摘录（单行或多行，自动压缩长度） */
  excerpt: string;
  /** 用户的修改意见 */
  comment: string;
}

export interface PlanSection {
  id: string;
  heading: string;
  body: string;
}

/** 将 Markdown 方案拆成可逐段批注的章节（优先按标题切，无标题按空行分段） */
export function splitPlanSections(markdown: string): PlanSection[] {
  const clean = markdown.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  const lines = clean.split("\n");
  const hasHeading = lines.some((l) => /^#{1,4}\s+\S/.test(l));
  if (hasHeading) {
    const sections: PlanSection[] = [];
    let curHeading = "概述";
    let curBody: string[] = [];
    let idx = 0;
    const flush = () => {
      const body = curBody.join("\n").trim();
      if (body || curHeading !== "概述") {
        sections.push({ id: `sec-${idx++}`, heading: curHeading, body });
      }
      curBody = [];
    };
    for (const line of lines) {
      const m = /^#{1,4}\s+(.+?)\s*$/.exec(line);
      if (m) {
        if (curBody.length > 0 || sections.length > 0) flush();
        curHeading = m[1];
      } else {
        curBody.push(line);
      }
    }
    flush();
    return sections;
  }

  return clean
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p, i) => {
      const firstLine = p.split("\n")[0].replace(/^[-*\d.)\s]+/, "").trim();
      const heading = firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine || `第 ${i + 1} 段`;
      return { id: `para-${i}`, heading, body: p };
    });
}

function compactExcerpt(raw: string, maxChars = 160): string {
  const single = raw.replace(/\r\n/g, "\n").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars)}…`;
}

/** 将多条行内批注整理为清晰的结构化 Markdown 反馈；无有效批注返回空串 */
export function formatReviewAnnotations(
  annotations: readonly ReviewAnnotation[],
  header = "请按以下行内批注修改：",
): string {
  const valid = annotations.filter((a) => a.comment.trim().length > 0);
  if (valid.length === 0) return "";
  const lines: string[] = [header.trim(), ""];
  valid.forEach((a, i) => {
    const loc = a.lineRef ? `${a.source}（${a.lineRef}）` : a.source;
    lines.push(`${i + 1}. **${loc}**`);
    const excerpt = compactExcerpt(a.excerpt);
    if (excerpt) {
      for (const el of excerpt.split("\n").slice(0, 3)) {
        lines.push(`   > ${el}`);
      }
    }
    lines.push(`   批注：${a.comment.trim()}`);
    lines.push("");
  });
  return lines.join("\n").trim();
}
