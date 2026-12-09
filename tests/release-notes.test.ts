import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error 纯 JS 脚本模块，无类型声明
import { extractReleaseNotes, readArchivedChangelogs } from "../scripts/release-notes.mjs";

const LOG = `# 更新日志

## 未发布

- 未发布条目

## v0.2.0（2026-09-01）

- 两点零条目

## v0.1.0（2026-08-08，首个发布版本）

- 一点零条目

---

更早的已发布版本已移入 [历史版本归档](docs/archive/CHANGELOG-2026.md)。
`;

const ARCHIVE_LOG = `# 更新日志归档（2026 历史版本）

## v0.0.9（2026-07-15）

**本版要点**

- 归档版要点

**全部改动**

- 归档版细项
`;

test("优先取对应版本段，并在下一个二级标题或底部分隔线处截断", () => {
  assert.equal(extractReleaseNotes(LOG, "0.2.0"), "- 两点零条目");
  assert.equal(extractReleaseNotes(LOG, "0.1.0"), "- 一点零条目");
});

test("版本号不做前缀匹配（0.2 不会命中 0.2.0）", () => {
  assert.equal(extractReleaseNotes(LOG, "0.2"), "- 未发布条目");
});

test("主文件未命中时先查历史归档版本段，防老 tag 误回落到「未发布」", () => {
  assert.equal(
    extractReleaseNotes(LOG, "0.0.9", ARCHIVE_LOG),
    "**本版要点**\n\n- 归档版要点",
  );
  // 主文件与历史归档均无该版本时，才回落主文件「未发布」
  assert.equal(extractReleaseNotes(LOG, "0.3.0", ARCHIVE_LOG), "- 未发布条目");
});

test("没有版本段时回落「未发布」，都没有则为空", () => {
  assert.equal(extractReleaseNotes(LOG, "0.3.0"), "- 未发布条目");
  assert.equal(extractReleaseNotes("# x\n\n## v0.1.0\n\n- a\n", "0.3.0"), "");
});

test("未发布段为空且无版本段时返回空串", () => {
  assert.equal(extractReleaseNotes("## 未发布\n\n## v0.1.0\n- a\n", "0.3.0"), "");
});

test("段内有「全部改动」时只取前面的要点", () => {
  const log = "## v0.4.0\n\n**本版要点**\n\n- 要点\n\n**全部改动**\n\n- 细项\n\n## v0.3.0\n- a\n";
  assert.equal(extractReleaseNotes(log, "0.4.0"), "**本版要点**\n\n- 要点");
});

test("仓库真实 CHANGELOG.md 与 docs/archive/CHANGELOG-2026.md 衔接无断档", () => {
  const main = fs.readFileSync("CHANGELOG.md", "utf8");
  const archives = readArchivedChangelogs("docs/archive");
  assert.ok(archives.length >= 1, "docs/archive/CHANGELOG-2026.md 应可读取");

  // 近三版在主文件命中，不落入未发布
  const v023 = extractReleaseNotes(main, "0.2.3", archives);
  const v021 = extractReleaseNotes(main, "0.2.1", archives);
  assert.ok(v023.includes("**本版要点**") && !v023.includes("历史版本归档"));
  assert.ok(v021.includes("**本版要点**") && !v021.includes("历史版本归档"));

  // 已移入归档的早期版本从归档精确命中，绝不误回落到主文件「未发布」
  const unreleased = extractReleaseNotes(main, "99.99.99", archives);
  const v020 = extractReleaseNotes(main, "0.2.0", archives);
  const v010 = extractReleaseNotes(main, "0.1.0", archives);
  assert.ok(v020.length > 50 && v020 !== unreleased);
  assert.ok(v010.length > 50 && v010 !== unreleased);
});
