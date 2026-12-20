/**
 * 按对话与收件人持久化聊天输入框草稿（Topic 6 / P2-B / R11 V11A、V11B）与附件大小展示纯逻辑：
 * - 单一 localStorage 键 `mesa.composer.drafts.v1` 存最多 40 段对话/收件人的整组草稿
 *   （正文、光标选区、附件路径、引用摘录、待发批注、跨会话引用、收件人标签、所属项目根），按 LRU 裁剪；
 * - 暂存箱 `mesa.composer.stash.v1` 同样整组保存与互换，插播短句时不漏不串批注与引用；
 * - 支持 M07 慢摘录按发起时 `draftKey` 回填原草稿以及切换项目时拦截跨项目旧引用偷带。
 */
import type { ChatQuote } from "./chat-navigation.ts";
import { sanitizeStoredAnnotations, type ChatAnnotation } from "./chat-annotations.ts";
import { joinRepoPath, pathWithin, relativeUnder, samePath } from "./path-utils.ts";
import type { LinkedSessionRef } from "./session-mention.ts";
import { isProjectMainKeyFor, projectMainReuseKey } from "./quick-chat.ts";

export const COMPOSER_DRAFTS_STORAGE_KEY = "mesa.composer.drafts.v1";
export const COMPOSER_DRAFTS_CAP = 40;
export const COMPOSER_STASH_STORAGE_KEY = "mesa.composer.stash.v1";
export const COMPOSER_STASH_CAP = 30;

export interface ComposerSelectionRange {
  start: number;
  end: number;
}

export interface ComposerDraft {
  text: string;
  paths: string[];
  quote?: ChatQuote | null;
  annotations?: ChatAnnotation[];
  linkedSessions?: LinkedSessionRef[];
  selection?: ComposerSelectionRange | null;
  recipientLabel?: string | null;
  projectRoot?: string | null;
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

/** 会话优先，尚未启动的项目主对话按项目恢复，其余草稿按标签保留。 */
export function draftKeyFor(opts: {
  sessionId?: string | null;
  tabId?: string | null;
  projectPath?: string | null;
  reuseKey?: string | null;
  isWindows?: boolean;
}): string | null {
  const sid = opts.sessionId?.trim();
  if (sid) return `session:${sid}`;
  if (opts.projectPath && isProjectMainKeyFor(opts.reuseKey, opts.projectPath, opts.isWindows)) {
    return projectMainReuseKey(opts.projectPath, opts.isWindows);
  }
  const tid = opts.tabId?.trim();
  if (tid) return `tab:${tid}`;
  return null;
}

function loadMap(
  storage: StorageLike | null,
  storageKey = COMPOSER_DRAFTS_STORAGE_KEY,
): DraftStoreMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as DraftStoreMap;
  } catch {
    return {};
  }
}

function saveMap(
  storage: StorageLike | null,
  map: DraftStoreMap,
  storageKey = COMPOSER_DRAFTS_STORAGE_KEY,
  cap = COMPOSER_DRAFTS_CAP,
): void {
  if (!storage) return;
  try {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      storage.removeItem?.(storageKey);
      return;
    }
    if (entries.length > cap) {
      entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
      const trimmed: DraftStoreMap = {};
      for (const [k, v] of entries.slice(0, cap)) trimmed[k] = v;
      storage.setItem(storageKey, JSON.stringify(trimmed));
      return;
    }
    storage.setItem(storageKey, JSON.stringify(map));
  } catch {
    // 隐私模式或配额满时静默忽略，不阻塞输入
  }
}

function sanitizeSelection(
  raw: unknown,
  textLength: number,
): ComposerSelectionRange | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Partial<ComposerSelectionRange>;
  if (typeof s.start !== "number" || typeof s.end !== "number") return undefined;
  if (!Number.isFinite(s.start) || !Number.isFinite(s.end)) return undefined;
  const start = Math.max(0, Math.min(textLength, Math.floor(s.start)));
  const end = Math.max(start, Math.min(textLength, Math.floor(s.end)));
  return { start, end };
}

