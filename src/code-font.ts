import { useEffect } from "react";
import { MONO_FALLBACK_STACK, normalizeTerminalFontFamily, terminalFontStack } from "./terminal-font.ts";

/**
 * 代码字体与字号（设置 → 聊天，2026-12-24）：聊天代码块与工具输出、改动差异、文件预览编辑器共用一处。
 * 终端不归这里管（它有自己的字体与字号）。
 *
 * 字体落在根元素的 `--font-mono` 上，等宽文字全都跟着换；字号落在 `--ccode-code-fs`，不设时各处保持原来的
 * 相对大小。没调过 = 两个变量都不写，和改版前同一个样子。
 */

/** 「和终端一样」：用 terminalFontFamily 那一款 */
export const CODE_FONT_TERMINAL = "terminal";
/** 字号档（像素）；0 = 自动。与 settings.rs KNOWN_CODE_FONT_SIZES 同表（tests/code-font.test.ts 对账） */
export const CODE_FONT_SIZES = [0, 11, 12, 13, 14, 15, 16] as const;

export function normalizeCodeFontSize(v: unknown): number {
  return CODE_FONT_SIZES.find((n) => n === v) ?? 0;
}

/** 选中的族名 → font-family 栈；默认返回 null（不改） */
export function codeFontStack(family: string | null | undefined, terminalFamily?: string | null): string | null {
  const v = (family ?? "").trim();
  if (!v) return null;
  return terminalFontStack(normalizeTerminalFontFamily(v === CODE_FONT_TERMINAL ? terminalFamily : v), MONO_FALLBACK_STACK);
}

const EVENT = "ccode-code-font";

/** 把代码字体与字号画到根元素。主窗口与文件查看窗各自调用；没变化时不动 */
export function applyCodeFont(
  s: { codeFontFamily?: string | null; codeFontSize?: number | null; terminalFontFamily?: string | null },
  root: HTMLElement = document.documentElement,
): void {
  const stack = codeFontStack(s.codeFontFamily, s.terminalFontFamily) ?? "";
  const size = normalizeCodeFontSize(s.codeFontSize);
  const px = size ? `${size}px` : "";
  if (root.style.getPropertyValue("--font-mono") === stack && root.style.getPropertyValue("--ccode-code-fs") === px) return;
  if (stack) root.style.setProperty("--font-mono", stack);
  else root.style.removeProperty("--font-mono");
  if (px) root.style.setProperty("--ccode-code-fs", px);
  else root.style.removeProperty("--ccode-code-fs");
  globalThis.dispatchEvent?.(new Event(EVENT));
}

/** 编辑器用的字体栈；没选过返回空串，编辑器用自带的系统等宽 */
function editorFontFamily(): string {
  return document.documentElement.style.getPropertyValue("--font-mono");
}

interface CodeEditorLike {
  updateOptions(options: { fontFamily: string }): void;
}

/** 编辑器跟随代码字体：建好时套一次，设置里改了再套。字体文件可能晚到，到位后重量一次字宽，光标才对得上 */
export function followCodeFont(editor: CodeEditorLike, remeasure: () => void): () => void {
  let disposed = false;
  const sync = () => {
    const fontFamily = editorFontFamily();
    editor.updateOptions({ fontFamily });
    if (!fontFamily) return;
    void document.fonts?.load(`13px ${fontFamily}`).then(() => {
      if (!disposed) remeasure();
    }, () => {});
  };
  if (editorFontFamily()) sync();
  globalThis.addEventListener?.(EVENT, sync);
  return () => {
    disposed = true;
    globalThis.removeEventListener?.(EVENT, sync);
  };
}

export function useFollowCodeFont(editor: CodeEditorLike | null, remeasure: () => void): void {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => (editor ? followCodeFont(editor, remeasure) : undefined), [editor]);
}
