#!/usr/bin/env node
// mesa-neat 只读盘点：规则体量、工作区与并行工作树、根目录残留、文档死路径、设计稿/更新日志/说明书归档与体量、
// 代码地图覆盖、Tauri 命令与生成契约同步、前端死导出、两边同步缺守护、Claude 记忆、体量与止血线收紧候选。不改任何文件。
// 用法（在 Mesa 仓库根目录）：node docs/agent-skills/mesa-neat/scripts/inventory.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
if (!fs.existsSync(path.join(root, "AGENTS.md")) || !fs.existsSync(path.join(root, "src-tauri"))) {
  console.error("请在 Mesa 仓库根目录运行");
  process.exit(2);
}
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const exists = (p) => fs.existsSync(path.join(root, p));
const git = (...args) => {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};
const SKIP_DIRS = new Set(["node_modules", "target", "dist", ".git", "gen"]);
function walk(dir, exts) {
  const out = [];
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, exts));
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p.split(path.sep).join("/"));
  }
  return out;
}
const section = (t) => console.log(`\n## ${t}`);
const list = (items, limit = 80) => {
  for (const x of items.slice(0, limit)) console.log(`- ${x}`);
  if (items.length > limit) console.log(`- ……另 ${items.length - limit} 项`);
  if (items.length === 0) console.log("- 无");
};

// 与 tests/repo-hygiene.test.ts 对齐：.gitignore 钉死不入库的本机调试文件与跨端共读夹具导出
const LOCAL_IGNORED_SRC = new Set(
  exists(".gitignore")
    ? read(".gitignore")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("src/") && !l.startsWith("#"))
    : [],
);
const LOCAL_IGNORED_BASENAMES = new Set([...LOCAL_IGNORED_SRC].map((p) => path.basename(p)));
const CONTRACT_TEST_ONLY_EXPORTS = new Set([
  "src/run-model.ts inferTaskKind",
]);

// ---------- 1. 规则与工作区 ----------
section("规则与工作区");
const agentsBytes = fs.statSync(path.join(root, "AGENTS.md")).size;
console.log(`AGENTS.md ${agentsBytes} 字节 / 上限 22528（${Math.round((agentsBytes / 22528) * 100)}%）`);
for (const f of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "GEMINI.md"]) {
  if (exists(f)) console.log(`! 存在 ${f}：Agent 会改读它、不再读 AGENTS.md`);
}
console.log(`分支 ${git("branch", "--show-current")}`);
const worktrees = git("worktree", "list")
  .split("\n")
  .filter(Boolean)
  .filter((line) => !line.startsWith(`${root} `));
if (worktrees.length > 0) {
  console.log(`并行工作树 ${worktrees.length} 个（删/挪跨模块常量或导出前留意并行分支引用）：`);
  list(worktrees, 10);
}
const dirty = git("status", "--porcelain").split("\n").filter(Boolean);
console.log(`未提交条目 ${dirty.length}${dirty.length ? "（可能是别的会话的，别碰）" : ""}`);
list(dirty, 20);
const devUp = await new Promise((resolve) => {
  const s = net.connect(17575, "127.0.0.1");
  const done = (v) => {
    s.destroy();
    resolve(v);
  };
  s.on("connect", () => done(true));
  s.on("error", () => done(false));
  setTimeout(() => done(false), 400);
});
console.log(devUp ? "! Mesa Dev（17575）在运行：改 src-tauri 会让它重启、打断用户对话，先问" : "Mesa Dev 未运行");

// ---------- 2. 根目录残留 ----------
section("根目录未跟踪条目（删除候选，须用户确认）");
const NORMAL_ROOT = new Set([".git", "node_modules", "dist", ".reference", ".claude", ".DS_Store", "out"]);
const rootLeft = [];
for (const name of fs.readdirSync(root)) {
  if (NORMAL_ROOT.has(name) || name.endsWith(".tsbuildinfo")) continue;
  if (git("ls-files", "--", name)) continue;
  const st = fs.statSync(path.join(root, name));
  rootLeft.push(`${name}${st.isDirectory() ? "/" : ""}  修改于 ${st.mtime.toISOString().slice(0, 10)}`);
}
list(rootLeft);

