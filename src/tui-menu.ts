/**
 * 认屏幕上的 TUI 选择菜单（纯逻辑，读 xterm 可视区文本行）。
 *
 * 用在聊天层切模型 / 思考档之后：有的 CLI 收到命令会弹确认（「中途换模型会…，继续吗？」）或选择器，
 * 菜单藏在终端里，聊天层看起来像没反应（2026-10-17 用户：切换档位终端会让你确认）。
 * 只在发命令后的几秒窗口里扫（TerminalView 的 runTuiCommand 开窗），平时不扫——
 * 对话正文里出现「❯」开头的行不能被当成菜单。
 *
 * 判定：有一行以选中标记（❯ / ›；带序号时也认 >，CodeBuddy 的写法）开头，它所在的连续块里至少两项，最多九项，
 * 并且带序号 / 下方有按键提示 / 上方有边框三者之一；问句取上方那段说明的第一行。单独一行的输入提示块长为 1，不算。
 * 带序号的菜单里，没有序号的行：在第一项之前的是问句（Claude 审批「Do you want to proceed?」），在某项之后的是
 * 这一项折行的续行（Claude「Yes, and always allow access to / <很长的路径> from this project」），都不单算一项
 * （2026-10-18 聊天层第三期 PTY 实录，样本在 tests/tui-menu.test.ts）。
 */

import { sameClaudeAsk, type ClaudeAsk } from "./tui-ask.ts";
import type { ScreenCell } from "./screen-cells.ts";

export interface TuiMenu {
  /** 菜单上方那段说明的第一行（标题，如「Switch model?」） */
  question: string | null;
  /** 标题下面的说明（几行拼成一句）；没有为 null */
  detail: string | null;
  options: string[];
  selected: number;
  /** Claude 的提问表单（tui-ask.ts）：认得出时按表单答，question / options 只是它的摘要 */
  ask?: ClaudeAsk | null;
  /** 刚替用户按过键、终端还没换到新画面（卡片按钮先停用） */
  pending?: boolean;
  /** 屏上认出了计划模式的方案确认（plan-approval.ts screenPlan：标题与屏上读得到的方案），调用方附上 */
  plan?: { text: string | null } | null;
}

const BORDER = /^[─━═│┃╭╮╰╯▔▁]+$/;
// 虚线分隔（Claude 审批框把命令夹在两条 ╌ 之间）：不是菜单的上边界，跳过接着往上收说明
const DASHED = /^[╌┄┈╍┅┉]+$/;
// 选中标记：❯ / › 单用也算；> ▶ ● 只在后面紧跟序号时算（CodeBuddy「> 1.」、Kimi「▶ 1.」、Gemini「● 1.」——
// 这几个符号单独出现时是输入提示、标题或助手正文的行首）
const MARKED = /^\s*(?:[❯›]\s*(?:\d+[.)]\s*)?|[>▶●]\s*\d+[.)]\s*)(\S.*?)\s*$/;
const NUMBERED = /^\s*(?:[❯›>▶●]\s*)?\d+[.)]\s/;
// 正文行首就是 ● 的家（Windows 上的 Claude Code、Kimi）：回复以编号清单开头时第一行是「● 1. …」，和 Gemini 的选中项一个样，
// 下面的「  2. …」「  3. …」凑成一张三项的确认卡，点了会往输入框里按方向键、卡片一遍遍重画（2026-10-26 用户 Windows 截图）。
// 这两家的菜单不用 ●（Claude 用 ❯、Kimi 用 ▶），● 不算选中标记
const MARKED_NO_DOT = /^\s*(?:[❯›]\s*(?:\d+[.)]\s*)?|[>▶]\s*\d+[.)]\s*)(\S.*?)\s*$/;
const NUMBERED_NO_DOT = /^\s*(?:[❯›>▶]\s*)?\d+[.)]\s/;
const DOT_IS_BODY_LEAD = new Set(["claude-code", "kimi", "agy"]);
// Grok 的单选写法「2 (●) Yes, proceed」「3 (○) No, reject」：先改写成「❯ 2. …」「  3. …」再认。
// Windows 上 Grok 的选中点画成 •（2026-10-20 ConPTY 抓屏）。
// 1.0.89 起最后一项「always-approve」去掉了快捷键数字、写成「    (○) Yes, and don't ask again…」（2026-11-18 金丝雀抓屏）：
// 紧邻单选块出现时顺延补序号，免得漏掉选项
const RADIO = /^(\s*)(\d+)\s+\(([●•○◉◯])\)\s+(.*)$/;
const RADIO_BARE = /^(\s+)\(([●•○◉◯])\)\s+(.*)$/;
const RADIO_ON = new Set(["●", "•", "◉"]);
// 未选中的选项行：缩进 + 可选序号 + 文字；边框线、空行、工具输出续行（⎿）不算
const PLAIN = /^\s{1,8}(?:\d+[.)]\s*)?([^\s─━═│┃╭╮╰╯▔▁⎿].*?)\s*$/;

