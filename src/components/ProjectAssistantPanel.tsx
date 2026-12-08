import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  AtSign,
  BookMarked,
  Check,
  Copy,
  FileSearch,
  Maximize2,
  MessageCircleQuestion,
  Minimize2,
  MoreHorizontal,
  PencilLine,
  Search,
  SendHorizontal,
  Sparkles,
  Square,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { SettingsDrawerShell } from "./ProjectSettingsDrawer";
import { groupMentionLabel, parseHandoffSource, toggleExpert, toggleOwner } from "../group-ask";
import { confirmDialog } from "./ConfirmDialog";
import { ghostActionClass, secondaryActionClass } from "./PageFrame";
import ChatMarkdown from "./ChatMarkdown";
import ChatSelectionBar from "./ChatSelectionBar";
import ChatSlotModelMenu, { type SlotModelSelection } from "./ChatSlotModelMenu";
import ComposerAura from "./ComposerAura";
import { appendMarkRef } from "../image-markup";
import {
  applyPrompt,
  captureScreenForTeam,
  formatProjectFileRefs,
  markChatScrolling,
  readTeamImageDataUrl,
  resolveTeamImagesForSend,
  TEAM_IMAGE_EXT,
  TeamChatOutlineRail,
  TeamComposerImageStage,
  TeamComposerImageStrip,
  TeamComposerPlusMenu,
  TeamComposerStashBar,
  TeamComposerTrailingTools,
  useTeamComposerPet,
  useTeamComposerStash,
  useTeamComposerVoice,
  useTeamFindShortcut,
  type TeamImageItem,
} from "./TeamComposerTools";
import MesaBuddy from "./MesaBuddy";
import { MesaStatusLead } from "./MesaMark";
import MesaThinkingDots from "./MesaThinkingDots";
import { absTime, relTime } from "../rel-time";
import { toast } from "../toast";
import { useAppStore } from "../store";
import { createImeLock } from "../ime-guard";
import { applySlotBindingUpdate } from "../chat-slot-model";
import { ASSISTANT_BINDING_SLOT, projectAgentLaunch } from "../project-agents";
import { AGENTS } from "../types";
import { resumeDispatchedGoal } from "../assistant-dispatch";
import { openCodingLane, openLaneChanges } from "../coding-launch";
import { quickIntent } from "../im-route";
import { buddyDayPart, buddyMood } from "../buddy-time";
import {
  assistantErrorText,
  extractAtMentionQuery,
  filterMentionFiles,
  filterTurnsByQuery,
  INSPECT_AGENTS,
  INSPECT_WAITING,
  INTENT_WAITING,
  localReply,
  parseAssistantAnswer,
  guardClaims,
  resolveTurnParts,
  splitAnswerLead,
  type AssistantAction,
  type AssistantIntent,
  type WorkOrder,
} from "../project-assistant";
import WorkOrderCard from "./WorkOrderCard";
import ReworkOrderCard from "./ReworkOrderCard";
import { AppliedSettingsCard, MemberVoicesBlock, RememberBundleCard } from "./GroupCoordinatorCards";
import { DraftApplyCard, ExpertProposalCard } from "./AssistantProposalCards";
import AssistantDesk from "./AssistantDesk";
import GuideSectionModal from "./GuideSectionModal";
import { Modal } from "./Modal";
import ProjectMemoryPanel from "./ProjectMemoryPanel";
import type { DispatchRecord, DispatchResult } from "../assistant-dispatch";
import {
  briefLines,
  goalReviewPrereadFocus,
  quickAsks,
  reviewPrereadFocus,
  reviewPrereadQuestion,
  SUMMARY_QUESTION,
  summaryDue,
  summaryFocus,
  type BriefLine,
  type QuickAsk,
} from "../assistant-brief";
import { assistantDayLabel, sameLocalDay } from "../assistant-dock";
import {
  askProjectAssistant,
  ASSISTANT_CANCELLED,
  assistantConnection,
  gatherBriefInput,
  planAsk,
  readonlyInspectFallback,
  TIER1_ASSISTANT_AGENTS,
  type AssistantFocus,
  type AssistantTurn,
} from "../project-assistant-run";
import type { MapEntry } from "../project-map";
import type { KnowledgeForAiDto, ProjectDto, RunDto, TaskDto } from "../types";
import { pathKey, samePath } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import { saveClipboardImage } from "../clipboard-image";
import { firstImageItem, imageExtFromMime } from "../terminal-input";

/** 项目助手一次最多附几张截图（与后端 project_assistant.rs MAX_IMAGES 同） */
const MAX_ASSISTANT_IMAGES = 4;
/** 长历史默认首屏渲染最近 N 轮（其余按需展开），防止 150–200 轮 Markdown 一次性同步渲染卡住主线程 */
const INITIAL_VISIBLE_TURNS = 30;
/** 按项目路径缓存问答记录与项目知识数：跨项目群来回切换时首帧零空白、零旧项目串画面 */
const assistantTurnsCache = new Map<string, AssistantTurn[]>();
const assistantMemoryCountCache = new Map<string, number | null>();
function cacheAssistantTurns(key: string, list: AssistantTurn[]) {
  assistantTurnsCache.set(key, list);
  if (assistantTurnsCache.size > 24) {
    const oldest = assistantTurnsCache.keys().next().value;
    if (oldest !== undefined) {
      assistantTurnsCache.delete(oldest);
      assistantMemoryCountCache.delete(oldest);
    }
  }
}
type AssistantImage = TeamImageItem;

/** 外面要它带着问题打开（卡点、「问问为什么」）：nonce 变了才再问一次 */
export interface AssistantAsk {
  question: string;
  focus: AssistantFocus | null;
  nonce: number;
}

/** 嵌入项目群时，底部唯一输入框可 @ 切换的负责人条目 */
export interface EmbeddedOwnerTarget {
  stepIndex: number;
  shortName: string;
  avatar: string;
  inboxPendingCount?: number;
}

export interface EmbeddedExpertTarget {
  id: string;
  name: string;
  avatar: string;
  summary?: string;
}

/** 上次打开项目助手的时间（按项目）：「现在的情况」卡据此列「上次打开以来」的变化 */
const SEEN_KEY = (path: string) => `ccode.assistant.seen:${path}`;
/** 上次「整理这一阵定下的事」（或点了「不用」）时最后一轮的时间（按项目记在本机） */
const SUMMARY_KEY = (path: string) => `ccode.assistant.summarizedAt:${path}`;
/** 「起草项目知识」这一行点过「不用了」的项目（按项目记在本机） */
const NO_DRAFT_KEY = (path: string) => `ccode.assistant.noKnowledgeDraft:${path}`;
function draftDismissed(path: string): boolean {
  try {
    return localStorage.getItem(NO_DRAFT_KEY(path)) === "1";
  } catch {
    return false;
  }
}

