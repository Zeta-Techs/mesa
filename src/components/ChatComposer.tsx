import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  AtSign,
  BookmarkPlus,
  History,
  KeyRound,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  MessagesSquare,
  MessageSquareText,
  Paperclip,
  Plus,
  Scan,
  Smartphone,
  Square,
  TriangleAlert,
  Users,
  X,
  Quote,
} from "lucide-react";
import type { ConversationPageDto, McpServerDto, SessionMetaDto, SkillDto } from "../types";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import {
  assembleSpeechTranscript,
  cleanDictatedTranscript,
  getSpeechRecognitionCtor,
  mergeDictatedSegment,
  voiceErrorMessage,
  type SpeechRecognitionLike,
} from "../voice-dictation";
import { detectSystemPermissionKind } from "../system-permissions";
import { openSystemPermissionGuide } from "./SystemPermissionDialog";
import { sessionDisplayTitle } from "../quick-chat";
import {
  extractSessionExcerpt,
  formatSessionMentionsContext,
  matchSessionMentions,
  MAX_LINKED_SESSIONS,
  removeMentionToken,
  sessionRefKey,
  type LinkedSessionRef,
} from "../session-mention";
import type { SearchResultDto } from "./FileTree";
import {
  applyMention,
  armedMentionAt,
  filterMesaCommands,
  typedMentionAt,
  type MesaCommand,
} from "../composer-assist";
import { firstImageItem, imageExtFromMime } from "../terminal-input";
import { saveClipboardImage } from "../clipboard-image";
import {
  filterSlashCommands,
  mergeSlashCommands,
  slashQueryOf,
  type DynamicSlashCommand,
} from "../slash-commands";
import { imeBlocksEnter } from "../ime-guard";
import { escInterruptSafe } from "../agent-caps";
import InsertMenuItems from "./InsertMenuItems";
import ImageModelMark from "./ImageModelMark";
import { usePhoneDropStore } from "../phone-drop-store";
import type { PhoneItem } from "../phone-drop";
import { formatCaptureContextLine, useScreenCaptureStore } from "../screen-capture";
import SecretInputModal from "./SecretInputModal";
import ChatImageStage, { MarkupLayer } from "./ChatImageStage";
import { appendMarkRef, exportMarkup, nextMarkNumber, type Markup } from "../image-markup";
import { attachmentLines, composerImageKind, isInspectionImage, schematicSourceOf } from "../chat-image";
import { cachedImageDims, cachedImageUrl, releaseImageUrl, retainImageUrl } from "../image-cache";
import { docThumb, docThumbKind, docTypeLabel } from "../doc-thumb";
import { FileTypeGlyph } from "./FileTypeMark";
import ProjectFilePicker from "./ProjectFilePicker";
import { quotePayload, type ChatQuote } from "../chat-navigation";
import { applyPrompt, filterPrompts, promptLabel, promptPreview, type PromptItem } from "../prompts";
import { usePromptStore } from "../prompt-store";
import { useAppStore } from "../store";
import { parseBtwInput } from "../chat-aside";
import ComposerAura from "./ComposerAura";
import ComposerPet from "./ComposerPet";
import { FULL_ACCESS_SURGE_MS, type ComposerMeterPreview } from "../composer-aura";
import type { EffortTone } from "../effort-depth";
import {
  clearComposerDraft,
  clearComposerStash,
  formatByteSize,
  isDraftEmpty,
  migrateComposerDraft,
  migrateComposerStash,
  readComposerDraft,
  readComposerStash,
  stashPreviewText,
  writeComposerDraft,
  writeComposerStash,
  type ComposerDraft,
} from "../composer-drafts";

/** 按扩展名认图片附件（选来的、读不出缩略图的也要算） */
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|tiff?)$/i;

/** 附件不用了：自己建的 object URL 释放，从聊天图片缓存借来的还回去 */
function dropUrl(a: { url: string | null; shared?: boolean }) {
  if (!a.url) return;
  if (a.shared) releaseImageUrl(a.url);
  else URL.revokeObjectURL(a.url);
}

/** 带附件的插入：正文进输入框，paths 按路径成附件卡（编辑后重发还原的图、拖进来的文件；图片与 PDF 补缩略图） */
export interface ComposerSeed {
  text: string;
  paths: readonly string[];
  /** 点了对话里的图「接着改」（2026-10-25）：这张图成附件后直接展开看图标注台，按改图口径（提示、占位字、发送时附原图） */
  edit?: string;
  quote?: ChatQuote;
}
/**
 * 出图模式（2026-11-24，components/ChatImageGen.tsx useChatImageGen 给）：开着时框上方画胶囊，
 * 发出去前由 wrap 在描述前加固定写法那一行（拦下时返回原因）
 */
export interface ComposerImageGen {
  on: boolean;
  /** 这一句会用的出图模型（对话里选的，否则连接页默认；没有为 null）：「+」菜单「画图」按它画厂商标识 */
  model: string | null;
  setOn: (on: boolean) => void;
  /** 点对话里一张普通图「改图」进来：打开出图；对比后挑中其中一张时胶囊回到出它的那个模型 */
  onEditImage: (path: string) => void;
  /** 「+」旁边的小胶囊（模型、换模型、退出）；on 时画进输入框那一排（2026-11-24 用户选：不在框上方另起一条） */
  pill: ReactNode;
  /** 有问题时框里一行小字（缺模型、没开技能等）；没问题为 null */
  issue: ReactNode | null;
  /** 发之前要那一行固定写法：text = 人写的那句，edit = 带着接着改的图（写「改图」）；拦下时给原因 */
  directive: (text: string, edit: boolean) => { line: string } | { error: string };
  /** 发出去了：said = 人写的那句（没调用出图工具时放回输入框用） */
  onSent: (said: string) => void;
}
/** 框上方一行提示：一句话 + 几个小按钮（primary = 推荐的那个，描边） */
export interface ComposerNotice {
  text: string;
  title?: string;
  actions: { label: string; onClick: () => void; primary?: boolean }[];
}
/** 文件卡左边没有首页预览时的类型图标（同文件列表的线条图标 + 识别色，不铺色块） */
function FileKindBlock({ path }: { path: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-full w-10 shrink-0 items-center justify-center border-r border-hairline"
    >
      <FileTypeGlyph path={path} size={16} />
    </span>
  );
}

/** 切到完全访问时沿框扫光亮多久（与 App.css ccode-aura-surge-beam / ccode-perm-flash 动画时长一致） */
const TONE_FLASH_MS = FULL_ACCESS_SURGE_MS;

/**
 * 完全访问的提醒只在「切到」这一档时亮一下（用户：常驻显得输入框花哨）；挂载时已是完全访问不亮。
 * 输入框上沿细线与底下那行的权限字（2026-10-23：平时灰字，切到时同步亮一下 caution）各调一次，同一次提交里一起翻。
 * 单独用输入框（没有聊天层）时按档位变化认；聊天层里改用 useFlashOnSeq，只认人亲手换档（见下）
 */
export function useToneFlash(tone: "full" | "discuss" | null): boolean {
  const [flash, setFlash] = useState(false);
  const prevRef = useRef(tone);
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = tone;
    if (tone !== "full" || prev === "full") {
      setFlash(false);
      return;
    }
    setFlash(true);
    const timer = setTimeout(() => setFlash(false), TONE_FLASH_MS);
    return () => clearTimeout(timer);
  }, [tone]);
  return flash;
}

/**
 * 聊天层的完全访问提醒：只在人亲手切到完全访问（权限菜单、模型菜单、⇧Tab）时亮一下，`seq` 每次加一。
 * 切换对话、对话刚打开时档位读进来（null → full）都不亮（2026-10-25 用户：每切一段对话都亮一下很难看）
 */
export function useFlashOnSeq(seq: number): boolean {
  const [flash, setFlash] = useState(false);
  const prevRef = useRef(seq);
  useEffect(() => {
    if (prevRef.current === seq) return;
    prevRef.current = seq;
    setFlash(true);
    const timer = setTimeout(() => setFlash(false), TONE_FLASH_MS);
    return () => clearTimeout(timer);
  }, [seq]);
  return flash;
}

/**
 * 发送钮 = Mesa 图标里 M▁ 那块光标（2026-10-22 用户：圆形按钮做成图标里的小方块）：横向圆角块，
 * 没字是灰块，有字亮成琥珀带一点余辉。样式在 App.css .ccode-send-block（data-state）
 */
function SendBlock({
  disabled,
  busy,
  queued = false,
  queuedTitle,
  queuedLabel,
  stop,
  onClick,
}: {
  disabled: boolean;
  busy: boolean;
  queued?: boolean;
  queuedTitle?: string;
  queuedLabel?: string;
  /** 正在生成：同一个按钮变停止钮（不换节点，才有 ready → sending → stop 的连续过渡） */
  stop?: { title?: string | null };
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={stop ? false : disabled}
      onClick={onClick}
      // 发出后还在交（写进终端 / 起进程）的那段：半透明琥珀 + 实心方块（sending），与停止块同一副样子，
      // 只暗一档——不在这段落回灰块再等 running 翻真换琥珀，发送钮全程不脱琥珀色（2026-10-28 用户）
      data-state={stop ? "stop" : disabled ? (busy ? "sending" : "empty") : "ready"}
      title={
        stop
          ? (stop.title ?? "暂停当前生成（往终端发送 Esc；会话保留，可继续输入）")
          : queued
            ? (queuedTitle ?? "排队：这一轮结束后处理（Enter 也是）")
            : busy
              ? "正在发送…"
              : "Enter 发送 · Shift+Enter 换行"
      }
      aria-label={stop ? "暂停当前生成" : queued ? (!queuedLabel || queuedLabel === "排队" ? "排队发送" : queuedLabel) : "发送"}
      aria-busy={(!stop && busy) || undefined}
      className="ccode-send-block"
    >
      {/* 两个图标叠着，随 data-state 交叉淡入淡出（App.css .ccode-send-arrow / .ccode-send-stop） */}
      <ArrowUp size={13} strokeWidth={2.4} aria-hidden="true" className="ccode-send-arrow" />
      <Square size={8} strokeWidth={0} fill="currentColor" aria-hidden="true" className="ccode-send-stop" />
    </button>
  );
}

/**
 * 「+」添加菜单（docs/design-chat-layer.md §4.1，2026-10-17 第二期）：文件或图片 / 引用项目文件 / 技能 / MCP。
 * 原先只能插技能、MCP，加文件只能拖或粘，用户不知道能给 AI 文件。
 */
