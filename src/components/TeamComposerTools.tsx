import { useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  AtSign,
  BookmarkPlus,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  Plus,
  Scan,
  Search,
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
  clearComposerStash,
  readComposerStash,
  stashPreviewText,
  writeComposerStash,
  type ComposerDraft,
} from "../composer-drafts";
import { saveClipboardImage } from "../clipboard-image";
import { exportMarkup, nextMarkNumber, type Markup } from "../image-markup";
import { formatCaptureContextLine, useScreenCaptureStore } from "../screen-capture";
import { effortDepth, effortTone, type EffortTone } from "../effort-depth";
import {
  CHAT_OUTLINE_MIN_TURNS,
  pickVisibleOutlineMessageIndex,
  type ChatOutlineItem,
  type OutlineMessageProbe,
} from "../chat-outline";
import ChatOutlineButton from "./ChatOutlineButton";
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

/** 语音口述输入 hook（复用主聊天层 voice-dictation.ts 与系统权限引导） */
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
  onError?: (msg: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [dictating, setDictating] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const baseRef = useRef("");
  const liveRef = useRef("");

  function finalizeDictation() {
    const cleaned = cleanDictatedTranscript(liveRef.current);
    if (cleaned) {
      setValue(mergeDictatedSegment(baseRef.current, cleaned));
    }
    liveRef.current = "";
    setDictating(false);
  }

  function stopDictation() {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      try {
        rec.stop();
      } catch {
        // 忽略已停止异常
      }
    }
    finalizeDictation();
  }

  useEffect(
    () => () => {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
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
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("unsupported", IS_MAC),
        onRetry: () => toggleDictation(),
      });
      return;
    }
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
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("unsupported", IS_MAC),
        onRetry: () => toggleDictation(),
      });
    }
  }

  return { dictating, toggleDictation, stopDictation };
}