// 用户输入的回显：不是题目说明
const ECHO = /^[❯›>]\s/;
// 列表要点行（「· …」「- …」「• …」）：只能当说明，不能当标题
const LIST_ITEM = /^[·•‣◦▪*–-]\s/;
// 常见的发问开头（审批 / 切换确认 / 选择器标题）
const ASK = /^(?:Do you want|Would you like|Allow|Switch|Select|Choose|Are you sure|Apply|Proceed|Confirm)/i;

// 菜单下面的按键提示「Enter to confirm · Esc to cancel」也是缩进行，不能当成一项。
// 组合键开头的也是（Claude 方案确认「shift+tab to approve with this feedback」「ctrl+g to edit in Vim」，2026-10-26）：
// 原先被当成上一项的折行，选项读成「Tell Claude what to change shift+tab to approve…」
const KEY_HINT = /^\s*(?:(?:shift|ctrl|alt|option|cmd)\+\w+|Enter|Esc|Tab|Space|Press|↑|↓|←|→)\b.*\bto\b|·\s*Esc\b|↑\/↓\s*Navigate\b/i;

/**
 * 去掉方框的左右竖边和滚动条（Gemini 审批整个画在 ╭│╰ 框里、右边还有 █ 滚动条；Grok 审批左边一条 ┃），
 * 嵌套的框一层层剥；左边框换成空格，保留原来的缩进关系。
 */
function stripBox(line: string): string {
  let t = line.replace(/[\s█▐▌]+$/, "");
  for (let k = 0; k < 3; k++) {
    const next = t.replace(/\s*[│┃]$/, "").replace(/^(\s*)[│┃]/, "$1 ");
    if (next === t) break;
    t = next;
  }
  return t;
}

/** 剥边框并把单选行块改写成标准序号行（支持 Grok 1.0.89 无数字后缀单选项顺延编号） */
function unboxLines(raw: readonly string[]): string[] {
  const stripped = raw.map(stripBox);
  const radioAt = stripped.map((t) => {
    const m = RADIO.exec(t);
    if (m) return { indent: m[1], num: Number(m[2]), on: RADIO_ON.has(m[3]), text: m[4] };
    const b = RADIO_BARE.exec(t);
    if (b) return { indent: b[1], num: null as number | null, on: RADIO_ON.has(b[2]), text: b[3] };
    return null;
  });
  return stripped.map((t, i) => {
    const cur = radioAt[i];
    if (!cur) return t;
    if (cur.num !== null) return `${cur.indent}${cur.on ? "❯ " : "  "}${cur.num}. ${cur.text}`;
    // 无数字的单选行：只认紧邻另一条单选行（同块内）的，避免正文里孤立的「(○) xxx」误判
    let prev = i - 1;
    while (prev >= 0 && radioAt[prev] !== null) {
      if (radioAt[prev]!.num !== null) {
        const seq = radioAt[prev]!.num! + (i - prev);
        return `${cur.indent}${cur.on ? "❯ " : "  "}${seq}. ${cur.text}`;
      }
      prev--;
    }
    const hasNeighbor = (i > 0 && radioAt[i - 1] !== null) || (i + 1 < radioAt.length && radioAt[i + 1] !== null);
    if (!hasNeighbor) return t;
    const seq = i - prev;
    return `${cur.indent}${cur.on ? "❯ " : "  "}${seq}. ${cur.text}`;
  });
}

