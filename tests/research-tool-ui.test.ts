import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import { SELECT, pickOption } from "./select-menu.ts";

async function harness(contents: string) {
  const result = await build({ stdin: { contents: `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; ${contents}`, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react", "react-dom/client", "react/jsx-runtime"] });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const raf = (cb: FrameRequestCallback) => Number(setTimeout(() => cb(Date.now()), 0));
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: raf, cancelAnimationFrame: clearTimeout })) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]); Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", result.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const root = mod.exports.createRoot(dom.window.document.getElementById("root"));
  return { ...mod.exports, root, dom, host: dom.window.document.getElementById("root")!, close: async () => {
    await mod.exports.act(async () => root.unmount()); dom.window.close();
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  } };
}

test("流程编辑器选择 Origin 后交付技能、工程、图和项目偏好，不直接写外部库", async () => {
  const ui = await harness("export {default as Editor} from './src/components/PipelineEditor';");
  let saved: any[] = []; const invokes: string[] = [];
  Object.assign(ui.dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string) => { invokes.push(command); if (command === "list_skills") return []; throw new Error(command); } } });
  try {
    const steps = PIPELINE_TEMPLATES.find((t) => t.id === "research-paper")!.steps;
    await ui.act(async () => ui.root.render(ui.createElement(ui.Editor, { projectName: "Fixture", projectPath: "/fixture", config: { steps, resources: [], settings: ["原始数据只读"], artifactDir: "artifacts" }, warnings: [], saving: false, onSave: (...args: any[]) => { saved = args; }, onClose() {}, onConfigReload() {} })));
    const label = [...ui.host.querySelectorAll("label")].find((l: any) => l.textContent.startsWith("数值图")) as HTMLLabelElement;
    await pickOption(ui.act, label.querySelector(SELECT)!, "origin");
    const button = [...ui.host.querySelectorAll("button")].find((b: any) => b.textContent === "保存") as HTMLButtonElement;
    await ui.act(async () => button.click());
    const analysis = saved[0].find((s: any) => s.name === "结果分析");
    assert.ok(analysis.skills.includes("origin-plot"));
    assert.ok(analysis.expectedArtifacts.includes("artifacts/origin/project.opju"));
    assert.ok(saved[1].includes("科研工具/plotting：origin"));
    assert.ok(saved[1].includes("原始数据只读"));
    assert.deepEqual(invokes,["list_skills"]);
  } finally { await ui.close(); }
});

test("工具预检：库里没有的先拦，没启用的不拦、只把名单交给确认开工", async () => {
  const ui = await harness("export {default as Preflight} from './src/components/ResearchToolPreflight';");
  const blocked: boolean[] = []; let status = "missing"; const invokes: string[] = [];
  Object.assign(ui.dom.window, { __TAURI_INTERNALS__: { invoke: async (command: string) => { invokes.push(command); assert.equal(command,"research_tool_preflight"); return [{name:"origin-plot",status,detail:status==="available"?"已启用":"技能未安装；请到技能页安装",blocking:status!=="available"}]; } } });
  const onBlocked = (v: boolean) => blocked.push(v);
  let pending: string[] = [];
  const onPending = (names: string[]) => { pending = names; };
  try {
    await ui.act(async () => ui.root.render(ui.createElement(ui.Preflight,{projectRoot:"/fixture",stepName:"分析",skills:["origin-plot"],agent:"codex",onBlocked,onPending})));
    assert.equal(blocked.at(-1),true);assert.match(ui.host.textContent!,/技能未安装/);assert.deepEqual(pending,[]);
    assert.ok([...ui.host.querySelectorAll("button")].some((b) => b.textContent === "打开技能页"));
    const recheck = () => [...ui.host.querySelectorAll("button")].find((b) => b.textContent === "重新检测") as HTMLButtonElement;
    // 库里有、只是没启用：不拦，也不在检查时动手启用
    status="not-enabled";await ui.act(async () => recheck().click());
    assert.equal(blocked.at(-1),false);assert.deepEqual(pending,["origin-plot"]);
    assert.match(ui.host.textContent!,/开始时启用 1 项给 Codex/);
    assert.equal(recheck(),undefined);
    await ui.act(async () => ui.root.render(ui.createElement(ui.Preflight,{key:"again",projectRoot:"/fixture",stepName:"分析",skills:["origin-plot"],agent:"codex",onBlocked,onPending})));
    status="available";await ui.act(async () => ui.root.render(ui.createElement(ui.Preflight,{key:"ready",projectRoot:"/fixture",stepName:"分析",skills:["origin-plot"],agent:"codex",onBlocked,onPending})));
    assert.deepEqual(pending,[]);
    assert.equal(blocked.at(-1),false);assert.equal(ui.host.textContent,"","都就绪时不出提示，技能芯片已经说明了");
    assert.deepEqual([...new Set(invokes)],["research_tool_preflight"]);
  } finally { await ui.close(); }
});

