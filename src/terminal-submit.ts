/**
 * 终端里敲的键：这次回车是不是「发出一句话」（tests/terminal-submit.test.ts）。
 *
 * 发出一句话之前要留回退快照（use-turn-checkpoints.ts）。终端里的回车还用来选菜单、跑斜杠命令、确认空行，
 * 这些不留。拿不准的算「发出」：多留的那份按时间对不上任何一句提问，不会被用到；漏留才是真缺。
 */

export interface TypedLine {
  /** 上一次回车之后写过字、粘贴过，或翻出过历史 */
  content: boolean;
  /** 以 / 或 ! 开头：CLI 自己的命令 */
  command: boolean;
  /** 带 @：补全列表开着时第一次回车是选中文件，第二次才发出 */
  mention: boolean;
}

export const EMPTY_LINE: TypedLine = { content: false, command: false, mention: false };

const PASTE = /\x1b\[200~([\s\S]*?)(?:\x1b\[201~|$)/g;
/** ↑ / ↓、Ctrl+P / Ctrl+N / Ctrl+R：翻历史（菜单开着时是移动选项） */
const RECALL = /\x1b(?:\[|O)[AB]|[\x0e\x10\x12]/;
/** Esc、Ctrl+C、Ctrl+U：清掉这一行 */
const CLEAR = /^(?:\x1b|\x1b\[27u|\x03|\x15)$/;
const CONTROL = /\x1b\[[0-9;:<>?]*[ -/]*[@-~]|\x1bO.|\x1b[\s\S]?|[\x00-\x1f\x7f]/g;

function typed(line: TypedLine, text: string): TypedLine {
  const said = text.trim();
  if (!said) return line;
  return {
    content: true,
    command: line.content ? line.command : /^[/!]/.test(said),
    mention: line.mention || said.includes("@"),
  };
}

/** 记一次写进终端的键；submitted = 这次把一句话发出去了 */
export function noteTerminalInput(
  line: TypedLine,
  data: string,
  opts: { enter: string; menuOpen: boolean },
): { line: TypedLine; submitted: boolean } {
  if (CLEAR.test(data)) return { line: EMPTY_LINE, submitted: false };
  let next = line;
  // 粘贴里的换行不是回车
  const keys = data.replace(PASTE, (_, body: string) => {
    next = typed(next, body);
    return "";
  });
  // Esc+回车、Ctrl+J 是换行，不是发出
  const enterAt = keys.includes(opts.enter) ? keys.indexOf(opts.enter) : keys.replace(/\x1b\r/g, "  ").indexOf("\r");
  const before = enterAt >= 0 ? keys.slice(0, enterAt) : keys;
  if (RECALL.test(before) && !opts.menuOpen) next = { ...next, content: true };
  next = typed(next, before.replace(CONTROL, ""));
  if (enterAt < 0) return { line: next, submitted: false };
  if (opts.menuOpen) return { line: EMPTY_LINE, submitted: false };
  return {
    line: next.mention && !next.command ? { content: true, command: false, mention: false } : EMPTY_LINE,
    submitted: next.content && !next.command,
  };
}