interface Marks {
  marked: RegExp;
  numbered: RegExp;
}

/** agent：这是哪家的屏（不传按各家通用的认法） */
export function parseTuiMenu(
  raw: readonly string[],
  cellsOf?: (row: number) => readonly ScreenCell[],
  agent?: string,
): TuiMenu | null {
  const marks: Marks =
    agent && DOT_IS_BODY_LEAD.has(agent)
      ? { marked: MARKED_NO_DOT, numbered: NUMBERED_NO_DOT }
      : { marked: MARKED, numbered: NUMBERED };
  const lines = unboxLines(raw);
  if (agent === "kimi") {
    const asked = kimiQuestion(lines);
    if (asked) return asked;
  }
  for (let i = 0; i < lines.length; i++) {
    const m = marks.marked.exec(lines[i]);
    // 「❯ /model xxx」是对话记录里回显的用户命令，不是菜单高亮
    if (!m || m[1].startsWith("/")) continue;
    const menu = menuAround(lines, i, marks, cellsOf);
    if (menu) return menu;
  }
  return cellsOf ? colorMarkedMenu(lines, marks, cellsOf) : null;
}

// Kimi 2.5 的提问面板（question 工具，2026-11-11 用户截图 2.5.2）。两条横线中间：
//   question / 题签「中心问题  Submit」（当前题靠底色）/ 「? 问句」（长了折行缩进）/ 空 /
//   「→ [1] A: …」（→ = 光标）+ 缩进的说明行 / 「  [2] …」… 最后一项「Other」/ 空 / 「↑↓ select  1-4 / ↵ choose  ←/→/tab switch  esc cancel」
// 选项不带 ❯、也不是「1.」写法，通用认法认不出，原先落成「终端在等你」通用卡。
// 选完切到「Submit」页：「Review your answer before submit / Q 问句 / → 答案 / Ready to submit your answers? /
// → [1] Submit / [2] Cancel / ↑↓ select  1/2 choose  ↵ confirm …」（同日第二张截图），问句取「?」结尾那行，Q / → 两行作说明
const KIMI_ASK_HEAD = /^\s*question\s*$/;
const KIMI_ASK_OPTION = /^\s*(→\s+)?\[(\d+)\]\s+(\S.*?)\s*$/;
const KIMI_ASK_HINT = /↵ (?:choose|confirm)\b/;