function sanitizeLinkedSessions(raw: unknown): LinkedSessionRef[] {
  if (!Array.isArray(raw)) return [];
  const out: LinkedSessionRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<LinkedSessionRef>;
    if (
      typeof obj.key !== "string" ||
      !obj.key ||
      seen.has(obj.key) ||
      typeof obj.agent !== "string" ||
      typeof obj.sessionId !== "string" ||
      typeof obj.title !== "string" ||
      typeof obj.filePath !== "string"
    ) {
      continue;
    }
    seen.add(obj.key);
    out.push({
      key: obj.key,
      agent: obj.agent,
      sessionId: obj.sessionId,
      title: obj.title,
      filePath: obj.filePath,
      projectLabel: typeof obj.projectLabel === "string" ? obj.projectLabel : "",
      excerpt: typeof obj.excerpt === "string" ? obj.excerpt : null,
      loading: false,
    });
  }
  return out;
}

export function isDraftEmpty(
  draft:
    | Pick<
        ComposerDraft,
        "text" | "paths" | "quote" | "annotations" | "linkedSessions"
      >
    | null
    | undefined,
): boolean {
  if (!draft) return true;
  return (
    draft.text.trim() === "" &&
    draft.paths.length === 0 &&
    !draft.quote &&
    (!draft.annotations || draft.annotations.length === 0) &&
    (!draft.linkedSessions || draft.linkedSessions.length === 0)
  );
}

function normalizeStoredDraftRecord(hit: unknown): ComposerDraft | null {
  if (!hit || typeof hit !== "object") return null;
  const obj = hit as Partial<ComposerDraft>;
  const text = typeof obj.text === "string" ? obj.text : "";
  const paths = Array.isArray(obj.paths)
    ? obj.paths.filter((p): p is string => typeof p === "string" && p.length > 0)
    : [];
  const quote = obj.quote && typeof obj.quote === "object" ? obj.quote : null;
  const annotations = sanitizeStoredAnnotations(obj.annotations);
  const linkedSessions = sanitizeLinkedSessions(obj.linkedSessions);
  if (isDraftEmpty({ text, paths, quote, annotations, linkedSessions })) return null;
  const selection = sanitizeSelection(obj.selection, text.length);
  const recipientLabel =
    typeof obj.recipientLabel === "string" && obj.recipientLabel.trim()
      ? obj.recipientLabel.trim()
      : undefined;
  const projectRoot =
    typeof obj.projectRoot === "string" && obj.projectRoot.trim()
      ? obj.projectRoot.trim()
      : undefined;
  return {
    text,
    paths,
    quote,
    ...(annotations.length > 0 ? { annotations } : {}),
    ...(linkedSessions.length > 0 ? { linkedSessions } : {}),
    ...(selection ? { selection } : {}),
    ...(recipientLabel ? { recipientLabel } : {}),
    ...(projectRoot ? { projectRoot } : {}),
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : 0,
  };
}

function serializeDraftRecord(
  draft: Omit<ComposerDraft, "updatedAt"> & { updatedAt?: number },
): ComposerDraft {
  const selection = sanitizeSelection(draft.selection, draft.text.length);
  const linkedSessions = sanitizeLinkedSessions(draft.linkedSessions);
  const annotations = draft.annotations && draft.annotations.length > 0 ? [...draft.annotations] : [];
  const recipientLabel =
    typeof draft.recipientLabel === "string" && draft.recipientLabel.trim()
      ? draft.recipientLabel.trim()
      : undefined;
  const projectRoot =
    typeof draft.projectRoot === "string" && draft.projectRoot.trim()
      ? draft.projectRoot.trim()
      : undefined;
  return {
    text: draft.text,
    paths: [...draft.paths],
    ...(draft.quote ? { quote: draft.quote } : {}),
    ...(annotations.length > 0 ? { annotations } : {}),
    ...(linkedSessions.length > 0 ? { linkedSessions } : {}),
    ...(selection ? { selection } : {}),
    ...(recipientLabel ? { recipientLabel } : {}),
    ...(projectRoot ? { projectRoot } : {}),
    updatedAt: draft.updatedAt ?? Date.now(),
  };
}

