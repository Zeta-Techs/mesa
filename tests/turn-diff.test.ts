import assert from "node:assert/strict";
import test from "node:test";
import { groupConversationSegments } from "../src/conversation-tools.ts";
import { buildTurnDiffView, resolveTurnDiffFocus, summarizeTurnDiff, turnFileDiffPath } from "../src/turn-diff.ts";
import { formatReviewAnnotations, splitPlanSections } from "../src/inline-review.ts";
import type { ChatMessageDto } from "../src/types.ts";

test("summarizeTurnDiff：聚合单轮多个文件编辑与同一文件的多次修改，跳过失败工具与纯读操作", () => {
  const msgs: ChatMessageDto[] = [
    { role: "user", blocks: [{ kind: "text", text: "修改两个文件", toolName: null }], timestamp: null, usage: null },
    {
      role: "assistant",
      blocks: [
        { kind: "tool_use", callId: "r1", toolName: "Read", text: JSON.stringify({ file_path: "/repo/a.ts" }) },
        { kind: "tool_result", callId: "r1", toolName: null, text: "content" },
        {
          kind: "tool_use",
          callId: "e1",
          toolName: "Edit",
          text: JSON.stringify({ file_path: "/repo/src/a.ts", old_string: "const a = 1;", new_string: "const a = 2;\nconst b = 3;" }),
        },
        { kind: "tool_result", callId: "e1", toolName: null, text: "ok" },
        {
          kind: "tool_use",
          callId: "e2",
          toolName: "Edit",
          text: JSON.stringify({ file_path: "/repo/src/a.ts", old_string: "const b = 3;", new_string: "const b = 4;" }),
        },
        { kind: "tool_result", callId: "e2", toolName: null, text: "ok" },
        {
          kind: "tool_use",
          callId: "w1",
          toolName: "Write",
          text: JSON.stringify({ file_path: "/repo/src/new.ts", content: "export const ok = true;\n" }),
        },
        { kind: "tool_result", callId: "w1", toolName: null, text: "ok" },
        {
          kind: "tool_use",
          callId: "e3",
          toolName: "Edit",
          text: JSON.stringify({ file_path: "/repo/src/fail.ts", old_string: "x", new_string: "y" }),
        },
        { kind: "tool_result", callId: "e3", toolName: null, text: "Error: file not found", isError: true },
        { kind: "text", text: "已经改好了。", toolName: null },
      ],
      timestamp: null,
      usage: null,
    },
  ];
  const segs = groupConversationSegments(msgs, { live: false, cwd: "/repo", isWindows: false });
  const turn = segs.find((s) => s.kind === "turn");
  assert.ok(turn && turn.kind === "turn");
  const summary = summarizeTurnDiff(turn.items, "/repo", false);
  assert.ok(summary);
  assert.equal(summary.files.length, 2, "失败的 Edit 与只读 Read 不计入本轮改动");
  assert.equal(summary.files[0].name, "a.ts");
  assert.equal(summary.files[0].edits, 2, "同一文件多次编辑合并");
  assert.ok(summary.files[0].added >= 3);
  assert.ok(summary.files[0].removed >= 2);
  assert.equal(summary.files[1].name, "new.ts");
  assert.equal(summary.files[1].kind, "write");
  assert.equal(summary.totalAdded, summary.files[0].added + summary.files[1].added);
});

test("splitPlanSections 与 formatReviewAnnotations：按标题拆方案并打包结构化行内批注", () => {
  const plan = "# 总体思路\n先抽状态机。\n\n## 边界处理\n失败后暂停队列。\n";
  const sections = splitPlanSections(plan);
  assert.equal(sections.length, 2);
  assert.equal(sections[0].heading, "总体思路");
  assert.equal(sections[1].heading, "边界处理");

  const formatted = formatReviewAnnotations(
    [
      { id: "1", source: "src/a.ts", lineRef: "新增第 2 行", excerpt: "+ const b = 3;", comment: "改用 readonly" },
      { id: "2", source: "方案 · 边界处理", excerpt: "失败后暂停队列。", comment: "补上提示语" },
      { id: "3", source: "empty", excerpt: "ignored", comment: "   " },
    ],
    "请按以下改动批注调整：",
  );
  assert.ok(formatted.startsWith("请按以下改动批注调整："));
  assert.ok(formatted.includes("1. **src/a.ts（新增第 2 行）**"));
  assert.ok(formatted.includes("> + const b = 3;"));
  assert.ok(formatted.includes("批注：改用 readonly"));
  assert.ok(formatted.includes("2. **方案 · 边界处理**"));
  assert.ok(!formatted.includes("ignored"));

  // Codex 常见独占行粗体章节标题 + 代码块里的 # 注释不误拆成章节
  const boldPlan = [
    "整体说明如下：",
    "**一、目录结构**",
    "```text",
    "# 模块注释，不应被拆成标题",
    "src/index.ts",
    "```",
    "**二、数据格式**",
    "采用单文件 JSON 存储。",
  ].join("\n");
  const boldSections = splitPlanSections(boldPlan);
  assert.deepEqual(
    boldSections.map((s) => s.heading),
    ["概述", "一、目录结构", "二、数据格式"],
  );
  assert.ok(boldSections[1].body.includes("# 模块注释，不应被拆成标题"));
});