function AddMenu({
  skills,
  mcps,
  disabled,
  canMention,
  onInsert,
  onPickFiles,
  onScreenCapture,
  capturingScreen = false,
  onInjectSecret,
  onMention,
  onMentionSession,
  onPhone,
  prompts,
  onPrompt,
  onManagePrompts,
  canSavePrompt,
  imageGen = null,
  onAside = null,
  onInviteMember = null,
  canStash = false,
  hasStash = false,
  onStash = null,
}: {
  skills: SkillDto[];
  mcps: McpServerDto[];
  disabled: boolean;
  /** 有工作目录才能引用项目文件 */
  canMention: boolean;
  onInsert: (text: string) => void;
  onPickFiles: () => void;
  /** 「随手抓屏」：收起窗口框选屏幕/应用窗口，截图与窗口来源一起附进输入框 */
  onScreenCapture: () => void;
  capturingScreen?: boolean;
  /** 「注入临时口令」：防泄露口令输入弹层，明文不进对话记录 */
  onInjectSecret: () => void;
  onMention: () => void;
  /** 「引用历史对话」：在输入框补入 @ 并拉起历史对话检索 */
  onMentionSession: () => void;
  /** 「从手机添加」：扫码传照片 / 文件 / 一句话，收到的直接附到这个输入框 */
  onPhone: () => void;
  /** 常用提示词（2026-10-30）：点名字填进输入框；canSavePrompt = 输入框里有字，可「存成提示词」 */
  prompts: readonly PromptItem[];
  onPrompt: (p: PromptItem) => void;
  onManagePrompts: (saveCurrent: boolean) => void;
  canSavePrompt: boolean;
  /** 出图模式开关（没有就不出这一项） */
  imageGen?: { on: boolean; model: string | null; toggle: () => void } | null;
  /** 侧边「问它一句（不打断）」入口（没有就不出这一项） */
  onAside?: (() => void) | null;
  /** 拉人一起聊（多人对话第一期）：没有就不出这一项 */
  onInviteMember?: (() => void) | null;
  /** 草稿暂存箱：当前有输入内容时可一键收起（已有暂存时则互换） */
  canStash?: boolean;
  hasStash?: boolean;
  onStash?: (() => void) | null;
}) {
  const [open, setOpen] = useState(false);
  // 菜单开着时提示词首次读盘（之后全应用共用一份）
  useEffect(() => {
    if (open) void usePromptStore.getState().ensureLoaded();
  }, [open]);
  const row =
    "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-l2 hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-40";

  return (
    <span className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        className={`inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-l1 disabled:cursor-not-allowed disabled:opacity-40 ${
          open ? "bg-hover text-l1" : "text-l3"
        }`}
        title="添加文件、引用项目文件、提示词、技能或 MCP"
        aria-label="添加"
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
          <ul className="absolute bottom-full left-0 z-50 mb-2 max-h-80 w-72 overflow-auto rounded-lg border border-field ccode-float-surface ccode-menu-surface p-1">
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
                文件或图片
                <span className="ml-auto text-micro text-l4">也可以拖进来、粘贴</span>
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
                <Scan size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                {capturingScreen ? "正在抓屏…" : "随手抓屏"}
                <span className="ml-auto text-micro text-l4">框选区域或点选窗口</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className={row}
                onClick={() => {
                  setOpen(false);
                  onInjectSecret();
                }}
              >
                <KeyRound size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                注入临时口令
                <span className="ml-auto text-micro text-l4">不进对话记录，防泄露</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className={row}
                onClick={() => {
                  setOpen(false);
                  onPhone();
                }}
              >
                <Smartphone size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                从手机添加
                <span className="ml-auto text-micro text-l4">扫码传照片和文件</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className={row}
                disabled={!canMention}
                title={canMention ? "从这个项目里挑文件；也可以在输入框里打 @ 搜" : "先选项目或文件夹"}
                onClick={() => {
                  setOpen(false);
                  onMention();
                }}
              >
                <AtSign size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                引用项目文件
                <span className="ml-auto font-mono text-micro text-l4">@</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className={row}
                title="引用另一条历史对话的结论作为本次背景，也可以直接打 @ 搜标题"
                onClick={() => {
                  setOpen(false);
                  onMentionSession();
                }}
              >
                <History size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                引用历史对话
                <span className="ml-auto font-mono text-micro text-l4">@</span>
              </button>
            </li>
            {imageGen && (
              <li>
                <button
                  type="button"
                  className={row}
                  onClick={() => {
                    setOpen(false);
                    imageGen.toggle();
                  }}
                >
                  <ImageModelMark model={imageGen.model} size={14} className="text-l3" />
                  {imageGen.on ? "退出画图" : "画图"}
                  <span className="ml-auto text-micro text-l4">{imageGen.on ? "回到普通对话" : "用出图模型画"}</span>
                </button>
              </li>
            )}
            {onAside && (
              <li>
                <button
                  type="button"
                  className={row}
                  onClick={() => {
                    setOpen(false);
                    onAside();
                  }}
                >
                  <MessagesSquare size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                  问它一句
                  <span className="ml-auto text-micro text-l4">/btw · 不打断</span>
                </button>
              </li>
            )}
            {onInviteMember && (
              <li>
                <button
                  type="button"
                  data-composer-invite-member="1"
                  className={row}
                  onClick={() => {
                    setOpen(false);
                    onInviteMember();
                  }}
                >
                  <Users size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                  拉人一起聊
                  <span className="ml-auto text-micro text-l4">只读成员 · @ 提问</span>
                </button>
              </li>
            )}
            {onStash && canStash && (
              <li>
                <button
                  type="button"
                  className={row}
                  onClick={() => {
                    setOpen(false);
                    onStash();
                  }}
                >
                  <Archive size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                  {hasStash ? "与暂存草稿互换" : "暂存当前草稿"}
                  <span className="ml-auto text-micro text-l4">先插播，稍后放回</span>
                </button>
              </li>
            )}
            <li className="mx-1 my-1 h-px bg-hairline" aria-hidden="true" />
            {/* 常用提示词：点名字把正文填进输入框（不自动发送），最多列 8 条，多了在输入框打 / 搜 */}
            <li className="flex items-center px-2 pb-0.5 pt-1.5 text-micro text-l4">
              <span>提示词</span>
              <button
                type="button"
                className="ml-auto rounded-sm px-1 text-micro text-l4 hover:bg-hover hover:text-l2"
                onClick={() => {
                  setOpen(false);
                  onManagePrompts(false);
                }}
              >
                管理
              </button>
            </li>
            {prompts.slice(0, 8).map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="flex w-full flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left hover:bg-hover"
                  title={p.body}
                  onClick={() => {
                    setOpen(false);
                    onPrompt(p);
                  }}
                >
                  <span className="flex items-center gap-2 text-xs text-l1">
                    <MessageSquareText size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                    <span className="truncate">{promptLabel(p)}</span>
                  </span>
                  {promptPreview(p) && <span className="truncate pl-[21px] text-micro text-l4">{promptPreview(p)}</span>}
                </button>
              </li>
            ))}
            {prompts.length > 8 && (
              <li className="px-2 py-1 text-micro text-l4">还有 {prompts.length - 8} 条，在输入框打 / 加名字搜</li>
            )}
            <li>
              <button
                type="button"
                className={row}
                disabled={!canSavePrompt}
                title={canSavePrompt ? "把输入框里现在这段存起来，下次直接选" : "先在输入框里写好要存的那段"}
                onClick={() => {
                  setOpen(false);
                  onManagePrompts(true);
                }}
              >
                <BookmarkPlus size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                把输入框存成提示词
              </button>
            </li>
            <li className="mx-1 my-1 h-px bg-hairline" aria-hidden="true" />
            {/* 技能 / MCP 条目与运行页收缩行 / 标签栏 ✦ 同一组件，三处长一样 */}
            <InsertMenuItems
              skills={skills}
              mcps={mcps}
              onSkill={(name) => {
                setOpen(false);
                onInsert(`使用 ${name} 技能：`);
              }}
              onMcp={(name) => {
                setOpen(false);
                onInsert(`使用 ${name} 这个 MCP server 提供的工具：`);
              }}
            />
          </ul>
        </>
      )}
    </span>
  );
}

