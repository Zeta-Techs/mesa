import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  COMPOSER_DRAFTS_CAP,
  appendOpinionToMainComposerDraft,
  auditDraftProjectIsolation,
  clearComposerDraft,
  clearComposerStash,
  draftKeyFor,
  formatByteSize,
  migrateComposerDraft,
  migrateComposerStash,
  moveProjectMainComposerDraft,
  patchStoredDraftLinkedSessionExcerpt,
  readComposerDraft,
  readComposerStash,
  stashPreviewText,
  writeComposerDraft,
  writeComposerStash,
  type StorageLike,
} from "../src/composer-drafts.ts";
import {
  activateTaskRecipient,
  composerDraftKeyForRecipient,
  composerRecipientScopeKey,
  getScopedComposerRecipient,
  INITIAL_COMPOSER_RECIPIENT_STATE,
  recipientDisplayLabel,
  updateScopedComposerRecipient,
} from "../src/composer-recipient.ts";
import { makeTextAnnotation, useChatAnnotationsStore } from "../src/chat-annotations.ts";
import { buildPreSendContextPreview } from "../src/pre-send-preview.ts";

function memStorage(): StorageLike {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => {
      m.set(k, v);
    },
    removeItem: (k) => {
      m.delete(k);
    },
  };
}

test("draftKeyFor 优先使用 sessionId，其次 tabId", () => {
  assert.equal(draftKeyFor({ sessionId: "s-1", tabId: "t-1" }), "session:s-1");
  assert.equal(draftKeyFor({ sessionId: null, tabId: "t-1" }), "tab:t-1");
  assert.equal(draftKeyFor({ sessionId: "  ", tabId: "" }), null);
});

test("尚未启动的主对话换标签后恢复项目草稿，同名项目彼此隔离", () => {
  const first = { projectPath: "C:/Audit/Study", reuseKey: "project-main:c:/audit/study", isWindows: true, tabId: "t-1" };
  const reopened = { ...first, projectPath: "c:\\AUDIT\\Study", tabId: "t-2" };
  const key = draftKeyFor(first);
  assert.equal(key, "project-main:c:/audit/study");
  assert.equal(draftKeyFor(reopened), key);
  assert.equal(draftKeyFor({ ...reopened, projectPath: "D:/Audit/Study" }), "tab:t-2");
  assert.equal(draftKeyFor({ ...reopened, sessionId: "s-2" }), "session:s-2");
});

test("移动项目登记后将尚未启动的主对话草稿与暂存箱迁到新路径", () => {
  const storage = memStorage();
  const from = "project-main:c:/audit/study";
  const to = "project-main:d:/audit/study";
  const oldRoot = "C:\\Audit\\Study";
  const newRoot = "D:/Audit/Study";
  const draft = {
    projectRoot: oldRoot, text: "未发的研究讨论",
    paths: ["c:\\AUDIT\\Study\\papers\\one.pdf", "C:/Archive/keep.pdf"],
    quote: { filePath: "C:/Audit/Study/manuscript.md", sourceKeys: [], sourceText: "稿件", text: "稿件", range: null },
  };
  writeComposerDraft(from, draft, storage);
  writeComposerStash(from, { ...draft, text: "暂存意见", annotations: [makeTextAnnotation({
    fileName: "manuscript.md", filePath: "C:/Audit/Study/manuscript.md", excerpt: "稿件", comment: "保留批注",
  })] }, storage);

  assert.equal(moveProjectMainComposerDraft("c:/audit/study", newRoot, true, storage), false);
  assert.equal(readComposerDraft(from, storage), null);
  assert.equal(readComposerStash(from, storage), null);
  assert.equal(readComposerDraft(to, storage)?.text, draft.text);
  assert.equal(readComposerDraft(to, storage)?.projectRoot, newRoot);
  assert.deepEqual(readComposerDraft(to, storage)?.paths, ["D:/Audit/Study/papers/one.pdf", "C:/Archive/keep.pdf"]);
  assert.equal(readComposerDraft(to, storage)?.quote?.filePath, "D:/Audit/Study/manuscript.md");
  assert.equal(readComposerStash(to, storage)?.annotations?.[0].filePath, "D:/Audit/Study/manuscript.md");

  writeComposerDraft(from, { ...draft, text: "未移动的另一份草稿" }, storage);
  assert.equal(moveProjectMainComposerDraft(oldRoot, newRoot, true, storage), true);
  assert.equal(readComposerDraft(to, storage)?.text, draft.text);
  assert.equal(readComposerDraft(from, storage)?.text, "未移动的另一份草稿");

  // 目标键存在空壳残余记录时不得误报冲突，仍应正常迁入
  const emptyTarget = "D:/Audit/StudyEmpty";
  const emptyToKey = "project-main:d:/audit/studyempty";
  storage.setItem(
    "mesa.composer.drafts.v1",
    JSON.stringify({
      ...JSON.parse(storage.getItem("mesa.composer.drafts.v1") || "{}"),
      [emptyToKey]: { text: "   ", paths: [], updatedAt: 1 },
    }),
  );
  assert.equal(moveProjectMainComposerDraft(oldRoot, emptyTarget, true, storage), false);
  assert.equal(readComposerDraft(emptyToKey, storage)?.text, "未移动的另一份草稿");
  assert.equal(readComposerDraft(from, storage), null);
});

