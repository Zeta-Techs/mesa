/**
 * 审查报告与待核实清单的逐条决定。
 *
 * 步骤卡上点「接受 / 拒绝 / 修改」，写回报告里该条的「决定：」或「裁决：」。
 * Agent 读这份文件才进入第二轮改稿。去评审不负责写入这些决定。
 */

export type ReviewVerdict = "接受" | "拒绝" | "修改";

export type ReviewSeverity = "severe" | "general" | "suggestion";

export const REVIEW_SEVERITY_LABEL: Record<ReviewSeverity, string> = {
  severe: "严重",
  general: "一般",
  suggestion: "建议",
};

export interface ReviewItem {
  id: string;
  /** 条目正文，不含决定行。 */
  body: string;
  verdict: ReviewVerdict | null;
  /** 只在「修改」时有内容。 */
  note: string;
  /** 审查报告所属小节（## 严重问题 / ## 一般问题 / ## 建议）；未匹配到时省略 */
  section?: ReviewSeverity;
  /** 审查报告小节原标题（如「严重问题」「一般问题」「建议」） */
  sectionTitle?: string;
  /** 条目内的类别标注（如 事实 / 引用 / 逻辑 / 数据 / 写作） */
  category?: string;
}

export interface ReviewVerdictCounts {
  total: number;
  open: number;
  decided: number;
  accepted: number;
  modified: number;
  rejected: number;
}

export type DecisionHandoffState = "pending" | "handed" | "changed";

export type ReviewItemKind = "report" | "verify";

/** 条目开头。行首是一串编号（「R001、R002 若补实验……」「R001–R003」）的是在提到前面的条目，不算新条目：
 *  算进去就多出一条同号的，决定永远写不到它头上，这一步做不完。与后端 decision_list.rs 共读 tests/fixtures/review-item-heads.json。 */
const ID_HEAD =
  /^(?:#{1,6}\s+)?(?:[-*]\s+)?(?:\*\*)?((?:R|S|V)\d{3,})\b(?!(?:\*\*)?\s*(?:[、,，/~～–—-]|和|与|及|至|到)\s*(?:\*\*)?[RSV]\d{3,})/;

export function isReviewDecisionTaskTitle(title: string): boolean {
  return title.includes("逐条决定审查报告");
}

export function isVerificationDecisionTaskTitle(title: string): boolean {
  return title.includes("逐条裁决");
}

/** 审查报告与待核实清单都在步骤里逐条点，不交文件、不挂文献库同步。 */
export function isInlineDecisionTaskTitle(title: string): boolean {
  return isReviewDecisionTaskTitle(title) || isVerificationDecisionTaskTitle(title);
}

export function reviewItemKind(title: string): ReviewItemKind | null {
  if (isReviewDecisionTaskTitle(title)) return "report";
  if (isVerificationDecisionTaskTitle(title)) return "verify";
  return null;
}

/** 步骤行上只留一句：有条目、空清单、文件还没写出来、已经点完，各一句。 */
export function inlineDecisionLine(
  kind: ReviewItemKind,
  state: "open" | "empty" | "missing" | "done",
): string {
  if (state === "done") return "都已决定，点旁边的按钮回到原来的对话继续。";
  if (state === "missing") {
    return kind === "verify"
      ? "待核实清单还没写出来，AI 改完稿才写。"
      : "审查报告还没写出来。";
  }
  if (kind === "verify") {
    return state === "empty"
      ? "没有待核实或存疑条目，勾上跳过。"
      : "接受＝核过原文，去掉「待核实」保留这句；拒绝删掉这句；修改按你写的改，核不了就写怎么降级。";
  }
  return state === "empty"
    ? "报告里没认出编号条目（R001 起），回对话让 AI 按格式补上编号。"
    : "接受按建议改，拒绝不改，修改按你写的改。";
}

/** 决定行：`决定：接受`，或 `决定：修改：把数字改回原文`。 */
export function parseVerdictLine(line: string): { verdict: ReviewVerdict; note: string } | null {
  const matched = line.trim().match(/^(?:[-*]\s+)?决定[：:]\s*(接受|拒绝|修改)(?:[：:]\s*(.*))?$/);
  if (!matched) return null;
  const verdict = matched[1] as ReviewVerdict;
  const note = (matched[2] ?? "").trim();
  return { verdict, note: verdict === "修改" ? note : "" };
}

function fieldValue(body: string, name: string): string {
  const matched = body.match(new RegExp(`${name}[：:]\\s*([^|｜]*)`));
  return matched?.[1]?.trim() ?? "";
}

/** 待核实行的裁决栏。空、待裁决、括号占位都算还没拍。 */
export function verifyVerdict(body: string): { verdict: ReviewVerdict | null; note: string } {
  const raw = fieldValue(body, "裁决");
  if (!raw || raw === "待裁决" || raw.startsWith("（") || raw.startsWith("(")) {
    return { verdict: null, note: "" };
  }
  if (raw === "确认" || raw === "接受") return { verdict: "接受", note: "" };
  if (raw === "删除该论断" || raw === "拒绝") return { verdict: "拒绝", note: "" };
  if (raw === "修改" || raw.startsWith("改正为")) {
    const note = raw.replace(/^改正为\s*/, "").trim();
    const basis = fieldValue(body, "依据");
    return { verdict: "修改", note: [note, basis].filter(Boolean).join("；") };
  }
  return { verdict: null, note: "" };
}

/** Agent 预留给人填的空「决定：」行（2026-10-24 HER 实证：每条末尾都留了一行）。不进条目正文，点选时就地替换。 */
const VERDICT_PLACEHOLDER = /^(?:[-*]\s+)?决定[：:]\s*$/;

function classifySectionHeading(rawHeading: string): { section: ReviewSeverity; title: string } | null {
  const cleaned = rawHeading
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*/g, "")
    .replace(/^\d+\s*[.、)]\s*/, "")
    .trim();
  if (!cleaned) return null;
  if (/严重|致命|阻塞|高优|critical|major|severe|blocker/i.test(cleaned)) {
    return { section: "severe", title: cleaned };
  }
  if (/一般|中等|普通|minor|moderate|general/i.test(cleaned)) {
    return { section: "general", title: cleaned };
  }
  if (/建议|可选|优化|润色|suggestion|polish|optional/i.test(cleaned)) {
    return { section: "suggestion", title: cleaned };
  }
  return null;
}

