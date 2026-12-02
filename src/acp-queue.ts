//! 全十家原生模式（ACP 七家 + Claude / Codex / OpenCode 原生）的 Mesa 侧发送队列纯逻辑
//! （tests/acp-queue.test.ts）。
//!
//! 回合未结束时发出的话暂存在 Mesa 队列里，气泡画在对话流最底（不混进正在流式输出的当前轮记录），
//! 发出前支持原地编辑、撤回与「立即发送」（先停本轮再立刻发出）；支持中途 steer 的 Claude / Codex / OpenCode 原生
//! 还可在气泡上点「插进这一轮」不打断当前轮直接交给 CLI。

import { docPathFromLine, imagePathFromLine, labeledImageFromLine } from "./chat-image.ts";
import { splitImageGenDirective } from "./chat-image-gen.ts";

/** 当前实时通道是否启用 Mesa 侧可编辑 / 可撤回排队队列 */
export function supportsMesaQueue(
  snap: { kind?: string | null; connection?: string | null; canSend?: boolean } | null | undefined,
  nativeMode: boolean,
): boolean {
  if (!snap || snap.connection !== "connected") return false;
  if (snap.kind === "acp" || snap.kind === "claude-native") return true;
  if ((snap.kind === "codex" || snap.kind === "opencode") && nativeMode && snap.canSend !== false) {
    return true;
  }
  return false;
}

/** 该队列通道是否支持「插进这一轮」（不打断当前轮，直接把排队消息发给 CLI 下一步并入） */
export function supportsMesaQueueSteer(
  snap: { kind?: string | null; connection?: string | null; canSend?: boolean } | null | undefined,
  nativeMode: boolean,
): boolean {
  if (!supportsMesaQueue(snap, nativeMode)) return false;
  return snap?.kind === "claude-native" || snap?.kind === "codex" || snap?.kind === "opencode";
}

export interface AcpQueueItem {
  id: string;
  text: string;
  createdAt: number;
}

export interface AcpQueueState {
  items: AcpQueueItem[];
  /** 暂停自动出队：用户点了普通「停止」、上一轮失败、通道断开或切模式重开时置为 true，防止不经确认接着发 */
  paused: boolean;
  /** 点了「立即发送」正等当前轮 session/cancel 回包后立刻发出的那条 id */
  sendingNowId: string | null;
  /** 正在气泡内原地编辑的那条 id：若它是队首且本轮正好结束，先暂缓自动发出，保存或取消后再定 */
  editingId: string | null;
}

export type AcpTurnEndStatus = "completed" | "cancelled" | "failed";

export function emptyAcpQueue(): AcpQueueState {
  return {
    items: [],
    paused: false,
    sendingNowId: null,
    editingId: null,
  };
}

let seqCounter = 0;
export function nextAcpQueueId(now = Date.now()): string {
  seqCounter += 1;
  return `acp-q-${now}-${seqCounter}`;
}

/** 回合进行中入队；空队重新入队时清掉残留暂停标 */
export function enqueueAcpPrompt(
  state: AcpQueueState,
  text: string,
  now = Date.now(),
  id = nextAcpQueueId(now),
): AcpQueueState {
  const trimmed = text.trim();
  if (!trimmed) return state;
  const item: AcpQueueItem = { id, text: trimmed, createdAt: now };
  return {
    ...state,
    items: [...state.items, item],
    paused: state.items.length === 0 ? false : state.paused,
  };
}

/** 撤回：直接从队列移除；若删的是正在「立即发送」或编辑的那条，一并清状态，队空时复位 */
export function withdrawAcpPrompt(state: AcpQueueState, id: string): AcpQueueState {
  const items = state.items.filter((item) => item.id !== id);
  if (items.length === state.items.length) return state;
  if (items.length === 0) return emptyAcpQueue();
  return {
    ...state,
    items,
    sendingNowId: state.sendingNowId === id ? null : state.sendingNowId,
    editingId: state.editingId === id ? null : state.editingId,
  };
}

