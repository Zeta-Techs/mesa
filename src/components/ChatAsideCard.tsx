// 聊天页「侧边提问（Side Question / `/btw`）」右侧全高分栏（2026-11-25，纯逻辑在 chat-aside.ts，后端在 ask_aside.rs）：
// - 与左侧「主对话 + 主状态栏」平级并排（经 asideSlot portal 挂进 pane-body 右列，贯穿至底栏，不让主状态栏横穿右侧）；
// - 布局与左侧聊天层严格同构：单行页签顶栏（+ 新建 / × 关单条 / 清空 / 收起）+ 中间对话流 + 同高单行圆角输入框 + 同高 32px 底栏（只读徽标 + 独立模型选择器）；
// - 支持为侧边提问独立挑选任意已安装 Agent / 连接 / 模型（也可切回「自动跟随」），按本机记住偏好；
// - 支持切换「带主对话 / 仅侧聊（独立快问）」上下文开关、整条结论带回主输入框、升级为独立主对话标签，并按主会话轻量持久化非空记录。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  BookmarkPlus,
  Check,
  ChevronDown,
  Copy,
  CornerDownLeft,
  FileText,
  Link2,
  MessageSquarePlus,
  MessagesSquare,
  PanelRightClose,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  Unlink2,
  X,
} from "lucide-react";
import {
  buildAsideAnnotationPayload,
  buildAsideMemoryProposalInput,
  formatAsideSourceLabel,
  isAsideSourceStale,
  mergeAsideIntoMainDraft,
  type AsideAskSeedRequest,
  type AsideSourceProvenance,
} from "../aside-fork-relay";
import { makeTextAnnotation, useChatAnnotationsStore } from "../chat-annotations";
import type { FileStamp } from "../file-watch";
import { stampKey } from "../file-watch";
import {
  ASIDE_CANCELLED,
  ASIDE_CONTEXT_PREF_KEY,
  ASIDE_MODEL_PREF_KEY,
  ASIDE_PANE_DEFAULT_WIDTH,
  ASIDE_PANE_WIDTH_KEY,
  asideMethodHint,
  asideModeBadge,
  asideThreadTitleFromQuestion,
  buildAsideModelGroups,
  buildAsideStorageKey,
  buildFallbackTranscript,
  canAskAside,
  clampAsidePaneWidth,
  createAsideThread,
  displayAsideAgent,
  formatAsideThreadForMain,
  formatAsideThreadForPromote,
  formatSelectionForAside,
  hydratePersistedAsideThreads,
  maxAsideThreadSeq,
  removeAsideThread,
  resolveAsideModelOverride,
  summarizeAsidePane,
  threadIncludesParentContext,
  toAsideHistory,
  toPersistedAsideThreads,
  type AsideModelGroup,
  type AsideModelOverride,
  type AsidePaneSummary,
  type AsidePromotePayload,
  type AsideThread,
  type AsideTurn,
  type PersistedAsideThreadDto,
} from "../chat-aside";
import type { MesaCommand } from "../composer-assist";
import { createImeLock } from "../ime-guard";
import { formatAsideCarryToSignoff, pushAsideCarryNote } from "../research-signoff";
import { composerEnterAction, normalizeSendKey, sendKeyHint } from "../send-key";
import { useAppStore } from "../store";
import type { ChatMessageDto } from "../types";
import AgentIcon from "./AgentIcon";
import ChatMarkdown from "./ChatMarkdown";
import { MesaStatusLead } from "./MesaMark";

interface AsideAnswerResponse {
  text: string;
  how: string;
  costUsd: number | null;
  responderAgent: string | null;
  responderProfile: string | null;
  responderModel?: string | null;
}

/** 容器总宽低于此阈值时（双标签分屏 / 阅读区右栏），右侧分栏改为叠加覆盖右侧，避免把主对话压扁 */
const OVERLAY_BREAKPOINT_PX = 720;

function readSavedWidth(): number {
  try {
    const raw = localStorage.getItem(ASIDE_PANE_WIDTH_KEY);
    const parsed = raw ? Number(raw) : Number.NaN;
    return Number.isFinite(parsed) && parsed > 0 ? clampAsidePaneWidth(parsed) : ASIDE_PANE_DEFAULT_WIDTH;
  } catch {
    return ASIDE_PANE_DEFAULT_WIDTH;
  }
}

function savePaneWidth(width: number) {
  try {
    localStorage.setItem(ASIDE_PANE_WIDTH_KEY, String(Math.round(width)));
  } catch {
    /* 存不了只影响下次默认宽度 */
  }
}

