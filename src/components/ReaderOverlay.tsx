import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { saveClipboardImage } from "../clipboard-image";
import { IS_MAC, IS_WINDOWS, eventMatchesCombo, READER_MODE_HOTKEY } from "../hotkeys";
import WindowControls from "./WindowControls";
import { macOverlayPadClass, useMacFullscreen } from "../mac-titlebar";
import { HoverTip, useHoverTip } from "./HoverTip";
import { LoadingRows } from "./PageFrame";
import { AGENTS } from "../types";
import { useAppStore } from "../store";
import { isLightTheme } from "../themes";
import {
  READER_PCT_DEFAULT_L,
  READER_PCT_DEFAULT_R,
  READER_SPLITTER_PX,
  READER_SPLIT_L_KEY,
  READER_SPLIT_R_KEY,
  SPOT_PCT_DEFAULT_L,
  SPOT_PCT_DEFAULT_R,
  SPOT_SPLIT_L_KEY,
  SPOT_SPLIT_R_KEY,
  buildReaderContextBrief,
  buildReaderTranslatePrompt,
  bytesToBase64,
  clampReaderPct,
  formatPdfExcerptPrompt,
  formatReaderCapturePrompt,
  loadReaderDark,
  loadReaderPct,
  loadTlHistory,
  markTlEntrySaved,
  parseBilingual,
  plainFromBilingual,
  readerColumnWidths,
  readerPanelSlideMargin,
  reflowBlockText,
  saveReaderDark,
  saveTlHistory,
  translationSavedToast,
  upsertTlEntry,
  type ReaderPdfBounds,
  type GlossaryEntry,
  type ReaderTranslateResult,
  type TlHistoryEntry,
  type TranslateAround,
} from "../reader";
import ReaderTranslatePanel, {
  type TlPending,
  type TlPlace,
} from "./ReaderTranslatePanel";
import { linkifyPdfRefs, pdfRefFromTarget } from "../md-pdf-refs";
import type { QuoteCheck } from "../pdf-search";
import {
  annotationSavedToast,
  buildNoteDraftPrompt,
  noteDraftEmpty,
  parseNoteAnnotations,
  type PdfAnnotation,
  type PdfJumpRef,
  type PdfJumpReq,
} from "../reader-note";
import type { SessionLinkState, TabStatus } from "../pages/TerminalPage";
import {
  buildSpotCheckPrompt,
  spotCheckFocus,
  type SpotCheckSession,
} from "../spot-check";
import {
  SpotAbstractPane,
  SpotCheckPanel,
  SpotCheckStrip,
  useSpotCheck,
} from "./SpotCheckPanel";
import type { AnnotateCopy } from "./FilePreviewEditor";

// Monaco 与 pdf.js 都不进主包：首次进入阅读区才加载（同终端页预览的懒加载姿势）
const FilePreviewEditor = lazy(() => import("./FilePreviewEditor"));
const PdfContinuousView = lazy(() => import("./PdfContinuousView"));
import type { PdfParallelBridge } from "./PdfContinuousView";
import type * as pdfjs from "pdfjs-dist";
import ReaderParallelPane, { type ParallelMark, type ParallelPaneApi } from "./ReaderParallelPane";

/** ensure_paper_note 的返回（notes/<slug>.md 建档：已存在原样返回，永不覆盖） */
interface PaperNoteDto {
  path: string;
  created: boolean;
}

function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 文献标题 = 文件名 stem（顶栏《》用） */
function stemOf(p: string): string {
  return basename(p).replace(/\.pdf$/i, "");
}

/** 抽查核对档：笔记还在工作区里等评审，不在这里改 */
const SPOT_READONLY_REASON =
  "抽查时只读：笔记还在工作区里等评审，有问题划出来记进右边的问题单，交给 AI 改";
const SPOT_ANNOTATE_COPY: AnnotateCopy = {
  submit: "记下",
  placeholder: "哪里不对（可不写）",
  done: "已记进右边的问题单",
};
const SPOT_PDF_ASK = { label: "记下", done: "已记进右边的问题单，可在那里补一句哪里不对" };

/** 顶栏图标钮（‹ › 收起/展开侧栏共用样式） */
const topBtn =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-xs text-l4 hover:bg-hover hover:text-l1";

/**
 * 沉浸式阅读区：全屏覆盖层，三栏「笔记 | PDF | Agent 终端」。
 * 挂在终端页内（fixed inset-0 z-40 页面模态档），Esc 退出；底下终端/PTY/右栏全程保持挂载。
 * 右栏 = 阅读会话标签的真实 xterm 画面：宿主 DOM 由 TerminalPage 搬进 termSlot 槽位
 * （Monaco 宿主移动同款先例，PTY/scrollback 不重建）；会话起停/注入也在 TerminalPage。
 */