function kimiQuestion(lines: readonly string[]): TuiMenu | null {
  const hint = lines.findIndex((l) => KIMI_ASK_HINT.test(l));
  if (hint < 0) return null;
  let head = -1;
  for (let i = hint - 1; i >= 0; i--) {
    if (KIMI_ASK_HEAD.test(lines[i])) {
      head = i;
      break;
    }
  }
  if (head < 0) return null;
  const question: string[] = [];
  const context: string[] = [];
  const options: string[] = [];
  let selected = -1;
  let inQuestion = false;
  let tabs = false;
  for (let i = head + 1; i < hint; i++) {
    const t = lines[i].trim();
    const opt = KIMI_ASK_OPTION.exec(lines[i]);
    if (!t) {
      inQuestion = false;
    } else if (!tabs) {
      // 头行下第一行是题签（「中心问题  Submit」）
      tabs = true;
    } else if (opt) {
      if (Number(opt[2]) !== options.length + 1) return null;
      if (opt[1]) selected = options.length;
      options.push(opt[3]);
      inQuestion = false;
    } else if (/^\?\s/.test(t)) {
      question.push(t.replace(/^\?\s+/, ""));
      inQuestion = true;
    } else if (inQuestion) {
      question.push(t);
    } else if (options.length) {
      // 选项下面缩进的说明：接在这一项后面
      options[options.length - 1] += ` ${t}`;
    } else {
      context.push(t);
    }
  }
  if (!question.length) {
    // 确认页：「?」结尾那行是问句，「Q …」「→ …」是答过的题，标题行「Review your answer…」不要
    let q = context.length - 1;
    while (q >= 0 && !/[?？]$/.test(context[q])) q--;
    if (q < 0) return null;
    question.push(context[q]);
    context.splice(q, 1);
  }
  if (options.length < 2 || options.length > 9 || selected < 0) return null;
  // 折行接回：汉字前后不加空格
  const wide = /[\p{Script=Han}，。、；：？！（）「」]/u;
  const text = question.reduce((acc, l) => (wide.test(acc.slice(-1)) || wide.test(l.charAt(0)) ? acc + l : `${acc} ${l}`));
  const detail = context
    .filter((t) => !/^Review your answers? before submit$/i.test(t))
    .map((t) => t.replace(/^Q\s+/, "").replace(/^→\s+/, "→ "))
    .join(" ");
  return { question: text, detail: detail || null, options, selected };
}

const NUMBERED_ROW = /^(\s*)(\d+)[.)]\s+\S/;
// 只靠颜色标高亮的菜单下面那行按键提示（OpenCode「↑↓ select  enter submit  esc dismiss」）
const SELECT_HINT = /↑↓|\benter (?:submit|confirm|select)\b/i;

/**
 * 没有 ❯ 一类选中标记、只靠颜色标出当前项的编号菜单（OpenCode 的提问 / 方案确认：当前项序号是强调色，其余灰，
 * 2026-10-26 实测 1.19.3）。认法：从 1 起连号的几行（中间可夹说明行），下面紧跟按键提示，且恰好一行的序号颜色和其余不同；
 * 认出后把那一行改写成「❯ 1. …」交给通用认法。对话里的编号清单颜色一样、也没有按键提示，不会被认成菜单
 */
function colorMarkedMenu(
  lines: readonly string[],
  marks: Marks,
  cellsOf: (row: number) => readonly ScreenCell[],
): TuiMenu | null {
  for (let i = 0; i < lines.length; i++) {
    const first = NUMBERED_ROW.exec(lines[i]);
    if (!first || first[2] !== "1") continue;
    const indent = first[1].length;
    const rows = [i];
    let last = i;
    for (let k = i + 1; k < lines.length && k <= last + 3; k++) {
      const m = NUMBERED_ROW.exec(lines[k]);
      if (m && m[1].length === indent && Number(m[2]) === rows.length + 1) {
        rows.push(k);
        last = k;
      } else if (m || (lines[k].trim() && lines[k].length - lines[k].trimStart().length <= indent)) {
        break;
      }
    }
    if (rows.length < 2 || !lines.slice(last + 1, last + 5).some((l) => SELECT_HINT.test(l))) continue;
    const fgs = rows.map((r) => cellsOf(r)[indent]?.fg);
    if (fgs.some((f) => f === undefined) || new Set(fgs).size !== 2) continue;
    // 「没选中」的颜色：三项以上取多数；只有两项时看夹在中间的说明行（OpenCode 说明行与没选中的序号同一个灰）
    const counts = fgs.map((f) => fgs.filter((g) => g === f).length);
    let plain: string | null | undefined = counts.some((c) => c > 1) ? fgs[counts.indexOf(Math.max(...counts))] : undefined;
    if (plain === undefined) {
      const desc = [];
      for (let r = i + 1; r < last; r++) if (!rows.includes(r) && lines[r].trim()) desc.push(r);
      const lead = desc.map((r) => cellsOf(r)[lines[r].length - lines[r].trimStart().length]?.fg);
      if (!lead.length || new Set(lead).size !== 1 || !fgs.includes(lead[0])) continue;
      plain = lead[0];
    }
    const odd = fgs.filter((f) => f !== plain);
    if (odd.length !== 1) continue;
    const pick = rows[fgs.indexOf(odd[0])];
    const marked = lines.map((l, r) => (r === pick ? `${" ".repeat(Math.max(0, indent - 2))}❯ ${l.trimStart()}` : l));
    return menuAround(marked, pick, marks, cellsOf);
  }
  return null;
}

