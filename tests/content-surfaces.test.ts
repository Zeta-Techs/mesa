import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { compile } from "@tailwindcss/node";
import { build } from "esbuild";
import postcss from "postcss";
import ts from "typescript";

const source = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

function classes(file: string): Array<{ tag: string; text: string; literal: boolean }> {
  const ast = ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const values: Array<{ tag: string; text: string; literal: boolean }> = [];
  function visit(node: ts.Node) {
    if (ts.isJsxAttribute(node) && node.name.getText(ast) === "className" && node.initializer) {
      const element = node.parent.parent;
      if (ts.isJsxOpeningElement(element) || ts.isJsxSelfClosingElement(element)) {
        const literal = ts.isStringLiteral(node.initializer);
        values.push({
          tag: element.tagName.getText(ast), literal,
          text: literal ? node.initializer.text : node.initializer.getText(ast),
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return values;
}

test("全局卡片迁移覆盖专家团/技能/MCP/连接/设置等管理页", () => {
  const minimumCards: Record<string, number> = {
    // 2026-12-02 P1w：工作台页撤掉，由 ExpertTeamsPage（专家团）取代；内含团队卡片与引导区（>=1）。
    // 2026-10-29 管理页视觉统一（对话页写法）：MCP 整表卡与展开区卡、技能分类卡去掉，
    // 列表不再套卡；MCP 6→3（只剩弹窗里的卡），技能 4 不变（分类卡少一张、内置技能对照区仍在）。
    // 设置页 6→2（同日第二批，借鉴 Claude 设置页）：分组卡 / 成组编辑卡 / 主题卡 / 卸载与本机占用卡改成
    // 节标题 + 上下细线的行组，只剩提示条两处与诊断里的代码块。
    // 用量页同日二改为一律卡片（参考 Claude 客户端用量页）：余量、余额、花费、tokens、走势、分布六张，2→6。
    // 连接页 5→4（同日）：Agent 组卡去掉，剩表单 / 更新结果 / 冲突弹层里的小块。
    ExpertTeamsPage: 1, SkillsPage: 4, McpPage: 3, ProfilesPage: 4,
    SettingsPage: 2, StatsPage: 6, SessionsPage: 1,
  };
  for (const [page, minimum] of Object.entries(minimumCards)) {
    const cards = classes(`pages/${page}.tsx`).filter((item) => item.text.includes("ccode-well"));
    assert.ok(cards.length >= minimum, `${page}: 已迁移内容卡不应退回单独配色`);
    for (const card of cards.filter((item) => item.literal)) {
      assert.doesNotMatch(card.text, /(?:^|\s)bg-(?:strip|inset|raised|canvas)(?:\/\d+)?(?:\s|$)/, `${page}: 双底色覆盖`);
    }
  }
  assert.doesNotMatch(source("pages/ExpertTeamsPage.tsx"), /bg-raised\/(?:40|55)/);
  // 连接页 2026-10-29 起左选右看：Agent 节不套卡（节标题 + 细线），未安装不再靠去卡底降权
  assert.doesNotMatch(source("pages/ProfilesPage.tsx"), /"border-field ccode-well"/);
  assert.match(source("components/ProjectAgentsView.tsx"), /aria-label="项目 Agent 名册"[\s\S]*?ccode-well/);
});

test("科研子卡/设置卡/知识条目统一，独立画布不继承项目底色", () => {
  for (const name of [
    "ResearchAcceptancePanel", "ResearchReproductionPanel", "ResearchEvidencePanel",
    "ResearchDecisionFields", "ResearchToolFields", "ResearchToolPreflight", "UpstreamResearchAcceptance",
    "ProjectSettingsDrawer", "ProjectMemoryPanel", "LitWatchCard", "ScheduleSection",
    "TemplatePicker", "TemplatePickModal", "SessionImportModal", "ArtifactChecklist",
  ]) {
    const cards = classes(`components/${name}.tsx`);
    assert.ok(cards.some((item) => item.text.includes("ccode-well")), name);
    for (const item of cards) {
      if (item.literal && ["section", "article", "fieldset", "details"].includes(item.tag)) {
        assert.doesNotMatch(item.text, /(?:^|\s)bg-(?:strip|inset|raised)(?:\s|$)/, name);
      }
    }
  }
  // GatewayLibrary 2026-10-31 改用全站 Modal（浮层面板自带底色），不再是独立画布
  for (const name of ["ProjectSettingsDrawer", "PipelineEditor", "HistoryOverlay", "WorkspaceReviewView"]) {
    assert.match(source(`components/${name}.tsx`), /data-surface="canvas"/, `${name}: 独立画布需重置卡片基色`);
  }
});

test("编译后的卡片规则低于 hover/选中工具类，不改浮层外壳与语义色", async () => {
  const compiled = await compile(source("App.css"), {
    base: fileURLToPath(new URL("../src/", import.meta.url)),
    onDependency() {},
  });
  const css = postcss.parse(compiled.build(["bg-canvas", "bg-rail2", "bg-seg-sel", "bg-cta", "hover:bg-hover"]));
  function rule(selector: string) {
    const matches: postcss.Rule[] = [];
    css.walkRules((node) => { if (node.selector === selector) matches.push(node); });
    assert.ok(matches.length, `缺少 ${selector}`);
    return matches[0];
  }
  function layer(node: postcss.Node): string | undefined {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.type === "atrule" && parent.name === "layer") return parent.params;
    }
    return undefined;
  }
  // App.css 里有 @property 时 Tailwind 会在最前面另声明一层 properties（旧浏览器的初值兜底），不影响这四层的先后
  const order = css.nodes.find(
    (node) => node.type === "atrule" && node.name === "layer" && !node.nodes && node.params !== "properties",
  );
  assert.equal(order?.type === "atrule" ? order.params : undefined, "theme, base, components, utilities");
  assert.equal(layer(rule(".ccode-well")), "components");
  assert.match(rule(".ccode-well").toString(), /var\(--ccode-surface-base, var\(--color-canvas\)\) 65%/);
  for (const selector of [".hover\\:bg-hover:hover", ".bg-seg-sel", ".bg-cta"]) {
    assert.equal(layer(rule(selector)), "utilities");
  }
  assert.match(rule(".ccode-float-surface").toString(), /background-color: var\(--color-raised\)/);
  assert.match(rule(".ccode-float-surface").toString(), /--ccode-surface-base: var\(--color-canvas\)/);
  assert.match(rule('[data-surface="workspace"]').toString(), /var\(--color-rail2\)/);
  assert.match(rule('[data-surface="canvas"]').toString(), /var\(--color-canvas\)/);
});

test("共享页面框架真实渲染：项目与普通画布标记及控件保持独立", async () => {
  const bundle = await build({
    stdin: {
      contents: `export {createElement} from 'react';
        export {renderToStaticMarkup} from 'react-dom/server';
        export {PageFrame, NoticeBar, primaryActionClass, fieldClass, projectWellClass} from './src/components/PageFrame';`,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), compiled, compiled.exports,
  );
  const { createElement: h, renderToStaticMarkup: render, PageFrame, NoticeBar, primaryActionClass, fieldClass, projectWellClass } = compiled.exports;
  for (const surface of ["canvas", "workspace"]) {
    const html = render(h(PageFrame, { surface },
      h("section", { className: projectWellClass }, h(NoticeBar, {}, "提示"))));
    assert.match(html, new RegExp(`data-surface="${surface}"`));
    assert.match(html, surface === "workspace" ? /bg-rail2/ : /bg-canvas/);
    assert.equal((html.match(/ccode-well/g) ?? []).length, 2);
  }
  const bleedHtml = render(h(PageFrame, { surface: "workspace", width: "fluid", fill: true, bleed: true }, h("div", {}, "full")));
  assert.doesNotMatch(bleedHtml, /\bpx-6\b/, "bleed 贴边模式不应保留外圈左右留白");
  assert.doesNotMatch(bleedHtml, /\bpt-(?:1|3)\b/, "bleed 贴边模式不应保留顶部留白");
  assert.match(primaryActionClass, /bg-cta/);
  assert.match(fieldClass, /bg-canvas/);
  assert.doesNotMatch(primaryActionClass + fieldClass, /ccode-well/);
});

test("PageHeader 单层 42px 顶栏融合：激活时直挂顶栏槽位不留空带，停用时回落页内页头", async () => {
  const { JSDOM } = await import("jsdom");
  const bundle = await build({
    stdin: {
      contents: `export {createElement, act} from 'react';
        export {createRoot} from 'react-dom/client';
        export {PageFrame, PageHeader, TitlebarPageContext} from './src/components/PageFrame';`,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "lucide-react"],
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), compiled, compiled.exports,
  );
  const { createElement: h, act, createRoot, PageFrame, PageHeader, TitlebarPageContext } = compiled.exports;

  const dom = new JSDOM(
    '<!doctype html><html><body><div id="ccode-titlebar-chat-title"></div><div id="ccode-titlebar-page-actions"></div><div id="root"></div></body></html>',
  );
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  try {
    const mount = dom.window.document.getElementById("root")!;
    const titleSlot = dom.window.document.getElementById("ccode-titlebar-chat-title")!;
    const actionsSlot = dom.window.document.getElementById("ccode-titlebar-page-actions")!;
    const root = createRoot(mount);

    await act(async () => {
      root.render(
        h(
          TitlebarPageContext.Provider,
          { value: true },
          h(
            PageFrame,
            { width: "wide" },
            h(PageHeader, {
              title: "专家团",
              meta: "每个团是一套研究流程",
              actions: h("button", { type: "button" }, "新建"),
            }),
          ),
        ),
      );
    });
    assert.match(titleSlot.textContent ?? "", /专家团/);
    assert.match(titleSlot.textContent ?? "", /每个团是一套研究流程/);
    assert.match(actionsSlot.textContent ?? "", /新建/);
    assert.equal(mount.querySelector(".ccode-page-header"), null, "已融进顶栏后，页内不再叠第二层页头");

    await act(async () => {
      root.render(
        h(
          TitlebarPageContext.Provider,
          { value: false },
          h(
            PageFrame,
            { width: "wide" },
            h(PageHeader, {
              title: "专家团",
              meta: "每个团是一套研究流程",
              actions: h("button", { type: "button" }, "新建"),
            }),
          ),
        ),
      );
    });
    assert.equal(titleSlot.textContent, "", "停用（如隐藏侧栏显灵动岛）时立即撤出顶栏槽位");
    assert.equal(actionsSlot.textContent, "");
    assert.ok(mount.querySelector(".ccode-page-header"), "停用时自动回落页内页头");

    await act(async () => {
      root.unmount();
    });
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else Object.assign(globalThis, { window: prevWindow });
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else Object.assign(globalThis, { document: prevDocument });
    if (prevAct === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    else Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: prevAct });
    dom.window.close();
  }
});
