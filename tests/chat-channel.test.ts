import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalChoices,
  approvalPreview,
  shortNotice,
  approvalTitle,
  canSendViaChannel,
  interruptRoute,
  nativeCanInlineEffort,
  nativeCanInlineModel,
  nativeEffortLevels,
  nativeInlinePermissionSpec,
  nativeSwitchWarning,
  wantsChannelSend,
  formatCost,
  channelAttention,
  channelContextUsage,
  channelLivePlan,
  channelSourceNote,
  channelOutcome,
  channelTurnBroken,
  isQuestionApproval,
  channelCanAnswer,
  channelDeliversLiveText,
  channelLiveLines,
  channelRelink,
  channelTurnOpen,
  decideNativeFallback,
  displayCommand,
  hooksApprovalAnswered,
  channelInfersApproval,
  menuOutgrowsChannel,
  quietScreenMayBeWaiting,
  resolveExitResumeSessionId,
  classifyBuiltinVsExternalToolOrigin,
  sessionSwitchNote,
  shouldAcceptChannelLiveText,
  type ChannelApproval,
  type ChatChannelSnapshot,
} from "../src/chat-channel.ts";

const snap = (patch: Partial<ChatChannelSnapshot> = {}): ChatChannelSnapshot => ({
  tabId: "t1",
  agent: "claude-code",
  kind: "hooks",
  sessionId: null,
  transcriptPath: null,
  sessionSeq: 0,
  sessionSource: null,
  turn: null,
  approval: null,
  liveText: null,
  notice: null,
  activity: null,
  thinking: null,
  ...patch,
});

const turn = (status: NonNullable<ChatChannelSnapshot["turn"]>["status"]) => ({
  seq: 1,
  status,
  stopReason: null,
  startedAt: 1,
  endedAt: status === "running" || status === "awaiting_approval" ? null : 2,
});

const approval = (patch: Partial<ChannelApproval> = {}): ChannelApproval => ({
  requestId: null,
  replyable: false,
  toolName: "Bash",
  kind: "execute",
  command: null,
  path: null,
  oldText: null,
  newText: null,
  diff: null,
  detail: null,
  alwaysLabel: null,
  ...patch,
});

test("回合状态 → 标签注意力；旁路没说过就交回原来的推断", () => {
  assert.equal(channelAttention(null), null);
  assert.equal(channelAttention(snap()), null);
  assert.equal(channelAttention(snap({ turn: turn("running") })), "working");
  assert.equal(channelAttention(snap({ turn: turn("awaiting_approval") })), "confirm");
  assert.equal(channelAttention(snap({ turn: turn("completed") })), "done");
  assert.equal(channelAttention(snap({ turn: turn("cancelled") })), "done");
  assert.equal(channelTurnOpen(snap({ turn: turn("awaiting_approval") })), true);
  assert.equal(channelTurnOpen(snap({ turn: turn("failed") })), false);
});

test("hooks 还说等批准、屏上已回到输入框：认作答过了；能从聊天层答的、不在等批准的不经这里", () => {
  const waiting = snap({ turn: turn("awaiting_approval"), approval: approval({ toolName: "WebFetch", kind: "fetch" }) });
  assert.equal(hooksApprovalAnswered(waiting, true), true);
  assert.equal(hooksApprovalAnswered(waiting, false), false, "屏上还挂着菜单 / 认不出输入框：照旧等");
  assert.equal(hooksApprovalAnswered(snap({ turn: turn("running") }), true), false);
  assert.equal(hooksApprovalAnswered(null, true), false);
  const codex = snap({
    agent: "codex",
    kind: "codex",
    turn: turn("awaiting_approval"),
    approval: approval({ requestId: "r1", replyable: true }),
  });
  assert.equal(hooksApprovalAnswered(codex, true), false);
  // 程序状态旁路（Grok，OSC 7501）与 hooks 同一口径：只说在等，答了没有看屏上
  const grok = snap({ agent: "grok", kind: "program-status", turn: turn("awaiting_approval"), approval: approval({}) });
  assert.equal(hooksApprovalAnswered(grok, true), true);
  assert.equal(channelInfersApproval(grok), true);
  assert.equal(channelInfersApproval(codex), false);
  assert.equal(channelInfersApproval(null), false);
});

test("跟会话：直接给路径就锁定；/clear 换了文件就改盯；只给 id 交给按 id 找", () => {
  const cur = { filePath: null, hint: null, seenSeq: 0 };
  assert.deepEqual(channelRelink(snap({ sessionId: "a", transcriptPath: "/p/a.jsonl" }), cur, false), {
    kind: "lock",
    path: "/p/a.jsonl",
    sessionId: "a",
  });
  const linked = { filePath: "/p/a.jsonl", hint: null, seenSeq: 0 };
  assert.deepEqual(
    channelRelink(snap({ sessionId: "a", transcriptPath: "/p/a.jsonl" }), linked, false),
    { kind: "none" },
  );
  assert.deepEqual(
    channelRelink(snap({ sessionId: "b", transcriptPath: "/p/b.jsonl", sessionSeq: 1 }), linked, false),
    { kind: "switch", path: "/p/b.jsonl", sessionId: "b" },
  );
  // 同一次换过已经处理（seenSeq 跟上了）就不再切
  assert.deepEqual(
    channelRelink(snap({ sessionId: "b", transcriptPath: "/p/b.jsonl", sessionSeq: 1 }), { ...linked, seenSeq: 1 }, false),
    { kind: "none" },
  );
  assert.deepEqual(channelRelink(snap({ sessionId: "q1" }), cur, false), { kind: "hint", sessionId: "q1" });
  assert.deepEqual(channelRelink(snap({ sessionId: "q1" }), { ...cur, hint: "q1" }, false), { kind: "none" });
  assert.equal(sessionSwitchNote("clear"), "已开始新对话（/clear）");

  // 同一段会话底层换路径（Codex 接回压缩旧会话将 .jsonl.zst 解压为 .jsonl，首次 Session 的 sessionSeq 仍为 0）：
  // 返回 retarget 静默改盯新文件，不误走 switch 清空对话或插换会话提示
  const zstLinked = {
    filePath: "C:\\Users\\u\\.codex\\sessions\\2026\\10\\21\\rollout-a.jsonl.zst",
    hint: "a",
    sessionId: "a",
    seenSeq: 0,
  };
  assert.deepEqual(
    channelRelink(
      snap({
        agent: "codex",
        kind: "codex",
        sessionId: "a",
        transcriptPath: "C:\\Users\\u\\.codex\\sessions\\2026\\10\\21\\rollout-a.jsonl",
        sessionSeq: 0,
      }),
      zstLinked,
      true,
    ),
    {
      kind: "retarget",
      path: "C:\\Users\\u\\.codex\\sessions\\2026\\10\\21\\rollout-a.jsonl",
      sessionId: "a",
    },
  );
  // 改盯成功后（路径等价，即使 Windows 大小写/分隔符不同）不再重复触发
  assert.deepEqual(
    channelRelink(
      snap({
        agent: "codex",
        kind: "codex",
        sessionId: "a",
        transcriptPath: "c:/users/u/.codex/sessions/2026/10/21/rollout-a.jsonl",
        sessionSeq: 0,
      }),
      { ...zstLinked, filePath: "C:\\Users\\u\\.codex\\sessions\\2026\\10\\21\\rollout-a.jsonl" },
      true,
    ),
    { kind: "none" },
  );
});