/** 第 row 行第一个字的字色（没有字色信息时为 undefined） */
function leadFg(
  lines: readonly string[],
  row: number,
  cellsOf: (row: number) => readonly ScreenCell[],
): string | null | undefined {
  const col = lines[row].search(/[^\s❯›]/);
  return col < 0 ? undefined : cellsOf(row)[col]?.fg;
}

/**
 * Kimi 选择器（/permission、/settings…）每一项下面跟一行说明，和选项同一缩进，光看文字分不出来；
 * 说明用的是和上方按键提示「↑↓ navigate · Enter select · Esc cancel」同一个灰（textMuted），选项不是。
 * 返回该当说明处理的行号（2026-10-22 用户：/permission 在聊天层成了六个按钮，选「Ask When Needed」实际落到「Never Ask」）
 */
function descriptionRows(
  lines: readonly string[],
  start: number,
  end: number,
  markIdx: number,
  cellsOf: ((row: number) => readonly ScreenCell[]) | undefined,
): Set<number> {
  const rows = new Set<number>();
  if (!cellsOf) return rows;
  let hint = -1;
  for (let i = start - 1; i >= Math.max(0, start - 3); i--) {
    if (KEY_HINT.test(lines[i])) {
      hint = i;
      break;
    }
  }
  if (hint < 0) return rows;
  const muted = leadFg(lines, hint, cellsOf);
  if (!muted || leadFg(lines, markIdx, cellsOf) === muted) return rows;
  for (let i = start; i <= end; i++) {
    if (i !== markIdx && leadFg(lines, i, cellsOf) === muted) rows.add(i);
  }
  return rows;
}

