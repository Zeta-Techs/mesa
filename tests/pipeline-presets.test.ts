import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PIPELINE_TEMPLATES,
  pipelineStepsForTemplate,
  settingsForTemplateApply,
} from "../src/pipeline-presets.ts";

test("内置模板的 workspaceName 全局唯一，避免追加时互相覆盖", () => {
  for (const template of PIPELINE_TEMPLATES) {
    const names = template.steps
      .map((s) => s.workspaceName)
      .filter(Boolean);
    assert.equal(new Set(names).size, names.length, template.name);
  }
});

test("模板追加入口对自定义模板也补齐最小步骤契约", () => {
  const [step] = pipelineStepsForTemplate({
    id: "custom",
    name: "自定义",
    description: "",
    steps: [
      {
        name: "一步",
        workspaceName: "one",
        brief: "",
        expectedArtifacts: ["result.md"],
        skills: [],
        run: [],
      },
    ],
  });
  assert.ok(step.acceptanceCriteria?.some((x) => x.includes("非空")));
  assert.deepEqual(step.requiredSkills, []);
});

test("投稿模板首投/返修是真正的不同步骤链，返修产物按轮次隔离", () => {
  const template = PIPELINE_TEMPLATES.find(
    (t) => t.id === "submission-rebuttal",
  );
  assert.ok(template);
  const initial = pipelineStepsForTemplate(template, "initial");
  assert.deepEqual(initial.map((s) => s.name), ["期刊格式适配", "投稿材料"]);
  const revision = pipelineStepsForTemplate(template, "revision", 2);
  assert.equal(revision.length, 1);
  assert.equal(revision[0].workspaceName, "rebuttal-r2");
  assert.ok(revision[0].expectedArtifacts.includes("manuscript/revised-r2.md"));
  assert.ok(
    revision[0].expectedArtifacts.includes(
      "submission/resubmission-checklist-r2.md",
    ),
  );
  assert.ok(revision[0].brief.includes("reviews/round-2.md"));
  assert.ok(!revision[0].expectedArtifacts.some((x) => x === "manuscript/revised.md"));
});

test("投稿返修第 1 轮兼容综述定稿与科研论文定稿两种上游稿件", () => {
  const template = PIPELINE_TEMPLATES.find(
    (t) => t.id === "submission-rebuttal",
  );
  assert.ok(template);
  const [revision] = pipelineStepsForTemplate(template, "revision", 1);
  assert.deepEqual(revision.inputs, ["reviews/round-1.md", "references.bib"]);
  assert.ok(revision.anyOfInputs?.[0]?.includes("submission/formatted.md"));
  assert.ok(revision.anyOfInputs?.[0]?.includes("manuscript/paper-final.md"));
  assert.ok(revision.anyOfInputs?.[0]?.includes("manuscript/review-final.md"));
  assert.ok(revision.anyOfInputs?.[0]?.includes("manuscript/thesis-final.md"));
  assert.ok(revision.brief.includes("submission/formatted.md"));
  assert.ok(revision.expectedArtifacts.includes("manuscript/revised-r1.md"));
});

test("内置模板的后续步骤输入都能接到上游产物", () => {
  const covers = (artifact: string, input: string) =>
    artifact === input || artifact.startsWith(input) || input.startsWith(artifact);
  for (const template of PIPELINE_TEMPLATES) {
    const variants =
      template.id === "submission-rebuttal"
        ? [
            pipelineStepsForTemplate(template, "initial", 1),
            pipelineStepsForTemplate(template, "revision", 2),
          ]
        : [template.steps];
    for (const steps of variants) {
      const prior: string[] = [];
      for (const step of steps) {
        if (prior.length) {
          for (const input of step.inputs ?? []) {
            assert.ok(
              prior.some((artifact) => covers(artifact, input)),
              `${template.id}/${step.name} 的输入未接到上游：${input}`,
            );
          }
          // optionalInputs 可以来自项目资源或跨模板输入，不要求一定由本模板前序步骤产出。
          // 后端对它们只做存在即读取，不把缺失当作链路错误。
          for (const input of step.optionalInputs ?? []) {
            assert.ok(input.trim(), `${template.id}/${step.name} 存在空的可选输入`);
          }
          for (const group of step.anyOfInputs ?? []) {
            assert.ok(
              group.some((input) => prior.some((artifact) => covers(artifact, input))),
              `${template.id}/${step.name} 的任一输入组未接到上游：${group.join(" 或 ")}`,
            );
          }
        }
        prior.push(...step.expectedArtifacts);
      }
    }
  }
});

