/**
 * 按对话持久化聊天输入框草稿（Topic 6 / P2-B）与附件大小展示纯逻辑：
 * - 单一 localStorage 键 `mesa.composer.drafts.v1` 存最多 40 段对话的草稿（正文、附件路径、引用），按 LRU 裁剪；
 * - 键优先级：`session:<sessionId>` > `tab:<tabId>`；新建标签锁盘出 sessionId 时支持无感迁移；
 * - 发送成功立即清除；完全为空的草稿自动删键不占配额。
 */
import type { ChatQuote } from "./chat-navigation.ts";

export const COMPOSER_DRAFTS_STORAGE_KEY = "mesa.composer.drafts.v1";
export const COMPOSER_DRAFTS_CAP = 40;

export interface ComposerDraft {
  text: string;
  paths: string[];
  quote?: ChatQuote | null;
  updatedAt: number;
}

type DraftStoreMap = Record<string, ComposerDraft>;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** 根据当前会话 id / 标签 id 计算草稿持久化键；都没有返回 null */
export function draftKeyFor(opts: {
  sessionId?: string | null;
  tabId?: string | null;
}): string | null {
  const sid = opts.sessionId?.trim();
  if (sid) return `session:${sid}`;
  const tid = opts.tabId?.trim();
  if (tid) return `tab:${tid}`;
  return null;
}

function loadMap(storage: StorageLike | null): DraftStoreMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as DraftStoreMap;
  } catch {
    return {};
  }
}

function saveMap(storage: StorageLike | null, map: DraftStoreMap): void {
  if (!storage) return;
  try {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      storage.removeItem?.(COMPOSER_DRAFTS_STORAGE_KEY);
      return;
    }
    if (entries.length > COMPOSER_DRAFTS_CAP) {
      entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
      const trimmed: DraftStoreMap = {};
      for (const [k, v] of entries.slice(0, COMPOSER_DRAFTS_CAP)) trimmed[k] = v;
      storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 隐私模式或配额满时静默忽略，不阻塞输入
  }
}

export function isDraftEmpty(draft: Pick<ComposerDraft, "text" | "paths" | "quote"> | null | undefined): boolean {
  if (!draft) return true;
  return draft.text.trim() === "" && draft.paths.length === 0 && !draft.quote;
}

export function readComposerDraft(
  key: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): ComposerDraft | null {
  if (!key) return null;
  const hit = loadMap(storage)[key];
  if (!hit || typeof hit !== "object") return null;
  const text = typeof hit.text === "string" ? hit.text : "";
  const paths = Array.isArray(hit.paths) ? hit.paths.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
  const quote = hit.quote && typeof hit.quote === "object" ? hit.quote : null;
  if (isDraftEmpty({ text, paths, quote })) return null;
  return { text, paths, quote, updatedAt: typeof hit.updatedAt === "number" ? hit.updatedAt : 0 };
}

export function writeComposerDraft(
  key: string | null | undefined,
  draft: Omit<ComposerDraft, "updatedAt"> & { updatedAt?: number },
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!key) return;
  const map = loadMap(storage);
  if (isDraftEmpty(draft)) {
    if (key in map) {
      delete map[key];
      saveMap(storage, map);
    }
    return;
  }
  map[key] = {
    text: draft.text,
    paths: draft.paths,
    ...(draft.quote ? { quote: draft.quote } : {}),
    updatedAt: draft.updatedAt ?? Date.now(),
  };
  saveMap(storage, map);
}

export function clearComposerDraft(
  key: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!key) return;
  const map = loadMap(storage);
  if (key in map) {
    delete map[key];
    saveMap(storage, map);
  }
}

/** 新建标签锁出 sessionId 时把 tab 草稿迁移到 session 键下 */
export function migrateComposerDraft(
  fromKey: string | null | undefined,
  toKey: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!fromKey || !toKey || fromKey === toKey) return;
  const map = loadMap(storage);
  const src = map[fromKey];
  if (!src) return;
  if (!map[toKey]) {
    map[toKey] = { ...src, updatedAt: Date.now() };
  }
  delete map[fromKey];
  saveMap(storage, map);
}

/** 紧凑可读的文件体积标签（供输入框附件卡展示） */
export function formatByteSize(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : Math.round(kb * 10) / 10} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
  const gb = mb / 1024;
  return `${Math.round(gb * 10) / 10} GB`;
}