function menuAround(
  lines: readonly string[],
  markIdx: number,
  { marked: MARKED, numbered: NUMBERED }: Marks,
  cellsOf?: (row: number) => readonly ScreenCell[],
): TuiMenu | null {
  // 带序号的菜单里，序号行与缩进更深的折行不限缩进（Codex 0.167 /permissions 的说明折到第 33 列、完全访问确认整块缩进 26 格，
  // 原先只认缩进 1–8 格，块在折行处断开、整张菜单认不出，2026-11-11）
  const numbered = NUMBERED.test(lines[markIdx]);
  const deep = (line: string) => numbered && (NUMBERED.test(line) || /^\s{9,}[^\s─━═│┃╭╮╰╯▔▁⎿]/.test(line));
  const isOption = (line: string) => !KEY_HINT.test(line) && (MARKED.test(line) || PLAIN.test(line) || deep(line));
  let start = markIdx;
  while (start > 0 && isOption(lines[start - 1]) && !MARKED.test(lines[start - 1])) start--;
  let end = markIdx;
  while (end + 1 < lines.length && isOption(lines[end + 1]) && !MARKED.test(lines[end + 1])) end++;
  const textOf = (line: string) => (MARKED.exec(line) ?? PLAIN.exec(line))?.[1] ?? line.trim().replace(/^\d+[.)]\s+/, "");
  const indent = (line: string) => line.length - line.trimStart().length;
  // 带序号的菜单：只有带序号的行是选项；第一项之前的无序号行归问句，某项之后、缩进到选项文字那一列的无序号行
  // 是那一项的折行；缩进更浅的（Qwen「⠏ Waiting for user confirmation...」）说明菜单到此为止
  const lead: string[] = [];
  const options: string[] = [];
  let selected = -1;
  let textCol = 0;
  const described = numbered ? new Set<number>() : descriptionRows(lines, start, end, markIdx, cellsOf);
  for (let i = start; i <= end; i++) {
    const line = lines[i];
    if (described.has(i)) continue;
    if (!numbered || NUMBERED.test(line)) {
      if (i === markIdx) selected = options.length;
      const text = textOf(line);
      options.push(text);
      textCol = line.indexOf(text);
    } else if (options.length === 0) {
      lead.push(textOf(line));
    } else if (indent(line) >= textCol - 1) {
      options[options.length - 1] += ` ${textOf(line)}`;
    } else {
      end = i - 1;
      break;
    }
  }
  if (options.length < 2 || options.length > 9 || selected < 0) return null;
  // 上下紧贴两条横线、没有序号：是输入框里的多行草稿（Claude 输入框就是「─── / ❯ 首行 / 缩进续行 / ───」），
  // 不是菜单。真菜单上方总有一行问句或标题，不会被横线上下夹住（2026-10-25 用户截图：开场的长指令留在输入框里，
  // 折行被认成五个选项）
  const isRule = (row: number) => row >= 0 && row < lines.length && BORDER.test(lines[row].trim());
  if (!numbered && isRule(start - 1) && isRule(end + 1)) return null;
  // 菜单上方的说明：有边框圈住时收到边框为止（最多 8 行，跳过虚线）。
  // Claude Code 2.1.292 实录：「▔▔▔ / Switch model? / Your next response will be slower… / ❯ 1. Yes…」；
  // 审批框：「─── / Bash command / Tip: … / 写一个探针文件 / ╌╌╌ / echo mesa > x / ╌╌╌ / Do you want to proceed? / ❯ 1. Yes…」
  // 往上碰到「╰──╯」是框里套的小框（Gemini 把命令另框一层），框里的内容照收，直到它的「╭──╮」
  const upper: string[] = [];
  let bordered = false;
  let inner = 0;
  for (let i = start - 1; i >= 0 && upper.length < 8; i--) {
    const t = lines[i].trim();
    if (/^╰[─━]*╯$/.test(t)) {
      inner++;
      continue;
    }
    if (inner > 0 && /^╭[─━]*╮$/.test(t)) {
      inner--;
      continue;
    }
    if (BORDER.test(t)) {
      bordered = true;
      break;
    }
    if (t && !DASHED.test(t)) upper.unshift(t);
  }
  // 真菜单至少有一样「菜单的样子」：带序号的选项 / 下方按键提示 / 上方边框。
  // 只凭「❯ 一行 + 缩进续行」会把对话记录里的多行提问认成菜单（Claude 回显多行输入就是这个形状）
  const hinted = lines.slice(end + 1, end + 4).some((line) => KEY_HINT.test(line));
  if (!numbered && !hinted && !bordered) return null;
  // 没有边框圈住（Codex、Qwen 都是裸排的）：一路往上收会收进对话记录。只要紧贴选项的那几行——
  // 选项块里第一项之前的行取最近 4 行（Qwen 整屏都缩进两格，块会一直连到对话记录）；没有就取上方紧贴的一组缩进行，
  // 组内允许单个空行，碰到连着两个空行、顶格的行或边框就停。
  // Codex 0.163 审批实录：「• Running… / 空 / 空 / Would you like to run the following command? / 空 / Environment: local /
  // 空 / Reason: … / 空 / $ echo … / 空 / 空 / › 1. Yes, proceed (y)」
  let context = bordered ? [...upper, ...lead] : lead.slice(-4);
  if (!bordered && lead.length === 0) {
    let i = start - 1;
    while (i >= 0 && !lines[i].trim()) i--;
    let blanks = 0;
    for (; i >= 0 && context.length < 6; i--) {
      const raw = lines[i];
      const t = raw.trim();
      if (!t) {
        if (++blanks >= 2) break;
        continue;
      }
      if (!/^\s/.test(raw) || BORDER.test(t)) break;
      blanks = 0;
      if (!DASHED.test(t)) context.unshift(t);
    }
  }
  // 「Tip: …」是 CLI 的推广提示，「❯ / › / > 开头」是用户输入的回显，纯方向键提示（Grok「→ narrow scope」「← → narrow scope」）都不是这道题的说明
  context = context.filter(
    (t) =>
      !/^Tip:/i.test(t) &&
      !ECHO.test(t) &&
      !/^[←→↑↓]+(?:\s+[←→↑↓]+)*\s+(?:narrow|expand|switch|toggle|cycle|move|navigate|select)\b/i.test(t),
  );
  // 问句：离选项最近的「常见发问开头」行，再认问号结尾的最后一行，都没有取第一行。
  // Codex 的「Reason: …」是模型写的理由，也可能以问号结尾，所以发问开头优先；
  // CodeBuddy 框顶是标题「Confirm」、贴着选项的才是问句「Are you sure you want to do this?」，所以取最近的
  const lastIndex = (test: (t: string) => boolean) => {
    for (let k = context.length - 1; k >= 0; k--) if (test(context[k])) return k;
    return -1;
  };
  let q = lastIndex((t) => ASK.test(t));
  if (q < 0) q = lastIndex((t) => /[?？]$/.test(t));
  // 都没有时取第一行，但要点行不当标题：Claude /auto-mode-setup 的确认页上方是一长串「· …」草稿要点，标题早滚出屏，
  // 原先第一条要点成了卡片标题（2026-12-04 用户截图）；全是要点就不给问句，调用方用通用标题、要点进说明
  if (q < 0) q = context.findIndex((t) => !LIST_ITEM.test(t));
  // 问句行首的装饰符号（Kimi「▶ Run this command?」）去掉
  const question = q < 0 ? null : (context[q]?.replace(/^[▶◆✦•●?]\s+/, "") ?? null);
  const rest = q < 0 ? context : [...context.slice(0, q), ...context.slice(q + 1)];
  const detail = rest.length ? rest.join(" ") : null;
  return { question, detail, options, selected };
}

