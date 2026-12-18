import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
  type UIEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Archive,
  ArchiveRestore,
  AtSign,
  BookmarkPlus,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Paperclip,
  Plus,
  Scan,
  X,
} from "lucide-react";
import { IS_MAC } from "../hotkeys";
import { useAppStore } from "../store";
import { usePromptStore } from "../prompt-store";
import { applyPrompt, promptLabel, promptPreview, type PromptItem } from "../prompts";
import {
  assembleSpeechTranscript,
  cleanDictatedTranscript,
  getSpeechRecognitionCtor,
  mergeDictatedSegment,
  voiceErrorMessage,
  type SpeechRecognitionLike,
} from "../voice-dictation";
import { detectSystemPermissionKind } from "../system-permissions";
import {
  clearComposerDraft,
  clearComposerStash,
  isDraftEmpty,
  migrateComposerStash,
  readComposerDraft,
  readComposerStash,
  stashPreviewText,
  writeComposerDraft,
  writeComposerStash,
  type ComposerDraft,
} from "../composer-drafts";
import { saveClipboardImage } from "../clipboard-image";
import { exportMarkup, nextMarkNumber, type Markup } from "../image-markup";
import { imageExtFromMime } from "../terminal-input";
import { formatCaptureContextLine, useScreenCaptureStore } from "../screen-capture";
import { effortDepth, effortTone, type EffortTone } from "../effort-depth";
import { openSystemPermissionGuide } from "./SystemPermissionDialog";
import ProjectFilePicker from "./ProjectFilePicker";
import ChatImageStage, { MarkupLayer } from "./ChatImageStage";
import ComposerPet from "./ComposerPet";

export const TEAM_IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|tiff?)$/i;

export interface TeamImageItem {
  path: string;
  url: string;
  markup?: Markup;
}

