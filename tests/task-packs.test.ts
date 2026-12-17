import assert from "node:assert/strict";
import test from "node:test";
import {
  applyMethodPackToTargetProject,
  auditMethodPackPreflight,
  extractReusableMethodFromRecord,
  recommendMethodSaveTarget,
} from "../src/method-pack-extract.ts";
import {
  applyStepParams,
  checkCommand,
  checkSectionLines,
  nextParamKey,
  packCheckFile,
  parameterize,
  triggerDefaultOn,
  triggerSummary,
} from "../src/task-packs.ts";
import type { PackTriggerDto, ProjectStepDto, StepParamDto } from "../src/types.ts";

const p = (key: string, label: string, value: string): StepParamDto => ({ key, label, value, help: "", options: [] });

function step(over: Partial<ProjectStepDto> = {}): ProjectStepDto {
  return {
    name: "质控",
    workspaceName: "qc",
    brief: "",
    expectedArtifacts: [],
    skills: [],
    run: [],
    ...over,
  };
}

test("把值改成参数：长的先换，验收里的 machine: 行不动，数命中", () => {
  const s = step({
    brief: "按 Nature Medicine 格式；线粒体阈值 20%，不投 Nature",
    acceptanceCriteria: ["报告写明阈值 20%", "machine:exists out/20%.md"],
    decisions: [{ q: "阈值 20% 够吗", options: [] }],
    humanTasks: [{ title: "确认 20%", guidance: "", target: "", timing: "during" }],
  });
  const params = [p("p1", "期刊", "Nature"), p("p2", "长期刊", "Nature Medicine"), p("p3", "阈值", "20%")];
  const { steps, hits } = parameterize([s], params);
  assert.equal(steps[0].brief, "按 {param:p2} 格式；线粒体阈值 {param:p3}，不投 {param:p1}");
  assert.deepEqual(steps[0].acceptanceCriteria, ["报告写明阈值 {param:p3}", "machine:exists out/20%.md"]);
  assert.equal(steps[0].decisions?.[0].q, "阈值 {param:p3} 够吗");
  assert.equal(steps[0].humanTasks?.[0].title, "确认 {param:p3}");
  assert.deepEqual(hits, { p1: 1, p2: 1, p3: 4 });
});

test("拼任务书时换回取值，没填的写明缺哪一项", () => {
  const s = step({
    brief: "投 {param:j}，阈值 {param:t}，未知 {param:x}",
    params: [p("j", "目标期刊", "Cell"), p("t", "阈值", "  ")],
  });
  assert.equal(applyStepParams(s).brief, "投 Cell，阈值 （参数「阈值」未填），未知 （参数「x」未填）");
  const plain = step({ brief: "没有参数" });
  assert.equal(applyStepParams(plain), plain, "没参数的步骤原样返回");
});

test("参数键按顺序取不撞号", () => {
  assert.equal(nextParamKey([]), "p1");
  assert.equal(nextParamKey([{ key: "p2" }]), "p3");
  assert.equal(nextParamKey([{ key: "p1" }, { key: "p3" }]), "p4");
});

