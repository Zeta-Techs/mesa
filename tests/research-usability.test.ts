import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { PIPELINE_TEMPLATES, settingsForTemplateApply, pipelineStepsForTemplate } from "../src/pipeline-presets.ts";
import { renderTaskMd } from "../src/task-md.ts";

const find = (id: string) => PIPELINE_TEMPLATES.find((t) => t.id === id)!;
const md = (id: string) => find(id).steps.map((s) => renderTaskMd(s, {
  resources: [], steps: find(id).steps, artifactDir: "artifacts", settings: settingsForTemplateApply(find(id)), rulesOwned: true,
}, "/pilot/project"));

test("任务书减重不靠删阶段/门禁：共用摘要一次，格式适配不重复终审", () => {
  // 上限含按步骤派生的停工清单（拍板/先报再问/样张）。
  // 上限含论文大纲、结论条目、章节状态和先报告后改稿。再涨要说明加了什么合同。
  // 这三个上限原先就已过时（HEAD 上 review 21798/21200、论文 32338/31900、学位 29899/29400 全超），
  // 本轮涨的是 review +853、论文两模板各 +131，全是新加的合同：
  //   · 图件：figures/README.md 升为必须产物，正文新增 machine:not-contains:manuscript/draft.md::待绘制，
  //     挡住「先写待绘制、回头再补图」——占位符一旦进正文就没人回头补。
  //   · 交棒：notes/handoff.md 升为必须产物并挂写作约束门禁，outline 接它作输入；
  //     同时挪掉「核心篇名单」那个人工确认门（净减一道停工）。
  //   · 缩写：lit-search 的刊名缩写从 NLM ISSN 查询改成 ISO 4 规则自算，不必联网。
  // 上限取整到百位，比当前文本高一点的余量，留给下一轮微量改字——真加合同仍须回来写明。
  // 本轮 review 再 +343（实测 22994）：引用样式的交接改成「按流程线选定、结果写 submission/
  // target-journal.md」，各渲染步简报都写明了选定处；润色步那句同步改成读已定期刊。
  // 紧接一轮再 +411（实测 23405）：润色步新增 5b——agent 按 [待核实] 与「疑似编造/元数据存疑」
  // 列全 manuscript/verification-decisions.md（裁决栏留空，不得代填），并升为预期产物；
  // 人工事项「逐条裁决」改带落点、走 decisions_cleared 判定，未裁决拦住定稿。
  // 又一轮（review 实测 23447、论文 32484、学位 30103）：三套定稿步的「更换引用样式」
  // 换成「确认引用样式」——带落点 manuscript/citation-confirmed.md（确认绑定当时 csl 版本，
  // csl 一变确认失效）并补上核实项说明，比原来的空 guidance 长。
  // 上限取 23550 / 32550 / 30150，仍在下一轮微量改字的余量内。
  // 2026-09-29：审查决定改成步骤上点，REVIEW_FIRST 写明「决定：」行。学位模板实测 30305，上限提到 30450。
  // 同日：初稿增加正文字体确认。综述 23659、论文 32841、学位 30518，上限提到 23800 / 33000 / 30700。
  // 2026-09-30：初稿字体改到开工时问，并列入 typeface.md / reference.docx；润色步不再必交 target-journal.md。
  // 同日：论文/学位论文定稿步改成与综述同一句「沿用编号不写 target-journal.md」，并写明沿用 typeface.md。
  // 实测 review 24378、论文 33079、学位 30881。上限取整到百位，留一点改字余量。
  // 2026-10-10：三模板检索步加「标准档发现不空转」（LIT_SEARCH_NO_WASTE：只 OpenAlex 一条主检索式、
  // 429 记缺口不重试、缩写与 RIS 只做一次）＋开放获取 3 次 403 停手；to-fetch 题录改用 Crossref 标题
  // （上下标收成 Unicode、不用 OpenAlex display_name 覆盖）；精读步新增「按已对上 DOI 的 PDF 首页/摘要页
  // 校正 references.bib 的标题与摘要」条款（三模板同一句）。实测 review 24948、论文 33979、学位 31784，
  // 上限提到 25100 / 34200 / 32000。
  // 2026-10-13：双台账拍板——三条检索链各加「积累进料」句（handoff-lit-intake.md/reading-list.md
  // 统一去重并入、不回写不清空）＋「开工时清单存量条目=进料口」句。实测 review 25365、论文 34310、
  // 学位 32115，上限提到 25700 / 34700 / 32500。
  // 2026-10-17 审查修复：精读步写明「排除篇不建索引行」「notes/excerpts.md 摘录并进笔记」（三模板同一句）；
  // 综述初稿先读 handoff「写作约束」；引用样式统一由流程线选（不再「开工先问」）；Word 模板改由
  // YAML 的 format.docx 承载的说明句。实测 review 25933、论文 34591、学位 32543，
  // 上限提到 26100 / 34800 / 32700。
  // 2026-10-22 检索步复查：产物目录段加「要提交的脚本放 scripts/」一句（每步都有产物目录段，六模板同涨）；
  // 检索/精读两步加开放获取版本规则（不收预印本时预印本服务器上的版本不下）。实测 review 26605、论文 35543、
  // 数据 12174、学位 33495、投稿 8713、LaTeX 13303，上限取整到百位留余量。
  // 同日再加一句：决策暂停策略带人工请求文件的用法（只放没答的、答完删、不提交；每步一句，六模板同涨）。
  // 实测 review 26621、论文 36303、数据 12734、学位 34257、投稿 8993、LaTeX 13863。
  // 2026-10-23 检索链加「人导入的每条进 included.json、Agent 不排除」一句（三模板同涨）。实测 review 26884、论文 36437、学位 34391。
  // 同日再改：综述拼图按论点取子图（笔记可引用图细到子图、大纲用图计划逐块列、初稿裁子图流程）。实测 review 27082、论文 36466、学位 34420。
  // 2026-10-24 初稿步加拼图块数按可读性、每块记来源生成 figures/sources.md 两句。实测 review 27303。
  // 同日再加：综述定稿步写换原图与转载许可清单一条。实测 review 27799。
  // 同日再加：综述定稿步写投稿声明空白模板一条（作者、基金、利益冲突、AI 使用声明由人填）。实测 review 28194。
  // 同日再改：先报后改的停点写明「去流程线那一行点、不手改文件、不留空决定行」（各定稿步同涨）。实测 review 28272、论文 36544、学位 34498、投稿 9071、LaTeX 13941，未超上限。
  // 同日再加：待核实清单每行多一栏「建议」（人点修改时预填）。实测 review 28296。
  // 同日再加：投稿声明模板加 Authors 一节、模型名说不准不硬写。实测 review 28353。
  // 同日按 HER 一轮推到其他模板：论文、学位论文定稿加待核实清单（共用一条款），投稿前清单 / 投稿材料清单分节写并带 AI 使用声明。
  // 实测 review 28353、论文 37076、学位 34943、投稿 9148。
  // 2026-10-25 合并 Windows 分支：macOS / Linux 读 PDF 的步骤单列「读 PDF」一节（报 pdftoppm 时改用 PyMuPDF；
  // 本测试按非 Windows 渲染）。综述三步、论文与学位各一步带。实测 review 28860、论文 37245、学位 35112。
  // 2026-11-02 核验接入：待核实清单收进 bib-check 核验脚本拦下的条目；AI 使用声明以 .ccode/ai-usage.md（Mesa 统计）为准
  // （综述、论文、投稿三处投稿声明同涨）。实测 review 29024、论文 37409、学位 35205、投稿 9219。任务书瘦身另起，见 design-research-moat §4.4。
  // 同日对照综述补全论文模板：精读全量读不等核心篇名单、交棒 handoff；结果分析交 results.json 与图登记；初稿禁「待绘制」并登记
  // numbers.json；定稿收尾复核引用与数字。实测 review 29063（定稿产物多列 evidence.json）、论文 38595。
  // 同日投稿补齐：格式适配点名核 formatted.md、上游待裁决阻塞、沿用字体与 Word 模板；投稿前自审改成三级 + R 编号走流程线决定；
  // 上游许可与声明待办汇总进清单。实测投稿（首投）9918。
  // 同日数据处理报告渲 Word / PDF（根目录稿件 --output-dir output）。
  // 同日 P2：论文定稿先修退回项；LaTeX 骨架导言区加 ActualText、写作步读 handoff、定稿可换引用样式。实测论文 38662、latex 15263。
  // 同日学位论文补齐：精读全量读与交棒；结果章交 results.json、图登记与 stat_check，结论条目要人认可；初稿禁「待绘制」并做数字追溯、模板落点
  // manuscript/template/；定稿收尾复核引用 / 统计 / 数字，写学位论文声明模板（原创性、授权、AI 使用说明）。实测 thesis 37389。
  // 同日数据处理补齐：清洗 [待确认] 规则走逐条裁决；EDA 交 summary-stats.json、结论条目要人认可；报告做数字追溯、统计核验与 [待验证] 逐条裁决。实测 data 14898。
  // 同日 LaTeX 补齐：写作步不再手写 bib 条目、不放「待绘制」占位；定稿加 xelatex 文本层抽检、逐条裁决清单（% TODO 待核实）与投稿声明模板。实测 latex 15064。
  // 2026-11-02 人工请求改固定字段（design-attention-dispatch §4.1）：决策暂停策略里的格式说明与七类必问清单每步约多 190 字。
  // 实测 review 29731、论文 39722、数据 15699、学位 38445、投稿 10182、LaTeX 15795。
  // 2026-11-03 收尾节加一句「提交因权限或没配 git 署名失败时别重试」（Codex 沙箱写不到主仓 .git，agent 反复试后报失败），每步约 45 字。
  // 实测 review 30001、论文 40154、数据 15915、学位 38877、投稿 10290、LaTeX 16011。
  // 2026-11-04：数据登记一步加「同步写 data/datasets.json（id、name、path）」——清洗按数据集分几路靠它，data-processing 实测 16040，上限 16100。
  // 2026-11-05 综述回路一期：大纲每节可写一行表计划、初稿按表计划出对照表（两句，已压到最短）。实测 review 30161。
  // 同日综述回路三期：检索标 kind / core、精读第一轮只读综述 + 核心篇并写 angles.md、大纲一问一答六问 + 覆盖检查（取代「先报候选再融合」）。实测 review 31377。
  // 同日用户拍板改：精读第一轮综述精读 + 研究论文全部速读进 notes/skim.md（取代「只读综述 + 核心篇」），大纲覆盖检查按速读表点名补读。实测 review 31596。
  // 2026-11-06 流程贯通推到全部模板：有上游输入的步骤在「本步骤输入」末尾加一句——发现上游产物有问题不改上游交的文件，写进报告、
  // 提醒人点「退回上一步补料 / 修改…」（约 95 字 × 有输入的步数）；综述大纲简报不再叫人先保存再退回。
  // 实测 review 32068、论文 40359、数据 16050、学位 39072、投稿 10472、LaTeX 16375。
  // 2026-11-07 科研流程补全①：三套初稿加「先写写作规范、按章节顺序写、每节记要点、引言结论最后写」一句；综述大纲另交 sections.json 与写作规范初版，
  // 综述初稿声明分路（各路 own / 收尾统稿）。实测 review 32588、论文 40557、学位 39270。
  // 同日科研流程补全③：三套精读加文献数据抽取表一句（项目规则定列、末两列固定出处与页码，没定列先问），分路各写本路抽取表、收尾合并；
  // 综述大纲表计划与初稿对照表先从抽取表取数。实测 review 33113、论文 40975、学位 39768。
  // 同日科研流程补全⑥：综述定稿与投稿材料加图形摘要一句、格式适配选刊写清比较维度并经人工请求问、数据处理报告分探索 / 确证、
  // 学位论文研究方法 / 实验 / 结果章支持几项研究分组。实测 review 33258、论文 41007、数据 16148、学位 39960、投稿 10682。
  // 2026-11-08 外部资料只当资料：每步任务书固定加「## 外部资料」一节（约 200 字 × 步数，六模板同涨；project-context.ts EXTERNAL_MATERIAL_RULE），
  // 网页 / 摘要 / PDF 里夹着的写给 AI 的话不照办。实测 review 34048、论文 42271、数据 16780、学位 41224、投稿 10998、LaTeX 17007。
  // 2026-11-10 HER 精读：抽取表「已定方向写了列就照用、不再问」（三模板精读步）＋人工请求规则加「要人动手的事不写人工请求、选项只能是决定」（每步一句，六模板同涨）。
  // 实测 review 34348、论文 42725、数据 16972、学位 41676、投稿 11094、LaTeX 17199。
  // 同日「本机 Python」一节各平台都给（原先只 Windows）：跑 Python 用 MESA_PYTHON（Codex 经登录 shell，path_helper 让裸 python3 落到系统自带），每步约 100 字。
  // 实测 review 34953、论文 43731、数据 17480、学位 42682、投稿 11348、LaTeX 17707。
  // 同日精读交棒只留现行约束：三模板精读步的 handoff 说明加一句「条件变了就改或删那条，不记改动经过」，约 55 字。
  // 实测 review 35011、论文 43909、数据 17489、学位 42862、投稿 11354、LaTeX 17719。
  // 2026-11-11 人工请求规则加「只经这份文件问，不另用 CLI 自带的提问工具问人」（每步一句，六模板同涨）。
  // 实测 review 35141、论文 44117、数据 17593、学位 43070、投稿 11406、LaTeX 17823。
  // 2026-11-12 HER 初稿：人工请求规则加「每条都得要人选，不用回答的记录写进本步报告」（每步一句，六模板同涨）。
  // 实测 review 35328、论文 44285、数据 17678、学位 43238、投稿 11448、LaTeX 17907。
  // 同日综述拼图只取研究论文的子图：大纲简报加「综述里的图不拼、借思路写自绘」、初稿简报加「自绘按 schematic-forge 画」与完成标准一句，
  // 初稿挂可选技能 schematic-forge（技能清单一行）。只涨英文综述：实测 review 35564。
  // 2026-11-14 综述跨文献数据重绘综合图：大纲简报加「重绘 图N = 数据源 notes/extraction.md」、初稿简报加「重绘按 figure-forge 用脚本画并出配对 .csv」与完成标准一句，
  // 初稿挂可选技能 figure-forge（技能清单一行）。只涨英文综述：实测 review 35972。
  // 2026-11-16 英文综述前三步卡点与全流程衔接：工作区步骤加「不直接改 .ccode/project.toml」防呆句（六模板同涨）；
  // 综述检索加预填已定方向与确定性 bibKey、精读速读表加代表图/表与抽取表说明、大纲加预填定框架记录 + 第 5 问暂定拟引用 + 补读限有全文 + 停工门识别。
  // 实测 review 37056、论文 45005、数据 18015、学位 43945、投稿 11631、LaTeX 18228。
  // 2026-11-22：全模板收尾新增 `.ccode/next-actions.json` 导航卡合同（每步约 +460 字，六模板同涨）；
  // 精读步补仅题录综述不建占位笔记、Zotero/项目根 PDF 题录核对与 SI 排除口径；检索/精读步「本机 Python」加 `$MESA_LIT_RECORDS` 脚本路径一行。
  // 实测 review 41043、论文 49987、数据 20299、学位 48927、投稿 12773、LaTeX 20512。
  // 2026-11-23：初稿跨平台宋体映射明文化、综述初稿加可选技能 blender-research 与交稿自检、
  // 补齐 figures/README.md 预览图嵌入、style-sheet 同步覆盖、内部策划词隔离、定稿清理非核心仅摘要出口及 TOC 明示文件名。
  // 实测 review 42522、论文 50737。
  // 2026-12-02 P1b（§7.6）：收尾增加一行精简交差三段与接单复述要求（每步 +41 字，六模板同涨）。
  const before: Record<string, number> = { review: 43000, "research-paper": 51400, "data-processing": 21100, thesis: 50300, "submission-rebuttal": 13500, "latex-paper": 21300 };
  for (const t of PIPELINE_TEMPLATES) {
    const tasks = md(t.id);
    const total = tasks.reduce((n, s) => n+s.length, 0);
    assert.ok(total < before[t.id], `${t.id} ${total}`);
    for (const task of tasks) {
      assert.equal(task.split("验收摘要放在本步主要报告开头").length-1, 1);
      for (const text of ["关键证据/复现入口", "尚未验证", "影响结论的未决问题", "需要人决定", "未经重验不得复用旧结论"]) assert.ok(task.includes(text), text);
    }
    assert.ok(!t.projectRules?.some((line) => line.includes("质量状态")), "共用摘要不在项目规则重复");
  }
  const format = find("submission-rebuttal").steps[0];
  assert.doesNotMatch(format.brief, /G5 投稿就绪/);
  assert.match(format.brief, /交下一步投稿材料统一关闭/);
  assert.match(find("submission-rebuttal").steps[1].brief, /G5 投稿就绪/);
  assert.match(pipelineStepsForTemplate(find("submission-rebuttal"), "revision", 2)[0].brief, /G5 投稿就绪/);
});