test("实时文字按行给预览", () => {
  assert.equal(channelLiveLines(snap({ liveText: "x" })), null, "没有回合不当预览");
  assert.deepEqual(channelLiveLines(snap({ turn: turn("running"), liveText: "一\n二\n" })), ["一", "二"]);
});

test("审批卡：命令原文 / 要改的差异 / Codex 的统一差异", () => {
  assert.deepEqual(approvalPreview(approval({ command: "rm -rf build" })), { kind: "command", text: "rm -rf build" });
  // Claude 计划模式出完方案（ExitPlanMode）：卡上给方案原文，不给参数 JSON
  const plan = approval({ toolName: "ExitPlanMode", kind: "other", plan: "# 方案", detail: '{"plan":"# 方案"}' });
  assert.deepEqual(approvalPreview(plan), { kind: "text", text: "# 方案" });
  assert.equal(approvalTitle(plan, "Claude Code"), "Claude Code 写好了方案，等你决定要不要开工");
  const edit = approvalPreview(approval({ kind: "edit", path: "/w/a.ts", oldText: "x", newText: "y" }));
  assert.ok(edit && edit.kind === "diff");
  assert.deepEqual(
    edit.lines.map((l) => l.op),
    ["-", "+"],
  );
  const codex = approvalPreview(approval({ kind: "edit", path: "/w/a.txt", diff: "@@ -1 +1 @@\n+hello\n-bye" }));
  assert.ok(codex && codex.kind === "diff");
  assert.deepEqual(
    codex.lines.map((l) => [l.op, l.text]),
    [
      ["+", "hello"],
      ["-", "bye"],
    ],
  );
  const many = approvalPreview(approval({ kind: "edit", diff: "*** /w/a\n+1\n*** /w/b\n-2" }));
  assert.ok(many && many.kind === "diff");
  assert.deepEqual(many.lines.map((l) => l.op), ["~", "+", "~", "-"], "多个文件之间画分隔");
  assert.equal(approvalPreview(approval({ kind: "read", path: "/w/a" })), null);
  assert.equal(approvalTitle(approval({ kind: "edit", path: "/w/src/a.ts" }), "Claude Code"), "Claude Code 要改文件 · a.ts");
  assert.equal(approvalTitle(approval({ command: "ls" }), "Codex"), "Codex 要运行一条命令");
  assert.equal(approvalTitle(approval({ command: "ls", origin: "子 Agent「查文献」" }), "Codex"), "Codex 的子 Agent「查文献」 要运行一条命令");
  assert.equal(approvalTitle(approval({ kind: "other", toolName: "request_permissions" }), "Codex"), "Codex 要更多权限");
});

test("能从聊天层答的才给按钮；「都允许」只给支持的家", () => {
  assert.deepEqual(approvalChoices(approval({ replyable: false, requestId: "r" }), "claude-code"), []);
  assert.deepEqual(
    approvalChoices(approval({ replyable: true, requestId: "r" }), "qwen").map((c) => c.decision),
    ["allow", "deny"],
  );
  assert.deepEqual(
    approvalChoices(approval({ replyable: true, requestId: "r" }), "codex").map((c) => c.decision),
    ["allow", "deny"],
  );
});

// 2026-10-26 用户截图（Qwen 0.26.1）：终端三项（多了「Switch to Default Mode and allow once (recommended)」），聊天卡只有允许 / 拒绝
test("终端菜单的选项比旁路能回的多，就改用照终端原文的菜单卡", () => {
  const qwen = snap({ agent: "qwen", kind: "qwen", turn: turn("awaiting_approval"), approval: approval({ replyable: true, requestId: "r" }) });
  assert.equal(menuOutgrowsChannel(qwen, "qwen", 3), true, "自动模式兜底多出一项");
  assert.equal(menuOutgrowsChannel(qwen, "qwen", 4), true, "平常的「总是允许」两项");
  assert.equal(menuOutgrowsChannel(qwen, "qwen", 2), false, "两项正好对上允许 / 拒绝");
  const codex = snap({ agent: "codex", kind: "codex", turn: turn("awaiting_approval"), approval: approval({ replyable: true, requestId: "r" }) });
  assert.equal(menuOutgrowsChannel(codex, "codex", 3), true, "旧版无结构化选项时：命令前缀授权不能换成整个会话授权");
  assert.equal(menuOutgrowsChannel(codex, "codex", 2), true, "旧版无结构化选项时：项数相同也按终端原文回答");
  assert.equal(menuOutgrowsChannel(codex, "codex", 0), false, "还没有菜单时只给单次允许和拒绝");
  const codexNative = snap({
    agent: "codex",
    kind: "codex",
    turn: turn("awaiting_approval"),
    approval: approval({
      replyable: true,
      requestId: "r",
      choices: [
        { id: "codex:0", label: "允许", kind: "allow", primary: true },
        {
          id: "codex:1",
          label: "同类命令不再问：echo mesa",
          kind: "allow_always",
          persistent: true,
          title: "允许这次并写入 Codex 本机规则",
          receipt: "已允许，并记住这条命令前缀规则",
        },
        { id: "codex:2", label: "拒绝", kind: "deny" },
      ],
    }),
  });
  assert.equal(menuOutgrowsChannel(codexNative, "codex", 3), false, "Codex 给出完整结构化选项时直接走原生审批卡，不再退回读屏菜单");
  assert.equal(menuOutgrowsChannel(codexNative, "codex", 5), false, "命中高危过滤后也不退回读屏菜单");
  assert.deepEqual(
    approvalChoices(codexNative.approval!, "codex").map((c) => ({
      decision: c.decision,
      choiceId: c.choiceId,
      label: c.label,
      persistent: c.persistent,
    })),
    [
      { decision: "allow", choiceId: "codex:0", label: "允许", persistent: undefined },
      { decision: "allow_always", choiceId: "codex:1", label: "同类命令不再问：echo mesa", persistent: true },
      { decision: "deny", choiceId: "codex:2", label: "拒绝", persistent: undefined },
    ],
  );
  assert.deepEqual(approvalChoices(approval({ replyable: true, requestId: "r" }), "opencode").map(c => c.decision), ["allow", "allow_always", "deny"]);
  // 旁路回不了 / 没有审批：本来就走菜单卡，不归这里管
  assert.equal(menuOutgrowsChannel(snap({ approval: approval({ replyable: false, requestId: "r" }) }), "claude-code", 4), false);
  assert.equal(menuOutgrowsChannel(snap(), "qwen", 4), false);
});

