// 发版更新说明：从 CHANGELOG.md（及已归档的 docs/archive/CHANGELOG-*.md）取本版本段落，供 CI 写进 Release 正文 / latest.json 的 notes。
// 优先主文件「## v<版本>」段，其次历史归档「## v<版本>」段，最后回落主文件「## 未发布」段；都空则失败（否则用户看到的更新说明是空的）。
// 段内有「**全部改动**」或底部分隔线「---」时只取它前面的要点：应用里的更新说明框只有几行高，逐条清单留在 CHANGELOG。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function findSection(markdown, match) {
  if (!markdown) return "";
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => match(l));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## ") || /^---+\s*$/.test(l));
  const body = end < 0 ? rest : rest.slice(0, end);
  const full = body.findIndex((l) => /^\*\*全部改动\*\*\s*$/.test(l));
  return (full < 0 ? body : body.slice(0, full)).join("\n").trim();
}

export function extractReleaseNotes(changelog, version, archivedChangelog = "") {
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const versioned = new RegExp(`^##\\s+v?${esc}(?![\\w.])`);
  const archives = Array.isArray(archivedChangelog) ? archivedChangelog : [archivedChangelog];
  const fromMain = findSection(changelog, (l) => versioned.test(l));
  if (fromMain) return fromMain;
  for (const arch of archives) {
    const fromArch = findSection(arch, (l) => versioned.test(l));
    if (fromArch) return fromArch;
  }
  return findSection(changelog, (l) => /^##\s+未发布\s*$/.test(l));
}

export function readArchivedChangelogs(archiveDir = "docs/archive") {
  if (!existsSync(archiveDir)) return [];
  const primary = path.join(archiveDir, "CHANGELOG-2026.md");
  const files = readdirSync(archiveDir)
    .filter((f) => /^CHANGELOG-.*\.md$/.test(f))
    .sort()
    .reverse()
    .map((f) => path.join(archiveDir, f));
  const ordered = existsSync(primary)
    ? [primary, ...files.filter((f) => f !== primary)]
    : files;
  return ordered.map((f) => readFileSync(f, "utf8"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.argv[2]?.replace(/^v/, "");
  if (!version) {
    console.error("用法：node scripts/release-notes.mjs <版本号>");
    process.exit(1);
  }
  const notes = extractReleaseNotes(
    readFileSync("CHANGELOG.md", "utf8"),
    version,
    readArchivedChangelogs(),
  );
  if (!notes) {
    console.error(`CHANGELOG.md（及历史归档）里没有「## v${version}」或「## 未发布」段的内容：先写更新说明再发版`);
    process.exit(1);
  }
  process.stdout.write(notes + "\n");
}
