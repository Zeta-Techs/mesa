/**
 * 聊天层原生 / 结构化通道（Codex / Qwen / OpenCode / ACP / Claude 原生）流式 Markdown 渲染的纯逻辑：
 * - 分块（splitStreamingMarkdownBlocks）与稳定键（streamingMarkdownBlockKeys）：把已写完的顶层块与正在写的末尾块分开，
 *   已完成块即使前面段落落盘裁头也保持相同 key，避免 memo 失效与重复高亮闪烁；
 * - 补全（completeStreamingMarkdown）：对末尾块里尚未闭合的围栏代码、块级公式、半截表格分隔行、行内代码、粗体、斜体、
 *   删除线与半截链接/图片做无闪烁稳态补全；
 * - 同步去重（unsyncedMarkdownTail）：按顺序前缀消费已落盘正文，不再误吞工具后复用的重复行，并保留未闭合围栏/公式起手行。
 */

interface FenceState {
  ch: "`" | "~";
  len: number;
  line: string;
}

function matchFenceOpen(line: string): FenceState | null {
  const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!m) return null;
  const ch = m[1][0] as "`" | "~";
  // CommonMark: backtick info string cannot contain backticks
  if (ch === "`" && line.slice(m[0].length).includes("`")) return null;
  return { ch, len: m[1].length, line };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const re = fence.ch === "`" ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
  const m = re.exec(line);
  return Boolean(m && m[1].length >= fence.len);
}

function isPartialFenceClose(line: string, fence: FenceState): boolean {
  const m = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  return Boolean(m && m[1][0] === fence.ch && m[1].length < fence.len);
}

/**
 * 把流式 Markdown 切成独立的顶层块（按空行切分，不切开围栏代码块与块级公式 $$ / \[）。
 * 除最后一块外，前面的块在后续增量到达时字符串完全不变，React.memo 可直接跳过重渲染与二次高亮。
 */