/** 用户问的话：与聊天层 ConversationView 同款右侧圆角气泡，悬停露出复制与编辑重发 */
function QuestionBubble({
  text,
  at,
  onEditResend,
}: {
  text: string;
  at?: string;
  onEditResend?: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const btn =
    "inline-flex h-6 w-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1";
  return (
    <div className="group/msg ccode-chat-user-row flex flex-col items-end">
      <div
        className="relative max-w-[70%] rounded-2xl bg-chat-bubble px-3.5 py-2 ccode-chat-user"
        title={at ? absTime(at) : undefined}
      >
        <p className="whitespace-pre-wrap break-words text-sm leading-6 text-l1">{text}</p>
        <div
          data-copy-skip=""
          className="absolute right-0 top-full mt-0.5 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100"
        >
          <button
            type="button"
            className={btn}
            aria-label={copied ? "已复制" : "复制"}
            title="复制"
            onClick={() => {
              void navigator.clipboard
                ?.writeText(text)
                .then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1200);
                })
                .catch(() => {});
            }}
          >
            {copied ? (
              <Check size={12} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>
          {onEditResend && (
            <button
              type="button"
              className={btn}
              aria-label="编辑后重发"
              title="编辑后重发：把这句放回输入框，改完再发"
              onClick={() => onEditResend(text)}
            >
              <PencilLine size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * 项目助手（2026-11-04，docs/design-project-assistant.md）：工作台右侧抽屉，与任务面板同一位置。
 * 形象是卡通小工作台「小桌」（MesaBuddy.tsx；同日用户几轮拍板：要生动的卡通形象、深色同浅色一套、按时间换样子）：
 * 没问过时正文是大图小桌（按时段打招呼 / 端咖啡 / 亮台灯 / 盘腿睡觉）+ 三个常用问题细线列表，顶栏只有名字；
 * 问过以后小桌只在顶栏一个，跟着状态变：问着托腮想、刚答完举手、没问成皱眉；回答前只一道琥珀短线 + 名字，等待那一行用聊天层的 M▁ 状态头，
 * 多段回答的第一句结论加粗带琥珀竖线，按钮在下。
 * 输入框钉在底部，连接与「清空记录」在输入框下一行小字。
 * 不开终端、不派活：每问一次，取一次项目快照、无头调用一次；回答里的按钮交给页面跳到原有入口。
 */
export default function ProjectAssistantPanel({
  open,
  onClose,
  projectPath,
  projectName,
  project,
  stepCount,
  steps,
  ask,
  onAction,
  onDispatch,
  where = "",
  docked = null,
  dockSwitch,
  hideProjectName = false,
  embedded = false,
  hideDesk = false,
  embeddedStreamTop,
  embeddedStreamBottom,
  embeddedHeaderExtra,
  embeddedToolsHost,
  embeddedMenuExtra = [],
  embeddedOwners,
  embeddedExperts,
  onAssignOwner,
  onAskOwners,
  onAskOwner,
  onQuickKickoffOwner,
  onDispatched,
  onSettingsChanged,
  onProjectChanged,
}: {
  /** 停在同一个项目的项目页旁边：页头已经写着项目名，标题下不再写一遍 */
  hideProjectName?: boolean;
  /** 嵌入项目群主区：不包抽屉外壳，保留全部流式、MCP 卡片、搜索与清空逻辑 */
  embedded?: boolean;
  /** 隐藏顶部「等你的事」粘滞条（项目群里已由右栏概况承载） */
  hideDesk?: boolean;
  /** 嵌入模式下插在聊天流上方的内容（如开场卡、线程卡列表） */
  embeddedStreamTop?: ReactNode;
  /** 嵌入模式下插在聊天流底部的实时团队进度与交接条 */
  embeddedStreamBottom?: ReactNode;
  /** 全局设定被自动写入或撤销后刷新宿主状态 */
  onSettingsChanged?: () => void;
  /** 嵌入模式下放在顶栏右侧工具前的附加按钮（如「请几位研讨…」） */
  embeddedHeaderExtra?: ReactNode;
  /** 嵌入模式下顶栏工具挂到宿主给的位置、不画「项目群对话」标题条（2026-12-03 用户：项目群上方太占地方）：
   *  undefined = 照旧画标题条；null = 宿主槽位还没挂好，先不画 */
  embeddedToolsHost?: HTMLElement | null;
  /** 嵌入模式下 ⋯ 菜单末尾追加的宿主动作（如项目群的「暂停自动」「刷新」） */
  embeddedMenuExtra?: readonly {
    key: string;
    label: string;
    icon?: ReactNode;
    title?: string;
    disabled?: boolean;
    onSelect: () => void;
  }[];
  /** 嵌入模式下可供底部唯一输入框 @ 切换的负责人列表 */
  embeddedOwners?: readonly EmbeddedOwnerTarget[];
  /** 嵌入模式下可供底部唯一输入框 @ 提问的本项目专家列表（只读答一句） */
  embeddedExperts?: readonly EmbeddedExpertTarget[];
  /** 在底部输入框选定某位负责人并发送时，直接写入其待办箱（不调 AI） */
  onAssignOwner?: (stepIndex: number, text: string) => Promise<boolean>;
  /** 嵌入项目群：@ 了负责人或专家后默认「问他们」——各位只读答一句，返回记进群记录的成员发言（group-ask-run.ts） */
  onAskOwners?: (
    stepIndexes: number[],
    question: string,
    recent: AssistantTurn[],
    onStream?: (update: { key: string; stepIndex: number; shortName: string; step?: string; text?: string }) => void,
    expertIds?: string[],
  ) => Promise<AssistantTurn[]>;
  /** 在底部输入框对某位负责人点「问他一句」，直接进其只读私聊 */
  onAskOwner?: (stepIndex: number) => void;
  /** 群内成员发言或受邀冒泡上直接拉起该步开工 */
  onQuickKickoffOwner?: (stepIndex: number) => void;
  /** 派出派活单 / 补料单后通知宿主刷新线程 */
  onDispatched?: () => void;
  /** 底部模型选单保存项目助手绑定后通知宿主即时同步 ProjectDto */
  onProjectChanged?: (next: ProjectDto) => void;
  /** 用户此刻在看哪（「项目页 · HER催化综述 ·「定时任务」页签」）：提问时附上，问「这个提示什么意思」时它知道「这个」在哪 */
  where?: string;
  /** 常驻侧栏（宿主够宽时给）；null = 浮层抽屉 */
  docked?: { width: number; onResize: (width: number) => void; onResizeEnd?: () => void } | null;
  /** 与项目页文件栏同一位置轮流时，标题行里的「项目助手 / 文件」切换（2026-11-11） */
  dockSwitch?: ReactNode;
  open: boolean;
  onClose: () => void;
  projectPath: string | null;
  projectName: string;
  project: ProjectDto | null;
  stepCount: number;
  steps?: readonly { name: string }[];
  ask: AssistantAsk | null;
  onAction: (action: AssistantAction, turn: AssistantTurn) => void;
  /** 派活单「派出去」：页面按去处开工，返回给人看的一句（「已留话给第 2 步的 AI」） */
  onDispatch: (order: WorkOrder) => Promise<DispatchResult>;
}) {
  const projectCacheKey = projectPath ? pathKey(projectPath, IS_WINDOWS) : "";
  const [turnsState, setTurnsState] = useState<{
    path: string | null;
    list: AssistantTurn[];
    loaded: boolean;
  }>(() => {
    if (projectPath && assistantTurnsCache.has(projectCacheKey)) {
      return { path: projectPath, list: assistantTurnsCache.get(projectCacheKey)!, loaded: true };
    }
    return { path: projectPath, list: [], loaded: false };
  });
  const turnsMatchesPath = Boolean(
    projectPath && turnsState.path && samePath(turnsState.path, projectPath, IS_WINDOWS),
  );
  const turns: AssistantTurn[] = turnsMatchesPath
    ? turnsState.list
    : projectCacheKey && assistantTurnsCache.has(projectCacheKey)
      ? assistantTurnsCache.get(projectCacheKey)!
      : [];
  const turnsLoaded = turnsMatchesPath
    ? turnsState.loaded
    : Boolean(projectCacheKey && assistantTurnsCache.has(projectCacheKey));
  const setTurns = useCallback(
    (next: AssistantTurn[] | ((prev: AssistantTurn[]) => AssistantTurn[])) => {
      setTurnsState((prev) => {
        const base =
          projectPath && prev.path && samePath(prev.path, projectPath, IS_WINDOWS)
            ? prev.list
            : projectCacheKey && assistantTurnsCache.has(projectCacheKey)
              ? assistantTurnsCache.get(projectCacheKey)!
              : [];
        const list = typeof next === "function" ? next(base) : next;
        if (projectCacheKey) cacheAssistantTurns(projectCacheKey, list);
        return { path: projectPath, list, loaded: true };
      });
    },
    [projectPath, projectCacheKey],
  );
  const [turnWindow, setTurnWindow] = useState(INITIAL_VISIBLE_TURNS);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  /** 嵌入项目群时底部唯一输入框 @ 的负责人（可多选，按流程顺序；空 = 发给项目助手） */
  const [selectedOwnerIdxs, setSelectedOwnerIdxs] = useState<number[]>([]);
  const [selectedExpertIds, setSelectedExpertIds] = useState<string[]>([]);
  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false);
  const [assigningOwner, setAssigningOwner] = useState(false);
  /** 正在问的那几位：问题、短名与实时流式进度（「问他们」等回答时画在对话末尾） */
  const [ownerAsking, setOwnerAsking] = useState<{
    question: string;
    names: string;
    streams: Record<string, { shortName: string; step?: string; text?: string }>;
  } | null>(null);
  const selectedOwners =
    embedded && embeddedOwners ? embeddedOwners.filter((o) => selectedOwnerIdxs.includes(o.stepIndex)) : [];
  const selectedExperts =
    embedded && embeddedExperts ? embeddedExperts.filter((e) => selectedExpertIds.includes(e.id)) : [];
  const hasMentionTargets =
    embedded && ((embeddedOwners?.length ?? 0) > 0 || (embeddedExperts?.length ?? 0) > 0);
  const hasOwnerTarget = selectedOwners.length > 0 || selectedExperts.length > 0;
  const canAssignTarget = selectedOwners.length > 0 && selectedExperts.length === 0;
  const ownerLabel = groupMentionLabel(
    selectedOwnerIdxs,
    embeddedOwners ?? [],
    selectedExpertIds,
    embeddedExperts ?? [],
  );
  const ownerBusy = assigningOwner || ownerAsking !== null;

  useEffect(() => {
    setSelectedOwnerIdxs([]);
    setSelectedExpertIds([]);
    setOwnerPickerOpen(false);
    setTurnWindow(INITIAL_VISIBLE_TURNS);
  }, [projectPath]);

  function clearComposer() {
    setDraft("");
    if (inputRef.current) inputRef.current.style.height = "auto";
  }

  /** 交给他（们）做：写进各位的待办箱，下一轮干活时处理 */
  async function submitOwnerAssign() {
    if (!canAssignTarget || !onAssignOwner || ownerBusy) return;
    const text = draft.trim();
    if (!text) return;
    setAssigningOwner(true);
    try {
      let allOk = true;
      for (const owner of selectedOwners) {
        allOk = (await onAssignOwner(owner.stepIndex, text)) && allOk;
      }
      if (allOk) clearComposer();
    } finally {
      setAssigningOwner(false);
    }
  }

  /** 问他（们）：被 @ 的负责人与专家同时只读答一句，答案记成成员发言进群对话（默认发法） */
  async function submitOwnerAsk() {
    if (!hasOwnerTarget || !onAskOwners || ownerBusy) return;
    const text = draft.trim();
    if (!text) return;
    clearComposer();
    setOwnerAsking({ question: text, names: ownerLabel, streams: {} });
    try {
      const added = await onAskOwners(
        selectedOwners.map((o) => o.stepIndex),
        text,
        turns,
        (up) => {
          setOwnerAsking((cur) => {
            if (!cur) return cur;
            const prev = cur.streams[up.key] ?? { shortName: up.shortName };
            return {
              ...cur,
              streams: {
                ...cur.streams,
                [up.key]: {
                  shortName: up.shortName,
                  step: up.step ?? prev.step,
                  text: typeof up.text === "string" ? up.text : prev.text,
                },
              },
            };
          });
        },
        selectedExperts.map((e) => e.id),
      );
      if (added.length > 0) {
        setTurns((list) => [...list, ...added]);
        setFreshAt(added[added.length - 1].at);
      } else {
        setDraft(text);
      }
    } catch (reason) {
      setDraft(text);
      toast(`没问成：${String(reason)}`, "error");
    } finally {
      setOwnerAsking(null);
    }
  }

  function submitComposer() {
    if (voice.dictating) voice.stopDictation();
    if (hasOwnerTarget) {
      if (onAskOwners) void submitOwnerAsk();
      else void submitOwnerAssign();
    } else {
      void send(draft, focus);
    }
  }
  const [pending, setPending] = useState<string | null>(null);
  /** 在应用里打开的说明书小节 */
  const [guideHeading, setGuideHeading] = useState<string | null>(null);
  /** 边生成边推来的：到此为止的回答、正在做的一步（Claude Code / Codex 才有） */
  const [liveText, setLiveText] = useState("");
  const [liveStep, setLiveStep] = useState<string | null>(null);
  /** 这次问的是哪一类（等的时候那一行写什么） */
  const [intent, setIntent] = useState<AssistantIntent>("project");
  /** 这次会不会只读打开项目文件（等得久一些，等待文案要说清） */
  const [inspecting, setInspecting] = useState(false);
  /** 已经等了几秒（超过 3 秒才写出来） */
  const [waited, setWaited] = useState(0);
  /** 没问成的那一问（错误上方照样显示，「再问一次」用它） */
  const [failed, setFailed] = useState<{ question: string; focus: AssistantFocus | null; images?: AssistantImage[] } | null>(null);
  /** 这一问附的截图（2026-11-05 用户：「有些问题可能需要截图去问」）：粘贴 / 拖进输入框，和聊天层同一条落盘通道 */
  const [images, setImages] = useState<AssistantImage[]>([]);
  const [viewingImagePath, setViewingImagePath] = useState<string | null>(null);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const markCounterRef = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [imageNote, setImageNote] = useState<string | null>(null);
  const blobUrlsRef = useRef<Set<string>>(new Set());
  const streamIdRef = useRef<string | null>(null);
  const cancelledRef = useRef(false);
  useEffect(
    () => () => {
      for (const url of blobUrlsRef.current) URL.revokeObjectURL(url);
      blobUrlsRef.current.clear();
    },
    [],
  );
  async function addImageByPath(path: string) {
    const url = await readTeamImageDataUrl(path, projectPath);
    if (!url) {
      setDraft((cur) => `${cur}${cur && !/\s$/.test(cur) ? " " : ""}${formatProjectFileRefs(projectPath, [path])} `);
      return;
    }
    setImages((cur) => {
      if (cur.some((x) => x.path === path)) return cur;
      if (cur.length >= MAX_ASSISTANT_IMAGES) {
        setImageNote(`一次最多附 ${MAX_ASSISTANT_IMAGES} 张截图`);
        return cur;
      }
      return [...cur, { path, url }];
    });
    setImageNote(null);
  }
  async function addPickedPaths(paths: readonly string[]) {
    const imgPaths = paths.filter((p) => TEAM_IMAGE_EXT.test(p));
    const otherPaths = paths.filter((p) => !TEAM_IMAGE_EXT.test(p));
    for (const p of imgPaths) await addImageByPath(p);
    if (otherPaths.length > 0) {
      const refs = formatProjectFileRefs(projectPath, otherPaths);
      if (refs) setDraft((cur) => `${cur}${cur && !/\s$/.test(cur) ? " " : ""}${refs} `);
    }
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }
  async function handlePickFiles() {
    try {
      const paths = await invoke<string[]>("pick_attachment_files", { defaultDir: projectPath ?? null });
      if (paths.length > 0) await addPickedPaths(paths);
    } catch (reason) {
      setImageNote(`选文件失败：${String(reason)}`);
    }
  }
  async function handleScreenCapture() {
    const cap = await captureScreenForTeam(setImageNote);
    if (!cap) return;
    await addImageByPath(cap.path);
    if (cap.contextLine) {
      setDraft((cur) => (cur.trim() ? `${cur}\n${cap.contextLine}` : cap.contextLine!));
    }
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }
  function removeImage(path: string) {
    setImages((cur) => {
      const hit = cur.find((x) => x.path === path);
      if (hit && blobUrlsRef.current.has(hit.url)) {
        URL.revokeObjectURL(hit.url);
        blobUrlsRef.current.delete(hit.url);
      }
      return cur.filter((x) => x.path !== path);
    });
    if (viewingImagePath === path) setViewingImagePath(null);
  }
  async function addImageFile(file: File) {
    if (images.length >= MAX_ASSISTANT_IMAGES) {
      setImageNote(`一次最多附 ${MAX_ASSISTANT_IMAGES} 张截图`);
      return;
    }
    try {
      const path = await saveClipboardImage(await file.arrayBuffer(), imageExtFromMime(file.type));
      const url = URL.createObjectURL(file);
      blobUrlsRef.current.add(url);
      setImages((cur) => {
        if (cur.length >= MAX_ASSISTANT_IMAGES) {
          URL.revokeObjectURL(url);
          blobUrlsRef.current.delete(url);
          return cur;
        }
        return [...cur, { path, url }];
      });
      setImageNote(null);
    } catch (reason) {
      setImageNote(`截图没贴上：${String(reason)}`);
    }
  }
  const [localProject, setLocalProject] = useState<ProjectDto | null>(project);
  useEffect(() => {
    setLocalProject(project);
  }, [project]);
  // 切项目首帧不沿用上一个项目的 localProject，避免右下角模型芯片先闪旧项目模型再跳成新项目
  const effectiveProject =
    localProject && project && samePath(localProject.path, project.path, IS_WINDOWS)
      ? localProject
      : project;

  const profiles = useAppStore((s) => s.profiles);
  const [modelImageWarning, setModelImageWarning] = useState<string | null>(null);
  const [savingSlot, setSavingSlot] = useState(false);
  const [copiedTurnKey, setCopiedTurnKey] = useState<string | null>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [composerFade, setComposerFade] = useState({ top: false, bottom: false, overflow: false });
  const composerScrollIdleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chatScrollIdleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imeRef = useRef(createImeLock());
  useEffect(
    () => () => {
      imeRef.current.dispose();
      if (composerScrollIdleRef.current) clearTimeout(composerScrollIdleRef.current);
      if (chatScrollIdleRef.current) clearTimeout(chatScrollIdleRef.current);
    },
    [],
  );

  const [error, setError] = useState<string | null>(null);
  const [focus, setFocus] = useState<AssistantFocus | null>(null);
  /** 这次打开后刚答完的那一轮（它旁边的小桌举手蹦一下，旧的站着） */
  const [freshAt, setFreshAt] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const scrollBoxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const askedNonce = useRef<number | null>(null);
  // 订阅 profiles 以确保连接变更或选模后底栏即时刷新
  const conn = useMemo(() => assistantConnection(effectiveProject), [effectiveProject, profiles]);
  const defaultAssistantSummary = useMemo(() => {
    if (!effectiveProject) return "设置里「AI 功能」的连接";
    const fb = projectAgentLaunch(
      profiles,
      effectiveProject.defaultAgent,
      effectiveProject.defaultProfiles,
      effectiveProject.defaultModels,
      effectiveProject.defaultPresets,
    );
    if (!fb) return "设置里「AI 功能」的连接";
    const agLabel = AGENTS.find((a) => a.id === fb.agentId)?.label ?? fb.agentId;
    const pName = profiles.find((p) => p.id === fb.profileId)?.name;
    return [agLabel, pName, fb.model || "默认模型", fb.effort || null].filter(Boolean).join(" · ");
  }, [effectiveProject, profiles]);
  // 能只读看文件与看图的是 INSPECT_AGENTS 四家；走「AI 功能」连接时前端不知道是哪家，先不拦，后端会说
  const imageCapable = conn.agentId === null || INSPECT_AGENTS.includes(conn.agentId);
  const inspectFallback = !imageCapable ? readonlyInspectFallback(effectiveProject) : null;

  function syncComposerFade(el: HTMLTextAreaElement) {
    const overflow = el.scrollHeight - el.clientHeight > 1;
    const top = overflow && el.scrollTop > 1;
    const bottom = overflow && el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setComposerFade((cur) =>
      cur.top === top && cur.bottom === bottom && cur.overflow === overflow ? cur : { top, bottom, overflow },
    );
  }

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (!draft) {
      el.style.height = "";
      setComposerExpanded(false);
      syncComposerFade(el);
      return;
    }
    const prevScroll = el.scrollTop;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight}px`;
    el.scrollTop = prevScroll;
    syncComposerFade(el);
  }, [draft, composerExpanded]);

  async function saveAssistantModel(next: SlotModelSelection | null) {
    if (!projectPath || !effectiveProject || savingSlot) return;
    setSavingSlot(true);
    try {
      await invoke("set_project_agent_binding", {
        projectRoot: projectPath,
        slot: ASSISTANT_BINDING_SLOT,
        profileId: next?.profileId ?? null,
        model: next?.model || null,
        effort: next?.effort ?? null,
        permissionTier: null,
      });
      const updated = applySlotBindingUpdate(effectiveProject, ASSISTANT_BINDING_SLOT, next);
      setLocalProject(updated);
      onProjectChanged?.(updated);
    } catch (reason) {
      toast(`切换模型失败：${String(reason)}`, "error");
    } finally {
      setSavingSlot(false);
    }
  }

  function editResendQuestion(text: string) {
    setDraft(text);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(text.length, text.length);
    });
  }
  /** `@` 引用项目文件补全：懒加载项目地图，切项目时清空 */
  const [mentionFiles, setMentionFiles] = useState<MapEntry[] | null>(null);
  const [mentionRange, setMentionRange] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  useEffect(() => {
    setMentionFiles(null);
    setMentionRange(null);
    setMentionIdx(0);
  }, [projectPath]);
  useEffect(() => {
    if (!mentionRange || !projectPath || mentionFiles !== null) return;
    let stale = false;
    invoke<{ entries: MapEntry[]; truncated: boolean }>("project_file_map", { projectRoot: projectPath })
      .then((res) => {
        if (!stale) setMentionFiles(res?.entries ?? []);
      })
      .catch(() => {
        if (!stale) setMentionFiles([]);
      });
    return () => {
      stale = true;
    };
  }, [mentionRange, projectPath, mentionFiles]);
  const mentionMatches = mentionRange ? filterMentionFiles(mentionFiles ?? [], mentionRange.query, 8) : [];
  type OwnerMentionItem =
    | { kind: "all_owners" }
    | { kind: "owner"; owner: EmbeddedOwnerTarget }
    | { kind: "expert"; expert: EmbeddedExpertTarget };
  type UnifiedMentionItem = OwnerMentionItem | { kind: "file"; path: string };
  const mentionOwnerItems: OwnerMentionItem[] = useMemo(() => {
    if (!mentionRange || !embedded) return [];
    const q = mentionRange.query.trim().toLowerCase();
    const out: OwnerMentionItem[] = [];
    if (embeddedOwners && embeddedOwners.length > 0) {
      if (
        embeddedOwners.length > 1 &&
        (!q || "所有负责人".includes(q) || "全部".includes(q) || "大家".includes(q) || "all".includes(q))
      ) {
        out.push({ kind: "all_owners" });
      }
      for (const o of embeddedOwners) {
        if (!q || o.shortName.toLowerCase().includes(q)) {
          out.push({ kind: "owner", owner: o });
        }
      }
    }
    if (embeddedExperts && embeddedExperts.length > 0) {
      for (const exp of embeddedExperts) {
        if (!q || exp.name.toLowerCase().includes(q) || "专家".includes(q)) {
          out.push({ kind: "expert", expert: exp });
        }
      }
    }
    return out;
  }, [mentionRange, embedded, embeddedOwners, embeddedExperts]);
  const unifiedMentionItems: UnifiedMentionItem[] = useMemo(
    () => [
      ...mentionOwnerItems,
      ...mentionMatches.map((entry) => ({ kind: "file" as const, path: entry.path })),
    ],
    [mentionOwnerItems, mentionMatches],
  );
  function updateMentionFromInput(value: string, caret: number | null) {
    const hit = caret != null ? extractAtMentionQuery(value, caret) : null;
    setMentionRange(hit);
    setMentionIdx(0);
  }
  function pickMentionItem(item: UnifiedMentionItem) {
    if (!mentionRange) return;
    if (item.kind === "file") {
      const token = `\`${item.path}\` `;
      const next = `${draft.slice(0, mentionRange.start)}${token}${draft.slice(mentionRange.end)}`;
      const nextCaret = mentionRange.start + token.length;
      setDraft(next);
      setMentionRange(null);
      setMentionIdx(0);
      window.requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
        el.style.height = "auto";
        el.style.height = `${el.scrollHeight}px`;
      });
      return;
    }
    if (item.kind === "all_owners" && embeddedOwners) {
      setSelectedOwnerIdxs(embeddedOwners.map((o) => o.stepIndex));
    } else if (item.kind === "owner") {
      setSelectedOwnerIdxs((cur) =>
        cur.includes(item.owner.stepIndex) ? cur : [...cur, item.owner.stepIndex],
      );
    } else if (item.kind === "expert") {
      setSelectedExpertIds((cur) =>
        cur.includes(item.expert.id) ? cur : [...cur, item.expert.id],
      );
    }
    const next = `${draft.slice(0, mentionRange.start)}${draft.slice(mentionRange.end)}`.replace(/^\s+/, "");
    setDraft(next);
    setMentionRange(null);
    setMentionIdx(0);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(mentionRange.start, mentionRange.start);
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    });
  }
  // 派活单派出去后记到那一轮上（后端问答记录），卡片据此跟进度、不重复派；项目快照据此告诉项目助手派过什么
  async function dispatch(turnAt: string, order: WorkOrder) {
    const result = await onDispatch(order);
    await saveDispatched(turnAt, {
      at: new Date().toISOString(),
      target: order.target,
      step: order.step,
      title: order.title,
      mode: result.mode,
      mailId: result.mailId ?? null,
      taskId: result.taskId ?? null,
      worktreePath: result.worktreePath ?? null,
      note: result.note,
      baseAhead: result.baseAhead ?? null,
    });
  }
  /** 派出去的单子记在那一轮上（派活单、补料单共用；不再派第二次，回音巡视按它补进展） */
  async function saveDispatched(turnAt: string, record: DispatchRecord) {
    setTurns((list) => list.map((t) => (t.at === turnAt ? { ...t, dispatched: record } : t)));
    if (projectPath) {
      await invoke("assistant_mark_dispatched", { projectRoot: projectPath, turnAt, record }).catch(() => {});
    }
    onDispatched?.();
  }
  const mood = buddyMood(buddyDayPart(new Date().getHours()));
  /** 「现在的情况」卡与按状态换的常用问题（Mesa 按记录算，不调 AI）；briefOff = 这次打开点过「知道了」 */
  const [brief, setBrief] = useState<{ lines: BriefLine[]; asks: QuickAsk[]; since: string | null } | null>(null);
  const [briefOff, setBriefOff] = useState(false);
  // 聊久了提议整理一次（2026-11-08）：点了才调 AI，起草的条目仍逐条点才记
  const [summarizedAt, setSummarizedAt] = useState<string | null>(null);
  useEffect(() => {
    if (!projectPath) return;
    try {
      setSummarizedAt(localStorage.getItem(SUMMARY_KEY(projectPath)));
    } catch {
      setSummarizedAt(null);
    }
  }, [projectPath]);
  function markSummarized() {
    const last = turns[turns.length - 1]?.at ?? new Date().toISOString();
    setSummarizedAt(last);
    try {
      if (projectPath) localStorage.setItem(SUMMARY_KEY(projectPath), last);
    } catch {
      /* 存不了就只是这次不再提 */
    }
  }
  const asks = brief?.asks ?? quickAsks({ hasFlow: stepCount > 0, steps: [], goals: [], since: null });

  // 派活回音补了一条（巡视在 ProjectAssistantHost）：开着就重读记录，新的回音接在最后
  const echoTick = useAppStore((s) => s.assistantEchoTick);
  const helpTick = useAppStore((s) => s.helpRefreshTick);
  const briefSinceRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open || !projectPath || echoTick === 0) return;
    let stale = false;
    invoke<AssistantTurn[]>("assistant_log_read", { projectRoot: projectPath })
      .then((list) => {
        if (!stale) setTurns(list);
      })
      .catch(() => {});
    // 派出去的活有了进展：卡和常用问题跟着换（since 沿用这次打开时的）
    const since = briefSinceRef.current;
    gatherBriefInput(projectPath, since)
      .then((input) => {
        if (!stale) setBrief({ lines: briefLines({ ...input, knowledgeEmpty: input.knowledgeEmpty && !draftDismissed(projectPath) }), asks: quickAsks(input), since });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [echoTick, open, projectPath]);

  const [quickAsksOpen, setQuickAsksOpen] = useState(false);
  const voice = useTeamComposerVoice({
    valueRef: draftRef,
    setValue: setDraft,
    disabled: busy,
    onError: setImageNote,
    inputRef,
  });
  const stash = useTeamComposerStash({
    stashKey: projectPath ? `assistant:${projectPath}` : null,
    text: draft,
    setText: setDraft,
    paths: images.map((x) => x.path),
    onRestorePaths: (paths) => {
      setImages([]);
      setViewingImagePath(null);
      for (const p of paths) void addImageByPath(p);
    },
    inputRef,
  });
  const pet = useTeamComposerPet({
    enabled: embedded,
    typing: Boolean(draft.trim()),
    running: busy || ownerBusy,
    yielding:
      plusMenuOpen ||
      modelMenuOpen ||
      ownerPickerOpen ||
      quickAsksOpen ||
      Boolean(viewingImagePath) ||
      Boolean(stash.stashed) ||
      Boolean(mentionRange),
    effort: conn.effort,
  });
  // 嵌入项目群且隐藏顶部动态条时，有历史记录且没展开「推荐问题」就不抢着跑重型 assistant_project_brief
  const needsBrief = !hideDesk || (turnsLoaded && turns.length === 0) || quickAsksOpen;

  // 常驻侧栏开着期间定期刷新「现在的情况」：在左侧保存/跟进步骤或人工请求变动后，右侧卡片自动跟上，不必开关面板重拉
  useEffect(() => {
    if (!open || !projectPath || !needsBrief) return;
    let stale = false;
    const refresh = () => {
      const since = briefSinceRef.current;
      gatherBriefInput(projectPath, since)
        .then((input) => {
          if (!stale) setBrief({ lines: briefLines({ ...input, knowledgeEmpty: input.knowledgeEmpty && !draftDismissed(projectPath) }), asks: quickAsks(input), since });
        })
        .catch(() => {});
    };
    if (helpTick > 0) refresh();
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      stale = true;
      window.clearInterval(timer);
    };
  }, [open, projectPath, helpTick, needsBrief]);

  function markSeenNow(targetPath: string | null) {
    if (!targetPath) return;
    try {
      localStorage.setItem(SEEN_KEY(targetPath), new Date().toISOString());
    } catch {
      /* 存不了就只列现状 */
    }
  }

  useEffect(() => {
    if (!open || !projectPath) return;
    let stale = false;
    setError(null);
    setFreshAt(null);
    setBrief(null);
    setBriefOff(false);
    let since: string | null = null;
    try {
      since = localStorage.getItem(SEEN_KEY(projectPath));
    } catch {
      /* 存不了就只列现状 */
    }
    briefSinceRef.current = since;
    // 停留满 4 秒再把「上次打开」拨到现在：顺手打开一眼就关或切项目时，不把还没看清的变化冲掉
    const openedAt = new Date().toISOString();
    const seenTimer = window.setTimeout(() => {
      try {
        localStorage.setItem(SEEN_KEY(projectPath), openedAt);
      } catch {
        /* 存不了就只列现状 */
      }
    }, 4000);
    const key = pathKey(projectPath, IS_WINDOWS);
    invoke<AssistantTurn[]>("assistant_log_read", { projectRoot: projectPath })
      .then((list) => {
        if (stale) return;
        cacheAssistantTurns(key, list);
        setTurnsState((prev) =>
          prev.path &&
          samePath(prev.path, projectPath, IS_WINDOWS) &&
          prev.loaded &&
          prev.list.length === list.length &&
          prev.list[prev.list.length - 1]?.at === list[list.length - 1]?.at &&
          prev.list[prev.list.length - 1]?.answer === list[list.length - 1]?.answer
            ? prev
            : { path: projectPath, list, loaded: true },
        );
      })
      .catch(() => {
        if (stale) return;
        cacheAssistantTurns(key, []);
        setTurnsState({ path: projectPath, list: [], loaded: true });
      });
    return () => {
      stale = true;
      window.clearTimeout(seenTimer);
    };
  }, [open, projectPath]);

  // 仅当真正需要「现在的情况」或推荐问题（非 hideDesk、空态或展开推荐问题）时才拉 assistant_project_brief
  useEffect(() => {
    if (!open || !projectPath || !needsBrief) return;
    let stale = false;
    const since = briefSinceRef.current;
    gatherBriefInput(projectPath, since)
      .then((input) => {
        if (!stale) setBrief({ lines: briefLines({ ...input, knowledgeEmpty: input.knowledgeEmpty && !draftDismissed(projectPath) }), asks: quickAsks(input), since });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [open, projectPath, needsBrief]);

  // 往上翻过以后底部给「回到最新」：看末尾那个锚点还在不在视野里。
  // 锚点挂上才开始看（回调 ref）：外壳打开时晚一帧才渲染内容，按 open 去找锚点会扑空，
  // 上次关面板时留下的「不在末尾」就一直挂着（2026-11-08 用户截图：翻到底了还显示「回到最新」）
  const [endEl, setEndEl] = useState<HTMLDivElement | null>(null);
  const endRefCb = useCallback((el: HTMLDivElement | null) => {
    endRef.current = el;
    setEndEl(el);
  }, []);
  const [atEnd, setAtEnd] = useState(true);
  useEffect(() => {
    setAtEnd(true);
    if (!endEl || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([entry]) => setAtEnd(entry.isIntersecting));
    io.observe(endEl);
    return () => io.disconnect();
  }, [endEl]);

  // 切换项目或首次加载完该项目的历史记录时，在浏览器绘制前直接定位到底部（杜绝先闪顶部再跳底部的视觉跳变）
  const snappedPathRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!open || !projectPath || !turnsLoaded) return;
    if (turns.length === 0 && !busy && !error) {
      snappedPathRef.current = projectPath;
      return;
    }
    const needInitialSnap =
      !snappedPathRef.current || !samePath(snappedPathRef.current, projectPath, IS_WINDOWS);
    if (needInitialSnap) {
      snappedPathRef.current = projectPath;
      if (scrollBoxRef.current) {
        scrollBoxRef.current.scrollTop = scrollBoxRef.current.scrollHeight;
      } else {
        endRef.current?.scrollIntoView({ block: "end" });
      }
      return;
    }
    endRef.current?.scrollIntoView({ block: "end" });
  }, [open, projectPath, turnsLoaded, turns.length, busy, error]);

  // 流式出字 / 换步骤时只有本来就在底部才跟着滚；往上翻看旧记录时不抢滚动条
  useEffect(() => {
    if (atEnd && (liveText || liveStep)) endRef.current?.scrollIntoView({ block: "end" });
  }, [liveText, liveStep, atEnd]);

  useEffect(() => {
    if (!busy) return;
    setWaited(0);
    const started = Date.now();
    const timer = window.setInterval(() => setWaited(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  /** 让停了 / 失败的派出去的目标接着做（进展下面的按钮、或直接说「接着做」） */
  async function resume(taskId: string) {
    if (!projectPath) return;
    try {
      toast(await resumeDispatchedGoal(projectPath, effectiveProject, taskId), "success");
    } catch (reason) {
      toast(`没接上：${String(reason)}`, "error");
    }
  }

  /** 编程开工单进展卡上的按钮：看改动、接着做直接到那条分支的对话；合并、开 PR 交给编程页「全部」原来的确认与冲突处理 */
  function codingLane(rec: DispatchRecord, action: "changes" | "merge" | "pr" | "continue") {
    const path = rec.worktreePath;
    if (!projectPath || !path) return;
    if (action === "changes") {
      openLaneChanges(path, rec.title);
      return;
    }
    if (action === "continue") {
      void openCodingLane({ project: effectiveProject, repoPath: projectPath, worktreePath: path, title: rec.title }).catch((reason) =>
        toast(`没打开那段对话：${String(reason)}`, "error"),
      );
      return;
    }
    const st = useAppStore.getState();
    st.setCodingLaneReq({ repoPath: projectPath, worktreePath: path, action, token: Date.now() });
    st.setSelectProjectReq(projectPath);
    st.setProjectSurfaceReq("tasks");
    st.setPage("workspaces");
  }

  /** 派活卡上点「先帮我过一遍」：按步骤或目标隔离副本发起只读预读 */
  async function prereadDispatch(rec: DispatchRecord) {
    if (!projectPath || busy) return;
    if (rec.target === "step" && rec.step) {
      const name = steps?.[rec.step - 1]?.name ?? `第 ${rec.step} 步`;
      const f = reviewPrereadFocus(rec.step, name, { worktree: rec.worktreePath ?? undefined });
      await send(reviewPrereadQuestion(rec.step), f, "project");
      return;
    }
    if (rec.mode === "goal" && rec.taskId) {
      const [task, runs] = await Promise.all([
        invoke<TaskDto | null>("task_get", { id: rec.taskId }).catch(() => null),
        invoke<RunDto[]>("run_list", { projectRoot: projectPath }).catch(() => [] as RunDto[]),
      ]);
      const hit = runs
        .filter((r) => !r.internal && r.taskId === rec.taskId && r.isolationPath && !samePath(r.isolationPath, projectPath, IS_WINDOWS))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      const name = task?.name ?? rec.title;
      const f = goalReviewPrereadFocus(name, {
        isolationPath: task?.workspaceCleared ? null : (hit?.isolationPath ?? null),
        outputs: task?.outputPaths ?? [],
      });
      await send(`目标「${name}」做得怎么样，我验收时看哪？`, f, "project");
    }
  }

  /** 派活卡上点「问问为什么」：直接带着该目标/步骤信息查原因 */
  async function askWhyDispatch(rec: DispatchRecord) {
    if (!projectPath || busy) return;
    if (rec.target === "step" && rec.step) {
      await send(
        `派给第 ${rec.step} 步的「${rec.title}」为什么没做成？我该怎么办？`,
        { title: `第 ${rec.step} 步「${rec.title}」`, detail: rec.worktreePath ? `工作副本：${rec.worktreePath}` : "" },
        "project",
      );
      return;
    }
    const runs = await invoke<RunDto[]>("run_list", { projectRoot: projectPath }).catch(() => [] as RunDto[]);
    const hit = rec.taskId
      ? runs.filter((r) => !r.internal && r.taskId === rec.taskId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
      : undefined;
    await send(
      `目标「${rec.title}」为什么没做成或停下了？我该怎么办？`,
      {
        title: `目标「${rec.title}」`,
        detail: hit?.isolationPath ? `这个目标的工作副本：${hit.isolationPath}` : "",
        runId: hit?.id ?? null,
      },
      "project",
    );
  }

  async function send(
    question: string,
    withFocus: AssistantFocus | null,
    forced?: AssistantIntent,
    attached: AssistantImage[] = images,
    forcedInspect?: boolean,
    overrideConnection?: { profileId: string; model: string | null; line: string } | null,
  ) {
    setMentionRange(null);
    // 只贴了图没写字：替人补一句最常见的问法
    const q = question.trim() || (attached.length ? "看看这张截图是怎么回事，我该怎么办？" : "");
    if (!q || busy || !projectPath) return;
    markSeenNow(projectPath);
    // 「派出去」「接着做」照字面办，不交给 AI（它自己做不了动作，交给它只会被说成「已经派出去了」，2026-11-06 实证）
    const quick = !withFocus && !forced && !attached.length ? quickIntent(q) : null;
    if (quick) {
      setDraft("");
      if (quick === "dispatch") {
        const steps = stepCount;
        const lastEntry = [...turns]
          .reverse()
          .map((t) => ({ turn: t, order: !t.echoOf && !t.member ? resolveTurnParts(t, steps).order : null }))
          .find((x) => !!x.order);
        const last = lastEntry?.turn ?? null;
        const order = lastEntry?.order ?? null;
        if (!last || !order || last.dispatched) {
          toast("现在没有还没派的单子：先说要做什么，起草好单子再派", "info");
          return;
        }
        try {
          await dispatch(last.at, order);
        } catch (reason) {
          toast(`没派出去：${String(reason)}`, "error");
        }
        return;
      }
      const last = [...turns].reverse().find((t) => t.dispatched?.mode === "goal" && t.dispatched.taskId && (t.dispatched.echoed === "stopped" || t.dispatched.echoed === "failed"));
      if (!last?.dispatched?.taskId) {
        toast("没有停下的、经项目助手派出去的活", "info");
        return;
      }
      await resume(last.dispatched.taskId);
      return;
    }
    // 纯寒暄本地直接回，不调 AI（原来一句「你好」要 8–19 秒）；带图的不算寒暄
    const canned = withFocus || forced || attached.length ? null : localReply(q, new Date().getHours());
    if (canned) {
      setDraft("");
      if (inputRef.current) inputRef.current.style.height = "";
      setError(null);
      try {
        const turn = await invoke<AssistantTurn>("assistant_log_append", { projectRoot: projectPath, question: q, answer: canned });
        setTurns((list) => [...list, turn]);
        setFreshAt(turn.at);
      } catch {
        setTurns((list) => [...list, { at: new Date().toISOString(), question: q, answer: canned, connection: "" }]);
      }
      return;
    }
    // 回音与成员发言不是和项目助手的问答：不算「上一轮」（成员发言由后端写进它的上下文）
    const qaTurns = turns.filter((t) => !t.echoOf && !t.member);
    const planned = planAsk(q, !!withFocus, effectiveProject, forced, qaTurns);
    // 带截图的多半在问眼前这个项目里的东西：说明书和项目记录都看（2026-11-05：「这个提示什么意思」+ 截图只翻了说明书，没对上项目的实际产物）
    const plan =
      attached.length && !forced && (planned.intent === "howto" || planned.intent === "general" || planned.intent === "chat")
        ? { ...planned, intent: "mixed" as const }
        : planned;
    const streamId = crypto.randomUUID();
    streamIdRef.current = streamId;
    cancelledRef.current = false;
    const inspectRun = forcedInspect ?? plan.inspect;
    setIntent(plan.intent);
    setInspecting(inspectRun);
    setBusy(true);
    setPending(q);
    setLiveText("");
    setLiveStep(null);
    setFailed(null);
    setDraft("");
    setImages([]);
    setViewingImagePath(null);
    markCounterRef.current = 0;
    setImageNote(null);
    if (inputRef.current) inputRef.current.style.height = "";
    setError(null);
    try {
      const resolvedImagePaths = attached.length > 0 ? await resolveTeamImagesForSend(attached) : [];
      const turn = await askProjectAssistant({
        projectPath,
        project: effectiveProject,
        question: q,
        history: qaTurns,
        focus: withFocus,
        intent: plan.intent,
        inspect: inspectRun,
        images: resolvedImagePaths,
        where,
        streamId,
        overrideConnection,
        onStream: (update) => {
          if (update.text !== undefined) setLiveText(update.text);
          if (update.step) setLiveStep(update.step);
        },
      });
      for (const img of attached) {
        if (blobUrlsRef.current.has(img.url)) {
          URL.revokeObjectURL(img.url);
          blobUrlsRef.current.delete(img.url);
        }
      }
      setTurns((list) => [...list, turn]);
      setFreshAt(turn.at);
      setFocus(null);
      if (turn.proposals?.settingsApplied?.items?.length) onSettingsChanged?.();
    } catch (reason) {
      if (cancelledRef.current || String(reason).includes(ASSISTANT_CANCELLED)) {
        setDraft((cur) => cur || (question.trim() ? question : ""));
        setFocus((cur) => cur ?? withFocus);
        setImages((cur) => (cur.length ? cur : attached));
      } else {
        setError(assistantErrorText(String(reason)));
        setFailed({ question: q, focus: withFocus, images: attached });
      }
    } finally {
      streamIdRef.current = null;
      setBusy(false);
      setPending(null);
      setLiveText("");
      setLiveStep(null);
    }
  }

  function stopAsk() {
    const id = streamIdRef.current;
    if (!busy || !id) return;
    cancelledRef.current = true;
    void invoke("project_assistant_cancel", { streamId: id }).catch(() => {});
  }

  // 带着问题打开：只问一次（同一个 nonce 不重问）
  useEffect(() => {
    if (!open || !ask || askedNonce.current === ask.nonce) return;
    askedNonce.current = ask.nonce;
    setFocus(ask.focus);
    void send(ask.question, ask.focus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ask]);

  const [onlyDispatches, setOnlyDispatches] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  useTeamFindShortcut(embedded && open && turns.length > 0, () => {
    setSearchOpen(true);
    window.requestAnimationFrame(() => searchInputRef.current?.focus());
  });
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryCountState, setMemoryCountState] = useState<{ path: string | null; count: number | null }>({
    path: null,
    count: null,
  });
  const memoryCount =
    projectPath && memoryCountState.path && samePath(memoryCountState.path, projectPath, IS_WINDOWS)
      ? memoryCountState.count
      : projectCacheKey
        ? (assistantMemoryCountCache.get(projectCacheKey) ?? null)
        : null;
  const [memoryTick, setMemoryTick] = useState(0);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const hasDispatches = turns.some((t) => !!t.dispatched || !!t.echoOf);
  const dueForSummary = !busy && summaryDue(turns, summarizedAt);
  useEffect(() => {
    setOnlyDispatches(false);
    setSearchOpen(false);
    setSearchQuery("");
    setMemoryOpen(false);
    setHeaderMenuOpen(false);
    setQuickAsksOpen(false);
  }, [projectPath]);
  useEffect(() => {
    if (!open) {
      setHeaderMenuOpen(false);
      setQuickAsksOpen(false);
      setOwnerPickerOpen(false);
    }
  }, [open]);
  useEffect(() => {
    if (!headerMenuOpen && !quickAsksOpen && !ownerPickerOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const el = event.target as HTMLElement | null;
      if (el?.closest("[data-assistant-menu]")) return;
      setHeaderMenuOpen(false);
      setQuickAsksOpen(false);
      setOwnerPickerOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setHeaderMenuOpen(false);
      setQuickAsksOpen(false);
      setOwnerPickerOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [headerMenuOpen, quickAsksOpen, ownerPickerOpen]);
  useEffect(() => {
    if (!hasDispatches && onlyDispatches) setOnlyDispatches(false);
  }, [hasDispatches, onlyDispatches]);
  useEffect(() => {
    if (turns.length === 0 && (searchOpen || searchQuery)) {
      setSearchOpen(false);
      setSearchQuery("");
    }
  }, [turns.length, searchOpen, searchQuery]);
  useEffect(() => {
    if (!open || !projectPath) return;
    let stale = false;
    const key = pathKey(projectPath, IS_WINDOWS);
    invoke<KnowledgeForAiDto>("project_memory_for_ai", { path: projectPath })
      .then((res) => {
        if (stale) return;
        const count = (res?.included ?? 0) + (res?.omitted ?? 0);
        assistantMemoryCountCache.set(key, count);
        setMemoryCountState((prev) =>
          prev.path && samePath(prev.path, projectPath, IS_WINDOWS) && prev.count === count
            ? prev
            : { path: projectPath, count },
        );
      })
      .catch(() => {
        if (stale) return;
        assistantMemoryCountCache.set(key, null);
        setMemoryCountState({ path: projectPath, count: null });
      });
    return () => {
      stale = true;
    };
  }, [open, projectPath, echoTick, memoryTick]);

  const indexedTurns = turns.map((turn, i) => ({ turn, i }));
  const byDispatch = onlyDispatches
    ? indexedTurns.filter(({ turn }) => !!turn.dispatched || !!turn.echoOf)
    : indexedTurns;
  const trimmedSearch = searchQuery.trim();
  const queryMatched = trimmedSearch ? new Set(filterTurnsByQuery(byDispatch.map((x) => x.turn), trimmedSearch)) : null;
  const visibleTurns = queryMatched ? byDispatch.filter(({ turn }) => queryMatched.has(turn)) : byDispatch;
  const windowApplied = !trimmedSearch && !onlyDispatches && visibleTurns.length > turnWindow;
  const hiddenEarlierCount = windowApplied ? visibleTurns.length - turnWindow : 0;
  const renderedTurns = windowApplied ? visibleTurns.slice(hiddenEarlierCount) : visibleTurns;

  async function clear() {
    if (!projectPath) return;
    const ok = await confirmDialog(
      hasDispatches
        ? "清空项目群里的普通问答记录？\n\n普通闲聊：彻底清空并刷新助手会话\n派活记录与线程线索：保留最近 50 条用于历史线程和过程报告"
        : "清空项目助手的问答记录？\n\n清空后不能恢复；已记进项目知识的规矩不受影响。",
      { danger: true, confirmText: "清空记录" },
    );
    if (!ok) return;
    try {
      const kept = await invoke<number>("assistant_log_clear", { projectRoot: projectPath, keepDispatches: true });
      setOnlyDispatches(false);
      if (kept > 0) {
        const list = await invoke<AssistantTurn[]>("assistant_log_read", { projectRoot: projectPath });
        setTurns(list);
        toast(`已清空普通问答，保留了 ${kept} 条派活与进展记录`, "info");
      } else {
        setTurns([]);
      }
      onDispatched?.();
    } catch (reason) {
      toast(`清空失败：${String(reason)}`, "error");
    }
  }

  // 冷加载尚未读回历史前不先闪出空态推荐问题，等读回真为 0 轮再画，杜绝空态→列表跳变
  const empty = turnsLoaded && turns.length === 0 && !busy && !error;
  // 小桌只在顶栏出现一个（2026-11-04 用户：「聊天信息有个小人，顶部还有小人」）：问着托腮想、没问成皱眉、
  // 刚答完举手蹦两秒半，其余按时段；还没问过时正文里有大图，顶栏就不再放
  const [cheer, setCheer] = useState(false);
  useEffect(() => {
    if (!freshAt) return;
    setCheer(true);
    const timer = window.setTimeout(() => setCheer(false), 2500);
    return () => window.clearTimeout(timer);
  }, [freshAt]);
  const headPose = busy ? "think" : error ? "oops" : cheer ? "happy" : mood.restPose;

  /** 一轮问答（或一条派活进展）的样子；换天分隔在调用处画 */
  function renderTurn(turn: AssistantTurn, i: number) {
    const isLatestTurn = i === turns.length - 1 && !busy;
    const actionIconBtn =
      "inline-flex h-7 w-7 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1 focus-visible:outline-2 focus-visible:outline-cta disabled:opacity-40";
    if (turn.member) {
      const m = turn.member;
      const turnKey = `${turn.at}-${i}`;
      const copied = copiedTurnKey === turnKey;
      // 同一次 @ 几位：问题只在第一位上面画一次
      const prevTurn = i > 0 ? turns[i - 1] : null;
      const firstOfAsk = !prevTurn?.member || prevTurn.member.askId !== m.askId;
      const isExpert = Boolean(m.expertId);
      const handoffFrom = parseHandoffSource(m.how);
      const avatar = isExpert
        ? (embeddedExperts?.find((e) => e.id === m.expertId)?.avatar ?? m.shortName.slice(0, 1))
        : (embeddedOwners?.find((o) => o.stepIndex === m.stepIndex)?.avatar ?? m.shortName.slice(0, 1));
      return (
        <article key={turnKey} className="flex flex-col gap-5" aria-label={`${m.shortName} 的回答`}>
          {firstOfAsk && <QuestionBubble text={turn.question} at={turn.at} onEditResend={editResendQuestion} />}
          <div data-chat-message="1" className="group/msg relative">
            <div className="mb-1.5 flex items-center gap-2">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-inset text-micro font-medium text-l1" aria-hidden="true">
                {avatar}
              </span>
              {isExpert ? (
                <span className="text-xs font-medium text-l2">{m.shortName}</span>
              ) : (
                <button
                  type="button"
                  className="text-xs font-medium text-l2 hover:text-l1 hover:underline"
                  title={`进入「${m.shortName}」的私聊`}
                  onClick={() => onAskOwner?.(m.stepIndex)}
                >
                  {m.shortName}
                </button>
              )}
              <span
                className="text-micro text-l4"
                title={`${absTime(turn.at)}${m.modelLabel ? ` · ${m.modelLabel}` : ""}${turn.costUsd != null ? ` · $${turn.costUsd.toFixed(3)}` : ""}`}
              >
                {m.how === "inbox_assign"
                  ? "已放进待办箱"
                  : handoffFrom
                    ? `应「${handoffFrom}」点名补充${m.modelLabel ? ` · ${m.modelLabel}` : ""}`
                    : `${isExpert ? "只读专家" : "只读"}${m.modelLabel ? ` · ${m.modelLabel}` : ""}`}{" "}
                · {relTime(turn.at)}
              </span>
            </div>
            <div className="text-sm text-l1">
              <ChatMarkdown text={turn.answer} cwd={projectPath} />
            </div>
            <div
              data-copy-skip=""
              className={`mt-1 -ml-1.5 flex items-center gap-0.5 transition-opacity ${
                isLatestTurn ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100"
              }`}
            >
              <button
                type="button"
                className={actionIconBtn}
                aria-label={copied ? "已复制" : "复制回答"}
                title="复制回答"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(turn.answer)
                    .then(() => {
                      setCopiedTurnKey(turnKey);
                      window.setTimeout(() => setCopiedTurnKey((k) => (k === turnKey ? null : k)), 1200);
                    })
                    .catch(() => {});
                }}
              >
                {copied ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : <Copy size={13} strokeWidth={1.8} aria-hidden="true" />}
              </button>
              {!isExpert && onQuickKickoffOwner && m.how !== "inbox_assign" && (
                <button
                  type="button"
                  onClick={() => onQuickKickoffOwner(m.stepIndex)}
                  className="ml-1 rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  直接开工
                </button>
              )}
            </div>
          </div>
        </article>
      );
    }
    if (turn.echoOf) {
      const echo = parseAssistantAnswer(turn.answer, stepCount);
      // 停了 / 失败的派出去的目标：最新那条进展下面给「接着做」（2026-11-06）
      const rec = turns.find((t) => t.at === turn.echoOf)?.dispatched;
      const latestEcho = !turns.slice(i + 1).some((t) => t.echoOf === turn.echoOf);
      const resumable = latestEcho && rec?.mode === "goal" && !!rec.taskId && (rec.echoed === "stopped" || rec.echoed === "failed");
      return (
        <article key={`${turn.at}-${i}`} data-chat-message="1" className="flex flex-col gap-1.5" aria-label="派活进展">
          <div className="flex items-center gap-2">
            <span className="h-[3px] w-2.5 shrink-0 rounded-sm bg-cta" aria-hidden="true" />
            <span className="text-xs text-l3" title={absTime(turn.at)}>
              项目助手 · 派活进展 · {relTime(turn.at)}
            </span>
          </div>
          <p className="text-sm leading-6 text-l1">{echo.text}</p>
          {(echo.actions.length > 0 || resumable) && (
            <div className="flex flex-wrap gap-1.5">
              {resumable && (
                <button type="button" className={secondaryActionClass} disabled={busy} onClick={() => void resume(rec!.taskId!)}>
                  接着做
                </button>
              )}
              {echo.actions.map((action) => (
                <button key={`${action.kind}-${action.step ?? ""}`} type="button" className={secondaryActionClass} onClick={() => onAction(action, turn)}>
                  {action.label}
                </button>
              ))}
            </div>
          )}
        </article>
      );
    }
    const resolved = resolveTurnParts(turn, stepCount);
    // 只有最后一轮的问题能点选作答（前面的已经答过了）
    const openAsk = i === turns.length - 1 ? resolved.clarify : null;
    // 话与事实分开：它声称自己做了动作的句子换成如实说明（根源三，2026-11-06）
    const { lead, rest } = splitAnswerLead(guardClaims(resolved.text).text);
    const turnKey = `${turn.at}-${i}`;
    const copied = copiedTurnKey === turnKey;
    const isLocal = !turn.connection || turn.connection.startsWith("本地");
    const alreadyInspected = Boolean(turn.basis?.includes("文件（只读查看）") || turn.basis?.includes("项目助手 Agent（只读"));
    const canDraftFromTurn =
      !busy &&
      !isLocal &&
      !resolved.order &&
      !resolved.rework &&
      !resolved.clarify &&
      `${lead}${rest}`.trim().length >= 30;
    const canInspectTurn = !busy && !isLocal && !alreadyInspected && (imageCapable || !!inspectFallback);
    const costTitle =
      turn.costUsd != null ? ` · $${turn.costUsd < 0.1 ? turn.costUsd.toFixed(3) : turn.costUsd.toFixed(2)}` : "";
    const metaTitle = `${absTime(turn.at)}${turn.connection ? ` · ${turn.connection}` : ""}${turn.basis ? ` · 依据：${turn.basis}` : ""}${costTitle}`;
    return (
      <article key={turnKey} className="flex flex-col gap-5">
        <QuestionBubble text={turn.question} at={turn.at} onEditResend={editResendQuestion} />
        <div data-chat-message="1" className="group/msg relative">
          <div className="mb-1.5 flex items-center gap-2">
            <span className="h-[3px] w-2.5 shrink-0 rounded-sm bg-cta" aria-hidden="true" />
            <span className="text-xs text-l3" title={metaTitle}>
              {embedded && stepCount > 0 ? "项目统筹" : "项目助手"} · {relTime(turn.at)}
            </span>
          </div>
          {lead && (
            <p className="mb-2 border-l-2 border-cta pl-3 text-sm font-medium leading-6 text-l1">{lead}</p>
          )}
          {rest && (
            <div className="text-sm text-l1">
              <ChatMarkdown text={rest} cwd={projectPath} />
            </div>
          )}
          {resolved.memberVoices.length > 0 && (
            <MemberVoicesBlock voices={resolved.memberVoices} projectPath={projectPath} onOpenOwner={onAskOwner} onKickoffOwner={onQuickKickoffOwner} />
          )}
          {resolved.clarify && (
            <section className="mt-3 rounded-xl border border-hairline p-3" aria-label="要先问你一句">
              <p className="text-sm font-medium leading-6 text-l1">{resolved.clarify.question}</p>
              {openAsk ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {openAsk.options.map((o) => (
                    <button key={o} type="button" className={secondaryActionClass} disabled={busy} onClick={() => void send(o, null)}>
                      {o}
                    </button>
                  ))}
                  <span className="self-center text-micro text-l4">{openAsk.options.length ? "或者直接在下面打字回答" : "在下面打字回答"}</span>
                </div>
              ) : null}
            </section>
          )}
          {resolved.settingsApplied && (
            <AppliedSettingsCard applied={resolved.settingsApplied} projectPath={projectPath} onChanged={onSettingsChanged} />
          )}
          {resolved.rememberItems.length > 0 && (
            <RememberBundleCard items={resolved.rememberItems} projectPath={projectPath} onSaved={() => setMemoryTick((n) => n + 1)} />
          )}
          {resolved.expert && <ExpertProposalCard proposal={resolved.expert} projectPath={projectPath} />}
          {resolved.draftApply && (
            <DraftApplyCard
              draft={resolved.draftApply}
              projectPath={projectPath}
              onAction={(action) => onAction(action, turn)}
            />
          )}
          {resolved.rework && (
            <ReworkOrderCard
              order={resolved.rework}
              record={turn.dispatched ?? null}
              projectPath={projectPath}
              onSent={(record) => saveDispatched(turn.at, record)}
            />
          )}
          {resolved.order && (
            <WorkOrderCard
              order={resolved.order}
              record={turn.dispatched ?? null}
              projectPath={projectPath}
              workMode={effectiveProject?.workMode ?? null}
              steps={steps}
              onDispatch={(order) => dispatch(turn.at, order)}
              onReviewGoal={(taskId) =>
                onAction({ kind: "project", step: null, text: `goal:${taskId}`, label: "去验收" }, turn)
              }
              onReviewStep={(step) =>
                onAction({ kind: "review", step, text: "", label: `去评审第 ${step} 步` }, turn)
              }
              onPreread={(rec) => void prereadDispatch(rec)}
              onResumeGoal={(taskId) => void resume(taskId)}
              onAskWhy={(rec) => void askWhyDispatch(rec)}
              onCodingLane={codingLane}
            />
          )}
          {resolved.actions.length > 0 && (
            // 一条回答只一个显眼的按钮：有单子时主按钮是单子上的「派出去」，这里全降成文字按钮；否则第一个是次级按钮
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {resolved.actions.map((action, ai) => (
                <button
                  key={`${action.kind}-${action.step ?? ""}-${action.text === "schedule" ? "schedule" : ""}`}
                  type="button"
                  className={ai === 0 && !resolved.order && !resolved.rework ? secondaryActionClass : ghostActionClass}
                  title={action.text || undefined}
                  onClick={() => onAction(action, turn)}
                >
                  {action.label}
                </button>
              ))}
            </div>
          )}
          {/* 仅引用了说明书小节时留一行可点击的说明书链接；「依据」「花费」全部静默收进悬停 */}
          {resolved.guideHeadings.length > 0 && (
            <p className="mt-2 text-micro text-l4">
              参考说明书：
              {resolved.guideHeadings.map((h) => (
                <button
                  key={h}
                  type="button"
                  className="text-l3 underline decoration-dotted underline-offset-2 hover:text-l1"
                  title="在应用里打开说明书这一节"
                  onClick={() => setGuideHeading(h)}
                >
                  <span className="text-micro">「{h}」</span>
                </button>
              ))}
            </p>
          )}
          {/* 与聊天层 ConversationView 同款的回答底部快捷操作栏：最新一条常驻，历史回答悬停显现 */}
          <div
            data-copy-skip=""
            data-chat-actions={isLatestTurn ? "pinned" : "hover"}
            className={`mt-1.5 -ml-1.5 flex items-center gap-0.5 transition-opacity ${
              isLatestTurn ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100"
            }`}
          >
            <button
              type="button"
              className={actionIconBtn}
              aria-label={copied ? "已复制" : "复制回答"}
              title="复制回答的 Markdown 原文"
              onClick={() => {
                const raw = [lead, rest].filter(Boolean).join("\n\n") || turn.answer;
                void navigator.clipboard
                  ?.writeText(raw)
                  .then(() => {
                    setCopiedTurnKey(turnKey);
                    window.setTimeout(() => setCopiedTurnKey((k) => (k === turnKey ? null : k)), 1200);
                  })
                  .catch(() => toast("复制失败", "error"));
              }}
            >
              {copied ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : <Copy size={13} strokeWidth={1.8} aria-hidden="true" />}
            </button>
            {canDraftFromTurn && (
              <button
                type="button"
                disabled={busy}
                className={actionIconBtn}
                aria-label="据此起草派活"
                title="按这轮分析起草一张派活单"
                onClick={() => {
                  const excerpt = [lead, rest].filter(Boolean).join("\n").replace(/\s+/g, " ").trim().slice(0, 360);
                  void send(`按这轮分析起草一张派活单（原问：${turn.question.slice(0, 80)}）：\n${excerpt}`, null, "request");
                }}
              >
                <SendHorizontal size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            {canInspectTurn && (
              <button
                type="button"
                disabled={busy}
                className={actionIconBtn}
                aria-label={imageCapable ? "进文件核对" : `借用 ${inspectFallback!.agentLabel} 查文件`}
                title={imageCapable ? "只读查看项目文件重新核对" : `借用 ${inspectFallback!.agentLabel} 只读查文件核对`}
                onClick={() => {
                  void send(
                    turn.question,
                    null,
                    "project",
                    [],
                    true,
                    imageCapable ? null : inspectFallback,
                  );
                }}
              >
                <FileSearch size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            <span className="ml-1.5 text-micro text-l4" title={metaTitle}>
              {relTime(turn.at)}
            </span>
          </div>
        </div>
      </article>
    );
  }

  const activeBriefLines = brief && !briefOff ? brief.lines : [];

  // 顶栏右侧安静的图标工具：搜索/筛选、项目知识、更多（整理定下的事 / 清空记录），不再铺在输入框下面
  const headerTools = (
    <div className="flex shrink-0 items-center gap-0.5">
      {dockSwitch}
      {turns.length > 0 && (
        <button
          type="button"
          className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
            searchOpen || trimmedSearch || onlyDispatches
              ? "bg-hover text-l1"
              : "text-l3 hover:bg-hover hover:text-l1"
          }`}
          aria-label="搜索或筛选记录"
          aria-pressed={searchOpen}
          title="搜索历史问答或仅看派活"
          onClick={() => {
            if (searchOpen) {
              setSearchOpen(false);
              setSearchQuery("");
              setOnlyDispatches(false);
            } else {
              setSearchOpen(true);
              window.requestAnimationFrame(() => searchInputRef.current?.focus());
            }
          }}
        >
          <Search size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
      {projectPath && (
        <button
          type="button"
          className="relative inline-flex h-7 w-7 items-center justify-center rounded-lg text-l3 transition-colors hover:bg-hover hover:text-l1"
          aria-label={memoryCount ? `项目知识（${memoryCount} 条）` : "项目知识"}
          title={memoryCount ? `项目知识（${memoryCount} 条）— 查看或修改这个项目的长期规矩` : "项目知识 — 查看或新增这个项目的长期规矩"}
          onClick={() => setMemoryOpen(true)}
        >
          <BookMarked size={14} strokeWidth={1.8} aria-hidden="true" />
          {memoryCount != null && memoryCount > 0 && (
            <span className="pointer-events-none absolute -right-0.5 top-0.5 min-w-3.5 rounded-full bg-inset px-1 text-center text-micro font-medium leading-3.5 text-l2 ring-1 ring-hairline">
              {memoryCount > 99 ? "99+" : memoryCount}
            </span>
          )}
        </button>
      )}
      {(turns.length > 0 || embeddedMenuExtra.length > 0) && (
        <div className="relative" data-assistant-menu>
          <button
            type="button"
            className={`relative inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
              headerMenuOpen ? "bg-hover text-l1" : "text-l3 hover:bg-hover hover:text-l1"
            }`}
            aria-label="更多操作"
            aria-expanded={headerMenuOpen}
            title={dueForSummary ? "更多操作（聊了一阵了，可整理定下的事）" : "更多操作"}
            onClick={() => setHeaderMenuOpen((v) => !v)}
          >
            <MoreHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
            {dueForSummary && (
              <span className="pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-cta" aria-hidden="true" />
            )}
          </button>
          {headerMenuOpen && (
            <div
              role="menu"
              className="ccode-composer-popover absolute right-0 top-8 z-30 min-w-44 p-1.5"
            >
              {turns.length >= 2 && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                  title="把最近这阵聊定下的长期规矩整理出来，你逐条确认才记进项目知识"
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    const f = summaryFocus(turns, summarizedAt);
                    markSummarized();
                    void send(SUMMARY_QUESTION, f, "project");
                  }}
                >
                  <Sparkles size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                  <span className="min-w-0 flex-1">整理定下的事</span>
                  {dueForSummary && <span className="size-1.5 shrink-0 rounded-full bg-cta" aria-hidden="true" />}
                </button>
              )}
              {embeddedMenuExtra.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  disabled={item.disabled}
                  title={item.title}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    item.onSelect();
                  }}
                >
                  {item.icon && (
                    <span className="shrink-0 text-l3" aria-hidden="true">
                      {item.icon}
                    </span>
                  )}
                  <span className="min-w-0 flex-1">{item.label}</span>
                </button>
              ))}
              {turns.length > 0 && (
                <>
                  {(turns.length >= 2 || embeddedMenuExtra.length > 0) && (
                    <div className="my-1 h-px bg-hairline/70" role="separator" />
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-l3 transition-colors hover:bg-err/25 hover:text-err-text disabled:opacity-50"
                    onClick={() => {
                      setHeaderMenuOpen(false);
                      void clear();
                    }}
                  >
                    <Trash2 size={13} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                    <span>清空记录</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const composer = (
    <div className="space-y-2">
      {focus && (
        <p className="text-xs text-l3">
          这次重点：{focus.title}
          <button type="button" className="ml-2 text-l3 underline hover:text-l1" onClick={() => setFocus(null)}>
            不带
          </button>
        </p>
      )}
      {!empty && quickAsksOpen && (
        <div
          data-assistant-menu
          className="rounded-xl border border-hairline bg-raised p-1.5 shadow-sm"
          aria-label="推荐问题"
        >
          <p className="px-2 pb-1 pt-0.5 text-micro text-l4">推荐问题</p>
          {asks.map((a) => (
            <button
              key={a.q}
              type="button"
              className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-l1 hover:bg-hover disabled:opacity-50"
              disabled={busy}
              title={a.hint}
              onClick={() => {
                setQuickAsksOpen(false);
                void send(a.q, a.focus ?? focus);
              }}
            >
              <span className="min-w-0 truncate">{a.q}</span>
              <ArrowRight size={12} className="shrink-0 text-l4" aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
      {imageNote && <p className="px-1 text-micro text-warn-text">{imageNote}</p>}
      {mentionRange && (
        <div
          className="ccode-float-surface ccode-composer-popover max-h-56 overflow-auto p-1"
          role="listbox"
          aria-label={embedded && embeddedOwners?.length ? "点名负责人或引用项目文件" : "引用项目文件"}
        >
          {mentionOwnerItems.length > 0 && (
            <div className="mb-1">
              <p className="px-2 pb-0.5 pt-0.5 text-micro text-l4">项目群成员</p>
              {mentionOwnerItems.map((item, idx) => (
                <button
                  key={
                    item.kind === "all_owners"
                      ? "all"
                      : item.kind === "owner"
                        ? `owner-${item.owner.stepIndex}`
                        : `expert-${item.expert.id}`
                  }
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIdx}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs ${
                    idx === mentionIdx ? "bg-hover text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                  }`}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    pickMentionItem(item);
                  }}
                >
                  {item.kind === "all_owners" ? (
                    <>
                      <span className="font-medium">@所有负责人</span>
                      <span className="text-micro text-l4">
                        各答一句 · {embeddedOwners?.length ?? 0} 位
                      </span>
                    </>
                  ) : item.kind === "expert" ? (
                    <>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-field bg-inset text-micro text-l1">
                          {item.expert.avatar}
                        </span>
                        <span className="truncate font-medium">@{item.expert.name}</span>
                      </span>
                      <span className="shrink-0 text-micro text-l4">专家 · 只读</span>
                    </>
                  ) : (
                    <>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-field bg-inset text-micro text-l1">
                          {item.owner.avatar}
                        </span>
                        <span className="truncate font-medium">@{item.owner.shortName}</span>
                      </span>
                      {(item.owner.inboxPendingCount ?? 0) > 0 && (
                        <span className="shrink-0 text-micro text-l4">
                          待办 {item.owner.inboxPendingCount}
                        </span>
                      )}
                    </>
                  )}
                </button>
              ))}
            </div>
          )}
          {mentionOwnerItems.length > 0 && (mentionFiles === null || mentionMatches.length > 0) && (
            <div className="my-1 border-t border-hairline" />
          )}
          {mentionFiles === null ? (
            <p className="px-2 py-1 text-xs text-l4">正在读取项目文件列表…</p>
          ) : mentionMatches.length === 0 && mentionOwnerItems.length === 0 ? (
            <p className="px-2 py-1 text-xs text-l4">没有匹配的负责人或项目文件</p>
          ) : mentionMatches.length > 0 ? (
            <>
              {embedded && embeddedOwners && embeddedOwners.length > 0 && (
                <p className="px-2 pb-0.5 pt-0.5 text-micro text-l4">项目文件</p>
              )}
              {mentionMatches.map((entry, fileIdx) => {
                const idx = mentionOwnerItems.length + fileIdx;
                return (
                  <button
                    key={entry.path}
                    type="button"
                    role="option"
                    aria-selected={idx === mentionIdx}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left font-mono text-xs ${
                      idx === mentionIdx ? "bg-hover text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                    }`}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      pickMentionItem({ kind: "file", path: entry.path });
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{entry.path}</span>
                  </button>
                );
              })}
            </>
          ) : null}
        </div>
      )}
      {/* 嵌入项目群：点底部 @ 展开的成员选择浮层（同时覆盖步骤负责人与本项目只读专家） */}
      {hasMentionTargets && ownerPickerOpen && (
        <div
          data-assistant-menu
          role="listbox"
          aria-label="选择发给哪位成员"
          className="ccode-float-surface ccode-composer-popover p-1.5"
        >
          <p className="px-2 pb-1 pt-0.5 text-micro text-l4">发给谁（可多选）</p>
          <button
            type="button"
            role="option"
            aria-selected={!hasOwnerTarget}
            onClick={() => {
              setSelectedOwnerIdxs([]);
              setSelectedExpertIds([]);
              setOwnerPickerOpen(false);
              inputRef.current?.focus();
            }}
            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
              !hasOwnerTarget ? "ccode-popover-row-active font-medium text-l1" : "text-l2 hover:bg-hover hover:text-l1"
            }`}
          >
            <span>项目助手（默认）</span>
            <span className="text-micro text-l4">问进度 / 统筹</span>
          </button>
          {(embeddedOwners?.length ?? 0) > 0 && (
            <>
              <div className="my-1 border-t border-hairline" />
              {(embeddedOwners?.length ?? 0) > 1 && (
                <button
                  type="button"
                  role="option"
                  aria-selected={selectedOwners.length === (embeddedOwners?.length ?? 0)}
                  onClick={() => {
                    setSelectedOwnerIdxs((embeddedOwners ?? []).map((o) => o.stepIndex));
                    setOwnerPickerOpen(false);
                    inputRef.current?.focus();
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                    selectedOwners.length === (embeddedOwners?.length ?? 0)
                      ? "ccode-popover-row-active font-medium text-l1"
                      : "text-l2 hover:bg-hover hover:text-l1"
                  }`}
                >
                  <span className="font-medium">@所有负责人</span>
                  <span className="text-micro text-l4">各答一句 · 调 {embeddedOwners?.length ?? 0} 次</span>
                </button>
              )}
              {(embeddedOwners ?? []).map((owner) => {
                const active = selectedOwnerIdxs.includes(owner.stepIndex);
                return (
                  <div
                    key={owner.stepIndex}
                    className={`flex items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors ${
                      active ? "ccode-popover-row-active text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={active}
                      onClick={() => {
                        setSelectedOwnerIdxs((cur) => toggleOwner(cur, owner.stepIndex));
                        inputRef.current?.focus();
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-inset text-micro font-medium text-l1">
                        {active ? <Check size={11} strokeWidth={2.2} aria-hidden="true" /> : owner.avatar}
                      </span>
                      <span className="truncate font-medium">@{owner.shortName}</span>
                      {(owner.inboxPendingCount ?? 0) > 0 && (
                        <span className="shrink-0 text-micro text-l4">待办 {owner.inboxPendingCount}</span>
                      )}
                    </button>
                    {onAskOwner && (
                      <button
                        type="button"
                        onClick={() => {
                          setOwnerPickerOpen(false);
                          onAskOwner(owner.stepIndex);
                        }}
                        className="shrink-0 rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-canvas hover:text-l1"
                      >
                        去私聊
                      </button>
                    )}
                  </div>
                );
              })}
            </>
          )}
          {(embeddedExperts?.length ?? 0) > 0 && (
            <>
              <div className="my-1 border-t border-hairline" />
              <p className="px-2 pb-0.5 pt-0.5 text-micro text-l4">本项目专家（只读）</p>
              {(embeddedExperts ?? []).map((exp) => {
                const active = selectedExpertIds.includes(exp.id);
                return (
                  <button
                    key={exp.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => {
                      setSelectedExpertIds((cur) => toggleExpert(cur, exp.id));
                      inputRef.current?.focus();
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors ${
                      active ? "ccode-popover-row-active text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-inset text-micro font-medium text-l1">
                        {active ? <Check size={11} strokeWidth={2.2} aria-hidden="true" /> : exp.avatar}
                      </span>
                      <span className="truncate font-medium">@{exp.name}</span>
                    </span>
                    <span className="shrink-0 text-micro text-l4">只读</span>
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}
      {/* 聊天层同款输入卡 + 底部 32px 状态栏（紧密贴合，与 ChatComposer + TerminalStatusBar 同构） */}
      <div>
      <TeamComposerImageStage
        images={images}
        viewingPath={viewingImagePath}
        markCounterRef={markCounterRef}
        onChangeMarkup={(path, markup) =>
          setImages((cur) => cur.map((x) => (x.path === path ? { ...x, markup } : x)))
        }
        onBoxAdded={(n) => {
          markCounterRef.current = Math.max(markCounterRef.current, n);
          setDraft((cur) => appendMarkRef(cur, n));
        }}
        onClose={() => setViewingImagePath(null)}
      />
      <ComposerAura
        hasPet={pet.hasPet}
        pet={pet.petNode}
        effortTone={pet.effortToneValue}
        above={
          <TeamComposerStashBar
            stashed={stash.stashed}
            hasDraft={Boolean(draft.trim() || images.length > 0)}
            onRestore={stash.restoreNow}
            onDiscard={stash.discardStash}
          />
        }
      >
        <form
          className="ccode-composer-box ccode-assistant-composer relative overflow-visible border border-composer-edge bg-composer transition-colors"
          onSubmit={(event) => {
            event.preventDefault();
            submitComposer();
          }}
          onDragOver={(event) => {
            const items = Array.from(event.dataTransfer.items);
            if (items.some((it) => it.type.startsWith("image/") || it.kind === "file" || it.type === "text/plain")) {
              event.preventDefault();
            }
          }}
          onDrop={(event) => {
            const imgFiles = Array.from(event.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
            if (imgFiles.length > 0) {
              event.preventDefault();
              for (const f of imgFiles) void addImageFile(f);
              return;
            }
            const rawText = event.dataTransfer.getData("text/plain").trim();
            if (rawText && projectPath) {
              const normRoot = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
              const normRaw = rawText.replace(/^file:\/\//i, "").replace(/\\/g, "/");
              let rel = normRaw;
              if (normRaw.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
                rel = normRaw.slice(normRoot.length + 1);
              }
              if (rel && !rel.startsWith("/") && !rel.includes("..")) {
                event.preventDefault();
                setDraft((cur) => `${cur}${cur && !/\s$/.test(cur) ? " " : ""}\`${rel}\` `);
              }
            }
          }}
        >
          <TeamComposerImageStrip
            images={images}
            viewingPath={viewingImagePath}
            onOpenStage={(path) => setViewingImagePath((cur) => (cur === path ? null : path))}
            onRemove={removeImage}
          />
          {images.length > 0 && (!imageCapable || modelImageWarning) && (
            <p className="relative flex items-start gap-1.5 px-3 pt-2 text-micro text-caution-text">
              <span className="ccode-icon-line">
                <TriangleAlert size={12} strokeWidth={1.8} aria-hidden="true" />
              </span>
              <span className="min-w-0">
                {!imageCapable ? (
                  <>
                    现在的连接看不了图：点右下角模型菜单换成 Claude Code / Codex / Kimi Code / Grok Build，或把图里的字打出来
                    {inspectFallback && (
                      <>
                        {" · "}
                        <button
                          type="button"
                          className="underline decoration-dotted underline-offset-2 hover:text-l1"
                          disabled={busy}
                          onClick={() => void send(draft, focus, "mixed", images, true, inspectFallback)}
                        >
                          <span className="text-micro">借用 {inspectFallback.agentLabel} 看图发送</span>
                        </button>
                      </>
                    )}
                  </>
                ) : (
                  modelImageWarning
                )}
              </span>
            </p>
          )}
          <div className="ccode-composer-row relative px-2 py-1.5">
            <span data-slot="add" className="flex h-[34px] min-w-0 shrink-0 items-center gap-0.5">
              <TeamComposerPlusMenu
                cwd={projectPath}
                disabled={busy}
                hasDraft={Boolean(draft.trim() || images.length > 0)}
                hasStash={Boolean(stash.stashed)}
                onPickFiles={() => void handlePickFiles()}
                onScreenCapture={() => void handleScreenCapture()}
                onInsertProjectFiles={(paths) => void addPickedPaths(paths)}
                onInsertPrompt={(body) => {
                  setDraft((cur) => applyPrompt(cur, body, false));
                  window.requestAnimationFrame(() => inputRef.current?.focus());
                }}
                onStash={stash.stashNow}
                onOpenChange={setPlusMenuOpen}
              />
              {hasMentionTargets ? (
                hasOwnerTarget ? (
                  <span className="inline-flex h-7 max-w-[12rem] shrink-0 items-center gap-1 rounded-md border border-cta-bd/40 bg-cta-pill px-2 text-micro font-medium text-cta-pill-text">
                    <button
                      type="button"
                      data-assistant-menu
                      onClick={() => setOwnerPickerOpen((v) => !v)}
                      className="truncate hover:underline"
                      title="加减成员或切回项目助手"
                    >
                      @{ownerLabel}
                    </button>
                    <button
                      type="button"
                      aria-label="切回问项目助手"
                      onClick={() => {
                        setSelectedOwnerIdxs([]);
                        setSelectedExpertIds([]);
                      }}
                      className="inline-flex size-3.5 items-center justify-center rounded hover:bg-canvas/40"
                    >
                      <X size={10} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    data-assistant-menu
                    aria-label="选择 @ 某位负责人或专家"
                    aria-expanded={ownerPickerOpen}
                    title="点这里 @ 负责人或专家：默认请他们各答一句，负责人也能直接开工或交代任务；不选则由项目统筹接话"
                    onClick={() => {
                      setQuickAsksOpen(false);
                      setOwnerPickerOpen((v) => !v);
                    }}
                    className={`inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
                      ownerPickerOpen ? "bg-hover text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <AtSign size={15} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )
              ) : (
                !empty && (
                  <button
                    type="button"
                    data-assistant-menu
                    className={`inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
                      quickAsksOpen ? "bg-hover text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                    }`}
                    aria-label="推荐问题"
                    aria-expanded={quickAsksOpen}
                    title="推荐问题"
                    disabled={busy}
                    onClick={() => setQuickAsksOpen((v) => !v)}
                  >
                    <MessageCircleQuestion size={15} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )
              )}
            </span>
            <div data-slot="text" className="relative min-w-0">
              <textarea
                ref={inputRef}
                data-fade-top={composerFade.top || undefined}
                data-fade-bottom={composerFade.bottom || undefined}
                className={`ccode-composer-text block w-full resize-none bg-transparent px-1.5 pb-[6.5px] pt-[3.5px] text-sm leading-6 text-l1 caret-l1 outline-none placeholder:text-l3 ${
                  composerExpanded ? "max-h-[min(60vh,40rem)] min-h-[min(40vh,24rem)]" : "max-h-[13.5rem]"
                } ${composerFade.overflow || composerExpanded ? "pr-8" : ""}`}
                rows={1}
                value={draft}
                maxLength={2000}
                placeholder={
                  hasOwnerTarget
                    ? onAskOwners
                      ? canAssignTarget
                        ? `问「${ownerLabel}」，各自只读答一句（回车发送；要他们去做点右边「交给${selectedOwners.length > 1 ? "他们" : "他"}做」）…`
                        : `问「${ownerLabel}」，各自只读答一句（回车发送）…`
                      : `交代给「${ownerLabel}」待办（回车直接写入待办箱）…`
                    : hasMentionTargets
                      ? "跟项目统筹说，或输入 @ 点名专家…"
                      : mood.restPose === "sleep"
                        ? "问点什么，它就醒…"
                        : "问点什么…（可 @ 引用文件或粘贴截图）"
                }
                aria-label={hasOwnerTarget ? `问 ${ownerLabel}` : "问项目助手"}
                onCompositionStart={imeRef.current.onCompositionStart}
                onCompositionEnd={imeRef.current.onCompositionEnd}
                onPaste={(event) => {
                  // 剪贴板里有图就接管（存成附图），纯文字照常粘贴
                  const items = Array.from(event.clipboardData?.items ?? []);
                  const idx = firstImageItem(items);
                  if (idx < 0) return;
                  event.preventDefault();
                  const file = items[idx].getAsFile();
                  if (file) void addImageFile(file);
                }}
                onChange={(event) => {
                  const val = event.target.value;
                  setDraft(val);
                  pet.triggerKeyBeat();
                  updateMentionFromInput(val, event.target.selectionStart);
                }}
                onScroll={(event) => {
                  const el = event.currentTarget;
                  syncComposerFade(el);
                  el.dataset.scrolling = "1";
                  if (composerScrollIdleRef.current) clearTimeout(composerScrollIdleRef.current);
                  composerScrollIdleRef.current = setTimeout(() => {
                    delete el.dataset.scrolling;
                  }, 900);
                }}
                onClick={(event) => {
                  updateMentionFromInput(event.currentTarget.value, event.currentTarget.selectionStart);
                }}
                onKeyUp={(event) => {
                  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                    updateMentionFromInput(event.currentTarget.value, event.currentTarget.selectionStart);
                  }
                }}
                onKeyDown={(event) => {
                  if (imeRef.current.blocksKey(event)) return;
                  if (mentionRange && unifiedMentionItems.length > 0) {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      setMentionIdx((i) => (i + 1) % unifiedMentionItems.length);
                      return;
                    }
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      setMentionIdx((i) => (i - 1 + unifiedMentionItems.length) % unifiedMentionItems.length);
                      return;
                    }
                    if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
                      event.preventDefault();
                      pickMentionItem(
                        unifiedMentionItems[Math.min(mentionIdx, unifiedMentionItems.length - 1)],
                      );
                      return;
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setMentionRange(null);
                      return;
                    }
                  } else if (mentionRange && event.key === "Escape") {
                    event.preventDefault();
                    setMentionRange(null);
                    return;
                  }
                  if (event.key === "Escape" && composerExpanded) {
                    event.preventDefault();
                    setComposerExpanded(false);
                    return;
                  }
                  if (event.key === "Backspace" && !draft && hasOwnerTarget) {
                    setSelectedOwnerIdxs([]);
                    setSelectedExpertIds([]);
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    submitComposer();
                  }
                }}
              />
              {(composerFade.overflow || composerExpanded) && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setComposerExpanded((v) => !v);
                    window.requestAnimationFrame(() => inputRef.current?.focus());
                  }}
                  title={composerExpanded ? "收回（Esc）" : "展开输入框，写长文更方便"}
                  aria-label={composerExpanded ? "收回输入框" : "展开输入框"}
                  aria-pressed={composerExpanded}
                  className="absolute right-0 top-0.5 inline-flex size-7 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  {composerExpanded ? (
                    <Minimize2 size={14} strokeWidth={1.8} aria-hidden="true" />
                  ) : (
                    <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
                  )}
                </button>
              )}
            </div>
            <div data-slot="send" className="flex h-[34px] shrink-0 items-center gap-1">
              <TeamComposerTrailingTools
                dictating={voice.dictating}
                disabled={busy}
                onToggleVoice={voice.toggleDictation}
                hasDraft={Boolean(draft.trim() || images.length > 0)}
                hasStash={Boolean(stash.stashed)}
                onStash={stash.stashNow}
              />
              {canAssignTarget && onAskOwners && onAssignOwner && (
                <button
                  type="button"
                  disabled={ownerBusy || !draft.trim()}
                  onClick={() => void submitOwnerAssign()}
                  className={`${ghostActionClass} !h-6 shrink-0 whitespace-nowrap !px-2 !text-micro`}
                  title={`写进「${ownerLabel}」的待办箱，下一轮干活时处理`}
                >
                  交给{selectedOwners.length > 1 ? "他们" : "他"}做
                </button>
              )}
              {/* 发送钮与聊天输入框同一块 M▁ 光标（App.css .ccode-send-block）：没字是淡箭头，有字亮琥珀，问着时变成停止钮 */}
              <button
                type={busy && !hasOwnerTarget ? "button" : "submit"}
                className="ccode-send-block"
                data-state={
                  busy && !hasOwnerTarget
                    ? "stop"
                    : draft.trim() || (!hasOwnerTarget && images.length > 0)
                      ? "ready"
                      : "empty"
                }
                disabled={
                  hasOwnerTarget
                    ? ownerBusy || !draft.trim()
                    : !busy && !draft.trim() && images.length === 0
                }
                aria-label={hasOwnerTarget ? (onAskOwners ? `问${ownerLabel}` : "交给他做") : busy ? "停止" : "发送"}
                title={
                  hasOwnerTarget
                    ? onAskOwners
                      ? `请「${ownerLabel}」各自只读答一句（Enter）`
                      : `放入「${ownerLabel}」待办箱`
                    : busy
                      ? "停止这次提问（原问题放回输入框）"
                      : "Enter 发送 · Shift+Enter 换行"
                }
                onClick={busy && !hasOwnerTarget ? stopAsk : undefined}
              >
                <ArrowUp size={13} strokeWidth={2.4} aria-hidden="true" className="ccode-send-arrow" />
                <Square size={8} strokeWidth={0} fill="currentColor" aria-hidden="true" className="ccode-send-stop" />
              </button>
            </div>
          </div>
        </form>
      </ComposerAura>
      {/* 底部 32px 状态栏：与聊天层 TerminalStatusBar 像素级齐平——左运行形态，右同款对话模型与思考强度选单 */}
      <div className="flex h-8 min-w-0 items-center justify-between gap-2 px-0.5 text-micro select-none">
        <span
          className="inline-flex min-w-0 items-center gap-1.5 truncate text-micro text-l4"
          title={hasOwnerTarget ? `发给 ${ownerLabel}：各自按成员页绑定只读答一句，不改文件` : conn.modeHint}
        >
          <span
            className={`size-1.5 shrink-0 rounded-full ${
              hasOwnerTarget
                ? "bg-cta"
                : conn.agentId !== null && TIER1_ASSISTANT_AGENTS.includes(conn.agentId)
                  ? "bg-ok-text/80"
                  : imageCapable
                    ? "bg-l3"
                    : "bg-warn-text/80"
            }`}
            aria-hidden="true"
          />
          <span className="truncate">
            {hasOwnerTarget ? `发给 @${ownerLabel} · 只读答一句` : conn.modeLabel}
          </span>
        </span>
        <ChatSlotModelMenu
          slotKind="assistant"
          binding={effectiveProject?.taskBindings?.[ASSISTANT_BINDING_SLOT]}
          resolved={{
            agentId: conn.agentId,
            profileId: conn.profileId,
            model: conn.model,
            effort: conn.effort,
          }}
          defaultSummary={defaultAssistantSummary}
          defaultProfiles={effectiveProject?.defaultProfiles}
          disabled={busy || savingSlot}
          hasImages={images.length > 0}
          onImageWarning={setModelImageWarning}
          onOpenChange={setModelMenuOpen}
          onSave={saveAssistantModel}
          onAddConnection={() => useAppStore.getState().setPage("profiles")}
          ariaLabel="切换项目助手对话模型与思考强度"
        />
      </div>
      </div>
    </div>
  );

  const bodyContent = (
    <>
      {/* 顶部唯一粘滞区：合并「等你的事」与「现在的情况」，以及按需展开的历史搜索条；都为空时 empty:hidden 不占位 */}
      <div className={`sticky top-0 z-10 ${embedded ? "mb-2 bg-chat-canvas" : "-mx-5 -mt-4 mb-2 bg-canvas"} empty:hidden`}>
        {projectPath && !hideDesk && (
          <AssistantDesk
            projectPath={projectPath}
            briefLines={activeBriefLines}
            briefSince={brief?.since ?? null}
            assistantBusy={busy}
            onBriefAction={(action) => onAction(action, { at: "", question: "", answer: "", connection: "" })}
            onBriefAsk={(line) => {
              if (line.kind === "knowledge-draft" && projectPath) {
                try {
                  localStorage.setItem(NO_DRAFT_KEY(projectPath), "1");
                } catch {
                  /* 存不了就只是这次收起 */
                }
                setBrief((b) => (b ? { ...b, lines: b.lines.filter((l) => l.kind !== "knowledge-draft") } : b));
              }
              void send(line.ask!.question, line.ask!.focus, line.ask!.intent);
            }}
            onDismissBrief={() => {
              markSeenNow(projectPath);
              setBriefOff(true);
            }}
            onDismissKnowledgeDraft={() => {
              if (!projectPath) return;
              try {
                localStorage.setItem(NO_DRAFT_KEY(projectPath), "1");
              } catch {
                /* 存不了就只是这次收起 */
              }
              setBrief((b) => (b ? { ...b, lines: b.lines.filter((l) => l.kind !== "knowledge-draft") } : b));
            }}
          />
        )}
        {searchOpen && turns.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-hairline bg-canvas px-4 py-2">
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              placeholder="搜历史问答或派活标题…"
              aria-label="搜索项目助手历史问答"
              className="min-w-0 flex-1 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchOpen(false);
                  setSearchQuery("");
                  setOnlyDispatches(false);
                }
              }}
            />
            {(onlyDispatches || (hasDispatches && turns.some((t) => !t.dispatched && !t.echoOf))) && (
              <button
                type="button"
                className={`shrink-0 rounded-full border px-2 py-0.5 text-micro transition-colors ${
                  onlyDispatches
                    ? "border-cta-bd bg-hover font-medium text-l1"
                    : "border-hairline text-l3 hover:text-l1"
                }`}
                aria-pressed={onlyDispatches}
                onClick={() => setOnlyDispatches((v) => !v)}
              >
                <span className="text-micro">仅派活</span>
              </button>
            )}
            <span className="shrink-0 text-micro tabular-nums text-l4">
              {trimmedSearch || onlyDispatches ? `${visibleTurns.length}/${turns.length}` : `${turns.length} 轮`}
            </span>
            <button
              type="button"
              className="shrink-0 text-l4 hover:text-l1"
              aria-label="关闭搜索"
              onClick={() => {
                setSearchOpen(false);
                setSearchQuery("");
                setOnlyDispatches(false);
              }}
            >
              <X size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      {embedded && embeddedStreamTop && <div className="mb-3">{embeddedStreamTop}</div>}
      {empty ? (
        embedded ? (
          <div className="px-1 pt-1">
            <p className="text-xs text-l3">可以直接问项目里的进展、问题，或交代要做的事：</p>
            <ul className="-mx-2 mt-2 space-y-0.5">
              {asks.map((a) => (
                <li key={a.q}>
                  <button
                    type="button"
                    className="group flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-hover"
                    onClick={() => void send(a.q, a.focus ?? focus)}
                  >
                    <span
                      className="ml-1 h-[3px] w-2.5 shrink-0 rounded-sm bg-l4 transition-colors group-hover:bg-cta group-focus-visible:bg-cta"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm text-l1">{a.q}</span>
                      <span className="block text-xs text-l3">{a.hint}</span>
                    </span>
                    <ArrowRight size={14} className="mr-1 shrink-0 text-l4 group-hover:text-l2" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
        <div className="px-1 pt-8">
          <MesaBuddy size={72} pose={mood.greetPose} prop={mood.prop} />
          <h3 className="mt-5 text-lg font-semibold text-l1">{mood.greeting}</h3>
          <p
            className="mt-2 text-sm leading-6 text-l3"
            title="交代要做的事，我问清楚后起草派活单，你点「派出去」才交给 AI 做；我自己不改文件"
          >
            问项目里的事，或交代要做的事。
          </p>
          {/* 建议问题：行间留白 + 悬停整行浅底，不画横线；记号是淡灰 M▁ 横光标，悬停才亮成琥珀（琥珀只表示「你在这里写 / 轮到你」，常亮会读成三件事在等你） */}
          <ul className="-mx-2 mt-8 space-y-0.5">
            {asks.map((a) => (
              <li key={a.q}>
                <button
                  type="button"
                  className="group flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-hover"
                  onClick={() => void send(a.q, a.focus ?? focus)}
                >
                  <span
                    className="ml-1 h-[3px] w-2.5 shrink-0 rounded-sm bg-l4 transition-colors group-hover:bg-cta group-focus-visible:bg-cta"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm text-l1">{a.q}</span>
                    <span className="block text-xs text-l3">{a.hint}</span>
                  </span>
                  <ArrowRight size={14} className="mr-1 shrink-0 text-l4 group-hover:text-l2" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </div>
        )
      ) : (
        <div className="flex flex-col gap-7">
          {hiddenEarlierCount > 0 && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setTurnWindow((n) => n + 40)}
                className="rounded-full border border-hairline bg-raised px-3 py-1 text-micro text-l3 transition-colors hover:border-field hover:text-l1"
              >
                显示更早 {hiddenEarlierCount} 轮对话
              </button>
            </div>
          )}
          {visibleTurns.length === 0 && (trimmedSearch || onlyDispatches) ? (
            <p className="py-6 text-center text-xs text-l4">
              {trimmedSearch ? `没有匹配「${trimmedSearch}」的历史记录` : "暂无派活记录"}
            </p>
          ) : (
            renderedTurns.map(({ turn, i }, vi, visible) => {
              // 换天时先画一道分隔（本机时区）；同一天的不画
              const prev = vi > 0 ? visible[vi - 1].turn : null;
              const divider =
                turn.at && (!prev || !sameLocalDay(prev.at, turn.at)) ? (
                  <div className="flex items-center gap-2 text-micro text-l4" role="separator" aria-label={assistantDayLabel(turn.at)}>
                    <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
                    {assistantDayLabel(turn.at)}
                    <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
                  </div>
                ) : null;
              return (
                <Fragment key={`${turn.at}-${i}`}>
                  {divider}
                  <div data-outline-msg={i} className="scroll-mt-4">{renderTurn(turn, i)}</div>
                </Fragment>
              );
            })
          )}
          {ownerAsking && (
            <article className="flex flex-col gap-3" aria-label="负责人正在答">
              <QuestionBubble text={ownerAsking.question} />
              <div className="flex min-w-0 items-center gap-2 text-sm text-l3">
                <MesaStatusLead text={`${ownerAsking.names} 正在答（只读）…`} motion="thinking" sweep />
              </div>
              {Object.entries(ownerAsking.streams).map(([idx, s]) => (
                <div
                  key={idx}
                  className="rounded-lg border border-hairline bg-inset/40 px-3 py-2 text-xs text-l2"
                >
                  <div className="flex items-center gap-2 text-micro text-l3">
                    <span className="font-medium text-l1">{s.shortName}</span>
                    {s.step && <span>· {s.step}</span>}
                  </div>
                  {s.text && (
                    <p className="mt-1 whitespace-pre-wrap leading-relaxed text-l2">{s.text}</p>
                  )}
                </div>
              ))}
            </article>
          )}
          {busy && (
            <article className="flex flex-col gap-3">
              {pending && <QuestionBubble text={pending} />}
              <div className="flex min-w-0 items-center gap-2 text-sm text-l3">
                {/* 与聊天层生成中那一行同一个 M▁ 状态头（MesaStatusLead：光标呼吸 + 光带扫过），2026-11-04 用户：「用 Mesa 的聊天层图标显示」；
                    只读查看时实时写正在读哪个文件 / 搜什么（后端推来的步骤） */}
                <MesaStatusLead
                  text={
                    liveStep ??
                    (liveText
                      ? "正在写…"
                      : conn.agentId !== null && TIER1_ASSISTANT_AGENTS.includes(conn.agentId)
                        ? "正在查看项目…"
                        : inspecting
                          ? INSPECT_WAITING
                          : INTENT_WAITING[intent])
                  }
                  motion={liveText ? "write" : liveStep ? "read" : "thinking"}
                  sweep
                />
                {waited >= 3 && (
                  <span className="shrink-0 text-xs tabular-nums text-l4" aria-hidden="true">
                    {waited} 秒
                  </span>
                )}
              </div>
              {/* 边生成边出字：动作标记、派活单写完前先不画，最终回答到了整段换上 */}
              {liveText && (
                <div className="text-sm text-l1">
                  <ChatMarkdown text={guardClaims(resolveTurnParts({ answer: liveText }, stepCount).text).text.replace(/\[\[[^\]]*$|:::[\s\S]*$/, "")} cwd={projectPath} />
                </div>
              )}
            </article>
          )}
          {error && (
            <article className="flex flex-col gap-3">
              {failed && <QuestionBubble text={failed.question} />}
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm leading-6 text-err-text">没问成：{error}</p>
                  {failed && (
                    <button
                      type="button"
                      className={`${secondaryActionClass} mt-2`}
                      onClick={() => {
                        setError(null);
                        void send(failed.question, failed.focus, undefined, failed.images ?? []);
                      }}
                    >
                      再问一次
                    </button>
                  )}
                </div>
              </div>
            </article>
          )}
        </div>
      )}
      {embedded && embeddedStreamBottom && <div className="mt-4">{embeddedStreamBottom}</div>}
      {!atEnd && turns.length > 0 && (
        <div data-scroll-control className="pointer-events-none sticky bottom-2 z-10 mb-0 h-0">
          <div className="absolute inset-x-0 bottom-0 flex justify-end pr-1">
            <button
              type="button"
              onClick={() => endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" })}
              style={{ overflow: "visible" }}
              aria-label={busy ? "回到最新（正在问）" : "回到最新"}
              title="回到最新"
              className="ccode-float-surface group/jump pointer-events-auto relative flex size-8 shrink-0 items-center justify-center rounded-full border border-hairline text-l2 transition-colors hover:border-field hover:text-l1"
            >
              {busy ? (
                <>
                  <MesaThinkingDots className="absolute inset-0 transition-opacity group-hover/jump:opacity-0 group-focus-visible/jump:opacity-0" />
                  <span className="relative flex size-3.5 items-center justify-center">
                    <ArrowDown
                      size={14}
                      strokeWidth={2}
                      aria-hidden="true"
                      className="absolute opacity-0 transition-opacity group-hover/jump:opacity-100 group-focus-visible/jump:opacity-100"
                    />
                  </span>
                </>
              ) : (
                <ArrowDown size={14} strokeWidth={2} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      )}
      <div ref={endRefCb} className="h-px" aria-hidden="true" />
      <ChatSelectionBar />
      <GuideSectionModal heading={guideHeading} onClose={() => setGuideHeading(null)} />
      {projectPath && (
        <Modal
          open={memoryOpen}
          onClose={() => setMemoryOpen(false)}
          size="lg"
          layer="overlay"
          title="项目知识"
          description={`${projectName} · 记在这里的「已定 / 不做」会带给项目助手和干活的 AI`}
          footer={
            <button type="button" className={secondaryActionClass} onClick={() => setMemoryOpen(false)}>
              关闭
            </button>
          }
        >
          <ProjectMemoryPanel
            projectPath={projectPath}
            workMode={project?.workMode}
            compact
            defaultOpen
            onChanged={() => {
              setMemoryTick((n) => n + 1);
            }}
          />
        </Modal>
      )}
    </>
  );

  if (embedded) {
    if (!open || !projectPath) return null;
    return (
      <div className="ccode-chat-host flex min-h-0 flex-1 flex-col overflow-hidden bg-chat-canvas">
        {embeddedToolsHost === undefined ? (
          <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-hairline px-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <MesaBuddy size={18} pose={headPose} prop={busy || error || cheer ? null : mood.prop} />
              <span className="truncate text-xs font-medium text-l2">项目群对话</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {embeddedHeaderExtra}
              {headerTools}
            </div>
          </div>
        ) : (
          embeddedToolsHost &&
          createPortal(
            <>
              {embeddedHeaderExtra}
              {headerTools}
            </>,
            embeddedToolsHost,
          )
        )}
        {/* 项目群对齐聊天层（§22.3）：同画布底色、同中轴栏宽、底部柔和渐隐与左缘提问刻度轨 */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <TeamChatOutlineRail
            scrollRef={scrollBoxRef}
            entries={turns.map((t, i) => ({
              index: i,
              prompt: t.echoOf ? "" : t.question,
              reply: t.answer,
              timestamp: t.at,
            }))}
            hidden={searchOpen || Boolean(trimmedSearch) || onlyDispatches}
            onEnsureVisible={(idx) => {
              if (turns.length - idx > turnWindow) setTurnWindow(turns.length - idx + 5);
            }}
          />
          <div
            ref={scrollBoxRef}
            onScroll={(event) => markChatScrolling(event.currentTarget, chatScrollIdleRef)}
            className="ccode-chat-scroll relative min-h-0 flex-1 overflow-auto"
          >
            <div className="flex min-h-full flex-col px-4">
              <div className="ccode-chat-column mx-auto flex w-full flex-1 flex-col pb-8 pt-4">{bodyContent}</div>
            </div>
            {turns.length > 0 && (
              <div
                aria-hidden="true"
                data-tall={!atEnd ? "1" : undefined}
                className={`ccode-chat-fade pointer-events-none sticky bottom-0 z-10 w-full ${
                  !atEnd ? "-mt-12 h-12" : "-mt-6 h-6"
                }`}
              />
            )}
          </div>
        </div>
        <div className="shrink-0 bg-chat-canvas px-4 pt-1.5">
          <div className="ccode-chat-column mx-auto w-full">{composer}</div>
        </div>
      </div>
    );
  }

  return (
    <SettingsDrawerShell
      className="ccode-workbench-detail"
      backdropClassName="ccode-workbench-detail-backdrop"
      open={open && !!projectPath}
      onClose={onClose}
      title="项目助手"
      subtitle={hideProjectName ? undefined : projectName}
      titleIcon={empty ? <></> : <MesaBuddy size={28} pose={headPose} prop={busy || error || cheer ? null : mood.prop} />}
      footer={composer}
      docked={docked}
      headerExtra={headerTools}
    >
      {bodyContent}
    </SettingsDrawerShell>
  );
}