/** 将相对项目根的路径格式成行内反引号引用，避免把项目外路径截坏 */
export function formatProjectFileRefs(projectRoot: string | null | undefined, paths: readonly string[]): string {
  const normRoot = (projectRoot ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const out: string[] = [];
  for (const raw of paths) {
    const clean = raw.trim();
    if (!clean) continue;
    const norm = clean.replace(/\\/g, "/");
    let display = norm;
    if (normRoot && norm.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
      display = norm.slice(normRoot.length + 1);
    }
    out.push(`\`${display}\``);
  }
  return out.join(" ");
}

/** 发送前把带标注的图片渲染落盘为新图路径（原图不动）；未标注图片原样返回 */
export async function resolveTeamImagesForSend(images: readonly TeamImageItem[]): Promise<string[]> {
  return Promise.all(
    images.map(async (img) => {
      if (img.url && img.markup && img.markup.marks.length > 0) {
        const out = await exportMarkup(img.url, img.path, img.markup);
        return saveClipboardImage(out.bytes, out.ext);
      }
      return img.path;
    }),
  );
}

/** 触发系统「随手抓一屏」并统一处理录屏权限引导；取消或无权限返回 null */
export async function captureScreenForTeam(
  onError?: (msg: string) => void,
): Promise<{ path: string; contextLine: string | null } | null> {
  try {
    const dto = await useScreenCaptureStore.getState().triggerCapture({
      mode: "interactive",
      hideSelf: true,
    });
    if (!dto || dto.cancelled || !dto.path) return null;
    return { path: dto.path, contextLine: formatCaptureContextLine(dto) };
  } catch (reason) {
    const msg = String(reason);
    const permKind = detectSystemPermissionKind(msg, "screen_recording");
    if (permKind) {
      openSystemPermissionGuide(permKind, {
        detail: msg,
        onRetry: () => void captureScreenForTeam(onError),
      });
    } else {
      onError?.(`截屏失败：${msg}`);
    }
    return null;
  }
}

/** 读取本地图片为 data URL 缩略图（走后端白名单 read_image_bytes） */
export async function readTeamImageDataUrl(
  path: string,
  cwdHint?: string | null,
): Promise<string | null> {
  try {
    const img = await invoke<{ mime: string; data: string }>("read_image_bytes", {
      path,
      cwdHint: cwdHint ?? null,
    });
    return `data:${img.mime};base64,${img.data}`;
  } catch {
    return null;
  }
}

/** 语音口述输入 hook（主聊天层、项目群/项目助手、负责人私聊统一共用：支持发送/切会话丢弃缓冲与短词顺句为空兜底） */
export function useTeamComposerVoice({
  valueRef,
  setValue,
  disabled,
  onError,
  inputRef,
}: {
  valueRef: RefObject<string>;
  setValue: (next: string) => void;
  disabled?: boolean;
  onError?: (msg: string | null) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [dictating, setDictating] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const baseRef = useRef("");
  const liveRef = useRef("");

  function finalizeDictation() {
    const base = baseRef.current;
    const rawLive = liveRef.current;
    liveRef.current = "";
    if (rawLive.trim()) {
      const cleaned = cleanDictatedTranscript(rawLive) || rawLive.trim();
      setValue(mergeDictatedSegment(base, cleaned));
    }
    setDictating(false);
  }

  function stopDictation(discardUpdate = false) {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      try {
        if (discardUpdate && rec.abort) rec.abort();
        else rec.stop();
      } catch {
        // 忽略已停止异常
      }
      if (discardUpdate) {
        liveRef.current = "";
        setDictating(false);
      } else {
        finalizeDictation();
      }
    } else {
      if (discardUpdate) liveRef.current = "";
      setDictating(false);
    }
  }

  useEffect(
    () => () => {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      liveRef.current = "";
      if (rec) {
        try {
          rec.abort?.();
        } catch {
          // 忽略卸载清理异常
        }
      }
    },
    [],
  );

  function toggleDictation() {
    if (disabled) return;
    if (dictating) {
      stopDictation();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      onError?.(null);
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("unsupported", IS_MAC),
        onRetry: () => toggleDictation(),
      });
      return;
    }
    onError?.(null);
    baseRef.current = valueRef.current ?? "";
    liveRef.current = "";
    try {
      const rec = new Ctor();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (event) => {
        const live = assembleSpeechTranscript(event.results);
        liveRef.current = live;
        setValue(mergeDictatedSegment(baseRef.current, live));
      };
      rec.onerror = (ev) => {
        recognitionRef.current = null;
        finalizeDictation();
        if (ev?.error !== "aborted") {
          const msg = voiceErrorMessage(ev?.error, IS_MAC);
          if (ev?.error === "not-allowed" || ev?.error === "service-not-allowed") {
            onError?.(null);
            openSystemPermissionGuide(
              ev.error === "service-not-allowed" && IS_MAC ? "speech" : "microphone",
              {
                detail: msg,
                onRetry: () => toggleDictation(),
              },
            );
          } else {
            onError?.(msg);
          }
        }
      };
      rec.onend = () => {
        if (recognitionRef.current === rec) {
          recognitionRef.current = null;
          finalizeDictation();
        } else {
          setDictating(false);
        }
      };
      recognitionRef.current = rec;
      setDictating(true);
      inputRef.current?.focus();
      rec.start();
    } catch {
      recognitionRef.current = null;
      setDictating(false);
      onError?.(null);
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("unsupported", IS_MAC),
        onRetry: () => toggleDictation(),
      });
    }
  }

  return { dictating, toggleDictation, stopDictation };
}