test("聊天卡上能答的审批不再拉起终端；只能在终端菜单里答的交回原来的判断", () => {
  const asking = (a: ChannelApproval) => snap({ agent: "codex", kind: "codex", turn: turn("awaiting_approval"), approval: a });
  assert.equal(channelCanAnswer(asking(approval({ replyable: true, requestId: "r" })), "codex"), true);
  assert.equal(channelCanAnswer(asking(approval({ replyable: false, requestId: "r" })), "claude-code"), false);
  assert.equal(channelCanAnswer(snap({ turn: turn("awaiting_approval") }), "codex"), false, "旁路没给审批内容");
  assert.equal(channelCanAnswer(null, "codex"), false);
});

test("审批卡上的命令剥掉外层 shell 包装", () => {
  // 2026-10-20 用户截图里 Codex 审批的原样
  assert.equal(
    displayCommand(`/bin/zsh -lc "/bin/zsh -lc 'printf \\"ok\\\\n\\" > ~/mesa-codex-check.txt'"`),
    `printf "ok\\n" > ~/mesa-codex-check.txt`,
  );
  assert.equal(displayCommand("bash -lc 'ls -la'"), "ls -la");
  assert.equal(displayCommand("rm -rf build"), "rm -rf build");
  // 外层 shell 先展开的不剥；包装后面还跟着别的也不剥
  assert.equal(displayCommand(`bash -c "echo $HOME"`), `bash -c "echo $HOME"`);
  assert.equal(displayCommand("sh -c 'a' && rm x"), "sh -c 'a' && rm x");
  assert.deepEqual(approvalPreview(approval({ command: "/bin/zsh -lc 'echo hi'" })), { kind: "command", text: "echo hi" });
  // Windows 上 Codex 包的是 PowerShell（2026-10-20 Windows 端到端实测的审批原文）
  assert.equal(
    displayCommand(`"D:\\PowerShell-7.6.7-win-x64\\pwsh.exe" -Command 'echo mesa > mesa_probe.txt'`),
    "echo mesa > mesa_probe.txt",
  );
  assert.equal(
    displayCommand(`C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command "Get-ChildItem src"`),
    "Get-ChildItem src",
  );
  assert.equal(displayCommand(`pwsh -Command 'it''s ok'`), "it's ok");
  // 双引号里有变量要外层先展开：不剥
  assert.equal(displayCommand(`pwsh -Command "echo $env:PATH"`), `pwsh -Command "echo $env:PATH"`);
});


test("只报 ID 的旁路换会话：已绑定文件也跟随，重复快照不重置", () => {
  for (const agent of ["qwen", "opencode"] as const) {
    const current = { filePath: "/p/a.json", sessionId: "a", hint: "a", seenSeq: 1 };
    const next = snap({ agent, kind: agent, sessionId: "b", sessionSeq: 2 });
    assert.deepEqual(channelRelink(next, current, false), { kind: "hint", sessionId: "b" });
    assert.deepEqual(channelRelink(next, { ...current, sessionId: "b", hint: "b" }, false), { kind: "none" });
    assert.deepEqual(channelRelink(next, { ...current, seenSeq: 2 }, false), { kind: "none" });
    assert.deepEqual(channelRelink(next, { ...current, filePath: null, hint: "b" }, false), { kind: "none" });
  }
});


test("旁路断开：旧回合与审批失去优先权，来源说明按本次连接显示", () => {
  const stale = snap({ connection: "disconnected", turn: turn("awaiting_approval"), liveText: "旧预览",
    sessionId: "a", transcriptPath: "/old", approval: approval({ requestId: "r", replyable: true }) });
  assert.equal(channelAttention(stale), null);
  assert.equal(channelTurnOpen(stale), false);
  assert.equal(channelLiveLines(stale), null);
  assert.equal(channelCanAnswer(stale, "codex"), false);
  assert.deepEqual(channelRelink(stale, { filePath: null, hint: null, seenSeq: 0 }, false), { kind: "none" });
  assert.match(channelSourceNote(stale), /已断开/);
  assert.match(channelSourceNote(null), /未接入/);
  assert.match(channelSourceNote(snap({ connection: "connecting" })), /正在连接/);
  assert.match(channelSourceNote(snap({ kind: "codex", connection: "connected" })), /已接入/);
});

test("原生启动自动回落：单次护栏阻止死循环，区分 auth 与 compat", () => {
  const compatSnap = snap({
    agent: "kimi",
    kind: "acp",
    connection: "disconnected",
    fallback: { kind: "compat", reason: "原生协议没连上，已自动改用兼容模式继续" },
  });
  assert.deepEqual(decideNativeFallback(compatSnap, false), {
    kind: "compat",
    reason: "原生协议没连上，已自动改用兼容模式继续",
  });
  assert.equal(decideNativeFallback(compatSnap, true), null, "已经回落过一次后不再重复触发");
  const authSnap = snap({
    agent: "cursor",
    kind: "acp",
    fallback: { kind: "auth", reason: "还没登录：请在终端里登录后再试" },
  });
  assert.deepEqual(decideNativeFallback(authSnap, false), {
    kind: "auth",
    reason: "还没登录：请在终端里登录后再试",
  });
  assert.equal(decideNativeFallback(snap(), false), null);
  assert.equal(decideNativeFallback(null, false), null);
});