export function readComposerDraft(
  key: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): ComposerDraft | null {
  if (!key) return null;
  return normalizeStoredDraftRecord(loadMap(storage)[key]);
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
  map[key] = serializeDraftRecord(draft);
  saveMap(storage, map);
}

/**
 * M07：当异步拉取历史会话摘录在用户已切走收件人或项目后才返回时，
 * 只在发起该引用的原 `originDraftKey` 持久化草稿仍保有该会话芯片时回填摘录，绝不污染当前活动输入框。
 */
export function patchStoredDraftLinkedSessionExcerpt(
  originDraftKey: string | null | undefined,
  sessionRefKey: string,
  excerpt: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  const trimmed = excerpt?.trim();
  if (!originDraftKey || !sessionRefKey || !trimmed) return false;
  const map = loadMap(storage);
  const hit = normalizeStoredDraftRecord(map[originDraftKey]);
  if (!hit?.linkedSessions?.length) return false;
  let patched = false;
  const nextLinked = hit.linkedSessions.map((item) => {
    if (item.key !== sessionRefKey) return item;
    patched = true;
    return { ...item, excerpt: trimmed, loading: false };
  });
  if (!patched) return false;
  map[originDraftKey] = {
    ...hit,
    linkedSessions: nextLinked,
  };
  saveMap(storage, map);
  return true;
}

/**
 * V11B：当输入框绑定的项目目录已切换到另一项目时，核验并剥离属于旧项目的引用摘录、批注与项目内附件，
 * 保留用户手写正文，并返回被拦截的旧项目引用清单，防止跨项目静默偷带旧上下文。
 */