/** 草稿暂存箱 hook（主聊天层、项目助手、负责人私聊共用，支持正文+附件+引用安全互换与 tab→session 键迁移） */
export function useTeamComposerStash({
  stashKey,
  text = "",
  setText,
  paths,
  onRestorePaths,
  getLiveDraft,
  applyDraft,
  autoSyncKey = true,
  inputRef,
}: {
  stashKey: string | null;
  text?: string;
  setText?: (next: string) => void;
  paths?: readonly string[];
  onRestorePaths?: (paths: readonly string[]) => void;
  getLiveDraft?: () => Omit<ComposerDraft, "updatedAt">;
  applyDraft?: (draft: ComposerDraft | null) => void;
  autoSyncKey?: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [stashed, setStashed] = useState<ComposerDraft | null>(() => readComposerStash(stashKey));

  useEffect(() => {
    if (!autoSyncKey) return;
    setStashed(readComposerStash(stashKey));
  }, [stashKey, autoSyncKey]);

  function readLive(): ComposerDraft {
    if (getLiveDraft) {
      const d = getLiveDraft();
      return { ...d, paths: [...d.paths], quote: d.quote ?? null, updatedAt: Date.now() };
    }
    return { text, paths: (paths ?? []).filter(Boolean), updatedAt: Date.now() };
  }

  function applyToLive(target: ComposerDraft | null) {
    if (applyDraft) {
      applyDraft(target);
      return;
    }
    setText?.(target?.text ?? "");
    onRestorePaths?.(target?.paths ?? []);
  }

  function stashNow() {
    const live = readLive();
    if (isDraftEmpty(live)) return;
    const prev = stashed;
    setStashed(live);
    writeComposerStash(stashKey, live);
    applyToLive(prev);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function restoreNow() {
    if (!stashed) return;
    const toRestore = stashed;
    const live = readLive();
    if (!isDraftEmpty(live)) {
      setStashed(live);
      writeComposerStash(stashKey, live);
    } else {
      setStashed(null);
      clearComposerStash(stashKey);
    }
    applyToLive(toRestore);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const selStart = toRestore.selection?.start ?? toRestore.text.length;
      const selEnd = toRestore.selection?.end ?? toRestore.text.length;
      el.setSelectionRange(selStart, selEnd);
    });
  }

  function discardStash() {
    setStashed(null);
    clearComposerStash(stashKey);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function syncStashForKey(nextKey: string | null, migrateFrom?: string | null) {
    if (migrateFrom && nextKey && migrateFrom !== nextKey) {
      migrateComposerStash(migrateFrom, nextKey);
    }
    setStashed(readComposerStash(nextKey));
  }

  return { stashed, stashNow, restoreNow, discardStash, syncStashForKey };
}

/** 输入框随内容自动增高、上下渐隐与滚动条闲置淡出 hook（主聊天层、项目群、私聊三处共用） */
export function useComposerAutoGrow(
  inputRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
) {
  const [expanded, setExpanded] = useState(false);
  const [fade, setFade] = useState({ top: false, bottom: false, overflow: false });
  const scrollIdleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (scrollIdleRef.current) clearTimeout(scrollIdleRef.current);
    },
    [],
  );

  const syncFade = useCallback((el: HTMLTextAreaElement) => {
    const overflow = el.scrollHeight - el.clientHeight > 1;
    const top = overflow && el.scrollTop > 1;
    const bottom = overflow && el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setFade((cur) =>
      cur.top === top && cur.bottom === bottom && cur.overflow === overflow ? cur : { top, bottom, overflow },
    );
  }, []);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (!value) {
      el.style.height = "";
      setExpanded(false);
      syncFade(el);
      return;
    }
    const keepTop = el.scrollTop;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight}px`;
    el.scrollTop = keepTop;
    syncFade(el);
  }, [inputRef, value, expanded, syncFade]);

  const onScroll = useCallback(
    (e: UIEvent<HTMLTextAreaElement>) => {
      const el = e.currentTarget;
      syncFade(el);
      markChatScrolling(el, scrollIdleRef);
    },
    [syncFade],
  );

  const toggleExpanded = useCallback(() => {
    setExpanded((cur) => !cur);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [inputRef]);

  return { expanded, setExpanded, toggleExpanded, fade, onScroll };
}

/** 输入框超长溢出时的右上角展开/收回按钮 */
export function ComposerExpandButton({
  show,
  expanded,
  onToggle,
}: {
  show: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (!show) return null;
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={onToggle}
      title={expanded ? "收回（Esc）" : "展开输入框，写长文更方便"}
      aria-label={expanded ? "收回输入框" : "展开输入框"}
      aria-pressed={expanded}
      className="absolute right-0 top-0.5 inline-flex size-7 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
    >
      {expanded ? (
        <Minimize2 size={14} strokeWidth={1.8} aria-hidden="true" />
      ) : (
        <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
      )}
    </button>
  );
}

/** 框沿栖息宠物 hook（项目群 / 负责人私聊共用，同步设置页开关、打字跟敲节拍与思考档晶体色） */
export function useTeamComposerPet({
  enabled,
  typing,
  running,
  awaiting = false,
  failedKey = null,
  yielding = false,
  effort,
  effortLevels,
}: {
  enabled: boolean;
  typing: boolean;
  running: boolean;
  awaiting?: boolean;
  failedKey?: string | null;
  yielding?: boolean;
  effort?: string | null;
  effortLevels?: readonly string[];
}) {
  const composerPetOn = useAppStore((s) => s.settings?.composerPet ?? true);
  const [keyBeat, setKeyBeat] = useState(0);
  const [sendBeat, setSendBeat] = useState(0);
  const lastBeatAtRef = useRef(0);

  function triggerKeyBeat() {
    const now = performance.now();
    if (now - lastBeatAtRef.current < 35) return;
    lastBeatAtRef.current = now;
    setKeyBeat((n) => n + 1);
  }

  function triggerSendBeat() {
    setSendBeat((n) => n + 1);
  }

  const hasPet = enabled && composerPetOn;
  const effVal = (effort ?? "").trim();
  const tone: EffortTone = effortTone(
    effortDepth(effVal, effortLevels && effortLevels.length > 0 ? effortLevels : ["low", "medium", "high"]),
    effVal,
  );

  const petNode = hasPet ? (
    <ComposerPet
      typing={typing}
      keyBeat={keyBeat}
      sendBeat={sendBeat}
      running={running}
      awaiting={awaiting}
      failedKey={failedKey}
      effortTone={tone}
      yielding={yielding}
      onDisable={() => {
        void useAppStore
          .getState()
          .updateSettings({ composerPet: false })
          .catch(() => {});
      }}
    />
  ) : null;

  return { hasPet, petNode, effortToneValue: tone, triggerKeyBeat, triggerSendBeat };
}

/** 聊天层同款「＋」添加菜单：文件或图片、随手抓一屏、引用项目文件、常用提示词、暂存草稿 */
export function TeamComposerPlusMenu({
  cwd,
  disabled = false,
  hasDraft = false,
  hasStash = false,
  onPickFiles,
  onScreenCapture,
  onInsertProjectFiles,
  onInsertPrompt,
  onStash,
  onOpenChange,
}: {
  cwd: string | null | undefined;
  disabled?: boolean;
  hasDraft?: boolean;
  hasStash?: boolean;
  onPickFiles: () => void;
  onScreenCapture: () => void;
  onInsertProjectFiles: (paths: string[]) => void;
  onInsertPrompt: (body: string) => void;
  onStash?: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [promptsOpen, setPromptsOpen] = useState(false);
  const capturingScreen = useScreenCaptureStore((s) => s.capturing);
  const prompts = usePromptStore((s) => s.items);
  const ensurePromptsLoaded = usePromptStore((s) => s.ensureLoaded);

  useEffect(() => {
    onOpenChange?.(open || filePickerOpen);
  }, [open, filePickerOpen, onOpenChange]);

  useEffect(() => {
    if (open) void ensurePromptsLoaded();
  }, [open, ensurePromptsLoaded]);

  useEffect(() => {
    if (!open) {
      setPromptsOpen(false);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  const row =
    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-l2 hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-40";

  return (
    <>
      <span className="relative">
        <button
          type="button"
          data-testid="team-composer-plus"
          disabled={disabled}
          onClick={() => setOpen((v) => !v)}
          className={`inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-40 ${
            open ? "bg-hover text-l1" : "text-l3"
          }`}
          title="添加文件、随手抓一屏、引用项目文件或常用提示词"
          aria-label="添加"
          aria-expanded={open}
        >
          <Plus size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
        {open && (
          <>
            <button
              type="button"
              aria-label="关闭添加菜单"
              className="fixed inset-0 z-40 cursor-default"
              onClick={() => setOpen(false)}
            />
            <ul className="ccode-float-surface ccode-menu-surface absolute bottom-full left-0 z-50 mb-2 max-h-80 w-72 overflow-auto rounded-xl border border-field p-1.5">
              <li>
                <button
                  type="button"
                  className={row}
                  onClick={() => {
                    setOpen(false);
                    onPickFiles();
                  }}
                >
                  <Paperclip size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                  <span>文件或图片</span>
                  <span className="ml-auto text-micro text-l4">也可拖入、粘贴</span>
                </button>
              </li>
              <li>
                <button
                  type="button"
                  className={row}
                  disabled={capturingScreen}
                  onClick={() => {
                    setOpen(false);
                    onScreenCapture();
                  }}
                >
                  {capturingScreen ? (
                    <Loader2 size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 animate-spin text-l3" />
                  ) : (
                    <Scan size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                  )}
                  <span>随手抓一屏</span>
                  <span className="ml-auto text-micro text-l4">截图带入</span>
                </button>
              </li>
              {cwd && (
                <li>
                  <button
                    type="button"
                    className={row}
                    onClick={() => {
                      setOpen(false);
                      setFilePickerOpen(true);
                    }}
                  >
                    <AtSign size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                    <span>引用项目文件…</span>
                    <span className="ml-auto text-micro text-l4">也可直接打 @</span>
                  </button>
                </li>
              )}
              {prompts.length > 0 && (
                <li>
                  <button
                    type="button"
                    className={row}
                    onClick={() => setPromptsOpen((v) => !v)}
                  >
                    <BookmarkPlus size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                    <span>常用提示词</span>
                    <span className="ml-auto font-mono text-micro text-l4">{prompts.length}</span>
                  </button>
                  {promptsOpen && (
                    <ul className="mt-0.5 space-y-0.5 border-t border-hairline/70 pt-1">
                      {prompts.slice(0, 8).map((p: PromptItem) => (
                        <li key={p.id}>
                          <button
                            type="button"
                            className="flex w-full flex-col gap-0.5 rounded-md px-2.5 py-1 text-left hover:bg-hover"
                            onClick={() => {
                              setOpen(false);
                              onInsertPrompt(p.body);
                            }}
                          >
                            <span className="truncate text-xs text-l1">{promptLabel(p)}</span>
                            <span className="truncate text-micro text-l4">{promptPreview(p)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              )}
              {onStash && hasDraft && (
                <li className="mt-1 border-t border-hairline/70 pt-1">
                  <button
                    type="button"
                    className={row}
                    onClick={() => {
                      setOpen(false);
                      onStash();
                    }}
                  >
                    <Archive size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                    <span>{hasStash ? "暂存并与已暂存互换" : "暂存当前草稿"}</span>
                  </button>
                </li>
              )}
            </ul>
          </>
        )}
      </span>
      {cwd && (
        <ProjectFilePicker
          open={filePickerOpen}
          cwd={cwd}
          onClose={() => setFilePickerOpen(false)}
          onAdd={(paths) => {
            setFilePickerOpen(false);
            if (paths.length > 0) onInsertProjectFiles(paths);
          }}
        />
      )}
    </>
  );
}

/** 框上方暂存草稿条（主聊天层、项目群、负责人私聊共用） */
export function TeamComposerStashBar({
  stashed,
  hasDraft,
  onRestore,
  onDiscard,
  testId = "team-composer-stash-bar",
}: {
  stashed: ComposerDraft | null;
  hasDraft: boolean;
  onRestore: () => void;
  onDiscard: () => void;
  testId?: string;
}) {
  if (!stashed) return null;
  return (
    <div
      data-testid={testId}
      aria-label="暂存的草稿"
      className="mb-1.5 flex items-center gap-2 rounded-lg border border-hairline bg-strip/80 px-2.5 py-1.5 text-xs text-l2"
    >
      <ArchiveRestore size={12.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
      <span className="shrink-0 text-micro text-l4">已暂存</span>
      <span className="min-w-0 flex-1 truncate text-xs text-l2" title={stashed.text || undefined}>
        {stashPreviewText(stashed)}
      </span>
      <button
        type="button"
        onClick={onRestore}
        className="shrink-0 rounded-md border border-field bg-canvas px-2 py-0.5 text-micro text-l1 transition-colors hover:bg-hover"
        title={hasDraft ? "放回暂存草稿，并把当前正在写的内容暂存起来" : "把暂存的草稿放回输入框"}
      >
        {hasDraft ? "互换" : "放回"}
      </button>
      <button
        type="button"
        onClick={onDiscard}
        aria-label="丢弃暂存草稿"
        title="丢弃暂存草稿"
        className="inline-flex size-5 shrink-0 items-center justify-center rounded text-l4 hover:bg-hover hover:text-l1"
      >
        <X size={11} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}

/** 输入框右侧轻量工具组：语音口述麦克风（含听写中脉冲红点） + 暂存草稿钮（紧邻发送块） */
export function TeamComposerTrailingTools({
  dictating,
  disabled = false,
  onToggleVoice,
  hasDraft,
  hasStash,
  onStash,
  voiceFirst = false,
  voiceTestId = "team-composer-voice",
  stashTestId = "team-composer-stash",
}: {
  dictating: boolean;
  disabled?: boolean;
  onToggleVoice: () => void;
  hasDraft: boolean;
  hasStash: boolean;
  onStash: () => void;
  voiceFirst?: boolean;
  voiceTestId?: string;
  stashTestId?: string;
}) {
  const voiceBtn = !disabled ? (
    <button
      type="button"
      data-testid={voiceTestId}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onToggleVoice}
      aria-pressed={dictating}
      aria-label={dictating ? "停止语音听写" : "语音输入"}
      title={
        dictating
          ? "停止语音听写（恢复正常字体颜色）"
          : `语音输入（直接显示在输入框里；也可用 ${IS_MAC ? "连按两下 Fn" : "Win + H"} 系统听写）`
      }
      className={`relative inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
        dictating ? "bg-hover text-l1" : "text-l2 hover:bg-hover hover:text-l1"
      }`}
    >
      {dictating ? (
        <>
          <MicOff size={13.5} strokeWidth={1.9} aria-hidden="true" />
          <span
            aria-hidden="true"
            className="absolute right-1 top-1 size-1.5 animate-pulse rounded-full bg-err-text"
          />
        </>
      ) : (
        <Mic size={13.5} strokeWidth={1.8} aria-hidden="true" />
      )}
    </button>
  ) : null;
  const stashBtn =
    hasDraft && !disabled ? (
      <button
        type="button"
        data-testid={stashTestId}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onStash}
        title={hasStash ? "暂存当前内容并与暂存草稿互换" : "暂存当前草稿，先插播短句稍后放回"}
        aria-label={hasStash ? "与暂存草稿互换" : "暂存当前草稿"}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-l2 transition-colors hover:bg-hover hover:text-l1"
      >
        <Archive size={13.5} strokeWidth={1.8} aria-hidden="true" />
      </button>
    ) : null;
  return voiceFirst ? (
    <>
      {voiceBtn}
      {stashBtn}
    </>
  ) : (
    <>
      {stashBtn}
      {voiceBtn}
    </>
  );
}

/** 附图缩略条：点击缩略图打开看图标注台（支持画框编号、箭头、打码、裁剪） */
export function TeamComposerImageStrip({
  images,
  viewingPath,
  onOpenStage,
  onRemove,
}: {
  images: readonly TeamImageItem[];
  viewingPath: string | null;
  onOpenStage: (path: string) => void;
  onRemove: (path: string) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pt-2.5" aria-label="附的截图">
      {images.map((img, i) => {
        const active = viewingPath === img.path;
        const markedCount = img.markup?.marks.length ?? 0;
        return (
          <span key={img.path} className="group relative">
            <button
              type="button"
              onClick={() => onOpenStage(img.path)}
              aria-label={`点击查看或标注截图 ${i + 1}`}
              title="点击展开看图标注台（画框编号 / 箭头 / 打码 / 裁剪）"
              className={`relative block size-14 overflow-hidden rounded-md border transition-colors ${
                active ? "border-cta-bd ring-1 ring-cta-bd/60" : "border-hairline hover:border-field"
              }`}
            >
              <img src={img.url} alt={`截图 ${i + 1}`} className="size-full object-cover" />
              {img.markup && markedCount > 0 && (
                <svg
                  className="pointer-events-none absolute inset-0 size-full"
                  viewBox={`0 0 ${img.markup.width} ${img.markup.height}`}
                  preserveAspectRatio="xMidYMid slice"
                  aria-hidden="true"
                >
                  <MarkupLayer markup={img.markup} />
                </svg>
              )}
              {markedCount > 0 && (
                <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded bg-cta px-1 text-micro font-semibold leading-tight text-cta-text">
                  {markedCount}
                </span>
              )}
            </button>
            <button
              type="button"
              className="absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border border-field bg-raised text-l3 hover:text-l1"
              aria-label={`去掉截图 ${i + 1}`}
              onClick={() => onRemove(img.path)}
            >
              <X size={10} strokeWidth={2} aria-hidden="true" />
            </button>
          </span>
        );
      })}
    </div>
  );
}

/** 框上方就地看图标注台（复用 ChatImageStage） */
export function TeamComposerImageStage({
  images,
  viewingPath,
  markCounterRef,
  onChangeMarkup,
  onBoxAdded,
  onClose,
}: {
  images: readonly TeamImageItem[];
  viewingPath: string | null;
  markCounterRef: MutableRefObject<number>;
  onChangeMarkup: (path: string, markup: Markup) => void;
  onBoxAdded: (n: number) => void;
  onClose: () => void;
}) {
  const viewed = viewingPath ? images.find((x) => x.path === viewingPath && x.url) : undefined;
  if (!viewed) return null;
  return (
    <div className="mb-2">
      <ChatImageStage
        key={viewed.path}
        name={viewed.path.split(/[\\/]/).pop() ?? "图片"}
        url={viewed.url}
        size={null}
        markup={viewed.markup ?? null}
        nextNumber={nextMarkNumber(
          images.map((a) => a.markup),
          markCounterRef.current,
        )}
        height={320}
        onChange={(m) => onChangeMarkup(viewed.path, m)}
        onBoxAdded={onBoxAdded}
        onClose={onClose}
      />
    </div>
  );
}

export { applyPrompt };

/**
 * 项目群 / 项目助手 / 负责人私聊共用的「按槽位持久化草稿 + 附图缩略与粘贴/拖拽/截屏落盘」hook：
 * - 切项目或切步骤负责人时先将上一槽位落盘并清理旧 blob URL，再还原目标槽位的文本与附图；
 * - hydratedKey 守卫确保切槽首帧不会用旧文本把新槽位已存的草稿冲掉。
 */
export function useTeamComposerDraftSlot({
  draftKey,
  projectRoot,
  maxImages = 4,
  inputRef,
  onSlotSwitch,
  onError,
}: {
  draftKey: string | null;
  projectRoot: string | null;
  maxImages?: number;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onSlotSwitch?: () => void;
  onError?: (msg: string) => void;
}) {
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const onSlotSwitchRef = useRef(onSlotSwitch);
  onSlotSwitchRef.current = onSlotSwitch;

  const [text, setText] = useState(() => readComposerDraft(draftKey)?.text ?? "");
  const textRef = useRef(text);
  textRef.current = text;
  const [images, setImages] = useState<TeamImageItem[]>([]);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const [viewingPath, setViewingPath] = useState<string | null>(null);
  const [imageNote, setImageNote] = useState<string | null>(null);
  const markCounterRef = useRef(0);
  const blobUrlsRef = useRef<Set<string>>(new Set());

  const revokeBlobUrl = useCallback((url: string) => {
    if (blobUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      blobUrlsRef.current.delete(url);
    }
  }, []);

  const revokeAllBlobs = useCallback(() => {
    for (const url of blobUrlsRef.current) URL.revokeObjectURL(url);
    blobUrlsRef.current.clear();
  }, []);
  useEffect(() => () => revokeAllBlobs(), [revokeAllBlobs]);

  const addImageByPath = useCallback(
    async (path: string, expectedDraftKey: string | null = draftKeyRef.current) => {
      const root = projectRootRef.current;
      const url = await readTeamImageDataUrl(path, root);
      if (expectedDraftKey && draftKeyRef.current !== expectedDraftKey) return;
      if (!url) {
        const refText = formatProjectFileRefs(root, [path]);
        if (refText) setText((cur) => `${cur}${cur && !/\s$/.test(cur) ? " " : ""}${refText} `);
        return;
      }
      setImages((cur) => {
        if (cur.some((x) => x.path === path)) return cur;
        if (cur.length >= maxImages) {
          setImageNote(`一次最多附 ${maxImages} 张截图`);
          return cur;
        }
        return [...cur, { path, url }];
      });
      setImageNote(null);
    },
    [maxImages],
  );

  const addImageFile = useCallback(
    async (file: File) => {
      if (imagesRef.current.length >= maxImages) {
        setImageNote(`一次最多附 ${maxImages} 张截图`);
        return;
      }
      const targetKey = draftKeyRef.current;
      try {
        const path = await saveClipboardImage(await file.arrayBuffer(), imageExtFromMime(file.type));
        if (targetKey && draftKeyRef.current !== targetKey) return;
        const url = URL.createObjectURL(file);
        blobUrlsRef.current.add(url);
        setImages((cur) => {
          if (cur.length >= maxImages) {
            revokeBlobUrl(url);
            return cur;
          }
          return [...cur, { path, url }];
        });
        setImageNote(null);
      } catch (reason) {
        setImageNote(`截图没贴上：${String(reason)}`);
      }
    },
    [maxImages, revokeBlobUrl],
  );

  const removeImage = useCallback(
    (path: string) => {
      setImages((cur) => {
        const hit = cur.find((x) => x.path === path);
        if (hit) revokeBlobUrl(hit.url);
        return cur.filter((x) => x.path !== path);
      });
      setViewingPath((cur) => (cur === path ? null : cur));
    },
    [revokeBlobUrl],
  );

  const addPickedPaths = useCallback(
    async (paths: readonly string[]) => {
      const imgPaths = paths.filter((p) => TEAM_IMAGE_EXT.test(p));
      const otherPaths = paths.filter((p) => !TEAM_IMAGE_EXT.test(p));
      for (const p of imgPaths) await addImageByPath(p);
      if (otherPaths.length > 0) {
        const refs = formatProjectFileRefs(projectRootRef.current, otherPaths);
        if (refs) setText((cur) => `${cur}${cur && !/\s$/.test(cur) ? " " : ""}${refs} `);
      }
      window.requestAnimationFrame(() => inputRef.current?.focus());
    },
    [addImageByPath, inputRef],
  );

  const pickFiles = useCallback(async () => {
    try {
      const paths = await invoke<string[]>("pick_attachment_files", {
        defaultDir: projectRootRef.current ?? null,
      });
      if (paths.length > 0) await addPickedPaths(paths);
    } catch (reason) {
      const msg = `选文件失败：${String(reason)}`;
      if (onError) onError(msg);
      else setImageNote(msg);
    }
  }, [addPickedPaths, onError]);

  const captureScreen = useCallback(async () => {
    const cap = await captureScreenForTeam(onError ?? setImageNote);
    if (!cap) return;
    await addImageByPath(cap.path);
    if (cap.contextLine) {
      setText((cur) => (cur.trim() ? `${cur}\n${cap.contextLine}` : cap.contextLine!));
    }
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [addImageByPath, inputRef, onError]);

  const restorePaths = useCallback(
    (paths: readonly string[]) => {
      revokeAllBlobs();
      setImages([]);
      setViewingPath(null);
      for (const p of paths) void addImageByPath(p, draftKeyRef.current);
    },
    [addImageByPath, revokeAllBlobs],
  );

  const clearSlot = useCallback(
    (revokeBlobs = true) => {
      setText("");
      if (revokeBlobs) revokeAllBlobs();
      setImages([]);
      setViewingPath(null);
      setImageNote(null);
      clearComposerDraft(draftKeyRef.current);
      if (inputRef.current) inputRef.current.style.height = "";
    },
    [inputRef, revokeAllBlobs],
  );

  const prevKeyRef = useRef<string | null | undefined>(undefined);
  const hydratedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const nextKey = draftKey;
    const prevKey = prevKeyRef.current;
    prevKeyRef.current = nextKey;

    if (prevKey === undefined) {
      const saved = readComposerDraft(nextKey);
      if (saved) {
        if (!textRef.current) setText(saved.text);
        if (saved.paths.length > 0 && imagesRef.current.length === 0) {
          for (const p of saved.paths) void addImageByPath(p, nextKey);
        }
      }
      hydratedKeyRef.current = nextKey;
      return;
    }

    if (prevKey === nextKey) {
      hydratedKeyRef.current = nextKey;
      return;
    }

    if (prevKey) {
      writeComposerDraft(prevKey, {
        text: textRef.current,
        paths: imagesRef.current.map((x) => x.path),
      });
    }
    onSlotSwitchRef.current?.();
    revokeAllBlobs();
    setImages([]);
    setViewingPath(null);
    setImageNote(null);
    const saved = readComposerDraft(nextKey);
    setText(saved?.text ?? "");
    if (saved?.paths.length) {
      for (const p of saved.paths) void addImageByPath(p, nextKey);
    }
    hydratedKeyRef.current = nextKey;
  }, [draftKey, addImageByPath, revokeAllBlobs]);

  useEffect(() => {
    if (!draftKey || hydratedKeyRef.current !== draftKey) return;
    writeComposerDraft(draftKey, {
      text,
      paths: images.map((x) => x.path),
    });
  }, [draftKey, text, images]);

  return {
    text, setText, textRef, images, setImages, imagesRef,
    viewingPath, setViewingPath, imageNote, setImageNote, markCounterRef,
    revokeBlobUrl, revokeAllBlobs, addImageByPath, addImageFile, addPickedPaths,
    removeImage, pickFiles, captureScreen, restorePaths, clearSlot,
  };
}

/** 聊天流滚动条闲置淡出标记（供项目群与负责人私聊共用，避免重复写定时器） */
export function markChatScrolling(
  el: HTMLElement,
  idleRef: MutableRefObject<ReturnType<typeof setTimeout> | null>,
) {
  el.dataset.scrolling = "1";
  if (idleRef.current) clearTimeout(idleRef.current);
  idleRef.current = setTimeout(() => {
    delete el.dataset.scrolling;
  }, 900);
}