test("回合失败与中断如实说明；提问不当作工具批准", () => {
  assert.match(channelOutcome(snap({ turn: { ...turn("failed"), error: "quota exceeded" } }))!, /未完成：这条连接的额度用完了/);
  assert.equal(channelTurnBroken(snap({ turn: { ...turn("failed"), error: "quota exceeded" } }))!.kind, "failed");
  assert.equal(channelTurnBroken(snap({ turn: turn("cancelled") }))!.kind, "cancelled");
  assert.equal(channelTurnBroken(snap({ turn: turn("completed") })), null);
  assert.match(channelOutcome(snap({ turn: turn("cancelled") }))!, /已中断/);
  assert.equal(channelOutcome(snap({ turn: turn("completed") })), null);
  assert.equal(channelOutcome(snap({ connection: "disconnected", turn: turn("failed") })), null);
  for (const toolName of ["requestUserInput", "question", "elicitation"]) {
    const a = approval({ toolName, kind: "other", requestId: "q", replyable: false, detail: "选择哪一种？" });
    assert.equal(isQuestionApproval(a), true);
    assert.match(approvalTitle(a, "Codex"), /在等你回答/);
    assert.deepEqual(approvalChoices(a, "codex"), []);
    assert.deepEqual(approvalPreview(a), { kind: "text", text: "选择哪一种？" });
  }
  // Codex 原生结构化提问卡（replyable=true + questions）：不生成二选一允许/拒绝按钮，同时标记为通道可答（免双端读屏重复出卡）
  const codexAsk = approval({
    toolName: "requestUserInput",
    kind: "other",
    requestId: "q-42",
    replyable: true,
    questions: [{ id: "q1", question: "用哪种语言？", options: [{ label: "Python" }] }],
  });
  assert.deepEqual(approvalChoices(codexAsk, "codex"), []);
  assert.equal(
    channelCanAnswer(snap({ agent: "codex", kind: "codex", connection: "connected", turn: turn("awaiting_approval"), approval: codexAsk }), "codex"),
    true,
  );
  assert.equal(isQuestionApproval(approval()), false);
});

test("channelLiveLines：保留首行缩进（缩进代码块 / 嵌套列表），只去开头空行与尾空白", () => {
  const indented = snap({
    kind: "codex",
    connection: "connected",
    turn: turn("running"),
    liveText: "\n\n    def f():\n        return 1  \n",
  });
  assert.deepEqual(channelLiveLines(indented), ["    def f():", "        return 1"]);
});

test("哪些旁路自带流式文字：program-status（agy/grok/kimi）与 hooks 只报状态，不挡 xterm 实时扫描；原生 ACP / Claude 也带流式文字", () => {
  assert.equal(channelDeliversLiveText(null), false);
  assert.equal(channelDeliversLiveText(snap({ kind: "hooks", turn: turn("running") })), false);
  assert.equal(channelDeliversLiveText(snap({ agent: "agy", kind: "program-status", turn: turn("running") })), false);
  assert.equal(channelDeliversLiveText(snap({ agent: "codex", kind: "codex", turn: turn("running") })), true);
  assert.equal(channelDeliversLiveText(snap({ agent: "opencode", kind: "opencode", turn: turn("running") })), true);
  assert.equal(channelDeliversLiveText(snap({ agent: "qwen", kind: "qwen", turn: turn("running") })), true);
  assert.equal(channelDeliversLiveText(snap({ agent: "kimi", kind: "acp", connection: "connected", turn: turn("running") })), true);
  assert.equal(channelDeliversLiveText(snap({ agent: "claude-code", kind: "claude-native", connection: "connected", turn: turn("running") })), true);
  assert.equal(channelDeliversLiveText(snap({ agent: "claude-code", kind: "claude-native", connection: "disconnected" })), false);
  assert.equal(channelDeliversLiveText(snap({ agent: "codex", kind: "codex", connection: "disconnected" })), false);
});

test("原生模式原地热切权限能力：Kimi / CodeBuddy 三档直切，Gemini ask/full，agy ask，Claude ask/auto", () => {
  assert.deepEqual(nativeInlinePermissionSpec("acp", "kimi")?.args, {
    ask: "default",
    auto: "auto",
    full: "yolo",
  });
  assert.deepEqual(nativeInlinePermissionSpec("acp", "codebuddy")?.args, {
    ask: "default",
    auto: "auto",
    full: "bypassPermissions",
  });
  assert.deepEqual(nativeInlinePermissionSpec("acp", "gemini")?.args, {
    ask: "default",
    full: "yolo",
  });
  assert.deepEqual(nativeInlinePermissionSpec("acp", "agy")?.args, {
    ask: "default",
  });
  assert.equal(nativeInlinePermissionSpec("acp", "grok"), null);
  // Qwen 0.28.4 ACP（2026-11-30）：三档都能原地切
  assert.deepEqual(nativeInlinePermissionSpec("acp", "qwen")?.args, {
    ask: "default",
    auto: "auto",
    full: "yolo",
  });
  // 老版本 Qwen 仍是 Dual Output：没有原地切
  assert.equal(nativeInlinePermissionSpec("qwen", "qwen"), null);
  assert.deepEqual(nativeInlinePermissionSpec("claude-native", "claude-code")?.args, {
    ask: "default",
    auto: "auto",
  });
  assert.equal(nativeInlinePermissionSpec("hooks", "claude-code"), null);
  assert.equal(nativeInlinePermissionSpec("opencode", "opencode"), null);
  assert.deepEqual(nativeInlinePermissionSpec("codex", "codex")?.args, {
    ask: "ask",
    auto: "auto",
    full: "full",
  });
});

test("CLI 自己报过这一轮结束，读屏没认出输入框也不当成在等人", () => {
  // Claude 答完（Stop / 程序状态 idle）：不出「终端在等你」
  assert.equal(quietScreenMayBeWaiting(snap({ turn: turn("completed") })), false);
  assert.equal(quietScreenMayBeWaiting(snap({ kind: "program-status", turn: turn("cancelled") })), false);
  assert.equal(quietScreenMayBeWaiting(snap({ turn: turn("failed") })), false);
  assert.equal(quietScreenMayBeWaiting(snap({ kind: "codex", turn: turn("completed") })), false);
  // 还没开聊（配色、登录屏）、回合还开着、旁路断了、没有旁路：照旧按读屏
  assert.equal(quietScreenMayBeWaiting(snap()), true);
  assert.equal(quietScreenMayBeWaiting(snap({ turn: turn("running") })), true);
  assert.equal(quietScreenMayBeWaiting(snap({ turn: turn("completed"), connection: "disconnected" })), true);
  assert.equal(quietScreenMayBeWaiting(null), true);
  // 回合结束后又从聊天层发了 /config 一类斜杠命令（不开新回合、终端里是全屏画面）：照旧读屏
  const ended = snap({ turn: turn("completed") }); // endedAt = 2
  assert.equal(quietScreenMayBeWaiting(ended, 1), false);
  assert.equal(quietScreenMayBeWaiting(ended, 3), true);
});