test("核验：结果文件、按后缀给运行方式（Windows 用 python）、任务书一段", () => {
  const c = { name: "qc-thresholds", skill: "sc-qc", script: "scripts/qc_check.py", description: "阈值写进报告" };
  assert.equal(packCheckFile("pk-1", "qc-thresholds"), ".ccode/checks/pack-pk-1-qc-thresholds.jsonl");
  assert.equal(packCheckFile(undefined, "x"), ".ccode/checks/pack-local-x.jsonl");
  assert.equal(
    checkCommand(c, "pk-1", false),
    "python3 <技能 sc-qc 的目录>/scripts/qc_check.py --root <工作目录> --out .ccode/checks/pack-pk-1-qc-thresholds.jsonl",
  );
  assert.match(checkCommand(c, "pk-1", true), /^python </);
  assert.match(checkCommand({ ...c, script: "check.R" }, "pk-1", false), /^Rscript /);
  const lines = checkSectionLines(step({ pack: "pk-1", checks: [c] }), false).join("\n");
  assert.match(lines, /## 本步核验\n- 阈值写进报告：`python3 /);
  assert.match(lines, /拦下（blocked）的先回头改再交/);
  assert.deepEqual(checkSectionLines(step(), false), []);
});

test("触发：一句话说明与默认勾不勾", () => {
  const base: PackTriggerDto = {
    name: "新数据质控",
    kind: "folder",
    skill: "sc-qc",
    frequency: "",
    weekday: null,
    intervalHours: null,
    hour: 0,
    minute: 0,
    folder: "data/incoming",
    exts: ["h5"],
    mode: "record",
  };
  assert.equal(triggerSummary(base), "事件规则「新数据质控」：data/incoming/ 有新文件（h5）时用技能 sc-qc，先只记录");
  assert.equal(triggerDefaultOn(base), true);
  assert.equal(triggerDefaultOn({ ...base, mode: "run" }), false);
  const sched = { ...base, kind: "schedule", frequency: "weekly", weekday: 3, hour: 9, minute: 5, name: "" };
  assert.equal(triggerSummary(sched), "定时任务：每周三 09:05跑技能 sc-qc");
  assert.equal(triggerDefaultOn(sched), false, "定时会叫 AI 花钱，默认不勾");
});

test("自查：短值不会换进已写好的占位、原有占位不动；两个包同键不同义换新键", async () => {
  const { parameterize, mergeStepParams } = await import("../src/task-packs.ts");
  const s = { name: "a", workspaceName: "a", brief: "投 Nature，阈值 1，目录 {param:dir}", expectedArtifacts: [], skills: [], run: [] };
  const { steps, hits } = parameterize([s as never], [
    { key: "p1", label: "期刊", value: "Nature", help: "", options: [] },
    { key: "p2", label: "阈值", value: "1", help: "", options: [] },
  ]);
  assert.equal(steps[0].brief, "投 {param:p1}，阈值 {param:p2}，目录 {param:dir}");
  assert.deepEqual(hits, { p1: 1, p2: 1 });
  const fromA = { ...s, brief: "投 {param:p1}", params: [{ key: "p1", label: "期刊", value: "Nature", help: "", options: [] }] };
  const fromB = { ...s, brief: "阈值 {param:p1}", params: [{ key: "p1", label: "阈值", value: "20%", help: "", options: [] }] };
  const fromB2 = { ...s, brief: "再用 {param:p1}", params: [{ key: "p1", label: "阈值", value: "20%", help: "", options: [] }] };
  const merged = mergeStepParams([fromA, fromB, fromB2] as never);
  assert.deepEqual(merged.params.map((p) => `${p.key}=${p.label}`), ["p1=期刊", "p2=阈值"]);
  assert.equal(merged.steps[0].brief, "投 {param:p1}");
  assert.equal(merged.steps[1].brief, "阈值 {param:p2}");
  assert.equal(merged.steps[2].brief, "再用 {param:p2}", "同义的第二步也认到同一个新键");
});

test("自查：导入的包只带运行命令也要再问一次", async () => {
  const { importedScriptsNote } = await import("../src/task-packs.ts");
  const note = importedScriptsNote({ name: "x", imported: true, scripts: [], steps: [{ run: [{ name: "go", command: "rm -rf data", isDefault: true }] }] as never });
  assert.ok(note?.includes("运行命令：rm -rf data"), note ?? "");
  assert.equal(importedScriptsNote({ name: "x", imported: true, scripts: [], steps: [{ run: [] }] as never }), null);
});

test("记下目标用我的任务当模板：各步写成一段说明，参数代入，machine: 行不写", async () => {
  const { goalTextFromPack, packSkillNames } = await import("../src/task-packs.ts");
  const pack = {
    name: "单细胞质控",
    description: "每批数据先做质控",
    params: [{ key: "mt", label: "线粒体阈值", value: "20", help: "", options: [], kind: "number" }],
    steps: [
      { name: "质控", brief: "线粒体阈值 {param:mt}%，按 sc-qc 做", expectedArtifacts: ["analysis/qc.md"], acceptanceCriteria: ["写明阈值", "machine: exists analysis/qc.md"], skills: ["sc-qc"] },
      { name: "汇报", brief: "写一页汇报", expectedArtifacts: [], acceptanceCriteria: [], skills: ["sc-qc", "slides-deck"] },
    ],
  } as never;
  const text = goalTextFromPack(pack, { mt: "15" });
  assert.equal(
    text,
    "每批数据先做质控\n\n第 1 步「质控」：\n线粒体阈值 15%，按 sc-qc 做\n交：analysis/qc.md\n怎样算做完：写明阈值\n\n第 2 步「汇报」：\n写一页汇报\n\n（按我的任务「单细胞质控」记下）",
  );
  assert.match(goalTextFromPack(pack, { mt: "很多" }), /（参数「线粒体阈值」未填）/);
  assert.deepEqual(packSkillNames(pack), ["sc-qc", "slides-deck"]);
});

test("推荐的 MCP：有才写一句，写明不自动装", async () => {
  const { packMcpNote } = await import("../src/task-packs.ts");
  assert.equal(packMcpNote({ mcp: [] }), null);
  assert.equal(packMcpNote({}), null);
  assert.equal(packMcpNote({ mcp: ["zotero：读文献库题录", " "] }), "这个任务推荐配的 MCP：zotero：读文献库题录。不会自动装，要用到 MCP 页添加。");
});

test("R35 / V35A：从已完成核查记录抽取可复用方法，自动提取材料与阈值参数，跨项目应用不复制旧项目数据、个人登录与历史回答", () => {
  assert.equal(recommendMethodSaveTarget("single_prompt").target, "prompt_library");
  assert.equal(recommendMethodSaveTarget("repeatable_step_or_check").target, "task_pack");
  assert.equal(recommendMethodSaveTarget("full_stage_plan").target, "pipeline_template");

  const extracted = extractReusableMethodFromRecord({
    methodName: "表2证据一致性核查法",
    sourceProjectName: "HER综述",
    paperTitle: "酸性析氢单原子催化剂综述",
    targetJournal: "Nature Catalysis",
    completedSteps: [
      step({
        name: "逐表数值与原文核查",
        brief:
          "围绕《酸性析氢单原子催化剂综述》（目标 Nature Catalysis），读取 papers/included.json 与 C:\\Users\\alice\\HER\\raw.csv，对误差超过 5% 或时长低于 100 h 的条目输出核查表。",
        acceptanceCriteria: ["所有偏离超过 5% 的数值均附原文页码"],
        skills: ["data-clean"],
        resources: ["her-old-resource.csv"],
        seedComplete: true,
        checks: [
          {
            name: "table-diff",
            skill: "data-clean",
            script: "scripts/check_table.py",
            description: "核对表格差异",
          },
        ],
      }),
    ],
    desk: {
      mode: "auto",
      allowAllCommand: true,
      slots: [
        {
          alias: "独立统计核查席",
          agentId: "codex",
          profileId: "prof-alice-personal",
          model: "gpt-5",
          effort: "high",
          canCommand: false,
          blind: true,
          readonly: true,
          roleInstruction: "核查 /Users/alice/private-notes/bench.md 中的统计口径",
        },
      ],
    },
    mcp: ["zotero：读文献题录"],
    historicalAnswers: ["上一项目模型历史回答：样本 14 存在异常"],
    personalProfileIds: ["prof-alice-personal"],
  });

  // 1) 自动提取出论文名、期刊、相对材料文件与数值阈值参数
  assert.ok(extracted.suggestedParams.length >= 4);
  assert.match(extracted.steps[0].brief, /\{param:p1\}/);
  assert.doesNotMatch(extracted.steps[0].brief, /C:\\Users\\alice/);
  assert.equal(extracted.steps[0].seedComplete, false);
  assert.deepEqual(extracted.steps[0].resources, []);

  // 2) 角色与连接分离：个人登录 profileId 清空、自动执行降回 confirm、历史回答与原项目状态被剔除
  assert.equal(extracted.desk?.mode, "confirm");
  assert.equal(extracted.desk?.allowAllCommand, false);
  assert.equal(extracted.desk?.slots[0].profileId, "");
  assert.doesNotMatch(extracted.desk?.slots[0].roleInstruction ?? "", /\/Users\/alice/);
  assert.ok(extracted.previewDiff.stripped.some((s) => s.includes("历史模型回答")));
  assert.ok(extracted.previewDiff.stripped.some((s) => s.includes("prof-alice-personal")));

  // 3) 应用到新项目：重新填入新项目材料与阈值，生成干净的新项目步骤
  const newValues: Record<string, string> = {};
  for (const param of extracted.suggestedParams) {
    if (param.label.includes("论文")) newValues[param.key] = "钠离子电池正极界面综述";
    else if (param.label.includes("期刊")) newValues[param.key] = "Joule";
    else if (param.kind === "file") newValues[param.key] = "papers/na-ion-included.json";
    else if (param.value.includes("%")) newValues[param.key] = "2%";
    else newValues[param.key] = "200 h";
  }

  const applied = applyMethodPackToTargetProject({
    pack: {
      id: "pk-table-audit",
      name: extracted.methodName,
      description: "通用核查方法",
      params: extracted.suggestedParams,
      steps: extracted.steps,
      desk: extracted.desk,
      mcp: extracted.requiredMcp,
    },
    parameterValues: newValues,
    userConfirmedRisks: true,
  });
  assert.equal(applied.ok, true);
  if (applied.ok) {
    assert.match(applied.appliedSteps[0].brief, /钠离子电池正极界面综述/);
    assert.match(applied.appliedSteps[0].brief, /Joule/);
    assert.match(applied.appliedSteps[0].brief, /papers\/na-ion-included\.json/);
    assert.match(applied.appliedSteps[0].brief, /2%/);
    assert.doesNotMatch(applied.appliedSteps[0].brief, /酸性析氢/);
    assert.equal(applied.appliedSteps[0].seedComplete, false);
    assert.deepEqual(applied.appliedSteps[0].resources, []);
  }
});

test("R35 / V35B：内含私人路径、脚本、缺参数或新权限时逐项列出并硬阻断无确认执行", () => {
  const riskyPack = {
    id: "pk-risky",
    name: "带脚本与写权限的方法包",
    description: "引用了 D:\\PrivateLab\\raw_secret.xlsx 的草稿",
    params: [
      { key: "input_dir", label: "输入目录", value: "", help: "", options: [], kind: "path" },
      { key: "cutoff", label: "截断阈值", value: "10", help: "", options: [], kind: "number" },
    ],
    scripts: ["skills/custom-qc/scripts/clean.py"],
    mcp: ["postgres：读写实验数据库"],
    steps: [
      step({
        name: "数据清洗",
        brief: "读取 {param:input_dir}，截断 {param:cutoff}",
        run: [{ name: "clean", command: "python scripts/clean.py", isDefault: true }],
      }),
    ],
    desk: {
      mode: "confirm" as const,
      allowAllCommand: true,
      slots: [
        {
          alias: "执行席",
          agentId: "codex",
          profileId: "",
          model: "",
          effort: "",
          canCommand: true,
          blind: false,
          readonly: false,
          roleInstruction: "直接修改分析目录",
        },
      ],
    },
  };

  const report = auditMethodPackPreflight({ pack: riskyPack });
  assert.equal(report.hasHazards, true);
  assert.equal(report.canExecuteWithoutConfirmation, false);
  assert.ok(report.privatePaths.some((s) => s.includes("D:\\PrivateLab\\raw_secret.xlsx")));
  assert.ok(report.executableScripts.some((s) => s.includes("clean.py")));
  assert.ok(report.missingParams.some((s) => s.includes("输入目录")));
  assert.ok(report.elevatedPermissions.some((s) => s.includes("allowAllCommand")));
  assert.ok(report.elevatedPermissions.some((s) => s.includes("写入权限")));
  assert.ok(report.elevatedPermissions.some((s) => s.includes("postgres")));

  // 即使勾选了确认，只要还有私人路径或缺必填参数也一律阻断
  const blockedByHard = applyMethodPackToTargetProject({
    pack: riskyPack,
    parameterValues: { input_dir: "", cutoff: "abc" },
    userConfirmedRisks: true,
  });
  assert.equal(blockedByHard.ok, false);

  // 清理私人路径并补齐合法参数后，若未显式确认脚本与新增权限仍阻断无确认执行
  const cleanedPack = { ...riskyPack, description: "通用数据清洗方法" };
  const unconfirmed = applyMethodPackToTargetProject({
    pack: cleanedPack,
    parameterValues: { input_dir: "data/batch2", cutoff: "15" },
    userConfirmedRisks: false,
  });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) {
    assert.ok(unconfirmed.blockedBy.some((s) => s.includes("clean.py")));
    assert.ok(unconfirmed.blockedBy.some((s) => s.includes("写入权限")));
  }

  // 补齐参数且用户显式确认脚本与权限后才放行，且后续原包升级不影响已落地的步骤快照
  const confirmed = applyMethodPackToTargetProject({
    pack: cleanedPack,
    parameterValues: { input_dir: "data/batch2", cutoff: "15" },
    userConfirmedRisks: true,
  });
  assert.equal(confirmed.ok, true);
  if (confirmed.ok) {
    const frozenBriefInProjectA = confirmed.appliedSteps[0].brief;
    cleanedPack.steps = [step({ name: "数据清洗", brief: "v2 改写后的全新流程说明" })];
    assert.equal(
      confirmed.appliedSteps[0].brief,
      frozenBriefInProjectA,
      "上游方法包更新不得改动已应用项目的现用步骤快照",
    );
  }
});
