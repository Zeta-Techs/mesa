/**
 * 仓库代码卫生自动看门狗（防死代码回潮、防代码地图失真、防文档死路径、防大文件继续膨胀）。
 * 纯本地文件扫描（不拉子进程、不碰网络），在 npm test 中秒级运行。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = process.cwd();
const SKIP_DIRS = new Set(["node_modules", "target", "dist", ".git", "gen"]);

function read(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function exists(relPath: string): boolean {
  return fs.existsSync(path.join(ROOT, relPath));
}

function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name).split(path.sep).join("/");
    if (e.isDirectory()) out.push(...walk(p, exts));
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

/** `.gitignore` 明确钉死不入库的本地调试源文件（本机可有、CI 没有，两边都不算入仓源码） */
const LOCAL_IGNORED_SRC = new Set(
  exists(".gitignore")
    ? read(".gitignore")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("src/") && !l.startsWith("#"))
    : [],
);
const LOCAL_IGNORED_BASENAMES = new Set([...LOCAL_IGNORED_SRC].map((p) => path.basename(p)));

/** 规范明确声明保留、前端当前不直接 invoke 的后端命令白名单 */
const ALLOWED_UNCALLED_TAURI_COMMANDS = new Set([
  "pty_native_log", // docs/conventions/terminal.md：后端环形缓冲保留未动
  "inst_open_login", // 2026-10-31 拍板：机构登录前端入口只藏不删
  "inst_open_url",
  "inst_capture_session",
]);

/** 前后端共读夹具契约、生产代码不直接调用但测试必须保留对齐校验的前端导出 */
const ALLOWED_CONTRACT_TEST_ONLY_EXPORTS = new Set([
  "src/run-model.ts inferTaskKind", // 与 runs.rs 共读 tests/fixtures/run-task-kind.json
]);

test("AGENTS.md 体积守在 22KB 硬上限内，且无覆盖它的同名规则文件", () => {
  const bytes = fs.statSync(path.join(ROOT, "AGENTS.md")).size;
  assert.ok(
    bytes <= 22528,
    `AGENTS.md 当前 ${bytes} 字节，超出 22528 字节（22KB）硬上限；请把领域细则拆进 docs/conventions/*.md`,
  );
  for (const shadow of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "GEMINI.md"]) {
    assert.ok(
      !exists(shadow),
      `仓库内存在 ${shadow}，会导致 Agent 忽略 AGENTS.md 主规则文件`,
    );
  }
});

