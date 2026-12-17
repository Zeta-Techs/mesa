import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  computePaletteViewportBudget,
  cycleModalFocusIndex,
  filterCommands,
  matchedKeyword,
  scoreCommand,
  type PaletteCommand,
} from "../src/command-palette.ts";

const COMMANDS: PaletteCommand[] = [
  { id: "page:workspaces", title: "项目", hint: "⌘1", keywords: ["workspaces"] },
  { id: "page:terminal", title: "终端", hint: "⌘2", keywords: ["terminal"] },
  { id: "theme:dracula", title: "主题：Dracula", keywords: ["theme", "主题", "dracula"] },
];

test("filterCommands 空查询返回全部且保持顺序", () => {
  assert.deepEqual(filterCommands(COMMANDS, ""), COMMANDS);
  assert.deepEqual(filterCommands(COMMANDS, "   "), COMMANDS);
});

test("filterCommands 标题中文子串命中", () => {
  const out = filterCommands(COMMANDS, "项目");
  assert.deepEqual(out.map((c) => c.id), ["page:workspaces"]);
});

test("filterCommands keywords 英文别名大小写不敏感", () => {
  const out = filterCommands(COMMANDS, "TERM");
  assert.deepEqual(out.map((c) => c.id), ["page:terminal"]);
});

test("filterCommands 无命中返回空数组", () => {
  assert.deepEqual(filterCommands(COMMANDS, "不存在的东西"), []);
});

const RICH: PaletteCommand[] = [
  { id: "quick-chat", title: "新对话", group: "快速操作", keywords: ["chat", "聊"] },
  { id: "page:workspaces", title: "项目", group: "页面", keywords: ["workspaces"] },
  { id: "page:settings", title: "设置", group: "页面", keywords: ["settings"] },
  { id: "theme:pick", title: "切换主题…", group: "外观", keywords: ["theme", "主题"] },
  { id: "theme:ayu", title: "主题：琥珀", group: "外观", keywords: ["theme", "主题", "ayu"], searchOnly: true },
  { id: "settings:network", title: "设置：网络", group: "设置", keywords: ["network", "代理", "镜像"], searchOnly: true },
  { id: "settings:about", title: "设置：关于", group: "设置", keywords: ["about"], searchOnly: true },
];

test("searchOnly：默认列表不列，搜得到", () => {
  assert.deepEqual(
    filterCommands(RICH, "").map((c) => c.id),
    ["quick-chat", "page:workspaces", "page:settings", "theme:pick"],
  );
  assert.deepEqual(filterCommands(RICH, "琥珀").map((c) => c.id), ["theme:ayu"]);
  assert.deepEqual(filterCommands(RICH, "代理").map((c) => c.id), ["settings:network"]);
});

test("排序：标题开头命中优先，「前缀：名字」的名字开头算开头；组按组内最高分排、组内连续", () => {
  // 「设置」：页面组的「设置」标题全等（100）领先设置组的「设置：网络」（开头 80）
  const out = filterCommands(RICH, "设置");
  assert.deepEqual(out.map((c) => c.id), ["page:settings", "settings:network", "settings:about"]);
  assert.equal(scoreCommand(RICH[4], "琥珀"), 75);
  assert.ok(scoreCommand(RICH[3], "主题") < scoreCommand(RICH[4], "主题"), "开头命中胜过中间命中");
  // 组标题不被打散：同组条目相邻
  const groups = filterCommands(RICH, "主题").map((c) => c.group);
  assert.deepEqual(groups, ["外观", "外观"]);
});

test("散字兜底：两个字以上按序命中算最低分，单字不兜", () => {
  assert.deepEqual(filterCommands(RICH, "设网").map((c) => c.id), ["settings:network"]);
  assert.equal(scoreCommand(RICH[5], "设网"), 20);
  assert.equal(scoreCommand(RICH[0], "z"), 0);
});

