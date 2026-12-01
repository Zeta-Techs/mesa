import assert from "node:assert/strict";
import test from "node:test";
import { formatSize, type MapEntry } from "../src/project-map.ts";

const day = (d: number) => Date.UTC(2026, 10, d, 4);

test("文件大小写法", () => {
  assert.equal(formatSize(512), "512 B");
  assert.equal(formatSize(1536), "1.5 KB");
  assert.equal(formatSize(5 * 1024 * 1024), "5.0 MB");
});
