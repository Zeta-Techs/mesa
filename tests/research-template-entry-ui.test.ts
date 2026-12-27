/**
 * 研究模板在主对话里的入口与接续（2026-12-27）：
 * 不管从哪里套的模板，引导都接在对话末尾；接在后面的一段从它自己的第一步起，已经定过的设定不重问。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { pathKey } from "../src/path-utils.ts";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { createF0BlankProjectsFixture, makeChatSurfaceProps, mountUiHarness } from "./research-chat-ui-harness.ts";

type Fixture = ReturnType<typeof createF0BlankProjectsFixture>;
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const template = (id: string) => PIPELINE_TEMPLATES.find((t) => t.id === id)!;
const says = (id: string, text: string, role = "user") => ({
  id, role, blocks: [{ kind: "text", text }], timestamp: null, usage: null,
});

function mount(f0: Fixture, override?: (cmd: string, args: Record<string, unknown>) => unknown) {
  const base = f0.createInvoke() as Invoke;
  const ui = mountUiHarness(async (cmd, args) => {
    const own = override?.(cmd, args);
    return own !== undefined ? own : base(cmd, args);
  });
  const render = async (key: string, messages: unknown[]) => {
    await ui.act(async () => {
      ui.root.render(ui.createElement(ui.ChatSurface, makeChatSurfaceProps({
        key, cwd: f0.researchRoot, tabId: "tab-main", reuseKey: f0.mainReuseKey, messages,
      })));
    });
    await ui.flush(6);
  };
  const button = (label: string) =>
    [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label);
  const click = async (label: string) => {
    const hit = button(label);
    assert.ok(hit, `应有「${label}」`);
    await ui.act(async () => hit.click());
    await ui.flush(5);
  };
  /** 卡片排在这句话后面 */
  const comesAfter = (card: Element, text: string) => {
    const said = [...ui.host.querySelectorAll("*")].filter((el) => el.children.length === 0 && (el.textContent ?? "").includes(text)).pop();
    assert.ok(said, `对话里应有「${text}」`);
    return Boolean(said.compareDocumentPosition(card) & ui.w.Node.DOCUMENT_POSITION_FOLLOWING);
  };
  return { ui, render, button, click, comesAfter };
}

test("聊到一半在别处接上投稿：末尾出设定卡，从接上的第一步邀请，定过的不重问；没理它就收成一行", async () => {
  const f0 = createF0BlankProjectsFixture();
  const review = template("review");
  const submission = pipelineStepsForTemplate(template("submission-rebuttal"), "initial", 1);
  f0.researchConfig.steps = structuredClone([...review.steps, ...submission]);
  f0.researchConfig.settings = ["目标期刊：Energy & Environmental Science", "去向：投期刊"];
  const chat = mount(f0, (cmd) => cmd === "list_workspaces"
    ? review.steps.map((step) => ({ id: step.workspaceName, name: step.workspaceName, repoPath: f0.researchRoot, worktreePath: "", status: "archived", mergedAt: "2026-12-20T00:00:00Z" }))
    : undefined);
  const { ui, render, click, comesAfter } = chat;
  const idKey = `mesa-research-onboarding:${f0.projects[0]!.id}`;
  const pathOnly = `mesa-research-onboarding:${pathKey(f0.researchRoot, f0.isWindows)}`;
  const phase = () => JSON.parse(ui.w.localStorage.getItem(idKey) ?? "null")?.phase;
  try {
    // 项目设置、流程编辑器只知道路径，按路径记；综述那一段早就办完了
    ui.w.localStorage.setItem(idKey, JSON.stringify({ workspaceName: "lit-search", stepName: review.steps[0]!.name, templateName: review.name, phase: "done" }));
    ui.w.localStorage.setItem(pathOnly, JSON.stringify({
      workspaceName: submission[0]!.workspaceName, stepName: submission[0]!.name, templateName: "投稿与返修", phase: "settings",
    }));
    const talk = [says("u1", "综述写完了，准备投出去"), says("a1", "好，先定期刊格式", "assistant")];
    await render("main", talk);
    const card = ui.host.querySelector("[data-research-main-settings='submission-rebuttal']");
    assert.ok(card, "对话聊开了也要出设定卡");
    assert.ok(comesAfter(card, "好，先定期刊格式"), "设定卡接在最后一条消息后面");
    assert.match(card.textContent ?? "", /沿用项目里已定的：目标期刊/);
    assert.equal(card.querySelector("[aria-label='目标期刊']"), null, "已经定过的不再问");

    await click("保存设定");
    const invite = ui.host.querySelector("[data-research-main-invite='1']");
    assert.ok(invite, "补完设定接着邀请");
    assert.match(invite.textContent ?? "", /第 6 步，共 7 步 · 期刊格式适配/, "从接上的那一步起，不是第 1 步");
    assert.equal(phase(), "discussion");

    await render("main", [...talk, says("u2", "先问个别的")]);
    assert.equal(ui.host.querySelector("[data-research-main-invite='1']"), null, "没理卡片接着聊，就不占着末尾");
    const folded = ui.host.querySelector("[data-research-main-folded='1']");
    assert.match(folded?.textContent ?? "", /下一步「期刊格式适配」还没开始/);
    await click("继续");
    assert.ok(ui.host.querySelector("[data-research-main-invite='1']"));
    await click("稍后");
    assert.equal(phase(), "parked");
    assert.equal(ui.host.querySelector("[data-research-main-folded='1'], [data-research-main-invite='1']"), null);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("接在后面的一段已经开工：不再邀请", async () => {
  const f0 = createF0BlankProjectsFixture();
  const review = template("review");
  const submission = pipelineStepsForTemplate(template("submission-rebuttal"), "initial", 1);
  f0.researchConfig.steps = structuredClone([...review.steps, ...submission]);
  const { ui, render } = mount(f0, (cmd) => cmd === "list_workspaces"
    ? [{ id: "w", name: "journal-format", repoPath: f0.researchRoot, worktreePath: "", status: "active", mergedAt: null }]
    : undefined);
  const key = `mesa-research-onboarding:${f0.projects[0]!.id}`;
  try {
    ui.w.localStorage.setItem(key, JSON.stringify({ workspaceName: "journal-format", stepName: submission[0]!.name, templateName: "投稿与返修", phase: "discussion" }));
    await render("main", [says("u1", "继续")]);
    assert.equal(ui.host.querySelector("[data-research-main-invite='1']"), null);
    assert.equal(JSON.parse(ui.w.localStorage.getItem(key)!).phase, "done");
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});
