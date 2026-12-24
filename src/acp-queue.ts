//! 全十家原生模式（ACP 七家 + Claude / Codex / OpenCode 原生）的 Mesa 侧发送队列纯逻辑
//! （tests/acp-queue.test.ts）。
//!
//! 回合未结束时发出的话暂存在 Mesa 队列里，气泡画在对话流最底（不混进正在流式输出的当前轮记录），
//! 发出前支持原地编辑、撤回与「立即发送」（先停本轮再立刻发出）；支持中途插话的（Claude / Codex / OpenCode
//! 原生，以及 Kimi / Grok / CodeBuddy / Qwen 的 ACP）还可在气泡上点「插进这一轮」，不打断当前轮直接交给 CLI。

import { docPathFromLine, imagePathFromLine, labeledImageFromLine } from "./chat-image.ts";
import { splitImageGenDirective } from "./chat-image-gen.ts";
import { pathKey } from "./path-utils.ts";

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
  snap:
    | { kind?: string | null; connection?: string | null; canSend?: boolean; extras?: { canSteer?: boolean } }
    | null
    | undefined,
  nativeMode: boolean,
): boolean {
  if (!supportsMesaQueue(snap, nativeMode)) return false;
  if (snap?.kind === "acp") return Boolean(snap.extras?.canSteer);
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

/** 队列中是否存在待保护状态（排队消息、已暂停待发、正在原地编辑或正在等待打断后立即发送） */
export function hasPendingAcpQueue(state: AcpQueueState | null | undefined): boolean {
  if (!state) return false;
  return (
    state.items.length > 0 ||
    state.sendingNowId !== null ||
    state.editingId !== null
  );
}

/** 待发队列绑定的唯一会话归属身份：防跨项目、跨会话或恢复状态未知时误补发 */
export interface AcpQueueOwner {
  projectKey: string;
  agentId: string;
  sessionId: string | null;
  tabId: string;
}

export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export const ACP_QUEUE_STORAGE_KEY = "ccode.acpQueue.v1";
const ACP_QUEUE_STORAGE_CAP = 64;

interface PersistedBoundAcpQueueRecord {
  owner: AcpQueueOwner;
  state: AcpQueueState;
  dispatchedIds: string[];
  updatedAt: number;
}

function normalizeQueueProjectKey(raw: string | null | undefined, isWindows = false): string {
  const trimmed = (raw ?? "").trim();
  return trimmed ? pathKey(trimmed, isWindows) : "scratch";
}

export function buildAcpQueueBindingKey(owner: AcpQueueOwner, isWindows = false): string {
  const proj = normalizeQueueProjectKey(owner.projectKey, isWindows);
  const agent = (owner.agentId || "unknown").trim().toLowerCase();
  const sid = owner.sessionId?.trim();
  return sid
    ? `${proj}\n${agent}\nsession:${sid}`
    : `${proj}\n${agent}\ntab:${owner.tabId}`;
}

function readPersistedQueueMap(
  storage: KeyValueStorageLike | null | undefined,
): Record<string, PersistedBoundAcpQueueRecord> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(ACP_QUEUE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, PersistedBoundAcpQueueRecord>;
  } catch {
    return {};
  }
}

function writePersistedQueueMap(
  storage: KeyValueStorageLike | null | undefined,
  map: Record<string, PersistedBoundAcpQueueRecord>,
): void {
  if (!storage) return;
  try {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      if (storage.removeItem) storage.removeItem(ACP_QUEUE_STORAGE_KEY);
      else storage.setItem(ACP_QUEUE_STORAGE_KEY, "{}");
      return;
    }
    const trimmed = entries
      .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      .slice(0, ACP_QUEUE_STORAGE_CAP);
    storage.setItem(ACP_QUEUE_STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    /* localStorage 配额满或不可写时退回当前内存态 */
  }
}

