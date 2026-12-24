import assert from "node:assert/strict";
import test from "node:test";
import {
  activityCaretMotion,
  chatStatus,
  chatStatusParts,
  settleStatus,
  statusCaretMotion,
  thinkingHeadline,
  STATUS_MIN_DWELL_MS,
} from "../src/chat-status.ts";
import type { BlockDto, ChatMessageDto } from "../src/types.ts";

const msg = (role: string, blocks: BlockDto[]): ChatMessageDto => ({ role, blocks, timestamp: null, usage: null });
const text = (t: string): BlockDto => ({ kind: "text", text: t, toolName: null });
const use = (name: string, input: unknown, callId?: string): BlockDto => ({
  kind: "tool_use",
  text: JSON.stringify(input),
  toolName: name,
  ...(callId ? { callId } : {}),
});
const result = (t: string, callId?: string): BlockDto => ({ kind: "tool_result", text: t, toolName: null, ...(callId ? { callId } : {}) });
const think = (t: string): BlockDto => ({ kind: "thinking", text: t, toolName: null });
const ask = msg("user", [text("帮我跑一下测试")]);

const base = { messages: [ask], activity: null, thinking: null, cwd: "/w", isWindows: false };

test("CLI 自己报的现状（程序状态）：比「思考中」多说了点什么才用原文", () => {
  assert.deepEqual(chatStatus({ ...base, statusLine: "Connection failed | Retrying (1/15)" }), {
    kind: "cli",
    text: "Connection failed | Retrying (1/15)",
  });
  assert.deepEqual(chatStatus({ ...base, statusLine: "Waiting for response…" }), { kind: "waiting", text: "思考中" });
  // 旁路的工具、思考摘要在它前面
  assert.equal(chatStatus({ ...base, statusLine: "x", thinking: "**读配置**" }).kind, "thinking");
  // 压缩时别的都停着：压缩提示盖过先前留下的思考摘要
  const thought: ChatMessageDto[] = [
    { role: "user", timestamp: null, usage: null, blocks: [{ kind: "text", text: "继续", toolName: null }] },
    { role: "assistant", timestamp: null, usage: null, blocks: [{ kind: "thinking", text: "**先看测试**", toolName: null }] },
  ];
  assert.equal(chatStatus({ ...base, messages: thought }).kind, "thinking");
  assert.deepEqual(chatStatus({ ...base, messages: thought, statusLine: "正在压缩上下文…" }), { kind: "cli", text: "正在压缩上下文…" });
});

test("什么都还没有：刚发出就写「思考中」，和 M▁ 同一帧出（2026-10-26）", () => {
  assert.deepEqual(chatStatus(base), { kind: "waiting", text: "思考中" });
});

test("状态字最短停留：停够才换，期间来的只留最新一条", () => {
  const think = { kind: "waiting" as const, text: "思考中" };
  const readA = { kind: "tool" as const, text: "读取 a.ts" };
  const readB = { kind: "tool" as const, text: "读取 b.ts" };
  const first = settleStatus(null, think, 0);
  assert.deepEqual(first, { shown: { status: think, at: 0 }, retryInMs: null }, "第一条马上出");
  // 300ms 来了 a：还没停够，照旧显示「思考中」，约好到点再来
  const early = settleStatus(first.shown, readA, 300);
  assert.equal(early.shown, first.shown);
  assert.equal(early.retryInMs, STATUS_MIN_DWELL_MS - 300);
  // 到点时最新的已经是 b：直接换成 b，a 跳过
  const due = settleStatus(early.shown, readB, STATUS_MIN_DWELL_MS);
  assert.deepEqual(due, { shown: { status: readB, at: STATUS_MIN_DWELL_MS }, retryInMs: null });
  // 同一条再来不算换，不重新计时
  assert.equal(settleStatus(due.shown, { ...readB }, STATUS_MIN_DWELL_MS + 50).shown, due.shown);
});

test("M▁ 光标的五态物理编舞：在想呼吸、查阅扫描、写文件步进、跑命令脉冲、等你确认锁定", () => {
  assert.equal(statusCaretMotion("waiting", false), "thinking");
  assert.equal(statusCaretMotion("thinking", false), "thinking");
  assert.equal(statusCaretMotion("cli", false), "thinking");
  assert.equal(statusCaretMotion("tool", false), "cmd");
  assert.equal(statusCaretMotion("plan", false), "cmd");
  assert.equal(statusCaretMotion("tool", false, "read"), "read");
  assert.equal(statusCaretMotion("tool", false, "edit"), "write");
  assert.equal(statusCaretMotion("tool", true, "edit"), "steady");
  assert.equal(activityCaretMotion("search"), "read");
  assert.equal(activityCaretMotion("write"), "write");
  assert.equal(activityCaretMotion("run"), "cmd");
  assert.equal(activityCaretMotion("ask"), "steady");
});