test("现行规范与说明文档无失效文件路径或损坏相对链接", () => {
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
  const deadPaths: string[] = [];

  for (const doc of liveDocs) {
    const lines = read(doc).split("\n");
    let history = false;
    let fence = false;
    lines.forEach((line, i) => {
      // architecture.md §10（及历史归档段）保留当时路径，不按现行文件追查
      if (doc === "docs/architecture.md" && /^## /.test(line)) {
        history = /^## 10\./.test(line);
      }
      if (/^\s*```/.test(line)) fence = !fence;
      if (history) return;
      if (!guideDocs.includes(doc)) {
        for (const m of line.matchAll(PATH_RE)) {
          const p = m[1].replace(/[.,;:]+$/, "");
          if (/[*<{]/.test(p) || LOCAL_IGNORED_SRC.has(p) || exists(p)) continue;
          const idx = m.index ?? 0;
          if (/github\.com\/\S*\s*\S{0,6}$/.test(line.slice(Math.max(0, idx - 40), idx))) continue;
          deadPaths.push(`${doc}:${i + 1} → ${p}`);
        }
      }
      if (fence) return;
      for (const m of line.replace(/`[^`]*`/g, "").matchAll(LINK_RE)) {
        const target = decodeURIComponent(m[1]);
        if (/[*<{]/.test(target) || /^(\.\.\/)+(releases|issues|pulls)\b/.test(target)) continue;
        if (!/[/.]/.test(target)) continue;
        const abs = path.resolve(path.dirname(path.join(ROOT, doc)), target);
        if (!fs.existsSync(abs)) deadPaths.push(`${doc}:${i + 1} → 链接 ${target}`);
      }
    });
  }

  assert.deepEqual(
    deadPaths,
    [],
    `现行文档存在指向已删除/移动文件的死路径，请同步更新文档：\n${deadPaths.join("\n")}`,
  );
});

test("代码地图 docs/code-structure.md 与前后端源文件保持 1:1 双向对齐", () => {
  const codeMap = read("docs/code-structure.md");
  const srcFiles = [
    ...walk("src", [".ts", ".tsx"]).filter(
      (f) => !f.endsWith(".d.ts") && !f.startsWith("src/generated/") && !LOCAL_IGNORED_SRC.has(f),
    ),
    ...walk("src-tauri/src", [".rs"]),
    ...walk("src-tauri/crates", [".rs"]),
  ];
  const mapWord = (name: string) =>
    new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`, "m");

  const unmapped = srcFiles.filter((f) => {
    const base = path.basename(f);
    if (base === "mod.rs" || base === "tests.rs" || /_tests\.rs$/.test(base)) return false;
    return !mapWord(base).test(codeMap);
  });
  assert.deepEqual(
    unmapped,
    [],
    `以下新增源文件未登记进 docs/code-structure.md：\n${unmapped.join("\n")}`,
  );

  const allNames = new Set([
    ...[
      ...walk("src", [".ts", ".tsx"]),
      ...walk("src-tauri", [".rs"]),
      ...walk("scripts", [".mjs", ".js", ".py", ".sh", ".ts"]),
      ...walk("tests", [".ts"]),
    ].map((f) => path.basename(f)),
    ...LOCAL_IGNORED_BASENAMES,
  ]);

  const staleEntries: string[] = [];
  codeMap.split("\n").forEach((line, i) => {
    const m = /^\s*([\w.-]+\.(?:tsx?|rs|mjs|py))\s+#/.exec(line);
    if (m && !allNames.has(m[1])) staleEntries.push(`docs/code-structure.md:${i + 1} ${m[1]}`);
  });
  assert.deepEqual(
    staleEntries,
    [],
    `docs/code-structure.md 中仍有已删除文件的残留条目：\n${staleEntries.join("\n")}`,
  );
});

test("Tauri 命令无漏注册、无悬空死命令，且后端无偷藏死代码的无条件 #[allow(dead_code)]", () => {
  const libRs = read("src-tauri/src/lib.rs");
  const hStart = libRs.indexOf("generate_handler![");
  assert.ok(hStart >= 0, "src-tauri/src/lib.rs 缺少 generate_handler!");
  const handler = libRs.slice(hStart, libRs.indexOf("])", hStart));
  const registered = [
    ...new Set(
      [...handler.matchAll(/([A-Za-z_][\w:]*)\s*,?\s*$/gm)]
        .map((m) => m[1].split("::").pop() ?? "")
        .filter((n) => /^[a-z][a-z0-9_]*$/.test(n)),
    ),
  ];

  const rsFiles = [...walk("src-tauri/src", [".rs"]), ...walk("src-tauri/crates", [".rs"])];
  const rsText = new Map(rsFiles.map((f) => [f, read(f)]));
  const declared = new Set<string>();
  const unconditionalAllowDead: string[] = [];

  for (const [f, t] of rsText) {
    for (const m of t.matchAll(
      /#\[tauri::command[^\]]*\]\s*(?:pub(?:\([\w]+\))?\s+)?(?:async\s+)?fn\s+([a-z_0-9]+)/g,
    )) {
      declared.add(m[1]);
    }
    t.split("\n").forEach((line, idx) => {
      if (/^\s*#\[allow\(dead_code\)\]/.test(line)) {
        unconditionalAllowDead.push(`${f}:${idx + 1}`);
      }
    });
  }

  const unregistered = [...declared].filter((n) => !registered.includes(n));
  assert.deepEqual(
    unregistered,
    [],
    `声明了 #[tauri::command] 却未在 lib.rs generate_handler! 注册：\n${unregistered.join("\n")}`,
  );

  const callerBlob = [
    ...walk("src", [".ts", ".tsx", ".html"]).filter(
      (f) => !f.startsWith("src/generated/") && !LOCAL_IGNORED_SRC.has(f),
    ),
    ...walk("tests", [".ts"]).filter((f) => f !== "tests/repo-hygiene.test.ts"),
    ...walk("scripts", [".mjs", ".js", ".py", ".sh"]),
    ...walk("src-tauri/resources", [".py", ".js", ".md", ".json"]),
    "index.html",
  ]
    .filter(exists)
    .map(read)
    .join("\n");

  const uncalled = registered.filter(
    (n) => !ALLOWED_UNCALLED_TAURI_COMMANDS.has(n) && !new RegExp(`["'\`]${n}["'\`]`).test(callerBlob),
  );
  assert.deepEqual(
    uncalled,
    [],
    `以下 Tauri 命令在前端/测试/脚本/内置技能中均无调用方，请连同关联死代码清理（若属拍板保留请登记白名单并写明依据）：\n${uncalled.join("\n")}`,
  );

  assert.deepEqual(
    unconditionalAllowDead,
    [],
    `禁止使用无条件 #[allow(dead_code)] 掩盖死代码（平台/测试专属请用 #[cfg_attr(..., allow(dead_code))]）：\n${unconditionalAllowDead.join("\n")}`,
  );
});