test("turnFileDiffPath：把本轮改动里的绝对路径转成改动面板用的仓库相对路径（含 Windows 盘符与大小写）", () => {
  assert.equal(
    turnFileDiffPath(
      {
        path: String.raw`C:\Users\10783\ccode\scratch\playground_demo.ts`,
        preview: {
          path: String.raw`C:\Users\10783\ccode\scratch\playground_demo.ts`,
          root: String.raw`C:\Users\10783\ccode\scratch`,
          line: null,
        },
      },
      String.raw`C:\Users\10783\ccode\scratch`,
      true,
    ),
    "playground_demo.ts",
  );
  assert.equal(
    turnFileDiffPath(
      {
        path: String.raw`\\?\C:\Users\Me\repo\src\calc.ts`,
        preview: null,
      },
      String.raw`c:/users/me/repo`,
      true,
    ),
    "src/calc.ts",
  );
  assert.equal(
    turnFileDiffPath(
      { path: "src\\calc.ts", preview: null },
      String.raw`C:\Users\Me\repo`,
      true,
    ),
    "src/calc.ts",
  );
  assert.equal(
    turnFileDiffPath(
      { path: String.raw`D:\other\outside.ts`, preview: null },
      String.raw`C:\Users\Me\repo`,
      true,
    ),
    null,
  );
  assert.equal(
    turnFileDiffPath(
      { path: "/repo/src/a.ts", preview: null },
      "/repo",
      false,
    ),
    "src/a.ts",
  );
});

test("resolveTurnDiffFocus 与 buildTurnDiffView：已提交回合切本轮快照，未提交回合直开工作树", () => {
  const summary = {
    files: [
      {
        key: "/repo/src/a.ts",
        path: "/repo/src/a.ts",
        name: "a.ts",
        dir: "src/",
        kind: "edit" as const,
        added: 1,
        removed: 1,
        diff: [
          { op: "-" as const, text: "const x = 1;" },
          { op: "+" as const, text: "const x = 2;" },
        ],
        edits: 1,
        preview: { path: "/repo/src/a.ts", root: "/repo", line: 10 },
      },
      {
        key: "/repo/docs/note.md",
        path: "/repo/docs/note.md",
        name: "note.md",
        dir: "docs/",
        kind: "write" as const,
        added: 2,
        removed: 0,
        diff: [{ op: "+" as const, text: "# 标题" }],
        edits: 1,
        preview: { path: "/repo/docs/note.md", root: "/repo", line: null },
      },
    ],
    totalAdded: 3,
    totalRemoved: 1,
  };

  // 工作区已干净（改动已提交）→ 切本轮快照视图
  const committed = resolveTurnDiffFocus(summary, "/repo", [], null, false);
  assert.equal(committed.mode, "turn");
  assert.deepEqual(committed.openPaths, ["src/a.ts", "docs/note.md"]);
  assert.equal(committed.focusPath, "src/a.ts");
  assert.match(committed.view.diffs["src/a.ts"].text, /@@ -10,1 \+10,1 @@/);
  assert.match(committed.view.diffs["src/a.ts"].text, /\+const x = 2;/);

  // 单文件对比已提交文件 → 同样留在快照视图并聚焦该文件
  const singleCommitted = resolveTurnDiffFocus(summary, "/repo", [], "docs/note.md", false);
  assert.equal(singleCommitted.mode, "turn");
  assert.deepEqual(singleCommitted.openPaths, ["docs/note.md"]);
  assert.equal(singleCommitted.focusPath, "docs/note.md");

  // 工作区仍有这两处未提交改动 → 直开工作树实时 diff
  const live = [
    { path: "src/a.ts", status: "M", additions: 1, deletions: 1 },
    { path: "docs/note.md", status: "A", additions: 2, deletions: 0 },
  ];
  const uncommitted = resolveTurnDiffFocus(summary, "/repo", live, null, false);
  assert.equal(uncommitted.mode, "working");
  assert.equal(uncommitted.files.length, 2);
  assert.equal(uncommitted.focusPath, "src/a.ts");

  const view = buildTurnDiffView(summary, "/repo", false);
  assert.equal(view.files[1].status, "A");
});