// ---------- 3. 现行文档里的死路径 ----------
section("现行文档里指向不存在文件的路径");
// 说明书（docs/guide）里的 src/、scripts/ 多是用户项目里的示例路径，只查链接不查路径
const guideDocs = walk("docs/guide", [".md"]);
const liveDocs = [
  "AGENTS.md",
  "README.md",
  "README.en.md",
  "CONTRIBUTING.md",
  "docs/code-structure.md",
  "docs/agent-integration-matrix.md",
  "docs/release.md",
  ...walk("docs/conventions", [".md"]),
  ...guideDocs,
  ...walk("docs/agent-skills", [".md"]),
  "docs/architecture.md",
].filter(exists);
const PATH_RE =
  /(?<![\w./@-])((?:src|src-tauri|docs|tests|scripts|\.github)\/[\w./@-]*[\w-]\.(?:tsx?|rs|mjs|js|md|json|py|ya?ml|css|html|sh|csv|toml))(?![\w/])/g;
const LINK_RE = /\]\((?!https?:|mailto:|#)([^)\s#]+)(?:#[^)]*)?\)/g;
const deadPaths = [];
for (const doc of liveDocs) {
  const lines = read(doc).split("\n");
  let history = false;
  let fence = false;
  lines.forEach((line, i) => {
    // architecture.md 仅 §10 是决策日志（历史）豁免；§1–§9 与 §11–§12 均受死路径守门检查
    if (doc === "docs/architecture.md" && /^## /.test(line)) history = /^## 10\./.test(line);
    if (/^\s*```/.test(line)) fence = !fence;
    if (history) return;
    if (!guideDocs.includes(doc)) {
      for (const m of line.matchAll(PATH_RE)) {
        const p = m[1].replace(/[.,;:]+$/, "");
        if (/[*<{]/.test(p) || exists(p)) continue;
        // 「github.com/xxx/yyy 的 docs/config.md」这类指别的仓库的路径不算
        if (/github\.com\/\S*\s*\S{0,6}$/.test(line.slice(Math.max(0, m.index - 40), m.index))) continue;
        deadPaths.push(`${doc}:${i + 1} → ${p}`);
      }
    }
    if (fence) return;
    for (const m of line.replace(/`[^`]*`/g, "").matchAll(LINK_RE)) {
      const target = decodeURIComponent(m[1]);
      // GitHub 站内相对链接（releases / issues）与不像路径的示例文字不查
      if (/[*<{]/.test(target) || /^(\.\.\/)+(releases|issues|pulls)\b/.test(target)) continue;
      if (!/[/.]/.test(target)) continue;
      const abs = path.resolve(path.dirname(path.join(root, doc)), target);
      if (!fs.existsSync(abs)) deadPaths.push(`${doc}:${i + 1} → 链接 ${target}`);
    }
  });
}
list(deadPaths);

// ---------- 3b. 设计稿归档、更新日志与说明书巡检 ----------
section("设计稿归档、更新日志与说明书巡检");
const activeDesigns = walk("docs", [".md"]).filter((f) => /^docs\/design-[^/]+\.md$/.test(f));
const archivedDesigns = walk("docs/archive/design", [".md"]);
console.log(`设计稿：docs/ 下活跃 ${activeDesigns.length} 份，docs/archive/design/ 已归档 ${archivedDesigns.length} 份`);
const designNotes = [];
for (const f of activeDesigns) {
  const head = read(f).split("\n").slice(0, 15).join("\n");
  if (!/状态|已落地|已实现|待做|未做|未动工|未开工/.test(head)) {
    designNotes.push(`${f}：前 15 行缺落地状态标注，请核对是否已落地可归档`);
  } else if (
    /(?:已实现|全部落地|一并落地|已拍板落地)/.test(head) &&
    !/(?:未做|待做|未动工|未开工|待排期|暂缓|部分|用户拍板执行)/.test(head)
  ) {
    designNotes.push(`${f}：状态头显示已完整落地，核对现行规则已折入 conventions 后可归档至 docs/archive/design/`);
  }
}
list(designNotes);

if (exists("CHANGELOG.md")) {
  const cl = read("CHANGELOG.md");
  const releases = [...cl.matchAll(/^## v\d+\.\d+\.\d+\b[^\n]*/gm)].map((m) => m[0].slice(3).trim());
  console.log(
    `CHANGELOG.md 已发布版本段 ${releases.length} 个${
      releases.length > 3 ? "（! 超过近三版口径，建议把更早版本归入 docs/archive/CHANGELOG-*.md）" : "（符合只留未发布+近三版口径）"
    }`,
  );
}
if (exists("docs/guide/user-guide.md")) {
  const ug = read("docs/guide/user-guide.md");
  const ugKb = Math.round(Buffer.byteLength(ug) / 1024);
  const chapters = [];
  let curTitle = null;
  let curBuf = [];
  for (const line of ug.split("\n")) {
    if (/^## \d+\b/.test(line)) {
      if (curTitle) chapters.push([curTitle, Math.round(Buffer.byteLength(curBuf.join("\n")) / 1024)]);
      curTitle = line.slice(3).trim();
      curBuf = [line];
    } else if (curTitle) {
      curBuf.push(line);
    }
  }
  if (curTitle) chapters.push([curTitle, Math.round(Buffer.byteLength(curBuf.join("\n")) / 1024)]);
  chapters.sort((a, b) => b[1] - a[1]);
  const top3 = chapters.slice(0, 3).map(([t, kb]) => `${t}（${kb}KB）`).join("、");
  const changelogTone = (ug.match(/即日起|老版本中|旧版本中|2026-\d\d-\d\d\s*起/g) ?? []).length;
  console.log(
    `user-guide.md 共 ${ugKb}KB（最大三章：${top3}）；疑似变更口吻词 ${changelogTone} 处（界面「」词条另由 tests/guide-ui-terms.test.ts 守门）`,
  );
}

// ---------- 4. 代码地图覆盖 ----------
section("代码地图 docs/code-structure.md 覆盖");
const codeMap = read("docs/code-structure.md");
const srcFiles = [
  ...walk("src", [".ts", ".tsx"]).filter(
    (f) => !f.endsWith(".d.ts") && !f.startsWith("src/generated/") && !LOCAL_IGNORED_SRC.has(f),
  ),
  ...walk("src-tauri/src", [".rs"]),
  ...walk("src-tauri/crates", [".rs"]),
];
const mapWord = (name) => new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`, "m");
const unmapped = srcFiles.filter((f) => {
  const base = path.basename(f);
  if (base === "mod.rs" || base === "tests.rs" || /_tests\.rs$/.test(base)) return false;
  return !mapWord(base).test(codeMap);
});
console.log(`没有条目的源文件 ${unmapped.length} 个：`);
list(unmapped, 60);
const allNames = new Set([
  ...[
    ...walk("src", [".ts", ".tsx"]),
    ...walk("src-tauri", [".rs"]),
    ...walk("scripts", [".mjs", ".js", ".py", ".sh", ".ts"]),
    ...walk("tests", [".ts"]),
  ].map((f) => path.basename(f)),
  ...LOCAL_IGNORED_BASENAMES,
]);
const staleEntries = [];
codeMap.split("\n").forEach((line, i) => {
  const m = /^\s*([\w.-]+\.(?:tsx?|rs|mjs|py))\s+#/.exec(line);
  if (m && !allNames.has(m[1])) staleEntries.push(`docs/code-structure.md:${i + 1} ${m[1]}`);
});
console.log(`条目对应的文件已不存在 ${staleEntries.length} 个：`);
list(staleEntries);

// ---------- 5. Tauri 命令与契约生成物 ----------
section("Tauri 命令与契约生成物");
const libRs = read("src-tauri/src/lib.rs");
const hStart = libRs.indexOf("generate_handler![");
const handler = libRs
  .slice(hStart, libRs.indexOf("])", hStart))
  .split("\n")
  .map((l) => l.replace(/\/\/.*$/, "").trim())
  .join("\n");
const registered = [
  ...new Set(
    [...handler.matchAll(/([A-Za-z_][\w:]*)\s*,?\s*$/gm)]
      .map((m) => m[1].split("::").pop())
      .filter((n) => /^[a-z][a-z0-9_]*$/.test(n)),
  ),
];
if (exists("src/generated/commands.gen.ts")) {
  const genCmds = [...read("src/generated/commands.gen.ts").matchAll(/^\s*\|\s*"([a-z0-9_]+)"/gm)].map((m) => m[1]);
  const sortedReg = [...registered].sort();
  if (JSON.stringify(genCmds) !== JSON.stringify(sortedReg)) {
    console.log("! src/generated/commands.gen.ts 与 src-tauri/src/lib.rs 已注册命令不一致：请运行 `npm run gen:contracts`");
  } else {
    console.log(`生成契约同步：commands.gen.ts 已对齐（${genCmds.length} 个命令）；dto.gen.ts 由 cargo test ts_bindings 守门`);
  }
}
const rsFiles = [...walk("src-tauri/src", [".rs"]), ...walk("src-tauri/crates", [".rs"])];
const rsText = new Map(rsFiles.map((f) => [f, read(f)]));
const declared = new Set();
for (const t of rsText.values()) {
  for (const m of t.matchAll(/#\[tauri::command[^\]]*\]\s*(?:pub(?:\([\w]+\))?\s+)?(?:async\s+)?fn\s+([a-z_0-9]+)/g)) declared.add(m[1]);
}
const callerBlob = [
  ...walk("src", [".ts", ".tsx", ".html"]).filter((f) => !f.startsWith("src/generated/") && !LOCAL_IGNORED_SRC.has(f)),
  ...walk("tests", [".ts"]).filter((f) => f !== "tests/repo-hygiene.test.ts"),
  ...walk("scripts", [".mjs", ".js", ".py", ".sh"]),
  ...walk("src-tauri/resources", [".py", ".js", ".md", ".json"]),
  "index.html",
]
  .filter(exists)
  .map(read)
  .join("\n");
const uncalled = registered.filter((n) => !new RegExp(`["'\`]${n}["'\`]`).test(callerBlob));
// 规范里写明「只藏不删」的命令：前端入口撤了但拍板保留，标出来免得被当死代码删
const keepText = [
  ...walk("docs/conventions", [".md"]),
  "docs/architecture.md",
  ...walk("docs/archive", [".md"]),
]
  .filter(exists)
  .map(read)
  .join("\n")
  .split("\n");
const keptOnPurpose = (n) =>
  keepText.some(
    (l, i) =>
      l.includes(n) &&
      keepText
        .slice(Math.max(0, i - 3), i + 4)
        .join("\n")
        .match(/只藏不删|保留为|先不删|保留未动/),
  );
console.log(`已注册 ${registered.length} 个；前端 / 测试 / 脚本 / 内置技能都没有调用的 ${uncalled.length} 个：`);
list(
  uncalled.map((n) => {
    const inner = [...rsText.entries()].some(([f, t]) => {
      if (f.endsWith("lib.rs")) return false;
      return t.split("\n").some((l) => new RegExp(`\\b${n}\\b`).test(l) && !new RegExp(`fn\\s+${n}\\b`).test(l));
    });
    if (keptOnPurpose(n)) return `${n}（规范里记着保留，别删）`;
    return `${n}${inner ? "（后端仍有同名引用，先核对是函数复用还是同名表 / 字段）" : ""}`;
  }),
  120,
);
const unregistered = [...declared].filter((n) => !registered.includes(n));
console.log(`声明了 #[tauri::command] 却没注册的 ${unregistered.length} 个：`);
list(unregistered);

// ---------- 6. 前端死代码 ----------
section("前端死代码");
const tsFiles = walk("src", [".ts", ".tsx"]).filter(
  (f) => !f.endsWith(".d.ts") && !f.startsWith("src/generated/") && !LOCAL_IGNORED_SRC.has(f),
);
// scripts/ 下的回放台、抓屏语料库等直接 import src 模块，它们也算使用方
const tsText = new Map(
  [...tsFiles, ...walk("src/generated", [".ts"]), ...walk("scripts", [".ts", ".tsx", ".mjs", ".js"])].map((f) => [f, read(f)]),
);
const ident = /[A-Za-z_$][\w$]*/g;
const where = new Map();
for (const [f, t] of tsText) {
  for (const w of t.match(ident) ?? []) {
    let m = where.get(w);
    if (!m) where.set(w, (m = new Map()));
    m.set(f, (m.get(f) ?? 0) + 1);
  }
}
const testWords = new Set(
  walk("tests", [".ts"])
    .filter((f) => f !== "tests/repo-hygiene.test.ts")
    .flatMap((f) => read(f).match(ident) ?? []),
);
const EXPORT_RE = /^export\s+(?:async\s+)?(?:function\*?|const|let|class|enum|type|interface)\s+([A-Za-z_$][\w$]*)/gm;
const deadExports = [];
const testOnly = [];
for (const [f, t] of tsText) {
  if (!f.startsWith("src/") || f.startsWith("src/generated/")) continue;
  for (const m of t.matchAll(EXPORT_RE)) {
    const key = `${f} ${m[1]}`;
    const uses = where.get(m[1]) ?? new Map();
    const elsewhere = [...uses].some(([g, c]) => g !== f && c > 0);
    if (elsewhere || (uses.get(f) ?? 0) > 1) continue;
    if (testWords.has(m[1])) {
      if (!CONTRACT_TEST_ONLY_EXPORTS.has(key)) testOnly.push(key);
    } else {
      deadExports.push(key);
    }
  }
}
const entryHtml = ["index.html", "vite.config.ts", ...walk("src", [".html"])].filter(exists).map(read).join("\n");
const orphanModules = tsFiles.filter((f) => {
  const stem = path.basename(f).replace(/\.tsx?$/, "");
  if (entryHtml.includes(stem)) return false;
  const imp = new RegExp(`(?:from|import)\\s*\\(?\\s*["'][^"']*/${stem.replace(/[.$]/g, "\\$&")}(?:\\.tsx?)?["']`);
  return ![...tsText].some(([g, t]) => g !== f && imp.test(t));
});
console.log(`没有任何源码 import 的入库模块 ${orphanModules.length} 个（只剩测试或完全无人用）：`);
list(orphanModules);
console.log(`导出了却没有任何地方用（本文件也不用）${deadExports.length} 个：`);
list(deadExports, 120);
console.log(`生产代码不用、只剩测试在引用的非契约导出 ${testOnly.length} 个（连测试一起删）：`);
list(testOnly, 200);

// ---------- 7. 两边同步缺守护 ----------
section("代码地图标了两边同步、测试却没有交叉校验的前端模块");
const entries = new Map();
let cur = null;
for (const line of codeMap.split("\n")) {
  const m = /^\s*([\w.-]+\.tsx?)\s+#(.*)$/.exec(line);
  if (m) {
    cur = m[1];
    entries.set(cur, m[2]);
  } else if (cur && /^\s+#/.test(line)) entries.set(cur, entries.get(cur) + line);
  else cur = null;
}
const unguarded = [];
// 守护 = 某份测试既 import 这个模块、又读后端源码或共享夹具（不限同名测试，如 mirror-lists.test.ts）
const crossTests = walk("tests", [".ts"])
  .filter((f) => f !== "tests/repo-hygiene.test.ts")
  .map(read)
  .filter((t) => /readFileSync\([^)]*(?:fixtures|src-tauri)/.test(t));
const guardedBy = (file) => {
  const stem = file.replace(/\.tsx?$/, "").replace(/[.$]/g, "\\$&");
  return crossTests.some((t) => new RegExp(`from\\s+["'][^"']*/${stem}(?:\\.tsx?)?["']`).test(t));
};
for (const [file, text] of entries) {
  // 要同时说到「镜像 / 同口径」和后端那一侧，才算前后端两份实现
  if (!/镜像|同口径|改一边|改一侧/.test(text) || !/\.rs\b|后端|Rust|\.py\b/.test(text)) continue;
  const testFile = `tests/${file.replace(/\.tsx?$/, "")}.test.ts`;
  const guarded = guardedBy(file);
  if (!guarded) unguarded.push(`${file}${exists(testFile) ? "" : "（无同名测试）"}`);
}
list(unguarded);

// ---------- 8. Claude 记忆 ----------
section("Claude 记忆");
const memDir = path.join(os.homedir(), ".claude", "projects", root.replace(/[^A-Za-z0-9]/g, "-"), "memory");
if (!fs.existsSync(path.join(memDir, "MEMORY.md"))) {
  console.log(`- 没找到 ${memDir}/MEMORY.md，跳过`);
} else {
  const index = fs.readFileSync(path.join(memDir, "MEMORY.md"), "utf8");
  const linked = [...index.matchAll(/\]\(([^)]+\.md)\)/g)].map((m) => m[1]);
  const files = fs.readdirSync(memDir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md");
  console.log(`目录 ${memDir}`);
  console.log(`索引 ${index.split("\n").length} 行 / ${Buffer.byteLength(index)} 字节（启动只读前 200 行或 25KB）`);
  console.log("索引指向的文件不存在：");
  list(linked.filter((f) => !files.includes(f)));
  console.log("文件不在索引里：");
  list(files.filter((f) => !linked.includes(f)));
}

// ---------- 9. 体量观察与止血线棘轮 ----------
section("体量观察与止血线棘轮（只报不拆；删死代码减重后可顺手收紧上限）");
const prodLineCount = (file) => {
  const txt = read(file);
  if (file.endsWith(".rs")) {
    const m = /\n#\[cfg\(test\)\]\s*\nmod\s+tests\b/.exec(txt);
    if (m) return txt.slice(0, m.index).split("\n").length;
  }
  return txt.split("\n").length;
};
const sized = [...srcFiles]
  .map((f) => [f, read(f).split("\n").length, prodLineCount(f)])
  .sort((a, b) => b[2] - a[2])
  .slice(0, 12);
list(sized.map(([f, total, prod]) => `${f} 生产 ${prod} 行（总 ${total} 行）`));

if (exists("tests/fixtures/file-size-ratchet.json")) {
  const ratchet = JSON.parse(read("tests/fixtures/file-size-ratchet.json"));
  const missingRatchet = [];
  const slackRatchet = [];
  for (const [f, cap] of Object.entries(ratchet.ceilings ?? {})) {
    if (!exists(f)) {
      missingRatchet.push(`${f}（上限 ${cap}，文件已删除/移动，须从 file-size-ratchet.json 移除）`);
      continue;
    }
    const prod = prodLineCount(f);
    if (cap > 3000 && cap - prod >= 250) {
      slackRatchet.push(`${f}：当前生产 ${prod} 行 vs 上限 ${cap}（富余 ${cap - prod} 行，可收紧）`);
    }
  }
  if (missingRatchet.length > 0) {
    console.log("止血线残留失效条目：");
    list(missingRatchet);
  }
  console.log(`巨型文件止血线可下调收紧条目（上限 >3000 且富余 ≥250 行）${slackRatchet.length} 个：`);
  list(slackRatchet, 20);
}

const allowDead = [...rsText.entries()].flatMap(([f, t]) =>
  t
    .split("\n")
    .map((l, i) => (/^\s*#\[allow\(dead_code\)\]/.test(l) ? `${f}:${i + 1}` : null))
    .filter(Boolean),
);
console.log(`无条件 #[allow(dead_code)] ${allowDead.length} 处（逐个核对是否在藏死代码）：`);
list(allowDead);
console.log(
  "\n编译告警不在本脚本里：另跑 `cargo build --workspace`、`cargo test --workspace --no-run`（src-tauri 下）与 `npm run typecheck`。",
);