export default function ReaderOverlay({
  pdfPath: pdfPathProp,
  projectRoot,
  notePath: notePathProp,
  hasAgentTab,
  agentTabId,
  agentResumed = false,
  agentStatus,
  agentSession,
  needsProfile,
  onInject,
  onRestartAgent,
  onGoProfiles,
  onClose,
  termSlot,
  statusBarSlot,
  agentSurface,
  agentPeek,
  onAgentSurface,
  spotCheck,
  onSpotSend,
  onSpotAllClear,
  onNotePathChange,
  onAskAside,
}: {
  pdfPath: string;
  projectRoot: string;
  /** 指定笔记（精读笔记产物入口）：笔记栏直接编辑该 md，不按 PDF slug 另建模板笔记 */
  notePath?: string | null;
  /** 阅读会话标签是否还在（在但没上报状态 = 正在启动；不在 = 被手动关掉） */
  hasAgentTab: boolean;
  /** 阅读会话标签 id（遮面重启触发器：每次新派必变，关掉重进/重新启动都重新挂遮面） */
  agentTabId: string | null;
  /** 右栏接回的是这篇以前那段对话（按篇复用，2026-11-06）：它已有上下文，不再发开场简报 */
  agentResumed?: boolean;
  /** 阅读会话标签状态（还没建起/未上报为 null） */
  agentStatus: TabStatus | null;
  /** 会话联动数据（状态行的关联状态点用；与终端页右栏同一来源） */
  agentSession: SessionLinkState | null;
  /** 没有任何可用配置：右栏显示引导卡 */
  needsProfile: boolean;
  /** 写入阅读会话（send=true 走 PTY 补 \r 直接发送；缺省放进输入框不发送——聊天层时进聊天输入框，
      终端画面时写进终端输入行，路由在 TerminalPage injectToReader）；
      返回 null 成功，否则为提示 */
  onInject: (
    data: string,
    send?: boolean,
  ) => string | null | Promise<string | null>;
  /** 阅读会话标签被关掉后的「重新启动」（清空一次性标记让 TerminalPage 再派一次） */
  onRestartAgent: () => void;
  onGoProfiles: () => void;
  onClose: () => void;
  /** 右栏 xterm 宿主槽位的回调 ref（TerminalPage 负责把该标签的容器节点搬进来/搬回去） */
  termSlot: (el: HTMLDivElement | null) => void;
  /** 右栏底部终端状态栏槽位的回调 ref（同一标签的 TerminalStatusBar 节点，随宿主一起搬） */
  statusBarSlot: (el: HTMLDivElement | null) => void;
  /** 右栏显示聊天层还是终端画面（阅读会话标签的 surface；聊天层宿主也由 TerminalPage 搬进 termSlot） */
  agentSurface: "chat" | "terminal";
  /** 聊天层露出终端（peek）：聊天在上、终端画面在下 */
  agentPeek: boolean;
  onAgentSurface: (mode: "chat" | "terminal") => void;
  /** 精读步「抽查 3 篇笔记」核对档（2026-10-23）：三篇在这里切，pdfPath/notePath 按篇解析；
      工作区里的笔记只读，右栏换成问题单（不派阅读会话） */
  spotCheck?: SpotCheckSession | null;
  /** 问题单交回这一步的 AI；返回 null 成功（阅读区随即关闭），否则为提示 */
  onSpotSend?: (prompt: string) => Promise<string | null>;
  /** 都没问题：勾上抽查这一项；返回 null 成功 */
  onSpotAllClear?: () => Promise<string | null>;
  /** 配套笔记路径就绪/切换时上报给 TerminalPage，供聊天懒启动首句自动拼入阅读上下文 */
  onNotePathChange?: (notePath: string | null) => void;
  /** PDF 划选「问侧聊」带页码与文件来源打开侧边对话草稿（不自动发送） */
  onAskAside?: (text: string, page: number, fileName: string, filePath: string) => void;
}) {
  const spot = useSpotCheck(spotCheck);
  const spotMode = Boolean(spotCheck);
  const pdfPath = spotMode ? (spotCheck?.items[spot.index]?.fulltext ? spot.item?.pdfPath ?? "" : "") : pdfPathProp;
  const notePath = spotMode ? (spot.item?.notePath ?? null) : notePathProp;
  /** 笔记只读（抽查且笔记还在工作区里）：不写笔记的动作全收起，FilePreviewEditor 锁编辑 */
  const noteReadOnly = spotMode && spot.item?.readOnly ? SPOT_READONLY_REASON : undefined;
  /** 笔记栏的预览根：工作区里的笔记以工作区为根（图片相对路径按它解析） */
  const noteRoot = noteReadOnly && spotCheck ? spotCheck.base : projectRoot;
  const [spotBusy, setSpotBusy] = useState(false);
  const [spotError, setSpotError] = useState<string | null>(null);
  async function spotFinish(send: boolean) {
    if (!spotCheck || spotBusy) return;
    setSpotBusy(true);
    setSpotError(null);
    const err = send
      ? await (onSpotSend?.(buildSpotCheckPrompt(spotCheck.items, spot.issues)) ??
          Promise.resolve("发不出去"))
      : await (onSpotAllClear?.() ?? Promise.resolve("勾不上"));
    if (err) {
      setSpotError(err);
      setSpotBusy(false);
      return;
    }
    spot.clearIssues();
  }
  const stem = stemOf(pdfPath);
  const macFullscreen = useMacFullscreen(IS_MAC);

  /** 右栏（翻译面板 + 对话卡）：焦点在这里时 Esc / ⌘E 都归它 */
  const rightColRef = useRef<HTMLDivElement>(null);

  // Esc 退出（阅读区优先于专注模式等退出：TerminalPage 的专注 Esc 在阅读区打开时不拦）；
  // isComposing 守卫：中文输入法组词中按 Esc 是取消候选，不关阅读区。
  // 口径（与终端页专注模式同语义）：焦点在右栏 xterm 里时 Esc 被 xterm 就地消化
  // （打断生成/vim 等），不会冒泡到这里——要退出用「← 返回」或先点别处再 Esc
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      // 焦点在右栏（终端或聊天输入框）时 Esc 归它们：xterm 本就就地消化，聊天层输入框也一样不关阅读区
      if (rightColRef.current?.contains(e.target as Node)) return;
      // 正在笔记 / 输入框里打字时 Esc 也不关（2026-11-05：Esc 取消中文候选，WKWebView 上组词刚结束时 isComposing
      // 已是 false，会把阅读区连同没存的笔记一起关掉）；要退出点「← 返回」或先点 PDF 再 Esc
      const t = e.target as HTMLElement | null;
      if (t?.closest?.(".monaco-editor, textarea, input, [contenteditable='true']")) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // ⌘E（Win/Linux Ctrl+E）翻转笔记栏阅读/编辑：组合判定走 hotkeys 纯逻辑，
  // 经 modeTick 信号递进通知 FilePreviewEditor（tick/signal 先例：TerminalPage readerAgentTick）。
  // 焦点在右栏 xterm 里时不拦（Ctrl+E 是 readline 行尾；与 Esc 级联「键归终端」同语义，
  // mac 下 ⌘E 对终端无语义，但统一按焦点规则跳过最稳）
  const [noteModeTick, setNoteModeTick] = useState(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!eventMatchesCombo(e, READER_MODE_HOTKEY)) return;
      if (rightColRef.current?.contains(e.target as Node)) return;
      e.preventDefault();
      setNoteModeTick((t) => t + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ===== 侧栏收起与分隔条拖拽（宽度百分比记 localStorage） =====
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  /** 滑动进行中（过渡配方只在这个窗口内挂上）：收起态下栏宽会随窗口缩放/对侧
   *  分隔条拖拽逐帧变——margin 目标每帧变而过渡常开时，CSS 从插值中点重定向，
   *  收起侧整段拖拽过程外宽≠0、露出一条空底。过完渡即摘类，此后栏宽变化瞬时生效
   *  （元素 invisible，无视觉参与）。transitionend 提前收口，定时器兜底 */
  const [leftSlide, setLeftSlide] = useState(false);
  const [rightSlide, setRightSlide] = useState(false);
  useEffect(() => {
    if (!leftSlide && !rightSlide) return;
    const t = setTimeout(() => {
      setLeftSlide(false);
      setRightSlide(false);
    }, 260); // 200ms 过渡 + 余量；连点重定向后过渡会跑满新时长，
    // open 态进依赖让每次翻转重臂定时器，避免中途到期把过渡掐断
    return () => clearTimeout(t);
  }, [leftSlide, rightSlide, leftOpen, rightOpen]);
  // 抽查核对档另记一套栏宽：笔记栏留阅读宽度、问题单窄（拖了只记抽查自己的，不动平时三栏）
  const splitKeyL = spotMode ? SPOT_SPLIT_L_KEY : READER_SPLIT_L_KEY;
  const splitKeyR = spotMode ? SPOT_SPLIT_R_KEY : READER_SPLIT_R_KEY;
  const [pctL, setPctL] = useState(() =>
    loadReaderPct(splitKeyL, spotMode ? SPOT_PCT_DEFAULT_L : READER_PCT_DEFAULT_L),
  );
  const [pctR, setPctR] = useState(() =>
    loadReaderPct(splitKeyR, spotMode ? SPOT_PCT_DEFAULT_R : READER_PCT_DEFAULT_R),
  );
  const areaRef = useRef<HTMLDivElement>(null);
  // 初始值直接取窗口宽（覆盖层恒为全窗口宽）：避免首帧按 0 渲染成只剩 PDF 栏的闪帧
  const [areaW, setAreaW] = useState(() => window.innerWidth);
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    setAreaW(el.clientWidth);
    const ro = new ResizeObserver(() => setAreaW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const { left: leftPx, right: rightPx } = readerColumnWidths(areaW, pctL, pctR, spotMode);
  // 极端窄窗（PDF 保底都拿不出）时换算结果为 0：侧栏整栏让位，只留 PDF。
  // 平时收起/展开不卸载——整块（栏 + 分隔条）负 margin 滑出（readerPanelSlideMargin），
  // 栏宽不变 → Monaco/xterm 宿主零重排零搬移，PDF 栏重排由其停稳防抖收口
  const mountLeft = leftPx > 0;
  const mountRight = rightPx > 0;

  /** 分隔条拖拽（仿终端页 startSplitResize 的 pointer 模式；松手才落 localStorage） */
  function startSideResize(
    side: "left" | "right",
    event: React.PointerEvent<HTMLDivElement>,
  ) {
    if (event.button !== 0) return;
    event.preventDefault();
    const rect = areaRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const setPct = side === "left" ? setPctL : setPctR;
    const key = side === "left" ? splitKeyL : splitKeyR;
    const fallback = side === "left" ? pctL : pctR;
    const pctOf = (clientX: number) =>
      clampReaderPct(
        side === "left"
          ? ((clientX - rect.left) / rect.width) * 100
          : ((rect.right - clientX) / rect.width) * 100,
        fallback,
      );
    const onMove = (moveEvent: PointerEvent) => setPct(pctOf(moveEvent.clientX));
    const onUp = (upEvent: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const finalPct = pctOf(upEvent.clientX);
      setPct(finalPct);
      localStorage.setItem(key, String(Math.round(finalPct)));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  const splitter = (side: "left" | "right") => (
    <div
      onPointerDown={(e) => startSideResize(side, e)}
      style={{ width: READER_SPLITTER_PX }}
      className="group relative shrink-0 cursor-col-resize"
    >
      {/* 平时透明极细（w-0.5），悬停才显色（终端页同款手法）；外层热区宽走
          READER_SPLITTER_PX（与收起滑出量同源，reader.ts 单一出处） */}
      <span className="absolute inset-y-0 left-0.5 w-0.5 bg-transparent transition-colors group-hover:bg-cta" />
    </div>
  );

  // ===== 笔记栏：打开即建档（已存在原样返回），嵌入 FilePreviewEditor =====
  const [note, setNote] = useState<PaperNoteDto | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  /** 笔记栏内相对链接点开的文件（null = 显示本篇笔记）；「← 回笔记」退回 */
  const [noteViewPath, setNoteViewPath] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setNote(null);
    setNoteError(null);
    setNoteViewPath(null);
    // 抽查核对档：笔记由 spot_check_item 解析（还没回来就等），绝不按 PDF 另建模板笔记
    if (spotMode) {
      if (spot.itemError) setNoteError(spot.itemError);
      else if (notePath) setNote({ path: notePath, created: false });
      return () => {
        cancelled = true;
      };
    }
    // 指定笔记（精读笔记产物入口）：直接用它，跳过 ensure 建档——
    // 否则会按 PDF slug 再建一份模板笔记，与 lit-notes 的 <序号-短标题>.md 并存打架
    if (notePath) {
      setNote({ path: notePath, created: false });
      return () => {
        cancelled = true;
      };
    }
    invoke<PaperNoteDto>("ensure_paper_note", { projectRoot, pdfPath })
      .then((dto) => {
        if (!cancelled) setNote(dto);
      })
      .catch((e) => {
        if (!cancelled) setNoteError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [projectRoot, pdfPath, notePath, spotMode, spot.itemError]);

  useEffect(() => {
    onNotePathChange?.(note?.path ?? null);
  }, [note?.path, onNotePathChange]);

  /** 笔记栏编辑态脏标记（FilePreviewEditor onDirtyChange 上报）：保存译段/插入图片成功后
      的 toast 口径要用——dirty 时 watcher 停订，界面不会回显刚写入的内容 */
  const [noteDirty, setNoteDirty] = useState(false);

  // ===== 笔记正文（盘上那份）：标注高亮、「让 AI 起草」显隐都看它。笔记栏收起/让位、
  // 编辑态有未保存改动时 FilePreviewEditor 的 watcher 会停订，这里单独订一份 =====
  const [noteText, setNoteText] = useState<string | null>(null);
  const refreshNoteRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    setNoteText(null);
    if (!note) return;
    const path = note.path;
    let cancelled = false;
    let gen = 0;
    let watchId: string | null = null;
    let unlisten: (() => void) | undefined;
    const read = () => {
      const my = ++gen;
      invoke<{ text: string }>("read_file_preview", { path, root: projectRoot })
        .then((p) => {
          if (!cancelled && my === gen) setNoteText(p.text);
        })
        .catch(() => {
          /* 读不到保持现状（被删/改名时笔记栏自己会报） */
        });
    };
    refreshNoteRef.current = read;
    read();
    void (async () => {
      try {
        watchId = await invoke<string>("watch_dir", {
          path: path.replace(/[\\/][^\\/]*$/, ""),
        });
        if (cancelled) {
          invoke("unwatch_dir", { id: watchId }).catch(() => {});
          return;
        }
        const off = await listen(`fs-changed-${watchId}`, read);
        if (cancelled) off();
        else unlisten = off;
      } catch {
        /* 目录监听不了：只在本区自己写盘后主动刷新 */
      }
    })();
    return () => {
      cancelled = true;
      refreshNoteRef.current = null;
      unlisten?.();
      if (watchId) invoke("unwatch_dir", { id: watchId }).catch(() => {});
    };
  }, [note, projectRoot]);
  const annotations = useMemo(
    () => (noteText === null ? [] : parseNoteAnnotations(noteText)),
    [noteText],
  );

  // ===== 顶栏题名：题录里的真实题名（文件名常被截断/改写），查不到用文件名 =====
  const [paperTitle, setPaperTitle] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setPaperTitle(null);
    if (!pdfPath) return;
    invoke<string | null>("reader_paper_title", { projectRoot, pdfPath })
      .then((t) => {
        if (!cancelled) setPaperTitle(t?.trim() || null);
      })
      .catch(() => {
        /* 查不到就用文件名 */
      });
    return () => {
      cancelled = true;
    };
  }, [projectRoot, pdfPath]);
  const displayTitle =
    (spotMode ? spot.item?.title : null) ??
    paperTitle ??
    (stem || (note ? basename(note.path).replace(/\.md$/i, "") : ""));

  // ===== 右栏启动占位（2026-09-20）：退出即关标签后，每次进入都新派 CLI 会话——
  // 头几帧标签还没建出来（hasAgentTab=false，不能闪「阅读会话未在运行」引导卡），
  // 起来后到 CLI 开屏出字前 xterm 也是一段黑底。两段都用占位盖住，超时兜底回落真状态 */
  /** 期待会话标签出现（mount / 点「重新启动会话」置 true；标签出现即清，4s 兜底） */
  const [expectAgent, setExpectAgent] = useState(true);
  useEffect(() => {
    if (hasAgentTab) setExpectAgent(false);
  }, [hasAgentTab]);
  useEffect(() => {
    if (!expectAgent) return;
    const t = setTimeout(() => setExpectAgent(false), 4000);
    return () => clearTimeout(t);
  }, [expectAgent]);
  /** 会话联动出现前的黑屏遮面（会话文件落盘 ≈ TUI 已开屏；8s 兜底防个别 CLI 联动不到）；
      新 PDF 懒启动阶段（running=false）不挂遮面，只有真正启动后且尚未联动到会话时才盖住 xterm 黑底 */
  const [sessionVeil, setSessionVeil] = useState(false);
  const veiledTabRef = useRef<string | null>(null);
  useEffect(() => {
    setSessionVeil(false);
    veiledTabRef.current = null;
  }, [agentTabId]);
  useEffect(() => {
    if (!agentStatus?.running || agentSession) {
      setSessionVeil(false);
      return;
    }
    if (agentTabId && veiledTabRef.current !== agentTabId) {
      veiledTabRef.current = agentTabId;
      setSessionVeil(true);
    }
  }, [agentTabId, agentStatus?.running, agentSession]);
  useEffect(() => {
    if (!sessionVeil) return;
    if (agentSession) {
      setSessionVeil(false);
      return;
    }
    const t = setTimeout(() => setSessionVeil(false), 8000);
    return () => clearTimeout(t);
  }, [sessionVeil, agentSession]);

  // ===== 护眼、toast、生词本、翻译（结果都在 PDF 栏浮卡就地呈现，没有工具页签） =====

  /** 护眼反色（按文件记忆；只反 PDF canvas 层，文字层保持主题色） */
  const [readerDark, setReaderDark] = useState(() => loadReaderDark(pdfPath));

  /** 轻量 toast（保存译段/生词本结果；右下角浮出 2.5s 淡出，GitPanel 同款节奏） */
  const [toast, setToast] = useState<{ text: string; ok: boolean; hiding: boolean } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function showToast(text: string, ok = true) {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ text, ok, hiding: false });
    toastTimerRef.current = setTimeout(() => {
      setToast((t) => (t ? { ...t, hiding: true } : t));
      toastTimerRef.current = setTimeout(() => setToast(null), 300);
    }, 2500);
  }
  useEffect(
    () => () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    },
    [],
  );

  // 换文献：护眼记忆按文件重读
  useEffect(() => {
    setReaderDark(loadReaderDark(pdfPath));
  }, [pdfPath]);

  function toggleDark() {
    setReaderDark((v) => {
      saveReaderDark(pdfPath, !v);
      return !v;
    });
  }

  // 生词本：阅读区打开时加载一次（术语高亮数据源），增删后随返回值刷新
  const [glossary, setGlossary] = useState<GlossaryEntry[]>([]);
  useEffect(() => {
    let cancelled = false;
    invoke<GlossaryEntry[]>("list_glossary", { projectRoot })
      .then((list) => {
        if (!cancelled) setGlossary(list);
      })
      .catch(() => {
        /* 生词本读取失败不打断阅读：高亮退化为空表 */
      });
    return () => {
      cancelled = true;
    };
  }, [projectRoot]);

  /** 翻译统一入口（ai_prompt fnKey="translate"）：纯文本输出（bilingual 模式已随块级
      对照改版下线）；附上论文题名、生词本里在原文出现的术语、原文前后的正文（只作参考）。
      面板翻译的状态机见下方 runTranslate */
  const translateTitle = (spotMode ? spot.item?.title : null) ?? paperTitle;
  const translateWith = useCallback(
    async (text: string, around: TranslateAround | null): Promise<ReaderTranslateResult> => {
      if (needsProfile) return { ok: false, error: "还没有可用的 API 配置" };
      try {
        const zh = await invoke<string>("ai_prompt", {
          profileId: null,
          fnKey: "translate",
          prompt: buildReaderTranslatePrompt(text, { title: translateTitle, glossary, around }),
        });
        return { ok: true, text: zh.trim() };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
    [needsProfile, glossary, translateTitle],
  );
  /** 生词预填：只译这个词，不带前后文 */
  const requestTranslate = useCallback(
    (text: string) => translateWith(text, null),
    [translateWith],
  );

  // ===== 译文浮窗（2026-11-06 用户选「只留浮窗」：取代右栏原位 + 悬浮球）：历史/在途/开关上提到这里，
  // PDF 栏只留触发（选段「译」/ ⌘+点击段落 → onTranslate）与顶栏「译文 N」 =====
  /** 浮窗只在 PDF 栏里（不盖笔记栏/对话栏/顶栏）：量 PDF 栏离覆盖层四边的距离。
   *  栏宽随收起滑动、分隔条拖拽变化，RO 逐帧报、按帧合并 */
  const rootRef = useRef<HTMLDivElement>(null);
  const pdfColRef = useRef<HTMLDivElement>(null);

  // ===== 对照模式（2026-11-19 用户：不管之前的排版，要最好用的翻译方式）：PDF 栏右边一条译文栏，
  // 按段对齐、两边同步滚动。打开文献就在后台翻全文（2026-11-19 用户：点开双语时全文应该已经翻好），
  // 双语关着时译文栏只是不画。开关记住，抽查核对档不出 =====
  const [parallelOn, setParallelOn] = useState(() => {
    try {
      return localStorage.getItem("ccode.readerParallel") === "1";
    } catch {
      return false;
    }
  });
  const parallelActive = parallelOn && !spotMode;
  const [parallelPct, setParallelPct] = useState(() => {
    try {
      const v = Number(localStorage.getItem("ccode.readerParallelPct"));
      return Number.isFinite(v) && v >= 25 && v <= 70 ? v : 50;
    } catch {
      return 50;
    }
  });
  const parallelRowRef = useRef<HTMLDivElement>(null);
  const paneApiRef = useRef<ParallelPaneApi | null>(null);
  const [parallelDoc, setParallelDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [parallelMarks, setParallelMarks] = useState<ParallelMark[]>([]);
  const [parallelScrollReq, setParallelScrollReq] = useState<{ page: number; frac: number; nonce: number } | null>(null);
  const parallelNonceRef = useRef(0);
  const toggleParallel = useCallback(() => {
    setParallelOn((v) => {
      try {
        localStorage.setItem("ccode.readerParallel", v ? "0" : "1");
      } catch {
        /* 记不住就算了 */
      }
      return !v;
    });
  }, []);
  const parallelBridge = useMemo<PdfParallelBridge>(
    () => ({
      on: parallelActive,
      onToggle: toggleParallel,
      onDoc: setParallelDoc,
      onViewport: (page, frac) => paneApiRef.current?.onViewport(page, frac),
      scrollReq: parallelScrollReq,
      marks: parallelActive ? parallelMarks : [],
      onPointer: (page, fx, fy, click) => paneApiRef.current?.onPointer(page, fx, fy, click) ?? false,
    }),
    [parallelActive, toggleParallel, parallelScrollReq, parallelMarks],
  );
  const scrollPdfTo = useCallback((page: number, frac: number) => {
    setParallelScrollReq({ page, frac, nonce: ++parallelNonceRef.current });
  }, []);
  const translateRaw = useCallback(
    (prompt: string) => invoke<string>("ai_prompt", { profileId: null, fnKey: "translate", prompt }),
    [],
  );
  /** 双语译文存在项目 .ccode/reader-translations/（按 PDF、段落哈希）；存不进去不打扰，下次再翻 */
  const loadTlCache = useCallback(
    () => invoke<Record<string, string>>("reader_tl_cache_load", { projectRoot, pdfPath }),
    [projectRoot, pdfPath],
  );
  const saveTlCache = useCallback(
    (entries: { hash: string; zh: string }[]) => {
      void invoke("reader_tl_cache_put", { projectRoot, pdfPath, entries }).catch(() => {});
    },
    [projectRoot, pdfPath],
  );
  /** 拖对照栏左边的分隔条：按 PDF 栏这一排的宽度换算百分比（25%–70%），松手记住 */
  const startParallelDrag = useCallback((e: React.PointerEvent) => {
    const row = parallelRowRef.current;
    if (!row) return;
    e.preventDefault();
    const rect = row.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const pct = Math.min(70, Math.max(25, ((rect.right - ev.clientX) / rect.width) * 100));
      setParallelPct(pct);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setParallelPct((v) => {
        try {
          localStorage.setItem("ccode.readerParallelPct", String(Math.round(v)));
        } catch {
          /* 记不住就算了 */
        }
        return v;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }, []);
  const [pdfBounds, setPdfBounds] = useState<ReaderPdfBounds | undefined>(undefined);
  useEffect(() => {
    const col = pdfColRef.current;
    const root = rootRef.current;
    if (!col || !root) return;
    let raf = 0;
    const measure = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const c = col.getBoundingClientRect();
        const r = root.getBoundingClientRect();
        const next = {
          left: Math.max(0, Math.round(c.left - r.left)),
          right: Math.max(0, Math.round(r.right - c.right)),
          top: Math.max(0, Math.round(c.top - r.top)),
          bottom: Math.max(0, Math.round(r.bottom - c.bottom)),
        };
        setPdfBounds((prev) =>
          prev &&
          prev.left === next.left &&
          prev.right === next.right &&
          prev.top === next.top &&
          prev.bottom === next.bottom
            ? prev
            : next,
        );
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(col);
    ro.observe(root);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);
  const [tlHistory, setTlHistory] = useState<TlHistoryEntry[]>([]);
  const [tlPending, setTlPending] = useState<TlPending | null>(null);
  const [tlSaving, setTlSaving] = useState(false);
  /** 连点/连触只认最后一次；× 收起时递增作废在途结果 */
  const tlReqRef = useRef(0);

  // 换文献：重读该文件的历史并清在途态
  useEffect(() => {
    setTlHistory(loadTlHistory(pdfPath));
    setTlPending(null);
  }, [pdfPath]);

  /** 浮窗状态：open 开着 / min 收到悬浮球（点球展开）/ closed 关掉、球也收掉（PDF 顶栏「译文」再开）。
   *  翻译开始就开；换文献关掉 */
  const [tlMode, setTlMode] = useState<"open" | "min" | "closed">("closed");
  /** 悬浮球跟主题深浅换底板（同 Mesa 图标两版） */
  const theme = useAppStore((s) => s.settings?.theme);
  useEffect(() => {
    setTlMode("closed");
  }, [pdfPath]);
  /** 新翻译的摆位请求：划词时量到选区就用选区；没有（⌘+点段落）等原文段标出来再摆。
   *  needPlaceRef = 还等着按原文段摆窗的那次翻译（没量到选区时记下，摆过清掉）；只有它会挪窗——
   *  × 关掉会作废在途、递增请求号，原先按「请求号对不上」判新翻译，重开时窗被挪回原文段（2026-11-06 用户：不是我上次关的位置） */
  const [tlPlace, setTlPlace] = useState<TlPlace | null>(null);
  const needPlaceRef = useRef<number | null>(null);

  /** 面板翻译主链路：在途态 → 纯文本翻译 → 成功入历史（同原文替换置顶）。
      写盘放在 setState updater 里：StrictMode 双跑写同样内容，幂等无副作用 */
  /** 上一次翻译带的前后文：浮窗「重试」只给原文和页码，同一段原文沿用 */
  const tlAroundRef = useRef<{ text: string; around: TranslateAround | null } | null>(null);
  const runTranslate = useCallback(
    async (text: string, page: number, around?: TranslateAround | null) => {
      if (around !== undefined) tlAroundRef.current = { text, around };
      const ctx = tlAroundRef.current?.text === text ? tlAroundRef.current.around : null;
      const my = ++tlReqRef.current;
      setTlPending({ text, page, phase: "loading" });
      setTlMode("open");
      needPlaceRef.current = my;
      // 划词翻译时选区还在：按选区外框摆窗（PDF 栏里的选区才算）
      const root = rootRef.current;
      const col = pdfColRef.current;
      const sel = window.getSelection();
      if (root && col && sel && sel.rangeCount > 0 && !sel.isCollapsed) {
        const r = sel.getRangeAt(0).getBoundingClientRect();
        const c = col.getBoundingClientRect();
        if (r.width > 0 && r.bottom > c.top && r.top < c.bottom && r.left < c.right && r.right > c.left) {
          const rr = root.getBoundingClientRect();
          needPlaceRef.current = null;
          setTlPlace({
            key: `sel-${my}`,
            rect: {
              top: Math.round(r.top - rr.top),
              bottom: Math.round(r.bottom - rr.top),
              left: Math.round(r.left - rr.left),
              right: Math.round(r.right - rr.left),
            },
          });
        }
      }
      const r = await translateWith(text, ctx);
      if (my !== tlReqRef.current) return;
      if (r.ok) {
        setTlPending(null);
        setTlHistory((prev) => {
          const next = upsertTlEntry(prev, {
            original: text,
            translated: r.text,
            page,
            saved: false,
            at: new Date().toISOString(),
          });
          saveTlHistory(pdfPath, next);
          return next;
        });
      } else {
        setTlPending({ text, page, phase: "error", error: r.error });
      }
    },
    [translateWith, pdfPath],
  );
  /** PDF 顶栏「译文 N」（memo 住，PdfContinuousView 是 memo） */
  const tlCount = tlHistory.length;
  const tlToolbar = useMemo(
    () => ({
      count: tlCount,
      open: tlMode === "open",
      onToggle: () => setTlMode((m) => (m === "open" ? "closed" : "open")),
    }),
    [tlCount, tlMode],
  );
  /** PDF 栏的翻译触发（稳定引用：PdfContinuousView 是 memo） */
  const translateFromPdf = useCallback(
    (text: string, page: number, around: TranslateAround | null) =>
      void runTranslate(text, page, around),
    [runTranslate],
  );


  /** 保存译段到笔记「## 译段」（笔记栏 watcher 自动刷新） */
  const saveTranslation = useCallback(
    async (t: {
      original: string;
      translated: string;
      page: number;
    }): Promise<string | null> => {
      if (!note) return "笔记还没建好，稍等片刻再试";
      try {
        await invoke("append_note_translation", {
          projectRoot,
          notePath: note.path,
          original: t.original,
          translated: t.translated,
          page: t.page,
        });
        // 笔记栏 dirty（编辑态有未保存改动）时 watcher 停订不回显，文案里明说（口径纯函数在 reader.ts）
        showToast(translationSavedToast(noteDirty));
        return null;
      } catch (e) {
        const msg = `译段保存失败：${String(e)}`;
        showToast(msg, false);
        return msg;
      }
    },
    [note, noteDirty, projectRoot],
  );

  /** 「存进笔记」：走既有 saveTranslation 链路（toast 与笔记栏回显口径都在里面），
      成功后给条目打上持久 saved 标记；旧的对照格式条目只存纯译文（兼容 shim）；
      原文/译文都先 reflow（PDF 断词断行不进笔记；译段格式不变：原文引用行 + 纯译文） */
  const saveTlEntry = useCallback(
    async (entry: TlHistoryEntry) => {
      if (entry.saved || tlSaving) return;
      setTlSaving(true);
      const pairs = parseBilingual(entry.translated);
      const err = await saveTranslation({
        original: reflowBlockText(entry.original, { cjk: false }),
        translated: reflowBlockText(
          pairs ? plainFromBilingual(pairs) : entry.translated,
          { cjk: true },
        ),
        page: entry.page,
      });
      setTlSaving(false);
      if (err) return; // 失败文案已由 saveTranslation toast 透出
      setTlHistory((prev) => {
        const next = markTlEntrySaved(prev, entry.original);
        saveTlHistory(pdfPath, next);
        return next;
      });
    },
    [saveTranslation, tlSaving, pdfPath],
  );

  const addGlossary = useCallback(
    async (
      term: string,
      meaning: string,
      source: string,
    ): Promise<string | null> => {
      try {
        const list = await invoke<GlossaryEntry[]>("append_glossary", {
          projectRoot,
          term,
          meaning,
          source,
        });
        setGlossary(list);
        showToast("已加入生词本");
        return null;
      } catch (e) {
        return `写入生词本失败：${String(e)}`;
      }
    },
    [projectRoot],
  );

  // ===== Agent 栏（右栏 = 聊天层或终端画面，可切换）：选段/截图注入阅读会话的输入框（正好可见） =====

  /** PDF 选段「◈ 问 AI」：格式出处后注入（缺省不发送；↵ 直接发送 send=true） */
  const askAiFromPdf = useCallback(
    (text: string, page: number, fileName: string, send?: boolean) =>
      onInject(formatPdfExcerptPrompt(text, page, fileName), send),
    [onInject],
  );

  // ===== Agent 上下文简报：阅读会话是项目级复用的普通会话，拉起时不带阅读上下文，
  // 用户说「这篇」「笔记」它不知道指什么。note 就绪且会话在跑时一次性直发简报
  // （按 note.path 去重；换 PDF → note.path 变 → 重新简报；发送失败不标记，
  // 下次 running 跃迁重试）。已知竞态：send=true 会把用户输入行里未发完的文字
  // 一起带出去（注入语义如此），agentStatus.running 守门后窗口极小，接受。
  // 2026-10-18 修「简报打了两遍、还落在 CLI 开屏之前」：①等遮面撤掉（会话联动到 ≈ TUI 已开屏，
  // 8s 兜底）再发——进程活着不等于 CLI 能收输入，早发的字会落进开屏前的 shell、回车丢失；
  // ②发之前先占位：note / onInject 身份在首发返回前变化会让 effect 重跑，旧写法回包才记账，
  // 于是同一段简报进了输入行两次。失败才撤占位；换会话标签（重启）清占位重发。
  const briefedRef = useRef<string | null>(null);
  useEffect(() => {
    briefedRef.current = null;
  }, [agentTabId]);
  useEffect(() => {
    // 聊天模式懒启动改为在用户发出第一条消息时拼入上下文，不空烧一轮开场简报；
    // 仅在终端模式已拉起会话时保留自动发送简报的兜底。
    if (agentSurface !== "terminal") return;
    if (!note || !agentStatus?.running || sessionVeil) return;
    if (briefedRef.current === note.path) return;
    // 接回的旧会话第一次就带过简报，同一篇、同一份笔记再进来不重发（2026-11-06 用户：有会话记忆了）
    if (agentResumed) {
      briefedRef.current = note.path;
      return;
    }
    const target = note.path;
    briefedRef.current = target;
    void Promise.resolve(
      onInject(buildReaderContextBrief(pdfPath, target), true),
    ).then((err) => {
      if (err && briefedRef.current === target) briefedRef.current = null;
    });
  }, [agentSurface, note, agentStatus?.running, sessionVeil, pdfPath, onInject, agentResumed]);

  // ===== 圈选截图去向（批次 B2）：裁好的 PNG 由 PdfContinuousView 交来 =====

  /** ◈ 发给 Agent：落剪贴板临时图（终端粘贴图片同一命令/口径）→ 路径 + 预填 prompt 写进终端输入行，不自动发送 */
  const captureToAgent = useCallback(
    async (blob: Blob, page: number, fileName: string): Promise<string | null> => {
      if (needsProfile) return "还没有可用的 API 配置";
      if (!hasAgentTab) return "阅读会话未在运行";
      try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const absPath = await saveClipboardImage(bytes, "png");
        return onInject(formatReaderCapturePrompt(absPath, page, fileName, IS_WINDOWS), false);
      } catch (e) {
        return `截图发送准备失败：${String(e)}`;
      }
    },
    [needsProfile, hasAgentTab, onInject],
  );

  /** ＋ 插入笔记：落 notes/assets/ → 追加进「## 我的想法」；笔记栏经 watcher 自动刷新可见 */
  const captureToNote = useCallback(
    async (blob: Blob): Promise<string | null> => {
      if (!note) return "笔记还没建好，稍等片刻再试";
      try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const cap = await invoke<{ relPath: string; absPath: string }>(
          "save_reader_capture",
          { projectRoot, imageBase64: bytesToBase64(bytes) },
        );
        await invoke("append_note_image", {
          projectRoot,
          notePath: note.path,
          relImagePath: cap.relPath,
        });
        return null;
      } catch (e) {
        return `贴进笔记失败：${String(e)}`;
      }
    },
    [note, projectRoot],
  );

  // ===== 标注（高亮/批注记进笔记「## 标注」）与笔记 ↔ PDF 互跳 =====

  const addAnnotation = useCallback(
    async (text: string, page: number, comment: string): Promise<string | null> => {
      if (!note) return "笔记还没建好，稍等片刻再试";
      try {
        await invoke("append_note_annotation", {
          projectRoot,
          notePath: note.path,
          page,
          quote: text,
          comment,
        });
        refreshNoteRef.current?.();
        showToast(annotationSavedToast(noteDirty, Boolean(comment)));
        return null;
      } catch (e) {
        const msg = `标注没记上：${String(e)}`;
        showToast(msg, false);
        return msg;
      }
    },
    [note, noteDirty, projectRoot],
  );

  const removeAnnotation = useCallback(
    async (a: PdfAnnotation): Promise<string | null> => {
      if (!note) return "笔记还没建好，稍等片刻再试";
      try {
        const removed = await invoke<boolean>("remove_note_annotation", {
          projectRoot,
          notePath: note.path,
          page: a.page,
          quote: a.quote,
        });
        refreshNoteRef.current?.();
        // 删掉了不报（标注当场从笔记里消失）；笔记里早没了才说一声
        if (!removed) showToast("笔记里已经没有这条了");
        return null;
      } catch (e) {
        const msg = `删除标注失败：${String(e)}`;
        showToast(msg, false);
        return msg;
      }
    },
    [note, projectRoot],
  );

  /** PDF 高亮「在笔记里看」：笔记栏回到本篇笔记、收着就展开，定位到那条标注 */
  const [noteFocus, setNoteFocus] = useState<{ text: string; nonce: number } | null>(null);
  const noteFocusNonceRef = useRef(0);
  const revealAnnotation = useCallback(
    (a: PdfAnnotation) => {
      setNoteViewPath(null);
      if (!leftOpen) {
        setLeftOpen(true);
        setLeftSlide(true);
      }
      setNoteFocus({ text: `p.${a.page} 「${a.quote}`, nonce: ++noteFocusNonceRef.current });
    },
    [leftOpen],
  );

  /** 笔记里点 p.3 / Fig. 2：交给 PDF 栏跳过去 */
  const [jumpReq, setJumpReq] = useState<PdfJumpReq | null>(null);
  const jumpNonceRef = useRef(0);
  const jumpToPdf = useCallback((ref: PdfJumpRef) => {
    setJumpReq({ ...ref, nonce: ++jumpNonceRef.current });
  }, []);
  // 抽查切篇：上一篇的跳转/定位请求不带给下一篇
  useEffect(() => {
    setJumpReq(null);
    setNoteFocus(null);
  }, [pdfPath, notePath]);

  // ===== 对话回答里的 p.N「原句」：可点（跳 PDF 并闪原句），并核对这句是不是真在那一页 =====
  // 聊天层宿主由 TerminalPage 渲染后 DOM 搬进右栏槽位，React 事件不经这里冒泡：点击与变化都挂原生监听
  const [slotEl, setSlotEl] = useState<HTMLDivElement | null>(null);
  const termSlotRef = useCallback(
    (el: HTMLDivElement | null) => {
      termSlot(el);
      setSlotEl(el);
    },
    [termSlot],
  );
  const quoteCheckRef = useRef<((page: number, quote: string) => Promise<QuoteCheck>) | null>(null);
  const quoteCacheRef = useRef(new Map<string, QuoteCheck>());
  const [quoteCheckerTick, setQuoteCheckerTick] = useState(0);
  const onQuoteChecker = useCallback(
    (fn: ((page: number, quote: string) => Promise<QuoteCheck>) | null) => {
      quoteCheckRef.current = fn;
      quoteCacheRef.current = new Map();
      setQuoteCheckerTick((t) => t + 1);
    },
    [],
  );
  useEffect(() => {
    if (!slotEl) return;
    // 换了核对函数（换文档、PDF 刚打开）：之前标过的全部重核
    slotEl.querySelectorAll<HTMLElement>(".md-pdf-ref[data-pdf-check]").forEach((el) => {
      delete el.dataset.pdfCheck;
      delete el.dataset.pdfFoundPage;
    });
    const apply = (el: HTMLElement, r: QuoteCheck) => {
      const page = el.dataset.pdfPage;
      el.dataset.pdfCheck = r.status;
      if (r.status === "elsewhere") el.dataset.pdfFoundPage = String(r.page);
      el.title =
        r.status === "found"
          ? `第 ${page} 页找到这句原文，点了跳过去`
          : r.status === "elsewhere"
            ? `这句原文在第 ${r.page} 页，不在第 ${page} 页；点了跳到第 ${r.page} 页`
            : r.status === "missing"
              ? `PDF 里没找到这句原文（可能被改写或翻译过），自己核一下；点了跳到第 ${page} 页`
              : `点了跳到第 ${page} 页`;
    };
    const scan = (roots: Iterable<Element>) => {
      for (const root of roots) {
        linkifyPdfRefs(root as HTMLElement, { quotesNearRef: true });
        root.querySelectorAll<HTMLElement>(".md-pdf-ref[data-pdf-page]:not([data-pdf-check])").forEach((el) => {
          const page = Number(el.dataset.pdfPage);
          const quote = el.dataset.pdfQuote ?? "";
          const check = quoteCheckRef.current;
          if (!quote || !check) {
            el.title = `点了跳到第 ${page} 页`;
            return;
          }
          const key = `${page}\n${quote}`;
          const hit = quoteCacheRef.current.get(key);
          if (hit) {
            apply(el, hit);
            return;
          }
          el.dataset.pdfCheck = "pending";
          void check(page, quote)
            .catch((): QuoteCheck => ({ status: "unknown" }))
            .then((r) => {
              if (r.status !== "unknown") quoteCacheRef.current.set(key, r);
              if (el.isConnected) apply(el, r);
            });
        });
      }
    };
    scan(slotEl.querySelectorAll(".md-chat"));
    // 流式输出时回答整段重写：同一帧里的变化合并成一次扫描，只扫变化所在的回答
    let pending = new Set<Element>();
    let raf = 0;
    const mo = new MutationObserver((records) => {
      for (const rec of records) {
        const t = rec.target instanceof Element ? rec.target : rec.target.parentElement;
        const chat = t?.closest(".md-chat");
        if (chat) pending.add(chat);
        else if (t) t.querySelectorAll(".md-chat").forEach((c) => pending.add(c));
      }
      if (pending.size === 0 || raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const batch = pending;
        pending = new Set();
        scan(batch);
      });
    });
    mo.observe(slotEl, { childList: true, subtree: true, characterData: true });
    const onClick = (e: MouseEvent) => {
      const ref = pdfRefFromTarget(e.target);
      if (!ref) return;
      const el = (e.target as Element).closest<HTMLElement>(".md-pdf-ref");
      const found = Number(el?.dataset.pdfFoundPage);
      e.preventDefault();
      jumpToPdf(Number.isInteger(found) && found > 0 ? { ...ref, page: found } : ref);
    };
    slotEl.addEventListener("click", onClick);
    return () => {
      mo.disconnect();
      if (raf) cancelAnimationFrame(raf);
      slotEl.removeEventListener("click", onClick);
    };
  }, [slotEl, quoteCheckerTick, jumpToPdf]);

  /** 抽查：笔记里划一段「记下」/ 原文里划一段「记下」，都进右栏问题单 */
  const addNoteIssue = useCallback(
    (text: string, _fileName: string, comment: string): string | null => {
      spot.addIssue({ source: "note", page: null, quote: text, comment });
      return null;
    },
    [spot.addIssue],
  );
  const addPdfIssue = useCallback(
    (text: string, page: number): string | null => {
      spot.addIssue({ source: "pdf", page, quote: text, comment: "" });
      return null;
    },
    [spot.addIssue],
  );

  /** 「让 AI 起草」：八小节全空时笔记栏顶上给一行入口，直发给右栏阅读会话 */
  const draftEmpty = noteText !== null && noteDraftEmpty(noteText);
  const [draftAskedFor, setDraftAskedFor] = useState<string | null>(null);
  async function askDraft() {
    if (!note) return;
    if (needsProfile) {
      showToast("还没有可用的 API 配置", false);
      return;
    }
    if (agentSurface === "chat") {
      if (!hasAgentTab) {
        showToast("右栏的对话还没准备好，稍等片刻再点", false);
        return;
      }
    } else if (!agentStatus?.running || sessionVeil) {
      showToast("右栏的对话还没准备好，先在右栏启动或切回聊天模式再点", false);
      return;
    }
    // 右栏收着时顺手带滑入展开：起草过程要看得见
    if (!rightOpen) {
      setRightOpen(true);
      setRightSlide(true);
    }
    const err = await Promise.resolve(
      onInject(buildNoteDraftPrompt(pdfPath, note.path), true),
    );
    if (err) {
      showToast(err, false);
      return;
    }
    setDraftAskedFor(note.path);
    showToast("已交给右栏的 Agent，写好后笔记会自动刷新");
  }

  // ===== 顶栏 tooltip（应用内 HoverTip，禁原生 title） =====
  const backRef = useRef<HTMLButtonElement>(null);
  const backTip = useHoverTip(backRef);
  const leftRef = useRef<HTMLButtonElement>(null);
  const leftTip = useHoverTip(leftRef);
  const rightRef = useRef<HTMLButtonElement>(null);
  const rightTip = useHoverTip(rightRef);
  const darkRef = useRef<HTMLButtonElement>(null);
  const darkTip = useHoverTip(darkRef);
  const gestureRef = useRef<HTMLSpanElement>(null);
  const gestureTip = useHoverTip(gestureRef);
  const titleRef = useRef<HTMLSpanElement>(null);
  const titleTip = useHoverTip(titleRef);

  // ===== Agent 栏顶部状态行：agent 名 · 模型 · 启动中/运行中状态点（终端页同语义） =====
  const agentName = agentStatus
    ? (AGENTS.find((a) => a.id === agentStatus.agentId)?.label ??
      agentStatus.agentId)
    : null;
  const agentModel = agentStatus?.model?.trim();
  const agentRunning = agentStatus?.running ?? false;
  const agentStateText = agentRunning
    ? "运行中"
    : agentStatus?.startedAt
      ? "未在运行"
      : agentResumed
        ? "启动中…"
        : hasAgentTab
          ? "发消息时启动"
          : "准备中…";

  /** 译文卡正在摆出来的那条（面板经 onDisplay 报上来）：PDF 上常驻标出它的原文段，
      悬浮卡据此避开那段——卡压在原文上就没法对照（2026-10-23 用户点名） */
  const [tlShown, setTlShown] = useState<TlHistoryEntry | null>(null);
  const tlShownAtRef = useRef<string | null>(null);
  tlShownAtRef.current = tlShown?.at ?? null;
  const tlSource = useMemo(
    () => (tlShown ? { page: tlShown.page, quote: tlShown.original } : null),
    // 按条目身份比，不按对象：面板每次渲染报上来的是同一条
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tlShown?.at, tlShown?.page],
  );
  /** 没按选区摆过的这次翻译（⌘+点段落、重试）：原文段标出来后量它的外框，把窗摆到它旁边。
      标记由文本层异步落位，量两次；不跟滚动，翻历史也不挪窗 */
  useEffect(() => {
    const req = needPlaceRef.current;
    if (!tlSource || req == null) return;
    const measure = () => {
      const root = rootRef.current;
      const marks = pdfColRef.current?.querySelectorAll<HTMLElement>('[data-mark-id="tl-source"]');
      if (!root || !marks || marks.length === 0 || needPlaceRef.current !== req) return;
      const rr = root.getBoundingClientRect();
      const col = pdfColRef.current!.getBoundingClientRect();
      let top = Infinity;
      let bottom = -Infinity;
      let left = Infinity;
      let right = -Infinity;
      marks.forEach((m) => {
        const r = m.getBoundingClientRect();
        // 只算露在 PDF 栏里的那部分
        if (r.bottom < col.top || r.top > col.bottom) return;
        top = Math.min(top, r.top);
        bottom = Math.max(bottom, r.bottom);
        left = Math.min(left, r.left);
        right = Math.max(right, r.right);
      });
      if (!Number.isFinite(top)) return;
      needPlaceRef.current = null;
      setTlPlace({
        key: `src-${req}`,
        rect: {
          top: Math.round(top - rr.top),
          bottom: Math.round(bottom - rr.top),
          left: Math.round(left - rr.left),
          right: Math.round(right - rr.left),
        },
      });
    };
    const t1 = setTimeout(measure, 120);
    const t2 = setTimeout(measure, 500);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [tlSource]);

  /** 「问这段」（浮窗与对照栏共用）：译文放进右边对话的输入框，不发送 */
  function askAboutTranslation(text: string, page: number) {
    // 右栏收着时注入进看不见的终端＝动作看似失灵：顺手带滑入过渡展开右栏
    // （回栏同款口径），让文字落在看得见的输入行里
    if (!mountRight || !rightOpen) {
      setRightOpen(true);
      setRightSlide(true);
    }
    // 注入失败（CLI 已退出等）要把提示亮出来，不能无声无息
    void Promise.resolve(
      onInject(`这段译文在第 ${page} 页：\n${text}\n请对照原文指出译得不准或漏掉的地方。`, false),
    ).then((hint) => {
      if (hint) showToast(hint);
    });
  }

  const tlPanelProps = {
    mode: tlMode,
    onMode: setTlMode,
    bounds: pdfBounds,
    place: tlPlace,
    onDisplay: setTlShown,
    light: isLightTheme(theme),
    latest: tlHistory[0] ?? null,
    pending: tlPending,
    history: tlHistory,
    saving: tlSaving,
    canSave: !noteReadOnly,
    onRetry: (text: string, page: number) => void runTranslate(text, page),
    onCancelPending: () => {
      tlReqRef.current++;
      setTlPending(null);
    },
    onSaveEntry: (e: TlHistoryEntry) => void saveTlEntry(e),
    onHint: showToast,
    canAsk: Boolean(hasAgentTab),
    // 抽查核对档没有对话栏：「问这段」不出，免得挂一颗永远点不了的灰钮
    onAsk: spotMode ? undefined : (entry: TlHistoryEntry) => {
      const pairs = parseBilingual(entry.translated);
      askAboutTranslation(
        reflowBlockText(pairs ? plainFromBilingual(pairs) : entry.translated, { cjk: true }),
        entry.page,
      );
    },
  };

  return (
    <div ref={rootRef} className="ccode-covers-titlebar fixed inset-0 z-40 flex flex-col bg-canvas">
      {/* 40px 顶栏：← 返回（Esc 同效）/ 《文献标题》/ 收起左右栏。
          覆盖层会盖住 App 的自绘标题栏，此条必须自己承担两件事（口径同 App.tsx 顶栏）：
          可拖动 + macOS Overlay 红绿灯让位（窗口态 pl-[78px]，全屏收起按钮后取消让位）。
          拖拽用手动 startDragging 而非 data-tauri-drag-region：属性版只认 mousedown 落点的
          元素本尊，这条栏几乎全被按钮/标题子元素占满，实测拖不动；手动版拦交互元素即可 */}
      <div
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          if ((e.target as HTMLElement).closest("button, a, input, select, textarea"))
            return;
          // Windows 无原生标题栏：手动拖拽吞掉了双击最大化，这里补上
          if (IS_WINDOWS && e.detail === 2) {
            void getCurrentWindow()
              .toggleMaximize()
              .catch(() => {});
            return;
          }
          void getCurrentWindow()
            .startDragging()
            .catch(() => {});
        }}
        className={`flex h-10 shrink-0 items-center gap-1 border-b border-hairline ${
          IS_WINDOWS ? "pr-0" : "pr-2"
        } ${macOverlayPadClass(
          IS_MAC,
          macFullscreen,
          "pl-2",
        )}`}
      >
        <button
          ref={backRef}
          type="button"
          aria-label="返回文档"
          onMouseEnter={backTip.show}
          onMouseLeave={backTip.hide}
          onClick={onClose}
          className="flex h-7 shrink-0 items-center gap-1 rounded-sm px-2 text-xs text-l3 hover:bg-hover hover:text-l1"
        >
          ← 返回
        </button>
        <span
          ref={titleRef}
          onMouseEnter={titleTip.show}
          onMouseLeave={titleTip.hide}
          className="min-w-0 flex-1 truncate px-2 text-center text-sm text-l1"
        >
          《{displayTitle}》
        </span>
        <button
          ref={darkRef}
          type="button"
          aria-label={readerDark ? "关闭护眼反色" : "开启护眼反色"}
          onMouseEnter={darkTip.show}
          onMouseLeave={darkTip.hide}
          onClick={toggleDark}
          className={`${topBtn} ${readerDark ? "bg-seg-sel text-l1" : ""}`}
        >
          ◐
        </button>
        <span
          ref={gestureRef}
          onMouseEnter={gestureTip.show}
          onMouseLeave={gestureTip.hide}
          className="flex h-7 w-7 shrink-0 cursor-help items-center justify-center rounded-sm text-xs text-l4 hover:bg-hover hover:text-l2"
        >
          ?
        </span>
        <button
          ref={leftRef}
          type="button"
          aria-label={leftOpen ? "收起左侧笔记栏" : "展开左侧笔记栏"}
          onMouseEnter={leftTip.show}
          onMouseLeave={leftTip.hide}
          onClick={() => {
            setLeftOpen((v) => !v);
            setLeftSlide(true);
          }}
          className={topBtn}
        >
          {leftOpen ? "‹" : "›"}
        </button>
        <button
          ref={rightRef}
          type="button"
          aria-label={rightOpen ? "收起右侧对话栏" : "展开右侧对话栏"}
          onMouseEnter={rightTip.show}
          onMouseLeave={rightTip.hide}
          onClick={() => {
            setRightOpen((v) => !v);
            setRightSlide(true);
          }}
          className={topBtn}
        >
          {rightOpen ? "›" : "‹"}
        </button>
        {IS_WINDOWS && <WindowControls className="ml-1" />}
        <HoverTip tip={backTip.tip} text="退出沉浸阅读（Esc；焦点在终端里时 Esc 归终端）" />
        <HoverTip
          tip={titleTip.tip}
          text={paperTitle ? `${paperTitle}（文件：${stem}.pdf）` : `${stem}.pdf`}
        />
        <HoverTip
          tip={darkTip.tip}
          text={readerDark ? "关闭护眼反色" : "护眼反色（按文件记忆）"}
        />
        <HoverTip
          tip={gestureTip.tip}
          text={`⌘/Ctrl + 点击正文段落：整段对照翻译；${IS_MAC ? "⌘" : "Ctrl+"}F 在 PDF 里查找`}
        />
        <HoverTip
          tip={leftTip.tip}
          text={leftOpen ? "收起笔记栏" : "展开笔记栏"}
        />
        <HoverTip
          tip={rightTip.tip}
          text={
            spotMode
              ? rightOpen
                ? "收起问题单"
                : "展开问题单"
              : rightOpen
                ? "收起终端栏"
                : "展开终端栏"
          }
        />
      </div>

      {spotMode && spotCheck && (
        <SpotCheckStrip
          session={spotCheck}
          spot={spot}
          focus={spotCheckFocus(spotCheck.items[spot.index]?.fulltext ?? true)}
        />
      )}

      {/* 三栏区：笔记 | PDF | Agent 终端（侧栏收起 = 整块滑出，拖拽条记百分比）。
          侧栏块常挂载：收起用负 margin 滑出窗口外（过渡配方 ccode-reader-panel
          只在滑动窗口内挂——见 leftSlide 注释），栏宽全程不变——笔记 Monaco 与右栏
          xterm 宿主不重排不搬移（slot ref 稳定，TerminalPage 的搬移只在覆盖层
          开/关、标签更替时发生）；visibility 参与过渡：收起滑完才隐、展开起点即显，
          收起态不可聚焦不可 Tab */}
      <div ref={areaRef} className="flex min-h-0 flex-1">
        {mountLeft && (
          <div
            style={{ marginLeft: readerPanelSlideMargin(leftPx, leftOpen) }}
            onTransitionEnd={(e) => {
              if (e.target !== e.currentTarget) return; // 子元素过渡不冒充本栏
              if (e.propertyName.startsWith("margin")) setLeftSlide(false);
            }}
            className={`flex shrink-0 ${leftSlide ? "ccode-reader-panel" : ""} ${
              leftOpen ? "" : "invisible"
            }`}
          >
            <div
              style={{ width: leftPx }}
              className="flex min-w-0 shrink-0 flex-col border-r border-hairline bg-rail2"
            >
                {noteError ? (
                  <div className="p-3">
                    <p className="text-xs text-err-text">
                      {spotMode ? "这篇打不开：" : "笔记建档失败："}
                      {noteError}
                    </p>
                  </div>
                ) : !note ? (
                  <div className="p-3">
                    <LoadingRows compact />
                  </div>
                ) : (
                  <Suspense
                    fallback={
                      <div className="p-3">
                        <LoadingRows compact />
                      </div>
                    }
                  >
                    {/* 文件名/阅读⇄编辑切换沿用 FilePreviewEditor 自带工具条（不重复画一行）；
                        hideImmersive：它自己的 ⛶ 沉浸层是 z-30，压在阅读区 z-40 下面会失灵；
                        onOpenFile：md 相对链接在笔记栏原地打开（previewReq 会开在阅读区底下看不见） */}
                    {noteViewPath && noteViewPath !== note.path && (
                      <div className="flex h-7 shrink-0 items-center border-b border-hairline px-2">
                        <button
                          type="button"
                          onClick={() => setNoteViewPath(null)}
                          className="rounded-sm px-1.5 py-0.5 text-xs text-l3 hover:bg-hover hover:text-l1"
                        >
                          ← 回笔记
                        </button>
                      </div>
                    )}
                    {draftEmpty && !spotMode && (!noteViewPath || noteViewPath === note.path) && (
                      // 八小节还空着：一行入口，让右栏的 Agent 按精读写法起草（写盘后自动刷新、这行随之消失）
                      <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-strip px-3 py-1.5 text-xs">
                        <span className="min-w-0 flex-1 text-l3">
                          {draftAskedFor === note.path
                            ? "已交给右栏的 Agent，写好后自动刷新"
                            : "八个小节还空着"}
                        </span>
                        <button
                          type="button"
                          onClick={() => void askDraft()}
                          className={
                            draftAskedFor === note.path
                              ? "shrink-0 rounded-sm px-2 py-0.5 text-l3 hover:bg-hover hover:text-l1"
                              : "shrink-0 rounded-sm border border-cta-bd bg-cta px-2 py-0.5 text-cta-text hover:brightness-110"
                          }
                        >
                          {draftAskedFor === note.path ? "再发一次" : "让 AI 起草"}
                        </button>
                      </div>
                    )}
                    <FilePreviewEditor
                      path={noteViewPath ?? note.path}
                      root={noteRoot}
                      hideImmersive
                      mainRepoIsHome={!noteReadOnly}
                      readOnly={noteReadOnly}
                      onAnnotate={
                        spotMode && (!noteViewPath || noteViewPath === note.path)
                          ? addNoteIssue
                          : undefined
                      }
                      annotateCopy={SPOT_ANNOTATE_COPY}
                      compact
                      onOpenFile={setNoteViewPath}
                      modeTick={noteModeTick}
                      onDirtyChange={setNoteDirty}
                      autoSave={!noteReadOnly}
                      onPdfRef={
                        !noteViewPath || noteViewPath === note.path ? jumpToPdf : undefined
                      }
                      focusText={noteFocus}
                    />
                  </Suspense>
                )}
            </div>
            {splitter("left")}
          </div>
        )}

        <div ref={parallelRowRef} className="flex min-w-0 flex-1">
        <div ref={pdfColRef} className="flex min-w-0 flex-1 flex-col">
          {spotMode && !pdfPath ? (
            // 抽查：还在解析这一篇 / 没有全文——拿题录摘要当原文对照
            spot.item ? (
              <SpotAbstractPane
                title={spot.item.title}
                abstractText={spot.item.abstractText}
                fulltext={spotCheck?.items[spot.index]?.fulltext ?? false}
                evidenceKind={spot.item.evidenceKind}
              />
            ) : spot.itemError ? (
              <p className="p-3 text-xs text-l3">这篇的原文没法打开，见左栏的原因。</p>
            ) : (
              <div className="p-3">
                <LoadingRows compact />
              </div>
            )
          ) : (
          <Suspense
            fallback={
              <div className="p-3">
                <LoadingRows compact />
              </div>
            }
          >
            <PdfContinuousView
              // 抽查切篇换 PDF：整块重挂，查找/缩放/跳转状态不带到下一篇
              key={pdfPath}
              path={pdfPath}
              cwdHint={projectRoot}
              onAskAi={spotMode ? addPdfIssue : askAiFromPdf}
              onAskAside={spotMode ? undefined : onAskAside}
              askAs={spotMode ? SPOT_PDF_ASK : undefined}
              onBack={onClose}
              onCaptureAgent={spotMode ? undefined : captureToAgent}
              onCaptureNote={noteReadOnly ? undefined : captureToNote}
              glossTerms={glossary}
              dark={readerDark}
              onRequestTranslate={requestTranslate}
              onTranslate={translateFromPdf}
              translations={tlToolbar}
              onAddGlossary={addGlossary}
              annotations={annotations}
              onAddAnnotation={noteReadOnly ? undefined : addAnnotation}
              onRemoveAnnotation={noteReadOnly ? undefined : removeAnnotation}
              onRevealAnnotation={revealAnnotation}
              jumpReq={jumpReq}
              onQuoteChecker={onQuoteChecker}
              parallel={spotMode ? undefined : parallelBridge}
              sourceMark={tlSource}
              findHotkey
            />
          </Suspense>
          )}
        </div>
        {!spotMode && (
          <>
            {parallelActive && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="拖动调整译文栏宽度"
                onPointerDown={startParallelDrag}
                className="w-1 shrink-0 cursor-col-resize bg-hairline hover:bg-cta/40"
              />
            )}
            {/* 双语关着也挂着：后台照常翻，打开时不重挂、不丢正在翻的批 */}
            <div
              style={parallelActive ? { width: `${parallelPct}%` } : undefined}
              className={parallelActive ? "flex min-w-0 shrink-0 flex-col" : "hidden"}
            >
              <ReaderParallelPane
                hidden={!parallelActive}
                apiRef={paneApiRef}
                doc={parallelDoc}
                pdfPath={pdfPath}
                title={translateTitle}
                glossary={glossary}
                translate={translateRaw}
                loadCache={loadTlCache}
                saveCache={saveTlCache}
                unavailable={needsProfile ? "还没有可用的翻译配置（设置 → AI 与 Agent）" : null}
                onMarks={setParallelMarks}
                onScrollPdf={scrollPdfTo}
                onSaveToNote={
                  noteReadOnly
                    ? undefined
                    : (original, translated, page) => void saveTranslation({ original, translated, page })
                }
                onAsk={hasAgentTab ? askAboutTranslation : undefined}
                onClose={toggleParallel}
                roomy={!leftOpen && !rightOpen}
                onToggleRoom={() => {
                  const open = !leftOpen && !rightOpen;
                  setLeftOpen(open);
                  setRightOpen(open);
                  setLeftSlide(true);
                  setRightSlide(true);
                }}
              />
            </div>
          </>
        )}
        </div>

        {mountRight && (
          <div
            style={{ marginRight: readerPanelSlideMargin(rightPx, rightOpen) }}
            onTransitionEnd={(e) => {
              if (e.target !== e.currentTarget) return; // 子元素过渡不冒充本栏
              if (e.propertyName.startsWith("margin")) setRightSlide(false);
            }}
            className={`flex shrink-0 ${rightSlide ? "ccode-reader-panel" : ""} ${
              rightOpen ? "" : "invisible"
            }`}
          >
            {splitter("right")}
            <div
              ref={rightColRef}
              style={{ width: rightPx }}
              className="flex min-w-0 shrink-0 flex-col border-l border-hairline bg-raised"
            >
                {/* 状态行：状态点 + agent 名 · 模型 + 启动中/运行中（终端页同语义）。
                    下方就是该阅读会话标签的 xterm 画面（宿主 DOM 搬移，PTY/scrollback 不动） */}
                {spotMode && spotCheck ? (
                  // 抽查核对档：右栏是问题单（不派阅读会话——它在项目根运行，改不到工作区里这份笔记）
                  <SpotCheckPanel
                    session={spotCheck}
                    spot={spot}
                    busy={spotBusy}
                    error={spotError}
                    onSend={() => void spotFinish(true)}
                    onAllClear={() => void spotFinish(false)}
                  />
                ) : needsProfile ? (
                  // 无可用配置：引导卡（一句话 + 跳配置页）
                  <div className="mx-2 mb-2 mt-2 flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-field bg-canvas p-4 text-center">
                    <p className="text-sm text-l3">还没有可用的 API 配置</p>
                    <button
                      type="button"
                      onClick={onGoProfiles}
                      className="rounded-md border border-cta-bd bg-cta px-3 py-1.5 text-sm text-cta-text hover:brightness-110"
                    >
                      去配置页添加
                    </button>
                  </div>
                ) : !hasAgentTab ? (
                  expectAgent ? (
                    // 标签还在派的路上：别把「阅读会话未在运行」闪一下（错误状态早于真实状态）
                    <div className="mx-2 mb-2 mt-2 flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-field bg-canvas p-4 text-center">
                      <span className="size-2 animate-pulse rounded-full bg-l3" />
                      <p className="text-sm text-l3">正在启动 Agent…</p>
                    </div>
                  ) : (
                    // 阅读会话标签被手动关掉：给个重新拉起的入口（不连环自动重建）
                    <div className="mx-2 mb-2 mt-2 flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-field bg-canvas p-4 text-center">
                      <p className="text-sm text-l3">阅读会话未在运行</p>
                      <button
                        type="button"
                        onClick={() => {
                          setExpectAgent(true);
                          onRestartAgent();
                        }}
                        className="rounded-md border border-field bg-strip px-3 py-1.5 text-sm text-l2 hover:bg-inset hover:text-l1"
                      >
                        重新启动会话
                      </button>
                    </div>
                  )
                ) : (
                  // xterm 宿主槽 + 底部状态栏槽：TerminalPage 把阅读会话标签的终端容器节点
                  // 与 TerminalStatusBar 节点一并搬进来，阅读区关闭时搬回原标签
                  // （栏收起只是滑出隐藏，槽位常驻不搬；DOM 搬移不重建，
                  // 滚动缓冲与状态栏内部状态不丢）。
                  // 根不 overflow-hidden：状态栏向上弹出的模型/工作目录菜单要伸出卡外。
                  // 卡面走全局 .ccode-well 配方（内容卡），不再自拼 border-field+bg-canvas
                  <div className="ccode-well mx-2 mb-2 mt-2 flex min-h-0 flex-1 flex-col rounded-lg">
                    <div className="flex h-8 shrink-0 items-center gap-2 rounded-t-[7px] border-b border-hairline bg-strip px-2.5 text-micro">
                      <span
                        className={`size-2 shrink-0 rounded-full ${
                          agentRunning
                            ? "bg-ok-text"
                            : agentSession?.state === "timeout"
                              ? "bg-warn-text"
                              : "bg-l4"
                        }`}
                      />
                      <span className="text-l2">对话</span>
                      <span className="min-w-0 flex-1 truncate text-l4">
                        {needsProfile
                          ? "还没有配置"
                          : `${agentName ?? "Agent"}${agentModel ? ` · ${agentModel}` : ""} · ${agentStateText}`}
                      </span>
                      {/* 聊天层 / 终端画面切换（终端页同一份标签状态；选择记住，下次进入沿用） */}
                      <div
                        role="group"
                        aria-label="对话显示方式"
                        className="flex shrink-0 items-center rounded-sm bg-inset p-0.5"
                      >
                        {(["chat", "terminal"] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            aria-pressed={agentSurface === m}
                            onClick={() => onAgentSurface(m)}
                            className={`rounded-sm px-1.5 py-px ${
                              agentSurface === m
                                ? "bg-seg-sel text-l1"
                                : "text-l3 hover:text-l2"
                            }`}
                          >
                            {m === "chat" ? "聊天" : "终端"}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div
                      ref={termSlotRef}
                      // 聊天层露出终端时由 App.css 按此属性把终端画面排到下方（聊天层宿主自带摆位类）
                      data-reader-surface={
                        agentSurface === "chat" ? (agentPeek ? "peek" : "chat") : "terminal"
                      }
                      className="relative flex min-h-0 flex-1 flex-col"
                    >
                      {/* CLI 开屏遮面：会话联动出现（≈TUI 已开屏）前盖住 xterm 黑底；
                          搬移是 appendChild，遮面作为槽位孩子与宿主共存。
                          聊天层自己有「正在连接」的样子，遮面只给终端画面 */}
                      {sessionVeil && agentSurface === "terminal" && (
                        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-raised">
                          <span className="size-2 animate-pulse rounded-full bg-l3" />
                          <p className="text-sm text-l3">
                            正在启动 {agentName ?? "Agent"}…
                          </p>
                        </div>
                      )}
                    </div>
                    <div
                      ref={statusBarSlot}
                      className="shrink-0 border-t border-hairline"
                    />
                  </div>
                )}
            </div>
          </div>
        )}
      </div>

      {/* 译文浮窗：挂覆盖层根、只在 PDF 栏里活动（bounds） */}
      <ReaderTranslatePanel {...tlPanelProps} />

      {/* 保存译段/生词本结果 toast：右下角浮出 2.5s 淡出（✓/✗ 语义色小标） */}
      {toast && (
        <div
          className={`fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-md border border-hairline ccode-float-surface px-3 py-2 text-sm text-l1 transition-all duration-300 ${
            toast.hiding ? "translate-y-1 opacity-0" : "translate-y-0 opacity-100"
          }`}
        >
          <span className={toast.ok ? "text-ok-text" : "text-err-text"}>
            {toast.ok ? "✓" : "✗"}
          </span>
          <span>{toast.text}</span>
        </div>
      )}
    </div>
  );
}
