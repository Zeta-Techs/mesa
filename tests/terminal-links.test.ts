import assert from "node:assert/strict";
import test from "node:test";
import { hitCellRange, terminalPathHits } from "../src/terminal-links.ts";

test("行首是边界字符（空格/引号/;/全角标点）不挂死，路径照常命中", () => {
  // 2026-10-11 P0 回归锚：零宽匹配曾让这些行死循环冻结 UI；
  // lookbehind 前缀修复后，行首单个边界字符后紧跟的路径也该命中
  const indented = terminalPathHits("    indented src/main.rs:40 here");
  assert.equal(indented[0]?.path, "src/main.rs");
  assert.equal(indented[0]?.line, 40);
  assert.equal(terminalPathHits("; starts with semicolon").length, 0);
  assert.equal(terminalPathHits('"quoted src/a.rs:9"')[0]?.path, "src/a.rs");
  assert.deepEqual(terminalPathHits(""), []);
});

test("hitCellRange 把字符下标换算成 1 起的单元格列号", () => {
  const hits = terminalPathHits("文件 /Users/a/b.rs:40 在这");
  const hit = hits[0]!;
  assert.equal(hit.start, 3);
  assert.equal(hit.end, 19);
  // 「文件」两个汉字各占 2 格（搭子格不产字符）：字符 0→格0、1→格2、2→格4、3→格5…
  // columns 即链接提供方逐格自算的「字符→列号」映射
  const columns = [0, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 24];
  const range = hitCellRange(hit, columns);
  // 路径起点是 0 起第 5 格（1 起 x=6），行号末字符在 0 起第 20 格（1 起 x=21）
  assert.equal(range?.startX, 6);
  assert.equal(range?.endX, 21);
  assert.equal(hitCellRange(hit, []), null);
});