function extractItemCategory(body: string): string | undefined {
  const matched = body.match(/(?:^|[\s。；;，,|｜])类别[：:]\s*([^\s。；;，,|｜（(]+)/);
  const val = matched?.[1]?.trim();
  return val || undefined;
}

export function parseReviewItems(text: string, kind: ReviewItemKind): ReviewItem[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const items: ReviewItem[] = [];
  let current: {
    id: string;
    lines: string[];
    section?: ReviewSeverity;
    sectionTitle?: string;
  } | null = null;
  let activeSection: ReviewSeverity | undefined;
  let activeSectionTitle: string | undefined;

  const flush = () => {
    if (!current) return;
    const bodyLines: string[] = [];
    let verdict: ReviewVerdict | null = null;
    let note = "";
    for (const line of current.lines) {
      const parsed = parseVerdictLine(line);
      if (parsed) {
        verdict = parsed.verdict;
        note = parsed.note;
        continue;
      }
      if (VERDICT_PLACEHOLDER.test(line.trim())) continue;
      bodyLines.push(line);
    }
    const body = bodyLines.join("\n").trim();
    if (kind === "verify") {
      const fromField = verifyVerdict(body);
      if (!verdict) {
        verdict = fromField.verdict;
        note = fromField.note;
      }
    }
    const category = extractItemCategory(body);
    items.push({
      id: current.id,
      body,
      verdict,
      note,
      ...(current.section ? { section: current.section, sectionTitle: current.sectionTitle } : {}),
      ...(category ? { category } : {}),
    });
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const head = trimmed.match(ID_HEAD);
    if (head) {
      flush();
      current = {
        id: head[1],
        lines: [trimmed],
        section: activeSection,
        sectionTitle: activeSectionTitle,
      };
      continue;
    }
    // 报告小节标题（如 ## 一般问题、## 建议）结束上一条，不连带后面的「无」粘进上一条末尾
    if (/^#{1,6}\s/.test(trimmed)) {
      flush();
      const classified = classifySectionHeading(trimmed);
      if (classified) {
        activeSection = classified.section;
        activeSectionTitle = classified.title;
      } else if (/^#{2,3}\s/.test(trimmed)) {
        activeSection = undefined;
        activeSectionTitle = undefined;
      }
      continue;
    }
    if (current) current.lines.push(line);
  }
  flush();
  return items;
}

export function countReviewVerdicts(items: readonly ReviewItem[]): ReviewVerdictCounts {
  let open = 0;
  let accepted = 0;
  let modified = 0;
  let rejected = 0;
  for (const item of items) {
    if (item.verdict == null) open += 1;
    else if (item.verdict === "接受") accepted += 1;
    else if (item.verdict === "修改") modified += 1;
    else rejected += 1;
  }
  return {
    total: items.length,
    open,
    decided: items.length - open,
    accepted,
    modified,
    rejected,
  };
}

/** 生成全部条目的稳定拍板指纹：任一条增删、改判或修改说明变化都会产生不同指纹。 */
export function reviewVerdictsSignature(items: readonly ReviewItem[]): string {
  return items
    .map((item) => `${item.id}=${item.verdict ?? ""}:${item.verdict === "修改" ? item.note.trim() : ""}`)
    .join("\n");
}

/** 全部条目标记完成后，对照上次交回 Agent 的指纹判定当前态：
 * - `pending`：尚未交回过
 * - `handed`：已把这一版原样交回过，没有新改动
 * - `changed`：交回后用户又改判或改写了修改说明，需要按新决定再次交回 */
export function resolveDecisionHandoffState(
  signature: string,
  handedSignature: string | null | undefined,
): DecisionHandoffState {
  if (!handedSignature) return "pending";
  return handedSignature === signature ? "handed" : "changed";
}

function verdictLine(verdict: ReviewVerdict, note: string): string {
  const extra = verdict === "修改" ? note.trim() : "";
  return extra ? `决定：修改：${extra}` : `决定：${verdict}`;
}

/** 审查报告：在该条末尾写或替换一行「决定：」。 */
export function applyReportVerdict(
  text: string,
  id: string,
  verdict: ReviewVerdict,
  note = "",
): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const start = lines.findIndex((line) => line.trim().match(ID_HEAD)?.[1] === id);
  if (start < 0) return text;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (ID_HEAD.test(lines[i].trim()) || /^#{1,6}\s/.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start, end);
  // 条目之间的空行留着，否则写决定会把这一条和下一条粘在一起
  const trailing: string[] = [];
  while (block.length > 0 && block[block.length - 1].trim() === "") trailing.push(block.pop()!);
  const last = block[block.length - 1] ?? "";
  if (parseVerdictLine(last) || VERDICT_PLACEHOLDER.test(last.trim())) block[block.length - 1] = verdictLine(verdict, note);
  else block.push(verdictLine(verdict, note));
  const next = [...lines.slice(0, start), ...block, ...trailing, ...lines.slice(end)];
  return next.join("\n");
}

/** 审查报告：清除该条已写的「决定：」行，恢复为未决（用于撤销）。 */
export function clearReportVerdict(text: string, id: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const start = lines.findIndex((line) => line.trim().match(ID_HEAD)?.[1] === id);
  if (start < 0) return text;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (ID_HEAD.test(lines[i].trim()) || /^#{1,6}\s/.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start, end);
  const trailing: string[] = [];
  while (block.length > 0 && block[block.length - 1].trim() === "") trailing.push(block.pop()!);
  const last = block[block.length - 1] ?? "";
  if (parseVerdictLine(last)) block.pop();
  const next = [...lines.slice(0, start), ...block, ...trailing, ...lines.slice(end)];
  return next.join("\n");
}

function setPipeField(line: string, name: string, value: string): string {
  const pattern = new RegExp(`(${name}[：:])\\s*[^|｜]*?(\\s*[|｜])`);
  if (pattern.test(line)) {
    return line.replace(pattern, (_all, label: string, pipe: string) => `${label}${value}${pipe}`);
  }
  const tail = new RegExp(`(${name}[：:])\\s*[^|｜]*$`);
  if (tail.test(line)) {
    return line.replace(tail, (_all, label: string) => `${label}${value}`);
  }
  const trimmed = line.trimEnd();
  return `${trimmed}${trimmed.includes("|") ? " | " : trimmed.includes("｜") ? " ｜ " : " "}${name}：${value}`;
}

/** 待核实行：裁决写成确认 / 删除该论断 / 改正为…；修改说明进依据。 */
export function applyVerifyVerdict(
  text: string,
  id: string,
  verdict: ReviewVerdict,
  note = "",
): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const index = lines.findIndex((line) => line.trim().match(ID_HEAD)?.[1] === id);
  if (index < 0) return text;
  const correction = note.trim().replace(/^改正为\s*/, "");
  const ruling =
    verdict === "接受" ? "确认" : verdict === "拒绝" ? "删除该论断" : `改正为${correction}`;
  let line = setPipeField(lines[index], "裁决", ruling);
  if (verdict === "修改") line = setPipeField(line, "依据", correction);
  else if (/依据[：:]/.test(line)) line = setPipeField(line, "依据", "");
  lines[index] = line;
  return lines.join("\n");
}

/** 待核实行：恢复为「裁决：待裁决 | 依据：」（用于撤销）。 */
export function clearVerifyVerdict(text: string, id: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const index = lines.findIndex((line) => line.trim().match(ID_HEAD)?.[1] === id);
  if (index < 0) return text;
  let line = setPipeField(lines[index], "裁决", "待裁决");
  if (/依据[：:]/.test(line)) line = setPipeField(line, "依据", "");
  lines[index] = line;
  return lines.join("\n");
}

export function clearReviewVerdict(text: string, id: string, kind: ReviewItemKind): string {
  return kind === "verify" ? clearVerifyVerdict(text, id) : clearReportVerdict(text, id);
}

/** 条目自带的改法：审查报告的「建议改法： / 修改建议： / 建议：」、待核实清单的「建议：」。选「修改」时预填，
 *  输入框里灰字显示，→ 或 Tab 补全（2026-10-24 用户：建议应该预填好，向右补全）。没有返回空串。 */
export function itemSuggestion(item: ReviewItem, kind: ReviewItemKind): string {
  const raw =
    kind === "verify"
      ? (item.body.match(/[|｜]\s*建议[：:]\s*([^|｜]*)/)?.[1] ?? "")
      : (item.body.match(/(?:建议改法|修改建议|建议)[：:]\s*([\s\S]*)$/)?.[1] ?? "");
  return raw.replace(/\s+/g, " ").trim();
}

export function reviewItemSummary(item: ReviewItem, kind: ReviewItemKind): string {
  if (kind === "verify") {
    const place = fieldValue(item.body, "位置");
    const excerpt = fieldValue(item.body, "原文摘要");
    const source = fieldValue(item.body, "来源");
    return [place, excerpt, source].filter(Boolean).join(" · ") || item.body;
  }
  return item.body
    .replace(ID_HEAD, "")
    .replace(/\*\*/g, "") // 条目按纯文字显示，加粗记号留着就是一串星号
    .replace(/^\s*[.、:：|｜]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 展示用正文：审查报告在单独渲染「建议改法」块时去掉末尾重复的建议段；待核实与 reviewItemSummary 一致。 */
export function reviewItemDisplayBody(item: ReviewItem, kind: ReviewItemKind): string {
  const summary = reviewItemSummary(item, kind);
  if (kind === "verify") return summary;
  if (!itemSuggestion(item, kind)) return summary;
  const stripped = summary
    .replace(/(?:^|[\s。；;，,])(?:建议改法|修改建议|建议)[：:]\s*[\s\S]*$/, "")
    .trim();
  return stripped || summary;
}

/** 待核实条目按涉及的首个文件名分组（如 review-final.md / ms-check.jsonl / citation-check.md）。 */
export function reviewItemSourceTag(item: ReviewItem, kind: ReviewItemKind): string | null {
  const summary = reviewItemSummary(item, kind);
  for (const tok of tokenizeDecisionSummary(summary)) {
    if (tok.kind === "file") {
      const base = tok.path.split("/").pop() ?? tok.path;
      if (base) return base;
    }
  }
  return null;
}

/** 多词空格分词检索：编号、正文、修改说明、级别、类别全部纳入匹配。 */
export function reviewItemMatchesQuery(item: ReviewItem, kind: ReviewItemKind, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = [
    item.id,
    item.body,
    item.note,
    item.sectionTitle ?? "",
    item.section ? REVIEW_SEVERITY_LABEL[item.section] : "",
    item.category ?? "",
    itemSuggestion(item, kind),
  ]
    .join(" ")
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export interface DecisionLineJump {
  /** 界面展示文字：首处带路径（如 `manuscript/draft.md:166`），后续逗号行号只写 `212` */
  label: string;
  /** 起始行号（范围 `276–283` 取 276；无行号时为 undefined） */
  line?: number;
  /** 前置分隔符（如 `, `） */
  sep?: string;
}

export type DecisionSummaryToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | {
      kind: "file";
      raw: string;
      code: boolean;
      path: string;
      jumps: DecisionLineJump[];
    };

const FILE_EXT =
  "(?:md|qmd|rmd|tex|bib|json|jsonl|csv|tsv|txt|py|r|sh|pdf|docx|xlsx|pptx|yaml|yml|toml|csl|lua|html|svg|png|jpe?g|webp)";
const LINE_PART = "L?\\d+(?:\\s*[-–—]\\s*L?\\d+)?";
const LINE_TAIL = `(?:[:#]${LINE_PART}(?:(?:\\s*,\\s*|\\s*、\\s*)${LINE_PART})*)?`;
const FILE_REF_WHOLE = new RegExp(
  `^((?:[A-Za-z0-9_.\\-\\u4e00-\\u9fa5]+\\/)*[A-Za-z_\\u4e00-\\u9fa5][A-Za-z0-9_.\\-\\u4e00-\\u9fa5]*\\.${FILE_EXT})(${LINE_TAIL})$`,
  "i",
);
const PLAIN_FILE_REF = new RegExp(
  `((?:[A-Za-z0-9_.\\-\\u4e00-\\u9fa5]+\\/)*[A-Za-z_\\u4e00-\\u9fa5][A-Za-z0-9_.\\-\\u4e00-\\u9fa5]*\\.${FILE_EXT})(${LINE_TAIL})`,
  "gi",
);

function parseFileRef(raw: string, code: boolean): Extract<DecisionSummaryToken, { kind: "file" }> | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("://") || trimmed.startsWith("@")) return null;
  const matched = trimmed.match(FILE_REF_WHOLE);
  if (!matched) return null;
  const path = matched[1].replace(/^\.\//, "");
  const tail = matched[2] ?? "";
  if (!tail) {
    return { kind: "file", raw, code, path, jumps: [{ label: path }] };
  }
  const lead = tail[0];
  const rest = tail.slice(1);
  const jumps: DecisionLineJump[] = [];
  const segRe = /(\s*[,、]\s*)?(L?\d+(?:\s*[-–—]\s*L?\d+)?)/g;
  let seg: RegExpExecArray | null;
  while ((seg = segRe.exec(rest))) {
    const sep = seg[1];
    const spec = seg[2];
    const firstNum = Number(spec.match(/\d+/)?.[0]);
    const line = Number.isFinite(firstNum) && firstNum > 0 ? firstNum : undefined;
    if (jumps.length === 0) {
      jumps.push({ label: `${path}${lead}${spec}`, line });
    } else {
      jumps.push({ sep: sep || ", ", label: spec, line });
    }
  }
  return {
    kind: "file",
    raw,
    code,
    path,
    jumps: jumps.length > 0 ? jumps : [{ label: trimmed }],
  };
}

function tokenizePlainText(text: string): DecisionSummaryToken[] {
  if (!text) return [];
  const out: DecisionSummaryToken[] = [];
  let cursor = 0;
  PLAIN_FILE_REF.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_FILE_REF.exec(text))) {
    const start = match.index;
    const prev = start > 0 ? text[start - 1] : "";
    // 排除 URL 片段、引用键（@foo.md）或英文单词粘连
    if (prev && /[A-Za-z0-9@/\\:]/.test(prev)) continue;
    const parsed = parseFileRef(match[0], false);
    if (!parsed) continue;
    if (start > cursor) out.push({ kind: "text", text: text.slice(cursor, start) });
    out.push(parsed);
    cursor = start + match[0].length;
  }
  if (cursor < text.length) out.push({ kind: "text", text: text.slice(cursor) });
  return out;
}

/** 拆出条目摘要里的文件路径（含行号/多行号）与普通行内代码，供右侧抽屉点击定位。 */
export function tokenizeDecisionSummary(summary: string): DecisionSummaryToken[] {
  const out: DecisionSummaryToken[] = [];
  const codeSpan = /`([^`\n]+)`/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = codeSpan.exec(summary))) {
    if (match.index > cursor) {
      out.push(...tokenizePlainText(summary.slice(cursor, match.index)));
    }
    const inner = match[1];
    const fileToken = parseFileRef(inner, true);
    out.push(fileToken ?? { kind: "code", text: inner });
    cursor = match.index + match[0].length;
  }
  if (cursor < summary.length) {
    out.push(...tokenizePlainText(summary.slice(cursor)));
  }
  return out;
}

/** 收集全部条目提及的候选路径（保持首次出现顺序），裸文件名（如 `draft.md`）补试报告同目录候选。 */
export function decisionCandidatePaths(
  items: readonly ReviewItem[],
  kind: ReviewItemKind,
  target: string,
): { orderedRaws: string[]; candidatesByRaw: Map<string, string[]> } {
  const cleanTarget = target.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const slash = cleanTarget.lastIndexOf("/");
  const targetDir = slash > 0 ? cleanTarget.slice(0, slash) : "";
  const orderedRaws: string[] = [];
  const candidatesByRaw = new Map<string, string[]>();
  const addRaw = (raw: string) => {
    const norm = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!norm || candidatesByRaw.has(norm)) return;
    const candidates =
      !norm.includes("/") && targetDir ? [norm, `${targetDir}/${norm}`] : [norm];
    orderedRaws.push(norm);
    candidatesByRaw.set(norm, candidates);
  };
  for (const item of items) {
    for (const tok of tokenizeDecisionSummary(reviewItemSummary(item, kind))) {
      if (tok.kind === "file") addRaw(tok.path);
    }
  }
  if (cleanTarget) addRaw(cleanTarget);
  return { orderedRaws, candidatesByRaw };
}

/** 点完后接回这一步原来的对话，让 Agent 按决定继续，不打开评审页。
 *  决定写在工作区文件里，Agent 不顺手提交就挡「保存进项目」（2026-10-24 HER 润色：第二轮提交漏了 review-report.md）。
 *  待核实裁决在渲染之后才做（2026-10-24）：改完必须重渲、重出域稿、复核引用，否则交的是改之前的成稿；
 *  「确认」= 人对过原文，去掉标记，不是连标记一起留着。 */
export function continueAfterDecisionsPrompt(target: string, kind: ReviewItemKind): string {
  const file = target.trim();
  if (kind === "verify") {
    return `manuscript 里的待核实清单 ${file} 已经逐条写上裁决。写了确认的：人已确认保留当前写法，句中的 [待核实]、[待补实验] 标记删掉，缺的测量写成正文里的一句话，不只删标记（尚未补入全文 PDF 的仅摘要文献仍须保留句内 the abstract reports / abstract-only 等摘要级限定词，不得因确认而升级成全文实证；引文库元数据存疑项则维持 references.bib 现有条目不动）；写了删除该论断的：删掉对应句子（引用检查里的存疑条目删掉对应引用及只靠它撑的论断）；写了改正为的：按依据改，依据写明保留待核实的就留着标记。没写裁决的不要动。改完把稿件里实际剩余的 [待核实]、[待补实验] 与清单对一遍，用本步骤 run 脚本重渲 PDF 和 Word，重新生成 output/endnote.docx 与 output/zotero.docx（LaTeX 稿不生成这两份），再按 bib-check 复核一次、结论追加进 citation-check.md，changelog 记下按裁决改了哪些句。${file} 里的裁决是 Mesa 替人写进去的，随这一轮改动一起提交。然后继续这一步还没做完的事，不要停下来等我再点评审。`;
  }
  return `${file} 里每条都已经写了「决定：」。接受和要求修改的按报告改；拒绝的不改。改完逐条回对稿件：每条接受或修改的都要指得出改在哪一处，写进 changelog，指不出就是还没改。数字、因果、样本、结论范围的改动写入 changelog 的「科学改动」。${file} 里的决定是 Mesa 替人写进去的，随这一轮改动一起提交。改完继续这一步还没做完的事，不要停下来等我再点评审。`;
}