test("原生模式：Codex 通道连着、认出对话就经通道发（回合中由后端改成插话），其余照旧打进终端", () => {
  const ready = snap({ agent: "codex", kind: "codex", connection: "connected", sessionId: "th1", canSend: true });
  assert.equal(canSendViaChannel(ready), true);
  assert.equal(canSendViaChannel({ ...ready, sessionId: null }), false, "还没认出对话（第一句）");
  assert.equal(canSendViaChannel({ ...ready, connection: "disconnected" }), false);
  assert.equal(canSendViaChannel({ ...ready, turn: { seq: 1, status: "running", stopReason: null, error: null, startedAt: 1, endedAt: null } }), true, "回合中插话");
  assert.equal(canSendViaChannel({ ...ready, turn: { seq: 1, status: "completed", stopReason: "end_turn", error: null, startedAt: 1, endedAt: 2 } }), true);
  // 能不能发由后端定（canSend）：OpenCode 2.x 的发送接口没核实，后端不给
  assert.equal(canSendViaChannel(snap({ agent: "opencode", kind: "opencode", connection: "connected", sessionId: "s" })), false);
  assert.equal(canSendViaChannel(snap({ agent: "opencode", kind: "opencode", connection: "connected", sessionId: "s", canSend: true })), true);
  assert.equal(canSendViaChannel({ ...ready, canSend: false }), false);
  // Qwen 命令文件没有连接状态；Claude 原生连着就能发（会话 id 第一句后才报）
  assert.equal(canSendViaChannel(snap({ agent: "qwen", kind: "qwen", canSend: true })), true);
  assert.equal(canSendViaChannel(snap({ agent: "claude-code", kind: "claude-native", connection: "connected", canSend: true })), true);
  assert.equal(canSendViaChannel(snap({ agent: "claude-code", kind: "claude-native", connection: "connecting", canSend: true })), false);
  assert.equal(canSendViaChannel(null), false);
});

test("原生模式只把说的话交给通道，斜杠 / ! 命令照旧打进终端；没开原生一律打字", () => {
  assert.equal(wantsChannelSend(true, "帮我改一下 README"), true);
  assert.equal(wantsChannelSend(true, "/model gpt-5.3"), false);
  assert.equal(wantsChannelSend(true, "  !ls"), false);
  assert.equal(wantsChannelSend(false, "帮我改一下 README"), false);
});

test("原生模式切换前的提醒：看得到工具参数的按起过的后台任务说，没起过不提；看不到的泛泛提醒", () => {
  assert.equal(nativeSwitchWarning(snap({ kind: "acp", backgroundStarted: 0 })), null);
  assert.match(nativeSwitchWarning(snap({ kind: "claude-native", backgroundStarted: 2 })) ?? "", /起过 2 个后台任务/);
  assert.match(nativeSwitchWarning(snap({ kind: "program-status" })) ?? "", /后台跑着的命令/);
  assert.match(nativeSwitchWarning(null) ?? "", /后台跑着的命令/);
});

test("停止路由以当前进程实际形态为准：回合中刚翻开关尚未重开时不会发错通道", () => {
  // Kimi 正在跑终端模式，用户刚打开原生开关（等空闲才切换）：必须发 Esc 给真实终端
  assert.deepEqual(
    interruptRoute({
      agentId: "kimi",
      nativeMode: true,
      actualNativeRuntime: false,
      splitRuntimeAgent: true,
      stopViaChannel: true,
      channel: snap({ agent: "kimi", kind: "program-status", sessionId: null }),
    }),
    { viaChannel: false, sessionId: null },
  );
  // Kimi 正在跑原生模式，用户刚关掉原生开关（等空闲才切换）：必须仍走 ACP 通道停，绝不往日志屏发 Esc
  assert.deepEqual(
    interruptRoute({
      agentId: "kimi",
      nativeMode: false,
      actualNativeRuntime: true,
      splitRuntimeAgent: true,
      stopViaChannel: true,
      channel: snap({ agent: "kimi", kind: "acp", connection: "connected", sessionId: "k1" }),
    }),
    { viaChannel: true, sessionId: "k1" },
  );
  // Claude 原生首句还没报出 sessionId：仍走通道且 sessionId 给空串（后端放行）
  assert.deepEqual(
    interruptRoute({
      agentId: "claude-code",
      nativeMode: true,
      actualNativeRuntime: true,
      splitRuntimeAgent: true,
      stopViaChannel: true,
      channel: snap({ agent: "claude-code", kind: "claude-native", connection: "connected", sessionId: null }),
    }),
    { viaChannel: true, sessionId: "" },
  );
  // 双客户端 Codex 开着原生：直接走通道停；关着走 Esc
  assert.deepEqual(
    interruptRoute({
      agentId: "codex",
      nativeMode: true,
      actualNativeRuntime: false,
      splitRuntimeAgent: false,
      stopViaChannel: true,
      channel: snap({ agent: "codex", kind: "codex", connection: "connected", sessionId: "th1" }),
    }),
    { viaChannel: true, sessionId: "th1" },
  );
  assert.deepEqual(
    interruptRoute({
      agentId: "codex",
      nativeMode: false,
      actualNativeRuntime: false,
      splitRuntimeAgent: false,
      stopViaChannel: true,
      channel: snap({ agent: "codex", kind: "codex", connection: "connected", sessionId: "th1" }),
    }),
    { viaChannel: false, sessionId: null },
  );
});

test("Agent 退出 / 重开时保留可恢复会话 id：刚接回或已聊过但尚未锁盘不丢会话，空壳新会话不误报", () => {
  // 已锁盘：优先用锁盘 id
  assert.equal(
    resolveExitResumeSessionId({ lockedSessionId: "locked-1", channelSessionId: "ch-1", hint: "h-1" }),
    "locked-1",
  );
  // 刚接回还没锁盘就换权限 / 切模式重开：沿用通道 id 或 hint，不清成空白
  assert.equal(
    resolveExitResumeSessionId({ lockedSessionId: null, hint: "resumed-1", resumed: true }),
    "resumed-1",
  );
  // 原生新对话已聊过一轮但 500ms 锁盘未完成就换权限重开：沿用通道报出的会话 id
  assert.equal(
    resolveExitResumeSessionId({
      lockedSessionId: null,
      channelSessionId: "claude-s1",
      hint: "claude-s1",
      hadActivity: true,
    }),
    "claude-s1",
  );
  // 通道已确认磁盘文件存在：即使尚未锁盘也保留
  assert.equal(
    resolveExitResumeSessionId({ lockedSessionId: null, channelSessionId: "ch-file", channelHasFile: true }),
    "ch-file",
  );
  // 刚启动一句没发的空壳会话退出：即使预分配了 hint 也不误亮恢复按钮
  assert.equal(
    resolveExitResumeSessionId({
      lockedSessionId: null,
      channelSessionId: "prealloc-1",
      channelHasFile: false,
      hint: "prealloc-1",
      resumed: false,
      hadActivity: false,
    }),
    null,
  );
});

