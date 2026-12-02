#!/usr/bin/env python3
"""超大表格与实验数据的快速只读探查工具（CSV / TSV / Excel / Parquet / JSONL / SQLite）。

红线：严格只读，绝不修改任何输入文件；大文件流式扫描且有行数/输出上限，避免卡死内存或刷爆对话上下文。
输出单行结构化 JSON 到 stdout，报错同样输出 JSON 并以非零码退出。
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
import re
import sqlite3
import statistics
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Iterable

MISSING_TOKENS = {"", "na", "n/a", "nan", "null", "none", "nil", "-", "--", "nat"}
INT_RE = re.compile(r"^[+-]?\d+$")
FLOAT_RE = re.compile(r"^[+-]?(?:\d+\.\d*|\.\d+|\d+[eE][+-]?\d+|\d+\.\d*[eE][+-]?\d+)$")
DATE_RE = re.compile(r"^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$")
BOOL_TOKENS = {"true", "false", "yes", "no"}

MAX_UNIQUE_TRACK = 1000
MAX_NUM_SAMPLE = 5000
MAX_CELL_CHARS = 120


def fail(message: str, code: int = 1) -> None:
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    sys.exit(code)


def clip(val: Any) -> str:
    if val is None:
        return ""
    s = str(val).replace("\r", " ").replace("\n", " ").strip()
    if len(s) > MAX_CELL_CHARS:
        return s[: MAX_CELL_CHARS - 1] + "…"
    return s


def is_missing(val: Any) -> bool:
    if val is None:
        return True
    if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
        return True
    s = str(val).strip()
    return s == "" or s.lower() in MISSING_TOKENS


def detect_text_encoding(path: Path) -> str:
    raw = path.read_bytes()[:65536]
    if raw.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    for enc in ("utf-8", "gb18030", "latin-1"):
        try:
            raw.decode(enc)
            return enc
        except UnicodeDecodeError:
            continue
    return "utf-8"


def detect_csv_delimiter(path: Path, encoding: str) -> str:
    if path.suffix.lower() == ".tsv":
        return "\t"
    try:
        with path.open("r", encoding=encoding, errors="replace", newline="") as f:
            sample = f.read(8192)
        dialect = csv.Sniffer().sniff(sample, delimiters=",\t;|")
        return dialect.delimiter
    except Exception:
        return ","


def normalize_headers(raw_headers: list[Any]) -> tuple[list[str], list[str]]:
    """规范化表头名并记录重名或空表头警告。"""
    headers: list[str] = []
    seen: dict[str, int] = {}
    warnings: list[str] = []
    empty_count = 0
    dup_names: list[str] = []
    for idx, h in enumerate(raw_headers):
        name = str(h).strip() if h is not None else ""
        if not name:
            empty_count += 1
            name = f"col_{idx + 1}"
        if name in seen:
            seen[name] += 1
            if name not in dup_names:
                dup_names.append(name)
            name = f"{name}_{seen[name]}"
        else:
            seen[name] = 1
        headers.append(name)
    if empty_count:
        warnings.append(f"发现 {empty_count} 个空列名，已临时命名为 col_*")
    if dup_names:
        warnings.append(f"存在重复列名：{', '.join(dup_names[:5])}")
    return headers, warnings


class ColumnStats:
    def __init__(self, name: str) -> None:
        self.name = name
        self.total = 0
        self.missing = 0
        self.n_int = 0
        self.n_float = 0
        self.n_bool = 0
        self.n_date = 0
        self.n_str = 0
        self.num_min: float | None = None
        self.num_max: float | None = None
        self.num_sum = 0.0
        self.num_count = 0
        self.num_reservoir: list[float] = []
        self.freq: Counter[str] = Counter()
        self.unique_overflow = False
        self.samples: list[str] = []

    def add(self, val: Any, rng: random.Random) -> None:
        self.total += 1
        if is_missing(val):
            self.missing += 1
            return
        s = clip(val)
        if len(self.samples) < 3 and s not in self.samples:
            self.samples.append(s)

        if not self.unique_overflow:
            if len(self.freq) < MAX_UNIQUE_TRACK or s in self.freq:
                self.freq[s] += 1
            else:
                self.unique_overflow = True

        num: float | None = None
        if isinstance(val, bool):
            self.n_bool += 1
        elif isinstance(val, int):
            self.n_int += 1
            num = float(val)
        elif isinstance(val, float):
            if math.isfinite(val):
                self.n_float += 1
                num = val
            else:
                self.missing += 1
                return
        else:
            raw = str(val).strip()
            low = raw.lower()
            if low in BOOL_TOKENS:
                self.n_bool += 1
            elif INT_RE.match(raw):
                self.n_int += 1
                num = float(int(raw))
            elif FLOAT_RE.match(raw):
                try:
                    f = float(raw)
                    if math.isfinite(f):
                        self.n_float += 1
                        num = f
                    else:
                        self.n_str += 1
                except ValueError:
                    self.n_str += 1
            elif DATE_RE.match(raw):
                self.n_date += 1
            else:
                self.n_str += 1

        if num is not None:
            self.num_count += 1
            self.num_sum += num
            if self.num_min is None or num < self.num_min:
                self.num_min = num
            if self.num_max is None or num > self.num_max:
                self.num_max = num
            if len(self.num_reservoir) < MAX_NUM_SAMPLE:
                self.num_reservoir.append(num)
            else:
                j = rng.randrange(self.num_count)
                if j < MAX_NUM_SAMPLE:
                    self.num_reservoir[j] = num

    def to_dict(self) -> tuple[dict[str, Any], list[str]]:
        non_missing = self.total - self.missing
        missing_pct = round((self.missing / self.total) * 100.0, 2) if self.total > 0 else 0.0
        col_warnings: list[str] = []

        if non_missing == 0:
            inferred = "empty"
        elif self.n_str == 0 and self.n_date == 0 and self.n_bool == 0:
            inferred = "int" if self.n_float == 0 else "float"
        elif self.n_bool == non_missing:
            inferred = "bool"
        elif self.n_date == non_missing:
            inferred = "date"
        elif (self.n_int + self.n_float) > 0 and self.n_str > 0:
            inferred = "mixed"
            col_warnings.append(f"列「{self.name}」混合了数值与文本（可能含单位、异常符号或脏值）")
        else:
            inferred = "string"

        if missing_pct >= 20.0:
            col_warnings.append(f"列「{self.name}」缺失率偏高（{missing_pct:.1f}%）")
        if non_missing > 1 and not self.unique_overflow and len(self.freq) == 1:
            col_warnings.append(f"列「{self.name}」为单一常量列（仅值 {next(iter(self.freq.keys()))!r}）")

        summary = ""
        if inferred in ("int", "float") and self.num_count > 0:
            mean_v = self.num_sum / self.num_count
            med_v = statistics.median(self.num_reservoir) if self.num_reservoir else mean_v
            summary = f"min={self.num_min:g}, median={med_v:g}, mean={mean_v:.4g}, max={self.num_max:g}"
        elif self.freq:
            top = self.freq.most_common(3)
            summary = ", ".join(f"{k}({v})" for k, v in top)

        unique_label = f"{MAX_UNIQUE_TRACK}+" if self.unique_overflow else str(len(self.freq))
        return (
            {
                "name": self.name,
                "inferredType": inferred,
                "missingCount": self.missing,
                "missingPct": missing_pct,
                "uniqueLabel": unique_label,
                "summary": summary,
                "samples": self.samples,
            },
            col_warnings,
        )


def open_csv_stream(path: Path, max_scan: int) -> dict[str, Any]:
    enc = detect_text_encoding(path)
    delim = detect_csv_delimiter(path, enc)
    fmt = "tsv" if delim == "\t" else "csv"

    def gen() -> Iterable[list[Any]]:
        with path.open("r", encoding=enc, errors="replace", newline="") as f:
            reader = csv.reader(f, delimiter=delim)
            first = next(reader, None)
            if first is None:
                return
            for row in reader:
                yield row

    with path.open("r", encoding=enc, errors="replace", newline="") as f:
        reader = csv.reader(f, delimiter=delim)
        raw_headers = next(reader, [])

    return {
        "format": fmt,
        "encoding": enc,
        "sheets": [],
        "activeSheet": "",
        "rawHeaders": raw_headers,
        "rowsIter": gen(),
        "knownTotalRows": None,
        "maxScan": max_scan,
    }


def open_jsonl_stream(path: Path, max_scan: int) -> dict[str, Any]:
    enc = detect_text_encoding(path)
    keys_order: list[str] = []
    seen_keys: set[str] = set()
    preview_buf: list[dict[str, Any]] = []

    with path.open("r", encoding=enc, errors="replace") as f:
        for i, line in enumerate(f):
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                for k in obj.keys():
                    ks = str(k)
                    if ks not in seen_keys:
                        seen_keys.add(ks)
                        keys_order.append(ks)
                preview_buf.append(obj)
            if i >= 200:
                break

    def gen() -> Iterable[list[Any]]:
        with path.open("r", encoding=enc, errors="replace") as f:
            for line in f:
                s = line.strip()
                if not s:
                    continue
                try:
                    obj = json.loads(s)
                except json.JSONDecodeError:
                    continue
                if isinstance(obj, dict):
                    yield [obj.get(k) for k in keys_order]

    return {
        "format": "jsonl",
        "encoding": enc,
        "sheets": [],
        "activeSheet": "",
        "rawHeaders": keys_order,
        "rowsIter": gen(),
        "knownTotalRows": None,
        "maxScan": max_scan,
    }


def open_excel_stream(path: Path, sheet_req: str, max_scan: int) -> dict[str, Any]:
    ext = path.suffix.lower()
    if ext in (".xlsx", ".xlsm"):
        try:
            import openpyxl  # type: ignore
        except ImportError:
            openpyxl = None
        if openpyxl is not None:
            wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
            sheets = list(wb.sheetnames)
            if not sheets:
                wb.close()
                fail("工作簿里没有任何工作表", 2)
            active = sheet_req if sheet_req and sheet_req in sheets else sheets[0]
            ws = wb[active]
            it = ws.iter_rows(values_only=True)
            first = next(it, ())
            raw_headers = list(first)
            total_hint = (ws.max_row - 1) if ws.max_row and ws.max_row > 0 else None

            def gen() -> Iterable[list[Any]]:
                try:
                    for row in it:
                        yield list(row)
                finally:
                    wb.close()

            return {
                "format": "excel",
                "encoding": "binary",
                "sheets": sheets,
                "activeSheet": active,
                "rawHeaders": raw_headers,
                "rowsIter": gen(),
                "knownTotalRows": total_hint,
                "maxScan": max_scan,
            }

    # 回退 pandas（支持 .xls / .ods / .xlsx）
    try:
        import pandas as pd  # type: ignore
    except ImportError:
        fail(
            f"读取 {ext} 需要 openpyxl 或 pandas；请到 Mesa「设置 → 诊断 → 依赖体检」安装后再试。",
            2,
        )
    xl = pd.ExcelFile(str(path))
    sheets = [str(s) for s in xl.sheet_names]
    active = sheet_req if sheet_req and sheet_req in sheets else sheets[0]
    df = xl.parse(active, nrows=max_scan)
    raw_headers = [str(c) for c in df.columns]
    rows = df.values.tolist()
    return {
        "format": "excel",
        "encoding": "binary",
        "sheets": sheets,
        "activeSheet": active,
        "rawHeaders": raw_headers,
        "rowsIter": iter(rows),
        "knownTotalRows": None,
        "maxScan": max_scan,
    }


def open_parquet_stream(path: Path, max_scan: int) -> dict[str, Any]:
    try:
        import pyarrow.parquet as pq  # type: ignore
    except ImportError:
        pq = None
    if pq is not None:
        pf = pq.ParquetFile(str(path))
        total_rows = int(pf.metadata.num_rows) if pf.metadata else None
        raw_headers = list(pf.schema_arrow.names)

        def gen() -> Iterable[list[Any]]:
            yielded = 0
            for batch in pf.iter_batches(batch_size=2048):
                cols = [batch.column(i).to_pylist() for i in range(batch.num_columns)]
                for r in range(batch.num_rows):
                    yield [cols[c][r] for c in range(len(cols))]
                    yielded += 1
                    if yielded >= max_scan:
                        return

        return {
            "format": "parquet",
            "encoding": "binary",
            "sheets": [],
            "activeSheet": "",
            "rawHeaders": raw_headers,
            "rowsIter": gen(),
            "knownTotalRows": total_rows,
            "maxScan": max_scan,
        }

    try:
        import duckdb  # type: ignore
    except ImportError:
        duckdb = None
    if duckdb is not None:
        con = duckdb.connect(":memory:")
        p_esc = str(path).replace("'", "''")
        total_rows = int(con.execute(f"SELECT COUNT(*) FROM read_parquet('{p_esc}')").fetchone()[0])
        rel = con.execute(f"SELECT * FROM read_parquet('{p_esc}') LIMIT {int(max_scan)}")
        raw_headers = [d[0] for d in rel.description]
        rows = [list(r) for r in rel.fetchall()]
        con.close()
        return {
            "format": "parquet",
            "encoding": "binary",
            "sheets": [],
            "activeSheet": "",
            "rawHeaders": raw_headers,
            "rowsIter": iter(rows),
            "knownTotalRows": total_rows,
            "maxScan": max_scan,
        }

    fail("读取 Parquet 文件需要 pyarrow 或 duckdb，请在当前 Python 环境安装其中一个后重试。", 2)


def open_sqlite_stream(path: Path, table_req: str, max_scan: int) -> dict[str, Any]:
    uri = f"file:{path.as_posix()}?mode=ro"
    try:
        con = sqlite3.connect(uri, uri=True)
    except sqlite3.Error as exc:
        fail(f"无法以只读方式打开 SQLite 数据库：{exc}", 2)
    cur = con.cursor()
    tables = [
        r[0]
        for r in cur.execute(
            "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ).fetchall()
    ]
    if not tables:
        con.close()
        fail("SQLite 数据库里没有可见的数据表", 2)
    active = table_req if table_req and table_req in tables else tables[0]
    q_table = '"' + active.replace('"', '""') + '"'
    total_rows = int(cur.execute(f"SELECT COUNT(*) FROM {q_table}").fetchone()[0])
    cur.execute(f"SELECT * FROM {q_table} LIMIT ?", (int(max_scan),))
    raw_headers = [d[0] for d in (cur.description or [])]

    def gen() -> Iterable[list[Any]]:
        try:
            for row in cur:
                yield list(row)
        finally:
            con.close()

    return {
        "format": "sqlite",
        "encoding": "binary",
        "sheets": tables,
        "activeSheet": active,
        "rawHeaders": raw_headers,
        "rowsIter": gen(),
        "knownTotalRows": total_rows,
        "maxScan": max_scan,
    }


def open_dataset(path: Path, sheet: str, max_scan: int) -> dict[str, Any]:
    ext = path.suffix.lower()
    if ext in (".csv", ".tsv"):
        return open_csv_stream(path, max_scan)
    if ext in (".jsonl", ".ndjson"):
        return open_jsonl_stream(path, max_scan)
    if ext in (".xlsx", ".xlsm", ".xls", ".ods"):
        return open_excel_stream(path, sheet, max_scan)
    if ext == ".parquet":
        return open_parquet_stream(path, max_scan)
    if ext in (".sqlite", ".sqlite3", ".db"):
        return open_sqlite_stream(path, sheet, max_scan)
    fail(f"不支持探查的文件类型：{ext or '无扩展名'}（支持 CSV/TSV/Excel/Parquet/JSONL/SQLite）", 2)


def run_profile(src: Path, args: argparse.Namespace) -> dict[str, Any]:
    max_scan = max(100, min(200_000, int(args.max_scan)))
    sample_n = max(1, min(20, int(args.sample)))
    max_cols = max(5, min(200, int(args.max_cols)))
    ds = open_dataset(src, args.sheet, max_scan)
    headers, warnings = normalize_headers(ds["rawHeaders"])
    total_cols = len(headers)
    kept_headers = headers[:max_cols]
    if total_cols > max_cols:
        warnings.append(f"共 {total_cols} 列，本次画像展示前 {max_cols} 列")

    stats = [ColumnStats(h) for h in kept_headers]
    rng = random.Random(42)
    scanned = 0
    truncated = False
    sample_rows: list[list[str]] = []

    for row in ds["rowsIter"]:
        if scanned >= max_scan:
            truncated = True
            break
        scanned += 1
        if len(sample_rows) < sample_n:
            sample_rows.append([clip(row[i] if i < len(row) else "") for i in range(len(kept_headers))])
        for i, col in enumerate(stats):
            val = row[i] if i < len(row) else None
            col.add(val, rng)

    known_total = ds["knownTotalRows"]
    total_rows = known_total if known_total is not None else scanned
    if known_total is not None and known_total > scanned:
        truncated = True

    columns_out: list[dict[str, Any]] = []
    for col in stats:
        cdict, cwarns = col.to_dict()
        columns_out.append(cdict)
        warnings.extend(cwarns)

    return {
        "ok": True,
        "command": "profile",
        "inputPath": str(src),
        "format": ds["format"],
        "sizeBytes": int(src.stat().st_size),
        "encoding": ds["encoding"],
        "sheets": ds["sheets"],
        "activeSheet": ds["activeSheet"],
        "totalRows": int(total_rows),
        "scannedRows": int(scanned),
        "rowsTruncated": bool(truncated),
        "totalCols": int(total_cols),
        "columns": columns_out,
        "sampleRows": sample_rows,
        "warnings": warnings[:15],
    }


def run_sample(src: Path, args: argparse.Namespace) -> dict[str, Any]:
    rows_n = max(1, min(50, int(args.rows)))
    max_scan = max(rows_n, min(200_000, int(args.max_scan)))
    ds = open_dataset(src, args.sheet, max_scan)
    headers, _ = normalize_headers(ds["rawHeaders"])
    picked_cols = [c.strip() for c in (args.cols or "").split(",") if c.strip()]
    if picked_cols:
        col_indices = [headers.index(c) for c in picked_cols if c in headers]
        if not col_indices:
            fail(f"指定的列不存在：{', '.join(picked_cols)}", 2)
    else:
        col_indices = list(range(min(len(headers), 30)))
    out_headers = [headers[i] for i in col_indices]

    rng = random.Random(int(args.seed))
    collected: list[list[str]] = []
    scanned = 0
    for row in ds["rowsIter"]:
        if scanned >= max_scan:
            break
        scanned += 1
        rec = [clip(row[i] if i < len(row) else "") for i in col_indices]
        if args.mode == "head":
            collected.append(rec)
            if len(collected) >= rows_n:
                break
        else:
            if len(collected) < rows_n:
                collected.append(rec)
            else:
                j = rng.randrange(scanned)
                if j < rows_n:
                    collected[j] = rec

    return {
        "ok": True,
        "command": "sample",
        "mode": args.mode,
        "inputPath": str(src),
        "activeSheet": ds["activeSheet"],
        "scannedRows": scanned,
        "headers": out_headers,
        "rows": collected,
    }


def run_groupby(src: Path, args: argparse.Namespace) -> dict[str, Any]:
    top_n = max(1, min(50, int(args.top)))
    max_scan = max(100, min(200_000, int(args.max_scan)))
    ds = open_dataset(src, args.sheet, max_scan)
    headers, _ = normalize_headers(ds["rawHeaders"])
    by_cols = [c.strip() for c in args.by.split(",") if c.strip()]
    for c in by_cols:
        if c not in headers:
            fail(f"分组列不存在：{c}", 2)
    by_idx = [headers.index(c) for c in by_cols]
    metric_idx = None
    if args.metric:
        if args.metric not in headers:
            fail(f"指标列不存在：{args.metric}", 2)
        metric_idx = headers.index(args.metric)

    groups: dict[tuple[str, ...], dict[str, Any]] = {}
    scanned = 0
    truncated = False
    for row in ds["rowsIter"]:
        if scanned >= max_scan:
            truncated = True
            break
        scanned += 1
        key = tuple(clip(row[i] if i < len(row) else "") or "(缺失)" for i in by_idx)
        slot = groups.get(key)
        if slot is None:
            if len(groups) >= 5000:
                continue
            slot = {"count": 0, "num_n": 0, "num_sum": 0.0, "num_min": None, "num_max": None}
            groups[key] = slot
        slot["count"] += 1
        if metric_idx is not None and metric_idx < len(row) and not is_missing(row[metric_idx]):
            try:
                v = float(row[metric_idx])
                if math.isfinite(v):
                    slot["num_n"] += 1
                    slot["num_sum"] += v
                    if slot["num_min"] is None or v < slot["num_min"]:
                        slot["num_min"] = v
                    if slot["num_max"] is None or v > slot["num_max"]:
                        slot["num_max"] = v
            except (TypeError, ValueError):
                pass

    ordered = sorted(groups.items(), key=lambda kv: kv[1]["count"], reverse=True)[:top_n]
    result_rows = []
    for k, s in ordered:
        entry: dict[str, Any] = {
            "group": {by_cols[i]: k[i] for i in range(len(by_cols))},
            "count": s["count"],
        }
        if metric_idx is not None and s["num_n"] > 0:
            entry["metric"] = {
                "column": args.metric,
                "validCount": s["num_n"],
                "mean": round(s["num_sum"] / s["num_n"], 6),
                "min": s["num_min"],
                "max": s["num_max"],
            }
        result_rows.append(entry)

    return {
        "ok": True,
        "command": "groupby",
        "inputPath": str(src),
        "activeSheet": ds["activeSheet"],
        "scannedRows": scanned,
        "rowsTruncated": truncated,
        "totalGroups": len(groups),
        "groups": result_rows,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="超大表格与实验数据只读探查工具")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_prof = sub.add_parser("profile", help="扫描表结构、缺失率、数值分布与样例行")
    p_prof.add_argument("--input", required=True)
    p_prof.add_argument("--sheet", default="", help="Excel 工作表名或 SQLite 表名")
    p_prof.add_argument("--sample", type=int, default=5, help="附带前 N 行样例（默认 5）")
    p_prof.add_argument("--max-scan", type=int, default=50_000, help="最多扫描行数（默认 50000）")
    p_prof.add_argument("--max-cols", type=int, default=40, help="最多输出列数（默认 40）")

    p_samp = sub.add_parser("sample", help="按头行或随机水塘抽样查看数据行")
    p_samp.add_argument("--input", required=True)
    p_samp.add_argument("--sheet", default="")
    p_samp.add_argument("--mode", choices=["head", "random"], default="random")
    p_samp.add_argument("--rows", type=int, default=10)
    p_samp.add_argument("--cols", default="", help="逗号分隔列名，留空取前 30 列")
    p_samp.add_argument("--seed", type=int, default=42)
    p_samp.add_argument("--max-scan", type=int, default=50_000)

    p_grp = sub.add_parser("groupby", help="只读流式分组计数与均值/极值统计")
    p_grp.add_argument("--input", required=True)
    p_grp.add_argument("--sheet", default="")
    p_grp.add_argument("--by", required=True, help="分组列名（多列用逗号分隔）")
    p_grp.add_argument("--metric", default="", help="可选数值指标列（算均值/最小/最大）")
    p_grp.add_argument("--top", type=int, default=20)
    p_grp.add_argument("--max-scan", type=int, default=50_000)

    args = parser.parse_args()
    src = Path(args.input).expanduser()
    if not src.is_file():
        fail(f"找不到数据文件：{src}", 2)
    src = src.resolve()

    if args.cmd == "profile":
        out = run_profile(src, args)
    elif args.cmd == "sample":
        out = run_sample(src, args)
    else:
        out = run_groupby(src, args)
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
