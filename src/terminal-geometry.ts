/**
 * 终端启动前的布局决策，以及进程起来之后谁可以改行列。
 * 像素差不换算成行数：spawn 只用布局提交之后 fit 到的格子。
 */

export type PromptInjectMode = "positional" | "flag" | "unsupported" | "none";

/**
 * 测量前要不要改启动栏。resume 永远不改（意见不在高级栏）。
 * unsupported + 非 resume + prompt 非空：保持调用方当前的展开态。
 * 其余非 resume 且 prompt 非空：收起栏并关掉高级选项。
 * prompt 为空、或 mode 为 none（shell / 回落 shell / 自定义 Runtime）：不改。
 */
export function launchChromeBeforeMeasure(input: {
  resume: boolean;
  prompt: string;
  promptInject: PromptInjectMode;
}): { kind: "keep" } | { kind: "collapse" } {
  if (input.resume || !input.prompt.trim()) return { kind: "keep" };
  if (input.promptInject === "none" || input.promptInject === "unsupported") {
    return { kind: "keep" };
  }
  return { kind: "collapse" };
}

/** null = 没量到。任何会重放画面的 spawn 都不许把 null 交给 pty_spawn。 */
export function allowSpawn(
  size: { cols: number; rows: number } | null,
): size is { cols: number; rows: number } {
  return size != null;
}

export type ResizeLatch =
  | { kind: "unset" }
  | { kind: "frozen" }
  | { kind: "measured"; cols: number; rows: number };
