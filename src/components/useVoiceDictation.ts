import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_MAC } from "../hotkeys";
import {
  LOCAL_SPEECH_MAX_SECONDS,
  chooseVoiceBackend,
  encodeWav16kMono,
  mergeFloat32Chunks,
  uint8ToBase64,
  type LocalSpeechStatusDto,
} from "../local-speech";
import { applyDictationTerms, parseDictationTerms } from "../dictation-dictionary";
import { useAppStore } from "../store";
import { openSystemPermissionGuide } from "./SystemPermissionDialog";
import {
  applyLiveDictation,
  assembleSpeechTranscript,
  cleanDictatedTranscript,
  getSpeechRecognitionCtor,
  mergeDictatedSegment,
  startDictationAnchor,
  voiceErrorMessage,
  type DictationAnchor,
  type SpeechRecognitionLike,
} from "../voice-dictation";

/** 一次录音的身份：请求号被作废、或输入框已换成别的草稿，迟到结果就不落笔 */
interface DictationRequest {
  id: number;
  draftKey: string | null;
}

interface LocalRecSession {
  req: DictationRequest;
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  chunks: Float32Array[];
  sampleRate: number;
  limitTimer: number;
}

interface WebRecSession {
  req: DictationRequest;
  rec: SpeechRecognitionLike;
  anchor: DictationAnchor;
  /** 已写入但宿主还没重渲染时，`valueRef` 仍是旧值，此时以这里为准 */
  pending: string | null;
  stopping: boolean;
}

/** 按听写词典改写识别结果；每次现取设置，改了词典不用重开对话 */
const withTerms = (text: string) =>
  applyDictationTerms(text, parseDictationTerms(useAppStore.getState().settings?.dictationTerms));

/**
 * 语音口述输入 hook（主聊天层、项目群/项目助手、负责人私聊共用）：
 * - 已下载本地 `SenseVoice-Small` 模型时，优先走本地离线 PCM 录音 + `local_speech_transcribe`；
 * - 未下载时 macOS 沿用系统 `webkitSpeechRecognition`，Windows/Linux 引导前往设置下载（并提示 `Win + H`）；
 * - 识别文字一律写进**当前**草稿：识别期间键入的字保留；取消、发送、换收件人、卸载（`stopDictation(true)` 或 `draftKey` 变化）后迟到结果丢弃。
 */