test("旁路报来正在跑的工具：说在做的事，不说工具原名", () => {
  const s = chatStatus({ ...base, activity: { name: "Bash", input: JSON.stringify({ command: "npm test" }) } });
  assert.deepEqual(s, { kind: "tool", text: "运行 npm test" });
  const say = (activity: { name: string; input: string }, cwd = "/w", isWindows = false) =>
    chatStatus({ ...base, activity, cwd, isWindows }).text;
  assert.equal(say({ name: "Read", input: JSON.stringify({ file_path: "/w/src/a.ts" }) }), "读取 a.ts");
  assert.equal(say({ name: "mcp__blender__get_scene_info", input: "{}" }), "调用 blender · get_scene_info");
  assert.equal(
    say({ name: "commandExecution", input: JSON.stringify({ command: "/bin/zsh -lc 'cargo test'" }) }),
    "运行 cargo test",
  );
  // 补丁一次改几个文件
  const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** Add File: b.ts\n+z\n*** End Patch";
  assert.equal(say({ name: "apply_patch", input: JSON.stringify({ input: patch }) }), "编辑 a.ts 等 2 个文件");
  // Windows 路径按 Windows 方言相对化
  assert.equal(
    say({ name: "Edit", input: JSON.stringify({ file_path: "C:\\w\\src\\b.ts" }) }, "C:\\w", true),
    "编辑 b.ts",
  );
});

test("过程里已经有那一行在动：状态行不重复，只说计划里在做的一项", () => {
  const running = [ask, msg("assistant", [use("Bash", { command: "npm test" }, "c1")])];
  assert.deepEqual(chatStatus({ ...base, messages: running, activity: { name: "Bash", input: "{}" } }), { kind: "tool", text: null });
  const plan = msg("assistant", [
    use("TodoWrite", { todos: [
      { content: "跑测试", activeForm: "正在跑测试", status: "in_progress" },
      { content: "修报错", activeForm: "正在修报错", status: "pending" },
    ] }, "p1"),
  ]);
  const withPlan = [ask, plan, msg("user", [result("ok", "p1")]), msg("assistant", [use("Bash", { command: "npm test" }, "c1")])];
  assert.deepEqual(chatStatus({ ...base, messages: withPlan }), { kind: "plan", text: "正在跑测试" });
  // 工具跑完、还没开始下一步：说计划里那一项
  const done = [...withPlan, msg("user", [result("pass", "c1")])];
  assert.deepEqual(chatStatus({ ...base, messages: done }), { kind: "plan", text: "正在跑测试" });
});

test("简洁：步骤没列出来，正在跑的由状态行说；旁路没报就用会话文件里还没回结果的那一步", () => {
  const running = [ask, msg("assistant", [use("Bash", { command: "npm test" }, "c1")])];
  const hidden = { ...base, messages: running, stepsHidden: true };
  assert.deepEqual(chatStatus(hidden), { kind: "tool", text: "运行 npm test" });
  assert.deepEqual(chatStatusParts(hidden), {
    motion: "cmd", verb: "运行", target: "npm test", targetKind: "cmd", note: null, added: null, removed: null,
  });
  // 旁路报的更准：以它为准
  const activity = { name: "Read", input: JSON.stringify({ file_path: "/w/a.ts" }) };
  assert.equal(chatStatus({ ...hidden, activity }).text, "读取 a.ts");
  // 跑完了、下一步还没来：回到思考中
  const done = [...running, msg("user", [result("pass", "c1")])];
  assert.deepEqual(chatStatus({ ...hidden, messages: done }), { kind: "waiting", text: "思考中" });
});

test("思考：旁路的摘要优先，取小标题或第一句；会话里刚落盘的一段思考兜底", () => {
  assert.deepEqual(chatStatus({ ...base, thinking: "**规划修复步骤**\n\n先看调用方" }), { kind: "thinking", text: "规划修复步骤" });
  assert.equal(thinkingHeadline("The user wants tests run. I'll start with npm."), "The user wants tests run");
  assert.equal(thinkingHeadline("先确认 latestToolName 的调用方。然后改"), "先确认 latestToolName 的调用方");
  assert.equal(thinkingHeadline("  \n## 看看目录\n细节"), "看看目录");
  assert.equal(thinkingHeadline(""), null);
  assert.equal([...(thinkingHeadline("长".repeat(80)) ?? "")].length, 49, "过长截断加省略号");
  const thought = [ask, msg("assistant", [think("想一想先读哪个文件。再说")])];
  assert.deepEqual(chatStatus({ ...base, messages: thought }), { kind: "thinking", text: "想一想先读哪个文件" });
  // 思考之后已经动手了：不再拿那段思考说事
  const acted = [ask, msg("assistant", [think("想一想"), use("Read", { file_path: "/w/a" }, "r1")]), msg("user", [result("x", "r1")])];
  assert.deepEqual(chatStatus({ ...base, messages: acted }), { kind: "waiting", text: "思考中" });
});

