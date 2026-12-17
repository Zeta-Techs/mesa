import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { PAGE_HOTKEY_DEFS } from "../src/hotkeys.ts";
import {
  focusSettingControlInContainer,
  formatSettingTargetReq,
  parseSettingTargetReq,
  SETTING_CONTROLS_INDEX,
  SETTINGS_SEARCH_INDEX,
  resolveSettingSection,
  searchSettingControls,
  searchSettings,
} from "../src/settings-search.ts";

/**
 * 设置页搜索。
 *
 * 索引与 SettingsPage 的 SETTING_NAV 是两份数据，没有任何东西保证它们还对得上，
 * 所以最后一条测试直接从 SettingsPage.tsx 源文件里抠出 SETTING_NAV 的 id 比对。
 */

test("查询为空时返回全部档位，顺序即界面顺序", () => {
  const all = searchSettings("");
  assert.equal(all.length, SETTINGS_SEARCH_INDEX.length);
  assert.deepEqual(
    all.map((e) => e.id),
    SETTINGS_SEARCH_INDEX.map((e) => e.id),
  );
  // 纯空白也算空查询，不能把整页搜没
  assert.equal(searchSettings("   ").length, SETTINGS_SEARCH_INDEX.length);
});

test("搜档名直接命中该档", () => {
  for (const entry of SETTINGS_SEARCH_INDEX) {
    assert.equal(
      searchSettings(entry.label)[0]?.id,
      entry.id,
      `搜「${entry.label}」没有落到 ${entry.id}`,
    );
  }
});

test("搜界面上不出现的词也能落到对档", () => {
  // 这几条是索引存在的理由：词在行标签里一个都没有
  const cases: [string, string][] = [
    ["代理", "network"],
    ["proxy", "network"],
    ["卡顿", "terminal"],
    ["字体大小", "terminal"],
    ["滚动缓冲", "terminal"],
    ["开机自启", "startup"],
    ["关窗", "startup"],
    ["汇率", "stats"],
    ["余额", "stats"],
    ["安全上限", "stats"],
    ["外部终端", "terminal"],
    ["自动命名", "integration"],
    ["起名", "integration"],
    ["应用图标", "appearance"],
    ["聊天字号", "chat"],
    ["行内代码", "chat"],
    ["桌宠", "pet"],
    ["输入框宠物", "pet"],
    ["monolith", "pet"],
    ["极简石碑", "pet"],
    ["飞书", "collab"],
    ["手机工作台", "collab"],
    ["围观", "collab"],
    ["hooks", "integration"],
    ["brew", "network"],
    ["会话标题", "integration"],
    ["依赖体检", "diag"],
    ["后台任务", "diag"],
    ["导出", "storage"],
    ["项目目录", "storage"],
    ["检查更新", "about"],
  ];
  for (const [query, expected] of cases) {
    assert.equal(
      searchSettings(query)[0]?.id,
      expected,
      `搜「${query}」没有落到 ${expected}`,
    );
  }
});

test("大小写与首尾空白不影响结果", () => {
  assert.deepEqual(
    searchSettings("PROXY").map((e) => e.id),
    searchSettings("  proxy  ").map((e) => e.id),
  );
});

test("档名命中排在别名命中之前", () => {
  // 「网络」既是档名，也可能出现在别的档别名里；档名那一档必须第一
  assert.equal(searchSettings("网络")[0]?.id, "network");
  assert.equal(searchSettings("统计")[0]?.id, "stats");
});

test("搜不到的词返回空数组，而不是回落成全部", () => {
  // 回落成全部会让「无结果」提示永远不出现，等于搜索没生效
  assert.deepEqual(searchSettings("zzzz-不存在的词"), []);
});

test("索引与 SettingsPage 的 SETTING_NAV 保持同步", () => {
  const src = readFileSync(new URL("../src/pages/SettingsPage.tsx", import.meta.url), "utf8");
  const nav = /const SETTING_NAV[^=]*=\s*\[([\s\S]*?)\n\];/.exec(src);
  assert.ok(nav, "没找到 SETTING_NAV，设置页结构变了");
  const ids = [...nav[1].matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length > 5, `只抠到 ${ids.length} 个分区 id，正则可能失效了`);
  assert.deepEqual(
    SETTINGS_SEARCH_INDEX.map((e) => e.id).slice().sort(),
    ids.slice().sort(),
    "搜索索引与设置页分区对不上——加了分区没进索引，或者索引里有已删的档",
  );
});

test("resolveSettingSection 兼容已合并的旧分区 ID", () => {
  assert.equal(resolveSettingSection("update"), "about");
  assert.equal(resolveSettingSection("pet"), "pet");
  assert.equal(resolveSettingSection("chat"), "chat");
  assert.equal(resolveSettingSection("collab"), "collab");
  assert.equal(resolveSettingSection("does-not-exist"), null);
  assert.equal(resolveSettingSection(null), null);
});

test("每档都有别名，且没有空别名", () => {
  for (const entry of SETTINGS_SEARCH_INDEX) {
    assert.ok(entry.aliases.length > 0, `${entry.id} 没有别名，等于只能按档名搜`);
    for (const a of entry.aliases) {
      assert.ok(a.trim(), `${entry.id} 里有空别名`);
    }
  }
});