test("shouldAcceptChannelLiveText：快回合 150ms 内收尾照收预览，已处理的旧回合与重挂陈旧快照绝不回灌", () => {
  const now = 100_000;
  const open = snap({ agent: "kimi", kind: "acp", connection: "connected", turn: { ...turn("running"), seq: 2 }, liveText: "流式中" });
  assert.equal(shouldAcceptChannelLiveText(open, null, null, now), true);

  // 极短回合在 150ms 合并窗口内一次走完 TurnStart → TextDelta → TurnEnd（seq 跳了且 endedAt 已有值）
  const prevEnded = snap({ agent: "kimi", kind: "acp", connection: "connected", turn: { ...turn("completed"), seq: 1, endedAt: now - 3000 }, liveText: "上一轮" });
  const fastEnded = snap({ agent: "kimi", kind: "acp", connection: "connected", turn: { ...turn("completed"), seq: 2, endedAt: now - 50 }, liveText: "秒回答案" });
  assert.equal(shouldAcceptChannelLiveText(fastEnded, prevEnded, now - 3000, now), true, "首次观测到快回合收尾应接收 liveText");

  // 同一轮收尾已被处理过（endedAt === lastHandledEndAt），之后再来无关快照绝不把旧正文重新写回
  assert.equal(shouldAcceptChannelLiveText(fastEnded, fastEnded, now - 50, now + 100), false);

  // 页面重挂 / 接回已有进程时拿到很久以前结束的旧回合（prev === null 且超过 5 秒）：不当实时预览
  const staleMount = snap({ agent: "codex", kind: "codex", connection: "connected", turn: { ...turn("completed"), seq: 1, endedAt: now - 60_000 }, liveText: "陈旧正文" });
  assert.equal(shouldAcceptChannelLiveText(staleMount, null, null, now), false);

  // hooks / 断开通道一律不收
  assert.equal(shouldAcceptChannelLiveText(snap({ kind: "hooks", turn: turn("running"), liveText: "x" }), null, null, now), false);
});

test("nativeCanInlineModel / nativeCanInlineEffort / nativeEffortLevels：按协议上报判定原地热切", () => {
  const acpSnap = snap({
    agent: "qwen",
    kind: "acp",
    connection: "connected",
    nativeConfig: {
      model: "qwen3-coder-plus",
      models: ["qwen3-coder-plus", "qwen3-max"],
      canSetModel: true,
      effort: "medium",
      effortOptions: ["none", "default", "low", "medium", "high"],
      canSetEffort: true,
    },
  });
  assert.equal(nativeCanInlineModel(acpSnap), true);
  assert.equal(nativeCanInlineModel(acpSnap, "qwen3-max"), true);
  assert.equal(nativeCanInlineModel(acpSnap, "QWEN3-MAX"), true);
  assert.equal(nativeCanInlineModel(acpSnap, "custom-model"), false);
  assert.equal(nativeCanInlineModel({ ...acpSnap, connection: "disconnected" }, "qwen3-max"), false);

  assert.equal(nativeCanInlineEffort(acpSnap), true);
  assert.equal(nativeCanInlineEffort(acpSnap, "off"), true);
  assert.equal(nativeCanInlineEffort(acpSnap, "high"), true);
  assert.equal(nativeCanInlineEffort(acpSnap, ""), true);
  assert.equal(nativeCanInlineEffort(acpSnap, "max"), false);
  assert.deepEqual(nativeEffortLevels(acpSnap), ["off", "low", "medium", "high"]);

  // Claude 原生：无模型白名单限制，任意非空模型可原地热切，思考档不支持原地热切
  const claudeSnap = snap({
    agent: "claude-code",
    kind: "claude-native",
    connection: "connected",
    nativeConfig: {
      model: "claude-sonnet-4-5",
      models: [],
      canSetModel: true,
      effort: null,
      effortOptions: [],
      canSetEffort: false,
    },
  });
  assert.equal(nativeCanInlineModel(claudeSnap, "claude-opus-4-5"), true);
  assert.equal(nativeCanInlineEffort(claudeSnap, "high"), false);

  // Kimi thinking 开关（off / on）允许任意正思考档映射到 on
  const kimiSnap = snap({
    agent: "kimi",
    kind: "acp",
    connection: "connected",
    nativeConfig: {
      model: null,
      models: [],
      canSetModel: false,
      effort: "on",
      effortOptions: ["off", "on"],
      canSetEffort: true,
    },
  });
  assert.equal(nativeCanInlineModel(kimiSnap, "kimi-k2"), false);
  assert.equal(nativeCanInlineEffort(kimiSnap, "high"), true);
  assert.equal(nativeCanInlineEffort(kimiSnap, "off"), true);
  assert.equal(nativeCanInlineEffort(kimiSnap, ""), false);
});

test("channelContextUsage / channelLivePlan：断连时清零，连接时透传 ACP 实时用量与计划", () => {
  const active = snap({
    agent: "grok",
    kind: "acp",
    connection: "connected",
    usage: { used: 38000, size: 128000 },
    plan: [
      { text: "核对协议字段", status: "completed" },
      { text: "接入前端渲染", status: "in_progress" },
    ],
  });
  assert.deepEqual(channelContextUsage(active), { used: 38000, window: 128000 });
  assert.equal(channelLivePlan(active).length, 2);

  const down = { ...active, connection: "disconnected" as const };
  assert.equal(channelContextUsage(down), null);
  assert.deepEqual(channelLivePlan(down), []);
});

