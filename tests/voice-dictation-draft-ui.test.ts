/**
 * 语音听写不覆盖草稿（项目连续性第一轮 4.2）：真实挂载 useTeamComposerVoice，
 * 本地离线识别与系统听写两条路都验证：识别期间键入、取消、换收件人、直接发送、卸载、连续两次录音，不丢字、不串稿、发送后不回填。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      import { createElement as h, act, useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { useTeamComposerVoice } from './src/components/useVoiceDictation';
      export { h, act, createRoot };
      // 与两处真实输入框同构：valueRef 只在渲染时更新，换收件人 / 发送由宿主调用 stopDictation(true)
      export function Host({ api, draftKey }) {
        const [value, setValue] = useState('');
        const [error, setError] = useState(null);
        const valueRef = useRef(value);
        valueRef.current = value;
        const inputRef = useRef(null);
        const voice = useTeamComposerVoice({ valueRef, setValue, onError: setError, inputRef, draftKey });
        Object.assign(api, { value, error, setValue, voice });
        return h('textarea', { ref: inputRef, value, onChange: () => {} });
      }
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  external: ["react", "react-dom/client", "react/jsx-runtime"],
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
});

type Deferred = { resolve: (v: string) => void; reject: (e: unknown) => void };
type Api = {
  value: string;
  error: string | null;
  setValue: (v: string) => void;
  voice: { dictating: boolean; toggleDictation: () => Promise<void>; stopDictation: (discard?: boolean) => void };
};

async function withHost(
  backend: "local" | "web",
  run: (ctx: {
    api: Api;
    act: (fn: () => unknown) => Promise<void>;
    type: (text: string) => Promise<void>;
    record: () => Promise<void>;
    transcribes: Deferred[];
    recs: any[];
    stoppedTracks: () => number;
    rekey: (key: string) => Promise<void>;
    unmount: () => Promise<void>;
  }) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const transcribes: Deferred[] = [];
  const recs: any[] = [];
  let stopped = 0;
  class FakeAudioContext {
    sampleRate = 16_000;
    destination = {};
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createScriptProcessor() {
      const p: any = { connect() {}, disconnect() {}, onaudioprocess: null };
      // 一次给足 0.5 秒，避免落进「录音太短」
      queueMicrotask(() => p.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(8_000) } }));
      return p;
    }
    async close() {}
  }
  class FakeRecognition {
    onresult: any = null;
    onerror: any = null;
    onend: any = null;
    constructor() {
      recs.push(this);
    }
    start() {}
    stop() {}
    abort() {}
    say(text: string) {
      this.onresult?.({ resultIndex: 0, results: [{ isFinal: false, length: 1, 0: { transcript: text } }] });
    }
  }
  Object.defineProperty(dom.window.navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => void stopped++ }] }) },
  });
  if (backend === "web") {
    Object.defineProperty(dom.window.navigator, "platform", { configurable: true, value: "MacIntel" });
    Object.defineProperty(dom.window.navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Macintosh)" });
    (dom.window as any).webkitSpeechRecognition = FakeRecognition;
  }
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    AudioContext: FakeAudioContext,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  let cb = 1;
  Object.assign(dom.window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      transformCallback: () => cb++,
      invoke: (cmd: string) => {
        if (cmd === "local_speech_status") return Promise.resolve({ ready: backend === "local" });
        if (cmd === "local_speech_transcribe") {
          return new Promise<string>((resolve, reject) => transcribes.push({ resolve, reject }));
        }
        return Promise.resolve(null);
      },
    },
  });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { h, act: rawAct, createRoot, Host } = mod.exports;
  const act = async (fn: () => unknown) => {
    await rawAct(async () => {
      await fn();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
  };
  const api = {} as Api;
  const root = createRoot(dom.window.document.getElementById("root")!);
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    mounted = false;
    await act(() => root.unmount());
  };
  try {
    await act(() => root.render(h(Host, { api, draftKey: "session:a" })));
    await run({
      api,
      act,
      type: (text) => act(() => api.setValue(text)),
      record: () => act(() => api.voice.toggleDictation()),
      transcribes,
      recs,
      stoppedTracks: () => stopped,
      rekey: (key) => act(() => root.render(h(Host, { api, draftKey: key }))),
      unmount,
    });
  } finally {
    await unmount();
    dom.window.close();
    for (const [key, desc] of restore) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

test("本地识别：识别期间键入的字保留，识别文字接在当前内容后面", async () => {
  await withHost("local", async ({ api, act, type, record, transcribes }) => {
    await type("原草稿");
    await record();
    assert.equal(api.voice.dictating, true);
    await type("原草稿，录音时补的字");
    await act(() => api.voice.stopDictation());
    assert.equal(transcribes.length, 1);
    await type("原草稿，录音时补的字，识别时又补的字。");
    await act(() => transcribes[0]!.resolve("语音内容"));
    assert.equal(api.value, "原草稿，录音时补的字，识别时又补的字。语音内容");
    assert.equal(api.voice.dictating, false);
  });
});

test("本地识别：发送、取消、换收件人后，迟到的结果与报错都丢弃", async () => {
  await withHost("local", async ({ api, act, type, record, transcribes, rekey }) => {
    // 直接发送：宿主清空输入框并丢弃本次录音
    await type("要发送的话");
    await record();
    await act(() => api.voice.stopDictation());
    await act(() => {
      api.voice.stopDictation(true);
      api.setValue("");
    });
    await act(() => transcribes[0]!.resolve("迟到文字"));
    assert.equal(api.value, "", "发送后输入框不得重新出现旧文字");

    // 识别中再按一次停止 = 取消
    await record();
    await act(() => api.voice.stopDictation());
    await act(() => api.voice.stopDictation());
    assert.equal(api.voice.dictating, false);
    await act(() => transcribes[1]!.resolve("取消后的文字"));
    assert.equal(api.value, "");

    // 换收件人：即使宿主漏调 stopDictation，草稿标识不一致也不落笔
    await record();
    await act(() => api.voice.stopDictation());
    await rekey("session:b");
    await type("乙的草稿");
    await act(() => transcribes[2]!.reject("识别失败"));
    assert.equal(api.value, "乙的草稿");
    assert.equal(api.error, null, "上一位收件人的识别报错不得显示到新草稿");
    assert.equal(api.voice.dictating, false);
  });
});

test("本地识别：连续两次录音互不覆盖，取消后的旧结果不打断新录音", async () => {
  await withHost("local", async ({ api, act, record, transcribes }) => {
    await record();
    await act(() => api.voice.stopDictation());
    await act(() => transcribes[0]!.resolve("第一段。"));
    await record();
    await act(() => api.voice.stopDictation());
    await act(() => transcribes[1]!.resolve("第二段"));
    assert.equal(api.value, "第一段。第二段");

    await record();
    await act(() => api.voice.stopDictation());
    await act(() => api.voice.stopDictation(true));
    await record();
    assert.equal(api.voice.dictating, true);
    await act(() => transcribes[2]!.resolve("作废段"));
    assert.equal(api.voice.dictating, true, "旧请求收尾不得关掉新录音的状态");
    await act(() => api.voice.stopDictation());
    await act(() => transcribes[3]!.resolve("第四段"));
    assert.equal(api.value, "第一段。第二段第四段");
  });
});

test("本地识别：卸载后释放麦克风，结果不再落笔", async () => {
  await withHost("local", async ({ api, act, record, transcribes, stoppedTracks, unmount }) => {
    await record();
    await unmount();
    assert.equal(stoppedTracks(), 1);
    assert.equal(transcribes.length, 0);
    assert.equal(api.value, "");
    void act;
  });
});

test("系统听写：听写期间键入的字保留，后续识别与收尾整理都不覆盖", async () => {
  await withHost("web", async ({ api, act, type, record, recs }) => {
    await type("原草稿。");
    await record();
    await act(() => recs[0].say("你好"));
    assert.equal(api.value, "原草稿。你好");
    await type("原草稿。你好（手动补充）");
    await act(() => recs[0].say("你好世界"));
    assert.ok(api.value.includes("（手动补充）") && api.value.includes("你好世界"), api.value);
    // 停止之后系统才补来的最后几个字也要保留
    await act(() => api.voice.stopDictation());
    await act(() => recs[0].say("你好世界再见"));
    await act(() => recs[0].onend?.());
    assert.ok(api.value.startsWith("原草稿。") && api.value.includes("你好世界再见"), api.value);
    assert.ok(api.value.includes("（手动补充）"), api.value);
  });
});

test("系统听写：同一拍内连续两次结果不重复拼接", async () => {
  await withHost("web", async ({ api, act, type, record, recs }) => {
    await type("前文");
    await record();
    await act(() => {
      recs[0].say("甲");
      recs[0].say("甲乙");
    });
    assert.equal(api.value, "前文甲乙");
  });
});

test("系统听写：发送或换收件人后迟到的结果不回填，旧会话收尾不影响新听写", async () => {
  await withHost("web", async ({ api, act, record, recs }) => {
    await record();
    await act(() => recs[0].say("旧文字"));
    await act(() => {
      api.voice.stopDictation(true);
      api.setValue("");
    });
    await act(() => recs[0].say("旧文字补长"));
    assert.equal(api.value, "");
    await record();
    await act(() => recs[0].onend?.());
    assert.equal(api.voice.dictating, true);
    await act(() => recs[1].say("新文字"));
    assert.equal(api.value, "新文字");
  });
});

test("主输入框与项目助手面板共用同一套听写并传入草稿标识，发送时一律作废在途听写", () => {
  const composer = readFileSync(new URL("../src/components/ChatComposer.tsx", import.meta.url), "utf8");
  const panel = readFileSync(new URL("../src/components/ProjectAssistantPanel.tsx", import.meta.url), "utf8");
  for (const [name, src] of [["ChatComposer", composer], ["ProjectAssistantPanel", panel]] as const) {
    const call = src.slice(src.indexOf("useTeamComposerVoice({"));
    assert.match(call.slice(0, call.indexOf("});")), /draftKey/, `${name} 必须把草稿标识传给听写`);
    assert.doesNotMatch(src, /if \((?:voice\.)?dictating\) (?:voice\.)?stopDictation\(true\)/, `${name} 启动麦克风的空档也要能作废`);
  }
});
