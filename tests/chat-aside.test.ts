import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAsideAnnotationPayload,
  buildAsideMemoryProposalInput,
  buildHandoffForkConfirmPrompt,
  checkSingleWriterGuard,
  describePermissionTransition,
  evaluateRelayPreflight,
  extractHandoffBriefManifest,
  findAsidePromotionOrigin,
  formatAsideSourceLabel,
  formatHandoffSummaryForkDraft,
  isAsideSourceStale,
  mergeAsideIntoMainDraft,
  normalizePermissionTier,
  planForkExecution,
  recordAsidePromotion,
  toRelativeBriefPath,
} from "../src/aside-fork-relay.ts";
import {
  ASIDE_FALLBACK_CHAR_CAP,
  ASIDE_HISTORY_LIMIT,
  ASIDE_NEW_THREAD_TITLE,
  ASIDE_PANE_MAX_WIDTH,
  ASIDE_PANE_MIN_WIDTH,
  asideMethodHint,
  asideModeBadge,
  asideThreadTitleFromQuestion,
  buildAsideModelGroups,
  buildAsideStorageKey,
  buildFallbackTranscript,
  canAskAside,
  clampAsidePaneWidth,
  createAsideThread,
  formatAsideThreadForMain,
  formatAsideThreadForPromote,
  formatSelectionForAside,
  hydratePersistedAsideThreads,
  maxAsideThreadSeq,
  parseBtwInput,
  removeAsideThread,
  resolveAsideModelOverride,
  summarizeAsidePane,
  threadIncludesParentContext,
  toAsideHistory,
  toPersistedAsideThreads,
  type AsideProfileLike,
  type AsideTurn,
} from "../src/chat-aside.ts";
import type { ChatMessageDto } from "../src/types.ts";

describe("parseBtwInput", () => {
  it("bare /btw opens the side-question pane", () => {
    assert.deepEqual(parseBtwInput("/btw"), { kind: "open" });
    assert.deepEqual(parseBtwInput("  /BTW   "), { kind: "open" });
  });

  it("/btw with a question extracts the question (space or newline)", () => {
    assert.deepEqual(parseBtwInput("/btw 做到哪了？"), { kind: "ask", question: "做到哪了？" });
    assert.deepEqual(parseBtwInput("/BTW\n为什么改了这个接口？"), {
      kind: "ask",
      question: "为什么改了这个接口？",
    });
  });

  it("ignores non-/btw messages and commands with extra prefix characters", () => {
    assert.equal(parseBtwInput("普通消息 /btw 放中间不算"), null);
    assert.equal(parseBtwInput("/btwx 不是这个命令"), null);
    assert.equal(parseBtwInput("/compact"), null);
    assert.equal(parseBtwInput(""), null);
  });
});

