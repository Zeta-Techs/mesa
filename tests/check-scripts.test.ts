import assert from "node:assert/strict";
import test from "node:test";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// 第二期核验脚本（2026-11-02）：数字追溯 num_check、统计自洽 stat_check、图重建 fig_check。
// 三档状态与 cite_check 同口径；共用 src-tauri/resources/mesa_checks.py。
const python = process.platform === "win32" ? "python" : "python3";
const skill = (name: string, file: string) => resolve(`src-tauri/resources/skills/${name}/scripts/${file}`);
// 沙箱内 ~/.matplotlib 只读不可写时，matplotlib 默认会为每个子进程新建随机临时目录并重扫系统全部字体（每次 ~30s）。
// 固定到可写的 /tmp/mesa-mpl-cache 并预拷已有 fontlist 缓存，子进程复用同一份字体索引（143s → ~1.5s）。
const mplCacheDir = join(tmpdir(), "mesa-mpl-cache");
try {
  mkdirSync(mplCacheDir, { recursive: true });
  const homeMpl = join(homedir(), ".matplotlib");
  if (existsSync(homeMpl)) {
    for (const name of readdirSync(homeMpl)) {
      if (name.startsWith("fontlist-") && name.endsWith(".json") && !existsSync(join(mplCacheDir, name))) {
        copyFileSync(join(homeMpl, name), join(mplCacheDir, name));
      }
    }
  }
} catch {
  // 忽略缓存预热异常，退回 matplotlib 默认行为
}
const pyEnv = { ...process.env, MPLCONFIGDIR: mplCacheDir };
const run = (script: string, args: string[], cwd: string) =>
  spawnSync(python, [script, ...args], { cwd, encoding: "utf8", timeout: 120_000, env: pyEnv });