export function auditDraftProjectIsolation(
  draft: ComposerDraft | null,
  currentProjectRoot: string | null | undefined,
  isWindows = false,
): {
  sanitized: ComposerDraft | null;
  quarantinedItems: string[];
} {
  if (!draft) return { sanitized: null, quarantinedItems: [] };
  const originRoot = draft.projectRoot?.trim();
  const curRoot = currentProjectRoot?.trim();
  if (!originRoot || !curRoot || samePath(originRoot, curRoot, isWindows)) {
    return { sanitized: draft, quarantinedItems: [] };
  }

  const isFromOldProject = (filePath: string | null | undefined): boolean => {
    const p = filePath?.trim();
    if (!p) return false;
    const isAbs = /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");
    if (!isAbs) return true;
    return pathWithin(p, originRoot, isWindows) && !pathWithin(p, curRoot, isWindows);
  };

  const quarantined: string[] = [];
  let nextQuote = draft.quote ?? null;
  if (nextQuote && (isFromOldProject(nextQuote.filePath) || nextQuote.sourceKeys.length > 0)) {
    quarantined.push(
      `旧项目引用摘录：${nextQuote.sourceLabel || nextQuote.filePath || "历史消息摘录"}`,
    );
    nextQuote = null;
  }

  const nextAnnotations = (draft.annotations ?? []).filter((ann) => {
    if (isFromOldProject(ann.filePath)) {
      quarantined.push(`旧项目批注：${ann.filePath || ann.id}`);
      return false;
    }
    return true;
  });

  const nextPaths = draft.paths.filter((p) => {
    if (isFromOldProject(p)) {
      quarantined.push(`旧项目文件附件：${p}`);
      return false;
    }
    return true;
  });

  if (quarantined.length === 0) {
    return {
      sanitized: { ...draft, projectRoot: curRoot },
      quarantinedItems: [],
    };
  }

  const candidate: ComposerDraft = {
    ...draft,
    paths: nextPaths,
    quote: nextQuote,
    annotations: nextAnnotations.length > 0 ? nextAnnotations : undefined,
    projectRoot: curRoot,
  };
  return {
    sanitized: isDraftEmpty(candidate) ? null : candidate,
    quarantinedItems: quarantined,
  };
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

/** 旧版尚未启动的主对话草稿按标签保存，首次恢复时迁到已核验的项目键。 */
export function readInitialComposerDraft(key: string, cwd: string | null, tabId: string | null, isWindows: boolean): ComposerDraft | null {
  const saved = readComposerDraft(key);
  if (saved || !tabId || !cwd || !isProjectMainKeyFor(key, cwd, isWindows)) return saved;
  migrateComposerDraft(`tab:${tabId}`, key);
  return readComposerDraft(key);
}

export function moveProjectMainComposerDraft(
  oldRoot: string,
  newRoot: string,
  isWindows: boolean,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (samePath(oldRoot, newRoot, isWindows)) return false;
  const fromKey = projectMainReuseKey(oldRoot, isWindows);
  const toKey = projectMainReuseKey(newRoot, isWindows);
  const rebase = (path: string) => {
    if (samePath(path, oldRoot, isWindows)) return newRoot;
    if (!pathWithin(path, oldRoot, isWindows)) return path;
    const relative = relativeUnder(path, oldRoot, isWindows);
    return relative.split("/").includes("..") ? path : joinRepoPath(newRoot, relative);
  };
  let collision = false;
  for (const [key, capacity] of [
    [COMPOSER_DRAFTS_STORAGE_KEY, COMPOSER_DRAFTS_CAP],
    [COMPOSER_STASH_STORAGE_KEY, COMPOSER_STASH_CAP],
  ] as const) {
    const map = loadMap(storage, key);
    const draft = normalizeStoredDraftRecord(map[fromKey]);
    if (!draft?.projectRoot || !samePath(draft.projectRoot, oldRoot, isWindows)) continue;
    if (normalizeStoredDraftRecord(map[toKey])) {
      collision = true;
      continue;
    }
    map[toKey] = {
      ...draft,
      projectRoot: newRoot,
      updatedAt: Date.now(),
      paths: draft.paths.map(rebase),
      quote: draft.quote?.filePath ? { ...draft.quote, filePath: rebase(draft.quote.filePath) } : draft.quote,
      annotations: draft.annotations?.map((item) => ({
        ...item,
        filePath: item.filePath ? rebase(item.filePath) : undefined,
        markedPath: item.markedPath ? rebase(item.markedPath) : undefined,
      })),
    };
    delete map[fromKey];
    saveMap(storage, map, key, capacity);
  }
  return collision;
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

/** 读取某会话暂存箱里的半截草稿（与正在写的草稿分桶保存，发短句插播时不清空暂存） */
export function readComposerStash(
  key: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): ComposerDraft | null {
  if (!key) return null;
  return normalizeStoredDraftRecord(loadMap(storage, COMPOSER_STASH_STORAGE_KEY)[key]);
}

export function writeComposerStash(
  key: string | null | undefined,
  draft: Omit<ComposerDraft, "updatedAt"> & { updatedAt?: number },
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!key) return;
  const map = loadMap(storage, COMPOSER_STASH_STORAGE_KEY);
  if (isDraftEmpty(draft)) {
    if (key in map) {
      delete map[key];
      saveMap(storage, map, COMPOSER_STASH_STORAGE_KEY, COMPOSER_STASH_CAP);
    }
    return;
  }
  map[key] = serializeDraftRecord(draft);
  saveMap(storage, map, COMPOSER_STASH_STORAGE_KEY, COMPOSER_STASH_CAP);
}

export function clearComposerStash(
  key: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!key) return;
  const map = loadMap(storage, COMPOSER_STASH_STORAGE_KEY);
  if (key in map) {
    delete map[key];
    saveMap(storage, map, COMPOSER_STASH_STORAGE_KEY, COMPOSER_STASH_CAP);
  }
}

export function migrateComposerStash(
  fromKey: string | null | undefined,
  toKey: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!fromKey || !toKey || fromKey === toKey) return;
  const map = loadMap(storage, COMPOSER_STASH_STORAGE_KEY);
  const src = map[fromKey];
  if (!src) return;
  if (!map[toKey]) {
    map[toKey] = { ...src, updatedAt: Date.now() };
  }
  delete map[fromKey];
  saveMap(storage, map, COMPOSER_STASH_STORAGE_KEY, COMPOSER_STASH_CAP);
}