export default function ChatComposer({
  disabled,
  busy,
  placeholder,
  skills = [],
  mcps = [],
  onSend,
  focusWhen = true,
  agentId,
  seedInsert,
  onSeedConsumed,
  onLocateQuote,
  focusRequest = 0,
  footer,
  running,
  onInterrupt,
  narrow = false,
  cwd = null,
  mesaCommands = [],
  dynamicSlashCommands = null,
  recallHistory = [],
  tone = null,
  toneFlash: toneFlashGiven,
  meterPreview = null,
  onCyclePermission,
  imageWarning = null,
  onImagesChange,
  onDraftChange,
  draftTextRef,
  onImageStageChange,
  queueHint = null,
  stopTitle = null,
  stopViaChannel = false,
  suggestion = null,
  notice = null,
  imageGen = null,
  onAside = null,
  onInviteMember = null,
  multipartyMembers = [],
  floatingFooter = false,
  onEmptySlideSettled,
  draftKey = null,
  queueTray = null,
  onEditLatestQueued = null,
  onImmediateSend = null,
  onTriggerQueuedSendNow = null,
  showPet = false,
  petAwaiting = false,
  petYielding = false,
  effortTone = null,
}: {
  disabled?: boolean;
  busy?: boolean;
  placeholder?: string;
  skills?: SkillDto[];
  mcps?: McpServerDto[];
  onSend: (text: string) => Promise<string | null>;
  /** 按对话持久化草稿键（session:<id> 或 tab:<id>）；切走与重开后自动还原，发送成功后清除 */
  draftKey?: string | null;
  /** 停靠在输入框正上方的待发队列卡（原生模式排队消息） */
  queueTray?: ReactNode;
  /** 输入框全空按 ↑ 时优先进入最新一条 ACP 排队消息的原地编辑；返回 true 表示已接管 */
  onEditLatestQueued?: (() => boolean) | null;
  /** 回合进行中按 ⌘/Ctrl+Enter 且输入框有内容时直接立即发送（停当前轮并发这一句） */
  onImmediateSend?: ((text: string) => Promise<string | null>) | null;
  /** 回合进行中按 ⌘/Ctrl+Enter 且输入框为空时触发当前队首「立即发送」；返回 true 表示已触发 */
  onTriggerQueuedSendNow?: (() => boolean) | null;
  /** 聊天层常驻挂载仅隐藏后，可见性翻转时重新聚焦输入框（替代挂载期一次性 autofocus） */
  focusWhen?: boolean;
  /** 当前 Agent id：斜杠命令面板按 Agent 出命令清单 */
  agentId?: string | null;
  /** 拖入文件等外部插入：追加到输入框并消费；对象形式（编辑后重发）里的图片还原成附件缩略卡 */
  seedInsert?: string | ComposerSeed | null;
  onSeedConsumed?: () => void;
  onLocateQuote?: (quote: ChatQuote) => boolean;
  focusRequest?: number;
  /** 框下轻量控件行（左：权限 · 项目 · 分支/改动，右：上下文 · 额度 · 模型）；统一贴在输入框正下方 */
  footer?: ReactNode;
  /** 正在生成：发送钮本体变成「进行中」停止钮（符号），点击走 onInterrupt。
   *  进程活着但停在提示符时不要传 true——那时要点发送，Esc 会误伤 TUI。
   *  Grok Build 不适用（非 prompt 态 Esc 会退出整进程），调用方按 Agent 过滤。 */
  running?: boolean;
  /** 聊天空态居中时收窄到约 720px（与问候、起手提示同宽）；开聊后回到正常宽度 */
  narrow?: boolean;
  /** 暂停当前生成（往终端写 Esc——不是退出会话；输入文字后仍可用 Enter 发送） */
  onInterrupt?: () => void;
  /** 工作目录：@ 引用项目文件在这里搜 */
  cwd?: string | null;
  /** 斜杠面板上半组「Mesa」操作（由 Mesa 执行，不写进终端） */
  mesaCommands?: MesaCommand[];
  /** CLI 原生协议实时通告的斜杠命令清单（ACP available_commands_update / Claude init） */
  dynamicSlashCommands?: readonly DynamicSlashCommand[] | null;
  /** 自己发过的话（最近的在前）：输入框为空时按 ↑ 取第一条，接着 ↑ / ↓ 在这串里走 */
  recallHistory?: readonly string[];
  /** 权限写在输入框本身上（2026-10-22）：切到完全访问时上沿亮一下 caution 细线再淡掉（不常驻）；只讨论虚线框。其余档不加任何东西 */
  tone?: "full" | "discuss" | null;
  /** 聊天层给定的「细线现在亮不亮」（只认人亲手换档，useFlashOnSeq）；不给时按 tone 变化自己认 */
  toneFlash?: boolean;
  /** 悬停底部上下文 / 订阅额度 / 钱包余额圆环时，在输入框上方光学刻度尺点亮的实时读数 */
  meterPreview?: ComposerMeterPreview | null;
  /** ⇧Tab 轮换权限档（只在开聊前给；开聊后换档要重开，不走快捷键） */
  onCyclePermission?: () => void;
  /** 输入框里有图、而当前模型看不了图时的一句提示（模型能力库判定，调用方给） */
  imageWarning?: string | null;
  /** 附件里有没有图片（给调用方判断要不要查模型能不能看图） */
  onImagesChange?: (kind: "plain" | "marks" | null) => void;
  /** 输入框里有没有没发的字或附件 */
  onDraftChange?: (hasDraft: boolean) => void;
  /** 输入框里当前的字，随打随写进这个 ref（不触发调用方重画）；空态「请几家研讨」读它当问题 */
  draftTextRef?: { current: string };
  /** 看图标注台开 / 关（调用方据此把居中空态换成输入框在底部，让图有地方放） */
  onImageStageChange?: (open: boolean) => void;
  /** 生成中停止块旁那组的字：这家 CLI 是「下一步交给它」还是「排队」（mid-turn-send.ts queueSendHint）；blocked 表示当前回合中不能插话 */
  queueHint?: { label: string; title: string; blocked?: boolean } | null;
  /** 停止块的悬停说明（按 Esc 的几家，有排着的话时停下就马上处理那句，mid-turn-send.ts stopTitle） */
  stopTitle?: string | null;
  /** 停止走官方协议通道（原生模式 Grok 等不往终端发 Esc，因此即使 escInterruptSafe 为 false 也可安全停止） */
  stopViaChannel?: boolean;
  /** CLI 猜的下一句（Claude 输入框里那行灰字，prompt-suggestion.ts）：输入框空着时当占位字灰着显示，Tab / → 填入 */
  suggestion?: string | null;
  /** 框上方一行提示 + 几个小按钮（缓存过期先压缩，prompt-cache.ts）；不改发送行为 */
  notice?: ComposerNotice | null;
  /** 出图模式（没有就不出「画图」入口） */
  imageGen?: ComposerImageGen | null;
  /** 侧边「问它一句（不打断）」：不传则不拦截 `/btw`、不在「+」菜单展示入口 */
  onAside?: ((question?: string) => void) | null;
  /** 拉人一起聊（多人对话第一期）：在「+」菜单里打开只读成员选择弹层 */
  onInviteMember?: (() => void) | null;
  /** 本对话已挂入的只读成员：打 `@` 时优先提示点名 */
  multipartyMembers?: readonly { id: string; name: string; model?: string; note?: string | null }[];
  /** 从居中空态滑到底部那 260ms 内，把底栏以绝对定位贴在输入框正下方随盒同滑（落地与状态栏 0px 无缝衔接） */
  floatingFooter?: boolean;
  /** 空态沉底过渡结束后回调，通知调用方把底栏交接给底部状态栏 */
  onEmptySlideSettled?: () => void;
  /** 是否在输入框右上沿边展示可互动栖息宠物（主聊天层开启，并在设置 → 外观受 composerPet 总开关控制） */
  showPet?: boolean;
  /** 宠物是否处于「等你拍板」提醒态 */
  petAwaiting?: boolean;
  /** 右下菜单展开等情况下让宠物临时淡退让位 */
  petYielding?: boolean;
  /** 当前思考档位色调（驱动方案 A 精工微光输入框右沿色与宠物高思考微星点） */
  effortTone?: EffortTone | null;
}) {
  const [value, setValue] = useState("");
  const [quote, setQuote] = useState<ChatQuote | null>(null);
  const [quoteUnavailable, setQuoteUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (focusRequest) ref.current?.focus(); }, [focusRequest]);
  const toneFlashOwn = useToneFlash(tone);
  const toneFlash = toneFlashGiven ?? toneFlashOwn;
  const composerPetOn = useAppStore((s) => s.settings?.composerPet ?? true);
  const petVisible = Boolean(showPet && composerPetOn);
  const [petKeyBeat, setPetKeyBeat] = useState(0);
  const lastPetKeyBeatAtRef = useRef(0);
  function bumpPetKeyBeat() {
    if (!petVisible) return;
    const now = Date.now();
    // 同一按键在输入法组词时可能同时触发 compositionupdate 与 change，35ms 内只记一拍确保左右爪稳定交替
    if (now - lastPetKeyBeatAtRef.current < 35) return;
    lastPetKeyBeatAtRef.current = now;
    setPetKeyBeat((n) => n + 1);
  }
  // WKWebView：确认候选的 Enter 在 compositionend 之后、isComposing 已是 false。
  // 组词开始锁上，compositionend 后再留一帧，让那次 Enter 只上屏不发送。
  const composingLockRef = useRef(false);
  const composingFrameRef = useRef<number | null>(null);

  function lockIme() {
    if (composingFrameRef.current != null) {
      cancelAnimationFrame(composingFrameRef.current);
      composingFrameRef.current = null;
    }
    composingLockRef.current = true;
  }

  function unlockImeAfterFrame() {
    composingLockRef.current = true;
    composingFrameRef.current = requestAnimationFrame(() => {
      composingLockRef.current = false;
      composingFrameRef.current = null;
    });
  }

  useEffect(
    () => () => {
      if (composingFrameRef.current != null) {
        cancelAnimationFrame(composingFrameRef.current);
      }
    },
    [],
  );
  // 图片附件（缩略卡）：粘贴的图片经 save_clipboard_image 落盘后按路径随消息发送，
  // url 是缩略图（粘贴的是本地 object URL，其余经 read_image_bytes 读成 data URL），点开看大图
  // url 为 null = 不是图片或读不出缩略图（HEIC、白名单外）：显示文件名卡
  // phoneId：「从手机添加」送来的（× 掉时退回手机列表的「还没处理」）
  // markup：在看图标注台上画的标注（原图坐标，path 仍指原图；发送时才生成标注图替换这一行路径）
  // thumb：文档首页预览（PDF / Word / 表格）——不是图片，不算「有图」、不进看图标注台
  // edit：从对话里点进来接着改的图（标注台给改图提示与常用说法；标过的话发送时另写一行原图路径，AI 改图要用原图）
  // shared：url 是从聊天图片缓存借来的（image-cache），用完还回去，不能自己 revoke
  const [attachments, setAttachments] = useState<
    {
      path: string;
      url: string | null;
      phoneId?: string;
      markup?: Markup;
      thumb?: string;
      edit?: boolean;
      shared?: boolean;
      size?: number | null;
    }[]
  >([]);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const valueRef = useRef(value);
  valueRef.current = value;
  const quoteRef = useRef(quote);
  quoteRef.current = quote;
  const draftKeyRef = useRef<string | null>(draftKey);
  draftKeyRef.current = draftKey;
  const prevDraftKeyRef = useRef<string | null | undefined>(undefined);
  const hydratedDraftKeyRef = useRef<string | null | undefined>(undefined);
  // 卸载时回收所有 object URL（借来的还回去），并将当前对话草稿即时落盘
  useEffect(
    () => () => {
      if (draftKeyRef.current) {
        writeComposerDraft(draftKeyRef.current, {
          text: valueRef.current,
          paths: attachmentsRef.current.map((a) => a.path),
          quote: quoteRef.current,
        });
      }
      attachmentsRef.current.forEach(dropUrl);
    },
    [],
  );
  // 发出去会不会要模型看图：调用方据此查当前模型能不能看图（看不了的在附件下面说一句）。
  // 接着改的图没标过时只交路径给出图工具，不算（composerImageKind）
  const imageKind = composerImageKind(
    attachments.map((a) => ({
      path: a.path,
      isImage: a.url != null || IMAGE_EXT.test(a.path),
      edit: a.edit,
      marked: (a.markup?.marks.length ?? 0) > 0,
    })),
  );
  useEffect(() => {
    onImagesChange?.(imageKind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageKind]);
  // 有没有没发出去的东西（字或附件）：调用方据此决定切走时能不能把这个标签顺手收掉
  const hasDraft = value.trim() !== "" || attachments.length > 0 || quote !== null;
  if (draftTextRef) draftTextRef.current = value;
  useEffect(() => {
    onDraftChange?.(hasDraft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasDraft]);
  // ↑ 一路往回取：-1 = 没在翻；翻出来的那条被改过就退出翻历史，↑ ↓ 回到在文字里移动光标
  const recallIdxRef = useRef(-1);

  function removeAttachment(path: string) {
    const hit = attachmentsRef.current.find((a) => a.path === path);
    if (hit?.phoneId) {
      void invoke<PhoneItem>("phone_drop_set_status", { id: hit.phoneId, status: "new" })
        .then((item) => usePhoneDropStore.getState().patchItem(item))
        .catch(() => undefined);
    }
    setAttachments((cur) => {
      const found = cur.find((a) => a.path === path);
      if (found) dropUrl(found);
      return cur.filter((a) => a.path !== path);
    });
  }

  // ---- 从手机添加：本输入框是接收目标时，收到的东西变成附件卡 / 文字（不自动发送） ----
  const composerId = useId();
  const phoneIsTarget = usePhoneDropStore((s) => s.target?.composerId === composerId);
  const phoneReceiving = usePhoneDropStore((s) => s.status.receiving);
  const phoneDialogOpen = usePhoneDropStore((s) => s.open);
  const phoneReceived = usePhoneDropStore((s) => s.status.received);
  const phoneWho = usePhoneDropStore((s) =>
    s.status.connected ? `${s.status.lastDevice ?? "手机"} 已连上` : "手机接收中",
  );
  const phoneDeliveries = usePhoneDropStore((s) => s.deliveries);
  useEffect(() => {
    const mine = usePhoneDropStore.getState().takeDeliveries(composerId);
    for (const item of mine) {
      if (item.kind === "text") {
        if (item.text) insertResourceText(item.text);
        continue;
      }
      const path = item.path;
      if (!path || attachmentsRef.current.some((a) => a.path === path)) continue;
      setAttachments((cur) => [...cur, { path, url: null, phoneId: item.id }]);
      if (item.kind === "image") loadThumb(path);
      loadFileSize(path);
    }
    // insertResourceText 每次渲染重建，只按送达队列翻转
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phoneDeliveries, composerId]);
  useEffect(() => () => usePhoneDropStore.getState().releaseTarget(composerId), [composerId]);
  function openPhoneDrop() {
    // 有已配对的手机：直接开始接收，不弹窗；没有：弹窗扫码配对
    usePhoneDropStore.getState().openForComposer({ composerId, cwd: cwd ?? null });
  }

  // ---- 防泄露「临时口令输入弹层」 ----
  const [secretModalOpen, setSecretModalOpen] = useState(false);

  // ---- 跨窗口「随手抓一屏」：直接点击或从系统托盘 / 命令面板送来 ----
  const capturingScreen = useScreenCaptureStore((s) => s.capturing);
  const pendingScreenCapture = useScreenCaptureStore((s) => s.pending);
  function applyScreenCapture(path: string, contextLine: string | null) {
    addPathAttachments([path]);
    if (contextLine) {
      setValue((cur) => (cur ? `${cur}\n${contextLine}\n` : `${contextLine}\n`));
    }
    setError(null);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }
  async function handleScreenCapture() {
    try {
      const dto = await useScreenCaptureStore.getState().triggerCapture({ mode: "interactive", hideSelf: true });
      if (!dto || dto.cancelled || !dto.path) return;
      applyScreenCapture(dto.path, formatCaptureContextLine(dto));
    } catch (reason) {
      const msg = String(reason);
      const permKind = detectSystemPermissionKind(msg, "screen_recording");
      if (permKind) {
        setError(null);
        openSystemPermissionGuide(permKind, {
          detail: msg,
          onRetry: () => void handleScreenCapture(),
        });
      } else {
        setError(`随手抓屏失败：${msg}`);
      }
    }
  }
  useEffect(() => {
    if (!pendingScreenCapture || disabled) return;
    const el = ref.current;
    // 只有当前屏幕上真正可见的输入框才认领托盘/命令面板送来的截屏，避免被后台隐藏标签抢走
    if (!el || el.offsetParent === null) return;
    const claimed = useScreenCaptureStore.getState().consume();
    if (!claimed) return;
    applyScreenCapture(claimed.path, claimed.contextLine);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingScreenCapture, disabled]);

  /** 已在附件里的图片补缩略图：走白名单读图（粘贴区 / 手机暂存区 / 工作目录）；HEIC 等读不了的保持文件名卡 */
  function loadThumb(path: string) {
    void invoke<{ mime: string; data: string }>("read_image_bytes", { path, cwdHint: cwd ?? null })
      .then((img) =>
        setAttachments((cur) =>
          // 借着缓存地址的不换（换了就还不回去）
          cur.map((a) => (a.path === path && !a.shared ? { ...a, url: `data:${img.mime};base64,${img.data}` } : a)),
        ),
      )
      .catch(() => undefined);
  }

  /** 文档附件补首页预览（PDF / Word / 表格，doc-thumb.ts；读不到就留类型色块） */
  function loadDocThumb(path: string) {
    void docThumb(path, cwd ?? null)
      .then((thumb) => {
        if (thumb) setAttachments((cur) => cur.map((a) => (a.path === path ? { ...a, thumb } : a)));
      })
      .catch(() => undefined);
  }

  /** 附件体积探查：复用白名单 file_stamp，在附件卡上展示紧凑体积（单测或白名单外静默跳过） */
  function loadFileSize(path: string) {
    void invoke<{ size: number }>("file_stamp", { path, cwdHint: cwd ?? null })
      .then((stamp) => {
        if (typeof stamp?.size === "number" && Number.isFinite(stamp.size)) {
          setAttachments((cur) => cur.map((a) => (a.path === path ? { ...a, size: stamp.size } : a)));
        }
      })
      .catch(() => undefined);
  }

  /** 加一批按路径的附件（选文件 / 拖进来 / 编辑后重发还原的图）：去重，图片补缩略图、文档补首页预览、补体积 */
  function addPathAttachments(paths: readonly string[]) {
    const fresh = paths.filter(
      (p, i) => paths.indexOf(p) === i && !attachmentsRef.current.some((a) => a.path === p),
    );
    if (fresh.length === 0) return;
    setAttachments((cur) => [
      ...cur,
      ...fresh.filter((p) => !cur.some((a) => a.path === p)).map((p) => ({ path: p, url: null })),
    ]);
    fresh.filter((p) => IMAGE_EXT.test(p)).forEach(loadThumb);
    fresh.filter((p) => docThumbKind(p) !== null).forEach(loadDocThumb);
    fresh.forEach(loadFileSize);
  }

  // 草稿暂存箱：写长消息写到一半时可先收起到上方细条，发完插播短句再一键放回（若框内也有内容则安全互换）
  const [stashedDraft, setStashedDraft] = useState<ComposerDraft | null>(() =>
    readComposerStash(draftKey ?? null),
  );

  // 语音输入：同步在点击手势内启动识别，结果直接实时写进输入框（识别中文字柔淡，停止立即恢复正常正文色），不顶出悬浮条遮挡桌宠。
  const [dictating, setDictating] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const dictationBaseRef = useRef("");
  const dictationLiveRef = useRef("");

  function finalizeWebSpeechDictation() {
    const base = dictationBaseRef.current;
    const rawLive = dictationLiveRef.current;
    dictationLiveRef.current = "";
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
        rec.stop();
      } catch {
        /* 忽略重复停止 */
      }
      if (discardUpdate) {
        dictationLiveRef.current = "";
        setDictating(false);
      } else {
        finalizeWebSpeechDictation();
      }
    } else {
      setDictating(false);
    }
  }

  useEffect(() => () => stopDictation(true), []);

  function startDictation() {
    if (disabled) return;
    if (dictating) {
      stopDictation();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setError(null);
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("unsupported", IS_MAC),
        onRetry: () => startDictation(),
      });
      return;
    }
    setError(null);
    dictationBaseRef.current = valueRef.current;
    dictationLiveRef.current = "";
    try {
      const rec = new Ctor();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (event) => {
        const live = assembleSpeechTranscript(event.results);
        dictationLiveRef.current = live;
        setValue(mergeDictatedSegment(dictationBaseRef.current, live));
      };
      rec.onerror = (ev) => {
        recognitionRef.current = null;
        finalizeWebSpeechDictation();
        if (ev?.error !== "aborted") {
          const msg = voiceErrorMessage(ev?.error, IS_MAC);
          if (ev?.error === "not-allowed" || ev?.error === "service-not-allowed") {
            setError(null);
            openSystemPermissionGuide(
              ev.error === "service-not-allowed" && IS_MAC ? "speech" : "microphone",
              {
                detail: msg,
                onRetry: () => startDictation(),
              },
            );
          } else {
            setError(msg);
          }
        }
      };
      rec.onend = () => {
        if (recognitionRef.current === rec) {
          recognitionRef.current = null;
          finalizeWebSpeechDictation();
        } else {
          setDictating(false);
        }
      };
      recognitionRef.current = rec;
      setDictating(true);
      ref.current?.focus();
      rec.start();
    } catch {
      recognitionRef.current = null;
      setDictating(false);
      setError(null);
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("unsupported", IS_MAC),
        onRetry: () => startDictation(),
      });
    }
  }

  // 按对话持久化草稿：初次挂载 / 切到另一段对话时还原草稿，tab:* 锁定 sessionId 时无感迁移
  useEffect(() => {
    const nextKey = draftKey ?? null;
    const prevKey = prevDraftKeyRef.current;
    prevDraftKeyRef.current = nextKey;

    const restoreSaved = (key: string | null) => {
      const saved = readComposerDraft(key);
      if (!saved) {
        setValue("");
        setQuote(null);
        return;
      }
      setValue(saved.text);
      setQuote(saved.quote ?? null);
      if (saved.paths.length > 0) {
        const fresh = saved.paths.filter((p, i) => saved.paths.indexOf(p) === i);
        setAttachments(fresh.map((p) => ({ path: p, url: null })));
        fresh.filter((p) => IMAGE_EXT.test(p)).forEach(loadThumb);
        fresh.filter((p) => docThumbKind(p) !== null).forEach(loadDocThumb);
        fresh.forEach(loadFileSize);
      }
    };

    if (prevKey === undefined) {
      setStashedDraft(readComposerStash(nextKey));
      if (
        nextKey &&
        valueRef.current === "" &&
        attachmentsRef.current.length === 0 &&
        !quoteRef.current
      ) {
        const saved = readComposerDraft(nextKey);
        if (saved) {
          setValue(saved.text);
          setQuote(saved.quote ?? null);
          if (saved.paths.length > 0) addPathAttachments(saved.paths);
        }
      }
      hydratedDraftKeyRef.current = nextKey;
      return;
    }

    if (prevKey === nextKey) {
      hydratedDraftKeyRef.current = nextKey;
      return;
    }

    // 新建标签锁出 sessionId（tab:* -> session:*）：
    // - 当前框里已打字：保留当前内存态并搬移到 session 键下；
    // - 当前框为空（如从侧栏点开旧对话刚读出 sessionId）：优先还原该 session 既有的持久化草稿
    if (prevKey?.startsWith("tab:") && nextKey?.startsWith("session:")) {
      migrateComposerStash(prevKey, nextKey);
      setStashedDraft(readComposerStash(nextKey));
      const curDraft = {
        text: valueRef.current,
        paths: attachmentsRef.current.map((a) => a.path),
        quote: quoteRef.current,
      };
      if (!isDraftEmpty(curDraft)) {
        writeComposerDraft(nextKey, curDraft);
        clearComposerDraft(prevKey);
      } else {
        migrateComposerDraft(prevKey, nextKey);
        const saved = readComposerDraft(nextKey);
        if (saved) {
          setValue(saved.text);
          setQuote(saved.quote ?? null);
          if (saved.paths.length > 0) addPathAttachments(saved.paths);
        }
      }
      hydratedDraftKeyRef.current = nextKey;
      return;
    }

    // 切换到另一段对话：先把旧对话草稿落盘，再清空并载入新对话草稿与暂存箱
    if (prevKey) {
      writeComposerDraft(prevKey, {
        text: valueRef.current,
        paths: attachmentsRef.current.map((a) => a.path),
        quote: quoteRef.current,
      });
    }
    attachmentsRef.current.forEach(dropUrl);
    setAttachments([]);
    setLinkedSessions([]);
    stopDictation(true);
    setViewing(null);
    setQuoteUnavailable(false);
    setError(null);
    restoreSaved(nextKey);
    setStashedDraft(readComposerStash(nextKey));
    hydratedDraftKeyRef.current = nextKey;
    // 只在 draftKey 切换时同步加载/迁移
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  const hasLiveDraft = !isDraftEmpty({
    text: value,
    paths: attachments.map((a) => a.path),
    quote,
  });

  function applyDraftToLive(target: ComposerDraft | null) {
    attachmentsRef.current.forEach(dropUrl);
    setViewing(null);
    setQuoteUnavailable(false);
    setError(null);
    if (!target) {
      setValue("");
      setQuote(null);
      setAttachments([]);
      return;
    }
    setValue(target.text);
    setQuote(target.quote ?? null);
    if (target.paths.length > 0) {
      const fresh = target.paths.filter((p, i) => target.paths.indexOf(p) === i);
      setAttachments(fresh.map((p) => ({ path: p, url: null })));
      fresh.filter((p) => IMAGE_EXT.test(p)).forEach(loadThumb);
      fresh.filter((p) => docThumbKind(p) !== null).forEach(loadDocThumb);
      fresh.forEach(loadFileSize);
    } else {
      setAttachments([]);
    }
  }

  function stashCurrentDraft() {
    const live: ComposerDraft = {
      text: valueRef.current,
      paths: attachmentsRef.current.map((a) => a.path),
      quote: quoteRef.current,
      updatedAt: Date.now(),
    };
    if (isDraftEmpty(live)) return;
    const prevStash = stashedDraft;
    const key = draftKey ?? null;
    writeComposerStash(key, live);
    setStashedDraft(live);
    applyDraftToLive(prevStash);
    requestAnimationFrame(() => ref.current?.focus());
  }

  function restoreStashedDraft() {
    if (!stashedDraft) return;
    const toRestore = stashedDraft;
    const live: ComposerDraft = {
      text: valueRef.current,
      paths: attachmentsRef.current.map((a) => a.path),
      quote: quoteRef.current,
      updatedAt: Date.now(),
    };
    const key = draftKey ?? null;
    if (!isDraftEmpty(live)) {
      writeComposerStash(key, live);
      setStashedDraft(live);
    } else {
      clearComposerStash(key);
      setStashedDraft(null);
    }
    applyDraftToLive(toRestore);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(toRestore.text.length, toRestore.text.length);
    });
  }

  function discardStashedDraft() {
    clearComposerStash(draftKey ?? null);
    setStashedDraft(null);
    requestAnimationFrame(() => ref.current?.focus());
  }

  // 输入内容、附件或引用变动时防抖落盘（200ms）
  useEffect(() => {
    const key = draftKey ?? null;
    if (!key || hydratedDraftKeyRef.current !== key) return;
    const paths = attachments.map((a) => a.path);
    const timer = window.setTimeout(() => {
      writeComposerDraft(key, { text: value, paths, quote });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [draftKey, value, attachments, quote]);

  // 看图标注台（2026-10-23 用户：点图只能放大、看不着编辑消息）：点缩略图在输入框上方展开、盖住对话区，
  // 输入框照常能写；再点一次同一张或 Esc 收起
  const [viewing, setViewing] = useState<string | null>(null);
  const outerRef = useRef<HTMLDivElement>(null);
  const colRef = useRef<HTMLDivElement>(null);
  const [stageRoom, setStageRoom] = useState(0);
  // 发过的最大意见框编号（撤销掉的也算，免得和消息里已写的圈码重号）；发送后归零
  const markCounterRef = useRef(0);
  // 标注台高度 = 输入框上沿到聊天面板顶：每次渲染量一遍（输入框随字数 / 附件长高时跟着让），
  // 窗口或面板尺寸变了由 ResizeObserver 补量
  const measureStage = () => {
    const outer = outerRef.current;
    const parent = outer?.parentElement;
    if (!outer || !parent) return;
    setStageRoom(Math.max(0, outer.getBoundingClientRect().top - parent.getBoundingClientRect().top));
  };
  useLayoutEffect(() => {
    if (viewing) measureStage();
  });
  useLayoutEffect(() => {
    const outer = outerRef.current;
    const parent = outer?.parentElement;
    if (!viewing || !outer || !parent || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureStage);
    ro.observe(outer);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [viewing]);
  // 开聊那一帧输入框从居中空态沉到底部：FLIP——空态时记下自己的纵向位置，切出空态的提交先按差值
  // 整体拉回原位、再过渡回 0，位置变化走 260ms 滑动而不是整块瞬移（2026-10-28 用户：开聊过程要流畅）。
  // 反方向（收起看图标注台回到空态）保持瞬切：那时注意力在图上，不在框的位置
  const emptyTopRef = useRef<number | null>(null);
  const emptyWidthRef = useRef<number | null>(null);
  const onEmptySlideSettledRef = useRef(onEmptySlideSettled);
  onEmptySlideSettledRef.current = onEmptySlideSettled;
  useLayoutEffect(() => {
    const el = outerRef.current;
    const col = colRef.current;
    if (!el) return;
    if (narrow) {
      emptyTopRef.current = el.getBoundingClientRect().top;
      emptyWidthRef.current = col?.getBoundingClientRect().width ?? null;
      return;
    }
    const from = emptyTopRef.current;
    const fromWidth = emptyWidthRef.current;
    if (from == null) return;
    emptyTopRef.current = null;
    emptyWidthRef.current = null;
    const dy = from - el.getBoundingClientRect().top;
    // 沉底时 dy 为负（先拉回上方再滑下来），所以取绝对值判断
    if (Math.abs(dy) < 8 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      onEmptySlideSettledRef.current?.();
      return;
    }
    el.style.transform = `translateY(${dy}px)`;
    el.style.transition = "none";
    const glideWidth = Boolean(col && fromWidth && fromWidth > 0);
    if (glideWidth && col) {
      delete col.dataset.sliding;
      col.style.maxWidth = `${fromWidth}px`;
    }
    let timer = 0;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      el.removeEventListener("transitionend", onEnd);
      el.style.transition = "";
      el.style.transform = "";
      if (col) {
        delete col.dataset.sliding;
        col.style.maxWidth = "";
      }
      onEmptySlideSettledRef.current?.();
    };
    // transitionend 会从子元素（发送钮的 120ms 过渡）冒泡上来，只认自己的 transform
    const onEnd = (e: TransitionEvent) => {
      if (e.target === el && e.propertyName === "transform") settle();
    };
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (settled) return;
        el.style.transition = "transform 260ms var(--ccode-motion-ease)";
        el.style.transform = "";
        if (glideWidth && col) {
          col.dataset.sliding = "1";
          col.style.maxWidth = "";
        }
      });
    });
    el.addEventListener("transitionend", onEnd);
    // 兜底：transitionend 不来（动画中途被打断、标签切走）也要清掉内联样式
    timer = window.setTimeout(settle, 420);
  });
  const viewed = viewing ? attachments.find((a) => a.path === viewing && a.url) : undefined;
  const stageOpen = Boolean(viewed);
  useEffect(() => {
    onImageStageChange?.(stageOpen);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageOpen]);

  function toggleStage(path: string) {
    setViewing((cur) => (cur === path ? null : path));
    requestAnimationFrame(() => ref.current?.focus());
  }
  /** 标注台 × / Esc：普通附件只收起；从对话点进来改的图是「取消改图」，缩略图一并移除
   *（2026-10-25 用户：关了上面、下面还留着图）。点缩略图收起不走这里，图照留 */
  function closeStage() {
    const hit = viewing ? attachmentsRef.current.find((a) => a.path === viewing) : undefined;
    if (hit?.edit) removeAttachment(hit.path);
    setViewing(null);
    requestAnimationFrame(() => ref.current?.focus());
  }
  function setMarkup(path: string, markup: Markup) {
    setAttachments((cur) => cur.map((a) => (a.path === path ? { ...a, markup } : a)));
  }
  /** 画好意见框：消息末尾另起一行写上圈码，光标停在后面接着写意见 */
  function addMarkRef(n: number) {
    markCounterRef.current = Math.max(markCounterRef.current, n);
    setError(null);
    setValue((cur) => appendMarkRef(cur, n));
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }

  /** 剪贴板图片落盘（与终端粘贴同一通道 save_clipboard_image）→ 附件卡 */
  async function addImageAttachment(file: File) {
    try {
      const buf = await file.arrayBuffer();
      const path = await saveClipboardImage(buf, imageExtFromMime(file.type));
      const size = typeof file.size === "number" && Number.isFinite(file.size) ? file.size : buf.byteLength;
      setAttachments((cur) => [
        ...cur,
        { path, url: URL.createObjectURL(file), size },
      ]);
      setError(null);
    } catch (reason) {
      setError(`粘贴图片失败：${String(reason)}`);
    }
  }

  function insertResourceText(text: string) {
    setError(null);
    setValue((current) => (current ? `${current}\n${text}` : text));
    requestAnimationFrame(() => ref.current?.focus());
  }

  // CLI 猜的下一句：输入框空着才灰着显示（同终端里的样子），填进来之后照常改、照常发
  const ghost = suggestion && !value && attachments.length === 0 && !disabled && !busy ? suggestion : null;
  function acceptSuggestion() {
    if (!ghost) return;
    insertResourceText(ghost);
    requestAnimationFrame(() => ref.current?.setSelectionRange(ghost.length, ghost.length));
  }

  /** 「+ → 文件或图片」：系统选文件，按路径随消息发出（与拖入同口径）。选择器在 Rust 侧弹，
   *  选中的文件才登记进读取白名单，项目外的图片 / PDF 也能出缩略图（attach_grants.rs） */
  async function pickFiles() {
    try {
      const paths = await invoke<string[]>("pick_attachment_files", { defaultDir: cwd ?? null });
      if (paths.length === 0) return;
      addPathAttachments(paths);
      requestAnimationFrame(() => ref.current?.focus());
    } catch (reason) {
      setError(`选文件失败：${String(reason)}`);
    }
  }

  // ---- @ 引用项目文件 & 引用历史对话 ----
  // 面板只为亲手刚打的 @ 弹（2026-10-28）：打 @ 立刻列最近改过的文件与近期对话，接着打字同时搜文件与旧对话；
  // 打空格、Esc、删掉 @、光标离开即收起；搜不到就不露面板、不拦 Enter——「@张三」「@所有人」照常发
  const allSessions = useAppStore((s) => s.sessions);
  const [linkedSessions, setLinkedSessions] = useState<LinkedSessionRef[]>([]);
  const linkedSessionsRef = useRef(linkedSessions);
  linkedSessionsRef.current = linkedSessions;
  const currentSessionId = draftKey?.startsWith("session:") ? draftKey.slice(8) : null;

  const [caret, setCaret] = useState(0);
  const [mentionArmed, setMentionArmed] = useState<number | null>(null);
  const mention = armedMentionAt(value, caret, mentionArmed);
  const mentionGone = mention === null;
  useEffect(() => {
    if (mentionGone && mentionArmed !== null) setMentionArmed(null);
  }, [mentionGone, mentionArmed]);
  type FileMentionHit = { kind: "file"; path: string; name: string; rel: string; isDir: boolean };
  type SessionMentionHit = { kind: "session"; session: SessionMetaDto; title: string; projectLabel: string };
  type MemberMentionHit = {
    kind: "member";
    id: string;
    name: string;
    model?: string;
    note?: string | null;
  };
  type MentionHit = MemberMentionHit | FileMentionHit | SessionMentionHit;
  // 结果记着答的是哪个查询：输入法一次上屏「张三」时，旧查询的列表不能被 Enter 选中
  const [mentionResult, setMentionResult] = useState<{ query: string; hits: FileMentionHit[] } | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const mentionQuery = mention?.query ?? null;
  const fileMentionHits = mentionResult && mentionResult.query === mentionQuery ? mentionResult.hits : [];
  useEffect(() => {
    if (mentionQuery !== null && allSessions.length === 0) {
      void useAppStore.getState().loadSessions();
    }
  }, [mentionQuery, allSessions.length]);
  useEffect(() => {
    if (mentionQuery === null || !cwd) {
      setMentionResult(null);
      return;
    }
    let stale = false;
    const settle = (hits: FileMentionHit[]) => {
      if (stale) return;
      setMentionResult({ query: mentionQuery, hits: hits.slice(0, 6) });
      setMentionIdx(0);
    };
    // 只打了 @：列最近改过的文件（同「＋ → 引用项目文件」弹层），不等防抖
    if (!mentionQuery) {
      invoke<{ path: string; name: string; rel: string }[]>("list_recent_files", { root: cwd })
        .then((files) => settle(files.map((f) => ({ kind: "file", ...f, isDir: false }))))
        .catch(() => settle([]));
      return () => {
        stale = true;
      };
    }
    const t = window.setTimeout(() => {
      invoke<SearchResultDto[]>("search_files", { root: cwd, query: mentionQuery, showHidden: false })
        .then((list) => settle(list.map((f) => ({ kind: "file", ...f }))))
        .catch(() => settle([]));
    }, 150);
    return () => {
      stale = true;
      window.clearTimeout(t);
    };
  }, [mentionQuery, cwd]);

  const linkedKeySet = new Set(linkedSessions.map((x) => x.key));
  const sessionMentionHits: SessionMentionHit[] =
    mentionQuery !== null && linkedSessions.length < MAX_LINKED_SESSIONS
      ? matchSessionMentions(allSessions, mentionQuery, {
          cwd,
          excludeSessionId: currentSessionId,
          excludeKeys: linkedKeySet,
          isWindows: IS_WINDOWS,
          limit: mentionQuery ? 5 : 3,
        }).map((s) => ({
          kind: "session",
          session: s,
          title: sessionDisplayTitle(s),
          projectLabel: (s.projectPath || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "",
        }))
      : [];
  const memberMentionHits: MemberMentionHit[] =
    mentionQuery !== null && multipartyMembers.length > 0
      ? multipartyMembers
          .filter((m) => {
            const q = mentionQuery.trim().toLowerCase();
            if (!q) return true;
            return (
              m.name.toLowerCase().includes(q) ||
              (m.model ?? "").toLowerCase().includes(q)
            );
          })
          .map((m) => ({
            kind: "member" as const,
            id: m.id,
            name: m.name,
            model: m.model,
            note: m.note,
          }))
      : [];
  const mentionHits: MentionHit[] = [...memberMentionHits, ...fileMentionHits, ...sessionMentionHits];

  async function fetchSessionExcerpt(s: Pick<SessionMetaDto, "agent" | "filePath" | "summary">): Promise<string> {
    try {
      const page = await invoke<ConversationPageDto>("get_session_conversation_page", {
        agent: s.agent,
        filePath: s.filePath,
        before: null,
        around: null,
      });
      const excerpt = extractSessionExcerpt(page.messages ?? []);
      if (excerpt) return excerpt;
    } catch {
      /* 回退到会话摘要 */
    }
    return (s.summary ?? "").trim();
  }

  function attachSessionMention(s: SessionMetaDto) {
    const key = sessionRefKey(s.agent, s.sessionId);
    if (linkedSessionsRef.current.some((x) => x.key === key)) return;
    if (linkedSessionsRef.current.length >= MAX_LINKED_SESSIONS) return;
    const item: LinkedSessionRef = {
      key,
      agent: s.agent,
      sessionId: s.sessionId,
      title: sessionDisplayTitle(s),
      filePath: s.filePath,
      projectLabel: (s.projectPath || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "",
      excerpt: s.summary?.trim() || null,
      loading: true,
    };
    setLinkedSessions((cur) => (cur.some((x) => x.key === key) ? cur : [...cur, item]));
    void fetchSessionExcerpt(s).then((excerpt) => {
      setLinkedSessions((cur) =>
        cur.map((x) => (x.key === key ? { ...x, excerpt: excerpt || x.excerpt, loading: false } : x)),
      );
    });
  }

  function armSessionMentionFromMenu() {
    if (allSessions.length === 0) void useAppStore.getState().loadSessions();
    const el = ref.current;
    const pos = el?.selectionStart ?? value.length;
    const before = value.slice(0, pos);
    const after = value.slice(pos);
    const pad = before.length > 0 && !/\s$/.test(before) ? " " : "";
    const atPos = before.length + pad.length;
    const next = `${before}${pad}@${after}`;
    setValue(next);
    setCaret(atPos + 1);
    setMentionArmed(atPos);
    requestAnimationFrame(() => {
      const box = ref.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(atPos + 1, atPos + 1);
    });
  }

  function pickMention(hit: MentionHit) {
    if (!mention) return;
    if (hit.kind === "session") {
      const next = removeMentionToken(value, caret, mention);
      setMentionArmed(null);
      setValue(next.value);
      setCaret(next.caret);
      attachSessionMention(hit.session);
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      });
      return;
    }
    if (hit.kind === "member") {
      const next = applyMention(value, caret, mention, hit.name);
      setMentionArmed(null);
      setValue(next.value);
      setCaret(next.caret);
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      });
      return;
    }
    const next = applyMention(value, caret, mention, hit.rel.replace(/\\/g, "/"));
    setMentionArmed(null);
    setValue(next.value);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  }
  /** 「+ → 引用项目文件」：弹层里挑（最近改过的在前、能搜、可多选），选中的成附件卡（2026-10-26，
   *  原先只在光标处补个 @，用户：点了选不了文件）；打 @ 就地搜照旧 */
  const [projectPickOpen, setProjectPickOpen] = useState(false);
  function addProjectFiles(paths: string[]) {
    addPathAttachments(paths);
    requestAnimationFrame(() => ref.current?.focus());
  }

  // 在上屏前处理（layout effect）：灯箱里点「标注 / 改图」时灯箱收起与标注台挂出落在同一帧。
  // 原先 useEffect 在第一帧画完后才跑，实测（2026-11-24 逐帧打点）中间有一帧灯箱已拆、台子没挂，露出后面的对话
  useLayoutEffect(() => {
    if (!seedInsert) return;
    if (typeof seedInsert === "string") insertResourceText(seedInsert);
    else {
      if (seedInsert.quote) {
        setQuote(seedInsert.quote);
        setQuoteUnavailable(false);
        ref.current?.focus();
      }
      if (seedInsert.text) insertResourceText(seedInsert.text);
      else requestAnimationFrame(() => ref.current?.focus());
      addPathAttachments(seedInsert.paths);
      const edit = seedInsert.edit;
      if (edit) {
        // 聊天里看过的图直接借缓存里那份（已解码、宽高已知）：标注台和灯箱收起在同一帧接上，
        // 不再等 base64 重读一遍、中间露出后面的对话（2026-11-24 用户：灯箱里点「标注 / 改图」闪一下）
        const had = attachmentsRef.current.find((a) => a.path === edit);
        const cached = had?.url ? undefined : cachedImageUrl(edit);
        if (cached) retainImageUrl(cached);
        // 已在附件里（又点了一次同一张）也照样标成改图、展开
        setAttachments((cur) =>
          cur.some((a) => a.path === edit)
            ? cur.map((a) => (a.path === edit ? { ...a, edit: true, ...(cached ? { url: cached, shared: true } : {}) } : a))
            : [...cur, { path: edit, url: cached ?? null, shared: Boolean(cached), edit: true }],
        );
        if (!had?.url && !cached) loadThumb(edit);
        setViewing(edit);
        // 接着改普通的图 = 用出图模型改：出图胶囊一并打开（示意图改图纸、核对图只问问题，不开）
        if (imageGen && !schematicSourceOf(edit) && !isInspectionImage(edit)) imageGen.onEditImage(edit);
      }
    }
    onSeedConsumed?.();
    // 只在 seedInsert 翻转时插入一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedInsert]);

  useEffect(() => {
    if (!disabled && focusWhen) ref.current?.focus();
  }, [disabled, focusWhen]);

  // ---- 长文本：始终保持「+ · 文本 · 发送」左右贴底单排，文本在中列随内容自然增高、不在底下空出一整排；
  // 超出九行高度时滚动条同侧栏树（滚时出现、停下消失）、按还能往哪边滚给上下沿渐隐，右上角给「展开」写长文 ----
  const [expanded, setExpanded] = useState(false);
  const [fade, setFade] = useState({ top: false, bottom: false, overflow: false });
  const scrollIdleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (scrollIdleRef.current) clearTimeout(scrollIdleRef.current);
  }, []);
  function syncFade(el: HTMLTextAreaElement) {
    const overflow = el.scrollHeight - el.clientHeight > 1;
    const top = overflow && el.scrollTop > 1;
    const bottom = overflow && el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setFade((cur) =>
      cur.top === top && cur.bottom === bottom && cur.overflow === overflow ? cur : { top, bottom, overflow },
    );
  }
  // 随内容自动增高（封顶在 CSS max-height，超出内部滚动）
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (value === "") {
      el.style.height = "";
      setExpanded(false);
      syncFade(el);
      return;
    }
    // 量高度时先压到 0 会把滚动位置挤到底，量完放回去：在长文中间改字不跳
    const keepTop = el.scrollTop;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight}px`;
    el.scrollTop = keepTop;
    syncFade(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, expanded]);
  function toggleExpanded() {
    setExpanded((cur) => !cur);
    requestAnimationFrame(() => ref.current?.focus());
  }

  const canSubmit = !disabled && !busy && (value.trim() !== "" || attachments.length > 0 || quote !== null);
  const showStop = Boolean(
    running && onInterrupt && !busy && (stopViaChannel || agentId == null || escInterruptSafe(agentId)),
  );

  const submittingRef = useRef(false);
  // raw：斜杠命令原样写进终端，不套出图那一行；immediate：回合进行中 ⌘/Ctrl+Enter 走立即发送通道
  async function submit(override?: string, raw = false, immediate = false) {
    const text = (override ?? value).trim();
    if ((!text && attachments.length === 0 && !quote) || disabled || busy || submittingRef.current) return;
    if (dictating) stopDictation(true);
    setError(null);
    // 侧边提问直发：主框里敲 `/btw` 或 `/btw 问题` 直接交给侧边浮卡，不写进主对话、不打断主 Agent
    if (onAside && !raw && attachments.length === 0 && !quote) {
      const btw = parseBtwInput(text);
      if (btw) {
        setValue("");
        setSlashDismissed(false);
        clearComposerDraft(draftKey);
        onAside(btw.kind === "ask" ? btw.question : undefined);
        return;
      }
    }
    submittingRef.current = true;
    try {
      // 出图模式：Mesa 在描述前写一行固定写法（技能 image-gen 认它就必须调出图工具）；没模型 / 没工具先拦下。
      // 只带示意图的改图走图纸（schematic-forge），不加这一行
      const editImage = attachments.some((a) => a.edit && !schematicSourceOf(a.path));
      const schematicOnly = attachments.some((a) => a.edit) && !editImage;
      const asImage = Boolean(imageGen?.on && !schematicOnly && !raw);
      let imageHead: string | null = null;
      if (asImage && imageGen) {
        const head = imageGen.directive(text, editImage);
        if ("error" in head) {
          setError(head.error);
          return;
        }
        imageHead = head.line;
      }
      // 标了的图这时才生成新图（原图不动），落盘到粘贴区，发出去的是新图路径；
      // 接着改的图写成「原图：」「标注图：」行（attachmentLines），不让 Claude Code 当图片附件发给模型
      let paths: string[];
      try {
        const lines = await Promise.all(
          attachments.map(async (a) => {
            let marked: string | null = null;
            if (a.url && a.markup && a.markup.marks.length > 0) {
              const out = await exportMarkup(a.url, a.path, a.markup);
              marked = await saveClipboardImage(out.bytes, out.ext);
            }
            return attachmentLines({ path: a.path, edit: a.edit, marked });
          }),
        );
        paths = lines.flat();
      } catch (reason) {
        setError(`生成标注图失败：${String(reason)}`);
        return;
      }
      // 跨会话引用：若有尚在加载摘要的历史对话，发送前拉取完已脱敏的最近问答并置前注入
      const currentLinked = linkedSessionsRef.current;
      let sessionCtx = "";
      if (currentLinked.length > 0 && !raw) {
        const resolved = await Promise.all(
          currentLinked.map(async (item) => {
            if (!item.loading && item.excerpt) return item;
            const excerpt = await fetchSessionExcerpt({
              agent: item.agent,
              filePath: item.filePath,
              summary: item.excerpt,
            });
            return { ...item, excerpt: excerpt || item.excerpt };
          }),
        );
        sessionCtx = formatSessionMentionsContext(resolved);
      }
      // 图片附件按绝对路径追加在正文后（一行一个）：路径文本是九家 CLI 通吃的图片输入方式，
      // 会话文件记下这行路径，回放/聊天层据此渲染内嵌图片卡
      const joined = [sessionCtx, quote ? quotePayload(quote, text) : text, ...paths].filter(Boolean).join("\n");
      const payload = imageHead ? `${imageHead}\n${joined}` : joined;
      // 先清空再发：写进终端要等 CLI 能收键、多行正文粘进去后还要等 0.65 秒才按提交，原先等发完才清空，
      // 字在框里停一下才走（2026-10-25 用户：不够丝滑）。发失败再放回去——人这时已经接着打了字就不覆盖
      const sent = { value, attachments: attachmentsRef.current, quote, linkedSessions: currentLinked };
      setValue("");
      setQuote(null);
      setLinkedSessions([]);
      setSlashDismissed(false);
      setViewing(null);
      setAttachments([]);
      // 发出后保持光标留在输入框（包括鼠标点发送钮），人可以立刻接着打下一句
      if (!disabled) ref.current?.focus();
      const sender = immediate && onImmediateSend ? onImmediateSend : onSend;
      let err: string | null;
      try { err = await sender(payload); } catch (reason) { err = String(reason); }
      if (err) {
        setError(err);
        setValue((cur) => (cur === "" ? sent.value : cur));
        setAttachments((cur) => (cur.length === 0 ? sent.attachments : cur));
        setQuote((cur) => cur ?? sent.quote);
        setLinkedSessions((cur) => (cur.length === 0 ? sent.linkedSessions : cur));
        return;
      }
      clearComposerDraft(draftKey);
      markCounterRef.current = 0;
      if (asImage) imageGen?.onSent(text);
      sent.attachments.forEach(dropUrl);
    } finally {
      submittingRef.current = false;
    }
  }

  // 斜杠命令面板：/ 开头且无空格无换行时弹出；Enter 选中并发送，Tab 仅补全，↑/↓ 移动，Esc 收起
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const slashQuery = slashDismissed ? null : slashQueryOf(value);
  // 上半组 Mesa 操作（Mesa 自己执行），下半组 CLI 命令（写进终端）；同一套 ↑↓ 选择
  const mesaList = slashQuery === null ? [] : filterMesaCommands(mesaCommands, slashQuery);
  const cliList =
    slashQuery === null
      ? []
      : filterSlashCommands(mergeSlashCommands(agentId, dynamicSlashCommands), slashQuery);
  // 提示词组：/ 后面打名字或正文里的字就能搜到；排在最后，不改变「/clear 回车」这类命令原来选中谁
  const prompts = usePromptStore((s) => s.items);
  const slashOpen = slashQuery !== null;
  useEffect(() => {
    if (slashOpen) void usePromptStore.getState().ensureLoaded();
  }, [slashOpen]);
  const promptList = slashQuery === null ? [] : filterPrompts(prompts, slashQuery);
  const slashList: { cmd: string; hint: string; mesa?: MesaCommand; prompt?: PromptItem }[] = [
    ...mesaList.map((m) => ({ cmd: m.cmd, hint: m.label, mesa: m })),
    ...cliList,
    ...promptList.map((p) => ({ cmd: `prompt:${p.id}`, hint: promptLabel(p), prompt: p })),
  ];
  const slashActive = Math.min(slashIdx, Math.max(0, slashList.length - 1));
  const slashListRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!slashOpen || slashList.length === 0) return;
    const el = slashListRef.current?.querySelector<HTMLElement>(`[data-slash-idx="${slashActive}"]`);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [slashOpen, slashActive, slashList.length]);

  /** 提示词进输入框：只填不发，光标停在末尾，人改完再发 */
  function insertPrompt(p: PromptItem, fromSlash: boolean) {
    setError(null);
    const next = applyPrompt(fromSlash ? "" : value, p.body, fromSlash);
    setValue(next);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
    });
  }

  function pickSlash(cmd: string, send: boolean) {
    setSlashDismissed(true);
    const hit = slashList.find((c) => c.cmd === cmd);
    if (hit?.prompt) {
      insertPrompt(hit.prompt, true);
      return;
    }
    const mesa = hit?.mesa;
    if (mesa) {
      if (!send && mesa.allowArgs) {
        // Tab 补全带参数的 Mesa 命令（如 `/btw `）：留在输入框让你直接接着打问题回车直发
        setValue(`${mesa.cmd} `);
        requestAnimationFrame(() => ref.current?.focus());
        return;
      }
      // Mesa 操作不进输入框也不写终端：清掉「/xx」再执行
      setValue("");
      mesa.run();
      return;
    }
    if (send) {
      void submit(cmd, true);
    } else {
      setValue(`${cmd} `);
      requestAnimationFrame(() => ref.current?.focus());
    }
  }

  return (
    <div
      ref={outerRef}
      data-has-draft={hasDraft || undefined}
      className={`ccode-chat-composer relative z-20 shrink-0 px-4 pt-2 ${
        narrow ? "bg-transparent" : "bg-chat-canvas"
      } ${footer && !floatingFooter ? "pb-2.5" : "pb-3.5"}`}
    >
      {viewed?.url && (
        <ChatImageStage
          key={viewed.path}
          name={viewed.path.split(/[\\/]/).pop() ?? "图片"}
          url={viewed.url}
          size={viewed.shared ? (cachedImageDims(viewed.path) ?? null) : null}
          markup={viewed.markup ?? null}
          nextNumber={nextMarkNumber(attachments.map((a) => a.markup), markCounterRef.current)}
          height={stageRoom}
          onChange={(m) => setMarkup(viewed.path, m)}
          onBoxAdded={addMarkRef}
          onClose={closeStage}
          onQuickText={viewed.edit ? insertResourceText : undefined}
          schematic={!!viewed.edit && !!schematicSourceOf(viewed.path)}
          inspection={isInspectionImage(viewed.path)}
        />
      )}
      {/* 开聊后与对话流同一条中轴：栏宽跟聊天字号走（App.css .ccode-chat-column） */}
      <div ref={colRef} className={`ccode-composer-col mx-auto w-full ${narrow ? "max-w-[45rem]" : "ccode-chat-column"}`}>
        <ComposerAura
          tone={tone}
          toneFlash={toneFlash}
          hasQueue={Boolean(queueTray)}
          meterPreview={meterPreview}
          effortTone={effortTone}
          hasPet={petVisible}
          pet={
            petVisible ? (
              <ComposerPet
                typing={Boolean(value.trim())}
                keyBeat={petKeyBeat}
                running={Boolean(running)}
                awaiting={Boolean(petAwaiting)}
                effortHigh={effortTone === "high" || effortTone === "extra"}
                effortTone={effortTone}
                yielding={Boolean(meterPreview || queueTray || quote || petYielding)}
                onDisable={() => {
                  void useAppStore
                    .getState()
                    .updateSettings({ composerPet: false })
                    .catch(() => {});
                }}
              />
            ) : null
          }
          above={
            <>
              {queueTray}
              {stashedDraft && (
                <div
                  data-testid="composer-stash-bar"
                  aria-label="暂存的草稿"
                  className="mb-1.5 flex items-center gap-2 rounded-lg border border-hairline bg-strip/80 px-2.5 py-1.5 text-xs text-l2"
                >
                  <ArchiveRestore size={12.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                  <span className="shrink-0 text-micro text-l4">已暂存</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-l2" title={stashedDraft.text || undefined}>
                    {stashPreviewText(stashedDraft)}
                  </span>
                  <button
                    type="button"
                    onClick={restoreStashedDraft}
                    title={hasLiveDraft ? "将当前输入框内容存入暂存箱，并放回这份草稿" : "将暂存草稿放回输入框继续编辑"}
                    className="shrink-0 rounded-md border border-field bg-canvas px-2 py-0.5 text-micro text-l1 transition-colors hover:bg-hover"
                  >
                    {hasLiveDraft ? "互换" : "放回"}
                  </button>
                  <button
                    type="button"
                    aria-label="丢弃暂存草稿"
                    title="清空这份暂存草稿"
                    onClick={discardStashedDraft}
                    className="flex size-5 shrink-0 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <X size={12} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
              )}
              {quote && <div className="mb-2 rounded-md border-l-2 border-cta-bd bg-inset px-3 py-1.5 text-xs text-l2" aria-label="引用草稿">
                <div className="flex items-center gap-1.5">
                  <Quote size={13} aria-hidden="true" /><span>引用追问</span>
                  {onLocateQuote && <button type="button" className="min-h-7 rounded-md px-1 text-l3 hover:bg-hover focus-visible:outline-2 focus-visible:outline-cta"
                    onClick={() => setQuoteUnavailable(!onLocateQuote(quote))}>定位原文</button>}
                  <button type="button" aria-label="移除引用" title="移除引用，保留输入文字" className="ml-auto flex size-7 items-center justify-center rounded-md hover:bg-hover focus-visible:outline-2 focus-visible:outline-cta"
                    onClick={() => { setQuote(null); setQuoteUnavailable(false); ref.current?.focus(); }}><X size={14} /></button>
                </div>
                <div className="max-h-24 overflow-auto whitespace-pre-wrap break-words">{quote.text}</div>
                {quoteUnavailable && <p role="status" className="mt-1 text-warn-text">来源暂不可定位，引用文字已保留</p>}
              </div>}
            </>
          }
        >
        <div
          data-tone={tone ?? undefined}
          data-tone-flash={toneFlash || undefined}
          data-effort-tone={effortTone ?? undefined}
          className="ccode-composer-box relative overflow-visible border border-composer-edge bg-composer transition-colors"
        >
          {/* 斜杠命令面板：空态居中（narrow）时输入框偏上、改为向下弹出防被窗口顶边裁掉；正常贴底时浮在上方 */}
          {slashList.length > 0 && (
            <div
              data-slash-panel="1"
              className={`absolute inset-x-0 z-40 overflow-hidden rounded-xl border border-field ccode-float-surface ccode-menu-surface shadow-lg ${
                narrow ? "top-full mt-2" : "bottom-full mb-2"
              }`}
            >
              <div
                ref={slashListRef}
                role="listbox"
                aria-label="斜杠命令"
                className="max-h-[min(19rem,45vh)] overflow-y-auto p-1.5"
              >
                {slashList.map((c, i) => (
                  <div key={`${c.mesa ? "m" : "c"}${c.cmd}`}>
                    {i === 0 && mesaList.length > 0 && (
                      <div className="px-2.5 pb-0.5 pt-0.5 text-micro text-l4">Mesa</div>
                    )}
                    {i === mesaList.length && cliList.length > 0 && (
                      <div
                        className={`flex items-center justify-between px-2.5 pb-0.5 pt-1 text-micro text-l4 ${
                          mesaList.length > 0 ? "mt-1 border-t border-hairline pt-1.5" : ""
                        }`}
                      >
                        <span>
                          {agentId
                            ? dynamicSlashCommands?.length
                              ? "命令"
                              : "命令（写进终端）"
                            : "命令"}
                        </span>
                        {cliList.length > 8 && (
                          <span className="font-mono tabular-nums">{cliList.length}</span>
                        )}
                      </div>
                    )}
                    {i === mesaList.length + cliList.length && promptList.length > 0 && (
                      <div
                        className={`px-2.5 pb-0.5 pt-1 text-micro text-l4 ${
                          mesaList.length + cliList.length > 0 ? "mt-1 border-t border-hairline pt-1.5" : ""
                        }`}
                      >
                        提示词（填进输入框，不直接发）
                      </div>
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={i === slashActive}
                      data-slash-idx={i}
                      onMouseEnter={() => setSlashIdx(i)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pickSlash(c.cmd, Boolean(c.mesa))}
                      title={c.prompt?.body ?? (c.hint || undefined)}
                      className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                        i === slashActive ? "bg-hover text-l1" : "text-l2"
                      }`}
                    >
                      {c.prompt ? (
                        <>
                          <MessageSquareText size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                          <span className="shrink-0 font-medium">{promptLabel(c.prompt)}</span>
                          <span className="min-w-0 truncate text-l4">{promptPreview(c.prompt)}</span>
                        </>
                      ) : c.mesa ? (
                        <>
                          <span className="shrink-0 font-medium">{c.mesa.label}</span>
                          <span className="min-w-0 truncate text-l4">{c.mesa.hint}</span>
                          <span className="ml-auto shrink-0 font-mono text-micro text-l4">{c.cmd}</span>
                        </>
                      ) : (
                        <>
                          <span className="shrink-0 font-mono font-medium">{c.cmd}</span>
                          {c.hint && <span className="min-w-0 truncate text-l4">{c.hint}</span>}
                        </>
                      )}
                    </button>
                  </div>
                ))}
              </div>
              <p className="border-t border-hairline px-3 py-1.5 text-micro text-l4">
                Enter 发送选中命令（提示词只填进输入框）· Tab 只补全不发送 · Esc 收起
              </p>
            </div>
          )}
          {/* @ 引用项目文件 & 引用历史对话：刚打的 @ 列最近改过的文件与近期对话，接着打字同步检索；
              搜不到不露面板，免得「@张三」也弹 */}
          {mention && mentionHits.length > 0 && (
            <div
              className={`absolute inset-x-0 z-40 overflow-hidden rounded-xl border border-field ccode-float-surface ccode-menu-surface shadow-lg ${
                narrow ? "top-full mt-2" : "bottom-full mb-2"
              }`}
            >
              <div className="max-h-[min(19rem,42vh)] overflow-y-auto p-1.5">
                {memberMentionHits.length > 0 && (
                  <p className="px-2.5 pb-0.5 text-micro text-l4">
                    本对话成员（只读作答）
                  </p>
                )}
                {mentionHits.map((h, i) => {
                  const firstFile = h.kind === "file" && i === memberMentionHits.length;
                  const firstSession = h.kind === "session" && i === memberMentionHits.length + fileMentionHits.length;
                  return (
                    <div
                      key={
                        h.kind === "member"
                          ? `m:${h.id}`
                          : h.kind === "file"
                          ? `f:${h.path}`
                          : `s:${h.session.agent}:${h.session.sessionId}`
                      }
                    >
                      {firstFile && (
                        <p
                          className={`px-2.5 pb-0.5 text-micro text-l4 ${
                            memberMentionHits.length > 0 ? "mt-1 border-t border-hairline pt-1.5" : ""
                          }`}
                        >
                          {mention.query === "" ? "最近改过的文件" : "项目文件"}
                        </p>
                      )}
                      {firstSession && (
                        <p
                          className={`px-2.5 pb-0.5 text-micro text-l4 ${
                            memberMentionHits.length + fileMentionHits.length > 0
                              ? "mt-1 border-t border-hairline pt-1.5"
                              : ""
                          }`}
                        >
                          历史对话（带入结论上下文）
                        </p>
                      )}
                      <button
                        type="button"
                        onMouseEnter={() => setMentionIdx(i)}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pickMention(h)}
                        className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs ${
                          i === mentionIdx ? "bg-hover text-l1" : "text-l2"
                        }`}
                      >
                        {h.kind === "member" ? (
                          <>
                            <Users size={12.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-cta" />
                            <span className="shrink-0 font-medium">@{h.name}</span>
                            {h.model && (
                              <span className="shrink-0 font-mono text-micro text-l4">{h.model}</span>
                            )}
                            {h.note && <span className="min-w-0 truncate text-micro text-l4">{h.note}</span>}
                          </>
                        ) : h.kind === "file" ? (
                          <>
                            <span className="shrink-0">{h.name}{h.isDir ? "/" : ""}</span>
                            <span className="min-w-0 truncate font-mono text-micro text-l4">{h.rel}</span>
                          </>
                        ) : (
                          <>
                            <History size={12.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                            <span className="min-w-0 flex-1 truncate">{h.title}</span>
                            {h.projectLabel && (
                              <span className="shrink-0 font-mono text-micro text-l4">{h.projectLabel}</span>
                            )}
                          </>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
              <p className="border-t border-hairline px-3 py-1.5 text-micro text-l4">
                Enter 选中 · 空格或 Esc 当普通 @ · 文件引路径，历史对话自动带入结论摘要
              </p>
            </div>
          )}
          {/* 引用的历史对话芯片条（发送时自动附带已脱敏的最近结论摘要） */}
          {linkedSessions.length > 0 && (
            <div className="relative flex flex-wrap items-center gap-1.5 px-3 pt-2.5">
              {linkedSessions.map((item) => (
                <span
                  key={item.key}
                  data-testid="linked-session-chip"
                  title={item.excerpt ? `将带入摘要：\n${item.excerpt}` : "正在读取历史对话摘要…"}
                  className="inline-flex max-w-[16rem] items-center gap-1.5 rounded-md border border-hairline bg-strip/80 py-0.5 pl-2 pr-1 text-micro text-l2"
                >
                  {item.loading ? (
                    <Loader2 size={11} strokeWidth={2} aria-hidden="true" className="shrink-0 animate-spin text-l4" />
                  ) : (
                    <History size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
                  )}
                  <span className="min-w-0 truncate">{item.title}</span>
                  <button
                    type="button"
                    aria-label={`移除引用对话 ${item.title}`}
                    onClick={() => setLinkedSessions((cur) => cur.filter((x) => x.key !== item.key))}
                    className="flex size-4 shrink-0 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-hover hover:text-l1"
                  >
                    <X size={10.5} strokeWidth={2} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}
          {/* 从手机添加：弹层收起后接收照常，这一行可展开或停止（30 分钟没新东西自动停） */}
          {phoneIsTarget && phoneReceiving && !phoneDialogOpen && (
            <div className="flex items-center gap-2 px-3 pt-2.5 text-micro text-l3">
              <Smartphone size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
              <span className="min-w-0 truncate">
                {phoneWho}{phoneReceived > 0 ? ` · 已收 ${phoneReceived}` : ""}
              </span>
              <button
                type="button"
                className="ml-auto hover:text-l1"
                onClick={() => usePhoneDropStore.getState().openDialog({ composerId, cwd: cwd ?? null }, { start: false })}
              >
                展开
              </button>
              <button
                type="button"
                className="hover:text-l1"
                onClick={() => void usePhoneDropStore.getState().stop()}
              >
                停止
              </button>
            </div>
          )}
          {/* 附件缩略卡（粘贴落盘 / 选来 / 拖进来 / 手机送来；× 移除，点图在上方看图标注；发送时按路径随消息发出） */}
          {attachments.length > 0 && (
            <div className="relative flex flex-wrap gap-2 px-3 pt-3">
              {attachments.map((a) => (
                <span
                  key={a.path}
                  className="relative inline-flex"
                  title={a.path}
                >
                  {a.url ? (
                    <button
                      type="button"
                      className={`relative block cursor-zoom-in rounded-md border-0 bg-transparent p-0 ${
                        viewing === a.path ? "ring-2 ring-cta/70" : ""
                      }`}
                      onClick={() => toggleStage(a.path)}
                      aria-label="看图与标注"
                      aria-pressed={viewing === a.path}
                      title={viewing === a.path ? "收起图片" : "在上方看大图、标注，消息照常写"}
                    >
                      <img
                        src={a.url}
                        alt={a.path.split(/[\\/]/).pop() ?? "图片"}
                        className="h-14 w-auto rounded-md border border-hairline object-cover"
                      />
                      {a.markup && a.markup.marks.length > 0 && (
                        <svg
                          aria-label="已标注"
                          className="pointer-events-none absolute inset-0 h-full w-full rounded-md"
                          viewBox={`0 0 ${a.markup.width} ${a.markup.height}`}
                          preserveAspectRatio="none"
                        >
                          <MarkupLayer markup={a.markup} />
                        </svg>
                      )}
                      {(() => {
                        const sizeLabel = formatByteSize(a.size);
                        return sizeLabel ? (
                          <span
                            data-attachment-size="1"
                            className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-black/65 px-1 py-px text-micro leading-tight text-white/90"
                          >
                            {sizeLabel}
                          </span>
                        ) : null;
                      })()}
                    </button>
                  ) : (
                    // 文件卡：左边首页预览（PDF / Word / 表格），读不出预览的画类型色块；右边文件名 + 类型与体积，和图片卡同高
                    <span className="flex h-14 w-52 items-center gap-2 overflow-hidden rounded-md border border-hairline bg-canvas pr-2.5">
                      {a.thumb ? (
                        <img
                          src={a.thumb}
                          alt=""
                          className="h-full w-10 shrink-0 border-r border-hairline bg-white object-cover object-top"
                        />
                      ) : (
                        <FileKindBlock path={a.path} />
                      )}
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="line-clamp-2 break-all text-xs leading-snug text-l2">
                          {a.path.split(/[\\/]/).pop()}
                        </span>
                        {(() => {
                          const sizeLabel = formatByteSize(a.size);
                          return (
                            <span
                              className="text-micro text-l4"
                              data-attachment-size={sizeLabel ? "1" : undefined}
                            >
                              {docTypeLabel(a.path)}
                              {sizeLabel ? ` · ${sizeLabel}` : ""}
                            </span>
                          );
                        })()}
                      </span>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => removeAttachment(a.path)}
                    aria-label={a.url ? "移除图片" : "移除文件"}
                    className="absolute -right-1.5 -top-1.5 flex size-4 cursor-pointer items-center justify-center rounded-full border border-field bg-raised text-micro leading-none text-l3 hover:text-l1"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          {imageGen?.on && imageGen.issue}
          {imageWarning && imageKind && (
            <p className="relative flex items-start gap-1.5 px-4 pt-2 text-micro text-caution-text">
              <span className="ccode-icon-line">
                <TriangleAlert size={12} strokeWidth={1.8} aria-hidden="true" />
              </span>
              <span className="min-w-0">{imageWarning}</span>
            </p>
          )}
          {notice && (
            <div className="relative flex items-center gap-2 px-4 pt-2 text-micro text-l3" title={notice.title}>
              <span className="min-w-0 flex-1">{notice.text}</span>
              {notice.actions.map((a) => (
                <button
                  key={a.label}
                  type="button"
                  onClick={a.onClick}
                  className={`shrink-0 cursor-pointer rounded px-1.5 py-0.5 ${
                    a.primary ? "border border-field text-l1 hover:bg-hover" : "text-l4 hover:text-l2"
                  }`}
                >
                  {a.label}
                </button>
              ))}
            </div>
          )}
          {/* 只在出错时占一行。发送中不再写「正在发送…」（2026-10-24 用户：顶在框上面把框撑高，破坏原本的样子）：
              发送中输入框与发送钮本就是灰的，说明放在发送钮悬停里 */}
          {error && (
            <p className="relative truncate px-4 pt-2 text-micro text-l4" title={error}>
              {error}
            </p>
          )}
          {/* Mesa 经典单排紧凑框：左「+」、中正文（多行自然长高）、右「发送块」，权限/项目/分支/模型统一排在框下 */}
          <div className="ccode-composer-row relative px-2 py-1.5">
          <span data-slot="add" className="flex h-[34px] min-w-0 shrink-0 items-center gap-1">
            <AddMenu
              skills={skills}
              mcps={mcps}
              disabled={Boolean(disabled || busy)}
              canMention={Boolean(cwd)}
              onInsert={insertResourceText}
              onPickFiles={() => void pickFiles()}
              onScreenCapture={() => void handleScreenCapture()}
              capturingScreen={capturingScreen}
              onInjectSecret={() => setSecretModalOpen(true)}
              onMention={() => setProjectPickOpen(true)}
              onMentionSession={armSessionMentionFromMenu}
              onPhone={openPhoneDrop}
              prompts={prompts}
              onPrompt={(p) => insertPrompt(p, false)}
              onManagePrompts={(saveCurrent) => usePromptStore.getState().openManage(saveCurrent ? value : null)}
              canSavePrompt={Boolean(value.trim())}
              imageGen={
                imageGen ? { on: imageGen.on, model: imageGen.model, toggle: () => imageGen.setOn(!imageGen.on) } : null
              }
              onAside={onAside ? () => onAside() : null}
              onInviteMember={onInviteMember}
              canStash={hasLiveDraft}
              hasStash={Boolean(stashedDraft)}
              onStash={stashCurrentDraft}
            />
            {imageGen?.on && imageGen.pill}
          </span>
          <div data-slot="text" className="relative min-w-0">
          <textarea
            ref={ref}
            value={value}
            // 发送中（busy）不再禁用输入框：浏览器禁用瞬间会强制失焦，导致发完一条必须再点一次输入框才能继续打字；
            // 提交防重入由 submit() 与 SendBlock 的 busy 守卫兜底
            disabled={disabled}
            data-fade-top={fade.top || undefined}
            data-fade-bottom={fade.bottom || undefined}
            onPaste={(e) => {
              // 剪贴板有图片条目则接管粘贴（落盘为附件卡），纯文本走默认粘贴
              const items = Array.from(e.clipboardData?.items ?? []);
              const idx = firstImageItem(items);
              if (idx < 0) return;
              e.preventDefault();
              const file = items[idx].getAsFile();
              if (file) void addImageAttachment(file);
            }}
            onChange={(e) => {
              const next = e.target.value;
              const nextCaret = e.target.selectionStart ?? next.length;
              const typedAt = typedMentionAt(value, next, nextCaret);
              if (typedAt !== null) setMentionArmed(typedAt);
              setValue(next);
              setCaret(nextCaret);
              bumpPetKeyBeat();
              if (error) setError(null);
              if (slashDismissed) setSlashDismissed(false);
            }}
            onScroll={(e) => {
              const el = e.currentTarget;
              syncFade(el);
              // 滚动条同侧栏树：滚动时打标显出来，停 0.9 秒摘掉（App.css .ccode-composer-text）
              el.dataset.scrolling = "1";
              if (scrollIdleRef.current) clearTimeout(scrollIdleRef.current);
              scrollIdleRef.current = setTimeout(() => {
                delete el.dataset.scrolling;
              }, 900);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onCompositionStart={lockIme}
            onCompositionUpdate={bumpPetKeyBeat}
            onCompositionEnd={unlockImeAfterFrame}
            onKeyDown={(e) => {
              if (e.key === "Escape" && dictating) {
                e.preventDefault();
                stopDictation();
                return;
              }
              // 组词中 / 确认候选的 Enter：只上屏，不发送（WKWebView 上 isComposing 不可靠）
              if (
                imeBlocksEnter({
                  isComposing: e.nativeEvent.isComposing,
                  keyCode: e.keyCode,
                  composingLock: composingLockRef.current,
                })
              ) {
                return;
              }
              // @ 引用面板开着时：↑/↓ 移动、Enter / Tab 选中、Esc 收起
              if (mention && mentionHits.length > 0) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const delta = e.key === "ArrowDown" ? 1 : -1;
                  setMentionIdx((mentionIdx + delta + mentionHits.length) % mentionHits.length);
                  return;
                }
                if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                  e.preventDefault();
                  pickMention(mentionHits[Math.min(mentionIdx, mentionHits.length - 1)]);
                  return;
                }
              }
              if (mention && e.key === "Escape") {
                setMentionArmed(null);
                // 面板没露出来时 Esc 照常往下走，不吞
                if (mentionHits.length > 0) {
                  e.preventDefault();
                  return;
                }
              }
              // ⇧Tab 轮换权限档（开聊前；面板开着时不抢）：和 Claude Code 终端里同一个手势
              if (e.key === "Tab" && e.shiftKey && onCyclePermission && slashList.length === 0 && mentionHits.length === 0) {
                e.preventDefault();
                onCyclePermission();
                return;
              }
              // 灰着的建议：Tab / → 填进来（终端里是 Tab；空着回车直接发那条不照搬，免得手滑替你发出一句猜的话）
              if (ghost && !e.shiftKey && (e.key === "Tab" || e.key === "ArrowRight")) {
                e.preventDefault();
                acceptSuggestion();
                return;
              }
              // 原生 ACP 队列里有待发消息且输入框全空：按 ↑ 直接进入最新一条待发消息的原地编辑
              if (
                e.key === "ArrowUp" &&
                !e.shiftKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey &&
                !value &&
                attachments.length === 0 &&
                !quote &&
                slashList.length === 0 &&
                mentionHits.length === 0 &&
                onEditLatestQueued?.()
              ) {
                e.preventDefault();
                return;
              }
              // ↑ 一路往回取自己发过的话（终端历史同习惯）：输入框为空时开始；翻出来的那条没改过才接着翻，
              // 多行的那条光标在第一行才往更早翻、在最后一行 ↓ 才往回翻，其余时候 ↑ ↓ 照常在文字里移动
              if ((e.key === "ArrowUp" || e.key === "ArrowDown") && slashList.length === 0 && recallHistory.length > 0) {
                const el = e.currentTarget;
                const idx = recallIdxRef.current;
                const browsing = idx >= 0 && value === recallHistory[idx];
                if (!browsing) recallIdxRef.current = -1;
                const pos = el.selectionStart ?? 0;
                const onFirstLine = !value.slice(0, pos).includes("\n");
                const onLastLine = !value.slice(pos).includes("\n");
                let next: number | null = null;
                if (e.key === "ArrowUp" && (!value || (browsing && onFirstLine))) {
                  next = Math.min(recallHistory.length - 1, (browsing ? idx : -1) + 1);
                  if (browsing && next === idx) next = null;
                } else if (e.key === "ArrowDown" && browsing && onLastLine) {
                  next = idx - 1;
                }
                if (next !== null) {
                  e.preventDefault();
                  recallIdxRef.current = next;
                  const text = next >= 0 ? recallHistory[next] : "";
                  setValue(text);
                  requestAnimationFrame(() => {
                    ref.current?.setSelectionRange(text.length, text.length);
                  });
                  return;
                }
              }
              // 斜杠面板开着时：↑/↓ 移动、Enter 选中并发送、Tab 仅补全、Esc 收起
              if (slashList.length > 0) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const delta = e.key === "ArrowDown" ? 1 : -1;
                  setSlashIdx(
                    (slashActive + delta + slashList.length) % slashList.length,
                  );
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  pickSlash(slashList[slashActive].cmd, true);
                  return;
                }
                if (e.key === "Tab") {
                  e.preventDefault();
                  pickSlash(slashList[slashActive].cmd, false);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSlashDismissed(true);
                  return;
                }
              }
              // 展开写长文时：Esc 先收回原来的高度（字不动）
              if (e.key === "Escape" && expanded) {
                e.preventDefault();
                setExpanded(false);
                return;
              }
              // 看图标注台开着：Esc 先收起它（面板类都收完了才轮到这里）
              if (e.key === "Escape" && viewing) {
                e.preventDefault();
                closeStage();
                return;
              }
              // 生成中按 ⌘/Ctrl+Enter：有内容直接立即发送（停当前轮并发这一句）；空框触发当前队首「立即发送」
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.shiftKey && running) {
                const empty = !value.trim() && attachments.length === 0 && !quote;
                if (empty) {
                  if (onTriggerQueuedSendNow?.()) {
                    e.preventDefault();
                    return;
                  }
                } else if (onImmediateSend) {
                  e.preventDefault();
                  void submit(undefined, false, true);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            // 一行起，随内容长高（2026-10-23 用户：空态两行高太大，一行就行）
            rows={1}
            placeholder={
              dictating
                ? "正在聆听，请直接说话…"
                : ghost ??
                  (viewed?.edit ? "描述修改内容" : imageGen?.on && !viewed ? "描述想要的画面，用中文说就行" : placeholder) ??
                  "输入消息"
            }
            // 平时封顶九行，「展开」后至少占四成窗口高（App.css .ccode-composer-text：滚动条滚时才出、上下沿渐隐）；语音识别进行中文字柔淡，停止后立即恢复正常正文色
            className={`ccode-composer-text block w-full resize-none bg-transparent px-1.5 pb-[6.5px] pt-[3.5px] text-sm leading-6 caret-l1 outline-none transition-colors focus:outline-none focus-visible:outline-none focus-visible:outline-offset-0 placeholder:text-l3 disabled:cursor-not-allowed disabled:opacity-60 ${
              dictating ? "text-l3" : "text-l1"
            } ${
              expanded ? "max-h-[min(60vh,40rem)] min-h-[min(40vh,24rem)]" : "max-h-[13.5rem]"
            } ${ghost ? "pr-20" : fade.overflow || expanded ? "pr-8" : ""}`}
          />
          {(fade.overflow || expanded) && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={toggleExpanded}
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
          )}
          {ghost && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={acceptSuggestion}
              title={`灰字是它猜你下一句想说的话，按 Tab 填进输入框，改完再发`}
              className="absolute right-0 top-[3.5px] flex h-6 items-center gap-1 rounded-md px-1.5 text-l4 transition-colors hover:bg-hover hover:text-l2"
            >
              <kbd className="rounded border border-hairline px-1 font-sans text-micro leading-4">Tab</kbd>
              <span className="text-micro">填入</span>
            </button>
          )}
          </div>
          <div data-slot="send" className="flex h-[34px] shrink-0 items-center gap-1.5">
            {!disabled && (
              <button
                type="button"
                data-testid="composer-voice-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={startDictation}
                title={
                  dictating
                    ? "停止语音听写（恢复正常字体颜色）"
                    : `语音输入（直接显示在输入框里；也可用 ${IS_MAC ? "连按两下 Fn" : "Win + H"} 系统听写）`
                }
                aria-label={dictating ? "停止语音听写" : "语音输入"}
                aria-pressed={dictating}
                className={`relative inline-flex size-7 items-center justify-center rounded-md transition-colors ${
                  dictating
                    ? "bg-hover text-l1"
                    : "text-l4 hover:bg-hover hover:text-l1"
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
            )}
            {hasLiveDraft && !busy && !disabled && (value.trim().length >= 16 || value.includes("\n") || attachments.length > 0 || Boolean(quote)) && (
              <button
                type="button"
                data-testid="composer-stash-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={stashCurrentDraft}
                title={stashedDraft ? "暂存当前内容并与暂存草稿互换" : "暂存当前草稿，先插播短句稍后放回"}
                aria-label={stashedDraft ? "与暂存草稿互换" : "暂存当前草稿"}
                className="inline-flex size-7 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
              >
                <Archive size={13.5} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            <SendBlock
              disabled={!canSubmit}
              busy={Boolean(busy)}
              stop={showStop ? { title: stopTitle } : undefined}
              onClick={() => {
                if (!showStop) return void submit();
                onInterrupt?.();
                ref.current?.focus();
              }}
            />
            {showStop && canSubmit && (
              queueHint?.blocked ? (
                <span className="shrink-0 text-micro text-l4" title={queueHint.title}>
                  {queueHint.label}
                </span>
              ) : (
                <>
                  <span className="shrink-0 text-micro text-l4">{queueHint?.label ?? "排队"}</span>
                  <SendBlock
                    disabled={false}
                    busy={false}
                    onClick={() => void submit()}
                    queued
                    queuedTitle={queueHint?.title}
                    queuedLabel={queueHint?.label}
                  />
                </>
              )
            )}
          </div>
          </div>
        </div>
        </ComposerAura>
        {!floatingFooter && footer}
      </div>
      {floatingFooter && footer && (
        <div className="pointer-events-none absolute inset-x-0 top-full z-30 h-8 bg-chat-canvas px-4">
          {footer}
        </div>
      )}
      {cwd && (
        <ProjectFilePicker
          open={projectPickOpen}
          cwd={cwd}
          onClose={() => setProjectPickOpen(false)}
          onAdd={addProjectFiles}
        />
      )}
      <SecretInputModal
        open={secretModalOpen}
        scope={cwd ?? null}
        onClose={() => setSecretModalOpen(false)}
        onInjectedNotice={(notice) => insertResourceText(notice)}
      />
    </div>
  );
}