test("前端无孤儿源码模块、无未引用导出、无仅测试引用的非契约死导出", () => {
  const tsFiles = walk("src", [".ts", ".tsx"]).filter(
    (f) => !f.endsWith(".d.ts") && !f.startsWith("src/generated/") && !LOCAL_IGNORED_SRC.has(f),
  );
  const tsText = new Map(
    [
      ...tsFiles,
      ...walk("src/generated", [".ts"]),
      ...walk("scripts", [".ts", ".tsx", ".mjs", ".js"]),
    ].map((f) => [f, read(f)]),
  );

  const ident = /[A-Za-z_$][\w$]*/g;
  const where = new Map<string, Map<string, number>>();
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
  const EXPORT_RE =
    /^export\s+(?:async\s+)?(?:function\*?|const|let|class|enum|type|interface)\s+([A-Za-z_$][\w$]*)/gm;

  const deadExports: string[] = [];
  const testOnlyExports: string[] = [];
  for (const [f, t] of tsText) {
    if (!f.startsWith("src/") || f.startsWith("src/generated/")) continue;
    for (const m of t.matchAll(EXPORT_RE)) {
      const sym = m[1];
      const key = `${f} ${sym}`;
      const uses = where.get(sym) ?? new Map();
      const elsewhere = [...uses].some(([g, c]) => g !== f && c > 0);
      if (elsewhere || (uses.get(f) ?? 0) > 1) continue;
      if (testWords.has(sym)) {
        if (!ALLOWED_CONTRACT_TEST_ONLY_EXPORTS.has(key)) testOnlyExports.push(key);
      } else {
        deadExports.push(key);
      }
    }
  }

  const entryHtml = ["index.html", "vite.config.ts", ...walk("src", [".html"])]
    .filter(exists)
    .map(read)
    .join("\n");
  const orphanModules = tsFiles.filter((f) => {
    const stem = path.basename(f).replace(/\.tsx?$/, "");
    if (entryHtml.includes(stem)) return false;
    const imp = new RegExp(
      `(?:from|import)\\s*\\(?\\s*["'][^"']*/${stem.replace(/[.$]/g, "\\$&")}(?:\\.tsx?)?["']`,
    );
    return ![...tsText].some(([g, t]) => g !== f && imp.test(t));
  });

  assert.deepEqual(
    orphanModules,
    [],
    `以下前端模块没有任何生产源码或脚本引用，请删除：\n${orphanModules.join("\n")}`,
  );
  assert.deepEqual(
    deadExports,
    [],
    `以下前端 export 没有任何引用，请去掉 export 或删除死代码：\n${deadExports.join("\n")}`,
  );
  assert.deepEqual(
    testOnlyExports,
    [],
    `以下前端 export 生产代码未用、仅剩测试引用，请连同死代码测试一并清理（跨端夹具契约除外）：\n${testOnlyExports.join("\n")}`,
  );
});