function readSavedModelOverride(): AsideModelOverride | null {
  try {
    const raw = localStorage.getItem(ASIDE_MODEL_PREF_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const p = parsed as { profileId?: unknown; model?: unknown };
    if (typeof p.profileId !== "string" || !p.profileId.trim()) return null;
    return {
      profileId: p.profileId,
      model: typeof p.model === "string" && p.model.trim() ? p.model : null,
    };
  } catch {
    return null;
  }
}

function saveModelOverride(next: AsideModelOverride | null) {
  try {
    if (!next) localStorage.removeItem(ASIDE_MODEL_PREF_KEY);
    else localStorage.setItem(ASIDE_MODEL_PREF_KEY, JSON.stringify(next));
  } catch {
    /* 存不了只影响下次重启后的记忆 */
  }
}

function readSavedContextPref(): boolean {
  try {
    return localStorage.getItem(ASIDE_CONTEXT_PREF_KEY) !== "0";
  } catch {
    return true;
  }
}

function saveContextPref(includeParent: boolean) {
  try {
    localStorage.setItem(ASIDE_CONTEXT_PREF_KEY, includeParent ? "1" : "0");
  } catch {
    /* 存不了只影响下次默认开关 */
  }
}

export function useChatAside({
  sessionId,
  sessionFile,
  agentId,
  profileId,
  model,
  cwd,
  messages,
  containerWidth = null,
  asideSlot = null,
  toggleRequest = 0,
  embedded = false,
  embeddedOpen = false,
  askRequest = null,
  annotationScope = null,
  onRequestOpen,
  onRequestClose,
  onSummaryChange,
  onInsertToMain,
  onPromoteToMain,
  onAddAnnotation,
  onProposeMemory,
  onJumpToSource,
  onCarryToSignoff,
  onReturnFocus,
}: {
  sessionId: string | null;
  sessionFile: string | null;
  agentId: string | null;
  profileId: string | null;
  model: string | null;
  cwd: string | null;
  messages: readonly ChatMessageDto[];
  /** 整个 pane-body 的可用宽度（含左右两列，开关/拖宽右栏时不变，避免误触发 overlay 震荡） */
  containerWidth?: number | null;
  /** pane-body 右侧全高列插槽：宽屏或嵌入统一右栏时经 createPortal 挂进去 */
  asideSlot?: HTMLElement | null;
  /** 来自顶栏侧边提问按钮的开关请求序号（每次 +1 翻转开合） */
  toggleRequest?: number;
  /** 嵌入统一右侧工作栏：取消独立外边框、宽度拖柄与收起按钮，由外层右栏统一管宽与开合 */
  embedded?: boolean;
  /** 嵌入模式下当前右栏是否停在「侧边对话」页签 */
  embeddedOpen?: boolean;
  /** 外部发往侧边对话的提问或带来源选区预填请求（如 PDF / 文件划词「问侧聊」或辅助终端选区） */
  askRequest?: AsideAskSeedRequest | null;
  /** 当前主会话批注池作用域（提供后侧聊「加入批注」直接写入对应会话待发批注池） */
  annotationScope?: string | null;
  /** 内部主动打开（如 /btw）时通知外层统一右栏切到「侧边对话」 */
  onRequestOpen?: () => void;
  /** 内部请求收起（如按 Esc / 关闭最后一条）时通知外层统一右栏 */
  onRequestClose?: () => void;
  /** 把开合、活跃线程数、是否思考中上报给顶栏按钮点亮状态 */
  onSummaryChange?: (summary: AsidePaneSummary) => void;
  /** 把某条侧边回答或整条侧边结论带入主输入框草稿（追加不覆盖原草稿，不自动发送） */
  onInsertToMain: (text: string) => void;
  /** 把当前侧边讨论升级为新的独立主对话标签（填入新标签输入框，不自动发送，保留溯源记录） */
  onPromoteToMain?: (payload: AsidePromotePayload) => void;
  /** 把当前侧边结论转为结构化待发批注（不传时默认按 annotationScope 写入 useChatAnnotationsStore） */
  onAddAnnotation?: (payload: ReturnType<typeof buildAsideAnnotationPayload>) => void;
  /** 把当前侧边结论提议为待确认项目记忆候选（不传时默认按 cwd 调用 project_memory_propose） */
  onProposeMemory?: (payload: ReturnType<typeof buildAsideMemoryProposalInput>) => Promise<void> | void;
  /** 点击侧聊顶部来源胶囊「回原文」回到对应 PDF 页码或文件位置 */
  onJumpToSource?: (source: AsideSourceProvenance) => void;
  /** M1b：将本条侧边复核结论带回科研签字台批注/批量返工单 */
  onCarryToSignoff?: (note: string) => void;
  /** 收起右侧分栏后把焦点还给主输入框 */
  onReturnFocus: () => void;
}) {
  const threadCounterRef = useRef(1);
  const nextThreadId = useCallback(() => `sq-${threadCounterRef.current++}`, []);

  const profiles = useAppStore((s) => s.profiles);
  const agents = useAppStore((s) => s.agents);
  const hiddenProfiles = useAppStore((s) => s.settings?.hiddenProfiles);

  const [open, setOpen] = useState(false);
  const [threads, setThreads] = useState<AsideThread[]>(() => [
    createAsideThread("sq-0", readSavedContextPref(), { modelOverride: readSavedModelOverride() }),
  ]);
  const [activeId, setActiveId] = useState<string>("sq-0");
  const [focusSeq, setFocusSeq] = useState(0);
  const [draftSeed, setDraftSeed] = useState<{ threadId: string; text: string; seq: number } | null>(null);
  const [paneWidth, setPaneWidth] = useState<number>(readSavedWidth);
  const [savedOverride, setSavedOverride] = useState<AsideModelOverride | null>(readSavedModelOverride);

  const installedAgentIds = useMemo(
    () => (agents.length > 0 ? agents.filter((a) => Boolean(a.binaryPath)).map((a) => a.id) : null),
    [agents],
  );
  const modelGroups = useMemo(
    () => buildAsideModelGroups(profiles, hiddenProfiles ?? [], installedAgentIds),
    [profiles, hiddenProfiles, installedAgentIds],
  );
  const activeThreadForModel = threads.find((t) => t.id === activeId) ?? threads[0];
  const rawThreadOverride =
    activeThreadForModel?.modelOverride !== undefined ? activeThreadForModel.modelOverride : savedOverride;
  // 校验当前线程的独立模型是否仍在连接列表里；连接被删自动回退「自动跟随」（R21 · V21A：每条线程各自独立选模型）
  const modelOverride = useMemo(
    () => resolveAsideModelOverride(rawThreadOverride ?? null, profiles),
    [rawThreadOverride, profiles],
  );

  // 每条线程独立维护请求令牌与流式通道，并发多开不串台；主会话切换时递增 sessionEpochRef 取消并丢弃所有在途响应
  const sessionEpochRef = useRef(0);
  const threadReqRef = useRef<Map<string, number>>(new Map());
  const threadStreamRef = useRef<Map<string, { streamId: string; unlisten: (() => void) | null }>>(new Map());
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const contextRef = useRef({ sessionId, sessionFile, agentId, profileId, model, cwd, modelOverride, profiles });
  contextRef.current = { sessionId, sessionFile, agentId, profileId, model, cwd, modelOverride, profiles };

  const cancelThreadStream = useCallback((threadId: string) => {
    const active = threadStreamRef.current.get(threadId);
    if (!active) return;
    threadStreamRef.current.delete(threadId);
    try {
      active.unlisten?.();
    } catch {
      /* 忽略取消监听异常 */
    }
    void invoke("chat_ask_aside_cancel", { streamId: active.streamId }).catch(() => {});
  }, []);

  const cancelAllStreams = useCallback(() => {
    for (const id of Array.from(threadStreamRef.current.keys())) {
      cancelThreadStream(id);
    }
  }, [cancelThreadStream]);

  useEffect(() => () => cancelAllStreams(), [cancelAllStreams]);

  const storageKey = useMemo(
    () => buildAsideStorageKey(agentId, sessionId, sessionFile),
    [agentId, sessionId, sessionFile],
  );
  const storageKeyRef = useRef<string | null>(storageKey);
  storageKeyRef.current = storageKey;

  const persistThreadsNow = useCallback((key: string | null, list: readonly AsideThread[]) => {
    if (!key) return;
    const payload = toPersistedAsideThreads(list);
    void invoke("aside_threads_save", { sessionKey: key, threads: payload }).catch(() => {});
  }, []);

  const pickModelOverride = useCallback(
    (next: AsideModelOverride | null) => {
      setSavedOverride(next);
      saveModelOverride(next);
      const targetId = activeIdRef.current;
      setThreads((prev) => {
        const updated = prev.map((t) => (t.id === targetId ? { ...t, modelOverride: next } : t));
        if (updated.some((t) => t.id === targetId && t.turns.length > 0)) {
          persistThreadsNow(storageKeyRef.current, updated);
        }
        return updated;
      });
    },
    [persistThreadsNow],
  );

  // 切到另一段完全不同的主会话时重置并加载新会话保存过的侧边线程（新对话首句后补上 sessionId 不算换会话）
  const boundSessionRef = useRef<{ sessionId: string | null; sessionFile: string | null }>({
    sessionId,
    sessionFile,
  });
  const hydratedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = boundSessionRef.current;
    const switchedSession =
      (Boolean(sessionId) && Boolean(prev.sessionId) && sessionId !== prev.sessionId) ||
      (!sessionId && !prev.sessionId && Boolean(sessionFile) && Boolean(prev.sessionFile) && sessionFile !== prev.sessionFile);
    if (switchedSession) {
      sessionEpochRef.current += 1;
      threadReqRef.current.clear();
      cancelAllStreams();
      hydratedKeyRef.current = null;
      const fresh = createAsideThread(nextThreadId(), readSavedContextPref(), {
        modelOverride: readSavedModelOverride(),
      });
      setOpen(false);
      setThreads([fresh]);
      setActiveId(fresh.id);
    }
    boundSessionRef.current = {
      sessionId: sessionId || (switchedSession ? null : prev.sessionId),
      sessionFile: sessionFile || (switchedSession ? null : prev.sessionFile),
    };

    if (!storageKey || hydratedKeyRef.current === storageKey) return;

    // 同一新会话首次拿到 sessionId 时，若用户已在侧聊里问过独立问题，直接把现有记录落盘而不覆盖
    if (!switchedSession && threadsRef.current.some((t) => t.turns.length > 0 || t.pendingQuestion !== null)) {
      hydratedKeyRef.current = storageKey;
      persistThreadsNow(storageKey, threadsRef.current);
      return;
    }

    const loadEpoch = sessionEpochRef.current;
    let cancelled = false;
    void invoke<PersistedAsideThreadDto[]>("aside_threads_load", { sessionKey: storageKey })
      .then((rows) => {
        if (cancelled || sessionEpochRef.current !== loadEpoch) return;
        hydratedKeyRef.current = storageKey;
        const restored = hydratePersistedAsideThreads(rows ?? []);
        if (restored.length === 0) return;
        // 若加载期间用户已经开始在新空白线程里提问，保留用户新内容不覆盖
        if (threadsRef.current.some((t) => t.turns.length > 0 || t.pendingQuestion !== null)) return;
        threadCounterRef.current = Math.max(threadCounterRef.current, maxAsideThreadSeq(restored) + 1);
        setThreads(restored);
        setActiveId(restored[restored.length - 1]!.id);
      })
      .catch(() => {
        if (!cancelled && sessionEpochRef.current === loadEpoch) {
          hydratedKeyRef.current = storageKey;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, sessionFile, storageKey, nextThreadId, cancelAllStreams, persistThreadsNow]);

  const onRequestOpenRef = useRef(onRequestOpen);
  onRequestOpenRef.current = onRequestOpen;
  const onRequestCloseRef = useRef(onRequestClose);
  onRequestCloseRef.current = onRequestClose;

  // 嵌入统一右栏时由右栏的「侧边对话」页签显隐驱动 open，并聚焦输入框
  useEffect(() => {
    if (!embedded) return;
    setOpen(embeddedOpen);
    if (embeddedOpen) setFocusSeq((n) => n + 1);
  }, [embedded, embeddedOpen]);

  // 顶栏按钮翻转开合
  const lastToggleRef = useRef(toggleRequest);
  useEffect(() => {
    if (toggleRequest === lastToggleRef.current) return;
    lastToggleRef.current = toggleRequest;
    setOpen((cur) => {
      const next = !cur;
      if (next) {
        setFocusSeq((n) => n + 1);
        onRequestOpenRef.current?.();
      } else {
        onRequestCloseRef.current?.();
        onReturnFocus();
      }
      return next;
    });
  }, [toggleRequest, onReturnFocus]);

  // 上报状态给顶栏图标（仅摘要变化时触发）
  const effectiveOpen = embedded ? embeddedOpen : open;
  const summary = useMemo(() => summarizeAsidePane(effectiveOpen, threads), [effectiveOpen, threads]);
  const onSummaryRef = useRef(onSummaryChange);
  onSummaryRef.current = onSummaryChange;
  useEffect(() => {
    onSummaryRef.current?.(summary);
  }, [summary]);

  const askInThread = useCallback(async (threadId: string, rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q) return;
    const ctx = contextRef.current;
    const snapshot = threadsRef.current.find((t) => t.id === threadId);
    const materialsOnly = snapshot?.source?.kind === "review-excerpt";
    const includeParentContext = !materialsOnly && (snapshot ? threadIncludesParentContext(snapshot) : readSavedContextPref());
    const gate = canAskAside({
      sessionId: ctx.sessionId,
      filePath: ctx.sessionFile,
      messageCount: messagesRef.current.length,
      includeParentContext,
    });
    setOpen(true);
    setActiveId(threadId);
    if (!gate.ok) {
      setThreads((prev) =>
        prev.map((t) =>
          t.id === threadId ? { ...t, error: { message: gate.reason, retryQuestion: q } } : t,
        ),
      );
      return;
    }

    const epoch = sessionEpochRef.current;
    const reqId = (threadReqRef.current.get(threadId) ?? 0) + 1;
    threadReqRef.current.set(threadId, reqId);
    cancelThreadStream(threadId);
    const streamId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `aside-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const streamEntry: { streamId: string; unlisten: (() => void) | null } = { streamId, unlisten: null };
    threadStreamRef.current.set(threadId, streamEntry);

    const history = snapshot ? toAsideHistory(snapshot.turns) : [];

    setThreads((prev) =>
      prev.map((t) =>
        t.id === threadId
          ? {
              ...t,
              title: t.turns.length === 0 ? asideThreadTitleFromQuestion(q) : t.title,
              pendingQuestion: q,
              streamingText: "",
              streamingStep: null,
              error: null,
            }
          : t,
      ),
    );

    try {
      try {
        const unlisten = await listen<{ text?: string; step?: string }>(`aside-stream-${streamId}`, (event) => {
          if (sessionEpochRef.current !== epoch || threadReqRef.current.get(threadId) !== reqId) return;
          const payload = event.payload;
          if (!payload) return;
          setThreads((prev) =>
            prev.map((t) =>
              t.id === threadId
                ? {
                    ...t,
                    streamingText: payload.text !== undefined ? payload.text : t.streamingText,
                    streamingStep: payload.step !== undefined ? payload.step : t.streamingStep,
                  }
                : t,
            ),
          );
        });
        if (sessionEpochRef.current !== epoch || threadReqRef.current.get(threadId) !== reqId) {
          unlisten();
          return;
        }
        streamEntry.unlisten = unlisten;
      } catch {
        /* 仅测试桩未挂 event 插件时退回等待最终结果 */
      }

      const threadOverride = resolveAsideModelOverride(
        snapshot?.modelOverride !== undefined ? snapshot.modelOverride : ctx.modelOverride,
        ctx.profiles,
      );
      const res = await invoke<AsideAnswerResponse>("chat_ask_aside", {
        req: {
          agent: ctx.agentId ?? "",
          sessionId: ctx.sessionId,
          filePath: ctx.sessionFile,
          profileId: ctx.profileId,
          model: ctx.model,
          overrideProfileId: threadOverride?.profileId ?? null,
          overrideModel: threadOverride?.model ?? null,
          cwd: ctx.cwd,
          question: q,
          history,
          fallbackTranscript: includeParentContext ? buildFallbackTranscript(messagesRef.current) : null,
          streamId,
          includeParentContext,
          materialsOnly,
        },
      });
      if (sessionEpochRef.current !== epoch || threadReqRef.current.get(threadId) !== reqId) return;
      const nextTurn: AsideTurn = {
        id: `${threadId}-${reqId}-${Date.now()}`,
        question: q,
        answer: res.text,
        how: res.how,
        costUsd: res.costUsd ?? null,
        responderAgent: res.responderAgent ?? null,
        responderProfile: res.responderProfile ?? null,
        responderModel: res.responderModel ?? null,
      };
      setThreads((prev) => {
        const updated = prev.map((t) =>
          t.id === threadId
            ? {
                ...t,
                title: t.turns.length === 0 ? asideThreadTitleFromQuestion(q) : t.title,
                turns: [...t.turns, nextTurn],
                pendingQuestion: null,
                streamingText: "",
                streamingStep: null,
                error: null,
              }
            : t,
        );
        persistThreadsNow(storageKeyRef.current, updated);
        return updated;
      });
      setFocusSeq((n) => n + 1);
    } catch (reason) {
      if (sessionEpochRef.current !== epoch || threadReqRef.current.get(threadId) !== reqId) return;
      if (String(reason).includes(ASIDE_CANCELLED)) {
        setThreads((prev) =>
          prev.map((t) =>
            t.id === threadId
              ? { ...t, pendingQuestion: null, streamingText: "", streamingStep: null, error: null }
              : t,
          ),
        );
        return;
      }
      setThreads((prev) =>
        prev.map((t) =>
          t.id === threadId
            ? {
                ...t,
                pendingQuestion: null,
                streamingText: "",
                streamingStep: null,
                error: { message: String(reason), retryQuestion: q },
              }
            : t,
        ),
      );
    } finally {
      if (threadStreamRef.current.get(threadId)?.streamId === streamId) {
        threadStreamRef.current.delete(threadId);
      }
      try {
        streamEntry.unlisten?.();
      } catch {
        /* 忽略清理监听异常 */
      }
    }
  }, [cancelThreadStream, persistThreadsNow]);

  const openCard = useCallback(
    (initialQuestion?: string) => {
      const q = initialQuestion?.trim() ?? "";
      setOpen(true);
      onRequestOpenRef.current?.();
      if (q) {
        const cur = threadsRef.current.find((t) => t.id === activeIdRef.current) ?? threadsRef.current[0];
        if (cur && cur.pendingQuestion === null) {
          void askInThread(cur.id, q);
        } else {
          const fresh = createAsideThread(nextThreadId(), readSavedContextPref(), {
            modelOverride: readSavedModelOverride(),
          });
          setThreads((prev) => [...prev, fresh]);
          setActiveId(fresh.id);
          void askInThread(fresh.id, q);
        }
      } else {
        setFocusSeq((n) => n + 1);
      }
    },
    [askInThread, nextThreadId],
  );

  // 划词点「问侧聊」（支持主对话、PDF 页码或代码文件选区）：打开侧边对话、保留结构化来源、预填入草稿并聚焦输入框（绝不自动发送）
  const seedExcerpt = useCallback(
    (rawExcerpt: string, source?: AsideSourceProvenance | null) => {
      const enrichedSource: AsideSourceProvenance | null = source
        ? {
            ...source,
            parentAgentId: source.parentAgentId ?? contextRef.current.agentId ?? null,
            parentSessionId: source.parentSessionId ?? contextRef.current.sessionId ?? null,
          }
        : null;
      const formatted = formatSelectionForAside(rawExcerpt, enrichedSource);
      if (!formatted) return;
      setOpen(true);
      onRequestOpenRef.current?.();
      const cur = threadsRef.current.find((t) => t.id === activeIdRef.current) ?? threadsRef.current[0];
      const hasDistinctSource = Boolean(
        enrichedSource &&
          cur &&
          (cur.turns.length > 0 ||
            (cur.source &&
              (cur.source.filePath !== enrichedSource.filePath ||
                cur.source.page !== enrichedSource.page ||
                cur.source.excerpt !== enrichedSource.excerpt))),
      );
      let targetId: string;
      if (cur && cur.pendingQuestion === null && !hasDistinctSource && enrichedSource?.kind !== "review-excerpt" && cur.source?.kind !== "review-excerpt") {
        targetId = cur.id;
        if (enrichedSource) {
          setThreads((prev) => prev.map((t) => (t.id === targetId ? { ...t, source: enrichedSource } : t)));
        }
      } else {
        const fresh = createAsideThread(nextThreadId(), enrichedSource?.kind !== "review-excerpt" && readSavedContextPref(), {
          modelOverride: readSavedModelOverride(),
          source: enrichedSource,
        });
        setThreads((prev) => [...prev, fresh]);
        targetId = fresh.id;
      }
      setActiveId(targetId);
      setDraftSeed((prev) => ({ threadId: targetId, text: formatted, seq: (prev?.seq ?? 0) + 1 }));
      setFocusSeq((n) => n + 1);
    },
    [nextThreadId],
  );

  // 外部发往侧边对话的请求：选区 mode="seed" 仅预填带来源草稿不自动发；其余直接发问
  const lastAskReqRef = useRef(askRequest?.mode === "seed" ? 0 : (askRequest?.seq ?? 0));
  useEffect(() => {
    if (!askRequest || askRequest.seq === lastAskReqRef.current) return;
    lastAskReqRef.current = askRequest.seq;
    if (askRequest.mode === "seed") {
      seedExcerpt(askRequest.text, askRequest.source ?? null);
    } else {
      openCard(askRequest.text);
    }
  }, [askRequest, openCard, seedExcerpt]);

  const createThread = useCallback(() => {
    const fresh = createAsideThread(nextThreadId(), readSavedContextPref(), {
      modelOverride: readSavedModelOverride(),
    });
    setThreads((prev) => [...prev, fresh]);
    setActiveId(fresh.id);
    setFocusSeq((n) => n + 1);
  }, [nextThreadId]);

  const selectThread = useCallback((id: string) => {
    setActiveId(id);
    setFocusSeq((n) => n + 1);
  }, []);

  const toggleThreadContext = useCallback(
    (id: string) => {
      setThreads((prev) => {
        const target = prev.find((t) => t.id === id);
        if (!target || target.source?.kind === "review-excerpt") return prev;
        const nextInclude = !threadIncludesParentContext(target);
        saveContextPref(nextInclude);
        const updated = prev.map((t) => (t.id === id ? { ...t, includeParentContext: nextInclude, error: null } : t));
        if (target.turns.length > 0) {
          persistThreadsNow(storageKeyRef.current, updated);
        }
        return updated;
      });
    },
    [persistThreadsNow],
  );

  const stopThread = useCallback(
    (id: string) => {
      threadReqRef.current.set(id, (threadReqRef.current.get(id) ?? 0) + 1);
      cancelThreadStream(id);
      setThreads((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                pendingQuestion: null,
                streamingText: "",
                streamingStep: null,
                error: null,
              }
            : t,
        ),
      );
      setFocusSeq((n) => n + 1);
    },
    [cancelThreadStream],
  );

  const clearThread = useCallback(
    (id: string) => {
      threadReqRef.current.set(id, (threadReqRef.current.get(id) ?? 0) + 1);
      cancelThreadStream(id);
      setThreads((prev) => {
        const updated = prev.map((t) =>
          t.id === id
            ? createAsideThread(id, threadIncludesParentContext(t), {
                modelOverride: t.modelOverride,
              })
            : t,
        );
        persistThreadsNow(storageKeyRef.current, updated);
        return updated;
      });
      setFocusSeq((n) => n + 1);
    },
    [cancelThreadStream, persistThreadsNow],
  );

  const closeThread = useCallback(
    (id: string) => {
      threadReqRef.current.set(id, (threadReqRef.current.get(id) ?? 0) + 1);
      cancelThreadStream(id);
      const res = removeAsideThread(threadsRef.current, activeIdRef.current, id);
      if (res.threads.length === 0) {
        const fresh = createAsideThread(nextThreadId(), readSavedContextPref(), {
          modelOverride: readSavedModelOverride(),
        });
        setThreads([fresh]);
        setActiveId(fresh.id);
        persistThreadsNow(storageKeyRef.current, []);
        setOpen(false);
        onRequestCloseRef.current?.();
        onReturnFocus();
        return;
      }
      setThreads(res.threads);
      persistThreadsNow(storageKeyRef.current, res.threads);
      if (res.activeId) setActiveId(res.activeId);
    },
    [cancelThreadStream, nextThreadId, onReturnFocus, persistThreadsNow],
  );

  const collapsePane = useCallback(() => {
    setOpen(false);
    onRequestCloseRef.current?.();
    onReturnFocus();
  }, [onReturnFocus]);

  const resizeWidth = useCallback(
    (next: number, commit = false) => {
      const clamped = clampAsidePaneWidth(next, containerWidth);
      setPaneWidth(clamped);
      if (commit) savePaneWidth(clamped);
    },
    [containerWidth],
  );

  const command: MesaCommand = useMemo(
    () => ({
      cmd: "/btw",
      label: "问它一句",
      hint: "在右侧打开独立侧边提问栏，不打断当前对话",
      allowArgs: true,
      run: () => openCard(),
    }),
    [openCard],
  );

  const activeThread = threads.find((t) => t.id === activeId) ?? threads[0]!;
  const overlay = !embedded && Boolean(containerWidth && containerWidth > 0 && containerWidth < OVERLAY_BREAKPOINT_PX);
  const clampedWidth = clampAsidePaneWidth(paneWidth, containerWidth);

  const handleAddAnnotation = useCallback(
    (payload: ReturnType<typeof buildAsideAnnotationPayload>) => {
      if (onAddAnnotation) {
        onAddAnnotation(payload);
        return;
      }
      const scope = annotationScope || sessionId || "aside-default";
      useChatAnnotationsStore.getState().add(scope, makeTextAnnotation(payload));
    },
    [annotationScope, onAddAnnotation, sessionId],
  );

  const handleProposeMemory = useCallback(
    async (payload: ReturnType<typeof buildAsideMemoryProposalInput>) => {
      if (onProposeMemory) {
        await onProposeMemory(payload);
        return;
      }
      if (!payload.path.trim()) return;
      await invoke("project_memory_propose", { input: payload });
    },
    [onProposeMemory],
  );

  const paneElement = effectiveOpen ? (
    <ChatAsidePane
      agentId={agentId}
      cwd={cwd}
      threads={threads}
      activeThread={activeThread}
      focusSeq={focusSeq}
      draftSeed={draftSeed}
      width={clampedWidth}
      overlay={overlay}
      embedded={embedded}
      modelGroups={modelGroups}
      modelOverride={modelOverride}
      onPickModel={pickModelOverride}
      onResize={resizeWidth}
      onSelectThread={selectThread}
      onCreateThread={createThread}
      onCloseThread={closeThread}
      onClearThread={() => clearThread(activeThread.id)}
      onStopThread={() => stopThread(activeThread.id)}
      onToggleContext={() => toggleThreadContext(activeThread.id)}
      onCollapse={collapsePane}
      onAsk={(q) => void askInThread(activeThread.id, q)}
      onInsertToMain={onInsertToMain}
      onAddAnnotation={handleAddAnnotation}
      onProposeMemory={handleProposeMemory}
      onJumpToSource={onJumpToSource}
      onCarryToSignoff={onCarryToSignoff ?? ((note) => pushAsideCarryNote(note))}
      onPromoteToMain={
        onPromoteToMain
          ? (seedText, title) =>
              onPromoteToMain({
                title,
                seedText,
                modelOverride,
                originThreadId: activeThread.id,
                source: activeThread.source ?? null,
                parentAgentId: agentId,
                parentSessionId: sessionId,
              })
          : undefined
      }
    />
  ) : null;

  // 嵌入统一右栏或宽屏且父级给了右列插槽时，经 createPortal 挂进去；
  // 窄屏或阅读区无插槽时留在 ChatSurface 内部叠加显示
  const pane: ReactNode =
    paneElement && asideSlot && (embedded || !overlay) ? createPortal(paneElement, asideSlot) : paneElement;

  return { open: effectiveOpen, summary, openCard, seedExcerpt, createThread, collapsePane, command, pane, panel: pane };
}

function AsideModelPicker({
  agentId,
  groups,
  override,
  lastResponder,
  onPick,
}: {
  agentId: string | null;
  groups: readonly AsideModelGroup[];
  override: AsideModelOverride | null;
  lastResponder: { agent: string | null; profile: string | null; model: string | null } | null;
  onPick: (next: AsideModelOverride | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    const onPointer = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onPointer);
    };
  }, [open]);

  const pickedGroup = override ? groups.find((g) => g.profileId === override.profileId) ?? null : null;
  const chipAgent = pickedGroup?.agentId ?? lastResponder?.agent ?? agentId ?? null;
  const autoName = lastResponder?.model?.trim() || lastResponder?.profile?.trim() || null;
  const chipLabel = pickedGroup
    ? override?.model || pickedGroup.profileName
    : autoName
      ? `自动 · ${autoName}`
      : "自动跟随";
  const chipTitle = pickedGroup
    ? `侧边提问已指定：${pickedGroup.agentLabel} · ${pickedGroup.profileName}${override?.model ? ` · ${override.model}` : ""}\n${
        pickedGroup.canInspectFiles ? "支持只读查看工作区文件" : "按当前对话记录纯文本回答"
      }（点击更换或切回自动跟随）`
    : `侧边提问模型：自动跟随${
        lastResponder?.profile || lastResponder?.model
          ? `（实际使用 ${[displayAsideAgent(lastResponder.agent), lastResponder.profile, lastResponder.model].filter(Boolean).join(" · ")}）`
          : `（${asideMethodHint(agentId)}）`
      }\n点击可为侧边提问单独选一个模型`;

  return (
    <div ref={rootRef} className="relative flex min-w-0 flex-1 items-center justify-end">
      <button
        type="button"
        data-testid="aside-model-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={chipTitle}
        className="inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-md px-1.5 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
      >
        {chipAgent ? (
          <AgentIcon agent={chipAgent} label={displayAsideAgent(chipAgent)} size={13} className="shrink-0" />
        ) : (
          <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
        )}
        <span className="min-w-0 truncate leading-[18px]">{chipLabel}</span>
        <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="选择侧边提问模型"
          className="ccode-float-surface ccode-menu-surface absolute bottom-full right-0 z-50 mb-1.5 flex max-h-80 w-72 flex-col overflow-hidden rounded-xl border border-field p-1.5 text-xs"
        >
          <div className="ccode-chat-scroll overflow-auto">
            <button
              type="button"
              role="menuitemradio"
              aria-checked={override === null}
              onClick={() => {
                onPick(null);
                setOpen(false);
              }}
              className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
            >
              <Sparkles size={13} strokeWidth={1.8} aria-hidden="true" className="mt-0.5 shrink-0 text-l3" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-l1">自动跟随</span>
                <span className="block text-micro leading-4 text-l4">
                  优先原生分身 / 同家只读，其余借只读连接代答
                </span>
              </span>
              <Check
                size={13}
                strokeWidth={2}
                aria-hidden="true"
                className={`mt-0.5 shrink-0 ${override === null ? "text-l2" : "invisible"}`}
              />
            </button>

            {groups.length > 0 && <div className="mx-1 my-1.5 h-px bg-hairline" />}

            {groups.length === 0 ? (
              <p className="px-2 py-2 text-micro text-l4">还没有可用的其他连接，当前将按自动策略回答。</p>
            ) : (
              groups.map((g) => (
                <div key={g.profileId} className="mb-1 last:mb-0">
                  <div className="flex items-center gap-1.5 px-2 pb-0.5 pt-1 text-micro text-l4">
                    <AgentIcon agent={g.agentId} label={g.agentLabel} size={12} className="shrink-0" />
                    <span className="min-w-0 truncate font-medium text-l3">{g.profileName}</span>
                    <span className="ml-auto shrink-0 text-l4">
                      {g.canInspectFiles ? "可读文件" : "按记录答"}
                    </span>
                  </div>
                  {g.options.map((opt) => {
                    const selected =
                      override !== null &&
                      override.profileId === opt.profileId &&
                      (override.model ?? null) === opt.model;
                    return (
                      <button
                        key={`${opt.profileId}:${opt.model ?? ""}`}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => {
                          onPick({ profileId: opt.profileId, model: opt.model });
                          setOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg py-1 pl-6 pr-2 text-left text-l2 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                        <Check
                          size={13}
                          strokeWidth={2}
                          aria-hidden="true"
                          className={`shrink-0 ${selected ? "text-l2" : "invisible"}`}
                        />
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ChatAsidePane({
  agentId,
  cwd,
  threads,
  activeThread,
  focusSeq,
  draftSeed = null,
  width,
  overlay,
  embedded = false,
  modelGroups,
  modelOverride,
  onPickModel,
  onResize,
  onSelectThread,
  onCreateThread,
  onCloseThread,
  onClearThread,
  onStopThread,
  onToggleContext,
  onCollapse,
  onAsk,
  onInsertToMain,
  onAddAnnotation,
  onProposeMemory,
  onJumpToSource,
  onCarryToSignoff,
  onPromoteToMain,
}: {
  agentId: string | null;
  cwd: string | null;
  threads: readonly AsideThread[];
  activeThread: AsideThread;
  focusSeq: number;
  draftSeed?: { threadId: string; text: string; seq: number } | null;
  width: number;
  overlay: boolean;
  embedded?: boolean;
  modelGroups: readonly AsideModelGroup[];
  modelOverride: AsideModelOverride | null;
  onPickModel: (next: AsideModelOverride | null) => void;
  onResize: (width: number, commit?: boolean) => void;
  onSelectThread: (id: string) => void;
  onCreateThread: () => void;
  onCloseThread: (id: string) => void;
  onClearThread: () => void;
  onStopThread: () => void;
  onToggleContext: () => void;
  onCollapse: () => void;
  onAsk: (question: string) => void;
  onInsertToMain: (text: string) => void;
  onAddAnnotation?: (payload: ReturnType<typeof buildAsideAnnotationPayload>) => void;
  onProposeMemory?: (payload: ReturnType<typeof buildAsideMemoryProposalInput>) => Promise<void> | void;
  onJumpToSource?: (source: AsideSourceProvenance) => void;
  onCarryToSignoff?: (note: string) => void;
  onPromoteToMain?: (seedText: string, title: string) => void;
}) {
  // 每条线程各自保留未发送草稿，切页签不丢刚打一半的字
  const [draftByThread, setDraftByThread] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<"merge" | "annotate" | "memory" | null>(null);
  const [currentSourceStamp, setCurrentSourceStamp] = useState<string | null | undefined>(undefined);
  const [staleConfirmedByThread, setStaleConfirmedByThread] = useState<Record<string, boolean>>({});
  const [pendingStaleAction, setPendingStaleAction] = useState<"merge" | "annotate" | "memory" | "promote" | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const imeRef = useRef(createImeLock());
  const sendKey = useAppStore((s) => normalizeSendKey(s.settings?.chatSendKey));
  const lastDraftSeedSeqRef = useRef(0);
  useEffect(() => () => imeRef.current.dispose(), []);

  // 外部划词预填草稿（如主对话选中文字点「问侧聊」）：追加或填入并把光标移到末尾
  useEffect(() => {
    if (!draftSeed || draftSeed.seq === lastDraftSeedSeqRef.current) return;
    lastDraftSeedSeqRef.current = draftSeed.seq;
    setDraftByThread((prev) => {
      const existing = prev[draftSeed.threadId] ?? "";
      const next = mergeAsideIntoMainDraft(existing, draftSeed.text).nextDraft;
      return { ...prev, [draftSeed.threadId]: next };
    });
    const t = window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
    return () => window.cancelAnimationFrame(t);
  }, [draftSeed]);

  const draft = draftByThread[activeThread.id] ?? "";
  const busy = activeThread.pendingQuestion !== null;
  const includeParentContext = threadIncludesParentContext(activeThread);
  const liveText = activeThread.streamingText ?? "";
  const liveStep = activeThread.streamingStep ?? null;
  const setDraft = (next: string) =>
    setDraftByThread((prev) => ({ ...prev, [activeThread.id]: next }));

  // 每次打开、新建、切页签或回答回来，把光标送进右侧栏底部输入框
  useEffect(() => {
    const t = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(t);
  }, [focusSeq, activeThread.id]);

  // 有新回答、流式增量或开始等待时，自动把右侧对话流滚到底部
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [
    activeThread.id,
    activeThread.turns.length,
    activeThread.pendingQuestion,
    liveText,
    liveStep,
    activeThread.error?.message,
  ]);

  // 思考计时（满 3 秒显示）
  useEffect(() => {
    if (!busy) {
      setElapsed(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [busy, activeThread.id]);

  // 底部输入框单行起自动增高（封顶约 5 行）
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (!draft) {
      el.style.height = "";
      return;
    }
    el.style.height = "0";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [draft, activeThread.id]);

  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    let latest = startWidth;
    setDragging(true);
    const onMove = (ev: PointerEvent) => {
      latest = startWidth + (startX - ev.clientX);
      onResize(latest, false);
    };
    const onUp = () => {
      setDragging(false);
      onResize(latest, true);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function submitDraft() {
    const q = draft.trim();
    if (!q || busy) return;
    setDraft("");
    onAsk(q);
  }

  function handleStop() {
    const pendingQ = activeThread.pendingQuestion;
    onStopThread();
    if (!draft.trim() && pendingQ) {
      setDraft(pendingQ);
    }
  }

  function copyAnswer(id: string, text: string) {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedId(id);
        window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
      })
      .catch(() => {});
  }

  // 检测绑定的 PDF / 文件来源自发起侧聊后是否已发生磁盘修改（R21 · V21B）
  const activeSourcePath = activeThread.source?.filePath ?? null;
  const activeSourceRecordedStamp = activeThread.source?.sourceStamp ?? null;
  useEffect(() => {
    setPendingStaleAction(null);
    if (!activeSourcePath || !activeSourceRecordedStamp) {
      setCurrentSourceStamp(undefined);
      return;
    }
    let cancelled = false;
    void invoke<FileStamp | null>("file_stamp", {
      path: activeSourcePath,
      cwdHint: cwd ?? null,
    })
      .then((stamp) => {
        if (!cancelled) setCurrentSourceStamp(stamp ? stampKey(stamp) : null);
      })
      .catch((err) => {
        if (cancelled) return;
        // 测试桩未注册 file_stamp 时保持未探测（undefined），真实文件不存在/无权读取视为已失效（null）
        if (String(err).includes("Unexpected IPC")) {
          setCurrentSourceStamp(undefined);
        } else {
          setCurrentSourceStamp(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeThread.id, activeThread.turns.length, activeSourcePath, activeSourceRecordedStamp, cwd]);

  const sourceStale = isAsideSourceStale(activeThread.source, currentSourceStamp);
  const sourceStaleNeedsConfirm = sourceStale && !staleConfirmedByThread[activeThread.id];
  const flashActionNotice = (kind: "merge" | "annotate" | "memory") => {
    setActionNotice(kind);
    window.setTimeout(() => setActionNotice((cur) => (cur === kind ? null : cur)), 1500);
  };

  function runFormalizeAction(kind: "merge" | "annotate" | "memory" | "promote", bypassStaleGate = false) {
    if (!bypassStaleGate && sourceStaleNeedsConfirm) {
      setPendingStaleAction(kind);
      return;
    }
    setPendingStaleAction(null);
    const turn = activeThread.turns[activeThread.turns.length - 1];
    if (!turn) return;
    if (kind === "merge") {
      const formatted = formatAsideThreadForMain(activeThread);
      if (!formatted) return;
      onInsertToMain(formatted);
      flashActionNotice("merge");
      return;
    }
    if (kind === "annotate") {
      if (!onAddAnnotation) return;
      onAddAnnotation(
        buildAsideAnnotationPayload({
          threadTitle: activeThread.title,
          source: activeThread.source ?? null,
          question: turn.question,
          answer: turn.answer,
        }),
      );
      flashActionNotice("annotate");
      return;
    }
    if (kind === "memory") {
      if (!onProposeMemory || !cwd) return;
      void Promise.resolve(
        onProposeMemory(
          buildAsideMemoryProposalInput({
            projectPath: cwd,
            threadId: activeThread.id,
            threadTitle: activeThread.title,
            source: activeThread.source ?? null,
            question: turn.question,
            answer: turn.answer,
          }),
        ),
      )
        .then(() => flashActionNotice("memory"))
        .catch(() => {});
      return;
    }
    if (kind === "promote") {
      if (!onPromoteToMain) return;
      const seedText = formatAsideThreadForPromote(activeThread);
      if (!seedText) return;
      onPromoteToMain(seedText, activeThread.title);
    }
  }

  const latestTurn = activeThread.turns[activeThread.turns.length - 1] ?? null;
  const badge = latestTurn
    ? asideModeBadge(latestTurn.how, latestTurn.responderAgent, latestTurn.responderProfile)
    : null;
  const pickedGroup = modelOverride
    ? modelGroups.find((g) => g.profileId === modelOverride.profileId) ?? null
    : null;
  const emptyHint = !includeParentContext
    ? pickedGroup
      ? `独立快问 · 将由 ${pickedGroup.profileName}${modelOverride?.model ? `（${modelOverride.model}）` : ""}不带主对话只读回答`
      : asideMethodHint(agentId, false)
    : pickedGroup
      ? `将由 ${pickedGroup.profileName}${modelOverride?.model ? `（${modelOverride.model}）` : ""}${
          pickedGroup.canInspectFiles ? "只读回答" : "按对话记录回答"
        } · 原对话一字不动`
      : asideMethodHint(agentId, true);
  const leftStatusLabel = badge
    ? badge.label
    : !includeParentContext
      ? "独立快问"
      : pickedGroup
        ? pickedGroup.canInspectFiles
          ? "只读 · 可查文件"
          : "只读 · 按记录答"
        : "只读";
  const leftStatusTitle = badge ? badge.title : emptyHint;
  const hasTurns = activeThread.turns.length > 0;
  const hasContent = hasTurns || busy || Boolean(activeThread.error);

  return (
    <aside
      data-testid="chat-aside-pane"
      aria-label="侧边提问（不打断主对话）"
      style={embedded ? undefined : { width: overlay ? `min(${width}px, 88%)` : `${width}px` }}
      className={
        embedded
          ? "relative flex min-h-0 flex-1 w-full flex-col bg-chat-canvas"
          : overlay
            ? "ccode-float-surface absolute inset-y-0 right-0 z-30 flex min-h-0 flex-col border-l border-field"
            : "relative -mt-px flex h-[calc(100%+1px)] min-h-0 shrink-0 flex-col border-l border-hairline bg-chat-canvas"
      }
    >
      {/* 左侧隐形拖拽宽手柄（独立模式显示；嵌入统一右栏时由外层右栏统一拖宽） */}
      {!embedded && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整侧边提问栏宽度"
          onPointerDown={startResize}
          className={`absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize transition-colors ${
            dragging ? "bg-cta/40" : "hover:bg-field/60"
          }`}
        />
      )}

      {/* 单行清爽页签顶栏：多页签 + 「+」新建 + 清空（独立模式额外带收起） */}
      <div
        className={`flex shrink-0 items-center gap-1 border-b border-hairline px-2 ${
          embedded ? "h-8 bg-strip" : "h-9"
        }`}
      >
        <div
          role="tablist"
          aria-label="侧边提问列表"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
        >
          {threads.map((t) => {
            const active = t.id === activeThread.id;
            const thinking = t.pendingQuestion !== null;
            return (
              <div
                key={t.id}
                role="tab"
                aria-selected={active}
                data-testid={`aside-tab-${t.id}`}
                className={`group/tab flex h-7 max-w-[11rem] shrink-0 items-center gap-1 rounded-md pl-2 pr-1 text-xs transition-colors ${
                  active ? "bg-seg-sel text-l1" : "text-l3 hover:bg-hover hover:text-l2"
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectThread(t.id)}
                  title={t.title}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  <MessagesSquare
                    size={12}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    className={`shrink-0 ${active ? "text-cta-pill-text" : "text-l4"}`}
                  />
                  <span className="min-w-0 truncate">{t.title}</span>
                  {thinking && (
                    <span
                      aria-label="思考中"
                      className="size-1.5 shrink-0 animate-pulse rounded-full bg-cta"
                    />
                  )}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseThread(t.id);
                  }}
                  title="关闭这条侧边提问"
                  aria-label={`关闭「${t.title}」`}
                  className={`flex size-4 shrink-0 items-center justify-center rounded-sm text-l4 transition-opacity hover:bg-hover hover:text-l1 ${
                    active ? "opacity-80 hover:opacity-100" : "opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100"
                  }`}
                >
                  <X size={11} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={onCreateThread}
            title="新建一条独立的侧边提问"
            aria-label="新建侧边提问"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Plus size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        {hasContent && !busy && (
          <button
            type="button"
            onClick={onClearThread}
            title="清空当前侧边提问内容"
            aria-label="清空当前侧边提问"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
          >
            <Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        {!embedded && (
          <button
            type="button"
            onClick={onCollapse}
            title="收起侧边提问栏（保留记录，Esc）"
            aria-label="收起侧边提问栏"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <PanelRightClose size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* 结构化来源锚点与来源过期提示条（R21 · V21A / V21B） */}
      {activeThread.source && (
        <div
          data-testid="aside-source-bar"
          className="flex shrink-0 flex-col gap-1 border-b border-hairline/80 bg-strip/50 px-3 py-1.5 text-micro"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 text-l2" title={activeThread.source.excerpt}>
              <FileText size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
              <span className="truncate font-medium">
                来源：{formatAsideSourceLabel(activeThread.source)}
              </span>
            </span>
            {onJumpToSource && (
              <button
                type="button"
                data-testid="aside-jump-source"
                onClick={() => onJumpToSource(activeThread.source!)}
                className="shrink-0 rounded px-1.5 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
              >
                回原文
              </button>
            )}
          </div>
          {sourceStale && (
            <div
              role="status"
              data-testid="aside-source-stale-warning"
              className="rounded-md border border-warn-text/30 bg-warn/[0.06] px-2 py-1 text-micro leading-4 text-warn-text"
            >
              来源文件自发起侧聊后已更新，转为正式工作前请先确认是否仍采用此版本结论。
            </div>
          )}
        </div>
      )}

      {/* 中间独立滚动对话流 / 极简空态 */}
      <div ref={bodyRef} className="ccode-chat-scroll flex min-h-0 flex-1 flex-col overflow-auto px-3.5 py-4">
        {!hasContent ? (
          <div className="m-auto flex max-w-[18rem] flex-col items-center gap-2 py-8 text-center">
            <MessagesSquare size={22} strokeWidth={1.6} aria-hidden="true" className="text-l4" />
            <p className="text-xs leading-5 text-l3">不打断主对话，在旁边随口问一句</p>
            <p className="text-micro leading-relaxed text-l4">{emptyHint}</p>
          </div>
        ) : (
          <div className="space-y-4">
            {activeThread.turns.map((turn) => {
              const copied = copiedId === turn.id;
              return (
                <div key={turn.id} className="space-y-2.5">
                  <div className="ml-auto w-fit max-w-[88%] ccode-well rounded-2xl px-3.5 py-2 text-sm leading-6 text-l1">
                    <p className="whitespace-pre-wrap break-words">{turn.question}</p>
                  </div>
                  <div className="min-w-0 text-sm leading-relaxed text-l2">
                    <ChatMarkdown text={turn.answer} cwd={cwd} suppressMentionedMedia />
                    <div className="mt-1.5 flex items-center gap-1 text-micro text-l4">
                      <button
                        type="button"
                        onClick={() => copyAnswer(turn.id, turn.answer)}
                        title={copied ? "已复制" : "复制回答"}
                        aria-label={copied ? "已复制" : "复制回答"}
                        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-hover hover:text-l1"
                      >
                        {copied ? (
                          <Check size={12} strokeWidth={2} aria-hidden="true" />
                        ) : (
                          <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
                        )}
                        <span>{copied ? "已复制" : "复制"}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onInsertToMain(turn.answer)}
                        title="把这段回答填进左侧主输入框，修改后再决定发不发"
                        aria-label="带入主输入框"
                        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-hover hover:text-l1"
                      >
                        <CornerDownLeft size={12} strokeWidth={1.8} aria-hidden="true" />
                        <span>带入主输入框</span>
                      </button>
                      {onCarryToSignoff && (
                        <button
                          type="button"
                          onClick={() => onCarryToSignoff(formatAsideCarryToSignoff({ question: turn.question, answer: turn.answer }))}
                          title="把这条侧边意见带回右侧科研签字台，返工时一并附给 AI"
                          aria-label="带回签字台"
                          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-hover hover:text-l1"
                        >
                          <span>带回签字台</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {hasTurns && !busy && (
              <div
                data-testid="aside-formalize-bar"
                className="rounded-xl border border-hairline/80 bg-strip/40 px-2.5 py-2 text-micro"
              >
                {activeThread.source?.excerpt && (
                  <p className="mb-1.5 line-clamp-2 text-micro leading-4 text-l4">
                    摘录预览：“{activeThread.source.excerpt}”
                  </p>
                )}
                {pendingStaleAction && (
                  <div
                    role="alert"
                    data-testid="aside-stale-confirm-gate"
                    className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn-text/30 bg-warn/[0.08] px-2.5 py-1.5 text-micro text-warn-text"
                  >
                    <span>来源文件已过期，确定仍将旧版侧聊结论转为正式内容？</span>
                    <span className="flex items-center gap-1">
                      <button
                        type="button"
                        data-testid="aside-stale-confirm-btn"
                        onClick={() => {
                          const act = pendingStaleAction;
                          setStaleConfirmedByThread((prev) => ({ ...prev, [activeThread.id]: true }));
                          runFormalizeAction(act, true);
                        }}
                        className="rounded bg-cta px-2 py-0.5 text-micro font-medium text-cta-text"
                      >
                        仍继续
                      </button>
                      <button
                        type="button"
                        data-testid="aside-stale-cancel-btn"
                        onClick={() => setPendingStaleAction(null)}
                        className="rounded border border-hairline px-2 py-0.5 text-micro text-l2 hover:bg-hover"
                      >
                        取消
                      </button>
                    </span>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    data-testid="aside-merge-thread"
                    onClick={() => runFormalizeAction("merge")}
                    title="追加到主对话输入框草稿（保留原有主草稿与来源位置，不自动发送）"
                    aria-label="带回草稿"
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                  >
                    {actionNotice === "merge" ? (
                      <Check size={12} strokeWidth={2} aria-hidden="true" />
                    ) : (
                      <CornerDownLeft size={12} strokeWidth={1.8} aria-hidden="true" />
                    )}
                    <span>{actionNotice === "merge" ? "已带回草稿" : "带回草稿"}</span>
                  </button>
                  {onAddAnnotation && (
                    <button
                      type="button"
                      data-testid="aside-add-annotation"
                      onClick={() => runFormalizeAction("annotate")}
                      title="将选区摘录与侧聊结论加入当前对话待发批注池（保留页码/行号，不自动发送）"
                      aria-label="加入批注"
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                    >
                      {actionNotice === "annotate" ? (
                        <Check size={12} strokeWidth={2} aria-hidden="true" />
                      ) : (
                        <MessageSquarePlus size={12} strokeWidth={1.8} aria-hidden="true" />
                      )}
                      <span>{actionNotice === "annotate" ? "已加入批注" : "加入批注"}</span>
                    </button>
                  )}
                  {onProposeMemory && Boolean(cwd) && (
                    <button
                      type="button"
                      data-testid="aside-propose-memory"
                      onClick={() => runFormalizeAction("memory")}
                      title="提议为项目记忆待确认候选（附带来源与版本，经确认后才生效）"
                      aria-label="提议记忆"
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                    >
                      {actionNotice === "memory" ? (
                        <Check size={12} strokeWidth={2} aria-hidden="true" />
                      ) : (
                        <BookmarkPlus size={12} strokeWidth={1.8} aria-hidden="true" />
                      )}
                      <span>{actionNotice === "memory" ? "已提议记忆" : "提议记忆"}</span>
                    </button>
                  )}
                  {onPromoteToMain && (
                    <button
                      type="button"
                      data-testid="aside-promote-thread"
                      onClick={() => runFormalizeAction("promote")}
                      title="升级为新的正式会话标签（预填带溯源抬头的起手草稿，不自动发送，保留原侧聊记录）"
                      aria-label="独立继续"
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                    >
                      <ArrowUpRight size={12} strokeWidth={1.8} aria-hidden="true" />
                      <span>独立继续</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {busy && (
              <div className="space-y-2.5">
                <div className="ml-auto w-fit max-w-[88%] ccode-well rounded-2xl px-3.5 py-2 text-sm leading-6 text-l1">
                  <p className="whitespace-pre-wrap break-words">{activeThread.pendingQuestion}</p>
                </div>
                <div className="flex items-center gap-2 py-0.5 text-xs text-l3">
                  <MesaStatusLead
                    text={liveText ? "正在回答…" : liveStep || "正在看这段对话…"}
                    motion={liveText ? "write" : liveStep ? "read" : "thinking"}
                    sweep
                  />
                  {elapsed >= 3 && (
                    <span className="shrink-0 tabular-nums text-micro text-l4">{elapsed} 秒</span>
                  )}
                </div>
                {liveText && (
                  <div className="min-w-0 text-sm leading-relaxed text-l2" data-testid="aside-live-text">
                    <ChatMarkdown text={liveText} cwd={cwd} suppressMentionedMedia />
                  </div>
                )}
              </div>
            )}

            {activeThread.error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-err-text/40 px-3 py-2 text-xs text-err-text"
              >
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                  {activeThread.error.message}
                </span>
                {activeThread.error.retryQuestion && (
                  <button
                    type="button"
                    onClick={() => onAsk(activeThread.error!.retryQuestion!)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-field px-2 py-0.5 text-micro text-l1 hover:bg-hover"
                  >
                    <RotateCcw size={11} strokeWidth={1.8} aria-hidden="true" />
                    <span>重试</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 底部输入盒：与左侧 ChatComposer 同款单行圆角结构（48px 单行高度、pb-2 pt-2.5 边距） */}
      <div className="shrink-0 bg-chat-canvas px-3 pb-2 pt-2.5">
        <div className="ccode-composer-box rounded-xl border border-composer-edge bg-composer transition-colors focus-within:border-l4">
          <div className="flex items-end gap-1.5 px-2 py-1.5">
            <textarea
              ref={inputRef}
              rows={1}
              value={draft}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
              onCompositionStart={imeRef.current.onCompositionStart}
              onCompositionEnd={imeRef.current.onCompositionEnd}
              onKeyDown={(e) => {
                if (imeRef.current.blocksKey(e)) {
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  onCollapse();
                  return;
                }
                if (composerEnterAction(e, sendKey, false)) {
                  e.preventDefault();
                  submitDraft();
                }
              }}
              placeholder={
                activeThread.turns.length === 0
                  ? "随口问一句，不打断主对话"
                  : "接着追问，仍不进主对话"
              }
              className="ccode-composer-text block max-h-[8.25rem] min-w-0 flex-1 resize-none bg-transparent px-1.5 pb-[6.5px] pt-[3.5px] text-sm leading-6 text-l1 caret-l1 outline-none placeholder:text-l3 disabled:opacity-50"
            />
            <div className="flex h-[34px] shrink-0 items-center">
              <button
                type="button"
                disabled={!busy && !draft.trim()}
                onClick={busy ? handleStop : submitDraft}
                data-state={busy ? "stop" : draft.trim() ? "ready" : "empty"}
                title={
                  busy
                    ? "停止这次提问（原问题放回输入框）"
                    : `发送侧边提问（${sendKeyHint(sendKey)} · Esc 收起）`
                }
                aria-label={busy ? "停止侧边提问" : "发送侧边提问"}
                className="ccode-send-block"
              >
                <ArrowUp size={13} strokeWidth={2.4} aria-hidden="true" className="ccode-send-arrow" />
                <Square size={8} strokeWidth={0} fill="currentColor" aria-hidden="true" className="ccode-send-stop" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 底部 32px 状态栏：与左侧 TerminalStatusBar（h-8）像素级齐平——左上下文开关与只读方式，右侧边栏独立模型选择器 */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 bg-chat-canvas px-2.5 text-micro select-none">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="aside-context-toggle"
            aria-pressed={includeParentContext}
            onClick={onToggleContext}
            disabled={activeThread?.source?.kind === "review-excerpt"}
            aria-label={activeThread?.source?.kind === "review-excerpt" ? "段落反馈仅用选段与显式粘贴的资料" : "切换侧聊上下文"}
            title={
              includeParentContext
                ? "当前会附带主对话上下文一起回答。点击切为「仅侧聊」，不读主对话、更省额度且不串话题"
                : "当前为「仅侧聊」独立快问，不附带主对话上下文（更省额度）。点击恢复附带主对话"
            }
            className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-micro transition-colors ${
              includeParentContext
                ? "text-l3 hover:bg-hover hover:text-l1"
                : "bg-seg-sel text-l2 hover:text-l1"
            }`}
          >
            {includeParentContext ? (
              <Link2 size={11.5} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <Unlink2 size={11.5} strokeWidth={1.8} aria-hidden="true" />
            )}
            <span>{activeThread?.source?.kind === "review-excerpt" ? "段落只读反馈" : includeParentContext ? "带主对话" : "仅侧聊"}</span>
          </button>
          <span className="min-w-0 truncate text-l4" title={leftStatusTitle}>
            {leftStatusLabel}
          </span>
        </div>
        <AsideModelPicker
          agentId={agentId}
          groups={modelGroups}
          override={modelOverride}
          lastResponder={
            latestTurn
              ? {
                  agent: latestTurn.responderAgent,
                  profile: latestTurn.responderProfile,
                  model: latestTurn.responderModel ?? null,
                }
              : null
          }
          onPick={onPickModel}
        />
      </div>
    </aside>
  );
}