/** 暂存箱单行预览文案（正文摘录 + 附件数/引用/批注标记） */
export function stashPreviewText(
  stash: Pick<
    ComposerDraft,
    "text" | "paths" | "quote" | "annotations" | "linkedSessions"
  >,
): string {
  const single = stash.text.replace(/\s+/g, " ").trim();
  const parts: string[] = [];
  if (single) {
    const chars = Array.from(single);
    parts.push(chars.length > 46 ? `${chars.slice(0, 46).join("")}…` : single);
  }
  if (stash.paths.length > 0) {
    parts.push(`${stash.paths.length} 个附件`);
  }
  if (stash.annotations && stash.annotations.length > 0) {
    parts.push(`${stash.annotations.length} 条批注`);
  }
  if (stash.linkedSessions && stash.linkedSessions.length > 0) {
    parts.push(`${stash.linkedSessions.length} 条历史引用`);
  }
  if (stash.quote) {
    parts.push("含引用");
  }
  return parts.join(" · ") || "草稿";
}

/**
 * 收集当前所有未发送草稿与暂存箱中正在引用的附件文件路径（R30 / V30A）：
 * 一键清缓存（`tmp`）时作为受保护路径传给后端，防止把输入框草稿仍在引用的粘贴图或截图误移入回收站。
 */
export function collectProtectedDraftAttachmentPaths(
  storage: StorageLike | null = defaultStorage(),
): string[] {
  const seen = new Set<string>();
  for (const key of [COMPOSER_DRAFTS_STORAGE_KEY, COMPOSER_STASH_STORAGE_KEY]) {
    const map = loadMap(storage, key);
    for (const draft of Object.values(map)) {
      if (!draft || typeof draft !== "object" || !Array.isArray(draft.paths)) continue;
      for (const p of draft.paths) {
        if (typeof p === "string" && p.trim().length > 0) {
          seen.add(p.trim());
        }
      }
    }
  }
  return [...seen];
}

/**
 * 将会审/复核中的单条意见带回指定主对话输入框草稿（R52 / V52A，关闭 M06 / M07）：
 * - 完整保留目标会话草稿既有的正文、附件路径、引用摘录、批注与历史会话引用（绝不抹除或串入别处）；
 * - 以明确来源抬头追加所选单条意见，固定 `autoSend = false`（绝不替用户自动发送）。
 */
export function appendOpinionToMainComposerDraft(
  input: {
    draftKey: string;
    projectRoot?: string | null;
    sourceLabel: string;
    opinionText: string;
  },
  storage: StorageLike | null = defaultStorage(),
): {
  draft: ComposerDraft;
  preservedPriorText: string;
  autoSend: false;
} {
  const existing = readComposerDraft(input.draftKey, storage);
  const priorText = existing?.text ?? "";
  const cleanOpinion = input.opinionText.trim();
  const block = `〔来自会审 · ${input.sourceLabel.trim() || "评审意见"}〕\n${cleanOpinion}`;
  const nextText = priorText.trim().length > 0 ? `${priorText.trimEnd()}\n\n${block}` : block;
  const merged: Omit<ComposerDraft, "updatedAt"> = {
    text: nextText,
    paths: existing?.paths ? [...existing.paths] : [],
    quote: existing?.quote ?? null,
    annotations: existing?.annotations ? [...existing.annotations] : undefined,
    linkedSessions: existing?.linkedSessions ? [...existing.linkedSessions] : undefined,
    selection: { start: nextText.length, end: nextText.length },
    recipientLabel: existing?.recipientLabel ?? "主对话",
    projectRoot: input.projectRoot?.trim() || existing?.projectRoot || undefined,
  };
  writeComposerDraft(input.draftKey, merged, storage);
  const saved =
    readComposerDraft(input.draftKey, storage) ??
    ({
      ...merged,
      updatedAt: Date.now(),
    } as ComposerDraft);
  return {
    draft: saved,
    preservedPriorText: priorText,
    autoSend: false,
  };
}

