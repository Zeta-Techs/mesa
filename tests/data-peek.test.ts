import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDataPeekPrompt,
  formatDataSize,
  isDataPeekPath,
  isMissingDepDataPeekError,
} from "../src/data-peek.ts";

// 与 Mesa 调脚本时一致（process.rs agent_python_io_env）：英文 Windows 管道默认 cp1252，打印中文会 UnicodeEncodeError
const PY_ENV = { ...process.env, PYTHONIOENCODING: "utf-8" };

test("支持只读探查的文件扩展名、体积格式化与缺失依赖识别", () => {
  assert.equal(isDataPeekPath("/data/exp.csv"), true);
  assert.equal(isDataPeekPath("/data/table.XLSX"), true);
  assert.equal(isDataPeekPath("/data/metrics.parquet"), true);
  assert.equal(isDataPeekPath("/data/events.jsonl"), true);
  assert.equal(isDataPeekPath("/data/lab.sqlite"), true);
  assert.equal(isDataPeekPath("/data/lab.db"), true);
  assert.equal(isDataPeekPath("/data/paper.pdf"), false);
  assert.equal(isDataPeekPath(null), false);

  assert.equal(formatDataSize(512), "512 B");
  assert.equal(formatDataSize(2048), "2.0 KB");
  assert.equal(formatDataSize(3 * 1024 * 1024), "3.0 MB");

  assert.equal(isMissingDepDataPeekError("读取 Parquet 文件需要 pyarrow 或 duckdb"), true);
  assert.equal(isMissingDepDataPeekError("数据探查超过 30 秒"), false);
});

test("构造只读数据探查提示词：包含字段画像表、警告、多表信息与样例行", () => {
  const prompt = buildDataPeekPrompt({
    inputPath: "/Users/alice/data/trials.xlsx",
    format: "excel",
    sizeBytes: 4_500_000,
    encoding: "binary",
    sheets: ["Summary", "RawData"],
    activeSheet: "Summary",
    totalRows: 120_000,
    scannedRows: 50_000,
    rowsTruncated: true,
    totalCols: 3,
    columns: [
      {
        name: "group",
        inferredType: "string",
        missingCount: 0,
        missingPct: 0,
        uniqueLabel: "2",
        summary: "treat(25000), ctrl(25000)",
        samples: ["treat", "ctrl"],
      },
      {
        name: "yield",
        inferredType: "float",
        missingCount: 15_000,
        missingPct: 30,
        uniqueLabel: "1000+",
        summary: "min=0.5, median=12.4, mean=13.1, max=42.8",
        samples: ["12.4", "13.0"],
      },
    ],
    sampleRows: [["treat", "12.4"]],
    warnings: ["列「yield」缺失率偏高（30.0%）"],
  });
  assert.match(prompt, /只读，不要修改原始数据文件/);
  assert.match(prompt, /共 120000 行（本次只读扫描前 50000 行）/);
  assert.match(prompt, /工作表（共 2 个）：Summary、RawData/);
  assert.match(prompt, /列「yield」缺失率偏高/);
  assert.match(prompt, /\| yield \| float \| 15000 \(30%\)/);
  assert.match(prompt, /data-peek/);
});

