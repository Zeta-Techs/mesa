import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyLauncherInput,
  closeRightPaneModule,
  createInitialRightPaneState,
  extractSessionTouchedFiles,
  extractSessionWorkItems,
  formatDiffReviewComments,
  isLoopbackPreviewUrl,
  openRightPaneModule,
  previewUrlForPort,
  resolveOverviewTriggerAction,
  setTerminalDockMode,
  shouldHideTreeNoise,
  sortPreviewPorts,
  toggleRightPaneModule,
  toggleRightPaneOpen,
} from "../src/right-pane.ts";
import type { ChatMessageDto, PortInfoDto } from "../src/types.ts";

test("按需动态标签：打开去重、关闭切相邻、全关回空态启动页", () => {
  let s = createInitialRightPaneState();
  assert.equal(s.open, false);
  assert.deepEqual(s.tabs, []);
  assert.equal(s.active, "empty");

  // 空态打开右栏 → 进空态启动页
  s = toggleRightPaneOpen(s);
  assert.equal(s.open, true);
  assert.equal(s.active, "empty");

  // 按需打开改动与文件，再重复打开改动不重复建标签
  s = openRightPaneModule(s, "git");
  s = openRightPaneModule(s, "files");
  s = openRightPaneModule(s, "git");
  assert.deepEqual(s.tabs, ["git", "files"]);
  assert.equal(s.active, "git");

  // 关闭当前激活的 git → 切到 files
  s = closeRightPaneModule(s, "git");
  assert.deepEqual(s.tabs, ["files"]);
  assert.equal(s.active, "files");

  // 关完最后一个标签 → 自动回落空态启动页
  s = closeRightPaneModule(s, "files");
  assert.deepEqual(s.tabs, []);
  assert.equal(s.active, "empty");
});

test("收起再开恢复上次激活标签；快捷键翻转当前模块", () => {
  let s = createInitialRightPaneState({ savedTabs: ["git", "files", "invalid_id"] });
  assert.deepEqual(s.tabs, ["git", "files"]);
  s = openRightPaneModule(s, "files");
  s = toggleRightPaneOpen(s);
  assert.equal(s.open, false);

  s = toggleRightPaneOpen(s);
  assert.equal(s.open, true);
  assert.equal(s.active, "files");

  // 再按一次 files 快捷键 → 收起
  s = toggleRightPaneModule(s, "files");
  assert.equal(s.open, false);

  // 按 aside 快捷键 → 直接打开并激活 aside
  s = toggleRightPaneModule(s, "aside");
  assert.equal(s.open, true);
  assert.equal(s.active, "aside");
  assert.deepEqual(s.tabs, ["git", "files", "aside"]);

  // 支持 schedules 定时任务模块开合与持久化恢复
  s = openRightPaneModule(s, "schedules");
  assert.equal(s.active, "schedules");
  assert.ok(s.tabs.includes("schedules"));
  const restored = createInitialRightPaneState({ savedTabs: ["schedules", "overview"], open: true });
  assert.deepEqual(restored.tabs, ["schedules", "overview"]);
  assert.equal(restored.active, "schedules");
});

test("resolveOverviewTriggerAction：右侧任务栏关闭时切独立无标签概览侧栏，右栏打开时转为浮窗", () => {
  assert.equal(resolveOverviewTriggerAction({ open: false, active: "files" }), "toggle_drawer");
  assert.equal(resolveOverviewTriggerAction({ open: false, active: "empty" }), "toggle_drawer");
  assert.equal(resolveOverviewTriggerAction({ open: true, active: "empty" }), "toggle_popover");
  assert.equal(resolveOverviewTriggerAction({ open: true, active: "overview" }), "toggle_popover");
  assert.equal(resolveOverviewTriggerAction({ open: true, active: "files" }), "toggle_popover");
  assert.equal(resolveOverviewTriggerAction({ open: true, active: "research" }), "toggle_popover");
  assert.equal(resolveOverviewTriggerAction({ open: true, active: "schedules" }), "toggle_popover");
});

test("辅助终端支持右栏与底部停靠切换", () => {
  let s = openRightPaneModule(createInitialRightPaneState(), "terminal");
  assert.deepEqual(s.tabs, ["terminal"]);
  assert.equal(s.terminalDock, "right");

  s = setTerminalDockMode(s, "bottom");
  assert.equal(s.terminalDock, "bottom");
  assert.equal(s.bottomTerminalOpen, true);
  assert.deepEqual(s.tabs, []);
  assert.equal(s.active, "empty");

  // 底部停靠时切换 terminal 只翻转底栏，不新增右栏标签
  s = toggleRightPaneModule(s, "terminal");
  assert.equal(s.bottomTerminalOpen, false);
  s = openRightPaneModule(s, "terminal");
  assert.equal(s.bottomTerminalOpen, true);
  assert.deepEqual(s.tabs, []);

  // 移回右侧
  s = setTerminalDockMode(s, "right");
  assert.equal(s.terminalDock, "right");
  assert.equal(s.bottomTerminalOpen, false);
  assert.deepEqual(s.tabs, ["terminal"]);
  assert.equal(s.active, "terminal");
});