test("没选引用样式仍渲，不定期刊不交空的目标期刊文件", () => {
  for (const id of ["review", "research-paper", "thesis"]) {
    const t = find(id);
    const draft = t.steps.find((s) =>
      (s.expectedArtifacts ?? []).some((p) => p === "manuscript/typeface.md"),
    )!;
    assert.ok(draft, `${id} 初稿要登记 typeface.md`);
    assert.ok(
      (draft.expectedArtifacts ?? []).includes("manuscript/reference.docx"),
      `${id} 初稿要登记 reference.docx`,
    );
    const final = t.steps.find((s) =>
      ["polish", "research-paper-polish", "thesis-final"].includes(s.workspaceName ?? ""),
    )!;
    assert.match(final.brief, /沿用编号就不要写这份文件/);
    assert.match(final.brief, /不因没选样式停渲|不因没有 citation-style\.md 停渲/);
    assert.match(final.brief, /manuscript\/typeface\.md/);
    assert.ok((final.inputs ?? []).includes("manuscript/typeface.md"), `${id} 定稿要读 typeface.md`);
    assert.ok((final.inputs ?? []).includes("manuscript/reference.docx"));
    assert.ok(
      !(final.expectedArtifacts ?? []).includes("submission/target-journal.md"),
      `${id} 定稿不把目标期刊当必交`,
    );
    assert.doesNotMatch(final.brief, /没有就问刊名/);
  }
  const journal = find("submission-rebuttal").steps[0];
  assert.ok((journal.expectedArtifacts ?? []).includes("submission/target-journal.md"));
  const skill = readFileSync("src-tauri/resources/skills/quarto-render/SKILL.md", "utf8");
  assert.match(skill, /不因没选样式/);
  assert.match(skill, /不要先用默认字体渲完再重渲/);
  assert.doesNotMatch(skill, /然后重渲/);
});