/** 草稿暂存箱 hook（复用主聊天层 composer-drafts.ts，支持安全互换不丢草稿） */
export function useTeamComposerStash({
  stashKey,
  text,
  setText,
  paths,
  onRestorePaths,
  inputRef,
}: {
  stashKey: string | null;
  text: string;
  setText: (next: string) => void;
  paths?: readonly string[];
  onRestorePaths?: (paths: readonly string[]) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [stashed, setStashed] = useState<ComposerDraft | null>(() => readComposerStash(stashKey));

  useEffect(() => {
    setStashed(readComposerStash(stashKey));
  }, [stashKey]);

  function stashNow() {
    const cleanPaths = (paths ?? []).filter(Boolean);
    if (!text.trim() && cleanPaths.length === 0) return;
    const prev = stashed;
    const saved: ComposerDraft = { text, paths: cleanPaths, updatedAt: Date.now() };
    setStashed(saved);
    writeComposerStash(stashKey, saved);
    if (prev) {
      setText(prev.text);
      onRestorePaths?.(prev.paths);
    } else {
      setText("");
      onRestorePaths?.([]);
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function restoreNow() {
    if (!stashed) return;
    const toRestore = stashed;
    const cleanPaths = (paths ?? []).filter(Boolean);
    if (text.trim() || cleanPaths.length > 0) {
      const swap: ComposerDraft = { text, paths: cleanPaths, updatedAt: Date.now() };
      setStashed(swap);
      writeComposerStash(stashKey, swap);
    } else {
      setStashed(null);
      clearComposerStash(stashKey);
    }
    setText(toRestore.text);
    onRestorePaths?.(toRestore.paths);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function discardStash() {
    setStashed(null);
    clearComposerStash(stashKey);
  }

  return { stashed, stashNow, restoreNow, discardStash };
}

/** 框沿栖息宠物 hook（项目群 / 负责人私聊共用，同步设置页开关、打字跟敲节拍与思考档晶体色） */
export function useTeamComposerPet({
  enabled,
  typing,
  running,
  awaiting = false,
  yielding = false,
  effort,
  effortLevels,
}: {
  enabled: boolean;
  typing: boolean;
  running: boolean;
  awaiting?: boolean;
  yielding?: boolean;
  effort?: string | null;
  effortLevels?: readonly string[];
}) {
  const composerPetOn = useAppStore((s) => s.settings?.composerPet ?? true);
  const [keyBeat, setKeyBeat] = useState(0);
  const lastBeatAtRef = useRef(0);

  function triggerKeyBeat() {
    const now = performance.now();
    if (now - lastBeatAtRef.current < 35) return;
    lastBeatAtRef.current = now;
    setKeyBeat((n) => n + 1);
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
      running={running}
      awaiting={awaiting}
      effortHigh={tone === "high" || tone === "extra"}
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

  return { hasPet, petNode, effortToneValue: tone, triggerKeyBeat };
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

/** 框上方暂存草稿条（与 ChatComposer 同款） */
export function TeamComposerStashBar({
  stashed,
  hasDraft,
  onRestore,
  onDiscard,
}: {
  stashed: ComposerDraft | null;
  hasDraft: boolean;
  onRestore: () => void;
  onDiscard: () => void;
}) {
  if (!stashed) return null;
  return (
    <div
      data-testid="team-composer-stash-bar"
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

/** 输入框右侧轻量工具组：语音口述麦克风 + 暂存草稿钮（紧邻发送块） */
export function TeamComposerTrailingTools({
  dictating,
  disabled = false,
  onToggleVoice,
  hasDraft,
  hasStash,
  onStash,
}: {
  dictating: boolean;
  disabled?: boolean;
  onToggleVoice: () => void;
  hasDraft: boolean;
  hasStash: boolean;
  onStash: () => void;
}) {
  return (
    <>
      {hasDraft && (
        <button
          type="button"
          data-testid="team-composer-stash"
          disabled={disabled}
          onClick={onStash}
          title={hasStash ? "暂存当前内容并与暂存草稿互换" : "暂存当前草稿，先插播短句稍后放回"}
          aria-label={hasStash ? "与暂存草稿互换" : "暂存当前草稿"}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l2 disabled:opacity-40"
        >
          <Archive size={13.5} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        data-testid="team-composer-voice"
        disabled={disabled}
        onClick={onToggleVoice}
        aria-pressed={dictating}
        aria-label={dictating ? "停止语音输入" : "语音输入"}
        title={dictating ? "点击停止语音输入" : "语音口述输入（自动顺句清理）"}
        className={`inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-40 ${
          dictating
            ? "bg-cta/15 text-cta-pill-text hover:bg-cta/25"
            : "text-l4 hover:bg-hover hover:text-l2"
        }`}
      >
        {dictating ? (
          <MicOff size={13.5} strokeWidth={1.9} aria-hidden="true" />
        ) : (
          <Mic size={13.5} strokeWidth={1.8} aria-hidden="true" />
        )}
      </button>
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
                <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded bg-cta px-1 text-[10px] font-semibold leading-tight text-cta-text">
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

export interface TeamOutlineEntry {
  index: number;
  prompt: string;
  reply: string;
  timestamp?: string | null;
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

/** 绑定 ⌘F / Ctrl+F 站内查找快捷键（焦点在弹窗、代码编辑器或终端里时不拦截） */
export function useTeamFindShortcut(enabled: boolean, onOpen: () => void) {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if ((IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        const target = e.target as HTMLElement | null;
        if (target?.closest(".monaco-editor, .xterm, [role='dialog']")) return;
        e.preventDefault();
        e.stopPropagation();
        onOpenRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}

function summarizeOutlineText(raw: string, maxLen: number): string {
  const clean = raw
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[#>*_~\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function scrollToOutlineIndex(scrollEl: HTMLElement | null, idx: number) {
  const node = scrollEl?.querySelector<HTMLElement>(`[data-outline-msg="${idx}"]`);
  if (!node) return;
  node.scrollIntoView({ block: "start", behavior: "smooth" });
}

/** 项目群与负责人私聊复用的左缘极细提问刻度轨（≥4 轮提问自动出现，与主聊天层 ChatOutlineButton 同源） */
export function TeamChatOutlineRail({
  scrollRef,
  entries,
  hidden = false,
  onEnsureVisible,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  entries: readonly TeamOutlineEntry[];
  hidden?: boolean;
  onEnsureVisible?: (index: number) => void;
}) {
  const entriesSig = entries.map((e) => `${e.index}:${e.prompt.length}:${e.reply.length}`).join("|");
  const items: ChatOutlineItem[] = useMemo(() => {
    const valid = entries.filter((e) => e.prompt.trim().length > 0);
    return valid.map((e, pos) => {
      const promptClean = summarizeOutlineText(e.prompt, 120);
      return {
        turn: pos + 1,
        messageIndex: e.index,
        endMessageIndex: e.index,
        label: summarizeOutlineText(e.prompt, 42),
        promptPreview: promptClean,
        fullText: e.prompt.trim(),
        replyPreview: summarizeOutlineText(e.reply, 180),
        timestamp: e.timestamp ?? null,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entriesSig]);

  const [viewportHeight, setViewportHeight] = useState(0);
  const [activeIndex, setActiveIndex] = useState(() => items[items.length - 1]?.messageIndex ?? -1);
  const lockUntilRef = useRef(0);

  useEffect(() => {
    if (items.length === 0) {
      setActiveIndex(-1);
      return;
    }
    setActiveIndex((cur) => (items.some((x) => x.messageIndex === cur) ? cur : items[items.length - 1]!.messageIndex));
  }, [items]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || items.length < CHAT_OUTLINE_MIN_TURNS) return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      if (performance.now() < lockUntilRef.current) return;
      const boxRect = el.getBoundingClientRect();
      const probes: OutlineMessageProbe[] = [];
      for (const node of el.querySelectorAll<HTMLElement>("[data-outline-msg]")) {
        const idx = Number(node.dataset.outlineMsg);
        if (!Number.isFinite(idx)) continue;
        const r = node.getBoundingClientRect();
        probes.push({ messageIndex: idx, top: r.top - boxRect.top, bottom: r.bottom - boxRect.top });
      }
      const next = pickVisibleOutlineMessageIndex(items, probes, {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      });
      if (next >= 0) setActiveIndex(next);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(sync);
    };
    const measure = () => {
      setViewportHeight(el.clientHeight);
      schedule();
    };
    measure();
    el.addEventListener("scroll", schedule, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
      el.removeEventListener("scroll", schedule);
      ro?.disconnect();
    };
  }, [scrollRef, items]);

  if (hidden || items.length < CHAT_OUTLINE_MIN_TURNS) return null;

  return (
    <ChatOutlineButton
      items={items}
      activeIndex={activeIndex}
      viewportHeight={viewportHeight}
      onJump={(idx) => {
        lockUntilRef.current = performance.now() + 450;
        setActiveIndex(idx);
        onEnsureVisible?.(idx);
        requestAnimationFrame(() => scrollToOutlineIndex(scrollRef.current, idx));
      }}
    />
  );
}

/** 负责人私聊内置 ⌘F / Ctrl+F 悬浮查找条（按关键词命中并跳转到对应问答） */
export function TeamChatFindBar({
  open,
  onOpen,
  onClose,
  scrollRef,
  entries,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  scrollRef: RefObject<HTMLDivElement | null>;
  entries: readonly TeamOutlineEntry[];
}) {
  const [query, setQuery] = useState("");
  const [hitPos, setHitPos] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useTeamFindShortcut(entries.length > 0, () => {
    onOpen();
    requestAnimationFrame(() => inputRef.current?.focus());
  });

  useEffect(() => {
    if (open) requestAnimationFrame(() => inputRef.current?.focus());
    else setQuery("");
  }, [open]);

  const entriesSig = entries.map((e) => `${e.index}:${e.prompt.length}:${e.reply.length}`).join("|");
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [] as number[];
    return entries
      .filter((e) => `${e.prompt}\n${e.reply}`.toLowerCase().includes(q))
      .map((e) => e.index);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, entriesSig]);

  useEffect(() => {
    setHitPos(0);
    if (matches.length > 0) scrollToOutlineIndex(scrollRef.current, matches[0]!);
  }, [matches, scrollRef]);

  if (!open) return null;

  const step = (delta: number) => {
    if (matches.length === 0) return;
    const next = (hitPos + delta + matches.length) % matches.length;
    setHitPos(next);
    scrollToOutlineIndex(scrollRef.current, matches[next]!);
  };

  return (
    <div
      role="search"
      aria-label="查找私聊记录"
      data-testid="team-chat-find"
      className="ccode-float-surface ccode-composer-popover absolute right-4 top-2 z-30 flex items-center gap-1.5 rounded-lg border border-field px-2.5 py-1.5 text-xs"
    >
      <Search size={12.5} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-l4" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
        }}
        placeholder="查找这段私聊…"
        aria-label="查找关键词"
        className="w-44 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
      />
      {query.trim() && (
        <span className="shrink-0 font-mono text-micro tabular-nums text-l4">
          {matches.length === 0 ? "0 / 0" : `${hitPos + 1} / ${matches.length}`}
        </span>
      )}
      <button
        type="button"
        disabled={matches.length === 0}
        onClick={() => step(-1)}
        aria-label="上一处"
        className="inline-flex size-5 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1 disabled:opacity-35"
      >
        <ArrowUp size={12} strokeWidth={2} aria-hidden="true" />
      </button>
      <button
        type="button"
        disabled={matches.length === 0}
        onClick={() => step(1)}
        aria-label="下一处"
        className="inline-flex size-5 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1 disabled:opacity-35"
      >
        <ArrowDown size={12} strokeWidth={2} aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭查找"
        className="inline-flex size-5 items-center justify-center rounded text-l3 hover:bg-hover hover:text-l1"
      >
        <X size={12} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}
