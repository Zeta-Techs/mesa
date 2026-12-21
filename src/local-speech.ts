/**
 * 本地离线语音识别纯逻辑（配 tests/local-speech.test.ts）：
 * - 对接 Rust `local_speech` 命令（按需下载共享 `sherpa-onnx` 运行时 + 两档模型自选）；
 * - 纯 TypeScript 将 `AudioContext` 采样的 Float32 PCM 重采样并编码为 16kHz 单声道 16-bit WAV；
 * - 决定每次点麦克风时走本地模型、macOS 原生 Web Speech，还是引导下载模型。
 */

export const LOCAL_SPEECH_TARGET_RATE = 16_000;
export const LOCAL_SPEECH_PROGRESS_EVENT = "local-speech-progress";
/** 单次本地录音保护上限（秒），避免忘关麦克风占满内存 */
export const LOCAL_SPEECH_MAX_SECONDS = 120;

export interface LocalSpeechProgressDto {
  modelId: string;
  phase: string;
  message: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface LocalSpeechModelDto {
  id: string;
  tier: string;
  label: string;
  summary: string;
  bytes: number;
  needsBytes: number;
  installed: boolean;
  installedBytes: number;
  recommended: boolean;
}

export interface LocalSpeechStatusDto {
  supported: boolean;
  ready: boolean;
  runtimeReady: boolean;
  modelReady: boolean;
  activeModelId: string;
  language: string;
  modelLabel: string;
  runtimeVersion: string;
  runtimeBytes: number;
  downloadBytes: number;
  installedBytes: number;
  installDir: string;
  downloading: boolean;
  downloadingModelId: string | null;
  progress: LocalSpeechProgressDto | null;
  lastError: string | null;
  models: LocalSpeechModelDto[];
}

export const SPEECH_LANGUAGE_OPTIONS = [
  { id: "auto", label: "自动检测" },
  { id: "zh", label: "中文" },
  { id: "en", label: "English" },
  { id: "ja", label: "日本語" },
  { id: "ko", label: "한국어" },
  { id: "yue", label: "粤语" },
] as const;

export type VoiceBackendChoice = "local" | "web" | "need-download";

/** 若已下载本地模型则优先走本地离线识别（中英混说最准、隐私不出本机）；否则 macOS 沿用系统听写，Windows/Linux 引导下载。 */
export function chooseVoiceBackend(
  status: Pick<LocalSpeechStatusDto, "ready"> | null | undefined,
  hasWebSpeech: boolean,
  isMac: boolean,
): VoiceBackendChoice {
  if (status?.ready) return "local";
  if (isMac && hasWebSpeech) return "web";
  return "need-download";
}

export function formatBytesMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

/** 合并多块 Float32 PCM 采样 */
export function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** 线性插值重采样到目标采样率（单声道 Float32） */
export function resampleTo16k(samples: Float32Array, sourceRate: number): Float32Array {
  if (samples.length === 0 || !Number.isFinite(sourceRate) || sourceRate <= 0) {
    return new Float32Array(0);
  }
  if (Math.abs(sourceRate - LOCAL_SPEECH_TARGET_RATE) < 1) {
    return samples;
  }
  const ratio = sourceRate / LOCAL_SPEECH_TARGET_RATE;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  const lastIdx = samples.length - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.min(lastIdx, Math.floor(pos));
    const i1 = Math.min(lastIdx, i0 + 1);
    const frac = pos - i0;
    out[i] = samples[i0]! + (samples[i1]! - samples[i0]!) * frac;
  }
  return out;
}

/** 编码为标准 44 字节头 + 16kHz 单声道 16-bit PCM WAV */
export function encodeWav16kMono(samples: Float32Array, sourceRate: number): Uint8Array {
  const mono16k = resampleTo16k(samples, sourceRate);
  const dataLen = mono16k.length * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buf);
  const writeAscii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, LOCAL_SPEECH_TARGET_RATE, true);
  view.setUint32(28, LOCAL_SPEECH_TARGET_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataLen, true);

  let pos = 44;
  for (let i = 0; i < mono16k.length; i++) {
    const clamped = Math.max(-1, Math.min(1, mono16k[i]!));
    view.setInt16(pos, clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767), true);
    pos += 2;
  }
  return new Uint8Array(buf);
}

/** 分块转 base64，避免大缓冲区展开参数栈溢出 */
export function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}