export function useTeamComposerVoice({
  valueRef,
  setValue,
  disabled,
  onError,
  inputRef,
  draftKey = null,
}: {
  valueRef: RefObject<string>;
  setValue: Dispatch<SetStateAction<string>>;
  disabled?: boolean;
  onError?: (msg: string | null) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** 当前草稿标识（对话 / 收件人）；同一份草稿改名时由宿主调 `retargetDictation` */
  draftKey?: string | null;
}) {
  const [dictating, setDictating] = useState(false);
  const webRecRef = useRef<WebRecSession | null>(null);
  const localRecRef = useRef<LocalRecSession | null>(null);
  /** 启动麦克风 / 识别中的那次请求；不为空时不接受新的录音 */
  const busyReqRef = useRef<DictationRequest | null>(null);
  const reqSeqRef = useRef(0);
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  if (webRecRef.current?.pending === valueRef.current) webRecRef.current.pending = null;

  function isLive(req: DictationRequest): boolean {
    return req.id === reqSeqRef.current && req.draftKey === draftKeyRef.current;
  }

  function newRequest(): DictationRequest {
    return { id: ++reqSeqRef.current, draftKey: draftKeyRef.current };
  }

  /** 收尾只归本次请求：旧请求迟到时不得关掉新录音的状态 */
  function settle(req: DictationRequest) {
    if (busyReqRef.current === req) busyReqRef.current = null;
    if (req.id === reqSeqRef.current) setDictating(false);
  }

  function writeWebTranscript(session: WebRecSession, live: string, finalize: boolean) {
    if (!isLive(session.req) || !live.trim()) return;
    const current = session.pending ?? valueRef.current ?? "";
    session.anchor = applyLiveDictation(session.anchor, current, live, finalize);
    session.pending = session.anchor.written;
    setValue(session.anchor.written);
  }

  function releaseLocalSession(session: LocalRecSession) {
    window.clearTimeout(session.limitTimer);
    try {
      session.processor.disconnect();
      session.source.disconnect();
      session.stream.getTracks().forEach((t) => t.stop());
      void session.ctx.close();
    } catch {
      // 忽略已释放音轨或上下文
    }
  }

  async function finishLocalDictation(session: LocalRecSession) {
    releaseLocalSession(session);
    const { req } = session;
    const raw = mergeFloat32Chunks(session.chunks);
    if (raw.length < Math.round(session.sampleRate * 0.2)) {
      if (isLive(req)) onError?.("录音时间太短，没有检测到有效语音");
      settle(req);
      return;
    }
    busyReqRef.current = req;
    try {
      const wav = encodeWav16kMono(raw, session.sampleRate);
      const text = await invoke<string>("local_speech_transcribe", {
        wavBase64: uint8ToBase64(wav),
      });
      if (!isLive(req)) return;
      const cleaned = withTerms(cleanDictatedTranscript(text) || text.trim());
      if (cleaned) {
        setValue((current) => mergeDictatedSegment(current, cleaned));
        onError?.(null);
      } else {
        onError?.("没有听到说话声，请重试");
      }
    } catch (e) {
      if (isLive(req)) onError?.(String(e));
    } finally {
      settle(req);
    }
  }

  /** 作废在途录音与识别，并释放麦克风；已经显示在输入框里的文字不动 */
  function discardDictation() {
    reqSeqRef.current += 1;
    busyReqRef.current = null;
    const local = localRecRef.current;
    localRecRef.current = null;
    if (local) releaseLocalSession(local);
    const web = webRecRef.current;
    webRecRef.current = null;
    if (web) {
      try {
        if (web.rec.abort) web.rec.abort();
        else web.rec.stop();
      } catch {
        // 忽略已停止异常
      }
    }
  }

  /** 结束说话并落笔；`discardUpdate`（发送 / 换收件人）或识别中再停一次（取消）则丢弃 */
  function stopDictation(discardUpdate = false) {
    if (discardUpdate) {
      discardDictation();
      setDictating(false);
      return;
    }
    const local = localRecRef.current;
    if (local) {
      localRecRef.current = null;
      void finishLocalDictation(local);
      return;
    }
    const web = webRecRef.current;
    if (web && !web.stopping) {
      // 会话留到 onend：停止后系统才补来的最后几个字仍写进当前草稿
      web.stopping = true;
      try {
        web.rec.stop();
      } catch {
        // 忽略已停止异常
      }
      writeWebTranscript(web, web.anchor.live, true);
      setDictating(false);
      return;
    }
    if (busyReqRef.current) discardDictation();
    setDictating(false);
  }

  /** 同一份草稿换了标识（如标签页锁定到会话）：在途听写跟着走，不当成换收件人 */
  function retargetDictation(nextKey: string | null) {
    for (const req of [busyReqRef.current, localRecRef.current?.req, webRecRef.current?.req]) {
      if (req && req.id === reqSeqRef.current) req.draftKey = nextKey;
    }
  }

  const discardRef = useRef(discardDictation);
  discardRef.current = discardDictation;
  useEffect(() => () => discardRef.current(), []);

  async function startLocalRecording(req: DictationRequest) {
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
      onError?.("当前窗口不支持麦克风录音，也可直接按 Win + H 使用系统听写");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (!isLive(req)) return;
      onError?.(null);
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("not-allowed", IS_MAC),
        onRetry: () => void toggleDictation(),
      });
      return;
    }
    if (!isLive(req)) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const chunks: Float32Array[] = [];
    processor.onaudioprocess = (ev) => {
      chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
    };
    source.connect(processor);
    processor.connect(ctx.destination);
    const limitTimer = window.setTimeout(() => {
      if (localRecRef.current?.limitTimer === limitTimer) stopDictation(false);
    }, LOCAL_SPEECH_MAX_SECONDS * 1000);
    localRecRef.current = { req, stream, ctx, source, processor, chunks, sampleRate: ctx.sampleRate, limitTimer };
    setDictating(true);
    inputRef.current?.focus();
  }

  function startWebSpeech(
    Ctor: NonNullable<ReturnType<typeof getSpeechRecognitionCtor>>,
    req: DictationRequest,
  ) {
    onError?.(null);
    try {
      const rec = new Ctor();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = true;
      const session: WebRecSession = {
        req,
        rec,
        anchor: startDictationAnchor(valueRef.current ?? ""),
        pending: null,
        stopping: false,
      };
      const finish = () => {
        if (webRecRef.current !== session) return false;
        writeWebTranscript(session, session.anchor.live, true);
        webRecRef.current = null;
        settle(req);
        return true;
      };
      rec.onresult = (event) => {
        if (webRecRef.current !== session) return;
        writeWebTranscript(session, withTerms(assembleSpeechTranscript(event.results)), session.stopping);
      };
      rec.onerror = (ev) => {
        if (!finish()) return;
        if (ev?.error === "aborted") return;
        const msg = voiceErrorMessage(ev?.error, IS_MAC);
        if (ev?.error === "not-allowed" || ev?.error === "service-not-allowed") {
          onError?.(null);
          openSystemPermissionGuide(
            ev.error === "service-not-allowed" && IS_MAC ? "speech" : "microphone",
            { detail: msg, onRetry: () => void toggleDictation() },
          );
        } else {
          onError?.(msg);
        }
      };
      rec.onend = () => void finish();
      webRecRef.current = session;
      setDictating(true);
      inputRef.current?.focus();
      rec.start();
    } catch {
      webRecRef.current = null;
      setDictating(false);
      onError?.(null);
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("unsupported", IS_MAC),
        onRetry: () => void toggleDictation(),
      });
    }
  }

  async function toggleDictation() {
    if (disabled || busyReqRef.current) return;
    if (dictating) {
      stopDictation();
      return;
    }
    onError?.(null);
    const req = newRequest();
    // 上一段系统听写若还在等 onend，先收尾，避免两段会话争同一份草稿
    webRecRef.current = null;
    busyReqRef.current = req;
    try {
      await startDictation(req);
    } finally {
      if (busyReqRef.current === req) busyReqRef.current = null;
    }
  }

  async function startDictation(req: DictationRequest) {
    const status = await invoke<LocalSpeechStatusDto>("local_speech_status").catch(() => null);
    if (!isLive(req)) return;
    const Ctor = getSpeechRecognitionCtor();
    const backend = chooseVoiceBackend(status, Boolean(Ctor), IS_MAC);
    if (backend === "local") {
      await startLocalRecording(req);
      return;
    }
    if (backend === "web" && Ctor) {
      startWebSpeech(Ctor, req);
      return;
    }
    const st = useAppStore.getState();
    onError?.(
      IS_MAC
        ? "当前窗口未开放系统听写，请到「设置 → 通用 → 本地语音识别」下载离线模型"
        : "Windows 版需先在「设置 → 通用 → 本地语音识别」下载离线模型（或直接按 Win + H 使用系统听写）",
    );
    st.setSettingsSectionReq("startup:local-speech");
    st.setPage("settings");
  }

  return { dictating, toggleDictation, stopDictation, retargetDictation };
}