export function splitStreamingMarkdownBlocks(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.trim()) return [];
  const lines = normalized.split("\n");
  const blocks: string[] = [];
  let buf: string[] = [];
  let fence: FenceState | null = null;
  let mathBlock: "$$" | "\\[" | null = null;

  const flush = () => {
    while (buf.length > 0 && !buf[0].trim()) buf.shift();
    while (buf.length > 0 && !buf[buf.length - 1].trim()) buf.pop();
    if (buf.length > 0) blocks.push(buf.join("\n"));
    buf = [];
  };

  for (const line of lines) {
    if (fence) {
      buf.push(line);
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    if (mathBlock) {
      buf.push(line);
      if (mathBlock === "$$" && /^ {0,3}\$\$[ \t]*$/.test(line)) {
        mathBlock = null;
        flush();
      } else if (mathBlock === "\\[" && /^ {0,3}\\\][ \t]*$/.test(line)) {
        mathBlock = null;
        flush();
      }
      continue;
    }

    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      buf.push(line);
      continue;
    }

    // 块级公式起手（单行已闭合的 $$...$$ 或 \[...\] 不进入多行态）
    if (/^ {0,3}\$\$[ \t]*$/.test(line)) {
      if (buf.length > 0) flush();
      mathBlock = "$$";
      buf.push(line);
      continue;
    }
    if (/^ {0,3}\\\[[ \t]*$/.test(line)) {
      if (buf.length > 0) flush();
      mathBlock = "\\[";
      buf.push(line);
      continue;
    }

    if (!line.trim()) {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

/**
 * 为已完成的流式 Markdown 顶层块生成稳定 React key（基于块内容指纹 + 同内容出现序号）：
 * 当前面已落盘的块被 unsyncedMarkdownTail 裁掉时，后面尚未落盘的已冻结块保持原 key，不会错位重挂载或闪高亮。
 */
export function streamingMarkdownBlockKeys(blocks: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    let h = 2166136261;
    for (let i = 0; i < block.length; i++) {
      h ^= block.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const base = `${(h >>> 0).toString(36)}:${block.length}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}#${n}`;
  });
}

function hasBalancedBraces(tex: string): boolean {
  let depth = 0;
  for (let i = 0; i < tex.length; i++) {
    const ch = tex[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function splitTableCells(line: string): string[] | null {
  if (!line.includes("|")) return null;
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  if (!trimmed) return null;
  const cells = trimmed.split("|");
  return cells.length >= 2 ? cells : null;
}

function isTableSeparatorLine(line: string): boolean {
  const cells = splitTableCells(line);
  if (!cells) return false;
  return cells.every((c) => /^\s*:?-{1,}:?\s*$/.test(c));
}

/** 向上扫描紧邻的连续含 `|` 行：判断是否已经处于某个 GFM 表格的正文行里（上方已有分隔行） */
function hasTableSeparatorAbove(lines: readonly string[], beforeIdx: number): boolean {
  for (let i = beforeIdx - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes("|")) return false;
    if (isTableSeparatorLine(line)) return true;
  }
  return false;
}

/** 表格正文里刚吐出裸竖线（如 `|` / `| ` / `| |`）但尚无任何单元格文本 */
function isEmptyTableRowDraft(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 0 && /^\|[\s|]*$/.test(trimmed);
}

/**
 * 拆出活跃流式块末尾尚未闭合的块级公式（多行 `$$\n...` / `\[\n...`，或单行未闭合 `$$ f(x) = ...` / `\[ f(x) = ...`）：
 * 流式输入阶段不让未写完的公式在「KaTeX / 报错灰底 / 裸 $$ 原文」间来回闪烁，改由调用方以稳定的居中流式公式态承接，
 * 待闭合定界符到达后再一次性渲染为 KaTeX。
 */
export function splitPendingDisplayMath(
  text: string,
): { before: string; tex: string; open: "$$" | "\\[" } | null {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized) return null;
  const lines = normalized.split("\n");
  let fence: FenceState | null = null;
  let mathBlock: "$$" | "\\[" | null = null;
  let mathStart = -1;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    if (mathBlock) {
      if (
        (mathBlock === "$$" && /^ {0,3}\$\$[ \t]*$/.test(line)) ||
        (mathBlock === "\\[" && /^ {0,3}\\\][ \t]*$/.test(line))
      ) {
        mathBlock = null;
        mathStart = -1;
      }
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      continue;
    }
    if (/^ {0,3}\$\$[ \t]*$/.test(line)) {
      mathBlock = "$$";
      mathStart = idx;
      continue;
    }
    if (/^ {0,3}\\\[[ \t]*$/.test(line)) {
      mathBlock = "\\[";
      mathStart = idx;
    }
  }

  if (fence) return null;

  if (mathBlock && mathStart >= 0) {
    const bodyLines = lines.slice(mathStart + 1);
    const lastBody = bodyLines[bodyLines.length - 1] ?? "";
    if (
      bodyLines.length > 0 &&
      ((mathBlock === "$$" && /^ {0,3}\$[ \t]*$/.test(lastBody)) ||
        (mathBlock === "\\[" && /^ {0,3}\\[ \t]*$/.test(lastBody)))
    ) {
      bodyLines.pop();
    }
    return {
      before: lines.slice(0, mathStart).join("\n"),
      tex: bodyLines.join("\n").trim(),
      open: mathBlock,
    };
  }

  // 单行未闭合块级公式：`$$ f(x) = ...`（不含闭合 `$$`）或 `\[ f(x) = ...`（不含闭合 `\]`）
  const lastIdx = lines.length - 1;
  const last = lines[lastIdx];
  const singleDollar = /^ {0,3}\$\$[ \t]*([^\n]+)$/.exec(last);
  if (singleDollar) {
    const body = singleDollar[1];
    if (!body.includes("$$")) {
      const cleaned = body.replace(/\$[ \t]*$/, "").trim();
      return {
        before: lines.slice(0, lastIdx).join("\n"),
        tex: cleaned,
        open: "$$",
      };
    }
  }
  const singleBracket = /^ {0,3}\\\[[ \t]*([^\n]+)$/.exec(last);
  if (singleBracket) {
    const body = singleBracket[1];
    if (!body.includes("\\]")) {
      const cleaned = body.replace(/\\[ \t]*$/, "").trim();
      return {
        before: lines.slice(0, lastIdx).join("\n"),
        tex: cleaned,
        open: "\\[",
      };
    }
  }
  return null;
}

/** 末尾行是刚写到一半的 GFM 表格分隔行（如 `| --` / `| :--- |`）时按表头列数补全，避免先露原始短横线再跳成表格 */
function completePartialTableSeparator(prevLine: string, lastLine: string): string | null {
  if (isTableSeparatorLine(prevLine)) return null;
  const headerCells = splitTableCells(prevLine);
  if (!headerCells) return null;
  const trimmed = lastLine.trim();
  if (!trimmed || !/[|-]/.test(trimmed)) return null;
  if (!/^\|?(?:[ \t]*:?-{0,}:?[ \t]*\|)*[ \t]*:?-{0,}:?[ \t]*\|?$/.test(trimmed)) return null;
  const rawCells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|");
  const normalized = headerCells.map((_, idx) => {
    const c = (rawCells[idx] ?? "").trim();
    const left = c.startsWith(":");
    const right = c.length > 1 && c.endsWith(":");
    if (left && right) return ":---:";
    if (left) return ":---";
    if (right) return "---:";
    return "---";
  });
  return `| ${normalized.join(" | ")} |`;
}

/**
 * 补全流式输出末尾一块里未闭合的 Markdown 语法，避免先闪 `**`、`` ` ``、半截围栏、半截表格分隔行、未闭合公式或半截链接再跳变。
 */
export function completeStreamingMarkdown(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized) return "";
  const lines = normalized.split("\n");
  let fence: FenceState | null = null;
  let mathBlock: "$$" | "\\[" | null = null;
  let mathStart = -1;
  let lastClosedBlock = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const isLast = idx === lines.length - 1;
    if (fence) {
      if (isFenceClose(line, fence)) {
        fence = null;
        if (isLast) lastClosedBlock = true;
      }
      continue;
    }
    if (mathBlock) {
      if (mathBlock === "$$" && /^ {0,3}\$\$[ \t]*$/.test(line)) {
        mathBlock = null;
        mathStart = -1;
        if (isLast) lastClosedBlock = true;
      } else if (mathBlock === "\\[" && /^ {0,3}\\\][ \t]*$/.test(line)) {
        mathBlock = null;
        mathStart = -1;
        if (isLast) lastClosedBlock = true;
      }
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      continue;
    }
    if (/^ {0,3}\$\$[ \t]*$/.test(line)) {
      mathBlock = "$$";
      mathStart = idx;
      continue;
    }
    if (/^ {0,3}\\\[[ \t]*$/.test(line)) {
      mathBlock = "\\[";
      mathStart = idx;
    }
  }

  // 未闭合围栏代码块：去掉末尾半截闭合符（如刚吐出 ``）后显式闭合
  if (fence) {
    const out = lines.slice();
    if (out.length > 1 && isPartialFenceClose(out[out.length - 1], fence)) {
      out.pop();
    }
    out.push(fence.ch.repeat(fence.len));
    return out.join("\n");
  }

  // 未闭合块级公式：刚吐出裸 `$$` / `\[` 时先隐藏起手行；有非空内容且花括号配平、末尾无悬空反斜杠时自动闭合渲染
  if (mathBlock) {
    const out = lines.slice();
    const lastLine = out[out.length - 1];
    if (
      out.length > mathStart + 1 &&
      ((mathBlock === "$$" && /^ {0,3}\$[ \t]*$/.test(lastLine)) ||
        (mathBlock === "\\[" && /^ {0,3}\\[ \t]*$/.test(lastLine)))
    ) {
      out.pop();
    }
    const body = out.slice(mathStart + 1).join("\n").trim();
    if (!body) return lines.slice(0, mathStart).join("\n");
    if (hasBalancedBraces(body) && !/\\$/.test(body)) {
      out.push(mathBlock === "$$" ? "$$" : "\\]");
      return out.join("\n");
    }
    return normalized;
  }

  // 末尾行刚闭合围栏 / 块级公式：保留原样，不按行内语法处理
  if (lastClosedBlock) return normalized;

  const last = lines[lines.length - 1];
  // 刚吐出 `#` / `##` 还没到标题正文：先藏掉这行，免得裸露井号闪一下
  if (/^ {0,3}#{1,6}[ \t]*$/.test(last)) {
    return lines.slice(0, -1).join("\n");
  }

  // 表格正文（上方已有分隔行）：刚起新行只吐出裸 `|` 时暂藏，避免空行闪烁，也绝不再当成表头分隔行补成 `| --- |`
  if (lines.length >= 2) {
    if (hasTableSeparatorAbove(lines, lines.length - 1)) {
      if (isEmptyTableRowDraft(last)) {
        return lines.slice(0, -1).join("\n");
      }
    } else {
      const completedSep = completePartialTableSeparator(lines[lines.length - 2], last);
      if (completedSep) {
        lines[lines.length - 1] = completedSep;
        return lines.join("\n");
      }
    }
  }

  lines[lines.length - 1] = completeInlineLine(last);
  return lines.join("\n");
}

