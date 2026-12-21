import assert from "node:assert/strict";
import test from "node:test";
import {
  LOCAL_SPEECH_TARGET_RATE,
  SPEECH_LANGUAGE_OPTIONS,
  chooseVoiceBackend,
  encodeWav16kMono,
  formatBytesMb,
  mergeFloat32Chunks,
  resampleTo16k,
  uint8ToBase64,
} from "../src/local-speech.ts";

test("SPEECH_LANGUAGE_OPTIONS 覆盖默认 auto 与五种常用语言", () => {
  const ids = SPEECH_LANGUAGE_OPTIONS.map((o) => o.id);
  assert.deepEqual(ids, ["auto", "zh", "en", "ja", "ko", "yue"]);
});

test("chooseVoiceBackend：本地模型优先，未下载时 macOS 回落系统听写，Windows/Linux 引导下载", () => {
  assert.equal(chooseVoiceBackend({ ready: true }, true, true), "local");
  assert.equal(chooseVoiceBackend({ ready: true }, false, false), "local");
  assert.equal(chooseVoiceBackend({ ready: false }, true, true), "web");
  assert.equal(chooseVoiceBackend(null, true, false), "need-download");
  assert.equal(chooseVoiceBackend({ ready: false }, false, true), "need-download");
});

test("formatBytesMb 与 mergeFloat32Chunks 边界处理", () => {
  assert.equal(formatBytesMb(0), "0 MB");
  assert.equal(formatBytesMb(5.5 * 1024 * 1024), "5.5 MB");
  assert.equal(formatBytesMb(257 * 1024 * 1024), "257 MB");
  const merged = mergeFloat32Chunks([new Float32Array([0.1, 0.2]), new Float32Array([0.3])]);
  assert.equal(merged.length, 3);
  assert.ok(Math.abs(merged[2]! - 0.3) < 1e-6);
});

test("resampleTo16k 与 encodeWav16kMono 输出合法 16kHz 单声道 16-bit PCM WAV", () => {
  const src = new Float32Array(48_000);
  for (let i = 0; i < src.length; i++) {
    src[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000);
  }
  const rs = resampleTo16k(src, 48_000);
  assert.equal(rs.length, LOCAL_SPEECH_TARGET_RATE);

  const wav = encodeWav16kMono(src, 48_000);
  assert.equal(wav.length, 44 + LOCAL_SPEECH_TARGET_RATE * 2);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (o: number, n: number) =>
    String.fromCharCode(...wav.subarray(o, o + n));
  assert.equal(ascii(0, 4), "RIFF");
  assert.equal(ascii(8, 4), "WAVE");
  assert.equal(ascii(12, 4), "fmt ");
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16_000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(ascii(36, 4), "data");
  assert.equal(view.getUint32(40, true), LOCAL_SPEECH_TARGET_RATE * 2);

  // 裁剪越界幅值不溢出
  const clipped = encodeWav16kMono(new Float32Array([2.5, -2.5]), 16_000);
  const cv = new DataView(clipped.buffer, clipped.byteOffset, clipped.byteLength);
  assert.equal(cv.getInt16(44, true), 32767);
  assert.equal(cv.getInt16(46, true), -32768);
});

test("uint8ToBase64 对大缓冲安全无溢出且可逆", () => {
  const sample = new Uint8Array(70_000);
  for (let i = 0; i < sample.length; i++) sample[i] = i % 256;
  const b64 = uint8ToBase64(sample);
  const back = Uint8Array.from(Buffer.from(b64, "base64"));
  assert.deepEqual(back, sample);
});
