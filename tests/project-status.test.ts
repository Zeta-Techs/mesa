import assert from "node:assert/strict";
import test from "node:test";
import {
  codingStatusLine,
  filterPortsForRepo,
  filterProjectSessions,
  officeKindCounts,
  sortWorkspacesByAttention,
  workspaceAttentionRank,
  projectNowLine,
  goalsNeedAttention,
  goalCardMeta,
  acceptanceLogView,
  recentAcceptanceLog,
} from "../src/project-status.ts";

test("编程状态行：工作树数 + 待合并 + 需同步", () => {
  assert.equal(
    codingStatusLine({
      worktrees: [
        { isBase: true, isPrimary: true, dirty: false, ahead: 0, behind: 0 },
        { isBase: false, isPrimary: false, dirty: false, ahead: 2, behind: 0 },
        { isBase: false, isPrimary: false, dirty: false, ahead: 0, behind: 1 },
      ],
    }),
    "3 个工作树 · 1 个待合并 · 1 个需同步",
  );
});

test("工作区排序：冲突最先，等你验收其次", () => {
  assert.equal(
    workspaceAttentionRank({
      status: "active",
      mergedAt: null,
      canResolveMerge: true,
    }),
    0,
  );
  assert.equal(
    workspaceAttentionRank({
      status: "active",
      mergedAt: null,
      ahead: 2,
    }),
    1,
  );
  const sorted = sortWorkspacesByAttention(
    [
      { id: "a", status: "active", mergedAt: null },
      { id: "b", status: "active", mergedAt: null },
      { id: "c", status: "active", mergedAt: "x" },
    ],
    (w) =>
      w.id === "b"
        ? { canResolveMerge: true }
        : w.id === "a"
          ? { ahead: 3 }
          : {},
  );
  assert.deepEqual(
    sorted.map((w) => w.id),
    ["b", "a", "c"],
  );
});

test("办公筛选计数与继续上次", () => {
  const counts = officeKindCounts(["a.md", "b.pdf", "c.xlsx", "d.PDF"]);
  assert.equal(counts.all, 4);
  assert.equal(counts.doc, 1);
  assert.equal(counts.pdf, 2);
  assert.equal(counts.sheet, 1);
  const docs = [{ path: "/a" }, { path: "/b" }, { path: "/c" }];
});

test("端口按仓库根过滤，前缀路径不算", () => {
  const ports = [
    { cwd: "/repo/ccode/apps" },
    { cwd: "/repo/ccode2" },
    { cwd: null },
  ];
  assert.deepEqual(
    filterPortsForRepo(ports, ["/repo/ccode"]).map((p) => p.cwd),
    ["/repo/ccode/apps"],
  );
});

test("本项目会话：工作树路径算进去，置顶提前，默认全部列出", () => {
  const rows = filterProjectSessions(
    [
      { projectPath: "/other", pinned: true, id: "x" },
      { projectPath: "/repo", pinned: false, id: "a" },
      { projectPath: "/repo/wt", pinned: true, id: "b" },
      { projectPath: "/repo", pinned: false, id: "c" },
      { projectPath: "/repo", pinned: false, archived: true, id: "old" },
    ],
    "/repo",
    ["/repo/wt"],
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    ["b", "a", "c"],
  );
});

test("本项目会话可选截断上限", () => {
  const rows = filterProjectSessions(
    [
      { projectPath: "/repo", pinned: false, id: "a" },
      { projectPath: "/repo", pinned: false, id: "c" },
    ],
    "/repo",
    [],
    { limit: 1 },
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    ["a"],
  );
});

