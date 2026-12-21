import assert from "node:assert/strict";
import test from "node:test";
import {
  assembleSpeechTranscript,
  cleanDictatedTranscript,
  mergeDictatedSegment,
  voiceErrorMessage,
} from "../src/voice-dictation.ts";

test("cleanDictatedTranscript 去掉中英文口头垫词与结巴重复，保留技术术语", () => {
  assert.equal(
    cleanDictatedTranscript("嗯，那个，帮我帮我改一下 src/App.tsx 里的，呃，登录逻辑"),
    "帮我改一下 src/App.tsx 里的，登录逻辑",
  );
  assert.equal(
    cleanDictatedTranscript("就是说，然后然后把 timeout 改成 30 秒。。"),
    "然后把 timeout 改成 30 秒。",
  );
  assert.equal(
    cleanDictatedTranscript("Um, please check the API endpoint"),
    "please check the API endpoint",
  );
  assert.equal(
    cleanDictatedTranscript("查看那个文件里的函数"),
    "查看那个文件里的函数",
  );
});

test("mergeDictatedSegment 自然拼接中英文片段", () => {
  assert.equal(mergeDictatedSegment("", "你好世界"), "你好世界");
  assert.equal(mergeDictatedSegment("请检查", "日志输出"), "请检查日志输出");
  assert.equal(mergeDictatedSegment("check", "API"), "check API");
  assert.equal(mergeDictatedSegment("hello ", "world"), "hello world");
});

test("voiceErrorMessage 给出直白提示与平台系统听写指引", () => {
  assert.match(voiceErrorMessage("not-allowed", true), /麦克风/);
  assert.match(voiceErrorMessage("not-allowed", true), /Fn/);
  assert.match(voiceErrorMessage("audio-capture", false), /Win \+ H/);
  assert.match(voiceErrorMessage("network", false), /本地语音识别/);
  assert.doesNotMatch(voiceErrorMessage("network", false), /暂时连接不上/);
  assert.match(voiceErrorMessage("network", true), /暂时连接不上/);
});

test("assembleSpeechTranscript 消除 WKWebView 累计覆写与首尾重叠重复", () => {
  // 标准分段（Chromium / WebView2）
  assert.equal(
    assembleSpeechTranscript([
      { isFinal: true, length: 1, 0: { transcript: "帮我检查" } },
      { isFinal: false, length: 1, 0: { transcript: "一下报错日志" } },
    ]),
    "帮我检查一下报错日志",
  );
  // WKWebView 累计重发
  assert.equal(
    assembleSpeechTranscript([
      { isFinal: true, length: 1, 0: { transcript: "帮我检查" } },
      { isFinal: true, length: 1, 0: { transcript: "帮我检查一下" } },
      { isFinal: false, length: 1, 0: { transcript: "帮我检查一下登录接口" } },
    ]),
    "帮我检查一下登录接口",
  );
  // 末尾标点被 WKWebView 改写后再重发整句
  assert.equal(
    assembleSpeechTranscript([
      { isFinal: true, length: 1, 0: { transcript: "帮我检查一下。" } },
      { isFinal: false, length: 1, 0: { transcript: "帮我检查一下登录接口" } },
    ]),
    "帮我检查一下登录接口",
  );
  // 局部重叠
  assert.equal(
    assembleSpeechTranscript([
      { isFinal: true, length: 1, 0: { transcript: "看一下这个文件" } },
      { isFinal: false, length: 1, 0: { transcript: "这个文件的改动" } },
    ]),
    "看一下这个文件的改动",
  );
});