test("启动页输入分类：识别端口简写、localhost、完整 URL 与普通文件名搜索", () => {
  assert.deepEqual(classifyLauncherInput("  "), { kind: "empty" });
  assert.deepEqual(classifyLauncherInput(":5173"), {
    kind: "url",
    url: "http://localhost:5173",
    display: "localhost:5173",
  });
  assert.deepEqual(classifyLauncherInput(":3000/report"), {
    kind: "url",
    url: "http://localhost:3000/report",
    display: "localhost:3000/report",
  });
  assert.deepEqual(classifyLauncherInput("localhost:8501"), {
    kind: "url",
    url: "http://localhost:8501",
    display: "localhost:8501",
  });
  assert.deepEqual(classifyLauncherInput("https://example.com/demo"), {
    kind: "url",
    url: "https://example.com/demo",
    display: "example.com/demo",
  });
  assert.deepEqual(classifyLauncherInput("comparison.md"), {
    kind: "search",
    query: "comparison.md",
  });
});

test("默认隐藏常见缓存目录，开启 showHidden 后显示，不影响普通目录与文件", () => {
  assert.equal(shouldHideTreeNoise("__pycache__", true, false), true);
  assert.equal(shouldHideTreeNoise("node_modules", true, false), true);
  assert.equal(shouldHideTreeNoise("__pycache__", true, true), false);
  assert.equal(shouldHideTreeNoise("__pycache__", false, false), false);
  assert.equal(shouldHideTreeNoise("src", true, false), false);
});

test("extractSessionTouchedFiles 从对话工具调用提取最新修改的文件并去重", () => {
  const messages: ChatMessageDto[] = [
    {
      role: "assistant",
      timestamp: null,
      usage: null,
      blocks: [
        { kind: "tool_use", toolName: "Read", text: '{"file_path":"/repo/README.md"}', isError: false },
        { kind: "tool_use", toolName: "Write", text: '{"file_path":"/repo/docs/note.md"}', isError: false },
      ],
    },
    {
      role: "assistant",
      timestamp: null,
      usage: null,
      blocks: [
        { kind: "tool_use", toolName: "Edit", text: '{"file_path":"src/app.ts"}', isError: false },
        {
          kind: "tool_use",
          toolName: "apply_patch",
          text: "*** Begin Patch\n*** Update File: /repo/docs/note.md\n@@\n*** Add File: src/new.ts\n*** End Patch",
          isError: false,
        },
      ],
    },
  ];
  const files = extractSessionTouchedFiles(messages, "/repo", false);
  assert.deepEqual(
    files.map((f) => f.rel),
    ["docs/note.md", "src/new.ts", "src/app.ts"],
  );
  assert.equal(files[0].name, "note.md");
});

test("formatDiffReviewComments 整理行内批注为可读消息；sortPreviewPorts 按归属排序去重", () => {
  assert.equal(formatDiffReviewComments([]), "");
  assert.equal(
    formatDiffReviewComments([
      { id: "1", file: "src/a.ts", line: 14, text: "把下限改成 340" },
      { id: "2", file: "README.md", line: null, text: "补充快捷键说明" },
      { id: "3", file: "ignored.ts", line: 1, text: "   " },
    ]),
    "请按我在改动里的批注修改：\n- src/a.ts:L14：把下限改成 340\n- README.md：补充快捷键说明",
  );

  const ports: PortInfoDto[] = [
    { port: 8080, pid: 1, process: "node", cwd: null, ownerKind: "other", ownerLabel: "其他" },
    { port: 5173, pid: 2, process: "vite", cwd: "/repo", ownerKind: "project", ownerLabel: "本项目" },
    { port: 5173, pid: 3, process: "vite", cwd: "/repo", ownerKind: "workspace", ownerLabel: "工作区" },
  ];
  const sorted = sortPreviewPorts(ports);
  assert.deepEqual(
    sorted.map((p) => [p.port, p.ownerKind]),
    [
      [5173, "workspace"],
      [8080, "other"],
    ],
  );
  assert.equal(previewUrlForPort(5173), "http://localhost:5173");
  assert.equal(isLoopbackPreviewUrl("http://localhost:5173/app"), true);
  assert.equal(isLoopbackPreviewUrl("http://127.0.0.1:8080"), true);
  assert.equal(isLoopbackPreviewUrl("https://example.com"), false);
  assert.equal(isLoopbackPreviewUrl("http://192.168.1.10:3000"), false);
});