test("本项目会话不收雷达解读和无头 AI", () => {
  const rows = filterProjectSessions(
    [
      { projectPath: "/repo", id: "real", title: "继续写实验" },
      {
        projectPath: "/repo",
        id: "explain",
        title: "你是科研文献快筛助手。根据下面给出的题录写解读",
      },
      {
        projectPath: "/repo",
        id: "radar",
        title: "请使用 lit-watch 技能执行一次文献巡检：按 papers/watchlist.md",
      },
      { projectPath: "/repo", id: "flag", internal: true, title: "普通提问" },
      { projectPath: "/repo", id: "src", source: "ccode-ai", title: "普通提问" },
      { projectPath: "/repo", id: "ask", title: '请看这份文件："Addressing …"' },
      {
        projectPath: "/repo",
        id: "read",
        title: "【阅读上下文】我在沉浸阅读区读",
      },
      {
        projectPath: "/repo",
        id: "handoff",
        title: "读 .ccode/handoff-20260822T021523Z.md 分叉简",
      },
    ],
    "/repo",
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    ["real", "handoff"],
    "接力简报（换 Agent 接着做）是这一步的正式工作，照列；问 AI、沉浸阅读不列",
  );
});

test("goalsNeedAttention only for review running stuck", () => {
  assert.equal(goalsNeedAttention([]), false);
  assert.equal(goalsNeedAttention([{ status: "pending" }]), false);
  assert.equal(goalsNeedAttention([{ status: "completed" }]), false);
  assert.equal(goalsNeedAttention([{ status: "pending_review" }]), true);
  assert.equal(goalsNeedAttention([{ status: "running" }]), true);
  assert.equal(goalsNeedAttention([{ status: "failed" }]), true);
});

test("projectNowLine puts review and unfinished before accepted", () => {
  assert.equal(projectNowLine([]), null);
  assert.equal(
    projectNowLine([
      { name: "研究综述", status: "completed" },
      { name: "设计实验", status: "pending" },
      { name: "整理数据", status: "pending_review" },
    ]),
    "项目现在：整理数据待验收 · 设计实验未开始 · 研究综述已接受",
  );
});

test("goalCardMeta uses counts instead of repeating paths and distinguishes accepted outputs from declared scope", () => {
  assert.equal(
    goalCardMeta({
      agentLabel: "Codex",
      outputPaths: ["."],
      reviewRequired: true,
      workMode: "office",
    }),
    "Codex · 验收后写入文档",
  );
  assert.equal(
    goalCardMeta({
      agentLabel: "Codex",
      outputPaths: ["周报.md"],
      reviewRequired: true,
      workMode: "office",
    }),
    "Codex · 输出范围 1 项",
  );
  assert.equal(goalCardMeta({
    agentLabel: "Codex", outputPaths: ["."],
    adoptedPaths: ["output/summary.md", "output/weekly.md", "output/clean.csv"],
    reviewRequired: true, workMode: "research",
  }), "Codex · 已写入 3 项");
  assert.equal(goalCardMeta({
    agentLabel: "Codex", outputPaths: ["output", "output", " ", "."],
    reviewRequired: true,
  }), "Codex · 输出范围 1 项", "声明目录不当成已生成文件");
  assert.equal(goalCardMeta({
    agentLabel: "Codex", outputPaths: ["."], adoptedPaths: ["report.md", " report.md ", ".", ""],
    reviewRequired: true,
  }), "Codex · 已写入 1 项");
  assert.equal(goalCardMeta({
    agentLabel: "Codex", outputPaths: ["output"], reviewRequired: false,
  }), "Codex · 只讨论");
});

test("acceptance log view and recent slice", () => {
  assert.deepEqual(
    acceptanceLogView({
      goalName: "研究综述",
      paths: ["论文/综述.md"],
      note: "已补引用",
      decidedAt: "2026-09-09T00:00:00Z",
    }),
    {
      goalName: "研究综述",
      filesLabel: "论文/综述.md",
      note: "已补引用",
      decidedAt: "2026-09-09T00:00:00Z",
    },
  );
  assert.equal(
    acceptanceLogView({
      goalName: "  ",
      paths: ["a.md", "b.md", "."],
      note: null,
      decidedAt: "t",
    }).filesLabel,
    "2 个文件",
  );
  assert.deepEqual(
    recentAcceptanceLog([{ id: 1 }, { id: 2 }, { id: 3 }], 2).map((row) => row.id),
    [3, 2],
  );
  assert.deepEqual(recentAcceptanceLog([], 8), []);
});