test("人看决策摘要而非凭空保证；实际复现入口进入产物和下游输入", () => {
  for (const id of ["research-paper", "thesis"]) {
    const t = find(id);
    const run = t.steps.find((s) => s.expectedArtifacts.includes("results/run-manifest.json"))!;
    assert.ok(run.expectedArtifacts.includes("experiments/reproduce.py"));
    const analysis = t.steps.find((s) => s.inputs?.includes("results/run-manifest.json"))!;
    assert.ok(analysis.inputs?.includes("experiments/reproduce.py"));
    const tasks = md(id).join("\n");
    for (const token of ["决策摘要（先看方案", "可行方案", "代价/不确定性", "推荐不是批准", "--input/--output", "失败非零退出"]) assert.ok(tasks.includes(token), token);
  }
  const data = find("data-processing").steps.find((s) => s.workspaceName === "data-eda")!;
  assert.ok(data.expectedArtifacts.includes("analysis/reproduce.py"));
  for (const name of ["review-writing", "review-framework"]) {
    const text = readFileSync(`src-tauri/resources/skills/${name}/SKILL.md`, "utf8");
    assert.doesNotMatch(text, /每节要点（3-6 条）|每个主题组至少一处批判|批判词缺位|\*\*2-3 篇/);
  }
});

test("离线故障试跑与交付入口实际运行：拒绝缺证据/漂移/错数/覆盖原目录", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesa-usability-pilot-"));
  const sources = join(dir, "sources"); mkdirSync(sources);
  // Test fixtures are explicitly synthetic; real full-text trial is a separate recorded run.
  for (const name of ["cawley2010-fulltext.txt", "varma2006-fulltext.txt"]) writeFileSync(join(sources, name), "OFFLINE TEST FIXTURE, NOT PAPER CONTENT.\n".repeat(40));
  const python = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const output = join(dir, "pilot");
  const run = (args: string[]) => spawnSync(python, ["scripts/research-pilot.py", ...args], { encoding: "utf8", timeout: 60000 });
  try {
    const made = run(["create", "--sources", sources, "--literature", "tests/fixtures/research-pilot/literature.json", "--output", output]);
    assert.equal(made.status, 0, made.stderr || String(made.error));
    const results = JSON.parse(readFileSync(join(output, "pilot-results.json"), "utf8"));
    assert.equal(results.computationalRuns, 36);
    assert.equal(results.humanApproval, false);
    assert.equal(results.faults.length, 8);
    assert.ok(results.faults.every((x: {blocked:boolean}) => x.blocked));
    const rebuilt = join(dir, "rebuilt");
    const call = run(["reproduce", "--input", join(output, "computational"), "--output", rebuilt]);
    assert.equal(call.status, 0, call.stderr);
    assert.equal(readFileSync(join(rebuilt, "analysis/results-table.md"), "utf8"), readFileSync(join(output, "computational/analysis/results-table.md"), "utf8"));
    const overwrite = run(["reproduce", "--input", join(output, "computational"), "--output", rebuilt]);
    assert.notEqual(overwrite.status, 0);
    const nested = join(output, "computational", "unsafe-output");
    assert.notEqual(run(["reproduce", "--input", join(output, "computational"), "--output", nested]).status, 0);
    assert.equal(existsSync(nested), false);
    for (const [kind, name] of [["literature", "wrong-key"], ["computational", "data-drift"], ["computational", "missing-run"]]) {
      const failedOutput = join(dir, `blocked-${name}`);
      const failed = run(["reproduce", "--input", join(output, `${kind}-checks`, "faults", name), "--output", failedOutput]);
      assert.equal(failed.status, 2, failed.stderr);
      assert.equal(existsSync(failedOutput), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
