import assert from "node:assert/strict";
import test from "node:test";
import {
  cellRef,
  colLetter,
  csvDelimiterForPath,
  delimitedSheetPreview,
  parseDelimitedRows,
  sheetCellHidden,
  sheetMergeAt,
  sheetTruncationLabel,
} from "../src/sheet-preview.ts";

test("colLetter 0=A、25=Z、26=AA、701=ZZ", () => {
  assert.equal(colLetter(0), "A");
  assert.equal(colLetter(25), "Z");
  assert.equal(colLetter(26), "AA");
  assert.equal(colLetter(27), "AB");
  assert.equal(colLetter(701), "ZZ");
  assert.equal(colLetter(702), "AAA");
  assert.equal(colLetter(-1), "");
});

test("cellRef 行列合成 A1 风格", () => {
  assert.equal(cellRef(0, 0), "A1");
  assert.equal(cellRef(11, 1), "B12");
  assert.equal(cellRef(0, 26), "AA1");
  assert.equal(cellRef(-1, 0), "");
});

test("sheetTruncationLabel 未截断为 null，截断写清已显示/总共", () => {
  assert.equal(
    sheetTruncationLabel({
      shownRows: 10,
      shownCols: 4,
      totalRows: 10,
      totalCols: 4,
    }),
    null,
  );
  assert.equal(
    sheetTruncationLabel({
      shownRows: 200,
      shownCols: 40,
      totalRows: 800,
      totalCols: 40,
    }),
    "显示 200 行 × 40 列（共 800 × 40）",
  );
  assert.equal(
    sheetTruncationLabel({
      shownRows: 12,
      shownCols: 256,
      totalRows: 12,
      totalCols: 400,
    }),
    "显示 12 行 × 256 列（共 12 × 400）",
  );
});

test("sheetCellHidden / sheetMergeAt：只挡非起点", () => {
  const merges = [{ r: 1, c: 2, rowspan: 2, colspan: 3 }];
  assert.equal(sheetMergeAt(merges, 1, 2)?.colspan, 3);
  assert.equal(sheetMergeAt(merges, 1, 3), undefined);
  assert.equal(sheetCellHidden(merges, 1, 2), false);
  assert.equal(sheetCellHidden(merges, 1, 3), true);
  assert.equal(sheetCellHidden(merges, 2, 4), true);
  assert.equal(sheetCellHidden(merges, 0, 2), false);
  assert.equal(sheetCellHidden(merges, 3, 2), false);
});

test("parseDelimitedRows：引号字段含逗号与换行，双引号转义", () => {
  assert.deepEqual(parseDelimitedRows("a,b\n1,2\n", ","), [
    ["a", "b"],
    ["1", "2"],
  ]);
  assert.deepEqual(parseDelimitedRows('name,"hello, world"\n', ","), [
    ["name", "hello, world"],
  ]);
  assert.deepEqual(parseDelimitedRows('"a""b",c\n', ","), [["a\"b", "c"]]);
  assert.deepEqual(parseDelimitedRows("a\tb\n1\t2\n", "\t"), [
    ["a", "b"],
    ["1", "2"],
  ]);
});

test("delimitedSheetPreview 截断行列，tsv 用 tab", () => {
  assert.equal(csvDelimiterForPath("data.tsv"), "\t");
  assert.equal(csvDelimiterForPath("data.csv"), ",");
  const many = Array.from({ length: 5 }, (_, i) => `c${i}`).join(",");
  const parsed = delimitedSheetPreview(`${many}\n1,2,3,4,5\n`, ",", 10, 3);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.totalCols, 5);
  assert.equal(parsed.rows[0]?.length, 3);
});
