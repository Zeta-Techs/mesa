import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { renderTaskMd } from "../src/task-md.ts";
import { PIPELINE_TEMPLATES, settingsForTemplateApply } from "../src/pipeline-presets.ts";
import { KEEP_WORKING_CLAUSE } from "../src/step-decisions.ts";
import { accumulationChip, formatKickoffChip, fulltextGap } from "../src/kickoff-inputs.ts";
import {
  countNonCommentLines,
  intakeBridgeHits,
  intakeBridgeLabel,
  intakeBridgeSurfaceKind,
  summarizeIntakeBridge,
} from "../src/kickoff-dirty-gate.ts";
import type { ProjectConfigDto, ProjectStepDto } from "../src/types.ts";

function step(partial: Partial<ProjectStepDto> = {}): ProjectStepDto {
  return {
    name: "清洗与整理",
    workspaceName: "data-clean",
    brief: "做清洗。",
    expectedArtifacts: ["cleaning/rules.md"],
    skills: [],
    run: [],
    ...partial,
  };
}

function cfg(partial: Partial<ProjectConfigDto> = {}): ProjectConfigDto {
  return {
    artifactDir: "artifacts",
    resources: [],
    steps: [],
    ...partial,
  };
}

test("TASK.md 派生产物写本工作区、文献 PDF 直写项目根", () => {
  const md = renderTaskMd(step(), cfg(), "/Users/me/proj");
  assert.match(md, /项目根：`\/Users\/me\/proj`/);
  assert.match(md, /`\/Users\/me\/proj\/papers\/`/);
  assert.match(md, /写进 `artifacts\/` 或 `output\/`，不进 git/);
  assert.match(md, /保存进项目时自动带回；直接写到项目根的不算交付/);
  assert.match(md, /项目根相对路径（如 artifacts\/xxx\.csv）/);
  assert.doesNotMatch(md, /`\/Users\/me\/proj\/artifacts`/);
  assert.doesNotMatch(md, /`\/Users\/me\/proj\/output\/`/);
});

test("TASK.md 产物目录：要提交的脚本放 scripts/，产物目录不进 git", () => {
  const md = renderTaskMd(step(), cfg(), "/tmp/p");
  assert.match(md, /简报没指定就放 `scripts\/`（进 git）/);
  assert.match(md, /`artifacts\/` 或 `output\/`，不进 git/);
});

test("TASK.md 收尾：派生产物走工作区，直写项目根的是未验收产物", () => {
  const md = renderTaskMd(step(), cfg(), "/tmp/p");
  assert.match(md, /直接写到项目根的不算交付/);
  assert.match(md, /文献 PDF 直接写入 `\/tmp\/p\/papers\/`/);
  assert.doesNotMatch(md, /必须落在上方项目根对应目录/);
  assert.match(md, /决策暂停策略/);
  assert.match(md, /本步中途没有必须等人拍板的事项/);
  assert.match(md, /提交一次、汇报一次进度都不是停下的理由/);
  assert.match(md, /把源稿、脚本与清单全部提交——不提交，系统会认为这一步仍在进行中/);
  assert.match(md, /「做了什么 \/ 要你判断的 \/ 对下游的影响」三段/);
  assert.doesNotMatch(md, /next-actions\.json/);
});

test("六套模板的 TASK.md 都带本步停工清单，格式步要停下来看样张", () => {
  for (const t of PIPELINE_TEMPLATES) {
    const cfg: ProjectConfigDto = {
      artifactDir: "artifacts",
      resources: [],
      steps: t.steps,
      settings: settingsForTemplateApply(t),
      rulesOwned: true,
    };
    for (const s of t.steps) {
      const md = renderTaskMd(s, cfg, "/pilot/project");
      assert.ok(md.includes(KEEP_WORKING_CLAUSE), `${t.id}/${s.name} 缺做到做完`);
      assert.match(md, /本步必须停下来等你|本步中途没有必须等人拍板的事项/);
    }
  }
  const format = PIPELINE_TEMPLATES.find((t) => t.id === "submission-rebuttal")!
    .steps.find((s) => s.workspaceName === "journal-format")!;
  const md = renderTaskMd(format, {
    artifactDir: "artifacts", resources: [], steps: [format],
  }, "/pilot/project");
  assert.match(md, /开工前等你做完：放入成稿/);
  assert.match(md, /渲染出样张后停下来让你看版式/);
});

test("TASK.md 不含目标验收的「保持原样」段", () => {
  const md = renderTaskMd(
    step(),
    cfg({
      workMode: "research",
      steps: [step()],
      protectedPaths: ["数据/raw"],
    }),
    "/tmp/p",
  );
  assert.doesNotMatch(md, /保持原样/);
  assert.doesNotMatch(md, /数据\/raw/);
});