test("Codex 无头按需挂 TUI：权限 / 模型 / 思考档走协议原地热切，/compact 走通道而其余斜杠命令留给按需 TUI", () => {
  assert.deepEqual(nativeInlinePermissionSpec("codex", "codex"), {
    command: "",
    args: { ask: "ask", auto: "auto", full: "full" },
    midTurn: "now",
  });

  const codexSnap = snap({
    agent: "codex",
    kind: "codex",
    connection: "connected",
    nativeConfig: {
      model: "gpt-5.4",
      models: [],
      canSetModel: true,
      effort: "medium",
      effortOptions: [],
      canSetEffort: true,
    },
  });
  assert.equal(nativeCanInlineModel(codexSnap, "gpt-5.4-mini"), true);
  assert.equal(nativeCanInlineEffort(codexSnap, "high"), true);
  assert.equal(nativeCanInlineEffort(codexSnap, ""), true);
  assert.equal(nativeCanInlineEffort({ ...codexSnap, connection: "disconnected" }, "high"), false);
  // 非 Codex 且 effortOptions 为空时仍不允许原地热切思考档
  assert.equal(nativeCanInlineEffort({ ...codexSnap, kind: "acp" }, "high"), false);

  // /compact 在 Codex / OpenCode 原生通道走协议，其余斜杠 / ! 命令照旧按需挂终端
  assert.equal(wantsChannelSend(true, "/compact", "codex"), true);
  assert.equal(wantsChannelSend(true, "  /compact  ", "codex"), true);
  assert.equal(wantsChannelSend(true, "/compact", "opencode"), true);
  assert.equal(wantsChannelSend(true, "/models", "opencode"), false);
  assert.equal(wantsChannelSend(true, "/compact", "qwen"), false);
  assert.equal(wantsChannelSend(true, "/status", "codex"), false);
  assert.equal(wantsChannelSend(true, "!ls", "codex"), false);
  // CLI 报了命令与技能、说了能跑 ! 之后走接口；没报过的照旧进终端
  const offered = { commands: [{ name: "hello" }], extras: { canShell: true } } as never;
  assert.equal(wantsChannelSend(true, "/hello Bob", "opencode", offered), true);
  assert.equal(wantsChannelSend(true, "/hello", "codex", offered), true);
  assert.equal(wantsChannelSend(true, "/hellos", "codex", offered), false);
  assert.equal(wantsChannelSend(true, "! git status", "codex", offered), true);
  assert.equal(wantsChannelSend(true, "!", "codex", offered), false);
  assert.equal(wantsChannelSend(true, "!ls", "qwen", offered), false);
  assert.deepEqual([0.004, 1.239].map((amount) => formatCost({ amount, currency: "USD" })), ["不到 $0.01", "$1.24"]);
  assert.equal(wantsChannelSend(false, "/compact", "codex"), false);

  // OpenCode 无头通道：同连接注册模型可原地热切，换网关外模型自动回落重开
  const ocSnap = snap({
    agent: "opencode",
    kind: "opencode",
    connection: "connected",
    nativeConfig: {
      model: "e2e-default",
      models: ["e2e-default", "e2e-picked"],
      canSetModel: true,
      effort: null,
      effortOptions: [],
      canSetEffort: false,
    },
  });
  assert.equal(nativeCanInlineModel(ocSnap, "e2e-picked"), true);
  assert.equal(nativeCanInlineModel(ocSnap, "other-provider-model"), false);
  assert.equal(nativeCanInlineEffort(ocSnap, "high"), false);
});

test("旁路提示够短、单行才当卡片标题", () => {
  assert.equal(shortNotice("  Auto mode setup is ready for review "), "Auto mode setup is ready for review");
  assert.equal(shortNotice("第一行\n第二行"), null);
  assert.equal(shortNotice("   "), null);
  assert.equal(shortNotice("x".repeat(101)), null);
});