/** 持久化当前会话绑定的发送队列；队列清空后移除对应槽位，避免残留陈旧记录 */
export function persistBoundAcpQueue(
  storage: KeyValueStorageLike | null | undefined,
  owner: AcpQueueOwner,
  state: AcpQueueState,
  dispatchedIds: ReadonlySet<string> | readonly string[] = [],
  isWindows = false,
  now = Date.now(),
): void {
  if (!storage) return;
  const key = buildAcpQueueBindingKey(owner, isWindows);
  const map = readPersistedQueueMap(storage);
  if (!hasPendingAcpQueue(state)) {
    if (key in map) {
      delete map[key];
      writePersistedQueueMap(storage, map);
    }
    return;
  }
  const normalizedDispatched = Array.from(dispatchedIds).slice(-64);
  map[key] = {
    owner: {
      projectKey: normalizeQueueProjectKey(owner.projectKey, isWindows),
      agentId: owner.agentId,
      sessionId: owner.sessionId?.trim() || null,
      tabId: owner.tabId,
    },
    state: {
      items: state.items.map((item) => ({ id: item.id, text: item.text, createdAt: item.createdAt })),
      paused: state.paused,
      sendingNowId: state.sendingNowId,
      editingId: state.editingId,
    },
    dispatchedIds: normalizedDispatched,
    updatedAt: now,
  };
  writePersistedQueueMap(storage, map);
}

/** 新建会话首次落盘拿到真实 sessionId 时，将同标签队列绑定从 tabId 迁至 sessionId，不跨项目不串会话 */
export function promoteAcpQueueBindingToSession(
  storage: KeyValueStorageLike | null | undefined,
  prevOwner: AcpQueueOwner,
  sessionId: string,
  isWindows = false,
): AcpQueueOwner {
  const sid = sessionId.trim();
  const nextOwner: AcpQueueOwner = { ...prevOwner, sessionId: sid || null };
  if (!storage || !sid || prevOwner.sessionId?.trim() === sid) return nextOwner;
  const oldKey = buildAcpQueueBindingKey({ ...prevOwner, sessionId: null }, isWindows);
  const newKey = buildAcpQueueBindingKey(nextOwner, isWindows);
  if (oldKey === newKey) return nextOwner;
  const map = readPersistedQueueMap(storage);
  const rec = map[oldKey];
  if (!rec) return nextOwner;
  delete map[oldKey];
  map[newKey] = { ...rec, owner: { ...rec.owner, sessionId: sid } };
  writePersistedQueueMap(storage, map);
  return nextOwner;
}

export type AcpQueueHydrateReason = "switch_return" | "restart" | "stop" | "unknown_recovery";

/**
 * 按精确归属身份水合待发队列：
 * - `switch_return`（同一运行期切项目后回来）：完整恢复原排队/编辑/暂停状态与已发送去重集；
 * - `restart` / `stop` / `unknown_recovery`（重启、手动停止或恢复未知）：无 sessionId 的临时标签绝不跨重启盲绑；
 *   有明确 sessionId 的会话强制置 `paused: true`，必须由用户确认后才发送，绝不自动补发。
 */