test("生产源码单文件行数止血线：新文件 ≤1200 行，存量巨型文件禁止继续硬塞膨胀", () => {
  const ratchet = JSON.parse(read("tests/fixtures/file-size-ratchet.json")) as {
    newFileMaxLines: number;
    ceilings: Record<string, number>;
  };

  const prodLineCount = (file: string): number => {
    const txt = read(file);
    if (file.endsWith(".rs")) {
      const m = /\n#\[cfg\(test\)\]\s*\nmod\s+tests\b/.exec(txt);
      if (m) return txt.slice(0, m.index).split("\n").length;
    }
    return txt.split("\n").length;
  };

  const files = [
    ...walk("src", [".ts", ".tsx"]).filter(
      (f) => !f.endsWith(".d.ts") && !f.startsWith("src/generated/") && !LOCAL_IGNORED_SRC.has(f),
    ),
    ...[...walk("src-tauri/src", [".rs"]), ...walk("src-tauri/crates", [".rs"])].filter(
      (f) => !f.endsWith("/tests.rs") && !f.endsWith("_tests.rs"),
    ),
  ];

  const violations: string[] = [];
  for (const f of files) {
    const lines = prodLineCount(f);
    const cap = ratchet.ceilings[f] ?? ratchet.newFileMaxLines;
    if (lines > cap) {
      violations.push(
        `${f}: 当前 ${lines} 行 > 上限 ${cap} 行（请将新增子面板/弹窗/独立逻辑拆为独立文件，勿继续往大文件硬塞）`,
      );
    }
  }

  const deletedInRatchet = Object.keys(ratchet.ceilings).filter((f) => !exists(f));
  assert.deepEqual(
    deletedInRatchet,
    [],
    `以下文件已删除或移动，请同步从 tests/fixtures/file-size-ratchet.json 移除：\n${deletedInRatchet.join("\n")}`,
  );
  assert.deepEqual(violations, [], `单文件行数超出止血线：\n${violations.join("\n")}`);
});

test("代码地图标明双端镜像/同口径的前端模块均有跨端对账测试守护", () => {
  const codeMap = read("docs/code-structure.md");
  const entries = new Map<string, string>();
  let cur: string | null = null;
  for (const line of codeMap.split("\n")) {
    const m = /^\s*([\w.-]+\.tsx?)\s+#(.*)$/.exec(line);
    if (m) {
      cur = m[1];
      entries.set(cur, m[2]);
    } else if (cur && /^\s+#/.test(line)) {
      entries.set(cur, (entries.get(cur) ?? "") + line);
    } else {
      cur = null;
    }
  }

  const crossTests = walk("tests", [".ts"])
    .filter((f) => f !== "tests/repo-hygiene.test.ts")
    .map(read)
    .filter((t) => /readFileSync\([^)]*(?:fixtures|src-tauri)/.test(t));

  const guardedBy = (file: string) => {
    const stem = file.replace(/\.tsx?$/, "").replace(/[.$]/g, "\\$&");
    return crossTests.some((t) => new RegExp(`from\\s+["'][^"']*/${stem}(?:\\.tsx?)?["']`).test(t));
  };

  const unguarded: string[] = [];
  for (const [file, text] of entries) {
    if (!/镜像|同口径|改一边|改一侧/.test(text) || !/\.rs\b|后端|Rust|\.py\b/.test(text)) continue;
    if (!guardedBy(file)) unguarded.push(file);
  }

  assert.deepEqual(
    unguarded,
    [],
    `以下在 docs/code-structure.md 标明前后端双端镜像/同口径的模块缺少跨端对账测试（请在 tests/mirror-lists.test.ts 或共读 fixtures 中补齐）：\n${unguarded.join("\n")}`,
  );
});

test("随包 Python 脚本的临时目录都从 scratch_dir 建：tempfile 建的目录在 Windows 的 Codex 沙箱里写不进", () => {
  const bad = walk("src-tauri/resources", [".py"]).filter((f) => {
    const text = read(f);
    const body = text.match(/^def scratch_dir\(prefix\):\n(?:(?: {4}.*)?\n)+/m)?.[0] ?? "";
    return /tempfile\.(?:mkdtemp|TemporaryDirectory)\(/.test(text.replace(body, ""));
  });
  assert.deepEqual(bad, [], `改用 scratch_dir（照 quarto-render/scripts/manuscript_font.py 的写法）：\n${bad.join("\n")}`);
});