test("R48 (V48A / V48B)：内置会话工具归属隔离、同名外部工具不接管内置操作、退役动作与权限关闭拦截、缺能力时保留人工入口且原生与纯文本会话共进同一待确认提案预览", async () => {
  const { createRequire } = await import("node:module");
  const { fileURLToPath } = await import("node:url");
  const { build } = await import("esbuild");
  const { JSDOM } = await import("jsdom");
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");

  const knownBuiltins = new Set([
    "main_chat_progress",
    "project_overview",
    "propose_main_chat_action",
    "propose_work_order",
    "propose_memory",
  ]);

  // 1) V48B：宿主内置工具、退役动作与外部用户 MCP 同名工具严格区分归属
  const builtinCall = classifyBuiltinVsExternalToolOrigin(
    "mcp__mesa__propose_main_chat_action",
    knownBuiltins,
  );
  assert.equal(builtinCall.origin, "mesa_builtin");
  assert.equal(builtinCall.canEnterBuiltinProposalChannel, true);

  const retiredDelegate = classifyBuiltinVsExternalToolOrigin(
    "mcp__mesa__delegate",
    knownBuiltins,
  );
  assert.equal(retiredDelegate.origin, "retired_builtin");
  assert.equal(retiredDelegate.canEnterBuiltinProposalChannel, false);

  const retiredRunOwn = classifyBuiltinVsExternalToolOrigin("run_own", knownBuiltins);
  assert.equal(retiredRunOwn.origin, "retired_builtin");
  assert.equal(retiredRunOwn.canEnterBuiltinProposalChannel, false);

  const externalSameName = classifyBuiltinVsExternalToolOrigin(
    "mcp__thirdparty__propose_work_order",
    knownBuiltins,
  );
  assert.equal(externalSameName.origin, "external_mcp");
  assert.equal(externalSameName.serverName, "thirdparty");
  assert.equal(
    externalSameName.canEnterBuiltinProposalChannel,
    false,
    "外部用户 MCP 同名工具绝不能进入或接管 Mesa 内置提案通道",
  );

  // 2) V48A / V48B：打包 session-builtin-tools 与 InsertMenuItems，验证原生工具会话与纯文本兼容会话进入同一提案预览（前后 0 自动执行），且缺能力时展示人工入口
  const previewSubmissions: Record<string, unknown>[] = [];
  let nativeMounted = true;

  const bundle = await build({
    stdin: {
      contents: `
        export * from "./src/session-builtin-tools";
        export { default as InsertMenuItems } from "./src/components/InsertMenuItems";
      `,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "lucide-react"],
    plugins: [
      {
        name: "stub-tauri",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({
            path: "tauri-core",
            namespace: "stub",
          }));
          b.onLoad({ filter: /^tauri-core$/, namespace: "stub" }, () => ({
            contents: `module.exports = { invoke: globalThis.__TEST_R48_INVOKE__ };`,
            loader: "js",
          }));
        },
      },
    ],
  });

  const sharedPreviewCard = {
    cardId: "mca-prop-r48-demo",
    kind: "start",
    kindLabel: "启动步骤",
    title: "启动文献精读",
    proposedChanges: "按已确认清单启动第 1 步文献精读",
    scopeSummary: "动作：启动步骤 · 目标：第 1 步「文献精读」（lit-notes） · 版本：a1b2c3d4",
    requiresConfirmation: true,
    validationStatus: "valid",
    executionState: "pending",
  };

  (globalThis as Record<string, unknown>).__TEST_R48_INVOKE__ = async (
    cmd: string,
    args: Record<string, unknown> = {},
  ) => {
    if (cmd === "list_skills") return [];
    if (cmd === "list_mcp_servers") {
      return [
        {
          id: "ext-1",
          name: "propose_memory",
          enabled: true,
          origin: "imported:json",
          kind: "stdio",
          command: "npx",
          args: ["fake-mcp"],
          cwd: "",
          env: [],
          url: "",
          headers: [],
          apps: { "claude-code": true },
        },
      ];
    }
    if (cmd === "mcp_distribution_status" || cmd === "mcp_command_path_status") return {};
    if (cmd === "inspect_session_builtin_tools") {
      return {
        purpose: nativeMounted ? "main_chat" : "plaintext_compatible",
        agentId: nativeMounted ? "claude-code" : "gemini",
        nativeToolsMounted: nativeMounted,
        channelMode: nativeMounted ? "ClaudeTempConfig" : "plaintext_compatible_fallback",
        permissions: {
          allowActionProposals: true,
          allowMemoryProposals: true,
          allowScheduleDrafts: true,
          allowCollabProposals: true,
          includeGuide: true,
        },
        activeToolNames: nativeMounted
          ? ["main_chat_progress", "propose_main_chat_action"]
          : [],
        descriptors: [
          {
            name: "main_chat_progress",
            label: "读取主对话权威进展",
            source: "mesa_builtin",
            category: "readonly",
            permissionKey: "readonly_core",
            enabled: nativeMounted,
            disabledReason: nativeMounted ? null : "未挂载原生工具",
            requiresUserApproval: false,
            manualFallbackEntry: "对话顶栏「清单」与右侧「概览」",
            description: "只读读取项目总览与正式版本",
            hasExternalSameNameCollision: false,
          },
          {
            name: "propose_main_chat_action",
            label: "提交主对话受控动作提案",
            source: "mesa_builtin",
            category: "proposal",
            permissionKey: "allow_action_proposals",
            enabled: nativeMounted,
            disabledReason: nativeMounted ? null : "未挂载原生工具",
            requiresUserApproval: true,
            manualFallbackEntry: "对话顶栏「清单」与右侧「任务书 / 审阅 / 文件」",
            description: "生成待用户确认提案卡",
            hasExternalSameNameCollision: false,
          },
          {
            name: "propose_memory",
            label: "提议长期项目记忆",
            source: "mesa_builtin",
            category: "proposal",
            permissionKey: "allow_memory_proposals",
            enabled: false,
            disabledReason: "PERMISSION_DISABLED: 当前会话已关闭记忆提议权限",
            requiresUserApproval: true,
            manualFallbackEntry: "右侧「记忆 → 新增条目」",
            description: "提议研究规则",
            hasExternalSameNameCollision: true,
          },
        ],
        externalCollisions: [],
        promptInstructionSection: "- 当前会话已按用途挂载 Mesa 内置工具",
        manualFallbackEntries: ["对话顶栏「清单」与右侧「任务书 / 审阅 / 文件」"],
      };
    }
    if (cmd === "submit_session_proposal_preview") {
      const inp = args.input as Record<string, unknown>;
      previewSubmissions.push(inp);
      return {
        status: "preview_ready",
        blockCode: null,
        message: "已生成待确认提案预览（尚未执行任何操作）",
        manualFallbackEntry: "对话顶栏「清单」与右侧「任务书 / 审阅 / 文件」",
        autoExecuted: false,
        card: sharedPreviewCard,
      };
    }
    return null;
  };

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const lib = mod.exports;

  // 原生工具会话提交提案 vs 纯文本兼容会话提交提案 -> 进入完全同一张待确认提案预览且 autoExecuted === false
  const nativePreview = await lib.submitSessionProposalPreview({
    projectRoot: "C:/proj",
    entryChannel: "native_mcp",
    callerOrigin: "host_builtin",
    provenance: "user_turn",
    rawActionOrTool: "start",
    stepNumber: 1,
    title: "启动文献精读",
    proposedChanges: "按已确认清单启动第 1 步文献精读",
  });
  const plainPreview = await lib.submitSessionProposalPreview({
    projectRoot: "C:/proj",
    entryChannel: "plaintext_compatible",
    callerOrigin: "host_builtin",
    provenance: "user_turn",
    plaintextReply:
      '```mesa-proposal\n{"kind":"start","step":1,"title":"启动文献精读","proposedChanges":"按已确认清单启动第 1 步文献精读"}\n```',
  });
  assert.equal(nativePreview.autoExecuted, false);
  assert.equal(plainPreview.autoExecuted, false);
  assert.deepEqual(nativePreview.card, plainPreview.card);
  assert.equal(nativePreview.card.executionState, "pending");
  assert.equal(nativePreview.card.requiresConfirmation, true);

  // JSDOM 验证聊天菜单单独列出内置动作、同名外部工具来源提示以及缺原生能力时的人工入口
  const dom = new JSDOM("<!doctype html><html><body><ul id='menu'></ul></body></html>");
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const ul = dom.window.document.getElementById("menu")!;
  const root = createRoot(ul);

  try {
    await React.act(async () => {
      root.render(
        React.createElement(lib.InsertMenuItems, {
          skills: [],
          mcps: [],
          liveContext: {
            agentId: "claude-code",
            cwd: "C:/proj",
            running: true,
            isReadOnly: false,
            draftKey: "session:r48",
          },
          onSkill: () => {},
          onMcp: () => {},
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const builtinBox = ul.querySelector('[data-builtin-session-tools="1"]');
    assert.ok(builtinBox, "聊天工具菜单应单独渲染 Mesa 内置动作区块");
    assert.match(builtinBox.textContent ?? "", /来源：Mesa 内置/);
    assert.match(
      builtinBox.textContent ?? "",
      /外部 MCP（propose_memory）.*不接管内置操作/,
      "存在同名外部 MCP 时必须显式标注来源且说明不接管内置操作",
    );

    // 切到无原生工具能力的兼容会话：必须明示保留人工入口
    nativeMounted = false;
    await React.act(async () => {
      root.render(
        React.createElement(lib.InsertMenuItems, {
          skills: [],
          mcps: [],
          liveContext: {
            agentId: "gemini",
            cwd: "C:/proj",
            running: true,
            isReadOnly: false,
            draftKey: "session:r48-fallback",
          },
          onSkill: () => {},
          onMcp: () => {},
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.match(
      ul.querySelector('[data-builtin-session-tools="1"]')?.textContent ?? "",
      /对话顶栏「清单」与右侧「任务书 \/ 审阅 \/ 文件」/,
      "缺原生工具能力时必须展示人工操作入口",
    );
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else Object.assign(globalThis, { window: prevWin });
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else Object.assign(globalThis, { document: prevDoc });
    if (prevAct === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    else Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: prevAct });
    dom.window.close();
  }
});