test("空落点人工事项必须使用 manual，且推荐技能存在于内置技能集合", () => {
  const builtin = new Set([
    "bib-check", "blender-research", "data-clean", "data-eda", "endnote-bridge", "figure-forge",
    "lit-notes", "lit-search", "lit-watch", "origin-plot", "proposal-writer", "quarto-render",
    "rebuttal-crafter", "research-writing", "review-figures", "review-framework", "review-writing",
    "schematic-forge", "slides-deck", "stats-check", "zotero-sync",
  ]);
  for (const template of PIPELINE_TEMPLATES) {
    for (const step of template.steps) {
      for (const task of step.humanTasks ?? []) {
        // 落点可省（行内处理的人工事项没有 target，例如「更换引用样式」）。
        if (!(task.target ?? "").trim()) {
          assert.equal(task.completion ?? "manual", "manual", `${template.id}/${step.name}/${task.title}`);
        }
      }
      for (const skill of step.skills) assert.ok(builtin.has(skill), `${template.id}/${step.name} 使用未播种技能：${skill}`);
    }
  }
});

test("每套模板有自己的纪律，没填的全局设定留占位", () => {
  for (const template of PIPELINE_TEMPLATES) {
    assert.ok(
      (template.projectRules ?? []).length > 0,
      `${template.id} 缺少 projectRules`,
    );
  }
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const data = PIPELINE_TEMPLATES.find((t) => t.id === "data-processing")!;
  assert.match(review.projectRules!.join("\n"), /不要虚构文献/);
  assert.doesNotMatch(review.projectRules!.join("\n"), /原始数据/);
  assert.match(data.projectRules!.join("\n"), /原始数据/);
  assert.doesNotMatch(data.projectRules!.join("\n"), /虚构文献/);
  assert.deepEqual(settingsForTemplateApply(review), [
    ...review.projectRules!,
    ...(review.projectSettings ?? []),
  ]);
  assert.deepEqual(
    settingsForTemplateApply(review, ["", "聚焦某个子问题", "", "", ""]),
    [
      ...review.projectRules!,
      review.projectSettings![0],
      "综述角度：聚焦某个子问题",
      ...(review.projectSettings ?? []).slice(2),
    ],
  );
});

test("检索步默认不挂 Zotero；定稿默认交两份域稿", () => {
  const citeSteps = new Set(["polish", "research-paper-polish", "thesis-final", "journal-format"]);
  for (const id of ["review", "research-paper", "thesis"]) {
    const template = PIPELINE_TEMPLATES.find((t) => t.id === id);
    assert.ok(template, `缺少模板：${id}`);
    const searchStep = template.steps.find((step) => step.skills.includes("lit-search"));
    assert.ok(searchStep, `${id} 缺少文献检索步骤`);
    // 项目工具选了 Zotero 才由 withResearchTools 挂上；往文献库同步统一在初稿步由人点（2026-12-25 三套对齐）
    assert.equal(searchStep.skills.includes("zotero-sync"), false, `${id} 检索不默认挂 Zotero`);
    assert.equal(searchStep.expectedArtifacts.includes("papers/zotero-sync.md"), false);
    assert.deepEqual(searchStep.requiredSkills, ["lit-search"], `${id} 检索步只要求 lit-search`);
    assert.ok(!searchStep.skills.includes("origin-plot"));
    assert.ok(!searchStep.skills.includes("endnote-bridge"));
  }
  for (const template of PIPELINE_TEMPLATES) {
    for (const step of template.steps) {
      const cites = citeSteps.has(step.workspaceName ?? "");
      if (!step.skills.includes("lit-search") && !cites) {
        assert.ok(!step.skills.includes("zotero-sync"), `${template.id}/${step.name} 错误挂载 zotero-sync`);
      }
      assert.ok(!step.skills.includes("origin-plot"), `${template.id}/${step.name} 不应默认挂载 origin-plot`);
      if (cites) {
        assert.ok(step.skills.includes("endnote-bridge"), `${template.id}/${step.name} 定稿应挂 endnote-bridge`);
        assert.ok(step.skills.includes("zotero-sync"), `${template.id}/${step.name} 定稿应挂 zotero-sync`);
        assert.ok(step.expectedArtifacts.includes("output/endnote.docx"));
        assert.ok(step.expectedArtifacts.includes("output/zotero.docx"));
      } else {
        assert.ok(!step.skills.includes("endnote-bridge"), `${template.id}/${step.name} 不应默认挂载 endnote-bridge`);
      }
    }
  }
});