/** 替人选菜单一项时的附加动作：text = 把字打进那一行再回车（方案确认的「接着改方案」），openFirst = 先回车打开输入行
 *  （Kimi「Revise」），onDone = 键真按下去了（读屏核对过高亮）才调 */
export interface MenuAnswer {
  text?: string;
  openFirst?: boolean;
  onDone?: () => void;
}

/** 只挪高亮、不回车：认准了再按（menuReadyToConfirm） */
export function menuMoveKeys(menu: TuiMenu, target: number): string[] {
  const delta = target - menu.selected;
  const arrow = delta > 0 ? "\x1b[B" : "\x1b[A";
  return Array.from({ length: Math.abs(delta) }, () => arrow);
}

/**
 * 挪完高亮之后再读一遍屏：还是同一个菜单、高亮正停在要选的那一项上，才按回车（2026-10-22，docs/design-chat-fidelity.md
 * 规则二「替人按键只在认准时做」）。读屏把说明行算成选项、CLI 改版换了画法时，方向键挪的格数会对不上——
 * 原先照算好的格数直接回车，会选中另一项（Kimi /permission 实例）；现在对不上就不按，卡片按屏上的新样子重画，人再点一次
 */
export function menuReadyToConfirm(before: TuiMenu, target: number, now: TuiMenu | null): boolean {
  if (!now || now.ask || before.ask) return false;
  if (now.options.join("\n") !== before.options.join("\n")) return false;
  return now.selected === target;
}