/** 进入原地编辑：正在「立即发送」等待打断的那条不进编辑 */
export function startEditAcpPrompt(state: AcpQueueState, id: string): AcpQueueState {
  if (state.sendingNowId === id) return state;
  if (!state.items.some((item) => item.id === id)) return state;
  return { ...state, editingId: id };
}

/**
 * 取消原地编辑：若编辑期间上一轮已经结束（turnOpen = false）且这条正排在队首，
 * 取消后置 paused = true，不因误按 Esc 突然把没改完的话发出去
 */
export function cancelEditAcpPrompt(state: AcpQueueState, turnOpen: boolean): AcpQueueState {
  if (!state.editingId) return state;
  const holdAfterIdle = !turnOpen && state.items[0]?.id === state.editingId;
  return {
    ...state,
    editingId: null,
    paused: holdAfterIdle ? true : state.paused,
  };
}

/** 保存原地编辑后的完整 payload（空串不覆盖） */
export function commitEditAcpPrompt(
  state: AcpQueueState,
  id: string,
  nextText: string,
): AcpQueueState {
  const trimmed = nextText.trim();
  if (!trimmed) return state;
  let changed = false;
  const items = state.items.map((item) => {
    if (item.id !== id) return item;
    changed = true;
    return { ...item, text: trimmed };
  });
  if (!changed) return state;
  return {
    ...state,
    items,
    editingId: state.editingId === id ? null : state.editingId,
  };
}

/** 标记「立即发送」（等待当前轮 cancel 完后立刻发这一条） */
export function requestSendNowAcpPrompt(state: AcpQueueState, id: string): AcpQueueState {
  if (!state.items.some((item) => item.id === id)) return state;
  return {
    ...state,
    paused: false,
    sendingNowId: id,
    editingId: state.editingId === id ? null : state.editingId,
  };
}

/** 取消「立即发送」等待标（cancel 请求失败或超时兜底） */
export function clearSendingNowAcpPrompt(state: AcpQueueState): AcpQueueState {
  if (!state.sendingNowId) return state;
  return { ...state, sendingNowId: null };
}

/** 暂停自动出队（断连、退出、切模式、重启等）：消息原样保留在队里，不丢失 */
export function pauseAcpQueue(state: AcpQueueState): AcpQueueState {
  if (state.items.length === 0) return emptyAcpQueue();
  return {
    ...state,
    paused: true,
    sendingNowId: null,
  };
}

/** 空闲态 / 暂停态下手动立刻发出指定一条（同时解除 paused，让排在后面的条恢复自动出队） */
export function popAcpPromptNow(
  state: AcpQueueState,
  id: string,
): { nextState: AcpQueueState; item: AcpQueueItem | null } {
  const idx = state.items.findIndex((item) => item.id === id);
  if (idx < 0) return { nextState: state, item: null };
  const item = state.items[idx];
  const items = state.items.filter((_, i) => i !== idx);
  if (items.length === 0) return { nextState: emptyAcpQueue(), item };
  return {
    nextState: {
      items,
      paused: false,
      sendingNowId: state.sendingNowId === id ? null : state.sendingNowId,
      editingId: state.editingId === id ? null : state.editingId,
    },
    item,
  };
}

/**
 * 当前 ACP 回合结束时的出队决策：
 * - 点了「立即发送」：只要本轮不是 failed（无论是 cancelled 还是刚好自然 completed），立刻发出目标条；
 * - 普通完成（completed）：未暂停且队首不在原地编辑中 → 弹出队首自动发出；
 * - 普通停止（cancelled，无 sendingNowId）或失败（failed）：不贸然续发，置 paused 等待用户拍板。
 */