test("writeComposerDraft / readComposerDraft / clearComposerDraft / migrateComposerDraft 与 LRU 上限", () => {
  const st = memStorage();
  writeComposerDraft("tab:t1", { text: "草稿内容", paths: ["/tmp/a.png"], updatedAt: 100 }, st);
  const got = readComposerDraft("tab:t1", st);
  assert.deepEqual(got, { text: "草稿内容", paths: ["/tmp/a.png"], quote: null, updatedAt: 100 });

  // 迁移到 session 键
  migrateComposerDraft("tab:t1", "session:s1", st);
  assert.equal(readComposerDraft("tab:t1", st), null);
  assert.equal(readComposerDraft("session:s1", st)?.text, "草稿内容");

  // 写入空草稿自动清除
  writeComposerDraft("session:s1", { text: "   ", paths: [], quote: null }, st);
  assert.equal(readComposerDraft("session:s1", st), null);

  // 超出上限按 updatedAt LRU 裁剪
  for (let i = 0; i < COMPOSER_DRAFTS_CAP + 5; i++) {
    writeComposerDraft(`session:s${i}`, { text: `msg-${i}`, paths: [], updatedAt: i + 1 }, st);
  }
  assert.equal(readComposerDraft("session:s0", st), null, "最早的 5 条草稿应被 LRU 淘汰");
  assert.equal(readComposerDraft("session:s4", st), null);
  assert.equal(readComposerDraft("session:s5", st)?.text, "msg-5");
  assert.equal(readComposerDraft(`session:s${COMPOSER_DRAFTS_CAP + 4}`, st)?.text, `msg-${COMPOSER_DRAFTS_CAP + 4}`);

  clearComposerDraft("session:s5", st);
  assert.equal(readComposerDraft("session:s5", st), null);
});

test("formatByteSize 紧凑格式化字节大小", () => {
  assert.equal(formatByteSize(null), null);
  assert.equal(formatByteSize(-1), null);
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(1536), "1.5 KB");
  assert.equal(formatByteSize(240 * 1024), "240 KB");
  assert.equal(formatByteSize(2.5 * 1024 * 1024), "2.5 MB");
});

test("草稿暂存箱读写、迁移与单行预览", () => {
  const st = memStorage();
  writeComposerStash("tab:t9", { text: "这是一段写到一半的长提示词，需要稍后接着完善", paths: ["/tmp/a.png"], quote: null, updatedAt: 10 }, st);
  const loaded = readComposerStash("tab:t9", st);
  assert.equal(loaded?.text, "这是一段写到一半的长提示词，需要稍后接着完善");
  assert.deepEqual(loaded?.paths, ["/tmp/a.png"]);
  assert.match(stashPreviewText(loaded!), /1 个附件/);

  migrateComposerStash("tab:t9", "session:s9", st);
  assert.equal(readComposerStash("tab:t9", st), null);
  assert.equal(readComposerStash("session:s9", st)?.paths.length, 1);

  clearComposerStash("session:s9", st);
  assert.equal(readComposerStash("session:s9", st), null);
});

