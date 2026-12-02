export interface DataPeekColumnDto {
  name: string;
  inferredType: string;
  missingCount: number;
  missingPct: number;
  uniqueLabel: string;
  summary: string;
  samples: string[];
}

export interface DataPeekSummaryDto {
  inputPath: string;
  format: string;
  sizeBytes: number;
  encoding: string;
  sheets: string[];
  activeSheet: string;
  totalRows: number;
  scannedRows: number;
  rowsTruncated: boolean;
  totalCols: number;
  columns: DataPeekColumnDto[];
  sampleRows: string[][];
  warnings: string[];
}

const DATA_PEEK_EXT_RE = /\.(?:csv|tsv|xlsx|xlsm|xls|ods|parquet|jsonl|ndjson|sqlite|sqlite3|db)$/i;

/** 判断文件是否支持一键「只读探查」（表格 / Parquet / JSONL / SQLite） */
export function isDataPeekPath(path: string | null | undefined): boolean {
  return Boolean(path && DATA_PEEK_EXT_RE.test(path.trim()));
}

/** 探查报错是否提示缺 Python / openpyxl / pandas（界面提供一键去依赖体检） */
export function isMissingDepDataPeekError(err: string): boolean {
  return /Python|openpyxl|pandas|pyarrow|duckdb/i.test(err);
}

export function formatDataSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function escapePipe(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** 将后端只读探查结构化摘要整理成清晰紧凑的对话提示词，不改原文件、不刷爆上下文 */
export function buildDataPeekPrompt(summary: DataPeekSummaryDto): string {
  const rowText = summary.rowsTruncated
    ? `共 ${summary.totalRows} 行（本次只读扫描前 ${summary.scannedRows} 行）`
    : `共 ${summary.totalRows} 行`;
  const lines: string[] = [
    `请基于 Mesa 刚刚完成的只读数据探查结果，先帮我解读这份数据集的结构、潜在脏数据风险和建议分析切入点（只读，不要修改原始数据文件）：`,
    `- 文件：\`${summary.inputPath}\`（${summary.format.toUpperCase()} · ${formatDataSize(summary.sizeBytes)}${summary.encoding && summary.encoding !== "binary" ? ` · ${summary.encoding}` : ""}）`,
    `- 规模：${rowText} × ${summary.totalCols} 列`,
  ];

  if (summary.sheets.length > 0) {
    const kindWord = summary.format === "sqlite" ? "数据表" : "工作表";
    lines.push(
      `- ${kindWord}（共 ${summary.sheets.length} 个）：${summary.sheets.slice(0, 12).join("、")}${summary.sheets.length > 12 ? "…" : ""}（当前探查：**${summary.activeSheet}**）`,
    );
  }

  if (summary.warnings.length > 0) {
    lines.push("", "### 自动检出的数据警告", ...summary.warnings.map((w) => `- ${w}`));
  }

  if (summary.columns.length > 0) {
    lines.push(
      "",
      "### 字段画像",
      "| 列名 | 推断类型 | 缺失 | 唯一值 | 分布/高频概览 |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const c of summary.columns) {
      const miss = c.missingCount > 0 ? `${c.missingCount} (${c.missingPct}%)` : "0";
      const overview = c.summary || c.samples.join(", ") || "—";
      lines.push(
        `| ${escapePipe(c.name)} | ${c.inferredType} | ${miss} | ${c.uniqueLabel} | ${escapePipe(overview)} |`,
      );
    }
  }

  if (summary.sampleRows.length > 0 && summary.columns.length > 0) {
    const previewCols = summary.columns.slice(0, 8);
    lines.push(
      "",
      `### 前 ${summary.sampleRows.length} 行样例${summary.columns.length > previewCols.length ? `（展示前 ${previewCols.length} 列）` : ""}`,
      `| ${previewCols.map((c) => escapePipe(c.name)).join(" | ")} |`,
      `| ${previewCols.map(() => "---").join(" | ")} |`,
    );
    for (const row of summary.sampleRows) {
      lines.push(
        `| ${previewCols.map((_, i) => escapePipe(row[i] ?? "")).join(" | ")} |`,
      );
    }
  }

  lines.push(
    "",
    "如需切换其他工作表/数据表、做随机水塘抽样或按分组列做流式统计，请调用内置 `data-peek` 技能随包的 `scripts/data_peek.py`（不要手写全量加载脚本，也不要改动原数据）。",
  );
  return lines.join("\n");
}