test("extractSessionTouchedFiles 保留 ~/.claude 外部路径与 .env/.gitignore 点开头文件", () => {
  const messages: ChatMessageDto[] = [
    {
      role: "assistant",
      timestamp: null,
      usage: null,
      blocks: [
        { kind: "tool_use", toolName: "Write", text: '{"file_path":"~/.claude/plans/p1.md"}', isError: false },
        { kind: "tool_use", toolName: "Edit", text: '{"file_path":".env"}', isError: false },
        { kind: "tool_use", toolName: "Edit", text: '{"file_path":"./.gitignore"}', isError: false },
      ],
    },
  ];
  const files = extractSessionTouchedFiles(messages, "/repo", false);
  assert.deepEqual(
    files.map((f) => f.path),
    ["/repo/.gitignore", "/repo/.env", "~/.claude/plans/p1.md"],
  );
});

test("原生通道报了真实状态的后台任务以它为准，能单独停的带上任务号", () => {
  const use = (callId: string, toolName: string, input: unknown) => ({ kind: "tool_use" as const, toolName, callId, text: JSON.stringify(input) });
  const done = (callId: string, text: string) => ({ kind: "tool_result" as const, toolName: null, callId, text });
  const msg = (role: string, blocks: ChatMessageDto["blocks"]): ChatMessageDto => ({ role, timestamp: null, usage: null, blocks });
  const messages = [
    msg("user", [{ kind: "text", text: "起服务并查一下", toolName: null }]),
    msg("assistant", [
      use("t1", "Bash", { command: "npm run dev", description: "起服务", run_in_background: true }),
      use("a1", "Agent", { description: "查代码", prompt: "…", run_in_background: true }),
    ]),
    msg("user", [done("t1", "Command running in background with ID: b1"), done("a1", "Async agent launched")]),
  ];
  // 只看对话：工具结果一返回就像做完了，所以不说它做完，标成状态未知
  const guessed = extractSessionWorkItems(messages, null, { sessionAlive: true });
  assert.deepEqual([guessed.backgroundTasks[0].unknown, guessed.subagents[0].unknown], [true, true]);

  // 对话记录里写了结局的（Claude Code）按记录来；CLI 退出后没跑完的也停了
  const recorded = (bg: "running" | "completed" | "failed" | "stopped", sessionAlive: boolean) => {
    const last = messages[2];
    const withStatus = [...messages.slice(0, 2), { ...last, blocks: last.blocks.map((b) => ({ ...b, taskStatus: bg })) }];
    const { backgroundTasks, subagents } = extractSessionWorkItems(withStatus, null, { sessionAlive });
    assert.deepEqual([backgroundTasks[0].unknown, subagents[0].unknown], [undefined, undefined]);
    assert.equal(backgroundTasks[0].status, subagents[0].status);
    return backgroundTasks[0].status;
  };
  assert.equal(recorded("running", true), "running");
  assert.equal(recorded("running", false), "cancelled");
  assert.equal(recorded("completed", true), "completed");
  assert.equal(recorded("failed", true), "failed");
  assert.equal(recorded("stopped", true), "cancelled");

  const work = extractSessionWorkItems(messages, null, {
    sessionAlive: true,
    channelTasks: [
      { id: "b1", toolUseId: "t1", kind: "command", title: "起服务", status: "running", background: true },
      { id: "ag9", toolUseId: "a1", kind: "agent", title: "查代码", status: "running", background: true },
      { id: "b2", kind: "command", title: "sleep 9", detail: "sleep 9", status: "failed", output: "退出码 2", background: true },
      { id: "fg", toolUseId: "t9", kind: "command", title: "npm test", status: "running", background: false },
    ],
  });
  assert.deepEqual(
    work.backgroundTasks.map((t) => [t.id, t.title, t.status, t.stopId, t.output]),
    [
      ["t1", "起服务", "running", "b1", "Command running in background with ID: b1"],
      ["b2", "sleep 9", "failed", undefined, "退出码 2"],
    ],
  );
  assert.deepEqual(work.subagents.map((s) => [s.id, s.title, s.status, s.stopId]), [["a1", "查代码", "running", "ag9"]]);
});