test("TASK.md 项目规则不含未填的全局设定空表", () => {
  const md = renderTaskMd(
    step(),
    cfg({
      workMode: "research",
      settings: [
        "优先使用项目里已有的 papers/、notes/ 和 references.bib，不要虚构文献。",
        "综述角度：（领域全景 / 聚焦某个子问题）",
        "答辩时间：（倒推各章节的截止）",
        "综述角度：聚焦某个子问题",
      ],
    }),
    "/tmp/p",
  );
  assert.match(md, /不要虚构文献/);
  assert.match(md, /综述角度：聚焦某个子问题/);
  const rules = md.split("## 待确认的全局设定")[0];
  assert.doesNotMatch(rules, /答辩时间/);
  assert.doesNotMatch(rules, /领域全景/);
  assert.match(md, /## 待确认的全局设定/);
  assert.match(md, /答辩时间：（倒推各章节的截止）/);
  assert.match(md, /本步用得到的先问人，用不到的不问/);
});

test("TASK.md 简报占位按挂载名单解析：换技能后正文跟随（2026-10-11 个性化机制）", () => {
  const s = step();
  s.brief = "全程按 {skill:lit-search} 技能执行，写法见 {skill:lit-notes} 技能。";
  s.skills = ["my-search", "lit-notes"];
  // 用户技能声明 provides: [lit-search] → 顶位；lit-notes 无顶位者 → 名字兜底
  const provides = { "my-search": ["lit-search"] };
  const md = renderTaskMd(s, cfg(), "/tmp/p", undefined, undefined, provides);
  assert.match(md, /全程按 my-search 技能执行/);
  assert.match(md, /写法见 lit-notes 技能/);
  assert.doesNotMatch(md, /\{skill:/);
  // 位空缺：渲染成锚名可读形态（校验层负责提醒）
  s.skills = ["lit-notes"];
  const md2 = renderTaskMd(s, cfg(), "/tmp/p", undefined, undefined, provides);
  assert.match(md2, /全程按 lit-search 技能执行/);
  assert.doesNotMatch(md2, /\{skill:/);
});

test("积累面命中：正典清单与笔记算，inbox / 积累账 / 其他文件不算", () => {
  assert.equal(intakeBridgeSurfaceKind("papers/included.md"), "ledger");
  assert.equal(intakeBridgeSurfaceKind("papers/included.json"), "ledger");
  assert.equal(intakeBridgeSurfaceKind("papers/to-fetch.md"), "ledger");
  assert.equal(intakeBridgeSurfaceKind("papers/to-fetch.ris"), "ledger");
  assert.equal(intakeBridgeSurfaceKind("notes/a.md"), "notes");
  assert.equal(intakeBridgeSurfaceKind("notes/sub/deep/b.md"), "notes");
  // inbox.md 已 gitignored（显式排除是双保险）；reading-list 是积累账，走快照不走 git
  assert.equal(intakeBridgeSurfaceKind("notes/inbox.md"), null);
  assert.equal(intakeBridgeSurfaceKind("papers/reading-list.md"), null);
  assert.equal(intakeBridgeSurfaceKind("papers/screening.md"), null);
  assert.equal(intakeBridgeSurfaceKind("notes/index.json"), null);
  const hits = intakeBridgeHits([
    { path: "papers/included.md" },
    { path: "notes/01.md" },
    { path: "papers/screening.md" },
    { path: "notes/inbox.md" },
    { path: "src/main.rs" },
  ]);
  assert.deepEqual(hits, [
    { path: "papers/included.md", kind: "ledger" },
    { path: "notes/01.md", kind: "notes" },
  ]);
});

test("接驳摘要：清单 md 数主仓非注释行、笔记按份数，标签按命中段拼", () => {
  const hits = intakeBridgeHits([
    { path: "papers/included.md" },
    { path: "papers/to-fetch.ris" },
    { path: "notes/a.md" },
    { path: "notes/b.md" },
  ]);
  const summary = summarizeIntakeBridge(hits, {
    "papers/included.md": "# 清单\n\nA — B, 2020 — C — D\nE — F, 2021 — G — H\n",
  });
  assert.equal(summary.ledgerLines, 2);
  assert.equal(summary.notesCount, 2);
  assert.equal(
    intakeBridgeLabel(summary, hits.filter((h) => h.kind === "ledger").length),
    "清单 2 条新行 / 2 篇未提交笔记",
  );
  // 只有结构化清单（json/ris，无数可数）→ 兜底段；只有笔记 → 只出笔记段
  const onlyRis = summarizeIntakeBridge(hits.filter((h) => h.path.endsWith(".ris")), {});
  assert.equal(intakeBridgeLabel(onlyRis, 1), "清单文件待提交");
  const onlyNotes = summarizeIntakeBridge(hits.filter((h) => h.kind === "notes"), {});
  assert.equal(intakeBridgeLabel(onlyNotes, 0), "2 篇未提交笔记");
  assert.equal(countNonCommentLines("# 注释\n正文\n\n"), 1);
  // 已入库的 included.md 只改了一行：整份 72 行不能报成「72 条新行」
  const tracked = intakeBridgeHits([{ path: "papers/included.md", status: "M" }]);
  assert.deepEqual(tracked, [{ path: "papers/included.md", kind: "ledger", modified: true }]);
  const trackedSummary = summarizeIntakeBridge(tracked, { "papers/included.md": "A\nB\nC\n" });
  assert.equal(intakeBridgeLabel(trackedSummary, 1), "清单文件待提交");
  assert.equal(
    summarizeIntakeBridge(intakeBridgeHits([{ path: "papers/included.md", status: "??" }]), { "papers/included.md": "A\nB\n" }).ledgerLines,
    2,
  );
});

test("沉浸阅读截图跟笔记一起接驳，标签单列「笔记配图」", () => {
  assert.equal(intakeBridgeSurfaceKind("notes/assets/capture-1.png"), "asset");
  const files = intakeBridgeHits([{ path: "notes/a.md" }, { path: "notes/assets/c1.png" }, { path: "notes/assets/c2.png" }]);
  assert.equal(intakeBridgeLabel(summarizeIntakeBridge(files, {}), 0), "1 篇未提交笔记 / 2 张笔记配图");
  // 整个目录未跟踪时 git 只报一行目录，数不清张数
  const dir = intakeBridgeHits([{ path: "notes/assets/" }]);
  assert.equal(intakeBridgeLabel(summarizeIntakeBridge(dir, {}), 0), "笔记配图");
});

test("积累芯片：N 条才出场，标签固定「积累 N 条」", () => {
  assert.equal(accumulationChip(0, "/p/papers/reading-list.md"), null);
  const chip = accumulationChip(3, "/p/papers/reading-list.md")!;
  assert.equal(chip.role, "optional");
  assert.equal(chip.present, true);
  assert.equal(chip.previewPath, "/p/papers/reading-list.md");
  assert.deepEqual(formatKickoffChip(chip), { label: "积累 3 条", missing: false });

test("开工前提示：要读全文的步骤说清缺多少篇，不读全文的步骤不提", () => {
  const chip = (pattern: string, count: number) => ({ pattern, role: "required" as const, present: count > 0, count });
  const notes = { inputs: ["papers/included.md"], optionalInputs: ["papers/*.pdf"] };
  assert.equal(fulltextGap(notes, [chip("papers/included.md", 9)])?.label, "全文 0/9");
  assert.equal(fulltextGap(notes, [chip("papers/included.md", 9), chip("papers/*.pdf", 4)])?.label, "全文 4/9");
  assert.equal(fulltextGap(notes, [chip("papers/included.md", 9), chip("papers/*.pdf", 12)]), null);
  assert.equal(fulltextGap({ inputs: ["papers/included.md"] }, [chip("papers/included.md", 9)]), null);
});
});

/**
 * startPipelineStep 开工接驳时序（2026-10-13 双台账）：真实链路经 @tauri-apps invoke，
 * 这里用 esbuild 打包 + 桩替换 invoke，钉三件事：
 * 1. 勾选且命中非空 → scoped git_commit（固定信息 + 路径）发生在 commit_project_bootstrap
 *    之后、create_workspace 之前；
 * 2. create_workspace 成功、TASK.md 落盘后 freeze_reading_list_intake（projectRoot +
 *    worktreePath），失败只经 onError 提示、链路继续走到终端交接；
 * 3. 未勾选 / 无命中不提交，但仍冻结积累账快照。
 * 注意：startPipelineStep 还被 research-quality.test.ts 以「提取函数体」方式在隔离上下文
 * 执行，本函数体禁引新的模块级标识符（提交信息用字面量），新增依赖须两边同改。
 */
async function bundleStartPipeline(): Promise<{
  startPipelineStep: (args: Record<string, unknown>) => Promise<void>;
}> {
  const bundle = await build({
    stdin: {
      contents: `export {startPipelineStep, buildWorkspaceTerminalRequest, wireWorkspaceLaunchGuard} from './src/pipeline-start';`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    plugins: [
      {
        name: "pipeline-start-host",
        setup(b) {
          const stubs: Record<string, string> = {
            "@tauri-apps/api/core":
              "export const invoke = async (cmd, args) => globalThis.__pipelineStartHost.invoke(cmd, args);",
          };
          b.onResolve({ filter: /.*/ }, (args) =>
            args.path in stubs
              ? { path: args.path, namespace: "pipeline-start-stub" }
              : undefined,
          );
          b.onLoad({ filter: /.*/, namespace: "pipeline-start-stub" }, (args) => ({
            contents: stubs[args.path],
            loader: "js",
          }));
        },
      },
    ],
  });
  const compiled = { exports: {} as Record<string, unknown> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  return compiled.exports as unknown as {
    startPipelineStep: (args: Record<string, unknown>) => Promise<void>;
    buildWorkspaceTerminalRequest: (ws: Record<string, unknown>, prompt?: string, opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    wireWorkspaceLaunchGuard: (get: () => unknown) => void;
  };
}

interface SeqCall {
  cmd: string;
  args: Record<string, unknown>;
}

function installInvokeHost(
  overrides: Record<string, (args: Record<string, unknown>) => unknown> = {},
): { calls: SeqCall[]; errors: string[] } {
  const calls: SeqCall[] = [];
  const errors: string[] = [];
  const impl: Record<string, (args: Record<string, unknown>) => unknown> = {
    ensure_git_repo: () => ({}),
    commit_project_bootstrap: () => ({}),
    git_commit: () => ({}),
    create_workspace: () => ({
      id: "w1",
      name: "data-clean",
      repoPath: "/p",
      worktreePath: "/p/.mesa/ws-data-clean",
    }),
    freeze_reading_list_intake: () => true,
    write_workspace_task_md: () => null,
    research_upstream_acceptances: () => [],
    ...overrides,
  };
  (globalThis as { __pipelineStartHost?: unknown }).__pipelineStartHost = {
    invoke: async (cmd: string, args: Record<string, unknown>) => {
      calls.push({ cmd, args });
      const fn = impl[cmd];
      if (!fn) throw new Error(`测试未预期的命令：${cmd}`);
      return fn(args);
    },
  };
  return { calls, errors };
}

async function runStart(
  api: Awaited<ReturnType<typeof bundleStartPipeline>>,
  errors: string[],
  intakeBridge?: { accepted: boolean; paths: string[] },
  activeStep = step(),
): Promise<{ opened: boolean }> {
  let opened = false;
  await api.startPipelineStep({
    projectPath: "/p",
    step: activeStep,
    cfg: cfg({ steps: [activeStep] }),
    taskMdOverride: "# 任务书\n做清洗。",
    onError: (msg: string) => errors.push(msg),
    onOpenTerminal: async () => {
      opened = true;
    },
    ...(intakeBridge ? { intakeBridge } : {}),
  });
  return { opened };
}

test("有技能的步骤按项目步骤名写任务书，快照核对失败时不启动", async () => {
  const api = await bundleStartPipeline();
  const { calls, errors } = installInvokeHost({
    write_workspace_task_md: () => { throw new Error("固定技能快照已变化"); },
  });
  const activeStep = step({ skills: ["lit-notes"] });
  await assert.rejects(runStart(api, errors, undefined, activeStep), /未启动 Agent.*固定技能快照已变化/);
  assert.equal(calls.find((call) => call.cmd === "write_workspace_task_md")?.args.stepName, activeStep.name);
  assert.ok(!calls.some((call) => call.cmd === "freeze_reading_list_intake"));
});

test("开工接驳：scoped 提交在 bootstrap 后、建区前，冻结在任务书落盘后", async () => {
  const api = await bundleStartPipeline();
  const { calls, errors } = installInvokeHost();
  const { opened } = await runStart(api, errors, {
    accepted: true,
    paths: ["papers/included.md", "papers/to-fetch.ris", "notes/a.md"],
  });
  const order = calls.map((c) => c.cmd);
  const bootstrapAt = order.indexOf("commit_project_bootstrap");
  const commitAt = order.indexOf("git_commit");
  const createAt = order.indexOf("create_workspace");
  const writeAt = order.indexOf("write_workspace_task_md");
  const freezeAt = order.indexOf("freeze_reading_list_intake");
  assert.ok(bootstrapAt >= 0, "缺档案卡 bootstrap 提交");
  assert.ok(commitAt > bootstrapAt, "接驳提交必须晚于 bootstrap");
  assert.ok(createAt > commitAt, "接驳提交必须早于 create_workspace");
  assert.ok(freezeAt > createAt, "积累账冻结必须晚于 create_workspace");
  assert.ok(freezeAt > writeAt, "积累账冻结在任务书落盘之后");
  const commit = calls[commitAt];
  assert.equal(commit.args.cwd, "/p");
  assert.equal(commit.args.push, false);
  assert.deepEqual(commit.args.paths, [
    "papers/included.md",
    "papers/to-fetch.ris",
    "notes/a.md",
  ]);
  assert.equal(
    commit.args.message,
    "Mesa: 开工接驳——积累清单与笔记并入基准（开工确认）",
  );
  assert.deepEqual(calls[freezeAt].args, {
    projectRoot: "/p",
    worktreePath: "/p/.mesa/ws-data-clean",
  });
  assert.deepEqual(errors, []);
  assert.equal(opened, true);
});

test("冻结积累账失败只提示不阻断：链路仍交接终端", async () => {
  const api = await bundleStartPipeline();
  const { calls, errors } = installInvokeHost({
    freeze_reading_list_intake: () => {
      throw new Error("快照写入失败");
    },
  });
  const { opened } = await runStart(api, errors, {
    accepted: true,
    paths: ["papers/included.md"],
  });
  assert.equal(calls.filter((c) => c.cmd === "freeze_reading_list_intake").length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /积累清单快照写入失败（不影响开始这一步）/);
  assert.equal(opened, true, "冻结失败后仍要交接终端");
});

test("未勾选不接驳提交；无命中不提交：两种情况都照常冻结快照", async () => {
  const api = await bundleStartPipeline();
  // 显式不勾选
  const off = installInvokeHost();
  await runStart(api, off.errors, { accepted: false, paths: ["papers/included.md"] });
  assert.equal(off.calls.some((c) => c.cmd === "git_commit"), false);
  assert.equal(off.calls.some((c) => c.cmd === "freeze_reading_list_intake"), true);
  assert.deepEqual(off.errors, []);
  // 无命中（paths 空）→ 不提交
  const none = installInvokeHost();
  await runStart(api, none.errors, { accepted: true, paths: [] });
  assert.equal(none.calls.some((c) => c.cmd === "git_commit"), false);
  assert.equal(none.calls.some((c) => c.cmd === "freeze_reading_list_intake"), true);
});


test("wsLast 记忆层闸门：停用连接不被自动预填（autoStart 落空），陈旧模型过名单校验", async () => {
  const api = await bundleStartPipeline();
  const ws = {
    id: "w1", repoPath: "/p", repoName: "p", name: "data-clean", branch: "ccode/data-clean",
    worktreePath: "/p/.mesa/ws-data-clean", baseBranch: "main", portBase: 4200,
    status: "active", createdAt: "2026-10-15T00:00:00Z", archivedAt: null,
  };
  const lsPrev = (globalThis as { localStorage?: unknown }).localStorage;
  const store: Record<string, string> = {};
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => { store[k] = v; },
    removeItem: (k: string) => { delete store[k]; },
  };
  const prevHost = (globalThis as { __pipelineStartHost?: unknown }).__pipelineStartHost;
  (globalThis as { __pipelineStartHost?: unknown }).__pipelineStartHost = {
    invoke: async (cmd: string) => {
      if (cmd === "workspace_env_for") return [];
      if (cmd === "list_sessions") return [];
      if (cmd === "cli_default_permission") return { tier: null };
      throw new Error(`测试未预期的命令：${cmd}`);
    },
  };
  try {
    api.wireWorkspaceLaunchGuard(() => ({
      profiles: [
        { id: "p-disabled", models: ["m1"] },
        { id: "p-live", models: ["m2"] },
      ],
      hiddenProfiles: ["p-disabled"],
    }));
    // ① wsLast 指向停用连接：不预填、不自动拉起（StepFlow 无手选 autoStart 入口靠这道闸）
    store["ccode.wsLast./p/.mesa/ws-data-clean"] = JSON.stringify({ agentId: "codex", profileId: "p-disabled", model: "m1" });
    const req1 = await api.buildWorkspaceTerminalRequest(ws, "继续做到完成标准", { autoStart: true });
    assert.equal(req1.profileId, undefined, "停用连接不做预填");
    assert.equal(req1.autoStart, false, "记忆失效时降为预填不自动拉起");
    // ② wsLast 指向活连接但模型已不在名单：连接保留、模型落空（回落名单第一由启动侧兑）
    store["ccode.wsLast./p/.mesa/ws-data-clean"] = JSON.stringify({ agentId: "codex", profileId: "p-live", model: "gone-model" });
    const req2 = await api.buildWorkspaceTerminalRequest(ws, "继续做到完成标准", { autoStart: true });
    assert.equal(req2.profileId, "p-live");
    assert.equal(req2.model, undefined, "名单外模型不逐字注入");
    assert.equal(req2.autoStart, true);
    // ③ 未接线（wire 前置为 undefined 语义不可逆，这里只验证停用名单为空时照常预填）
    api.wireWorkspaceLaunchGuard(() => ({ profiles: [{ id: "p-disabled", models: ["m1"] }], hiddenProfiles: [] }));
    store["ccode.wsLast./p/.mesa/ws-data-clean"] = JSON.stringify({ agentId: "codex", profileId: "p-disabled", model: "m1" });
    const req3 = await api.buildWorkspaceTerminalRequest(ws, "继续做到完成标准", { autoStart: true });
    assert.equal(req3.profileId, "p-disabled", "未停用的记忆照常预填");
    // ④ 开工弹层选的权限档随标签种子带过去（2026-11-06）；没选不带，按本机设置
    const req4 = await api.buildWorkspaceTerminalRequest(ws, "开工", {
      autoStart: true,
      launch: { agentId: "codex", profileId: "p-disabled", model: "m1", permissionMode: "auto" },
    });
    assert.equal(req4.permission, "write_tree");
    assert.equal(req4.permissionMode, "auto");
    assert.equal(req3.permissionMode, undefined);
    // ⑤ 不经开工弹层的自动拉起（继续 / 跟进 / 派活）按开工弹层同一口径预选（2026-11-10 HER：Kimi「继续」每条命令都问）
    api.wireWorkspaceLaunchGuard(() => ({
      profiles: [{ id: "p-live", models: ["m2"] }],
      hiddenProfiles: [],
      permissionModes: { codex: ["ask", "auto", "full"] },
    }));
    store["ccode.wsLast./p/.mesa/ws-data-clean"] = JSON.stringify({ agentId: "codex", profileId: "p-live", model: "m2" });
    const req5 = await api.buildWorkspaceTerminalRequest(ws, "继续做到完成标准", { autoStart: true });
    assert.equal(req5.permissionMode, "auto", "没记过、本机没设：帮我批准");
    assert.equal(req5.permission, "write_tree");
    store["ccode.kickoffPerm./p"] = "ask";
    // 同工作副本已记过上次开工选的 auto（步骤 ④），续跑优先沿用本工作副本记忆
    const req6Ws = await api.buildWorkspaceTerminalRequest(ws, "继续做到完成标准", { autoStart: true });
    assert.equal(req6Ws.permissionMode, "auto", "同工作副本已确认的权限优先于项目级默认");
    // 没记过工作副本权限的新工作副本，回落本项目上次开工选的档（kickoffPerm）
    delete store[`ccode.wsPerm.${ws.worktreePath}`];
    const req6 = await api.buildWorkspaceTerminalRequest(ws, "继续做到完成标准", { autoStart: true });
    assert.equal(req6.permissionMode, "ask", "本项目上次开工选的档优先");
    const req7 = await api.buildWorkspaceTerminalRequest(ws, undefined, {});
    assert.equal(req7.permissionMode, undefined, "不自动拉起的（去终端看看）不预选，启动栏照本机设置");
  } finally {
    if (lsPrev === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else (globalThis as { localStorage?: unknown }).localStorage = lsPrev;
    (globalThis as { __pipelineStartHost?: unknown }).__pipelineStartHost = prevHost;
  }
});

// 2026-10-23 HER 精读步：接回时只带连接不带模型，启动侧落到连接名单第一个（glm-5.3 接回成 glm-5.3-flash）
test("继续接回原对话：同一家 Agent 带上绑定的模型，不落到连接名单第一个", async () => {
  const api = await bundleStartPipeline();
  const ws = {
    id: "w1", repoPath: "/p", repoName: "p", name: "lit-notes", branch: "ccode/lit-notes",
    worktreePath: "/p/.mesa/ws-lit-notes", baseBranch: "main", portBase: 4200,
    status: "active", createdAt: "2026-10-22T00:00:00Z", archivedAt: null,
  };
  const session = {
    agent: "claude-code", sessionId: "s1", workspace: "lit-notes", projectPath: "/p",
    archived: false, internal: false, live: false,
  };
  const lsPrev = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const prevHost = (globalThis as { __pipelineStartHost?: unknown }).__pipelineStartHost;
  (globalThis as { __pipelineStartHost?: unknown }).__pipelineStartHost = {
    invoke: async (cmd: string) => {
      if (cmd === "workspace_env_for") return [];
      if (cmd === "list_sessions") return [session];
      throw new Error(`测试未预期的命令：${cmd}`);
    },
  };
  try {
    const bound = { agentId: "claude-code", profileId: "gw", model: "glm-5.3" };
    const req = await api.buildWorkspaceTerminalRequest(ws, "接着上次停下的地方继续", {
      autoStart: true, resumeSession: true, stepLaunch: bound,
    });
    assert.equal(req.resume?.sessionId, "s1");
    assert.equal(req.autoLaunchProfileId, "gw");
    assert.equal(req.model, "glm-5.3");
    // 绑定是另一家：接回的会话自选连接，不把别家的模型塞过去
    const other = await api.buildWorkspaceTerminalRequest(ws, "接着上次停下的地方继续", {
      autoStart: true, resumeSession: true, stepLaunch: { agentId: "codex", profileId: "cx", model: "gpt-x" },
    });
    assert.equal(other.resume?.sessionId, "s1");
    assert.equal(other.model, undefined);
  } finally {
    if (lsPrev === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else (globalThis as { localStorage?: unknown }).localStorage = lsPrev;
    (globalThis as { __pipelineStartHost?: unknown }).__pipelineStartHost = prevHost;
  }
});

test("TASK.md 本步骤脚本：只在 Windows、只列简报点名的 run 脚本；有 PowerShell 写法时两种都给", () => {
  const latex = PIPELINE_TEMPLATES.flatMap((t) => t.steps).find((s) =>
    s.run.some((r) => r.name === "render-pdf"),
  );
  assert.ok(latex, "LaTeX 模板应带 render-pdf");
  const render = latex.run.find((r) => r.name === "render-pdf")!;
  assert.ok(render.commandWindows, "render-pdf 必须带 PowerShell 写法");
  // PowerShell 5.1 不认 bash 语法；&& 只出现在 cmd /c 里
  assert.doesNotMatch(render.commandWindows!, /mkdir -p|command -v|\bfi\b|\/dev\/null/);
  assert.match(render.commandWindows!, /cmd \/d \/c exit \$rpExit/);

  const mac = renderTaskMd(latex, cfg(), "/p", undefined, undefined, undefined, undefined, false);
  assert.doesNotMatch(mac, /## 本步骤脚本/, "macOS 不占任务书篇幅");

  const win = renderTaskMd(latex, cfg(), "C:\\p", undefined, undefined, undefined, undefined, true);
  assert.match(win, /## 本步骤脚本（Windows）/);
  assert.match(win, /命令工具是 PowerShell 时：`New-Item -ItemType Directory -Force output/);
  assert.match(win, /命令工具是 Git Bash 时：`mkdir -p output/);
  assert.doesNotMatch(win, /没有给 PowerShell 写法的条目/);
});

test("TASK.md 本机 Python：各平台都叫用 MESA_PYTHON；Windows 另给 python 命令名与 -X utf8", () => {
  const win = renderTaskMd(step(), cfg(), "C:\\p", undefined, undefined, undefined, undefined, true);
  assert.match(win, /## 本机 Python\n- 跑 Python 用 `MESA_PYTHON`（PowerShell 写 `& \$env:MESA_PYTHON`/);
  assert.match(win, /不要用 `python3`/);
  assert.match(win, /`-I` 或 `-E`[^\n]*`-X utf8`/);
  const mac = renderTaskMd(step(), cfg(), "/p");
  assert.match(mac, /## 本机 Python\n- 跑 Python 用 `"\$MESA_PYTHON"`（技能里的 `python3 …` 也换成它）/);
  assert.doesNotMatch(mac, /-X utf8|不要用 `python3`/);
});

test("TASK.md 读 PDF 的步骤提示用 PyMuPDF 抽字、转页图看图（都在本机 Python 节）", () => {
  const notes = step({ skills: ["lit-notes"] });
  const win = renderTaskMd(notes, cfg(), "C:\\p", undefined, undefined, undefined, undefined, true);
  assert.match(win, /pdftoppm is not installed[^\n]*get_pixmap/);
  assert.doesNotMatch(renderTaskMd(step(), cfg(), "C:\\p", undefined, undefined, undefined, undefined, true), /pdftoppm/, "不读 PDF 的步骤不带");
  // macOS 默认也没有 poppler：写成报错时改用
  const mac = renderTaskMd(notes, cfg(), "/p");
  assert.match(mac, /## 本机 Python\n- [^\n]*MESA_PYTHON[^\n]*\n- 读 PDF 报 `pdftoppm is not installed`[^\n]*get_pixmap/);
  assert.doesNotMatch(renderTaskMd(step(), cfg(), "/p"), /pdftoppm/, "不读 PDF 的步骤不带");
  // 大纲步一类：输入里写着要读原文 PDF，或项目资源挂着 PDF
  const outline = step({ inputs: ["17 篇主线批原文 PDF（路径见「项目资源」，只读）"] });
  assert.match(renderTaskMd(outline, cfg(), "C:\\p", undefined, undefined, undefined, undefined, true), /pdftoppm/);
  const withPdf = cfg({ resources: [{ name: "Fan 2022", path: "C:\\Zotero\\storage\\K\\Fan.pdf", type: "paper", readonly: true, note: "" }] });
  assert.match(renderTaskMd(step(), withPdf, "C:\\p", undefined, undefined, undefined, undefined, true), /pdftoppm/);
});

test("TASK.md 本步骤脚本：简报没点名的不列；只有 bash 写法的条目点名用 Git Bash", () => {
  const s = step({
    brief: "改完跑一次 run 脚本 prep，再跑 render-draft。",
    run: [
      { name: "render-draft", command: "quarto render manuscript/draft.md --to pdf", default: true },
      { name: "prep", command: "mkdir -p out && cp a out/", default: false },
      { name: "export-docx", command: "quarto render manuscript/draft.md --to docx", default: false },
    ],
  });
  const win = renderTaskMd(s, cfg(), "C:\\p", undefined, undefined, undefined, undefined, true);
  assert.match(win, /- render-draft：`quarto render manuscript\/draft\.md --to pdf`/);
  assert.match(win, /- prep：`mkdir -p out/);
  assert.doesNotMatch(win, /export-docx/, "简报没点名");
  assert.match(win, /用 Git Bash 执行/);
  const quartoOnly = step({ brief: "跑 render-draft。", run: [s.run[0]] });
  assert.doesNotMatch(renderTaskMd(quartoOnly, cfg(), "C:\\p", undefined, undefined, undefined, undefined, true), /用 Git Bash 执行/);
  assert.doesNotMatch(renderTaskMd(step(), cfg(), "/p"), /## 本步骤脚本/);
});

test("TASK.md 决策暂停策略带人工请求文件的用法：固定字段、七类必问、见「已答」照办后删、不提交", () => {
  const md = renderTaskMd(step(), cfg(), "/tmp/p");
  assert.match(md, /问题写进 \.ccode\/help-wanted\.md（不提交，未答不超过 3 条）/);
  assert.match(md, /「建议：B」「A：选项 —— 后果」（2–4 个）「不回时：兜底」「类别：七类之一」「依据：位置」/);
  assert.match(md, /必须停下来问人的只有七类：范围/);
  assert.match(md, /条目下出现「已答：」就照办.*再删掉这一条.*不用 CLI 自带的提问工具/);
});

test("TASK.md 带「项目知识」与「研究档案」：已定照办不再问，研究档案冲突时让位", () => {
  const md = renderTaskMd(step(), cfg(), "/tmp/p", undefined, undefined, undefined, undefined, false, [
    "已定：纳入会议论文吗？ → B（期刊 + 顶会）",
    "不做：要不要加预印本？ → 不加",
    "课题组电解池用 H 型",
  ], 0, "- 写作偏好：段首给结论");
  assert.match(md, /## 项目知识\n- 已定：纳入会议论文吗？ → B（期刊 \+ 顶会）\n- 不做：要不要加预印本？ → 不加\n- 课题组电解池用 H 型/);
  assert.match(md, /遇到同类问题直接照办/);
  assert.match(md, /## 研究档案（跨项目）\n- 写作偏好：段首给结论/);
  assert.match(md, /以项目知识和本任务书为准/);
  const bare = renderTaskMd(step(), cfg(), "/tmp/p");
  assert.doesNotMatch(bare, /## 项目知识|## 研究档案/);
});

test("TASK.md：来自我的任务的步骤先代入参数，并列出「本步参数」", () => {
  const md = renderTaskMd(
    step({
      brief: "按 {param:j} 的要求，阈值 {param:t}",
      params: [
        { key: "j", label: "目标期刊", value: "Cell", help: "", options: [] },
        { key: "t", label: "阈值", value: "", help: "", options: [] },
      ],
    }),
    cfg(),
    "/tmp/p",
  );
  assert.match(md, /按 Cell 的要求，阈值 （参数「阈值」未填）/);
  assert.match(md, /## 本步参数\n- 目标期刊：Cell\n- 阈值：（未填）/);
  assert.match(md, /没填的参数先按决策暂停策略问人/);
  assert.doesNotMatch(renderTaskMd(step(), cfg(), "/tmp/p"), /本步参数/);
});

test("TASK.md：来自我的任务的核验脚本列在「本步核验」", () => {
  const md = renderTaskMd(
    step({ pack: "pk-1", checks: [{ name: "qc", skill: "sc-qc", script: "scripts/qc.py", description: "阈值写进报告" }] }),
    cfg(),
    "/tmp/p",
  );
  assert.match(md, /## 本步核验\n- 阈值写进报告：`python3 <技能 sc-qc 的目录>\/scripts\/qc\.py --root <工作目录> --out \.ccode\/checks\/pack-pk-1-qc\.jsonl`/);
});

test("项目资源多时按类型收：PDF 只列前 5 篇加数量并指明在哪查，数据照旧全列；绑了的、不多的全列", () => {
  const pdfs = Array.from({ length: 102 }, (_, i) => ({ name: `Paper ${i}`, path: `papers/p${i}.pdf`, type: "paper", readonly: true, note: "" }));
  const data = [
    { name: "批次 A", path: "data/a.csv", type: "dataset", readonly: true, note: "" },
    { name: "批次 B", path: "data/b.csv", type: "dataset", readonly: true, note: "" },
  ];
  const md = renderTaskMd(step(), cfg({ resources: [...pdfs, ...data] }), "/p");
  const section = md.split("## 项目资源")[1].split("\n## ")[0];
  assert.equal((section.match(/\[论文\]/g) ?? []).length, 5);
  assert.match(section, /另有 97 个「论文」没列出/);
  assert.match(section, /批次 A：\/p\/data\/a\.csv/);
  assert.match(section, /批次 B/);
  assert.match(section, /全部 104 个资源.*\/p\/\.ccode\/project\.toml.*\[\[resources\]\]/);
  assert.ok(section.length < 1500, `${section.length}`);
  // 步骤绑了的照旧全列
  const bound = step({ resources: pdfs.slice(0, 30).map((p) => p.path) });
  assert.equal((renderTaskMd(bound, cfg({ resources: pdfs }), "/p").match(/\[论文\]/g) ?? []).length, 30);
  // 不多的照旧全列
  assert.equal((renderTaskMd(step(), cfg({ resources: pdfs.slice(0, 20) }), "/p").match(/\[论文\]/g) ?? []).length, 20);
  // 一类只多一条时不省（「另有 1 个」不如直接列）
  const six = renderTaskMd(step(), cfg({ resources: [...pdfs.slice(0, 6), ...data, ...pdfs.slice(6, 6)].concat(Array.from({ length: 14 }, (_, i) => ({ name: `R${i}`, path: `refs/r${i}.ris`, type: "reference", readonly: true, note: "" }))) }), "/p");
  assert.equal((six.match(/\[论文\]/g) ?? []).length, 6);
});