test("只看最后一句提问之后：上一轮没回结果的调用不算这一轮在跑", () => {
  const prev = msg("assistant", [use("Bash", { command: "sleep 9" }, "old")]);
  const s = chatStatus({ ...base, messages: [msg("user", [text("上一问")]), prev, ask] });
  assert.deepEqual(s, { kind: "waiting", text: "思考中" });
});

test("Claude Code 的 Task 清单跨轮共用：发了「继续」后这一轮没动计划，状态行仍说进行中那一项", () => {
  // 2026-10-22 实证：任务在上一轮建好、标成进行中，人发「继续」后终端转圈行写「检索候选…」，聊天层只剩光标
  const earlier = [
    msg("user", [text("读 TASK.md，按简报做到完成标准")]),
    msg("assistant", [
      use("TaskCreate", { subject: "检索候选文献并去重", activeForm: "检索候选" }, "t1"),
      use("TaskCreate", { subject: "逐条筛选与字段补全", activeForm: "筛选并补字段" }, "t2"),
    ]),
    msg("user", [result("Task #3 created successfully: 检索候选文献并去重", "t1"), result("Task #4 created successfully: 逐条筛选与字段补全", "t2")]),
    msg("assistant", [use("TaskUpdate", { taskId: "3", status: "in_progress" }, "u1")]),
    msg("user", [result("Updated task #3 status", "u1")]),
  ];
  const resumed = [
    ...earlier,
    msg("user", [text("继续")]),
    msg("assistant", [use("Bash", { command: "python fetch_oa.py" }, "c9")]),
  ];
  assert.deepEqual(chatStatus({ ...base, messages: resumed }), { kind: "plan", text: "检索候选" });
  // 这一轮自己更新过计划时以这一轮为准（全部做完就不再说）
  const finished = [
    ...resumed,
    msg("user", [result("ok", "c9")]),
    msg("assistant", [use("TodoWrite", { todos: [{ content: "检索候选文献并去重", status: "completed" }] }, "p9")]),
    msg("user", [result("ok", "p9")]),
    msg("assistant", [use("Bash", { command: "ls" }, "c10")]),
  ];
  assert.deepEqual(chatStatus({ ...base, messages: finished }), { kind: "tool", text: null });
});

test("chatStatusParts：把思考摘要、文件增删、命令胶囊与等你确认拆成结构化片段", () => {
  assert.deepEqual(chatStatusParts({ ...base, thinking: "**梳理碱性 HER 判据**\n细节" }), {
    motion: "thinking",
    verb: "思考中",
    target: "梳理碱性 HER 判据",
    targetKind: "thought",
  });
  assert.deepEqual(
    chatStatusParts({
      ...base,
      activity: {
        name: "Edit",
        input: JSON.stringify({ file_path: "/w/manuscript/02.qmd", old_string: "a\nb", new_string: "a\nc\nd" }),
      },
    }),
    {
      motion: "write",
      verb: "编辑",
      target: "02.qmd",
      targetKind: "file",
      note: null,
      added: 2,
      removed: 1,
    },
  );
  assert.deepEqual(
    chatStatusParts({
      ...base,
      activity: { name: "Read", input: JSON.stringify({ file_path: "/w/papers/included.json" }) },
    }),
    {
      motion: "read",
      verb: "读取",
      target: "included.json",
      targetKind: "file",
      note: null,
      added: null,
      removed: null,
    },
  );
  assert.deepEqual(
    chatStatusParts({
      ...base,
      activity: { name: "Bash", input: JSON.stringify({ command: "python3 scripts/lit_records.py --verify" }) },
    }),
    {
      motion: "cmd",
      verb: "运行",
      target: "python3 scripts/lit_records.py --verify",
      targetKind: "cmd",
      note: null,
      added: null,
      removed: null,
    },
  );
  assert.deepEqual(chatStatusParts(base, chatStatus(base), "等你确认是否信任这个目录"), {
    motion: "steady",
    verb: "等你确认",
    awaiting: true,
    target: "是否信任这个目录",
    targetKind: "plain",
  });
  // 多工具并行时在状态行标出并行总数
  const parallel = [
    { name: "Read", input: JSON.stringify({ file_path: "/w/src/a.ts" }) },
    { name: "Read", input: JSON.stringify({ file_path: "/w/src/b.ts" }) },
    { name: "Grep", input: JSON.stringify({ pattern: "foo" }) },
  ];
  assert.deepEqual(chatStatus({ ...base, activity: parallel[2], activities: parallel }), {
    kind: "tool",
    text: "搜索 foo 等 3 项",
  });
  assert.equal(chatStatusParts({ ...base, activity: parallel[2], activities: parallel }).note, "共 3 项并行");
});
