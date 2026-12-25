/**
 * 一个对话标签的回退快照：每句话发出前拍一份，之后能从那句退回去（turn-checkpoints.ts 管配对，后端 turn_checkpoints.rs 管存取）。
 * 两条来路：经 Mesa 发的（聊天输入框、终端启动面板、「问 AI」）发之前拍；在终端里直接打字的，按回车那一刻拍。
 */
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { EMPTY_LINE, noteTerminalInput } from "./terminal-submit";
import {
  checkpointSessionKey,
  countCheckpointUserTurns,
  isUsablePreSendCheckpoint,
  mergeCheckpoints,
  PRE_SEND_SNAPSHOT_BUDGET_MS,
  shouldCaptureCheckpointForPrompt,
  type CheckpointCaptureMode,
  type CheckpointEntry,
} from "./turn-checkpoints";
import type { ChatMessageDto } from "./types";

/** 在终端里打字发出的那份的名字：原话在 CLI 手里，配上提问之前先这么叫 */
const TYPED_LABEL = "在终端里发出的一句";

export function useTurnCheckpoints(opts: {
  tabId: string;
  sessionId: string | null;
  conv: readonly ChatMessageDto[];
  /** 只讨论的对话不改文件，不拍 */
  readOnly: boolean;
  cwd: () => string | undefined;
  /** 终端里现在能不能靠回车发出一句话：不是 Agent 的终端、这一轮还开着时不行 */
  canType: () => boolean;
  /** 屏上有菜单在等选 */
  menuOpen: () => boolean;
  enter: string;
}) {
  const { tabId, sessionId } = opts;
  const [checkpoints, setCheckpoints] = useState<CheckpointEntry[]>([]);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const turnCountRef = useRef(0);
  turnCountRef.current = countCheckpointUserTurns(opts.conv);
  const lineRef = useRef(EMPTY_LINE);

  useEffect(() => {
    const key = checkpointSessionKey({ sessionId, tabId });
    if (!key) return;
    let stale = false;
    void invoke<CheckpointEntry[]>("checkpoint_list", { sessionKey: key })
      .then((list) => {
        if (!stale && Array.isArray(list)) setCheckpoints((prev) => mergeCheckpoints(prev, list));
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [sessionId, tabId]);

  /** 在 900 毫秒内拍好才算数；超时放行，迟到的作废（R03） */
  async function capture(
    promptText: string,
    turnIndex: number,
    captureMode: CheckpointCaptureMode = "native_pre_send",
  ): Promise<void> {
    const now = optsRef.current;
    if (now.readOnly) return;
    const dir = now.cwd()?.trim();
    if (!dir || !shouldCaptureCheckpointForPrompt(promptText)) return;
    const key = checkpointSessionKey({ sessionId: now.sessionId, tabId: now.tabId });
    if (!key) return;
    let timedOut = false;
    const task = invoke<CheckpointEntry>("checkpoint_capture", {
      sessionKey: key,
      turnIndex,
      label: promptText,
      cwd: dir,
      budgetMs: PRE_SEND_SNAPSHOT_BUDGET_MS,
      captureMode,
    })
      .then((entry) => {
        if (!timedOut && entry && isUsablePreSendCheckpoint(entry)) {
          setCheckpoints((prev) => mergeCheckpoints(prev, [entry]));
        }
      })
      .catch(() => undefined);
    await Promise.race([
      task,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve();
        }, PRE_SEND_SNAPSHOT_BUDGET_MS + 50),
      ),
    ]);
  }

  /** 写进终端的键都从这里过一遍；认出「发出一句话」就拍一份，不拦这次回车 */
  function noteInput(data: string) {
    const now = optsRef.current;
    const noted = noteTerminalInput(lineRef.current, data, { enter: now.enter, menuOpen: now.menuOpen() });
    lineRef.current = noted.line;
    if (noted.submitted && now.canType()) void capture(TYPED_LABEL, turnCountRef.current, "terminal_typed");
  }
  const noteInputRef = useRef(noteInput);
  noteInputRef.current = noteInput;

  return { checkpoints, turnCountRef, capture, noteInputRef };
}
