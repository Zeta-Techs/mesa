import { describe, it } from "node:test";
import assert from "node:assert/strict";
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
});
