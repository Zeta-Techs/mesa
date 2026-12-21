import { useEffect, useRef, useState, type RefObject } from "react";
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
import { useAppStore } from "../store";
import { openSystemPermissionGuide } from "./SystemPermissionDialog";
import {
  assembleSpeechTranscript,
  cleanDictatedTranscript,
  getSpeechRecognitionCtor,
  mergeDictatedSegment,
  voiceErrorMessage,
  type SpeechRecognitionLike,
} from "../voice-dictation";

interface LocalRecSession {
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  chunks: Float32Array[];
  sampleRate: number;
  limitTimer: number;
}

/**
 * 语音口述输入 hook（主聊天层、项目群/项目助手、负责人私聊共用）：
 * - 已下载本地 `SenseVoice-Small` 模型时，优先走本地离线 PCM 录音 + `local_speech_transcribe`；
 * - 未下载时 macOS 沿用系统 `webkitSpeechRecognition`，Windows/Linux 引导前往设置下载（并提示 `Win + H`）。
 */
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
  const localRecRef = useRef<LocalRecSession | null>(null);
  const transcribingRef = useRef(false);
  const baseRef = useRef("");
  const liveRef = useRef("");

  function finalizeWebDictation() {
    const base = baseRef.current;
    const rawLive = liveRef.current;
    liveRef.current = "";
    if (rawLive.trim()) {
      const cleaned = cleanDictatedTranscript(rawLive) || rawLive.trim();
      setValue(mergeDictatedSegment(base, cleaned));
    }
    setDictating(false);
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

  async function finishLocalDictation(session: LocalRecSession, discard: boolean) {
    releaseLocalSession(session);
    if (discard) {
      setDictating(false);
      return;
    }
    const raw = mergeFloat32Chunks(session.chunks);
    if (raw.length < Math.round(session.sampleRate * 0.2)) {
      setDictating(false);
      onError?.("录音时间太短，没有检测到有效语音");
      return;
    }
    transcribingRef.current = true;
    try {
      const wav = encodeWav16kMono(raw, session.sampleRate);
      const text = await invoke<string>("local_speech_transcribe", {
        wavBase64: uint8ToBase64(wav),
        language: "auto",
      });
      const cleaned = cleanDictatedTranscript(text) || text.trim();
      if (cleaned) {
        setValue(mergeDictatedSegment(baseRef.current, cleaned));
        onError?.(null);
      } else {
        onError?.("没有听到说话声，请重试");
      }
    } catch (e) {
      onError?.(String(e));
    } finally {
      transcribingRef.current = false;
      setDictating(false);
    }
  }

  function stopDictation(discardUpdate = false) {
    const local = localRecRef.current;
    if (local) {
      localRecRef.current = null;
      void finishLocalDictation(local, discardUpdate);
      return;
    }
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
        finalizeWebDictation();
      }
    } else {
      if (discardUpdate) liveRef.current = "";
      setDictating(false);
    }
  }

  useEffect(
    () => () => {
      const local = localRecRef.current;
      localRecRef.current = null;
      if (local) releaseLocalSession(local);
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

  async function startLocalRecording() {
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
      onError?.("当前窗口不支持麦克风录音，也可直接按 Win + H 使用系统听写");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      onError?.(null);
      openSystemPermissionGuide("microphone", {
        detail: voiceErrorMessage("not-allowed", IS_MAC),
        onRetry: () => void toggleDictation(),
      });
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
    localRecRef.current = { stream, ctx, source, processor, chunks, sampleRate: ctx.sampleRate, limitTimer };
    baseRef.current = valueRef.current ?? "";
    setDictating(true);
    inputRef.current?.focus();
  }

  function startWebSpeech(Ctor: NonNullable<ReturnType<typeof getSpeechRecognitionCtor>>) {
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
        finalizeWebDictation();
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
      rec.onend = () => {
        if (recognitionRef.current === rec) {
          recognitionRef.current = null;
          finalizeWebDictation();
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
        onRetry: () => void toggleDictation(),
      });
    }
  }

  async function toggleDictation() {
    if (disabled || transcribingRef.current) return;
    if (dictating) {
      stopDictation();
      return;
    }
    onError?.(null);
    const status = await invoke<LocalSpeechStatusDto>("local_speech_status").catch(() => null);
    const Ctor = getSpeechRecognitionCtor();
    const backend = chooseVoiceBackend(status, Boolean(Ctor), IS_MAC);
    if (backend === "local") {
      await startLocalRecording();
      return;
    }
    if (backend === "web" && Ctor) {
      startWebSpeech(Ctor);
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

  return { dictating, toggleDictation, stopDictation };
}
