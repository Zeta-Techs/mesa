/**
 * 研究模板在主对话里的入口与接续（2026-12-27）：
 * 不管从哪里套的模板，引导都接在对话末尾；接在后面的一段从它自己的第一步起，已经定过的设定不重问。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { pathKey } from "../src/path-utils.ts";
import { PIPELINE_TEMPLATES, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { createF0BlankProjectsFixture, makeChatSurfaceProps, mountUiHarness, setNativeInputValue } from "./research-chat-ui-harness.ts";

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

test("聊开后打 /模板：末尾出起步卡，主题从聊过的话里带；取消不落盘", async () => {
  const f0 = createF0BlankProjectsFixture();
  const { ui, render, button, click, comesAfter } = mount(f0);
  const typeAndEnter = async (text: string) => {
    const box = ui.host.querySelector("textarea")!;
    await ui.act(async () => setNativeInputValue(ui.w, box, text));
    await ui.act(async () => {
      box.dispatchEvent(new ui.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await ui.flush(5);
  };
  const topicBox = () => ui.host.querySelector("[data-research-main-settings] input") as HTMLInputElement;
  try {
    await render("main", [says("u1", "想写一篇钙钛矿稳定性的综述"), says("a1", "可以先定范围", "assistant")]);
    assert.equal(ui.host.querySelector("[data-research-main-starter='1']"), null, "没要就不主动弹");

    await typeAndEnter("/模板");
    const starter = ui.host.querySelector("[data-research-main-starter='1']");
    assert.ok(starter);
    assert.ok(comesAfter(starter, "可以先定范围"));
    assert.equal(ui.host.querySelector("textarea")!.value, "", "命令不进对话");
    await ui.act(async () => [...starter.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("撰写综述"))!.click());
    await ui.flush(3);
    assert.equal(topicBox().value, "钙钛矿稳定性");
    await click("取消");
    assert.equal(ui.host.querySelector("[data-research-main-settings]"), null);

    await typeAndEnter("/模板 单原子催化剂");
    await click("更多");
    await ui.act(async () => [...ui.host.querySelectorAll("button")].find((b) => (b.textContent ?? "").startsWith("毕业论文"))!.click());
    await ui.flush(3);
    assert.equal(topicBox().value, "单原子催化剂");
    assert.equal(f0.researchConfig.steps.length, 0, "没点应用就不写项目");
    assert.ok(button("取消"));
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("已有流程时打 /模板：在后面接一段，套过的标出来，首投接过就给下一轮返修", async () => {
  const f0 = createF0BlankProjectsFixture();
  const review = template("review");
  f0.researchConfig.steps = structuredClone([...review.steps, ...pipelineStepsForTemplate(template("submission-rebuttal"), "initial", 1)]);
  const { ui, render, click } = mount(f0);
  try {
    ui.w.localStorage.setItem(`mesa-research-onboarding:${f0.projects[0]!.id}`, JSON.stringify({ workspaceName: "lit-search", stepName: review.steps[0]!.name, templateName: review.name, phase: "done" }));
    await render("main", [says("u1", "审稿意见回来了")]);
    const box = ui.host.querySelector("textarea")!;
    await ui.act(async () => setNativeInputValue(ui.w, box, "/模板"));
    await ui.act(async () => {
      box.dispatchEvent(new ui.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await ui.flush(5);
    const starter = ui.host.querySelector("[data-research-main-starter='1']")!;
    assert.match(starter.textContent ?? "", /接着做什么？/);
    const pick = (label: string) => [...starter.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes(label))!;
    assert.ok(pick("撰写综述").disabled);
    assert.match(pick("撰写综述").textContent ?? "", /已在流程里/);
    await ui.act(async () => pick("处理已有稿件").click());
    await ui.flush(3);
    await click("保存设定并应用");
    assert.equal(f0.researchConfig.steps.length, review.steps.length + 3, "接在后面，原来的一步不少");
    assert.equal(f0.researchConfig.steps[f0.researchConfig.steps.length - 1]!.name, "审稿意见回复（第1轮）");
    assert.match(ui.host.querySelector("[data-research-main-invite='1']")?.textContent ?? "", /第 8 步，共 8 步/);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("整套做完后问要不要接着投稿：点了出设定卡，接在后面，问话自己收起", async () => {
  const f0 = createF0BlankProjectsFixture();
  const review = template("review");
  const polish = review.steps[review.steps.length - 1]!;
  f0.researchConfig.steps = structuredClone([...review.steps]);
  const invite = {
    inviteId: "润色与定稿::v1", versionId: "v1abcdef", versionNumber: 1, savedAt: "2026-12-26T08:00:00Z", savedStepName: polish.name,
    savedWorkspaceName: polish.workspaceName, nextStepName: null, nextWorkspaceName: null, handledAction: null, handledAt: null,
    facts: { kind: "artifacts", includedCount: null, fulltextCount: null, abstractOnlyCount: null, missingFulltextCount: null, abstractOnlyTitles: [], artifactFacts: [] },
  };
  const { ui, render, click } = mount(f0, (cmd) => cmd === "get_active_adoption_invite" ? invite : undefined);
  const card = () => ui.host.querySelector("[data-adoption-invite-card='1']");
  try {
    ui.w.localStorage.setItem(`mesa-research-onboarding:${f0.projects[0]!.id}`, JSON.stringify({ workspaceName: "lit-search", stepName: review.steps[0]!.name, templateName: review.name, phase: "done" }));
    await render("main", [says("u1", "定稿存好了")]);
    assert.match(card()?.textContent ?? "", /稿件定稿了，要接着投稿吗？/);
    await click("接着投稿");
    assert.ok(ui.host.querySelector("[data-research-main-settings='submission-rebuttal']"));
    assert.equal(f0.researchConfig.steps.length, review.steps.length, "没填完设定不写项目");
    await click("保存设定并应用");
    assert.deepEqual(f0.researchConfig.steps.slice(review.steps.length).map((s) => s.workspaceName), ["journal-format", "submission-materials"]);
    assert.equal(card(), null, "已经接上，不再问");
    assert.match(ui.host.querySelector("[data-research-main-invite='1']")?.textContent ?? "", /第 6 步，共 7 步/);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("AI 递的模板卡：点了只打开设定，带上聊好的主题，不写项目、不记回执", async () => {
  const f0 = createF0BlankProjectsFixture();
  const card = {
    cardId: "mca-t1", rawKind: "suggest_template", kind: "suggest_template", kindLabel: "选用模板", projectRef: f0.researchRoot,
    targetRef: "英文综述", targetStepIndex: null, targetStepName: null, targetWorkspaceName: null, sourceRevision: null, currentRevision: null,
    title: "用英文综述开始", proposedChanges: "你说要写一篇综述", scopeSummary: "模板：英文综述", requiresConfirmation: false,
    validationStatus: "valid", rejectionGuidance: null, round: 1, idempotencyKey: "p::suggest_template::t1::r1::open",
    executionState: "pending", executedResult: null, payload: { templateId: "review", topic: "GLP-1 与心血管结局" }, createdAt: "2026-12-27T00:00:00Z",
  };
  const recorded: Record<string, unknown>[] = [];
  const { ui, render, button, click } = mount(f0, (cmd, args) => {
    if (cmd === "list_main_chat_action_cards") return [card];
    if (cmd === "prepare_main_chat_action_execution") return { status: "ready", card };
    if (cmd === "record_main_chat_action_outcome") {
      recorded.push(args);
      return { ...card, executionState: "executed", executedResult: args.resultSummary };
    }
    return undefined;
  });
  try {
    await render("main", [says("u1", "帮我写篇综述")]);
    assert.match(ui.host.querySelector("[data-action-kind='suggest_template']")?.textContent ?? "", /现在不会改项目/);
    await click("打开设定");
    const settings = ui.host.querySelector("[data-research-main-settings='review']");
    assert.ok(settings, "对话末尾打开英文综述的设定");
    assert.equal(settings.querySelector("input")!.value, "GLP-1 与心血管结局");
    assert.equal(f0.researchConfig.steps.length, 0);
    assert.equal(recorded[0]?.recordReceipt, false);
    assert.equal(button("打开设定"), undefined, "点过的卡收走");
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("打开空的主对话：论文做到哪步就从哪步接，不套综述的阶段；已有稿件的项目刚套模板也不会丢邀请", async () => {
  const f0 = createF0BlankProjectsFixture();
  const paper = pipelineStepsForTemplate(template("research-paper"));
  f0.researchConfig.steps = structuredClone(paper);
  f0.researchConfig.topic = "氧化层与停机衰减";
  let active = false;
  const { ui, render, click } = mount(f0, (cmd) => cmd === "list_workspaces"
    ? paper.slice(0, active ? 5 : 4).map((step, i) => ({ id: step.workspaceName, name: step.workspaceName, repoPath: f0.researchRoot, worktreePath: "", status: i < 4 ? "archived" : "active", mergedAt: i < 4 ? "2026-12-20T00:00:00Z" : null }))
    : undefined);
  try {
    await render("main", []);
    const row = ui.host.querySelector("[data-flow-resume='1']");
    assert.match(row?.textContent ?? "", new RegExp(`4 / ${paper.length} 步已保存，接着是第 5 步「${paper[4]!.name}」`));
    assert.doesNotMatch(ui.host.textContent ?? "", /证据与大纲复核|原文与精读核对/);
    await click("准备这一步");
    assert.match(ui.host.querySelector("[data-research-main-invite='1']")?.textContent ?? "", new RegExp(`第 5 步，共 ${paper.length} 步 · ${paper[4]!.name}`));

    active = true;
    await render("again", []);
    assert.match(ui.host.querySelector("[data-flow-resume='1']")?.textContent ?? "", new RegExp(`第 5 步「${paper[4]!.name}」做到一半`));
    assert.ok([...ui.host.querySelectorAll("button")].some((b) => b.textContent === "回到这一步"));
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("项目里本来就有稿件：排 LaTeX 的第一步邀请不会被当成已经做过", async () => {
  const f0 = createF0BlankProjectsFixture();
  const latex = pipelineStepsForTemplate(template("latex-paper"));
  f0.researchConfig.steps = structuredClone(latex);
  const { ui, render } = mount(f0, (cmd) => cmd === "existing_files" ? [{ path: "manuscript/draft.md", abs: "" }] : undefined);
  try {
    ui.w.localStorage.setItem(`mesa-research-onboarding:${f0.projects[0]!.id}`, JSON.stringify({ workspaceName: latex[0]!.workspaceName, stepName: latex[0]!.name, templateName: "LaTeX 排版（已有稿件）", phase: "discussion" }));
    await render("main", []);
    assert.match(ui.host.querySelector("[data-research-main-invite='1']")?.textContent ?? "", /第 1 步，共 4 步/);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("手上已有实验数据：全套步骤都加，从结果分析起邀请，写明数据放哪，不再问文献来源", async () => {
  const f0 = createF0BlankProjectsFixture();
  const { ui, render, click } = mount(f0);
  try {
    await render("main", []);
    const starter = ui.host.querySelector("[data-research-main-starter='1']")!;
    await ui.act(async () => [...starter.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("研究论文"))!.click());
    await ui.flush(5);
    const card = () => ui.host.querySelector("[data-research-main-settings='research-paper']")!;
    assert.ok(card().querySelector("[aria-label='文献来源']"));
    assert.equal(card().querySelector("[data-start-point]"), null, "默认从头做");
    await click("实验数据");
    const paper = template("research-paper").steps;
    const at = paper.findIndex((step) => step.workspaceName === "exp-analysis");
    assert.match(card().querySelector("[data-start-point]")?.textContent ?? "", new RegExp(`从第 ${at + 1} 步「${paper[at]!.name}」做起，前 ${at} 步不用做.*data/raw/`));
    assert.equal(card().querySelector("[aria-label='文献来源']"), null);
    await click("保存设定并应用");

    assert.equal(f0.researchConfig.steps.length, paper.length, "前面的步骤仍在，以后还能回去做");
    assert.match(f0.researchConfig.settings.join("\n"), /科研论文从哪步做起：「/);
    const invite = ui.host.querySelector("[data-research-main-invite='1']")!;
    assert.match(invite.textContent ?? "", new RegExp(`第 ${at + 1} 步，共 ${paper.length} 步 · ${paper[at]!.name}`));
    assert.match(invite.querySelector("[data-invite-materials]")?.textContent ?? "", /开工前把实验数据放到 data\/raw\//);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});

test("只做一件事：开场白填进输入框就收起，不发送、不写项目；已有流程打 /模板 也有这一组", async () => {
  const f0 = createF0BlankProjectsFixture();
  const { ui, render, click } = mount(f0);
  const composer = () => ui.host.querySelector("textarea") as HTMLTextAreaElement;
  try {
    await render("main", []);
    await click("查统计");
    assert.match(composer().value, /^检查这份稿子的统计[\s\S]*只看不改[\s\S]*稿子（拖进来或写路径/);
    assert.equal(ui.host.querySelector("[data-research-main-starter]"), null);
    assert.ok(ui.host.querySelector("[data-research-main-collapsed='1']"), "想套模板还能再打开");

    await render("main", [says("u1", "先聊聊")]);
    await ui.act(async () => setNativeInputValue(ui.w, composer(), "/模板"));
    await ui.act(async () => { composer().dispatchEvent(new ui.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await ui.flush(5);
    await click("模拟审稿");
    assert.match(composer().value, /^从审稿人的角度/);
    assert.equal(ui.host.querySelector("[data-research-main-starter]"), null);
    assert.equal(f0.calls.some((c) => ["apply_pipeline_template", "write_project_config"].includes(c.cmd)), false);
    assert.equal(f0.researchConfig.steps.length, 0);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});