test("R11 (V11A)：两个收件人间交替编辑并模拟重启，收件人、正文、选区、批注、引用与文件整组精确恢复，关闭背景后预览与排除原因一致", () => {
  const st = memStorage();
  const projectRoot = "/tmp/her-review";
  const scopeKey = composerRecipientScopeKey(projectRoot, false);
  const baseKey = "session:main-her";

  // 1. 收件人 A（主对话）写入完整草稿组
  const annMain = makeTextAnnotation({
    fileName: "outline.md",
    filePath: "outline.md",
    line: 12,
    excerpt: "表 2 汇总催化指标",
    comment: "请统一补充电流密度",
  });
  writeComposerDraft(
    baseKey,
    {
      text: "请先核对主表测试时长门槛",
      selection: { start: 2, end: 8 },
      paths: ["/tmp/her-review/papers/p1.pdf"],
      quote: {
        text: "测试时长 >= 24 h",
        sourceLabel: "任务书 v2",
        sourceKeys: ["q-main"],
        filePath: "TASK.md",
      },
      annotations: [annMain],
      linkedSessions: [
        {
          key: "codex:s-old",
          agent: "codex",
          sessionId: "s-old",
          title: "上轮初筛讨论",
          filePath: "/sessions/s-old.jsonl",
          projectLabel: "her-review",
          excerpt: "确认剔除未报告时长样本",
          loading: false,
        },
      ],
      recipientLabel: "主对话",
      projectRoot,
    },
    st,
  );

  // 2. 切到收件人 B（步骤任务 · 文献检索）并持久化收件人 + 独立草稿组
  updateScopedComposerRecipient(
    scopeKey,
    (prev) =>
      activateTaskRecipient(prev, {
        projectRoot,
        stepName: "文献检索",
        workspaceName: "lit-search",
        worktreePath: "/tmp/her-review/.ccode/workspaces/lit-search",
        capturedPermission: "default",
        capturedTaskActive: true,
      }),
    { storage: st },
  );
  const taskRecipientState = getScopedComposerRecipient(scopeKey, st);
  const taskDraftKey = composerDraftKeyForRecipient(baseKey, taskRecipientState, false)!;
  assert.notEqual(taskDraftKey, baseKey);

  const annTask = makeTextAnnotation({
    fileName: "included.json",
    filePath: "papers/included.json",
    line: 4,
    excerpt: "doi:10.1000/xyz",
    comment: "核查补充材料是否有计时电位曲线",
  });
  writeComposerDraft(
    taskDraftKey,
    {
      text: "补查这两篇的稳定性测试时长",
      selection: { start: 0, end: 5 },
      paths: ["/tmp/her-review/papers/p2.pdf"],
      annotations: [annTask],
      recipientLabel: recipientDisplayLabel(taskRecipientState),
      projectRoot,
    },
    st,
  );

  // 3. 模拟应用重启：直接从持久化 storage 冷启动读取（绕过进程内存缓存）
  const restoredRecipient = getScopedComposerRecipient(scopeKey, st);
  assert.equal(restoredRecipient.kind, "task");
  assert.equal(restoredRecipient.target?.stepName, "文献检索");

  const restoredMain = readComposerDraft(baseKey, st)!;
  const restoredTask = readComposerDraft(taskDraftKey, st)!;
  assert.equal(restoredMain.text, "请先核对主表测试时长门槛");
  assert.deepEqual(restoredMain.selection, { start: 2, end: 8 });
  assert.equal(restoredMain.annotations?.length, 1);
  assert.equal(restoredMain.annotations?.[0].comment, "请统一补充电流密度");
  assert.equal(restoredMain.linkedSessions?.[0].excerpt, "确认剔除未报告时长样本");
  assert.deepEqual(restoredMain.paths, ["/tmp/her-review/papers/p1.pdf"]);

  assert.equal(restoredTask.text, "补查这两篇的稳定性测试时长");
  assert.deepEqual(restoredTask.selection, { start: 0, end: 5 });
  assert.equal(restoredTask.annotations?.length, 1);
  assert.equal(restoredTask.annotations?.[0].comment, "核查补充材料是否有计时电位曲线");
  assert.equal(restoredTask.quote, null, "主对话引用不得串入任务收件人草稿");
  assert.equal(restoredTask.linkedSessions, undefined, "主对话历史引用不得串入任务收件人草稿");

  // 4. 发送前预览：开启背景 vs 关闭背景复测
  const previewAuto = buildPreSendContextPreview({
    recipientLabel: "主对话",
    projectRoot,
    cwd: projectRoot,
    isFirstTurn: true,
    draftText: restoredMain.text,
    selection: restoredMain.selection,
    quote: restoredMain.quote,
    annotations: restoredMain.annotations,
    linkedSessions: restoredMain.linkedSessions,
    attachments: restoredMain.paths.map((p) => ({ path: p, isImage: false })),
    contextPack: {
      text: "项目说明全文",
      injectionMode: "auto",
      configLoadError: null,
      memoryLoadError: null,
      lockedRulesWarning: null,
    },
    memoryForAi: {
      revision: "rev12345678",
      lines: ["已定：时长>=24h"],
      included: 1,
      omitted: 0,
      omittedIds: [],
      stale: 0,
    },
  });
  assert.equal(previewAuto.isComplete, true);
  assert.ok(previewAuto.attachedItems.some((i) => i.deliveryForm === "自动背景"));

  const previewOff = buildPreSendContextPreview({
    recipientLabel: "主对话",
    projectRoot,
    cwd: projectRoot,
    isFirstTurn: true,
    draftText: restoredMain.text,
    selection: restoredMain.selection,
    contextPack: {
      text: "",
      injectionMode: "off",
      configLoadError: null,
      memoryLoadError: null,
      lockedRulesWarning: null,
    },
  });
  assert.ok(!previewOff.attachedItems.some((i) => i.deliveryForm === "自动背景"));
  assert.ok(
    previewOff.excludedItems.some(
      (e) => e.label.includes("项目背景") && e.reason.includes("关闭自动附带"),
    ),
  );

  // 清理测试收件人状态
  updateScopedComposerRecipient(scopeKey, () => INITIAL_COMPOSER_RECIPIENT_STATE, {
    storage: st,
  });
});