test("matchedKeyword：标题没命中才报别名，标题命中或没查询返回 null", () => {
  assert.equal(matchedKeyword(RICH[5], "代理"), "代理");
  assert.equal(matchedKeyword(RICH[5], "网络"), null);
  assert.equal(matchedKeyword(RICH[5], ""), null);
});

test("CommandPalette 静态命令 id 不可重复（避免 Map 覆盖导致上手引导误跳说明书）", () => {
  const src = readFileSync(new URL("../src/components/CommandPalette.tsx", import.meta.url), "utf8");
  const ids = [...src.matchAll(/cmd:\s*\{\s*id:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.includes("help:onboarding"), "缺少上手引导命令 id");
  assert.ok(ids.includes("help:guide"), "缺少产品说明书命令 id");
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(dupes, [], `CommandPalette 存在重复命令 id：${dupes.join(", ")}`);
});

test("R29 / M16 & V29A：1366×768 / 1920×1080 × 系统缩放 100%/125%/150% × 应用放大一档动态限高不裁切输入栏与底栏", () => {
  const resolutions = [768, 1080];
  const osScales = [1, 1.25, 1.5];
  const appZooms = [1, 1.1, 1.25];
  for (const resH of resolutions) {
    for (const osScale of osScales) {
      const cssVh = Math.floor(resH / osScale);
      for (const zoom of appZooms) {
        const effectiveVh = Math.floor(cssVh / zoom);
        const budget = computePaletteViewportBudget(cssVh, zoom);
        assert.ok(budget.listMaxHeightPx >= 92, `列表区应保留可滚动高度（得到 ${budget.listMaxHeightPx}）`);
        assert.ok(budget.listMaxHeightPx <= 400);
        // 输入栏(44) + 列表最大高 + 底栏(30) 不超出面板最大高，且面板最大高 + 顶距不超出有效视口高
        assert.ok(
          44 + budget.listMaxHeightPx + 30 <= budget.dialogMaxHeightPx,
          `res=${resH} scale=${osScale} zoom=${zoom} 内容超出面板上限`,
        );
        assert.ok(
          budget.topOffsetPx + budget.dialogMaxHeightPx <= effectiveVh,
          `res=${resH} scale=${osScale} zoom=${zoom} 面板超出视口（${budget.topOffsetPx + budget.dialogMaxHeightPx} > ${effectiveVh}）`,
        );
      }
    }
  }
  // 极端最小窗口兜底也不崩溃或产生负数
  const tiny = computePaletteViewportBudget(260, 1.5);
  assert.ok(tiny.listMaxHeightPx >= 92);
  assert.ok(tiny.topOffsetPx >= 10);
});

test("R29 / M16 & V29B：cycleModalFocusIndex 支持模态焦点首尾循环，且面板接管全局 Esc、焦点恢复与长标题截断", () => {
  assert.equal(cycleModalFocusIndex(0, 0, false), null);
  assert.equal(cycleModalFocusIndex(4, 3, false), 0, "末项 Tab 循环回首项");
  assert.equal(cycleModalFocusIndex(4, 0, true), 3, "首项 Shift+Tab 循环到末项");
  assert.equal(cycleModalFocusIndex(4, 1, false), null, "中间项放行原生 Tab");
  assert.equal(cycleModalFocusIndex(4, -1, false), 0, "焦点游离时拉回首项");

  const src = readFileSync(new URL("../src/components/CommandPalette.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("computePaletteViewportBudget"), "CommandPalette 应按视口预算动态限制高度");
  assert.ok(src.includes("cycleModalFocusIndex"), "CommandPalette 应启用模态 Tab 焦点循环");
  assert.ok(src.includes("previousFocusRef"), "CommandPalette 关闭时应恢复原输入焦点");
  assert.ok(src.includes("SETTING_CONTROLS_INDEX"), "CommandPalette 应可直达控件级设置条目");
  assert.ok(
    src.includes('<span className="min-w-0 flex-1 truncate">{c.title}</span>'),
    "超长命令名称必须截断，不挤出右侧提示与确认元素",
  );
});