export function decideAcpQueueOnTurnEnd(
  state: AcpQueueState,
  status: AcpTurnEndStatus,
  opts?: { suppressAutoDrain?: boolean },
): { nextState: AcpQueueState; dispatch: AcpQueueItem | null } {
  if (state.items.length === 0) {
    return { nextState: emptyAcpQueue(), dispatch: null };
  }
  if (state.sendingNowId) {
    const targetId = state.sendingNowId;
    if (status === "failed") {
      return {
        nextState: { ...state, sendingNowId: null, paused: true },
        dispatch: null,
      };
    }
    const { nextState, item } = popAcpPromptNow({ ...state, sendingNowId: null }, targetId);
    if (item) {
      return { nextState, dispatch: item };
    }
    return { nextState: { ...state, sendingNowId: null }, dispatch: null };
  }
  if (opts?.suppressAutoDrain || status === "cancelled" || status === "failed") {
    return {
      nextState: { ...state, paused: true, sendingNowId: null },
      dispatch: null,
    };
  }
  if (state.paused) {
    return { nextState: state, dispatch: null };
  }
  const head = state.items[0];
  if (state.editingId === head.id) {
    // 队首正在编辑中：先暂缓发出，等用户保存（保存并发送）或取消编辑
    return { nextState: state, dispatch: null };
  }
  const rest = state.items.slice(1);
  return {
    nextState: rest.length === 0 ? emptyAcpQueue() : { ...state, items: rest },
    dispatch: head,
  };
}

/** 发送失败回退：把刚弹出却没发出去的那条放回队首并暂停，避免丢消息或死循环重试 */
export function restoreFailedAcpDispatch(state: AcpQueueState, item: AcpQueueItem): AcpQueueState {
  const withoutDup = state.items.filter((x) => x.id !== item.id);
  return {
    ...state,
    items: [item, ...withoutDup],
    paused: true,
    sendingNowId: null,
  };
}

export interface EditableAttachmentLine {
  raw: string;
  path: string;
  kind: "image" | "doc";
  label?: string;
}

export interface EditableAcpPayload {
  /** 出图模式固定抬头行（不让用户误删），没有为 null */
  headLine: string | null;
  /** 可在文本框里自由编辑的正文 */
  bodyText: string;
  /** 图片 / 文档附件原行（含「原图：」「标注图：」前缀） */
  attachments: EditableAttachmentLine[];
  /** 示意图随附的「图纸：」「可编辑文件：」元数据行，随消息原样保留 */
  metaLines: string[];
}

const SCHEMATIC_META_LINE = /^(?:图纸|可编辑文件)：.+$/;

/** 把完整发送 payload 拆成「可编辑正文 + 保留的出图抬头与附件原行」，原地编辑时不暴露也不弄坏路径 */
export function splitEditableAcpPayload(raw: string): EditableAcpPayload {
  let headLine: string | null = null;
  let rest = raw;
  if (splitImageGenDirective(raw)) {
    const trimmedStart = raw.trimStart();
    const nl = trimmedStart.indexOf("\n");
    headLine = (nl < 0 ? trimmedStart : trimmedStart.slice(0, nl)).trim();
    rest = nl < 0 ? "" : trimmedStart.slice(nl + 1);
  }
  const attachments: EditableAttachmentLine[] = [];
  const metaLines: string[] = [];
  const keptBody: string[] = [];
  for (const line of rest.split("\n")) {
    const labeled = labeledImageFromLine(line);
    if (labeled) {
      attachments.push({ raw: line, path: labeled.path, kind: "image", label: labeled.label });
      continue;
    }
    const img = imagePathFromLine(line);
    if (img) {
      attachments.push({ raw: line, path: img, kind: "image" });
      continue;
    }
    const doc = docPathFromLine(line);
    if (doc) {
      attachments.push({ raw: line, path: doc, kind: "doc" });
      continue;
    }
    if (attachments.length > 0 && SCHEMATIC_META_LINE.test(line.trim())) {
      metaLines.push(line);
      continue;
    }
    keptBody.push(line);
  }
  return {
    headLine,
    bodyText: keptBody.join("\n").trim(),
    attachments,
    metaLines,
  };
}

/** 把原地编辑后的正文与剩余附件/抬头拼回完整 payload */
export function rebuildAcpPayload(
  parts: Pick<EditableAcpPayload, "headLine" | "metaLines">,
  bodyText: string,
  attachments: readonly EditableAttachmentLine[],
): string {
  const body = bodyText.trim();
  const lines = [
    parts.headLine,
    body,
    ...attachments.map((a) => a.raw),
    ...(attachments.length > 0 ? parts.metaLines : []),
  ].filter((x): x is string => Boolean(x && x.trim()));
  return lines.join("\n");
}