function completeInlineLine(line: string): string {
  if (!line) return line;
  // 水平分割线（*** / --- / ___）原样保留，不把 *** 误补成 *****
  if (/^ {0,3}(?:>\s*)*(?:[-*_][ \t]*){3,}$/.test(line)) return line;
  // 先处理末尾未闭合的链接 / 图片语法（只在反引号之外）：`![alt](url...` 或 `[label](url...`
  const stable = stripDanglingLinkOrImage(line);
  // 跳过行首无序列表标记 `* `，免得把列表符当成斜体起手
  const listLead = /^( {0,3}(?:>\s*)*[*+-][ \t]+)/.exec(stable);
  const start = listLead ? listLead[1].length : 0;

  let inCode = 0;
  let codeStart = -1;
  let inMath = false;
  let boldOpen = false;
  let boldStart = -1;
  let strikeOpen = false;
  let strikeStart = -1;
  let italicOpen = false;
  let italicStart = -1;

  let i = start;
  while (i < stable.length) {
    const ch = stable[i];
    if (ch === "\\" && !inCode) {
      // 跳过转义字符与 \( \) / \[ \] 行内公式
      if (stable[i + 1] === "(" || stable[i + 1] === "[") inMath = true;
      else if (stable[i + 1] === ")" || stable[i + 1] === "]") inMath = false;
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (stable[i + run] === "`") run++;
      if (inCode === 0) {
        inCode = run;
        codeStart = i;
      } else if (run === inCode) {
        inCode = 0;
        codeStart = -1;
      }
      i += run;
      continue;
    }
    if (inCode > 0) {
      i++;
      continue;
    }
    if (ch === "$") {
      if (stable[i + 1] === "$") {
        inMath = !inMath;
        i += 2;
        continue;
      }
      // 货币金额（如 $100、$3.50）与空白后的裸 $ 不当成行内公式起手
      const after = stable.slice(i);
      if (
        !inMath &&
        (/^\$(?:\s|$)/.test(after) || /^\$\d+(?:[.,]\d+)?(?=\s|$|[，。、；：！？)\]}])/.test(after))
      ) {
        i++;
        continue;
      }
      inMath = !inMath;
      i++;
      continue;
    }
    if (inMath) {
      i++;
      continue;
    }
    if (ch === "*" && stable[i + 1] === "*") {
      if (boldOpen) {
        boldOpen = false;
        boldStart = -1;
      } else {
        boldOpen = true;
        boldStart = i;
      }
      i += 2;
      continue;
    }
    if (ch === "~" && stable[i + 1] === "~") {
      if (strikeOpen) {
        strikeOpen = false;
        strikeStart = -1;
      } else {
        strikeOpen = true;
        strikeStart = i;
      }
      i += 2;
      continue;
    }
    if (ch === "*") {
      // 仅把后紧跟非空白的 * 视为斜体起手，或闭合已有斜体；若 boldOpen 且行尾刚吐出半个 `*`，留到收尾补单 `*`
      if (boldOpen && i === stable.length - 1) {
        i++;
        continue;
      }
      if (italicOpen) {
        italicOpen = false;
        italicStart = -1;
      } else if (i + 1 < stable.length && !/\s/.test(stable[i + 1])) {
        italicOpen = true;
        italicStart = i;
      }
      i++;
      continue;
    }
    i++;
  }

  let out = stable;
  if (inCode > 0) {
    const after = out.slice(codeStart + inCode);
    if (!after) return out.slice(0, codeStart);
    return out + "`".repeat(inCode);
  }
  if (inMath) return out;

  // 若末尾刚吐出裸起手符（如 `这是 ***` / `这是 **` / `这是 ~~` / `这是 *`），先收掉免得闪一下符号
  if (boldOpen && (boldStart + 2 === out.length || (boldStart + 3 === out.length && out.endsWith("*")))) {
    return out.slice(0, boldStart);
  }
  if (strikeOpen && (strikeStart + 2 === out.length || (strikeStart + 3 === out.length && out.endsWith("~")))) {
    return out.slice(0, strikeStart);
  }
  if (italicOpen && italicStart + 1 === out.length) {
    return out.slice(0, italicStart);
  }
  if (!boldOpen && !italicOpen && /(?:^|\s)\*$/.test(out)) {
    return out.slice(0, -1);
  }

  // 按嵌套逆序补齐闭合标记
  const openers: Array<{ at: number; close: string }> = [];
  if (boldOpen) {
    const halfClose = out.endsWith("*") && boldStart + 2 < out.length - 1;
    openers.push({ at: boldStart, close: halfClose ? "*" : "**" });
  }
  if (strikeOpen) {
    const halfClose = out.endsWith("~") && strikeStart + 2 < out.length - 1;
    openers.push({ at: strikeStart, close: halfClose ? "~" : "~~" });
  }
  if (italicOpen) {
    openers.push({ at: italicStart, close: "*" });
  }
  openers.sort((a, b) => b.at - a.at);
  for (const o of openers) {
    // 只有起手符后确实有非空白正文才闭合（避免 `** ` 变 `** **`）
    if (out.slice(o.at).trim().length > 2 || (o.close === "*" && out.slice(o.at).trim().length > 1)) {
      out += o.close;
    }
  }
  return out;
}