test("R11 (V11B & M07)：慢摘录不串新收件人、暂存互换含批注与引用、切换项目剥离旧引用、超长规则与加载失败绝不伪称上下文完整", async () => {
  const st = memStorage();

  // 1. M07：在草稿 A 发起历史对话引用，切到草稿 B 后慢摘录才返回 -> 只回填草稿 A，草稿 B 零污染
  writeComposerDraft(
    "session:rec-a",
    {
      text: "请结合上轮结论",
      paths: [],
      linkedSessions: [
        {
          key: "claude-code:slow-1",
          agent: "claude-code",
          sessionId: "slow-1",
          title: "慢会话",
          filePath: "/tmp/slow-1.jsonl",
          projectLabel: "proj-a",
          excerpt: null,
          loading: true,
        },
      ],
    },
    st,
  );
  writeComposerDraft("session:rec-b", { text: "另一个收件人的独立问题", paths: [] }, st);
  const patched = patchStoredDraftLinkedSessionExcerpt(
    "session:rec-a",
    "claude-code:slow-1",
    "迟到的脱敏摘录正文",
    st,
  );
  assert.equal(patched, true);
  assert.equal(
    readComposerDraft("session:rec-a", st)?.linkedSessions?.[0].excerpt,
    "迟到的脱敏摘录正文",
  );
  assert.equal(readComposerDraft("session:rec-b", st)?.linkedSessions, undefined);

  // 2. 暂存箱整组保存（含批注、选区与历史会话引用），撤销/取回不丢不串
  const stashAnn = makeTextAnnotation({
    fileName: "manuscript.md",
    filePath: "manuscript.md",
    line: 30,
    excerpt: "段落原文",
    comment: "暂存批注",
  });
  writeComposerStash(
    "session:rec-a",
    {
      text: "半截长草稿",
      paths: ["/tmp/fig1.png"],
      annotations: [stashAnn],
      selection: { start: 1, end: 4 },
      linkedSessions: readComposerDraft("session:rec-a", st)?.linkedSessions,
    },
    st,
  );
  const loadedStash = readComposerStash("session:rec-a", st)!;
  assert.equal(loadedStash.annotations?.length, 1);
  assert.equal(loadedStash.linkedSessions?.length, 1);
  assert.deepEqual(loadedStash.selection, { start: 1, end: 4 });
  assert.match(stashPreviewText(loadedStash), /1 条批注/);

  // 3. 项目切换（/proj-alpha -> /proj-beta）：剥离旧项目引用摘录、批注与旧项目文件，保留正文且列出拦截项
  const crossDraft = readComposerDraft("session:rec-a", st)!;
  const audited = auditDraftProjectIsolation(
    {
      ...crossDraft,
      projectRoot: "/proj-alpha",
      paths: ["/proj-alpha/data/raw.csv"],
      quote: {
        text: "alpha 专属段落",
        sourceLabel: "alpha/notes.md",
        sourceKeys: ["k1"],
        filePath: "notes.md",
      },
      annotations: [
        makeTextAnnotation({
          fileName: "outline.md",
          filePath: "/proj-alpha/outline.md",
          line: 3,
          excerpt: "旧大纲",
          comment: "旧批注",
        }),
      ],
    },
    "/proj-beta",
    false,
  );
  assert.equal(audited.sanitized?.text, "请结合上轮结论");
  assert.equal(audited.sanitized?.quote, null, "旧项目引用必须被剥离");
  assert.equal(audited.sanitized?.annotations, undefined, "旧项目批注必须被剥离");
  assert.deepEqual(audited.sanitized?.paths, [], "旧项目内附件必须被剥离");
  assert.equal(audited.quarantinedItems.length, 3);

  // 4. 超长锁定必需规则、6,000 字省略或记忆读取失败时：isComplete 必须为 false，绝不伪称上下文完整
  const incompleteReport = buildPreSendContextPreview({
    recipientLabel: "主对话",
    projectRoot: "/proj-beta",
    cwd: "/proj-beta",
    isFirstTurn: true,
    draftText: "继续推进",
    quarantinedCrossProjectItems: audited.quarantinedItems,
    contextPack: {
      text: "带告警的说明包",
      injectionMode: "auto",
      configLoadError: null,
      memoryLoadError: "项目知识不是 UTF-8 文本",
      lockedRulesWarning: "锁定的项目规则共 5200 字，已超出单次建议预算",
    },
    memoryForAi: {
      revision: "rev99",
      lines: [],
      included: 5,
      omitted: 2,
      omittedIds: ["m9", "m10"],
      omittedItems: [
        { id: "m9", goalName: "已定", preview: "被省略的早期口径 A" },
        { id: "m10", goalName: "不做", preview: "被省略的早期口径 B" },
      ],
      stale: 1,
    },
  });
  assert.equal(incompleteReport.isComplete, false);
  assert.match(incompleteReport.completenessBadge, /上下文不完整/);
  assert.ok(
    incompleteReport.truncationsAndWarnings.some((w) =>
      w.label.includes("长期知识读取失败"),
    ),
  );
  assert.ok(
    incompleteReport.truncationsAndWarnings.some((w) =>
      w.label.includes("必需项目规则超出建议预算"),
    ),
  );
  assert.ok(
    incompleteReport.truncationsAndWarnings.some((w) =>
      w.reason.includes("被省略的早期口径 A"),
    ),
  );
  assert.ok(
    incompleteReport.readableScopeItems.some(
      (r) => r.label.includes("第三方 CLI") && r.detail.includes("不可见"),
    ),
  );

  // 5. useChatAnnotationsStore.replace 在同一标签切换收件人时彻底替换而不残留上一收件人批注
  useChatAnnotationsStore.getState().replace("tab-shared", [stashAnn]);
  assert.equal(useChatAnnotationsStore.getState().byScope["tab-shared"]?.length, 1);
  useChatAnnotationsStore.getState().replace("tab-shared", []);
  assert.equal(useChatAnnotationsStore.getState().byScope["tab-shared"], undefined);

  // 6. JSDOM 渲染 PreSendContextPreview 核对真实 UI 输出不伪造完整且零额外模型请求
  const compiled = await build({
    stdin: {
      contents: `
        export {createElement, act} from 'react';
        export {createRoot} from 'react-dom/client';
        export {default as PreSendContextPreview} from './src/components/PreSendContextPreview';
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const ipcCmds: string[] = [];
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        ipcCmds.push(cmd);
        if (cmd === "read_project_config") {
          return {
            config: { topic: "HER", settings: ["规则".repeat(2500)], rulesOwned: true },
            warnings: [],
          };
        }
        if (cmd === "read_project_memory") throw new Error("模拟记忆文件读取失败");
        if (cmd === "project_memory_for_ai") return null;
        if (cmd === "research_profile_context") return "";
        if (cmd === "read_project_status") return { accepted: [] };
        if (cmd === "run_list") return [];
        if (cmd === "list_dir") return [{ name: "AGENTS.md", isDir: false }];
        throw new Error(`Unexpected IPC: ${cmd}`);
      },
    },
  });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { createElement: h, act, createRoot, PreSendContextPreview } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(PreSendContextPreview, {
          open: true,
          onClose: () => {},
          recipientLabel: "主对话",
          projectRoot: "/proj-beta",
          cwd: "/proj-beta",
          isFirstTurn: true,
          draftText: "检查大纲覆盖度",
          annotations: [],
          linkedSessions: [],
          attachments: [],
          hasStashedDraft: true,
          quarantinedCrossProjectItems: ["旧项目批注：/proj-alpha/outline.md"],
          enabledSkillsCount: 2,
          enabledMcpsCount: 1,
        }),
      ),
    );
    const uiText = host.textContent!;
    assert.match(uiText, /上下文不完整/);
    assert.match(uiText, /模拟记忆文件读取失败/);
    assert.match(uiText, /AGENTS\.md/);
    assert.match(uiText, /暂存箱中的草稿/);
    assert.ok(
      !ipcCmds.some((c) => c.includes("spawn") || c.includes("send") || c.includes("llm")),
      "本地预览不得触发任何付费模型或子进程请求",
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("R52 / V52A / M07：带回单条会审意见到主对话草稿时完整保留既有未发草稿、引用与批注且绝不自动发送", () => {
  const storeMap = new Map<string, string>();
  const st: StorageLike = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => {
      storeMap.set(k, v);
    },
    removeItem: (k) => {
      storeMap.delete(k);
    },
  };
  writeComposerDraft(
    "tab:main-7",
    {
      text: "我原本写了一半的主对话追问",
      paths: ["/proj/her/tables/table2.md"],
      quote: {
        text: "表 2 第 3 行摘录",
        sourceLabel: "tables/table2.md",
        sourceKeys: ["q1"],
        filePath: "tables/table2.md",
      },
      projectRoot: "/proj/her",
    },
    st,
  );

  const carried = appendOpinionToMainComposerDraft(
    {
      draftKey: "tab:main-7",
      projectRoot: "/proj/her",
      sourceLabel: "论证评审席",
      opinionText: "建议把单因素归因改为双变量并列说明。",
    },
    st,
  );
  assert.equal(carried.autoSend, false);
  assert.equal(carried.preservedPriorText, "我原本写了一半的主对话追问");
  assert.match(carried.draft.text, /^我原本写了一半的主对话追问/);
  assert.match(carried.draft.text, /〔来自会审 · 论证评审席〕/);
  assert.deepEqual(carried.draft.paths, ["/proj/her/tables/table2.md"]);
  assert.equal(carried.draft.quote?.text, "表 2 第 3 行摘录");
});