/**
 * Kimi 2.5 的思考档选择器（/effort 不带参数，2026-11-11 实测 2.5.3）：标题「Select thinking effort」下面一行横排，
 * 当前高亮的那一档带方括号——「[ On ]    Off」「low  [ medium ]  high」。←→ 挪，Alt+S 只改本段、回车存成默认
 */
export function parseKimiEffortPicker(lines: readonly string[]): { options: string[]; selected: number } | null {
  let head = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === "Select thinking effort") {
      head = i;
      break;
    }
  }
  if (head < 0) return null;
  for (let i = head + 1; i < Math.min(lines.length, head + 6); i++) {
    const t = lines[i].trim();
    if (!/^(?:\[\s*[^\]\s]+\s*\]|[^\s[\]]+)(?:\s+(?:\[\s*[^\]\s]+\s*\]|[^\s[\]]+))+$/.test(t)) continue;
    const tokens = t.match(/\[\s*[^\]\s]+\s*\]|[^\s[\]]+/g) ?? [];
    const selected = tokens.findIndex((x) => x.startsWith("["));
    // 标题下面先是按键提示、Note 两行（都是不带方括号的词）：跳过，找带方括号的那一行
    if (selected < 0) continue;
    if (tokens.length < 2 || tokens.filter((x) => x.startsWith("[")).length !== 1) return null;
    return { options: tokens.map((x) => x.replace(/[[\]\s]/g, "")), selected };
  }
  return null;
}

/**
 * 期待中的选择器（会话内换权限，switch-strategy inSessionPermissionSwitch）：屏上这张菜单的项数与登记的原文一样多、
 * 每个原文恰好对上一项（项文字就是原文，或原文后面跟空白 / 括号 / ←——「(current)」「← current」、同一行的说明），
 * 才返回 pick 那一项的序号；否则 null（不按任何键，卡片交给人点）。不做包含匹配：「Ask When Needed」与「Always Ask」都含 Ask
 */
export function pickerTargetIndex(menu: TuiMenu, options: readonly string[], pick: string): number | null {
  if (menu.ask || menu.options.length !== options.length) return null;
  const hits = options.map((label) =>
    menu.options
      .map((o, i) => ({ o: o.trim(), i }))
      .filter(({ o }) => o === label || (o.startsWith(label) && /^[\s(←]/.test(o.slice(label.length))))
      .map(({ i }) => i),
  );
  if (hits.some((h) => h.length !== 1)) return null;
  if (new Set(hits.map((h) => h[0])).size !== options.length) return null;
  const at = options.indexOf(pick);
  return at < 0 ? null : hits[at][0];
}

/** 菜单的每一项都出现在 text 里：多半是用户刚发的编号清单的回显，不是 CLI 在问。
 *  终端窄时回显的长行被截断、行尾补「…」（2026-10-21 用户 Grok：「…和当前时…」认不出，七步清单被当成审批卡），去掉再比 */
export function menuEchoesText(menu: TuiMenu, text: string): boolean {
  const squash = (v: string) => v.replace(/\s+/g, "");
  const said = squash(text);
  return (
    said.length > 0 &&
    menu.options.every((o) => {
      const opt = squash(o).replace(/(?:…|\.{3})+$/, "");
      return opt.length > 0 && said.includes(opt);
    })
  );
}

export function sameTuiMenu(a: TuiMenu | null, b: TuiMenu | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.question === b.question &&
    a.detail === b.detail &&
    a.selected === b.selected &&
    a.options.join("\n") === b.options.join("\n") &&
    Boolean(a.pending) === Boolean(b.pending) &&
    Boolean(a.plan) === Boolean(b.plan) &&
    (a.plan?.text ?? null) === (b.plan?.text ?? null) &&
    sameClaudeAsk(a.ask, b.ask)
  );
}