test("run 声明的 Quarto/LaTeX 正式输出均进入 expectedArtifacts", () => {
  for (const template of PIPELINE_TEMPLATES) {
    for (const step of template.steps) {
      for (const run of step.run) {
        const matches = [...run.command.matchAll(/quarto render\s+([^\s]+)\s+--to\s+(pdf|docx)/g)];
        for (const [, source, format] of matches) {
          const base = source.split("/").pop()!.replace(/\.[^.\/]+$/, "");
          const artifact = `output/${base}.${format}`;
          assert.ok(step.expectedArtifacts.includes(artifact), `${template.id}/${step.name} 缺少 run 产物：${artifact}`);
        }
        if (run.command.includes("tectonic") || run.command.includes("latexmk -pdf")) {
          assert.ok(step.expectedArtifacts.includes("output/main.pdf"), `${template.id}/${step.name} 缺少 LaTeX PDF 产物`);
        }
      }
    }
  }
});

/** 在桩 PATH 下跑 render-pdf 的 bash 写法：bin 里只放给定的桩命令，tectonic/latexmk 都没有 */
function runRenderPdf(texSource: string, stubs: Record<string, string>) {
  const render = PIPELINE_TEMPLATES.flatMap((t) => t.steps)
    .flatMap((s) => s.run)
    .find((r) => r.name === "render-pdf")!;
  const root = mkdtempSync(join(tmpdir(), "mesa-render-pdf-"));
  const bin = join(root, "bin");
  const proj = join(root, "proj");
  mkdirSync(bin);
  mkdirSync(join(proj, "manuscript"), { recursive: true });
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $* openout_any=$openout_any" >> "${log}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(proj, "manuscript", "main.tex"), texSource);
  const r = spawnSync("/bin/sh", ["-c", render.command], {
    cwd: proj,
    env: { PATH: `${bin}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  rmSync(root, { recursive: true, force: true });
  return { status: r.status, out: r.stdout + r.stderr, calls };
}

const unixOnly = { skip: process.platform === "win32" };

test("render-pdf 只有 pdflatex 时直编：natbib 跑 bibtex（放开 openout_any 才能写进 ../output），再编两遍", unixOnly, () => {
  const { status, out, calls } = runRenderPdf("\\documentclass{article}\n", {
    pdflatex: "printf '\\\\bibdata{../references}\\n' > ../output/main.aux",
    bibtex: "",
  });
  assert.equal(status, 0, out);
  assert.match(out, /用 pdflatex 直接编译/);
  assert.equal(calls.length, 4, calls.join("\n"));
  assert.match(calls[0], /^pdflatex .*-output-directory=\.\.\/output main\.tex/);
  assert.equal(calls[1], "bibtex ../output/main openout_any=a");
  assert.match(calls[3], /^pdflatex /);
});

test("render-pdf 直编：中文稿用 xelatex；biblatex 缺 biber 时失败并给出 tlmgr 提示", unixOnly, () => {
  const { status, out, calls } = runRenderPdf("\\documentclass{ctexart}\n", {
    pdflatex: "",
    xelatex: ": > ../output/main.aux; : > ../output/main.bcf",
  });
  assert.notEqual(status, 0);
  assert.match(out, /tlmgr install biber/);
  assert.equal(calls.length, 1, calls.join("\n"));
  assert.match(calls[0], /^xelatex /);
});

test("render-pdf 直编：没有参考文献时不跑 bibtex/biber，编译出错立即停", unixOnly, () => {
  const ok = runRenderPdf("\\documentclass{article}\n", { pdflatex: ": > ../output/main.aux", bibtex: "" });
  assert.equal(ok.status, 0, ok.out);
  assert.deepEqual(ok.calls.map((c) => c.split(" ")[0]), ["pdflatex", "pdflatex", "pdflatex"]);
  const bad = runRenderPdf("\\documentclass{article}\n", { pdflatex: "exit 1" });
  assert.notEqual(bad.status, 0);
  assert.equal(bad.calls.length, 1);
});

test("同一份稿同时渲 docx 和 pdf 时，docx 排在 pdf 前面", () => {
  for (const template of PIPELINE_TEMPLATES) {
    for (const step of template.steps) {
      const formats = step.run.flatMap((run) =>
        [...run.command.matchAll(/quarto render\s+\S+\s+--to\s+(pdf|docx)/g)].map(
          (match) => match[1],
        ),
      );
      const pdf = formats.indexOf("pdf");
      const docx = formats.indexOf("docx");
      if (pdf >= 0 && docx >= 0) {
        assert.ok(
          docx < pdf,
          `${template.id}/${step.name} 应先渲 docx 再渲 pdf`,
        );
      }
    }
  }
});

test("quarto render 的产物落点：--output-dir 按稿件深度指回项目根 output/，且不带 --output", () => {
  // 实测（Windows + Quarto 1.10.19）：没有 _quarto.yml 时 --output-dir 相对稿件所在目录解析。
  // 写 `output` 落进 manuscript/output/ 且后一次渲染清掉前一次；与 --output 同用则成品落到工作区根
  const variants = PIPELINE_TEMPLATES.flatMap((template) =>
    template.id === "submission-rebuttal"
      ? [
          pipelineStepsForTemplate(template, "initial", 1),
          pipelineStepsForTemplate(template, "revision", 2),
        ]
      : [template.steps],
  );
  let seen = 0;
  for (const steps of variants) {
    for (const step of steps) {
      for (const run of step.run) {
        if (!/quarto render\s+/.test(run.command)) continue;
        seen += 1;
        const source = run.command.match(/quarto render\s+(\S+)/)![1];
        // 2026-11-02：数据处理报告在项目根，写 output；其余稿件在一级目录（manuscript/、submission/），写 ../output。
        // 更深的目录不收（实测 quarto 相对稿件目录解析 --output-dir，深层要写 ../../output，容易写错）
        const depth = source.split("/").length;
        assert.ok(depth <= 2, `${step.name}/${run.name} 稿件最多在一级目录下：${source}`);
        const expected = depth === 1 ? "output" : "../output";
        assert.match(run.command, new RegExp(`--output-dir ${expected.replace(/\./g, "\\.")}(\\s|$)`), `${step.name}/${run.name} --output-dir 应为 ${expected}`);
        assert.doesNotMatch(run.command, /\s--output\s/, `${step.name}/${run.name} 不能带 --output`);
        // 输出目录在稿件目录之内时 Quarto 先清空它（2026-12-25 实测：根目录报告把 output/ 里前几步的成品删光）
        if (depth === 1) assert.match(run.command, /\s--no-clean(\s|$)/, `${step.name}/${run.name} 根目录稿件要带 --no-clean`);
      }
    }
  }
  assert.ok(seen >= 10, "应覆盖到全部模板的渲染命令");
});

test("quarto-render 技能与内置综述模板都用 ../output", () => {
  const skill = readFileSync("src-tauri/resources/skills/quarto-render/SKILL.md", "utf8");
  assert.match(skill, /--to pdf --output-dir \.\.\/output/);
  assert.doesNotMatch(skill, /--output-dir output\b/);
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const renderRuns = review.steps.flatMap((s) => s.run.map((r) => r.command)).filter((cmd) => cmd.includes("quarto render"));
  assert.ok(renderRuns.length > 0);
  for (const cmd of renderRuns) {
    assert.doesNotMatch(cmd, /--output-dir output\b/);
    assert.match(cmd, /--output-dir \.\.\/output/);
  }
});

test("quarto-render 随包 CSL 是编号引用", () => {
  const csl = readFileSync(
    "src-tauri/resources/skills/quarto-render/ieee.csl",
    "utf8",
  );
  assert.match(csl, /citation-format="numeric"/);
  assert.match(csl, /<text variable="citation-number"/);
  assert.match(csl, /prefix="\[" suffix="\]"/);
});

test("引用格式只在定稿步定：起草步固定编号制，定稿步指向流程线选择器", () => {
  // 起草步：不装选择器，初稿固定按编号制渲（YAML 挂随包 ieee.csl）。
  // 定稿步：样式由人在流程线「更换引用样式」上选，简报必须指向那一处。
  const draftNames = ["综述初稿", "论文初稿"];
  for (const template of PIPELINE_TEMPLATES) {
    const variants =
      template.id === "submission-rebuttal"
        ? [
            pipelineStepsForTemplate(template, "initial", 1),
            pipelineStepsForTemplate(template, "revision", 2),
          ]
        : [template.steps];
    for (const steps of variants) {
      for (const step of steps) {
        if (!step.run.some((run) => /quarto render\s+/.test(run.command))) continue;
        // 数据处理报告（2026-11-02 起渲 Word / PDF）不引文献，没有引用样式这回事
        if (template.id === "data-processing") continue;
        // 投稿返修的「期刊格式适配」只对特定刊适配，不属起草/定稿两分
        if (template.id === "submission-rebuttal") {
          assert.match(step.brief, /更换引用样式/, step.name);
          continue;
        }
        if (draftNames.includes(step.name)) {
          assert.match(step.brief, /(?:初稿|引用)固定用编号制/, step.name);
          assert.equal(
            (step.humanTasks ?? []).some((h) => /引用样式/.test(h.title)),
            false,
            `${step.name} 不该再挂引用样式事项：格式在定稿步定`,
          );
        } else {
          assert.match(step.brief, /更换引用样式/, step.name);
        }
      }
    }
  }
});

test("需要渲染的步骤必须挂载 quarto-render 技能", () => {
  const variants = PIPELINE_TEMPLATES.flatMap((template) =>
    template.id === "submission-rebuttal"
      ? [
          pipelineStepsForTemplate(template, "initial", 1),
          pipelineStepsForTemplate(template, "revision", 2),
        ]
      : [template.steps],
  );
  for (const steps of variants) {
    for (const step of steps) {
      if (step.run.some((run) => /quarto render\s+/.test(run.command))) {
        assert.ok(
          step.skills.includes("quarto-render"),
          `${step.name} 声明 Quarto run 但未挂载 quarto-render`,
        );
      }
    }
  }
});

test("lit-search 与返修步骤的核心产物契约完整且按轮次隔离", () => {
  for (const template of PIPELINE_TEMPLATES) {
    const variants =
      template.id === "submission-rebuttal"
        ? [
            pipelineStepsForTemplate(template, "initial", 1),
            pipelineStepsForTemplate(template, "revision", 2),
          ]
        : [template.steps];
    for (const steps of variants) {
      for (const step of steps) {
        if (step.skills.includes("lit-search")) {
          for (const artifact of [
            "papers/screening.md",
            "papers/included.md",
            "papers/to-fetch.md",
            "papers/to-fetch.ris",
            "papers/endnote-import.ris",
          ]) {
            assert.ok(
              step.expectedArtifacts.includes(artifact),
              `${template.id}/${step.name} 缺少 lit-search 产物：${artifact}`,
            );
          }
        }
        if (step.name.includes("审稿意见回复")) {
          const round = step.name.match(/第(\d+)轮/)?.[1];
          assert.ok(round, `${template.id}/${step.name} 缺少轮次`);
          assert.ok(
            step.expectedArtifacts.every((artifact) =>
              artifact.includes(`-r${round}`),
            ),
            `${template.id}/${step.name} 存在未隔离的返修产物`,
          );
          assert.ok(
            !step.expectedArtifacts.some((artifact) =>
              /(?:revised|response-letter)\.md$/.test(artifact),
            ),
            `${template.id}/${step.name} 存在无轮次返修文件`,
          );
        }
      }
    }
  }
});

test("返修步先问再改：科学改动决定后才改稿，问过的不在裁决清单里再问", () => {
  const template = PIPELINE_TEMPLATES.find((t) => t.id === "submission-rebuttal")!;
  const [step] = pipelineStepsForTemplate(template, "revision", 2);
  assert.match(step.brief, /第一轮做到第 3 项就停，请人逐条决定；第二轮按决定改定回复信，再从第 4 项往下做/);
  assert.match(step.brief, /审查报告决定过的、你已核清的脚本提示不列/);
  assert.match(step.brief, /上游 manuscript\/verification-decisions\.md 裁决过、这一轮没改的也不列/);
});

test("只读审查技能的报告落点已进入步骤产物契约", () => {
  const variants = PIPELINE_TEMPLATES.flatMap((template) =>
    template.id === "submission-rebuttal"
      ? [
          pipelineStepsForTemplate(template, "initial", 1),
          pipelineStepsForTemplate(template, "revision", 2),
        ]
      : [template.steps],
  );
  for (const steps of variants) {
    for (const step of steps) {
      const artifacts = step.expectedArtifacts;
      if (step.skills.includes("bib-check")) {
        assert.ok(
          artifacts.some((x) => /citation-check|format-notes|final-check/.test(x)),
          `${step.name} 挂载 bib-check 但未声明引用审查报告`,
        );
      }
      if (step.skills.includes("stats-check")) {
        assert.ok(
          artifacts.some((x) => /stats-check/.test(x)),
          `${step.name} 挂载 stats-check 但未声明统计审查报告`,
        );
      }
      if (step.skills.includes("lit-notes") && step.brief.includes("更新 to-fetch.md")) {
        assert.ok(
          artifacts.includes("papers/to-fetch.md"),
          `${step.name} 会更新 to-fetch.md 但未声明回写产物`,
        );
      }
    }
  }
});

test("检索步先核对待确认，再下载已纳入全文，pending 不进 to-fetch", () => {
  const searchSteps = PIPELINE_TEMPLATES.flatMap((t) => t.steps).filter(
    (s) => s.workspaceName === "lit-search" || s.workspaceName === "lit-survey-search",
  );
  assert.ok(searchSteps.length >= 3);
  for (const step of searchSteps) {
    const titles = (step.humanTasks ?? []).filter((h) => h.timing === "after").map((h) => h.title);
    const pendingAt = titles.indexOf("核对待确认篇目");
    const paywallAt = titles.findIndex((t) => t.includes("付费"));
    assert.ok(pendingAt >= 0, `${step.name} 缺核对待确认`);
    assert.ok(paywallAt >= 0, `${step.name} 缺付费墙下载`);
    assert.ok(pendingAt < paywallAt, `${step.name} 待确认必须排在下载全文之前`);
    assert.match(step.brief, /只给已纳入的文献找全文/);
    assert.match(step.brief, /待确认的留在清单里由人逐篇点，不下全文、不进 to-fetch\.md、也不写成人工请求/);
  }
});

test("三条检索链简报都带积累进料句，全模板不再出现「加入精读」", () => {
  const searchSteps = PIPELINE_TEMPLATES.flatMap((t) => t.steps).filter(
    (s) => s.skills.includes("lit-search"),
  );
  assert.equal(searchSteps.length, 3, "英文综述 / 科研论文 / 毕业论文各一条检索步");
  for (const step of searchSteps) {
    assert.match(
      step.brief,
      /\.ccode\/handoff-lit-intake\.md 的积累/,
      `${step.workspaceName} 缺积累进料句`,
    );
    assert.match(
      step.brief,
      /清单里已有的，去重后全部写进 included\.json/,
      `${step.workspaceName} 进料句缺统一去重口径`,
    );
    assert.match(
      step.brief,
      /不按年份等标准剔除；不合适的标 pending/,
      `${step.workspaceName} 进料句缺「人挑过的不剔除」`,
    );
  }
  // 2026-10-13 拍板：「加入精读」改叫「加入积累」；模板文案零残留旧称
  for (const template of PIPELINE_TEMPLATES) {
    for (const step of template.steps) {
      assert.doesNotMatch(
        step.brief,
        /加入精读/,
        `${template.id}/${step.name} 仍写旧称「加入精读」`,
      );
    }
  }
});

test("内置模板不再用空目录作为预期产物", () => {
  for (const template of PIPELINE_TEMPLATES) {
    const variants =
      template.id === "submission-rebuttal"
        ? [
            pipelineStepsForTemplate(template, "initial", 1),
            pipelineStepsForTemplate(template, "revision", 2),
          ]
        : [template.steps];
    for (const steps of variants) {
      for (const step of steps) {
        assert.ok(
          step.expectedArtifacts.every((artifact) => !artifact.endsWith("/")),
          `${template.id}/${step.name} 仍有过宽目录产物`,
        );
      }
    }
  }
});

test("毕业论文拆成与综述同名的文献两步再开题", () => {
  const thesis = PIPELINE_TEMPLATES.find((t) => t.id === "thesis");
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review");
  assert.ok(thesis && review);
  assert.deepEqual(
    thesis.steps.slice(0, 3).map((s) => s.name),
    ["文献检索与筛选", "文献精读与笔记", "开题报告与综述"],
  );
  assert.equal(thesis.steps[0].workspaceName, review.steps[0].workspaceName);
  assert.equal(thesis.steps[1].workspaceName, review.steps[1].workspaceName);
  assert.equal(thesis.steps.length, 8);
});

test("独立启动的首步不得把笔记库当成必需输入", () => {
  for (const id of ["thesis", "latex-paper"]) {
    const template = PIPELINE_TEMPLATES.find((t) => t.id === id);
    assert.ok(template);
    const first = template.steps[0];
    assert.ok(
      !(first.inputs ?? []).some((x) => x === "notes/" || x === "references.bib"),
      `${id} 首步把 notes/bib 标成了必需`,
    );
  }
});

test("实验执行必须声明 design.md，精读必须声明 included", () => {
  for (const template of PIPELINE_TEMPLATES) {
    for (const step of template.steps) {
      if (step.name.includes("实验执行")) {
        assert.ok(
          (step.inputs ?? []).includes("design.md"),
          `${template.id}/${step.name} 缺少 design.md 输入`,
        );
      }
      if (step.skills.includes("lit-notes")) {
        assert.ok(
          (step.inputs ?? []).includes("papers/included.md"),
          `${template.id}/${step.name} 精读缺少 included.md`,
        );
      }
    }
  }
});

test("科研论文与投稿的清单文件不对撞，投稿能吃毕业论文成稿", () => {
  const paper = PIPELINE_TEMPLATES.find((t) => t.id === "research-paper");
  const sub = PIPELINE_TEMPLATES.find((t) => t.id === "submission-rebuttal");
  assert.ok(paper && sub);
  const polish = paper.steps.find((s) => s.name === "润色与投稿准备");
  const format = pipelineStepsForTemplate(sub, "initial")[0];
  assert.ok(polish?.expectedArtifacts.includes("submission/pre-submission-checklist.md"));
  assert.ok(!polish?.expectedArtifacts.includes("submission/checklist.md"));
  assert.ok(format.anyOfInputs?.[0]?.includes("manuscript/thesis-final.md"));
  assert.ok(format.expectedArtifacts.includes("output/formatted.pdf"));
  assert.ok(format.skills.includes("quarto-render"));
});

test("综述初稿：不以词数为完成标准，扩写必须回笔记或原文", () => {
  const review = PIPELINE_TEMPLATES.find((t) => t.id === "review");
  const draft = review?.steps.find((s) => s.name === "综述初稿");
  assert.ok(draft);
  assert.match(draft.brief, /没有更多证据就写短，不凑字数/);
  assert.match(draft.brief, /notes\//);
  assert.match(draft.brief, /每个判断都能回到笔记或原文/);
  assert.match(draft.brief, /PDF 首页打开看过、能读/);
  assert.match(draft.brief, /全文摘要只放撑得住的主张/);
  assert.match(draft.brief, /不留「待绘制」/);
  assert.ok(draft.expectedArtifacts?.includes("figures/README.md"));
  assert.ok(
    draft.acceptanceCriteria?.includes("machine:not-contains:manuscript/draft.md::待绘制"),
  );
  assert.match(draft.brief, /只有摘要的写成「摘要报告了」或标 \[待核实\]/);
  assert.ok(
    (draft.acceptanceCriteria ?? []).some((c) => /首页读得出标题和正文/.test(c)),
    "PDF 验收不得只认非零字节",
  );
  assert.equal(
    (draft.humanTasks ?? []).some((t) => /审阅|看一眼/.test(t.title)),
    false,
    "初稿不再另挂审阅勾或硬伤计数",
  );
  const outline = review?.steps.find((s) => s.name === "综述大纲");
  assert.equal(
    (outline?.humanTasks ?? []).some((t) => /审阅|看一眼/.test(t.title)),
    false,
  );
});

test("声明了 Quarto 渲染的步骤简报必须写明要跑渲染", () => {
  for (const template of PIPELINE_TEMPLATES) {
    const steps =
      template.id === "submission-rebuttal"
        ? pipelineStepsForTemplate(template, "initial")
        : template.steps;
    for (const step of steps) {
      if (step.run.some((run) => /quarto render/.test(run.command))) {
        assert.ok(
          /渲/.test(step.brief),
          `${template.id}/${step.name} 挂了 quarto 但简报没写渲染`,
        );
      }
    }
  }
});

test("检索步带可选 MCP 事项，文献 PDF 指引落到项目根", () => {
  for (const template of PIPELINE_TEMPLATES) {
    for (const step of template.steps) {
      if (!step.skills.includes("lit-search")) continue;
      assert.ok(
        (step.humanTasks ?? []).some((t) => t.title.includes("学术检索 MCP")),
        `${template.id}/${step.name} 缺少 MCP 事项`,
      );
      const pdf = (step.humanTasks ?? []).find((t) => t.target === "papers/*.pdf");
      assert.ok(pdf, `${template.id}/${step.name} 缺少付费全文事项`);
      assert.match(pdf.guidance, /项目根/);
    }
  }
});

test("检索与精读的开放获取只取正式版，预印本服务器的版本按来源级别决定（不再列「作者主页 preprint」）", () => {
  for (const template of PIPELINE_TEMPLATES) {
    for (const step of template.steps) {
      if (!step.skills.includes("lit-search") && !step.skills.includes("lit-notes")) continue;
      assert.doesNotMatch(step.brief, /作者主页 preprint/, `${template.id}/${step.name}`);
      assert.match(step.brief, /开放获取只下正式发表版或机构库里的录用稿/, `${template.id}/${step.name}`);
      assert.match(step.brief, /预印本版本只在标准允许预印本时下/, `${template.id}/${step.name}`);
    }
  }
});

// 2026-11-10 用户拍板：同步到文献库从精读挪到初稿（大纲后还会补文献；定稿的两份域稿要库里每篇恰好一条）
test("同步到文献库只在三套模板的初稿任务书里提，精读任务书不提", () => {
  const steps = PIPELINE_TEMPLATES.flatMap((t) => t.steps.map((s) => ({ t: t.id, s })));
  for (const name of ["draft", "paper-draft", "thesis-draft"]) {
    const hit = steps.find(({ s }) => s.workspaceName === name)!;
    assert.match(hit.s.brief, /由人点「同步到文献库」/, name);
  }
  for (const name of ["lit-notes", "lit-survey-gap"]) {
    for (const { t, s } of steps.filter(({ s }) => s.workspaceName === name)) {
      assert.doesNotMatch(s.brief, /同步到文献库/, `${t}/${name}`);
    }
  }
});

// 2026-10-23 HER 精读步：按简报把项目根 9 个 PDF 改了名，流程期间暂缓的资源登记全指向旧名
test("精读步不改 PDF 名、不写检索的清单：只读认 PDF（lit_records.py pdfs），不跑 write（2026-11-10）", () => {
  const step = PIPELINE_TEMPLATES.find((t) => t.id === "review")!.steps.find((s) => s.workspaceName === "lit-notes")!;
  assert.match(step.brief, /lit_records\.py pdfs/);
  assert.match(step.brief, /papers\/ 下的清单这一步只读/);
  assert.ok(!step.expectedArtifacts?.includes("papers/to-fetch.md"), "to-fetch.md 不是精读的产物");
  // 三套模板的精读步都不再叫 AI 更新 to-fetch.md、跑 write
  for (const t of PIPELINE_TEMPLATES) {
    for (const st of t.steps.filter((x) => (x.skills ?? []).includes("lit-notes"))) {
      assert.doesNotMatch(st.brief, /更新 to-fetch|lit_records\.py write --root|给 to-fetch\.md 对应行打/, `${t.id}/${st.name}`);
    }
  }
  const notesSkill = readFileSync("src-tauri/resources/skills/lit-notes/SKILL.md", "utf8");
  assert.match(notesSkill, /精读只读不改/);
  assert.doesNotMatch(notesSkill, /追加 `papers\/to-fetch\.md`/);
  assert.match(step.brief, /不改名、不移动/);
  assert.doesNotMatch(step.brief, /重命名|按第 1 步改名|PDF 改名/);
  for (const name of ["lit-notes", "lit-search"]) {
    const skill = readFileSync(`src-tauri/resources/skills/${name}/SKILL.md`, "utf8");
    assert.doesNotMatch(skill, /统一重命名|判定归属后重命名/, name);
  }
});
