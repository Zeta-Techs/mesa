#!/usr/bin/env node
// mesa-neat 只读盘点：规则体量、工作区、根目录残留、文档死路径、代码地图覆盖、无调用方命令、
// 前端死导出、两边同步缺守护、记忆索引。不改任何文件。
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
const rel = (p) => path.relative(root, p).split(path.sep).join("/");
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

// ---------- 1. 规则与工作区 ----------
section("规则与工作区");
const agentsBytes = fs.statSync(path.join(root, "AGENTS.md")).size;
console.log(`AGENTS.md ${agentsBytes} 字节 / 上限 22528（${Math.round((agentsBytes / 22528) * 100)}%）`);
for (const f of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "GEMINI.md"]) {
  if (exists(f)) console.log(`! 存在 ${f}：Claude Code 会改读它、不再读 AGENTS.md`);
}
console.log(`分支 ${git("branch", "--show-current")}`);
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
    // architecture.md §10 是决策日志（历史），旧路径照留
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

// ---------- 4. 代码地图覆盖 ----------
section("代码地图 docs/code-structure.md 覆盖");
const codeMap = read("docs/code-structure.md");
const srcFiles = [
  ...walk("src", [".ts", ".tsx"]).filter((f) => !f.endsWith(".d.ts") && !f.startsWith("src/generated/")),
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
const allNames = new Set(
  [
    ...walk("src", [".ts", ".tsx"]),
    ...walk("src-tauri", [".rs"]),
    ...walk("scripts", [".mjs", ".js", ".py", ".sh", ".ts"]),
    ...walk("tests", [".ts"]),
  ].map((f) => path.basename(f)),
);
const staleEntries = [];
codeMap.split("\n").forEach((line, i) => {
  const m = /^\s*([\w.-]+\.(?:tsx?|rs|mjs|py))\s+#/.exec(line);
  if (m && !allNames.has(m[1])) staleEntries.push(`docs/code-structure.md:${i + 1} ${m[1]}`);
});
console.log(`条目对应的文件已不存在 ${staleEntries.length} 个：`);
list(staleEntries);

// ---------- 5. Tauri 命令 ----------
section("Tauri 命令");
const libRs = read("src-tauri/src/lib.rs");
const hStart = libRs.indexOf("generate_handler![");
const handler = libRs.slice(hStart, libRs.indexOf("])", hStart));
const registered = [
  ...new Set(
    [...handler.matchAll(/([A-Za-z_][\w:]*)\s*,?\s*$/gm)]
      .map((m) => m[1].split("::").pop())
      .filter((n) => /^[a-z][a-z0-9_]*$/.test(n)),
  ),
];
const rsFiles = [...walk("src-tauri/src", [".rs"]), ...walk("src-tauri/crates", [".rs"])];
const rsText = new Map(rsFiles.map((f) => [f, read(f)]));
const declared = new Set();
for (const t of rsText.values()) {
  for (const m of t.matchAll(/#\[tauri::command[^\]]*\]\s*(?:pub(?:\([\w]+\))?\s+)?(?:async\s+)?fn\s+([a-z_0-9]+)/g)) declared.add(m[1]);
}
const callerBlob = [
  ...walk("src", [".ts", ".tsx", ".html"]).filter((f) => !f.startsWith("src/generated/")),
  ...walk("tests", [".ts"]),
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
  keepText.some((l, i) => l.includes(n) && keepText.slice(Math.max(0, i - 3), i + 4).join("\n").match(/只藏不删|保留为|先不删/));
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
const tsFiles = walk("src", [".ts", ".tsx"]).filter((f) => !f.endsWith(".d.ts") && !f.startsWith("src/generated/"));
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
const testWords = new Set(walk("tests", [".ts"]).flatMap((f) => read(f).match(ident) ?? []));
const EXPORT_RE = /^export\s+(?:async\s+)?(?:function\*?|const|let|class|enum|type|interface)\s+([A-Za-z_$][\w$]*)/gm;
const deadExports = [];
const testOnly = [];
for (const [f, t] of tsText) {
  if (!f.startsWith("src/") || f.startsWith("src/generated/")) continue;
  for (const m of t.matchAll(EXPORT_RE)) {
    const uses = where.get(m[1]) ?? new Map();
    const elsewhere = [...uses].some(([g, c]) => g !== f && c > 0);
    if (elsewhere || (uses.get(f) ?? 0) > 1) continue;
    (testWords.has(m[1]) ? testOnly : deadExports).push(`${f} ${m[1]}`);
  }
}
const entryHtml = ["index.html", "vite.config.ts", ...walk("src", [".html"])].filter(exists).map(read).join("\n");
const orphanModules = tsFiles.filter((f) => {
  const stem = path.basename(f).replace(/\.tsx?$/, "");
  if (entryHtml.includes(stem)) return false;
  const imp = new RegExp(`(?:from|import)\\s*\\(?\\s*["'][^"']*/${stem.replace(/[.$]/g, "\\$&")}(?:\\.tsx?)?["']`);
  return ![...tsText].some(([g, t]) => g !== f && imp.test(t));
});
console.log(`没有任何源码 import 的模块 ${orphanModules.length} 个（只剩测试或完全无人用）：`);
list(orphanModules);
console.log(`导出了却没有任何地方用（本文件也不用）${deadExports.length} 个：`);
list(deadExports, 120);
console.log(`生产代码不用、只剩测试在引用 ${testOnly.length} 个（连测试一起删，除非是跨端契约）：`);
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

// ---------- 9. 体量观察 ----------
section("体量观察（只报不拆；拆分要单独立项）");
const sized = [...srcFiles]
  .map((f) => [f, read(f).split("\n").length])
  .sort((a, b) => b[1] - a[1])
  .slice(0, 12);
list(sized.map(([f, n]) => `${f} ${n} 行`));
const allowDead = [...rsText.entries()].flatMap(([f, t]) =>
  t
    .split("\n")
    .map((l, i) => (/^\s*#\[allow\(dead_code\)\]/.test(l) ? `${f}:${i + 1}` : null))
    .filter(Boolean),
);
console.log(`无条件 #[allow(dead_code)] ${allowDead.length} 处（逐个核对是否在藏死代码）：`);
list(allowDead);
console.log("\n编译告警不在本脚本里：另跑 `cargo build`、`cargo test --no-run`（src-tauri 下）与 `npm run typecheck`。");
