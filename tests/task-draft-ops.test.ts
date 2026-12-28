/**
 * T08a `src/task-draft-ops.ts` 与主对话版 `discussOpeningPrompt` 单元测试：
 * - `previewTaskDraft`：空稿、桩稿、已有正文三种形态下写盘命令调用数恒为 0，后端命令序列与参数同抽取前 `loadTaskMdForStep` 完全一致；
 * - `seedTaskDraftIfEmpty`：空稿与仅含桩小节的草稿执行 1 次 `write_task_draft` 并返回 `true`，已有可执行正文时 0 次写盘并返回 `false`；
 * - `pickFocusTaskDraftStep` 与 `summarizeTaskDraftForRead`：定位第一个未开工步骤并提取简洁阅读版；
 * - `discussOpeningPrompt({ surface: "main-chat" })`：保留苏格拉底式提问与任务书读写边界，结尾由「回 Mesa 点「开始」」改为「我说开始，就给我启动卡」。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { discussOpeningPrompt } from "../src/discuss-prompt.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import {
  pickFocusTaskDraftStep,
  previewTaskDraft,
  seedTaskDraftIfEmpty,
  summarizeTaskDraftForRead,
} from "../src/task-draft-ops.ts";
import type { ProjectConfigDto, ProjectStepDto, TaskDraftDto, WorkspaceDto } from "../src/types.ts";

const WRITE_COMMANDS = new Set([
  "write_task_draft",
  "write_project_config",
  "apply_pipeline_template",
  "write_workspace_task_md",
  "append_step_draft",
]);

function makeReviewConfig(): { cfg: ProjectConfigDto; firstStep: ProjectStepDto; secondStep: ProjectStepDto } {
  const tpl = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const steps = structuredClone(tpl.steps);
  const cfg: ProjectConfigDto = {
    topic: "碱性电解水非贵金属催化剂长期稳定性",
    settings: ["去向：投期刊", "综述角度：（领域全景 / 聚焦某个子问题）"],
    artifactDir: "artifacts",
    resources: [],
    steps,
    litSource: "zotero",
    workMode: "research",
  };
  return { cfg, firstStep: steps[0]!, secondStep: steps[1]! };
}

function createDraftInvokeRecorder(initialDrafts: Record<string, TaskDraftDto | null> = {}) {
  const drafts = new Map<string, TaskDraftDto | null>(Object.entries(initialDrafts));
  const calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
  let revSeq = 1;

  const invoke = async <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, args: args ? structuredClone(args) : undefined });
    if (cmd === "read_task_draft") {
      const stepName = String(args?.stepName ?? "");
      const cur = drafts.get(stepName);
      return (
        cur ?? {
          relPath: `.ccode/drafts/${stepName}.md`,
          text: null,
          revision: null,
        }
      ) as T;
    }
    if (cmd === "write_task_draft") {
      const stepName = String(args?.stepName ?? "");
      const content = String(args?.content ?? "");
      const expected = (args?.expectedRevision as string | null | undefined) ?? null;
      const cur = drafts.get(stepName);
      const curRev = cur?.revision ?? null;
      if (curRev !== expected) {
        throw new Error("任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。");
      }
      const next: TaskDraftDto = {
        relPath: cur?.relPath ?? `.ccode/drafts/${stepName}.md`,
        text: content,
        revision: `rev-${revSeq++}`,
      };
      drafts.set(stepName, next);
      return next as T;
    }
    if (cmd === "read_artifacts_manifest") return [] as T;
    if (cmd === "list_skills") {
      return [{ name: "lit-search", description: "文献检索", provides: ["literature-search"] }] as T;
    }
    if (cmd === "research_upstream_acceptances") return [] as T;
    if (cmd === "project_memory_for_ai") return { lines: ["已定：聚焦 >=500 mA/cm2 工况"] } as T;
    if (cmd === "run_list") return [] as T;
    if (cmd === "research_profile_context") return "" as T;
    throw new Error(`unexpected command: ${cmd}`);
  };

  return { calls, drafts, invoke };
}

test("previewTaskDraft：空稿、桩稿与已有正文均零写盘，且调用命令与参数序列与原 loadTaskMdForStep 完全一致", async () => {
  const { cfg, firstStep, secondStep } = makeReviewConfig();
  const projectPath = "/tmp/rmc-preview-project";

  // 1. 空稿预览：0 写盘，hasBody=false，返回完整拼装稿且精确匹配后端只读命令序列
  const recEmpty = createDraftInvokeRecorder();
  const emptyRes = await previewTaskDraft(projectPath, secondStep, cfg, {
    invoke: recEmpty.invoke,
    isWindows: false,
  });
  assert.equal(emptyRes.hasBody, false);
  assert.equal(emptyRes.revision, null);
  assert.match(emptyRes.text, new RegExp(`# ${secondStep.name}`));
  assert.match(emptyRes.text, /碱性电解水非贵金属催化剂长期稳定性/);
  assert.match(emptyRes.text, /## 预期产物/);
  assert.equal(
    recEmpty.calls.filter((c) => WRITE_COMMANDS.has(c.cmd)).length,
    0,
    "previewTaskDraft 空稿预览不得产生任何写盘调用",
  );
  assert.deepEqual(
    recEmpty.calls,
    [
      { cmd: "read_task_draft", args: { projectRoot: projectPath, stepName: secondStep.name } },
      { cmd: "read_artifacts_manifest", args: { repoPath: projectPath } },
      { cmd: "list_skills", args: undefined },
      { cmd: "read_task_draft", args: { projectRoot: projectPath, stepName: secondStep.name } },
      { cmd: "read_task_draft", args: { projectRoot: projectPath, stepName: firstStep.name } },
      {
        cmd: "research_upstream_acceptances",
        args: { projectRoot: projectPath, stepName: secondStep.name },
      },
      { cmd: "project_memory_for_ai", args: { path: projectPath } },
      { cmd: "run_list", args: { projectRoot: projectPath } },
      { cmd: "research_profile_context", args: undefined },
    ],
    "抽取后调用的后端命令顺序与参数必须与原 loadTaskMdForStep + buildTaskMdPreview 完全一致",
  );

  // 2. 桩稿（仅有空的讨论占位小节）：仍视为未生成正文（hasBody=false），合并模板拼装且 0 写盘
  const stubText = `# ${firstStep.name}\n\n## 已定方向\n- 电流密度：>=500 mA/cm2\n\n## 待拍板\n`;
  const recStub = createDraftInvokeRecorder({
    [firstStep.name]: {
      relPath: ".ccode/drafts/lit-search.md",
      text: stubText,
      revision: "rev-stub",
    },
  });
  const stubRes = await previewTaskDraft(projectPath, firstStep, cfg, {
    invoke: recStub.invoke,
    isWindows: false,
  });
  assert.equal(stubRes.hasBody, false);
  assert.equal(stubRes.revision, "rev-stub");
  assert.match(stubRes.text, /电流密度：>=500 mA\/cm2/, "桩稿中已记录的决策必须带入预览");
  assert.match(stubRes.text, /## 预期产物/, "桩稿预览应自动拼齐完整步骤简报与产物段");
  assert.equal(recStub.calls.filter((c) => WRITE_COMMANDS.has(c.cmd)).length, 0);

  // 3. 已有可执行正文的草稿：hasBody=true，保留用户正文并同步待定全局设定段，0 写盘
  const bodyText = `# ${firstStep.name}\n\n我们人工定稿的检索任务书正文：重点评估工业级碱性电解槽测试。\n\n## 预期产物\n- papers/included.json\n`;
  const recBody = createDraftInvokeRecorder({
    [firstStep.name]: {
      relPath: ".ccode/drafts/lit-search.md",
      text: bodyText,
      revision: "rev-body-1",
    },
  });
  const bodyRes = await previewTaskDraft(projectPath, firstStep, cfg, {
    invoke: recBody.invoke,
    isWindows: false,
  });
  assert.equal(bodyRes.hasBody, true);
  assert.equal(bodyRes.revision, "rev-body-1");
  assert.match(bodyRes.text, /人工定稿的检索任务书正文/);
  assert.match(bodyRes.text, /综述角度：（领域全景 \/ 聚焦某个子问题）/);
  assert.equal(recBody.calls.filter((c) => WRITE_COMMANDS.has(c.cmd)).length, 0);
});

test("seedTaskDraftIfEmpty：仅在空稿或桩稿时写 1 次（带 expectedRevision 与讨论小节），已有正文时 0 次写入", async () => {
  const { cfg, firstStep } = makeReviewConfig();
  const projectPath = "/tmp/rmc-seed-project";

  // 1. 空稿：写 1 次，expectedRevision 为 null，落盘内容包含模板拼装 + 「## 已定方向」「## 待拍板」
  const rec = createDraftInvokeRecorder();
  let resolvedRel = "";
  const seededFromEmpty = await seedTaskDraftIfEmpty(projectPath, firstStep, cfg, {
    invoke: rec.invoke,
    isWindows: false,
    onResolvedRelPath: (p) => {
      resolvedRel = p;
    },
  });
  assert.equal(seededFromEmpty, true);
  assert.equal(resolvedRel, `.ccode/drafts/${firstStep.name}.md`);
  const writes1 = rec.calls.filter((c) => c.cmd === "write_task_draft");
  assert.equal(writes1.length, 1);
  assert.deepEqual(writes1[0]!.args?.projectRoot, projectPath);
  assert.deepEqual(writes1[0]!.args?.stepName, firstStep.name);
  assert.equal(writes1[0]!.args?.expectedRevision, null);
  const writtenContent = String(writes1[0]!.args?.content ?? "");
  assert.match(writtenContent, /## 已定方向/);
  assert.match(writtenContent, /## 待拍板/);
  assert.match(writtenContent, /## 预期产物/);

  // 2. 已有可执行正文时再次调用：0 次写入，返回 false，原内容不被覆盖
  const customBody = `# ${firstStep.name}\n\n自定义任务书正文，不得被播种覆盖。\n`;
  rec.drafts.set(firstStep.name, {
    relPath: ".ccode/drafts/lit-search.md",
    text: customBody,
    revision: "rev-custom-9",
  });
  rec.calls.length = 0;

  const seededWhenHasBody = await seedTaskDraftIfEmpty(projectPath, firstStep, cfg, {
    invoke: rec.invoke,
    isWindows: false,
  });
  assert.equal(seededWhenHasBody, false);
  assert.equal(rec.calls.filter((c) => c.cmd === "write_task_draft").length, 0);
  assert.equal(rec.drafts.get(firstStep.name)?.text, customBody);

  // 3. 桩稿（只有评审沉淀或决策答案，无完整简报正文）：带上原 revision 播种补齐完整拼装稿
  rec.drafts.set(firstStep.name, {
    relPath: ".ccode/drafts/lit-search.md",
    text: `# ${firstStep.name}\n\n## 已定方向\n- 年份范围：2020–2026\n`,
    revision: "rev-stub-3",
  });
  rec.calls.length = 0;

  const seededFromStub = await seedTaskDraftIfEmpty(projectPath, firstStep, cfg, {
    invoke: rec.invoke,
    isWindows: false,
  });
  assert.equal(seededFromStub, true);
  const writesStub = rec.calls.filter((c) => c.cmd === "write_task_draft");
  assert.equal(writesStub.length, 1);
  assert.equal(
    writesStub[0]!.args?.expectedRevision,
    "rev-stub-3",
    "桩稿播种必须携带读取到的 revision 走 CAS",
  );
  assert.match(String(writesStub[0]!.args?.content ?? ""), /年份范围：2020–2026/);
  assert.match(String(writesStub[0]!.args?.content ?? ""), /## 预期产物/);
});

test("pickFocusTaskDraftStep 与 summarizeTaskDraftForRead：焦点步骤定位及简洁阅读摘要", () => {
  const { cfg } = makeReviewConfig();
  const projectRoot = "/tmp/rmc-focus";

  // 空工作区时焦点为 steps[0]（即 S04 邀请卡那一步）
  assert.equal(pickFocusTaskDraftStep(cfg.steps, [], projectRoot)?.name, cfg.steps[0]!.name);

  // 前两步已有工作区时焦点推进到第一个未开工步骤 steps[2]
  const activeWs = [
    {
      id: "ws-1",
      repoPath: projectRoot,
      repoName: "p",
      name: cfg.steps[0]!.workspaceName,
      branch: "b1",
      worktreePath: "/tmp/rmc-focus-w1",
      baseBranch: "main",
      portBase: 18000,
      status: "active",
      createdAt: "",
      archivedAt: null,
      mergedAt: null,
    },
    {
      id: "ws-2",
      repoPath: projectRoot,
      repoName: "p",
      name: cfg.steps[1]!.workspaceName,
      branch: "b2",
      worktreePath: "/tmp/rmc-focus-w2",
      baseBranch: "main",
      portBase: 18100,
      status: "archived",
      createdAt: "",
      archivedAt: "2026-12-15",
      mergedAt: "2026-12-15",
    },
  ] as WorkspaceDto[];
  assert.equal(pickFocusTaskDraftStep(cfg.steps, activeWs, projectRoot)?.name, cfg.steps[2]!.name);

  // 手上已有大纲、从初稿做起：焦点直接落在初稿，不停在前面不用做的步骤
  const startAtDraft = [`英文综述从哪步做起：「${cfg.steps[3]!.name}」。手上已有大纲（放在 outline.md）`];
  assert.equal(pickFocusTaskDraftStep(cfg.steps, [], projectRoot, false, startAtDraft)?.name, cfg.steps[3]!.name);

  const md = [
    "# 文献检索与筛选",
    "",
    "项目根：`/tmp/rmc-focus`",
    "",
    "## 课题主题",
    "碱性电解水非贵金属催化剂稳定性",
    "",
    "## 已定方向",
    "- 工况：工业电流密度 >=500 mA/cm2",
    "",
    "## 本机 Python",
    "- 一律使用 MESA_PYTHON",
    "",
    "## 预期产物",
    "- papers/included.json",
  ].join("\n");
  const summary = summarizeTaskDraftForRead(md);
  assert.equal(summary.truncated, true);
  assert.match(summary.summaryMarkdown, /课题主题/);
  assert.match(summary.summaryMarkdown, /已定方向/);
  assert.match(summary.summaryMarkdown, /预期产物/);
  assert.doesNotMatch(summary.summaryMarkdown, /本机 Python/, "脚手架环境说明不在简洁阅读版占篇幅");
});

test("discussOpeningPrompt：主对话版说开始就出启动卡并带入课题主题，独立标签版回 Mesa 点「开始」", () => {
  const legacy = discussOpeningPrompt({
    stepName: "文献检索与筛选",
    relPath: ".ccode/drafts/lit-search.md",
    workspaceName: "lit-search",
  });
  assert.match(legacy, /回 Mesa 点「开始」/);

  const mainChat = discussOpeningPrompt({
    stepName: "文献检索与筛选",
    relPath: ".ccode/drafts/lit-search.md",
    workspaceName: "lit-search",
    surface: "main-chat",
    topic: "碱性电解水非贵金属催化剂长期稳定性",
    openSettings: ["综述角度：（领域全景 / 聚焦某个子问题）"],
  });
  assert.match(mainChat, /课题是「碱性电解水非贵金属催化剂长期稳定性」/);
  assert.match(mainChat, /我说开始，就给我启动卡/);
  assert.doesNotMatch(mainChat, /回 Mesa 点「开始」/);
  assert.match(mainChat, /一次只问我一个/);
  assert.match(mainChat, /## 已定方向/);
  assert.match(mainChat, /## 待拍板/);
});
