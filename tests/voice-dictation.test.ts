import assert from "node:assert/strict";
import test from "node:test";
import {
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
});
