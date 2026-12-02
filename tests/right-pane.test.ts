import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyLauncherInput,
  closeRightPaneModule,
  createInitialRightPaneState,
  extractSessionTouchedFiles,
  formatDiffReviewComments,
  isLoopbackPreviewUrl,
  openRightPaneModule,
  previewUrlForPort,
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
