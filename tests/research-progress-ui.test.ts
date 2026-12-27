/** 整体进度：对话顶栏「1 / 5」与右栏概览里逐步列出的流程（2026-12-27） */
import assert from "node:assert/strict";
import test from "node:test";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import { createF0BlankProjectsFixture, mountUiHarness } from "./research-chat-ui-harness.ts";

const review = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

function mount(steps: unknown[]) {
  const f0 = createF0BlankProjectsFixture();
  f0.researchConfig.steps = structuredClone(steps) as typeof f0.researchConfig.steps;
  const base = f0.createInvoke() as Invoke;
  const ui = mountUiHarness(async (cmd, args) => {
    if (cmd === "list_workspaces") {
      return review.steps.slice(0, 2).map((step, i) => ({
        id: step.workspaceName, name: step.workspaceName, repoPath: f0.researchRoot, worktreePath: "",
        status: i === 0 ? "archived" : "active", mergedAt: i === 0 ? "2026-12-20T04:00:00Z" : null,
      }));
    }
    if (cmd === "existing_files") return (args.paths as string[]).filter((p) => p === "papers/included.md").map((path) => ({ path, abs: path }));
    return base(cmd, args);
  });
  return { f0, ui };
}

test("顶栏写明做到第几步，点一下打开概览；没有研究步骤就不出现", async () => {
  const { f0, ui } = mount(review.steps);
  let opened = 0;
  const show = async (cwd: string) => {
    await ui.act(async () => ui.root.render(ui.createElement(ui.ResearchProgressButton, { cwd, onOpen: () => { opened += 1; } })));
    await ui.flush(5);
  };
  try {
    await show(f0.researchRoot);
    const button = ui.host.querySelector<HTMLButtonElement>("[data-research-progress]");
    assert.equal(button?.textContent, "1 / 5");
    assert.match(button.getAttribute("aria-label") ?? "", new RegExp(`5 步已保存 1 步，正在做「${review.steps[1]!.name}」`));
    await ui.act(async () => button.click());
    assert.equal(opened, 1);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
  const blank = mount([]);
  try {
    await blank.ui.act(async () => blank.ui.root.render(blank.ui.createElement(blank.ui.ResearchProgressButton, { cwd: blank.f0.researchRoot, onOpen: () => {} })));
    await blank.ui.flush(5);
    assert.equal(blank.ui.host.textContent, "");
  } finally {
    await blank.ui.cleanup();
    blank.f0.cleanup();
  }
});

test("概览逐步列出整条流程：点做完的打开成果，点没做的去任务与清单", async () => {
  const { f0, ui } = mount(review.steps);
  const files: string[] = [];
  const tabs: string[] = [];
  try {
    await ui.act(async () => ui.root.render(ui.createElement(ui.ProjectOverviewPane, {
      projectRoot: f0.researchRoot, active: true, timeZone: "Asia/Shanghai",
      onOpenFile: (file: { path: string }) => files.push(file.path.replace(/\\/g, "/")),
      onOpenResearchChecklist: (tab: string) => tabs.push(tab),
    })));
    await ui.flush(8);
    const section = ui.host.querySelector("[data-testid='overview-section-stages']")!;
    assert.match(section.textContent ?? "", /整体进度1 \/ 5 步/);
    const rows = [...section.querySelectorAll<HTMLButtonElement>("[data-progress-step]")];
    assert.deepEqual(rows.map((row) => row.dataset.progressStep), ["saved", "active", "later", "later", "later"]);
    assert.match(rows[0]!.textContent ?? "", /12-20/);
    assert.match(rows[1]!.textContent ?? "", /进行中/);
    await ui.act(async () => rows[0]!.click());
    assert.equal(files.length, 1);
    assert.match(files[0]!, /papers\/included\.md$/);
    await ui.act(async () => rows[3]!.click());
    assert.deepEqual(tabs, ["tasks"]);
  } finally {
    await ui.cleanup();
    f0.cleanup();
  }
});