export function hydrateBoundAcpQueue(
  storage: KeyValueStorageLike | null | undefined,
  owner: AcpQueueOwner,
  opts?: { reason?: AcpQueueHydrateReason; isWindows?: boolean },
): { state: AcpQueueState; dispatchedIds: string[]; boundOwner: AcpQueueOwner | null } {
  const reason = opts?.reason ?? "restart";
  const isWindows = opts?.isWindows ?? false;
  if (!storage) return { state: emptyAcpQueue(), dispatchedIds: [], boundOwner: null };
  if (reason !== "switch_return" && !owner.sessionId?.trim()) {
    return { state: emptyAcpQueue(), dispatchedIds: [], boundOwner: null };
  }
  const key = buildAcpQueueBindingKey(owner, isWindows);
  const rec = readPersistedQueueMap(storage)[key];
  if (!rec || !Array.isArray(rec.state?.items) || rec.state.items.length === 0) {
    return { state: emptyAcpQueue(), dispatchedIds: [], boundOwner: null };
  }
  const dispatchedSet = new Set(Array.isArray(rec.dispatchedIds) ? rec.dispatchedIds : []);
  const remaining = rec.state.items.filter((item) => item && typeof item.id === "string" && !dispatchedSet.has(item.id));
  if (remaining.length === 0) {
    return { state: emptyAcpQueue(), dispatchedIds: [...dispatchedSet], boundOwner: rec.owner };
  }
  const forcePause = reason !== "switch_return";
  return {
    state: {
      items: remaining,
      paused: forcePause ? true : Boolean(rec.state.paused),
      sendingNowId: forcePause ? null : rec.state.sendingNowId ?? null,
      editingId: forcePause ? null : rec.state.editingId ?? null,
    },
    dispatchedIds: [...dispatchedSet],
    boundOwner: rec.owner,
  };
}

/**
 * 出队发送前的硬性归属与恢复确定性校验（V20B）：
 * 停止、恢复未知、切换了项目/Agent 或当前会话 ID 与入队归属不一致时一律阻断出队，绝不向其他会话补发。
 */
export function canDrainBoundAcpQueue(
  boundOwner: AcpQueueOwner | null | undefined,
  target: {
    projectKey: string;
    agentId: string;
    sessionId: string | null;
    tabId: string;
    recoveryStatus?: "verified" | "unknown" | "stopped";
  },
  isWindows = false,
): { allowed: true } | { allowed: false; reason: string } {
  if (!boundOwner) return { allowed: false, reason: "missing_owner" };
  if (target.recoveryStatus === "unknown" || target.recoveryStatus === "stopped") {
    return { allowed: false, reason: `recovery_${target.recoveryStatus}` };
  }
  if (
    normalizeQueueProjectKey(boundOwner.projectKey, isWindows) !==
    normalizeQueueProjectKey(target.projectKey, isWindows)
  ) {
    return { allowed: false, reason: "project_mismatch" };
  }
  if ((boundOwner.agentId || "").trim().toLowerCase() !== (target.agentId || "").trim().toLowerCase()) {
    return { allowed: false, reason: "agent_mismatch" };
  }
  const boundSid = boundOwner.sessionId?.trim() || null;
  const targetSid = target.sessionId?.trim() || null;
  if (boundSid) {
    if (targetSid !== boundSid) return { allowed: false, reason: "session_mismatch" };
    return { allowed: true };
  }
  if (target.tabId !== boundOwner.tabId) {
    return { allowed: false, reason: "tab_mismatch" };
  }
  return { allowed: true };
}

/** 单次派发原子认领：同一消息 ID 最多只能成功认领发送 1 次，杜绝切项目返回或重复 TurnEnd 双重补发（V20A） */
export function claimSingleAcpQueueDispatch(
  dispatchedIds: Set<string>,
  item: AcpQueueItem | null | undefined,
): boolean {
  if (!item || !item.id || dispatchedIds.has(item.id)) return false;
  dispatchedIds.add(item.id);
  return true;
}

/** 发送失败并退回队首暂停后释放认领锁，允许用户修复后手动重发 */
export function releaseFailedAcpQueueDispatch(dispatchedIds: Set<string>, itemId: string): void {
  dispatchedIds.delete(itemId);
}

/** 关闭无法按会话 ID 恢复的标签前，将待发队列无损拼回输入草稿（M06） */
export function mergeAcpQueueIntoDraftText(
  existingDraft: string,
  items: readonly Pick<AcpQueueItem, "text">[],
): string {
  const parts = [
    existingDraft.trim(),
    ...items.map((item) => item.text.trim()).filter(Boolean),
  ].filter(Boolean);
  return parts.join("\n\n");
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
