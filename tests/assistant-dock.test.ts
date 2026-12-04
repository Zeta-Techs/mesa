import assert from "node:assert/strict";
import test from "node:test";
import { assistantWhere, canDockAssistant, clampAssistantWidth, ASSISTANT_WIDTH_DEFAULT } from "../src/assistant-dock.ts";

test("项目助手侧栏宽度：夹在 340–640，双击（负数）回默认", () => {
  assert.equal(clampAssistantWidth(200), 340);
  assert.equal(clampAssistantWidth(500.4), 500);
  assert.equal(clampAssistantWidth(900), 640);
  assert.equal(clampAssistantWidth(-1), ASSISTANT_WIDTH_DEFAULT);
  assert.equal(clampAssistantWidth(Number.NaN), ASSISTANT_WIDTH_DEFAULT);
});

test("够宽才常驻：主区让出侧栏后还剩 720", () => {
  assert.equal(canDockAssistant(1240, 420), true);
  assert.equal(canDockAssistant(1100, 420), false);
});

test("此刻在看哪：项目页写项目、页签、聚焦的步骤；看着别的项目写明不是这个", () => {
  assert.equal(assistantWhere({ page: "workbench", assistantProject: "A", viewing: null, tab: null }), "专家团");
  assert.equal(
    assistantWhere({ page: "workspaces", assistantProject: "HER", viewing: { project: "HER", samePath: true, step: "文献检索与筛选" }, tab: "schedules", workMode: "research" }),
    "项目页 · 「HER」 · 「定时任务」页签 · 聚焦在步骤「文献检索与筛选」",
  );
  assert.equal(
    assistantWhere({ page: "workspaces", assistantProject: "HER", viewing: { project: "HER", samePath: true, step: null }, tab: "tasks", workMode: "research" }),
    "项目页 · 「HER」 · 「目标」页签",
  );
  assert.match(assistantWhere({ page: "workspaces", assistantProject: "HER", viewing: { project: "B", samePath: false, step: null }, tab: "files" }), /别的项目「B」/);
});

test("快捷键问哪个项目：项目页看过的优先，没看过且只有一个项目就是它，否则交给工作台挑", async () => {
  const { assistantShortcutTarget } = await import("../src/assistant-dock.ts");
  assert.equal(assistantShortcutTarget("/p/a", ["/p/a", "/p/b"]), "/p/a");
  assert.equal(assistantShortcutTarget(null, ["/p/b"]), "/p/b");
  assert.equal(assistantShortcutTarget(null, ["/p/a", "/p/b"]), null);
  assert.equal(assistantShortcutTarget(undefined, []), null);
});

test("问答记录按天分隔：今天 / 昨天 / 同年月日带星期 / 跨年带年份", async () => {
  const { assistantDayLabel, sameLocalDay } = await import("../src/assistant-dock.ts");
  const now = new Date(2026, 10, 8, 15, 0);
  assert.equal(assistantDayLabel(new Date(2026, 10, 8, 1, 0).toISOString(), now), "今天");
  assert.equal(assistantDayLabel(new Date(2026, 10, 7, 23, 0).toISOString(), now), "昨天");
  assert.equal(assistantDayLabel(new Date(2026, 10, 5, 9, 0).toISOString(), now), "11月5日 周四");
  assert.equal(assistantDayLabel(new Date(2025, 11, 31, 9, 0).toISOString(), now), "2025年12月31日 周三");
  assert.equal(sameLocalDay(new Date(2026, 10, 8, 0, 1).toISOString(), new Date(2026, 10, 8, 23, 59).toISOString()), true);
});

test("resolveAssistantTarget：优先认当前对话团项目、自动跳过纯对话文件夹，不误跳空页", async () => {
  const { resolveAssistantTarget, assistantProjectDisplayName } = await import("../src/assistant-dock.ts");
  const kinds = {
    "/p/her": "pipeline" as const,
    "/p/carbide": "pipeline" as const,
    "/p/ccode": "chat" as const,
  };

  // 对话页正在 HER 子目录里聊，即便项目页上次看的是 carbide，也优先问 HER
  const inChat = resolveAssistantTarget({
    page: "terminal",
    viewingPath: "/p/carbide",
    activeTabCwd: "/p/her/manuscript",
    projectPaths: ["/p/carbide", "/p/her", "/p/ccode"],
    projectKinds: kinds,
  });
  assert.equal(inChat.path, "/p/her");
  assert.equal(inChat.direct, true);
  assert.equal(inChat.reason, "active-chat");
  assert.deepEqual(inChat.teamProjects, ["/p/carbide", "/p/her"]);

  // 1 个团项目 + 多个纯对话文件夹：无论在哪一页都直接命中唯一团项目
  const sole = resolveAssistantTarget({
    page: "terminal",
    viewingPath: "/p/ccode",
    activeTabCwd: "/p/ccode",
    projectPaths: ["/p/ccode", "/p/her"],
    projectKinds: kinds,
  });
  assert.equal(sole.path, "/p/her");
  assert.equal(sole.direct, true);
  assert.equal(sole.reason, "sole-team");

  // 多个团项目但此刻在纯对话目录里：direct=false，按历史给出推荐并保留全部团项目供挑
  const fallback = resolveAssistantTarget({
    page: "terminal",
    viewingPath: "/p/ccode",
    activeTabCwd: "/p/ccode",
    lastAssistantPath: "/p/her",
    lastProjectPath: "/p/carbide",
    projectPaths: ["/p/carbide", "/p/her", "/p/ccode"],
    projectKinds: kinds,
  });
  assert.equal(fallback.path, "/p/her");
  assert.equal(fallback.direct, false);
  assert.equal(fallback.reason, "last-assistant");
  assert.deepEqual(fallback.teamProjects, ["/p/carbide", "/p/her"]);

  // 多个团项目且没有任何历史记录：reason=pick-team，不瞎选也不返回纯对话目录
  const pick = resolveAssistantTarget({
    page: "sessions",
    viewingPath: null,
    projectPaths: ["/p/carbide", "/p/her", "/p/ccode"],
    projectKinds: kinds,
  });
  assert.equal(pick.path, null);
  assert.equal(pick.direct, false);
  assert.equal(pick.reason, "pick-team");
  assert.deepEqual(pick.teamProjects, ["/p/carbide", "/p/her"]);

  // 只有纯对话文件夹 vs 零项目
  const onlyChat = resolveAssistantTarget({
    page: "terminal",
    viewingPath: "/p/ccode",
    projectPaths: ["/p/ccode"],
    projectKinds: kinds,
  });
  assert.equal(onlyChat.reason, "no-team");
  assert.deepEqual(onlyChat.teamProjects, []);

  const empty = resolveAssistantTarget({
    page: "terminal",
    viewingPath: null,
    projectPaths: [],
  });
  assert.equal(empty.reason, "no-project");

  // Windows 路径大小写不敏感匹配
  const win = resolveAssistantTarget({
    page: "terminal",
    viewingPath: null,
    activeTabCwd: "D:\\Lab\\HER\\notes",
    projectPaths: ["d:\\lab\\her", "d:\\lab\\chat"],
    projectKinds: { "d:/lab/her": "pipeline", "d:/lab/chat": "chat" },
    isWindows: true,
  });
  assert.equal(win.path, "d:\\lab\\her");
  assert.equal(win.direct, true);
  assert.equal(assistantProjectDisplayName("D:\\Lab\\HER\\"), "HER");
});