describe("multi-thread management & pane geometry", () => {
  it("generates compact single-line thread titles from first question", () => {
    assert.equal(asideThreadTitleFromQuestion("   "), ASIDE_NEW_THREAD_TITLE);
    assert.equal(asideThreadTitleFromQuestion("为什么改了\n这个列名？"), "为什么改了 这个列名？");
    const long = "请帮我详细核对一下这段代码里为什么会出现竞态条件问题";
    const title = asideThreadTitleFromQuestion(long, 12);
    assert.equal(title, "请帮我详细核对一下这段代…");
  });

  it("removes active or inactive threads cleanly and reports empty when last removed", () => {
    const t1 = createAsideThread("sq-1");
    const t2 = createAsideThread("sq-2");
    const t3 = createAsideThread("sq-3");

    const r1 = removeAsideThread([t1, t2, t3], "sq-2", "sq-2");
    assert.deepEqual(
      r1.threads.map((t) => t.id),
      ["sq-1", "sq-3"],
    );
    assert.equal(r1.activeId, "sq-3");

    const r2 = removeAsideThread(r1.threads, "sq-3", "sq-1");
    assert.deepEqual(
      r2.threads.map((t) => t.id),
      ["sq-3"],
    );
    assert.equal(r2.activeId, "sq-3");

    const r3 = removeAsideThread(r2.threads, "sq-3", "sq-3");
    assert.deepEqual(r3.threads, []);
    assert.equal(r3.activeId, null);
  });

  it("clamps pane width against min, max, and half-container budget", () => {
    assert.equal(clampAsidePaneWidth(100, 1400), ASIDE_PANE_MIN_WIDTH);
    assert.equal(clampAsidePaneWidth(999, 1400), ASIDE_PANE_MAX_WIDTH);
    assert.equal(clampAsidePaneWidth(500, 800), 416); // 52% of 800
  });

  it("summarizes active and busy threads for the top bar indicator", () => {
    const empty = createAsideThread("sq-1");
    const busy = { ...createAsideThread("sq-2"), pendingQuestion: "做到哪了？" };
    const answered = {
      ...createAsideThread("sq-3"),
      turns: [
        {
          id: "1",
          question: "Q",
          answer: "A",
          how: "fork",
          costUsd: null,
          responderAgent: "claude-code",
          responderProfile: null,
        },
      ],
    };
    assert.deepEqual(summarizeAsidePane(false, [empty]), { open: false, activeThreads: 0, busy: false });
    assert.deepEqual(summarizeAsidePane(true, [empty, busy, answered]), {
      open: true,
      activeThreads: 2,
      busy: true,
    });
  });
});

describe("canAskAside & hints", () => {
  it("blocks empty chats and allows chats with session, file, or messages", () => {
    const empty = canAskAside({ sessionId: null, filePath: null, messageCount: 0 });
    assert.equal(empty.ok, false);
    assert.deepEqual(canAskAside({ sessionId: "sid-1", filePath: null, messageCount: 0 }), { ok: true });
    assert.deepEqual(canAskAside({ sessionId: null, filePath: "/tmp/a.jsonl", messageCount: 0 }), { ok: true });
    assert.deepEqual(canAskAside({ sessionId: null, filePath: null, messageCount: 1 }), { ok: true });
  });

  it("returns tailored hints per agent family", () => {
    assert.match(asideMethodHint("claude-code"), /只读分身/);
    assert.match(asideMethodHint("codex"), /Codex 只读分身 \/ 副本/);
    assert.match(asideMethodHint("kimi"), /Kimi Code 只读副本/);
    assert.match(asideMethodHint("grok"), /Grok Build 只读副本/);
    assert.match(asideMethodHint("agy"), /Antigravity CLI 只读副本/);
    assert.match(asideMethodHint("gemini"), /代答/);
  });

  it("formats mode badges for all four backend paths", () => {
    assert.equal(asideModeBadge("fork", "claude-code", "Claude").label, "只读分身");
    assert.match(asideModeBadge("fork", "claude-code", "Claude").title, /Claude Code 原生无落盘分叉/);
    assert.equal(asideModeBadge("fork", "codex", "Codex").label, "只读分身");
    assert.match(asideModeBadge("fork", "codex", "Codex").title, /Codex 原生无落盘分叉/);
    assert.equal(asideModeBadge("copy", "codex", "Codex").label, "只读副本");
    assert.equal(asideModeBadge("delegate", "kimi", "Kimi Pro").label, "Kimi Code 代答");
    assert.match(asideModeBadge("delegate", "kimi", "Kimi Pro").title, /Kimi Pro/);
    assert.equal(asideModeBadge("text", "gemini", "Gemini").label, "按记录答");
  });
});