test("R29 / M14 & V29A：SettingsPage 及全部 Settings 子组件的可见静态与动态标题 100% 可原名搜到并直达控件", () => {
  const compDir = new URL("../src/components/", import.meta.url);
  const compFiles = readdirSync(compDir)
    .filter((name) => name.startsWith("Settings") && name.endsWith(".tsx"))
    .map((name) => new URL(`../src/components/${name}`, import.meta.url));
  const files = [new URL("../src/pages/SettingsPage.tsx", import.meta.url), ...compFiles];

  const staticTitles = new Set<string>();
  for (const fileUrl of files) {
    const src = readFileSync(fileUrl, "utf8");
    for (const m of src.matchAll(
      /<(?:Row|CardRow)\s+[^>]*?\blabel="([^"]+)"|<Card\s+[^>]*?\btitle="([^"]+)"/g,
    )) {
      const title = (m[1] ?? m[2] ?? "").trim();
      if (title) staticTitles.add(title);
    }
  }
  assert.ok(staticTitles.size >= 70, `提取到的静态设置标题过少（${staticTitles.size}），请核查正则`);

  const dynamicTitles = PAGE_HOTKEY_DEFS.map((p) => p.label);
  for (const title of [...staticTitles, ...dynamicTitles]) {
    const secHits = searchSettings(title);
    assert.ok(secHits.length > 0, `设置原名「${title}」在 searchSettings 中返回空`);
    const ctrlHits = searchSettingControls(title, { isDev: true });
    assert.ok(ctrlHits.length > 0, `设置原名「${title}」在 searchSettingControls 中缺少控件级条目`);
    assert.equal(ctrlHits[0]?.title, title, `搜原名「${title}」首条未精确命中自身（得到 ${ctrlHits[0]?.title}）`);
    assert.ok(ctrlHits[0]?.pathLabel.includes("→"), `控件「${title}」缺少展示路径`);
  }

  // 控件 ID 必须全局唯一
  const ids = SETTING_CONTROLS_INDEX.map((c) => c.id);
  const dupes = ids.filter((id, idx) => ids.indexOf(id) !== idx);
  assert.deepEqual(dupes, [], `SETTING_CONTROLS_INDEX 存在重复 id：${dupes.join(", ")}`);
});

test("R29 / M14 & V29A：T19 合并/收归旧入口别名与平台条件过滤映射唯一目标控件", () => {
  assert.deepEqual(parseSettingTargetReq("update"), {
    sectionId: "about",
    controlTitle: "检查更新",
  });
  assert.deepEqual(parseSettingTargetReq("assistant"), {
    sectionId: "hotkeys",
    controlTitle: "项目助手",
  });
  assert.deepEqual(parseSettingTargetReq("expert-teams"), {
    sectionId: "hotkeys",
    controlTitle: "专家团",
  });
  const encoded = formatSettingTargetReq("appearance", "侧栏 / 顶栏透明度");
  assert.equal(resolveSettingSection(encoded), "appearance");
  assert.deepEqual(parseSettingTargetReq(encoded), {
    sectionId: "appearance",
    controlTitle: "侧栏 / 顶栏透明度",
  });

  // T19 旧称谓搜控件可直达新归宿
  assert.equal(searchSettingControls("项目助手面板")[0]?.id, "hotkeys:assistant");
  assert.equal(searchSettingControls("发起研讨")[0]?.id, "hotkeys:page:workbench");

  // 平台与开发态条件过滤：Windows 下隐藏 macOS 专属 brew 镜像，生产态隐藏开发预览项
  const winProd = searchSettingControls("brew 镜像", { platform: "windows", isDev: false });
  assert.equal(winProd.length, 0);
  const macProd = searchSettingControls("brew 镜像", { platform: "macos", isDev: false });
  assert.equal(macProd[0]?.id, "network:brew-mirror");
  assert.equal(searchSettingControls("预览可更新状态", { isDev: false }).length, 0);
});

test("R29 / M14 & V29B：focusSettingControlInContainer 自动展开折叠块并聚焦具体交互控件", () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="settings-content">
      <details id="adv-fold">
        <summary>高级设置</summary>
        <div data-setting-control="侧栏 / 顶栏透明度">
          <span>侧栏 / 顶栏透明度</span>
          <button id="hidden-reset" aria-hidden="true" tabindex="-1">恢复</button>
          <input id="opacity-slider" type="range" value="85" />
        </div>
      </details>
    </div>
  </body></html>`);
  const container = dom.window.document.getElementById("settings-content")!;
  const details = dom.window.document.getElementById("adv-fold") as HTMLDetailsElement;
  assert.equal(details.open, false);

  const focused = focusSettingControlInContainer(container, "侧栏 / 顶栏透明度");
  assert.equal(details.open, true, "折叠的 details 应自动展开");
  assert.equal(focused?.id, "opacity-slider", "应跳过 aria-hidden 占位按钮并聚焦真实控件");
  assert.equal(dom.window.document.activeElement?.id, "opacity-slider");
});