test("extractSessionWorkItems 汇总各家子 Agent 与对话内后台任务并合并 liveTools 实时状态", () => {
  const messages: ChatMessageDto[] = [
    {
      role: "user",
      timestamp: null,
      usage: null,
      blocks: [{ kind: "text", text: "帮我核查 macOS 并拉起开发服务器", toolName: null }],
    },
    {
      role: "assistant",
      timestamp: null,
      usage: null,
      blocks: [
        {
          kind: "tool_use",
          toolName: "invoke_subagent",
          callId: "sa-1",
          text: JSON.stringify({
            TypeName: "research",
            Role: "macOS Rust Backend & Protocol Auditor",
            Prompt: "审计 Rust 后端",
          }),
        },
        {
          kind: "tool_use",
          toolName: "Agent",
          callId: "sa-2",
          text: JSON.stringify({
            subagent_type: "Explore",
            description: "macOS UI & WKWebView Auditor",
            prompt: "检查浮层和输入法",
          }),
        },
        {
          kind: "tool_use",
          toolName: "Bash",
          callId: "bg-1",
          text: JSON.stringify({
            command: "npm run tauri:dev",
            description: "Restart Mesa Dev hot-reload window on 17575",
            run_in_background: true,
          }),
        },
        {
          kind: "tool_use",
          toolName: "run_command",
          callId: "bg-2",
          text: JSON.stringify({
            CommandLine: "npm run tauri:dev",
            IsDaemon: true,
            toolSummary: "Start Mesa Dev hot-reload window on 17575",
          }),
        },
        {
          kind: "tool_use",
          toolName: "run_command",
          callId: "bg-3",
          text: JSON.stringify({
            CommandLine: "npm run build",
            toolSummary: "Verify production build",
          }),
        },
        // 普通非后台命令与 manage_subagents 不应混入
        {
          kind: "tool_use",
          toolName: "Bash",
          callId: "normal-1",
          text: JSON.stringify({ command: "git status" }),
        },
        {
          kind: "tool_use",
          toolName: "manage_subagents",
          callId: "mgmt-1",
          text: JSON.stringify({ Action: "list" }),
        },
        {
          kind: "tool_use",
          toolName: "manage_task",
          callId: "kill-bg2",
          text: JSON.stringify({ Action: "kill", TaskId: "task-470" }),
        },
      ],
    },
    {
      role: "user",
      timestamp: null,
      usage: null,
      blocks: [
        { kind: "tool_result", toolName: "invoke_subagent", callId: "sa-1", text: "发现 4 处后端问题" },
        { kind: "tool_result", toolName: "Agent", callId: "sa-2", text: "扫描报错", isError: true },
        { kind: "tool_result", toolName: "Bash", callId: "bg-1", text: "started in background" },
        {
          kind: "tool_result",
          toolName: "run_command",
          callId: "bg-2",
          text: "Tool is running as a background task with task id: task-470",
        },
        {
          kind: "tool_result",
          toolName: "run_command",
          callId: "bg-3",
          text: "Tool is running as a background task with task id: task-609",
        },
        { kind: "tool_result", toolName: "Bash", callId: "normal-1", text: "clean" },
      ],
    },
  ];

  const work = extractSessionWorkItems(
    messages,
    [
      {
        callId: "sa-3",
        name: "spawn_agent",
        input: JSON.stringify({ name: "macOS Shortcuts & Paths Auditor" }),
        status: "running",
        startedAt: 100,
      },
      {
        callId: "child-1",
        parentId: "sa-3",
        name: "Grep",
        input: '{"pattern":"reveal"}',
        status: "running",
        startedAt: 101,
      },
      {
        callId: "bg-live",
        name: "Monitor",
        input: JSON.stringify({ description: "监控构建日志" }),
        status: "running",
        outputTail: "compiling...",
        startedAt: 102,
      },
    ],
    { agentBusy: true, sessionAlive: true },
  );

  // 子 Agent：进行中置顶，其余按最新优先；含子步骤计数
  assert.deepEqual(
    work.subagents.map((s) => [s.id, s.title, s.status, s.childStepCount]),
    [
      ["sa-3", "macOS Shortcuts & Paths Auditor", "running", 1],
      ["sa-2", "macOS UI & WKWebView Auditor", "failed", 0],
      ["sa-1", "macOS Rust Backend & Protocol Auditor", "completed", 0],
    ],
  );
  assert.equal(work.subagents[2].detail, "research");
  assert.equal(work.subagents[2].output, "发现 4 处后端问题");

  // 后台任务：普通 git status 不收录；被 kill 的 task-470 标 cancelled；实时 Monitor 置顶
  assert.deepEqual(
    work.backgroundTasks.map((t) => [t.id, t.title, t.status]),
    [
      ["bg-live", "监控构建日志", "running"],
      ["bg-3", "Verify production build", "completed"],
      ["bg-2", "Start Mesa Dev hot-reload window on 17575", "cancelled"],
      ["bg-1", "Restart Mesa Dev hot-reload window on 17575", "completed"],
    ],
  );
  assert.equal(work.backgroundTasks[0].output, "compiling...");
  assert.equal(work.backgroundTasks[3].detail, "npm run tauri:dev");
});