describe("toAsideHistory & buildFallbackTranscript", () => {
  it("keeps only the most recent non-empty turns up to limit", () => {
    const turns: AsideTurn[] = Array.from({ length: ASIDE_HISTORY_LIMIT + 3 }, (_, i) => ({
      id: `t-${i}`,
      question: `Q${i}`,
      answer: `A${i}`,
      how: "fork",
      costUsd: null,
      responderAgent: "claude-code",
      responderProfile: null,
    }));
    turns.push({
      id: "empty",
      question: "  ",
      answer: "ignored",
      how: "fork",
      costUsd: null,
      responderAgent: null,
      responderProfile: null,
    });
    const hist = toAsideHistory(turns);
    assert.equal(hist.length, ASIDE_HISTORY_LIMIT);
    assert.equal(hist[0].question, "Q3");
    assert.equal(hist[hist.length - 1].question, `Q${ASIDE_HISTORY_LIMIT + 2}`);
  });

  it("builds trimmed fallback transcript from visible messages", () => {
    assert.equal(buildFallbackTranscript([]), null);
    const msgs: ChatMessageDto[] = [
      {
        role: "user",
        timestamp: null,
        blocks: [{ kind: "text", text: "帮我检查一下登录流程" }],
      },
      {
        role: "assistant",
        timestamp: null,
        blocks: [
          { kind: "thinking", text: "内部思考不拼接" },
          { kind: "text", text: "好的，正在查看 auth.ts" },
        ],
      },
    ];
    const transcript = buildFallbackTranscript(msgs);
    assert.ok(transcript);
    assert.match(transcript, /## 用户\n帮我检查一下登录流程/);
    assert.match(transcript, /## 助手\n好的，正在查看 auth\.ts/);
    assert.doesNotMatch(transcript, /内部思考/);

    const huge: ChatMessageDto[] = [
      {
        role: "assistant",
        timestamp: null,
        blocks: [{ kind: "text", text: `${"早".repeat(ASIDE_FALLBACK_CHAR_CAP + 50)}尾部内容` }],
      },
    ];
    const clipped = buildFallbackTranscript(huge);
    assert.ok(clipped);
    assert.match(clipped, /更早的略/);
    assert.ok(clipped.endsWith("尾部内容"));
  });
});

describe("buildAsideModelGroups & resolveAsideModelOverride", () => {
  const mkProfile = (over: Partial<AsideProfileLike> & { id: string; agent: string; name: string }): AsideProfileLike => ({
    models: [],
    ...over,
  });

  it("puts native read-only agents first, skips hidden/uninstalled, and expands models", () => {
    const profiles: AsideProfileLike[] = [
      mkProfile({ id: "p-gem", agent: "gemini", name: "Gemini", models: ["gemini-2.5-pro"], lastUsedAt: "2026-11-25T12:00:00Z" }),
      mkProfile({ id: "p-claude", agent: "claude-code", name: "Claude", models: ["claude-sonnet-4-5", "claude-haiku-4-5"], lastUsedAt: "2026-11-24T12:00:00Z" }),
      mkProfile({ id: "p-hidden", agent: "codex", name: "Codex 停用", models: ["gpt-5"], lastUsedAt: "2026-11-25T15:00:00Z" }),
      mkProfile({ id: "p-uninst", agent: "kimi", name: "Kimi 未装", models: ["kimi-k2"], lastUsedAt: "2026-11-25T15:00:00Z" }),
      mkProfile({ id: "p-agy", agent: "agy", name: "Antigravity", models: [], lastUsedAt: "2026-11-25T14:00:00Z" }),
    ];
    const groups = buildAsideModelGroups(profiles, ["p-hidden"], ["claude-code", "gemini", "agy"]);
    assert.deepEqual(
      groups.map((g) => g.profileId),
      ["p-agy", "p-claude", "p-gem"],
    );
    assert.equal(groups[0].canInspectFiles, true);
    assert.deepEqual(groups[0].options, [{ profileId: "p-agy", model: null, label: "默认模型" }]);
    assert.equal(groups[1].canInspectFiles, true);
    assert.equal(groups[1].options.length, 2);
    assert.equal(groups[2].canInspectFiles, false);
  });

  it("validates saved override and gracefully falls back when profile or model is removed", () => {
    const profiles: AsideProfileLike[] = [
      mkProfile({ id: "p1", agent: "claude-code", name: "Claude", models: ["sonnet", "haiku"] }),
    ];
    assert.deepEqual(resolveAsideModelOverride({ profileId: "p1", model: "haiku" }, profiles), {
      profileId: "p1",
      model: "haiku",
    });
    assert.deepEqual(resolveAsideModelOverride({ profileId: "p1", model: "removed" }, profiles), {
      profileId: "p1",
      model: "sonnet",
    });
    assert.equal(resolveAsideModelOverride({ profileId: "gone", model: "sonnet" }, profiles), null);
  });
});

describe("standalone context, persistence helpers & handoff formatters", () => {
  it("allows empty chats when includeParentContext is false and returns standalone hints/badges", () => {
    assert.deepEqual(
      canAskAside({ sessionId: null, filePath: null, messageCount: 0, includeParentContext: false }),
      { ok: true },
    );
    assert.match(asideMethodHint("claude-code", false), /不带主对话上下文/);
    const badge = asideModeBadge("standalone", "codex", "Codex");
    assert.equal(badge.label, "独立快问");
    assert.match(badge.title, /不附带主对话上下文/);
    assert.equal(threadIncludesParentContext(createAsideThread("sq-1")), true);
    assert.equal(threadIncludesParentContext(createAsideThread("sq-2", false)), false);
  });

  it("builds deterministic storage keys and filters empty threads on persist/hydrate", () => {
    assert.equal(buildAsideStorageKey("Claude-Code", "sid-9", "/tmp/a.jsonl"), "session:claude-code:sid-9");
    assert.equal(buildAsideStorageKey("codex", null, "/tmp/a.jsonl"), "file:/tmp/a.jsonl");
    assert.equal(buildAsideStorageKey("codex", "  ", null), null);

    const empty = createAsideThread("sq-1");
    const filled = {
      ...createAsideThread("sq-5", false),
      title: "查构建命令",
      turns: [
        {
          id: "t-1",
          question: "测试怎么跑？",
          answer: "运行 npm test。",
          how: "standalone",
          costUsd: null,
          responderAgent: "codex",
          responderProfile: "Codex",
        },
      ],
    };
    const persisted = toPersistedAsideThreads([empty, filled]);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].id, "sq-5");
    assert.equal(persisted[0].includeParentContext, false);

    const hydrated = hydratePersistedAsideThreads(persisted);
    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0].includeParentContext, false);
    assert.equal(hydrated[0].pendingQuestion, null);
    assert.equal(maxAsideThreadSeq(hydrated), 5);
  });

  it("formats thread for main merge-back, promote-to-main, and selection excerpt", () => {
    const thread = {
      title: "排查重试机制",
      turns: [
        {
          id: "t-1",
          question: "为什么会重试 5 次？",
          answer: "因为退避表有 5 项。",
          how: "fork",
          costUsd: null,
          responderAgent: "claude-code",
          responderProfile: null,
        },
        {
          id: "t-2",
          question: "需要改上限吗？",
          answer: "建议改成 3 次，总等待控制在 0.5 秒内。",
          how: "fork",
          costUsd: null,
          responderAgent: "claude-code",
          responderProfile: null,
        },
      ],
    };
    const merged = formatAsideThreadForMain(thread);
    assert.match(merged, /侧边对话「排查重试机制」/);
    assert.match(merged, /1\. \*\*问\*\*：为什么会重试 5 次/);
    assert.match(merged, /2\. \*\*问\*\*：需要改上限吗/);
    assert.match(merged, /建议改成 3 次/);

    const promoted = formatAsideThreadForPromote(thread);
    assert.match(promoted, /接手继续推进/);
    assert.match(promoted, /建议改成 3 次/);
    assert.ok(promoted.endsWith("\n\n"));

    const excerpt = formatSelectionForAside("line 1\nline 2");
    assert.equal(excerpt, "关于主对话里的这段内容：\n> line 1\n> line 2\n\n");
  });

  it("R21 (V21A): preserves PDF source provenance, merges into main draft without overwriting, builds separate annotation/memory payloads, and traces promotion lineage", () => {
    const memStore = (() => {
      const m = new Map<string, string>();
      return {
        getItem: (k: string) => m.get(k) ?? null,
        setItem: (k: string, v: string) => {
          m.set(k, v);
        },
        removeItem: (k: string) => {
          m.delete(k);
        },
      };
    })();
    const pdfSrc = {
      kind: "pdf" as const,
      label: "catalysis.pdf",
      filePath: "/proj/papers/catalysis.pdf",
      page: 5,
      excerpt: "Overpotential at 10 mA cm-2 was 28 mV.",
      sourceStamp: "8192:1700000000",
      parentAgentId: "claude-code",
      parentSessionId: "sess-main-1",
    };
    assert.equal(formatAsideSourceLabel(pdfSrc), "catalysis.pdf · 第 5 页");
    assert.match(formatSelectionForAside(pdfSrc.excerpt, pdfSrc), /关于《catalysis\.pdf · 第 5 页》里的这段内容/);

    const t1 = createAsideThread("sq-1", true, {
      modelOverride: { profileId: "p-claude", model: "claude-sonnet-4-5" },
      source: pdfSrc,
    });
    t1.title = "核对过电位单位";
    t1.turns.push({
      id: "turn-1",
      question: "28 mV 是 IR 补偿前还是补偿后？",
      answer: "正文第 5 页注明为 85% iR 补偿后数据。",
      how: "delegate",
      costUsd: 0.002,
      responderAgent: "claude-code",
      responderProfile: "Claude 主号",
      responderModel: "claude-sonnet-4-5",
    });

    const t2 = createAsideThread("sq-2", false, {
      modelOverride: { profileId: "p-codex", model: "gpt-5.2" },
      source: { ...pdfSrc, page: 9, excerpt: "Stability persisted for 120 h." },
    });
    t2.title = "核对稳定性时长";
    t2.turns.push({
      id: "turn-2",
      question: "恒电流密度是多少？",
      answer: "第 9 页为 100 mA cm-2 恒流测试。",
      how: "standalone",
      costUsd: 0.001,
      responderAgent: "codex",
      responderProfile: "Codex 网关",
      responderModel: "gpt-5.2",
    });

    // 同一 PDF 两条侧聊各自持久化不同模型与不同页码
    const persisted = toPersistedAsideThreads([t1, t2]);
    const hydrated = hydratePersistedAsideThreads(persisted);
    assert.equal(hydrated[0]!.modelOverride?.model, "claude-sonnet-4-5");
    assert.equal(hydrated[1]!.modelOverride?.model, "gpt-5.2");
    assert.equal(hydrated[0]!.source?.page, 5);
    assert.equal(hydrated[1]!.source?.page, 9);

    // 带回草稿：保留原有主输入框草稿且不自动发送
    const asideRef = formatAsideThreadForMain(hydrated[0]!);
    assert.match(asideRef, /\*\*来源\*\*：catalysis\.pdf · 第 5 页/);
    const mergedDraft = mergeAsideIntoMainDraft("我已经写好的主对话半句草稿", asideRef);
    assert.equal(mergedDraft.autoSend, false);
    assert.equal(mergedDraft.preservedExisting, true);
    assert.ok(mergedDraft.nextDraft.startsWith("我已经写好的主对话半句草稿\n\n"));
    assert.match(mergedDraft.nextDraft, /85% iR 补偿后数据/);

    // 加入批注与提议记忆严格分开
    const ann = buildAsideAnnotationPayload({
      threadTitle: hydrated[0]!.title,
      source: hydrated[0]!.source,
      question: hydrated[0]!.turns[0]!.question,
      answer: hydrated[0]!.turns[0]!.answer,
    });
    assert.equal(ann.fileName, "catalysis.pdf");
    assert.equal(ann.page, 5);
    assert.match(ann.comment, /85% iR 补偿后数据/);

    const memInput = buildAsideMemoryProposalInput({
      projectPath: "/proj",
      threadId: hydrated[0]!.id,
      threadTitle: hydrated[0]!.title,
      source: hydrated[0]!.source,
      question: hydrated[0]!.turns[0]!.question,
      answer: hydrated[0]!.turns[0]!.answer,
    });
    assert.equal(memInput.scope, "project");
    assert.equal(memInput.sourceLabel, "侧聊 · catalysis.pdf · 第 5 页");
    assert.equal(memInput.sourceVersion, "8192:1700000000");

    // 独立继续：生成溯源抬头并登记可回溯记录，原侧聊保持不变
    const promoteText = formatAsideThreadForPromote(hydrated[0]!);
    assert.match(promoteText, /〔源自侧边对话 · 线程 sq-1 · 来源 catalysis\.pdf · 第 5 页〕/);
    recordAsidePromotion(
      {
        promotionId: "ap-test-1",
        newTabId: "tab-promoted-9",
        originThreadId: "sq-1",
        originTitle: hydrated[0]!.title,
        parentAgentId: "claude-code",
        parentSessionId: "sess-main-1",
        source: hydrated[0]!.source ?? null,
        promotedProfileId: "p-claude",
        promotedModel: "claude-sonnet-4-5",
        createdAt: "2026-12-17T00:00:00Z",
      },
      memStore,
    );
    const traced = findAsidePromotionOrigin({ newTabId: "tab-promoted-9" }, memStore);
    assert.ok(traced);
    assert.equal(traced!.originThreadId, "sq-1");
    assert.equal(traced!.parentSessionId, "sess-main-1");
    assert.equal(traced!.source?.page, 5);
  });

  it("R21 (V21B): warns on unsupported native fork, stale source, and permission changes; never auto-sends or starts two concurrent writers", () => {
    // 1. 来源过期检测
    const src = { filePath: "/proj/papers/catalysis.pdf", sourceStamp: "8192:100" };
    assert.equal(isAsideSourceStale(src, "8192:100"), false);
    assert.equal(isAsideSourceStale(src, undefined), false);
    assert.equal(isAsideSourceStale(src, "8192:200"), true);
    assert.equal(isAsideSourceStale(src, null), true);

    // 2. 不支持原生分叉（中途分叉或非原生分叉 CLI）：明确标「依据交接摘要新开」、不自动发送、不回退文件
    const summaryPlan = planForkExecution({
      agentId: "gemini",
      agentLabel: "Gemini CLI",
      untilText: null,
      targetNativeFork: false,
      forkWillRunNative: false,
      cwd: "/proj",
      sourcePermission: normalizePermissionTier({ permission: "write_tree", permissionMode: "auto" }),
      sourceStale: true,
      activeSessions: [],
    });
    assert.equal(summaryPlan.mode, "handoff_summary");
    assert.equal(summaryPlan.modeBadge, "依据交接摘要新开");
    assert.equal(summaryPlan.autoStart, false);
    assert.equal(summaryPlan.autoSend, false);
    assert.equal(summaryPlan.rewindsFiles, false);
    assert.equal(summaryPlan.requiresPreflightConfirm, true);
    assert.ok(summaryPlan.warnings.some((w) => w.includes("依据交接摘要新开")));
    assert.ok(summaryPlan.warnings.some((w) => w.includes("来源过期")));
    assert.ok(summaryPlan.warnings.some((w) => w.includes("接手方权限变化")));

    const manifest = extractHandoffBriefManifest(
      "- 决定：统一以 85% iR 补偿口径比较\n- 涉及 notes/table2.md 与 papers/included.json\n> 摘录：28 mV @ 10 mA cm-2",
    );
    assert.ok(manifest.files.includes("notes/table2.md"));
    assert.equal(manifest.decisions.length, 1);
    const rel = toRelativeBriefPath("C:\\proj\\.ccode\\handoff-1.md", "C:\\proj", true);
    assert.equal(rel, ".ccode/handoff-1.md");
    const confirmText = buildHandoffForkConfirmPrompt(summaryPlan, manifest);
    assert.match(confirmText, /依据交接摘要新开/);
    assert.match(confirmText, /不会自动发送，也不会回退任何工作区文件/);
    const forkDraft = formatHandoffSummaryForkDraft({
      briefRelPath: rel,
      sourceTitle: "过电位对比",
      manifest,
    });
    assert.match(forkDraft, /〔依据交接摘要新开〕/);

    // 3. 原生支持分叉但同目录已有活动写者：阻断自动启动第二写者并降为只读讨论草稿
    const activeWriterSessions = [
      { id: "tab-writer-1", cwd: "/proj", running: true, shell: false, readonly: false, title: "主笔会话" },
    ];
    const writerGuard = checkSingleWriterGuard({
      targetCwd: "/proj/sub",
      sessions: activeWriterSessions,
    });
    assert.equal(writerGuard.blocked, true);

    const nativeUnderWriter = planForkExecution({
      agentId: "claude-code",
      agentLabel: "Claude Code",
      untilText: null,
      targetNativeFork: true,
      targetChannelFork: true,
      forkWillRunNative: true,
      cwd: "/proj",
      sourcePermission: "full",
      activeSessions: activeWriterSessions,
    });
    assert.equal(nativeUnderWriter.mode, "native_fork");
    assert.equal(nativeUnderWriter.autoStart, false, "存在活动写者时绝不自动开工第二写者");
    assert.equal(nativeUnderWriter.targetPermission, "discuss");
    assert.equal(nativeUnderWriter.requiresPreflightConfirm, true);

    // 原生模式看协议能不能分叉，终端模式看命令行参数：Kimi 只有前者，Gemini 两个都没有
    const forkMode = (native: boolean, channel: boolean, args: boolean) =>
      planForkExecution({
        agentId: "kimi",
        agentLabel: "Kimi Code",
        targetNativeFork: args,
        targetChannelFork: channel,
        forkWillRunNative: native,
        cwd: "/proj",
        sourcePermission: "ask",
        activeSessions: [],
      }).mode;
    assert.equal(forkMode(true, true, false), "native_fork");
    assert.equal(forkMode(false, true, false), "handoff_summary");
    assert.equal(forkMode(true, false, true), "handoff_summary");
    assert.equal(forkMode(false, false, true), "native_fork");

    // 4. 跨 Agent 接力预检：权限变化提示 + 旧执行或同伴仍在写入时拦截启动
    assert.match(describePermissionTransition("full", "ask") ?? "", /接手方权限变化/);
    const relayBlocked = evaluateRelayPreflight({
      sourceAgentLabel: "Claude Code",
      targetAgentLabel: "Codex",
      mode: "new",
      cwd: "/proj",
      sourceBusy: false,
      sourcePermission: "full",
      targetPermission: "ask",
      sourceStale: true,
      activeSessions: activeWriterSessions,
      sourceTabId: "tab-self",
      remainingGoal: "补齐表 2 第三列",
      confirmedInputs: ["papers/included.json"],
      openQuestions: ["样品 C 缺面积归一化参数"],
      fileScope: ["notes/table2.md"],
    });
    assert.equal(relayBlocked.canProceedNow, false);
    assert.equal(relayBlocked.autoSend, false);
    assert.equal(relayBlocked.originalReadable, true);
    assert.ok(relayBlocked.permissionWarning?.includes("接手方权限变化"));
    assert.ok(relayBlocked.staleWarning?.includes("外部变更"));
    assert.ok(relayBlocked.writerWarning?.includes("两位写者同时"));
  });
});