/** 末尾处于未闭合 `[label](partial` 或 `![alt](partial`（不在行内代码内）时，暂显示标签正文不漏出半截 URL */
function stripDanglingLinkOrImage(line: string): string {
  // 简单检查最后一个 `](` 是否在反引号之外且之后没有 `)`
  let inCode = 0;
  let lastBracket = -1;
  let lastImg = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && !inCode) {
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (line[i + run] === "`") run++;
      if (inCode === 0) inCode = run;
      else if (run === inCode) inCode = 0;
      i += run - 1;
      continue;
    }
    if (inCode > 0) continue;
    if (ch === "[" && (i === 0 || line[i - 1] !== "\\")) {
      lastBracket = i;
      lastImg = i > 0 && line[i - 1] === "!" && (i < 2 || line[i - 2] !== "\\");
    }
  }
  if (lastBracket < 0) return line;
  const tail = line.slice(lastBracket);
  const m = /^\[([^\]\n]*)\]\(([^)\n]*)$/.exec(tail);
  if (!m) return line;
  const cutAt = lastImg ? lastBracket - 1 : lastBracket;
  return line.slice(0, cutAt) + m[1];
}

const MD_OPENER_LINE = /^ {0,3}(?:`{3,}|~{3,}|\$\$|\\\[)[ \t]*$/;

function normMd(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function advanceBlockState(
  line: string,
  state: { fence: FenceState | null; math: "$$" | "\\[" | null },
): { fence: FenceState | null; math: "$$" | "\\[" | null } {
  if (state.fence) {
    return isFenceClose(line, state.fence) ? { fence: null, math: null } : state;
  }
  if (state.math) {
    if (
      (state.math === "$$" && /^ {0,3}\$\$[ \t]*$/.test(line)) ||
      (state.math === "\\[" && /^ {0,3}\\\][ \t]*$/.test(line))
    ) {
      return { fence: null, math: null };
    }
    return state;
  }
  const opened = matchFenceOpen(line);
  if (opened) return { fence: opened, math: null };
  if (/^ {0,3}\$\$[ \t]*$/.test(line)) return { fence: null, math: "$$" };
  if (/^ {0,3}\\\[[ \t]*$/.test(line)) return { fence: null, math: "\\[" };
  return state;
}

/**
 * 原生 / 结构化 Markdown 通道的未落盘尾部截取：
 * - 还没有已落盘正文时原样保留；
 * - 有已落盘正文时按顺序前缀消费 `synced`（推进游标 `pos`），一旦已落盘内容消耗完毕立即停止——
 *   工具调用后的新段落即便复用了前段出现过的代码行、表格行或小标题，也不会被误判成已落盘而吞掉；
 * - 若未落盘起点紧跟裸围栏 / 公式起手行则一并带回；若起点落在已打开但未闭合的围栏/公式内部，补回原起手行（含语言名）。
 */
export function unsyncedMarkdownTail(live: readonly string[], synced: string): string[] {
  if (!live.length) return [];
  const done = normMd(synced);
  if (!done) return [...live];

  const statesBefore: Array<{ fence: FenceState | null; math: "$$" | "\\[" | null }> = [];
  let state: { fence: FenceState | null; math: "$$" | "\\[" | null } = { fence: null, math: null };
  for (const line of live) {
    statesBefore.push(state);
    state = advanceBlockState(line, state);
  }

  const nextContentNorm = (from: number): string => {
    for (let j = from; j < live.length; j++) {
      const m = normMd(live[j]);
      if (m) return m;
    }
    return "";
  };

  let pos = 0;
  let matchedAny = false;
  let firstUnsynced = -1;

  for (let i = 0; i < live.length; i++) {
    const n = normMd(live[i]);
    if (!n) continue;
    if (pos >= done.length) {
      firstUnsynced = i;
      break;
    }
    if (done.startsWith(n, pos)) {
      pos += n.length;
      matchedAny = true;
      continue;
    }
    const hit = done.indexOf(n, pos);
    if (!matchedAny) {
      // 流式缓冲头部被 96KB 上限裁掉时，live 首行可能落在 synced 中段：要求够长或紧邻下一行连续命中才认作锚点
      const nextN = nextContentNorm(i + 1);
      const contiguousNext = nextN.length > 0 && hit >= 0 && done.startsWith(nextN, hit + n.length);
      if (hit >= 0 && (hit === 0 || n.length >= 8 || contiguousNext)) {
        pos = hit + n.length;
        matchedAny = true;
        continue;
      }
      firstUnsynced = i;
      break;
    }
    if (hit >= 0 && hit - pos <= 40 && n.length >= 6) {
      pos = hit + n.length;
      continue;
    }
    firstUnsynced = i;
    break;
  }

  if (firstUnsynced < 0) return [];

  let startIdx = firstUnsynced;
  while (
    startIdx > 0 &&
    (MD_OPENER_LINE.test(live[startIdx - 1]) ||
      (matchFenceOpen(live[startIdx - 1]) !== null && !normMd(live[startIdx - 1])))
  ) {
    startIdx--;
  }

  const tail = live.slice(startIdx);
  const openBefore = statesBefore[startIdx];
  if (openBefore?.fence && matchFenceOpen(tail[0] ?? "") === null) {
    return [openBefore.fence.line, ...tail];
  }
  if (openBefore?.math && !MD_OPENER_LINE.test(tail[0] ?? "")) {
    return [openBefore.math, ...tail];
  }
  return tail;
}