test("data_peek.py：端到端只读探查 CSV / JSONL / SQLite（profile、random sample 与 groupby）且不改动原文件", () => {
  const scriptPath = path.resolve(
    "src-tauri/resources/skills/data-peek/scripts/data_peek.py",
  );
  assert.ok(fs.existsSync(scriptPath));

  let python: string | null = null;
  for (const cand of ["python3", "python"]) {
    try {
      execFileSync(cand, ["-c", "import sys, sqlite3; assert sys.version_info >= (3, 8)"], {
        stdio: "ignore",
      });
      python = cand;
      break;
    } catch {
      /* continue */
    }
  }
  if (!python) return;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesa-data-peek-"));
  try {
    // 1) CSV（含 UTF-8 BOM、高缺失、混合列、常量列）
    const csvFile = path.join(dir, "exp.csv");
    const csvContent = [
      "\uFEFFgroup,score,batch,note",
      "ctrl,10.5,B1,",
      "ctrl,12.5,B1,ok",
      "treat,20.0,B1,",
      "treat,<0.1,B1,",
      "treat,18.0,B1,",
    ].join("\n");
    fs.writeFileSync(csvFile, csvContent, "utf-8");

    const prof = JSON.parse(
      execFileSync(python, [scriptPath, "profile", "--input", csvFile], { encoding: "utf-8", env: PY_ENV }).trim(),
    );
    assert.equal(prof.ok, true);
    assert.equal(prof.format, "csv");
    assert.equal(prof.totalRows, 5);
    assert.equal(prof.totalCols, 4);
    assert.equal(prof.columns.find((c: { name: string }) => c.name === "score").inferredType, "mixed");
    assert.ok(prof.warnings.some((w: string) => w.includes("混合了数值与文本")));
    assert.ok(prof.warnings.some((w: string) => w.includes("缺失率偏高")));
    assert.ok(prof.warnings.some((w: string) => w.includes("单一常量列")));
    // 原文件字节一字未动
    assert.equal(fs.readFileSync(csvFile, "utf-8"), csvContent);

    // 2) 随机抽样
    const samp = JSON.parse(
      execFileSync(
        python,
        [scriptPath, "sample", "--input", csvFile, "--mode", "random", "--rows", "3", "--cols", "group,score"],
        { encoding: "utf-8", env: PY_ENV },
      ).trim(),
    );
    assert.equal(samp.ok, true);
    assert.deepEqual(samp.headers, ["group", "score"]);
    assert.equal(samp.rows.length, 3);

    // 3) 流式 groupby
    const grp = JSON.parse(
      execFileSync(
        python,
        [scriptPath, "groupby", "--input", csvFile, "--by", "group", "--metric", "score"],
        { encoding: "utf-8", env: PY_ENV },
      ).trim(),
    );
    assert.equal(grp.ok, true);
    assert.equal(grp.totalGroups, 2);
    const treat = grp.groups.find((g: { group: { group: string } }) => g.group.group === "treat");
    assert.equal(treat.count, 3);
    assert.equal(treat.metric.validCount, 2);
    assert.equal(treat.metric.mean, 19);

    // 4) JSONL
    const jsonlFile = path.join(dir, "runs.jsonl");
    fs.writeFileSync(
      jsonlFile,
      `${JSON.stringify({ id: 1, loss: 0.42 })}\n${JSON.stringify({ id: 2, loss: 0.31 })}\n`,
      "utf-8",
    );
    const jprof = JSON.parse(
      execFileSync(python, [scriptPath, "profile", "--input", jsonlFile], { encoding: "utf-8", env: PY_ENV }).trim(),
    );
    assert.equal(jprof.ok, true);
    assert.equal(jprof.format, "jsonl");
    assert.equal(jprof.totalRows, 2);

    // 5) SQLite 只读 URI 探查
    const dbFile = path.join(dir, "lab.sqlite");
    execFileSync(
      python,
      [
        "-c",
        `import sqlite3; c=sqlite3.connect(${JSON.stringify(dbFile)}); c.execute("CREATE TABLE samples(id INT, val REAL)"); c.executemany("INSERT INTO samples VALUES (?,?)", [(1, 1.5), (2, 2.5)]); c.commit(); c.close()`,
      ],
    );
    const dbProf = JSON.parse(
      execFileSync(python, [scriptPath, "profile", "--input", dbFile], { encoding: "utf-8", env: PY_ENV }).trim(),
    );
    assert.equal(dbProf.ok, true);
    assert.equal(dbProf.format, "sqlite");
    assert.deepEqual(dbProf.sheets, ["samples"]);
    assert.equal(dbProf.totalRows, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
