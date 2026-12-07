import assert from "node:assert/strict";
import test from "node:test";
import {
  BULK_EXPAND_CAP,
  buildDiffFileTree,
  flattenDiffTreeFiles,
  formatCommitAgeZh,
  isLargeDiff,
  pickBulkExpandPaths,
  pruneExpandedPaths,
  toggleExpandedPath,
} from "../src/git-diff-views.ts";

test("isLargeDiff 按文件数或总增删行数准确识别大型差异", () => {
  assert.equal(isLargeDiff(5, 120, 40), false);
  assert.equal(isLargeDiff(25, 10, 5), true);
  assert.equal(isLargeDiff(3, 1200, 400), true);
});

test("toggleExpandedPath / pruneExpandedPaths / pickBulkExpandPaths 支持多文件同时展开与上限保护", () => {
  let set = new Set<string>();
  set = toggleExpandedPath(set, "a.ts");
  set = toggleExpandedPath(set, "b.ts");
  assert.deepEqual([...set], ["a.ts", "b.ts"]);

  set = toggleExpandedPath(set, "a.ts");
  assert.deepEqual([...set], ["b.ts"]);

  const pruned = pruneExpandedPaths(new Set(["a.ts", "b.ts", "gone.ts"]), ["b.ts", "c.ts"]);
  assert.deepEqual([...pruned], ["b.ts"]);

  const many = Array.from({ length: 30 }, (_, i) => `f${i}.ts`);
  assert.equal(pickBulkExpandPaths(many).length, BULK_EXPAND_CAP);
});

test("formatCommitAgeZh 输出统一中文相对时间并支持兜底", () => {
  const now = 1_700_000_000_000;
  assert.equal(formatCommitAgeZh(1_700_000_000 - 20, "", now), "刚刚");
  assert.equal(formatCommitAgeZh(1_700_000_000 - 13 * 60, "", now), "13 分钟前");
  assert.equal(formatCommitAgeZh(1_700_000_000 - 3 * 3600, "", now), "3 小时前");
  assert.equal(formatCommitAgeZh(1_700_000_000 - 6 * 86400, "", now), "6 天前");
  assert.equal(formatCommitAgeZh(0, "2 days ago", now), "2 days ago");
});

test("buildDiffFileTree 按目录构建树、自动合并单子目录链并按目录在前排序", () => {
  const files = [
    { path: "README.md" },
    { path: "src/components/GitPanel.tsx" },
    { path: "src/components/ChatSurface.tsx" },
    { path: "docs/guide/user-guide.md" },
  ];
  const tree = buildDiffFileTree(files);
  assert.equal(tree.length, 3);
  assert.equal(tree[0]!.kind, "dir");
  assert.equal(tree[0]!.name, "docs/guide");
  assert.equal(tree[0]!.kind === "dir" ? tree[0]!.fileCount : 0, 1);
  assert.equal(tree[1]!.kind, "dir");
  assert.equal(tree[1]!.name, "src/components");
  assert.equal(tree[1]!.kind === "dir" ? tree[1]!.fileCount : 0, 2);
  assert.equal(tree[2]!.kind, "file");
  assert.equal(tree[2]!.name, "README.md");

  assert.deepEqual(
    flattenDiffTreeFiles(tree).map((f) => f.path),
    [
      "docs/guide/user-guide.md",
      "src/components/ChatSurface.tsx",
      "src/components/GitPanel.tsx",
      "README.md",
    ],
  );
});