test("英文综述设定屏只填全局设定，不问稿件载体或 Blender", async () => {
  const ui = await harness("export {default as Pick} from './src/components/TemplatePickModal';");
  Object.assign(ui.dom.window, { __TAURI_INTERNALS__: { invoke: async () => ({ config: { settings: [], topic: "", steps: [] } }) } });
  try {
    await ui.act(async () => ui.root.render(ui.createElement(ui.Pick, {
      projectPath: "/fixture", projectName: "综述", onClose() {}, onOptOut() {}, onApplied() {},
    })));
    const review = [...ui.host.querySelectorAll("button")].find((b: { textContent: string }) => b.textContent.includes("英文综述")) as HTMLButtonElement;
    await ui.act(async () => review.click());
    const text = ui.host.textContent ?? "";
    assert.match(text, /综述角度/);
    assert.doesNotMatch(text, /稿件载体/);
    assert.doesNotMatch(text, /按需补齐交付/);
    assert.doesNotMatch(text, /结构 \/ 装置示意/);
    assert.doesNotMatch(text, /文献库交付/);
    // 0 项已填时主按钮是「暂不填写，直接应用模板」，避免误丢已选设定
    const btn = (label: string) => [...ui.host.querySelectorAll("button")].find((b: { textContent: string }) => b.textContent === label) as HTMLButtonElement | undefined;
    assert.ok(btn("暂不填写，直接应用模板"), "未选任何项时显示直接应用");
    assert.equal(btn("暂不填写，稍后补充"), undefined, "不留会丢弃已选项的独立跳过按钮");
    assert.ok([...ui.host.querySelectorAll("button")].some((b: { textContent: string }) => b.textContent.startsWith("严格检索档")), "综述深度应是点选");
    assert.doesNotMatch(ui.host.textContent ?? "", /目标期刊（可选）/);
    await ui.act(async () => btn("投期刊")!.click());
    assert.equal(btn("投期刊")!.getAttribute("aria-pressed"), "true");
    assert.match(ui.host.textContent ?? "", /目标期刊（可选）/);
    assert.ok(btn("保存设定并应用模板"), "已选至少一项后切为主保存按钮");
    assert.match(ui.host.textContent ?? "", /已选 1\/6，其余稍后可补/);
    // 选「聚焦某个子问题」追问具体聚焦什么
    assert.doesNotMatch(ui.host.textContent ?? "", /具体聚焦什么（可选）/);
    await ui.act(async () => btn("聚焦某个子问题")!.click());
    assert.match(ui.host.textContent ?? "", /具体聚焦什么（可选）/);
    // 选了「按期刊要求」后改去向为「课程作业」，隐藏并清空「按期刊要求」
    await ui.act(async () => btn("按期刊要求")!.click());
    assert.match(ui.host.textContent ?? "", /已选 3\/6，其余稍后可补/);
    await ui.act(async () => btn("课程作业")!.click());
    assert.equal(btn("按期刊要求"), undefined, "非期刊去向应隐藏按期刊要求");
    assert.match(ui.host.textContent ?? "", /已选 2\/6，其余稍后可补/);
    // 综述深度只能二选一（检索步按原文认「严格检索档」），不给「其他…」；文献数据抽取表用专属通栏「自己指定列…」
    const others = [...ui.host.querySelectorAll("button")].filter((b: { textContent: string }) => b.textContent === "其他…");
    assert.equal(others.length, 4);
    const customCols = [...ui.host.querySelectorAll("button")].find((b: { textContent: string }) => b.textContent.startsWith("自己指定列…")) as HTMLButtonElement;
    assert.ok(customCols, "文献数据抽取表应展示「自己指定列…」通栏卡片");
    assert.match(customCols.className, /col-span-2/);
    await ui.act(async () => customCols.click());
    assert.ok([...ui.host.querySelectorAll("input")].some((el: HTMLInputElement) => el.placeholder.includes("催化剂")));
    assert.ok([...ui.host.querySelectorAll("button")].some((b: { textContent: string }) => b.textContent.startsWith("让 AI 提议列")));
    assert.doesNotMatch(ui.host.textContent ?? "", /读者预期|系统综述/);
  } finally { await ui.close(); }
});