interface Item {
  id: string;
  status: string;
  title: string;
  target?: { file: string; line?: number };
  evidence?: { detail?: string; quote?: string; interpreter?: string; unchecked?: string };
}
const items = (root: string, name: string): Item[] =>
  readFileSync(join(root, ".ccode/checks", name), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
const byId = (list: Item[], id: string) => list.find((i) => i.id === id);
const tmp = () => {
  const root = mkdtempSync(join(tmpdir(), "mesa-checks-"));
  mkdirSync(join(root, "manuscript"), { recursive: true });
  return root;
};

test("num_check：按显示位数比对、CSV 按行或按匹配取值、百分数换算；对不上拦下，没登记的交人", () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "results"));
    writeFileSync(join(root, "results/metrics.json"), JSON.stringify({ model: { auc: 0.4216, runs: [{ acc: 0.9133 }] } }));
    writeFileSync(join(root, "results/table.csv"), "group,mean\nA,1.234\nB,2.5\n");
    writeFileSync(
      join(root, "manuscript/draft.md"),
      "AUC 为 0.42，准确率 91.3%。\nA 组均值 1.23，B 组 2.50。\n另有 3.14 没登记。\n",
    );
    const numbers = [
      { id: "N1", location: "manuscript/draft.md:1", value: "0.42", source: "results/metrics.json", path: "model.auc" },
      { id: "N2", location: "manuscript/draft.md:1", value: "91.3%", source: "results/metrics.json", path: "model.runs[0].acc", scale: 100 },
      { id: "N3", location: "manuscript/draft.md:2", value: "1.23", source: "results/table.csv", match: { group: "A" }, column: "mean" },
      { id: "N4", location: "manuscript/draft.md:2", value: "2.60", source: "results/table.csv", row: 2, column: "mean" },
      { id: "N5", location: "manuscript/draft.md:2", value: "0.5", source: "results/missing.json", path: "x" },
      { id: "N6", location: "manuscript/draft.md:3", value: "1.23", source: "results/table.csv", row: 1, column: "mean" },
    ];
    writeFileSync(join(root, "manuscript/numbers.json"), JSON.stringify({ numbers }));
    const r = run(skill("research-writing", "num_check.py"), ["--root", root, "--coverage"], root);
    assert.equal(r.status, 1, r.stderr + r.stdout);
    const list = items(root, "num-check.jsonl");
    assert.equal(byId(list, "N-N1")?.status, "passed");
    assert.equal(byId(list, "N-N2")?.status, "passed");
    assert.equal(byId(list, "N-N3")?.status, "passed");
    const n4 = byId(list, "N-N4");
    assert.equal(n4?.status, "blocked");
    assert.equal(n4?.title, "正文写 2.60，结果文件是 2.50");
    assert.equal(byId(list, "N-N5")?.status, "blocked");
    // 数值对，但登记的那一行没有这个数：位置交人核
    assert.equal(byId(list, "N-N6")?.status, "needs_human");
    const cov = byId(list, "COV");
    assert.equal(cov?.status, "needs_human");
    assert.match(cov?.evidence?.detail ?? "", /3\.14/);
    assert.doesNotMatch(cov?.evidence?.detail ?? "", /0\.42/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("num_check：没有登记文件就拦下并退出 2", () => {
  const root = tmp();
  try {
    assert.equal(run(skill("research-writing", "num_check.py"), ["--root", root], root).status, 2);
    assert.equal(byId(items(root, "num-check.jsonl"), "NUMBERS")?.status, "blocked");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stat_check：重算 p 对得上的通过、对不上的拦下；单侧写明的交人；估计值不在区间里拦下", () => {
  const root = tmp();
  try {
    writeFileSync(
      join(root, "manuscript/results.md"),
      [
        "两组差异显著，t(28) = 2.20, p = .036。",
        "方差分析 F(1, 28) = 4.84, p < .05。",
        "错报的：t(28) = 2.20, p = .01。",
        "卡方 χ2(1, N = 100) = 3.84, p = .05；相关 r(28) = .38, p = .04。",
        "单侧检验 t(28) = 2.20, p = .018。",
        "效应 d = 0.80, 95% CI [0.10, 0.70]；OR = 1.5, 95% CI [1.1, 2.3]。",
      ].join("\n"),
    );
    const r = run(skill("stats-check", "stat_check.py"), ["--root", root], root);
    assert.equal(r.status, 1, r.stderr + r.stdout);
    const list = items(root, "stat-check.jsonl");
    const at = (line: number) => list.filter((i) => i.target?.line === line);
    assert.deepEqual(at(1).map((i) => i.status), ["passed"]);
    assert.deepEqual(at(2).map((i) => i.status), ["passed"]);
    assert.deepEqual(at(3).map((i) => i.status), ["blocked"]);
    assert.match(at(3)[0].evidence?.detail ?? "", /0\.036/);
    assert.deepEqual(at(4).map((i) => i.status).sort(), ["passed", "passed"]);
    assert.deepEqual(at(5).map((i) => i.status), ["needs_human"]);
    assert.deepEqual(at(6).map((i) => i.status), ["blocked", "passed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stat_check：认不出任何统计报告时交人一句，不报通过", () => {
  const root = tmp();
  try {
    writeFileSync(join(root, "manuscript/a.md"), "纯文字，没有统计。\n");
    assert.equal(run(skill("stats-check", "stat_check.py"), ["--root", root], root).status, 0);
    const list = items(root, "stat-check.jsonl");
    assert.deepEqual(list.map((i) => [i.id, i.status]), [["STAT-NONE", "needs_human"]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fig_check：确定性脚本逐字节一致通过、失败与漏出图拦下、稿件引用了没登记的交人", () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "figures"));
    writeFileSync(
      join(root, "figures/make.py"),
      "import sys\nname = sys.argv[1]\nif name == 'bad': raise SystemExit('boom')\nif name != 'skip':\n    open(f'figures/{name}.txt', 'w').write('data ' + name)\n",
    );
    writeFileSync(join(root, "figures/fig1.txt"), "data fig1");
    writeFileSync(join(root, "figures/fig2.txt"), "old content");
    writeFileSync(
      join(root, "figures/manifest.json"),
      JSON.stringify({
        figures: [
          { file: "figures/fig1.txt", script: "figures/make.py", args: ["fig1"] },
          { file: "figures/fig2.txt", script: "figures/make.py", args: ["fig2"] },
          { file: "figures/fig3.txt", script: "figures/make.py", args: ["bad"] },
          { file: "figures/fig4.txt", script: "figures/make.py", args: ["skip"] },
          { file: "figures/fig5.txt", script: "figures/nope.py" },
        ],
      }),
    );
    writeFileSync(join(root, "manuscript/draft.md"), "![一](../figures/fig1.txt)\n![示意](../figures/sketch.png)\n");
    const r = run(skill("figure-forge", "fig_check.py"), ["--root", root, "--coverage"], root);
    assert.equal(r.status, 1, r.stderr + r.stdout);
    const list = items(root, "fig-check.jsonl");
    assert.equal(byId(list, "FIG-figures/fig1.txt")?.status, "passed");
    assert.equal(byId(list, "FIG-figures/fig2.txt")?.status, "needs_human");
    assert.equal(byId(list, "FIG-figures/fig3.txt")?.status, "blocked");
    assert.match(byId(list, "FIG-figures/fig3.txt")?.evidence?.detail ?? "", /boom/);
    assert.equal(byId(list, "FIG-figures/fig4.txt")?.status, "blocked");
    assert.equal(byId(list, "FIG-figures/fig5.txt")?.status, "blocked");
    assert.equal(byId(list, "COV-figures/sketch.png")?.status, "needs_human");
    assert.equal(byId(list, "COV-figures/fig1.txt"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fig_check --coverage：图注含 [@key] 仍能识别图片路径，outputs 同源副本与拼图 JSON 不误报，配套文件跳过且去重", () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "figures/fig1"), { recursive: true });
    writeFileSync(join(root, "figures/fig1/fig1.svg"), "<svg/>");
    writeFileSync(join(root, "figures/fig1/fig1.png"), "PNG-FIG1-BYTES");
    writeFileSync(join(root, "figures/fig1.png"), "PNG-FIG1-BYTES");
    writeFileSync(join(root, "figures/fig4.png"), "PANEL-PNG");
    writeFileSync(
      join(root, "figures/fig4.json"),
      JSON.stringify({ width_cm: 17, panels: [{ letter: "a", source: "figures/src/a.png" }] }),
    );
    writeFileSync(
      join(root, "figures/manifest.json"),
      JSON.stringify({
        figures: [
          {
            file: "figures/fig1/fig1.svg",
            spec: "figures/fig1/figure.json",
            kind: "schematic",
            outputs: ["figures/fig1/fig1.png"],
          },
        ],
      }),
    );
    writeFileSync(join(root, "manuscript/style-sheet.md"), "![示例](../figures/helper-only.png)\n");
    writeFileSync(
      join(root, "manuscript/draft.md"),
      [
        "![**Figure 1.** Mechanism [@Zhang2024].](../figures/fig1.png)",
        "![**Figure 4.** Reprinted panels [@Li2023].](../figures/fig4.png)",
        "![**Figure 5.** Unregistered [@Wang2022].](../figures/unreg.png)",
        "![Again](../figures/unreg.png)",
      ].join("\n"),
    );
    const r = run(skill("figure-forge", "fig_check.py"), ["--root", root, "--coverage"], root);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const list = items(root, "fig-check.jsonl");
    const covs = list.filter((i) => i.id.startsWith("COV-"));
    assert.deepEqual(covs.map((i) => i.id), ["COV-figures/unreg.png"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stat_check / num_check：--files 指定 manuscript/ 之外的报告（数据处理的 analysis-report.md、学位论文 chapters/）", () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "chapters"));
    writeFileSync(join(root, "analysis-report.md"), "差异显著，t(28) = 2.20, p = .01。\n均值 3.14。\n");
    writeFileSync(join(root, "chapters/results.md"), "F(1, 28) = 4.84, p < .05。\n");
    const r = run(skill("stats-check", "stat_check.py"), ["--root", root, "--files", "analysis-report.md", "chapters/*.md"], root);
    assert.equal(r.status, 1, r.stderr + r.stdout);
    const list = items(root, "stat-check.jsonl");
    assert.deepEqual(list.map((i) => [i.target?.file, i.status]), [["analysis-report.md", "blocked"], ["chapters/results.md", "passed"]]);
    writeFileSync(join(root, "numbers.json"), JSON.stringify({ numbers: [] }));
    run(skill("research-writing", "num_check.py"), ["--root", root, "--numbers", "numbers.json", "--coverage", "--files", "analysis-report.md"], root);
    assert.match(byId(items(root, "num-check.jsonl"), "COV")?.evidence?.detail ?? "", /analysis-report\.md:2 3\.14/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const hasMatplotlib = spawnSync(python, ["-c", "import matplotlib"], { encoding: "utf8", env: pyEnv }).status === 0;

test("fig_lint：对数轴次刻度重叠直接提示 NullFormatter；tight_layout 贴边 1–2 px 不误拦，真出画布仍拦下", { skip: !hasMatplotlib }, () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "figures"));
    writeFileSync(
      join(root, "figures/plot.py"),
      [
        "import sys, matplotlib",
        "matplotlib.rcParams['svg.fonttype'] = 'none'",
        "import matplotlib.pyplot as plt",
        "from matplotlib.ticker import NullFormatter",
        "mode = sys.argv[1]",
        "fig, ax = plt.subplots(figsize=(89/25.4, 66/25.4), dpi=300)",
        "ax.plot([0.2, 1.5], [10, 100])",
        "ax.set_xscale('log')",
        "if mode != 'clash':",
        "    ax.xaxis.set_minor_formatter(NullFormatter())",
        "if mode == 'edge':",
        "    # 贴近画布底边约 1.5 px（< 2 pt 字框余量），不应判成文字出画布",
        "    fig.text(0.5, -0.0015, 'Current density', ha='center', va='bottom', fontsize=7)",
        "if mode == 'clip':",
        "    fig.text(0.5, -0.08, 'Clipped label', ha='center', va='top', fontsize=8)",
        "fig.savefig(f'figures/{mode}.svg')",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "figures/manifest.json"),
      JSON.stringify({
        figures: [
          { file: "figures/clash.svg", script: "figures/plot.py", args: ["clash"] },
          { file: "figures/edge.svg", script: "figures/plot.py", args: ["edge"] },
          { file: "figures/clip.svg", script: "figures/plot.py", args: ["clip"] },
        ],
      }),
    );
    const r = run(skill("figure-forge", "fig_lint.py"), ["--root", root], root);
    assert.equal(r.status, 1, r.stderr + r.stdout);
    const list = items(root, "fig-lint.jsonl");
    const clash = byId(list, "CLASH-figures/clash.svg");
    assert.equal(clash?.status, "blocked");
    assert.match(clash?.title ?? "", /NullFormatter/);
    assert.equal(byId(list, "OK-figures/edge.svg")?.status, "passed", `贴边微余量不应误杀：${JSON.stringify(list)}`);
    assert.equal(byId(list, "CLIP-figures/clip.svg")?.status, "blocked");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fig_lint：pathlib.Path 子目录路径不丢目录，同一张图多格式连存只出一条 GRAY 且目标指向原图文件", { skip: !hasMatplotlib }, () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "figures/sub"), { recursive: true });
    writeFileSync(
      join(root, "figures/make.py"),
      [
        "from pathlib import Path",
        "import matplotlib",
        "matplotlib.rcParams['svg.fonttype'] = 'none'",
        "matplotlib.rcParams['pdf.fonttype'] = 42",
        "import matplotlib.pyplot as plt",
        "fig, ax = plt.subplots(figsize=(89/25.4, 60/25.4), dpi=200)",
        "ax.plot([1, 2], [3, 4])",
        "out = Path('figures/sub')",
        "fig.savefig(out / 'p.png')",
        "fig.savefig(out / 'p.svg')",
        "fig.savefig(out / 'p.pdf')",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "figures/manifest.json"),
      JSON.stringify({ figures: [{ file: "figures/sub/p.svg", script: "figures/make.py" }] }),
    );
    const r = run(skill("figure-forge", "fig_lint.py"), ["--root", root], root);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const list = items(root, "fig-lint.jsonl");
    assert.equal(byId(list, "OK-figures/sub/p.svg")?.status, "passed", JSON.stringify(list));
    assert.equal(byId(list, "OK-p.svg"), undefined);
    const grays = list.filter((i) => i.id.startsWith("GRAY-"));
    assert.equal(grays.length, 1, JSON.stringify(grays));
    assert.equal(grays[0].id, "GRAY-figures/sub/p.svg");
    assert.equal(grays[0].target?.file, "figures/sub/p.svg");
    assert.match(grays[0].evidence?.detail ?? "", /\.ccode\/checks\/fig-lint\/.*-gray\.png/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fig_evidence：登记原始输入指纹/决策/面板分类、导出期刊 Source Data Excel 与 Mac Origin 包、自动汇总声明草稿", () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "data"), { recursive: true });
    mkdirSync(join(root, "figures"), { recursive: true });
    writeFileSync(join(root, "data/xanes_a.csv"), "Energy (eV),Intensity (a.u.)\n2470.0,0.12\n2472.5,1.04\n");
    writeFileSync(join(root, "data/xanes_b.csv"), "Time (h),Voltage (V)\n0,2.10\n10,1.95\n");
    writeFileSync(
      join(root, "figures/plot_fig5.py"),
      "open('figures/fig5.svg', 'w').write('<svg>v1</svg>')\n",
    );
    writeFileSync(join(root, "figures/fig5.svg"), "<svg>v1</svg>");
    writeFileSync(join(root, "figures/style-profile.json"), JSON.stringify({ data_plot: { frame: "full_box", tick_direction: "in" } }));

    // 1. 导出期刊 Source Data (.xlsx) + Mac Origin 导入包
    const sd = run(
      skill("figure-forge", "fig_evidence.py"),
      [
        "source-data", "--root", root, "--figure", "Figure 5",
        "--out", "figures/source-data/fig5-source-data.xlsx",
        "--panel", "Fig5a=data/xanes_a.csv",
        "--panel", "Fig5b=data/xanes_b.csv",
        "--origin-pack", "output/origin-pack/fig5",
      ],
      root,
    );
    assert.equal(sd.status, 0, sd.stderr + sd.stdout);
    assert.ok(existsSync(join(root, "figures/source-data/fig5-source-data.xlsx")));
    assert.ok(existsSync(join(root, "output/origin-pack/fig5/Fig5a.csv")));
    assert.ok(existsSync(join(root, "output/origin-pack/fig5/plot-params.json")));
    assert.ok(existsSync(join(root, "output/origin-pack/fig5/origin-import-guide.md")));
    // 验证 Origin CSV 带三行头（Long Name / Units / Comments）
    const originCsvLines = readFileSync(join(root, "output/origin-pack/fig5/Fig5a.csv"), "utf8").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
    assert.equal(originCsvLines[0], "Energy,Intensity");
    assert.equal(originCsvLines[1], "eV,a.u.");
    assert.equal(originCsvLines[2], "Fig5a,");
    // 验证 .xlsx 是合法 zip 且包含 README_Metadata、Fig5a、Fig5b 三个工作表
    const xlsxCheck = spawnSync(python, [
      "-c",
      "import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); wb=z.read('xl/workbook.xml').decode(); print(all(k in wb for k in ('README_Metadata','Fig5a','Fig5b')))",
      join(root, "figures/source-data/fig5-source-data.xlsx"),
    ], { encoding: "utf8" });
    assert.equal(xlsxCheck.status, 0, xlsxCheck.stderr);
    assert.equal(xlsxCheck.stdout.trim(), "True");

    // 2. 登记完整证据包到 figures/manifest.json
    const rec = run(
      skill("figure-forge", "fig_evidence.py"),
      [
        "record", "--root", root,
        "--file", "figures/fig5.svg",
        "--script", "figures/plot_fig5.py",
        "--title", "Figure 5",
        "--input", "data/xanes_a.csv::raw::Athena export",
        "--input", "data/xanes_b.csv::raw::cycling curve",
        "--param", "fit_range=[2468, 2480]",
        "--param", "normalization=edge_step",
        "--decision", "拟合区间|2468-2480 eV|避开边前噪声|作者",
        "--panel", "a:data:data/xanes_a.csv",
        "--panel", "b:photo:data/sem.tif:crop [0,0,500,500];global contrast",
        "--source-data", "figures/source-data/fig5-source-data.xlsx",
        "--ai-role", "plotting_script",
        "--ai-model", "claude-opus-4",
      ],
      root,
    );
    assert.equal(rec.status, 0, rec.stderr + rec.stdout);
    const manifest = JSON.parse(readFileSync(join(root, "figures/manifest.json"), "utf8"));
    const f5 = manifest.figures[0];
    assert.equal(f5.inputs.length, 2);
    assert.match(f5.inputs[0].sha256, /^[0-9a-f]{64}$/);
    assert.match(f5.output_hashes["figures/fig5.svg"], /^[0-9a-f]{64}$/);
    assert.deepEqual(f5.params.fit_range, [2468, 2480]);
    assert.equal(f5.decisions[0].topic, "拟合区间");
    assert.equal(f5.source_data, "figures/source-data/fig5-source-data.xlsx");

    // 3. 自动汇总声明与方法段草稿
    const dis = run(skill("figure-forge", "fig_evidence.py"), ["disclose", "--root", root, "--out", "submission/figure-disclosures.md"], root);
    assert.equal(dis.status, 0, dis.stderr + dis.stdout);
    const md = readFileSync(join(root, "submission/figure-disclosures.md"), "utf8");
    assert.match(md, /figures\/fig5\.svg/);
    assert.match(md, /无（0%）/);
    assert.match(md, /crop \[0,0,500,500\]/);
    assert.match(md, /claude-opus-4/);
    assert.match(md, /Source Data/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fig_check 证据包与防覆盖：人手改过的图绝不覆盖（--force-rebuild 才重跑），原始数据变更报警，实拍局部 AI 修图拦下", () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "data"), { recursive: true });
    mkdirSync(join(root, "figures"), { recursive: true });
    writeFileSync(join(root, "TASK.md"), "去向：投期刊（Nature Energy）\n");
    writeFileSync(join(root, "data/raw.csv"), "x,y\n1,2\n");
    writeFileSync(join(root, "figures/make.py"), "open('figures/fig1.svg', 'w').write('<svg>from-script</svg>')\n");
    writeFileSync(join(root, "figures/fig1.svg"), "<svg>from-script</svg>");
    writeFileSync(join(root, "figures/bad.svg"), "<svg>bad</svg>");

    // 先按脚本出图状态登记 output_hashes 与 inputs 指纹
    assert.equal(
      run(skill("figure-forge", "fig_evidence.py"), [
        "record", "--root", root, "--file", "figures/fig1.svg", "--script", "figures/make.py",
        "--input", "data/raw.csv", "--panel", "a:data:data/raw.csv",
      ], root).status,
      0,
    );

    // 模拟用户在 Illustrator 手工精修了 fig1.svg，且原始数据 raw.csv 也发生了改动
    writeFileSync(join(root, "figures/fig1.svg"), "<svg>human-polished</svg>");
    writeFileSync(join(root, "data/raw.csv"), "x,y\n1,999\n");

    // 另加一条违规实拍面板（含局部抹除）与未确认期刊政策的 AI 面板
    const m = JSON.parse(readFileSync(join(root, "figures/manifest.json"), "utf8"));
    m.figures.push({
      file: "figures/bad.svg",
      kind: "photo",
      panels: [
        { label: "a", category: "photo", edits: ["inpaint background dust"] },
        { label: "b", category: "ai_generated", ai_model: "gpt-image" },
      ],
    });
    writeFileSync(join(root, "figures/manifest.json"), JSON.stringify(m));

    const r1 = run(skill("figure-forge", "fig_check.py"), ["--root", root], root);
    assert.equal(r1.status, 1, r1.stderr + r1.stdout);
    // 关键：人手改过的 fig1.svg 必须完好保留，未被脚本覆盖！
    assert.equal(readFileSync(join(root, "figures/fig1.svg"), "utf8"), "<svg>human-polished</svg>");
    const list1 = items(root, "fig-check.jsonl");
    assert.equal(byId(list1, "EDITED-figures/fig1.svg")?.status, "needs_human");
    assert.equal(byId(list1, "INPUT-CHG-figures/fig1.svg")?.status, "needs_human");
    assert.equal(byId(list1, "PIXEL-PHOTO-figures/bad.svg-a")?.status, "blocked");
    assert.equal(byId(list1, "AI-POLICY-figures/bad.svg-b")?.status, "blocked");

    // 显式 --force-rebuild 才允许按脚本重跑覆盖
    run(skill("figure-forge", "fig_check.py"), ["--root", root, "--force-rebuild"], root);
    assert.equal(readFileSync(join(root, "figures/fig1.svg"), "utf8"), "<svg>from-script</svg>");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const hasPillow = spawnSync(python, ["-c", "import PIL"], { encoding: "utf8", env: pyEnv }).status === 0;

test("fig_integrity：稿件重复引用、逐字节重复、翻转/裁切复用均标待人工核对，同图 manifest 衍生副本不误报", () => {
  const root = tmp();
  try {
    mkdirSync(join(root, "figures/fig1"), { recursive: true });
    // 1. manifest 登记的同源衍生副本（fig1/fig1.png 与 fig1.png 同字节），不应误报
    writeFileSync(join(root, "figures/fig1/fig1.png"), "IDENTICAL-SIBLING-BYTES");
    writeFileSync(join(root, "figures/fig1.png"), "IDENTICAL-SIBLING-BYTES");
    // 2. 非同源的逐字节重复图（误插）
    writeFileSync(join(root, "figures/dup_a.png"), "EXACT-DUP-DATA-12345");
    writeFileSync(join(root, "figures/dup_b.png"), "EXACT-DUP-DATA-12345");
    writeFileSync(
      join(root, "figures/manifest.json"),
      JSON.stringify({
        figures: [{ file: "figures/fig1/fig1.svg", kind: "schematic", outputs: ["figures/fig1/fig1.png", "figures/fig1.png"] }],
      }),
    );
    writeFileSync(join(root, "manuscript/draft.md"), "![a](../figures/fig1.png)\n![b](../figures/fig1.png)\n");

    if (hasPillow) {
      // 生成带复杂纹理的显微模拟图、其水平翻转复用版，以及含象限裁剪复用的多联图
      const mk = spawnSync(python, [
        "-c",
        [
          "import sys, random; from PIL import Image, ImageDraw",
          "root = sys.argv[1]",
          "rng = random.Random(42)",
          "def make_tex(seed):",
          "    r = random.Random(seed)",
          "    im = Image.new('L', (200, 200), 120)",
          "    d = ImageDraw.Draw(im)",
          "    for _ in range(90):",
          "        x0, y0 = r.randint(0, 170), r.randint(0, 170)",
          "        d.ellipse([x0, y0, x0+r.randint(8,36), y0+r.randint(8,36)], fill=r.randint(10,245))",
          "    return im",
          "im1 = make_tex(7)",
          "im1.save(f'{root}/figures/sem_orig.png')",
          "im1.transpose(Image.Transpose.FLIP_LEFT_RIGHT).save(f'{root}/figures/sem_flip.png')",
          "im_big = Image.new('L', (400, 400), 230)",
          "im_big.paste(im1, (0, 0))",
          "im_big.paste(make_tex(99), (200, 0))",
          "im_big.paste(make_tex(101), (0, 200))",
          "im_big.paste(make_tex(102), (200, 200))",
          "im_big.save(f'{root}/figures/panel_crop_reuse.png')",
          "# 把占位文本 png 也写成真实不同小图，避免 Pillow 报损坏",
          "make_tex(11).save(f'{root}/figures/fig1/fig1.png')",
          "import shutil; shutil.copyfile(f'{root}/figures/fig1/fig1.png', f'{root}/figures/fig1.png')",
          "make_tex(22).save(f'{root}/figures/dup_a.png')",
          "shutil.copyfile(f'{root}/figures/dup_a.png', f'{root}/figures/dup_b.png')",
        ].join("\n"),
        root,
      ], { encoding: "utf8" });
      assert.equal(mk.status, 0, mk.stderr);
    }

    const r = run(skill("figure-forge", "fig_integrity.py"), ["--root", root], root);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const list = items(root, "fig-integrity.jsonl");
    assert.ok(list.some((i) => i.id === "MS-DUP-figures/fig1.png" && i.status === "needs_human"), JSON.stringify(list));
    assert.ok(list.some((i) => i.id.startsWith("EXACT-DUP-") && i.title.includes("dup_a.png") && i.title.includes("dup_b.png")), JSON.stringify(list));
    // manifest 同源副本 fig1/fig1.png 与 fig1.png 绝不能误报重复
    assert.ok(!list.some((i) => i.title.includes("fig1/fig1.png") && i.title.includes("figures/fig1.png")), JSON.stringify(list));
    if (hasPillow) {
      assert.ok(list.some((i) => i.id.startsWith("SIM-FULL-") && i.title.includes("sem_flip.png")), JSON.stringify(list));
      assert.ok(list.some((i) => i.id.startsWith("SIM-CROP-") && i.title.includes("panel_crop_reuse.png")), JSON.stringify(list));
      assert.match(list[0]?.evidence?.interpreter ?? "", /Python 3\.\d+\.\d+.*Pillow/, "输出项必须记录实际解释器与 Pillow 版本");

      // R05 V05A：强制走 Python 3.8/3.9 最低支持版本的兼容 popcount 路径重跑同一样本集，分类结论与距离必须完全一致
      const rCompat = run(skill("figure-forge", "fig_integrity.py"), ["--root", root, "--compat-popcount"], root);
      assert.equal(rCompat.status, 0, rCompat.stderr + rCompat.stdout);
      const compatList = items(root, "fig-integrity.jsonl");
      assert.deepEqual(
        compatList.map((i) => ({ id: i.id, status: i.status, title: i.title })),
        list.map((i) => ({ id: i.id, status: i.status, title: i.title })),
        "Python 3.8+ 兼容哈希距离路径与当前解释器默认路径必须在同一图片样本集给出一致分类结论",
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R05 V05B：fig_integrity 缺 Pillow 或解释器低于 Python 3.8 时明确标记未核查与修复路径，绝不显示无重复通过", () => {
  const root = tmp();
  const fakeSite = mkdtempSync(join(tmpdir(), "mesa-nopil-"));
  try {
    mkdirSync(join(root, "figures"), { recursive: true });
    // 两张完全不重复的位图占位（若误判为清洁通过会出 INTEGRITY-CLEAN passed）
    writeFileSync(join(root, "figures/unique_a.png"), "UNIQUE-IMAGE-BYTES-AAA");
    writeFileSync(join(root, "figures/unique_b.png"), "UNIQUE-IMAGE-BYTES-BBB");

    // 1. 通过 PYTHONPATH 注入 PIL 阻断桩，模拟科研 Python 环境未安装 Pillow
    writeFileSync(join(fakeSite, "PIL.py"), "raise ImportError(\"No module named 'PIL'\")\n");
    const envNoPil = {
      ...pyEnv,
      PYTHONPATH: process.env.PYTHONPATH ? `${fakeSite}${process.platform === "win32" ? ";" : ":"}${process.env.PYTHONPATH}` : fakeSite,
    };
    const rNoPil = spawnSync(
      python,
      [skill("figure-forge", "fig_integrity.py"), "--root", root],
      { cwd: root, encoding: "utf8", timeout: 30_000, env: envNoPil },
    );
    assert.equal(rNoPil.status, 0, rNoPil.stderr + rNoPil.stdout);
    const noPilItems = items(root, "fig-integrity.jsonl");
    assert.equal(
      noPilItems.some((i) => i.status === "passed" || i.id === "INTEGRITY-CLEAN" || i.title.includes("未检出")),
      false,
      "缺少 Pillow 时绝不能显示无重复或 passed",
    );
    const nopil = byId(noPilItems, "INTEGRITY-NOPIL");
    assert.equal(nopil?.status, "needs_human");
    assert.match(nopil?.title ?? "", /^未核查：.*缺少 Pillow/);
    assert.match(nopil?.evidence?.detail ?? "", /pip install Pillow/);
    assert.match(nopil?.evidence?.interpreter ?? "", /Python 3\.\d+.*Pillow 未安装/);
    assert.match(nopil?.evidence?.unchecked ?? "", /perceptual_dhash/);

    // 2. 模拟低于最低支持版本（Python 3.7）的解释器：明确标未核查 + 修复路径，不报无重复也不误报图片损坏
    const rOldPy = run(
      skill("figure-forge", "fig_integrity.py"),
      ["--root", root, "--assume-python-version", "3.7"],
      root,
    );
    assert.equal(rOldPy.status, 0, rOldPy.stderr + rOldPy.stdout);
    const oldPyItems = items(root, "fig-integrity.jsonl");
    assert.equal(oldPyItems.length, 1);
    assert.equal(oldPyItems[0]?.id, "INTEGRITY-UNSUPPORTED-PYTHON");
    assert.equal(oldPyItems[0]?.status, "needs_human");
    assert.match(oldPyItems[0]?.title ?? "", /^未核查：.*Python 3\.7 低于最低支持版本 3\.8/);
    assert.match(oldPyItems[0]?.evidence?.detail ?? "", /设置 → 环境与依赖/);
    assert.match(oldPyItems[0]?.evidence?.interpreter ?? "", /Python 3\.7/);
  } finally {
    rmSync(fakeSite, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
