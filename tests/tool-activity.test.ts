import assert from "node:assert/strict";
import test from "node:test";
import { activityFile, commandCategory, foldUnchanged, lineDiff, parsePatch, resultStatus, splitPath, toolActivities } from "../src/tool-activity.ts";

const CWD = "/Users/me/proj";
const one = (name: string | null, input: unknown) => {
  const list = toolActivities(name, typeof input === "string" ? input : JSON.stringify(input), CWD);
  assert.equal(list.length, 1, JSON.stringify(list));
  return list[0];
};

test("编辑：文件名 + 工作目录内的相对目录 + 增删行数（只算真正改了的行）", () => {
  const a = one("Edit", {
    file_path: "/Users/me/proj/src/components/LitWatchCard.tsx",
    old_string: "a\nb\nc\nd",
    new_string: "a\nB\nc\nD",
  });
  assert.equal(a.kind, "edit");
  assert.equal(a.verb, "编辑");
  assert.equal(a.target, "LitWatchCard.tsx");
  assert.equal(a.dir, "src/components/");
  assert.equal(a.added, 2);
  assert.equal(a.removed, 2);
  assert.deepEqual(
    a.diff?.map((l) => l.op).join(""),
    " -+ -+",
    "中间那行没改，留作上下文",
  );
  // Claude MultiEdit / OpenCode edit / Kimi StrReplaceFile：各家键名不同
  assert.equal(one("MultiEdit", { file_path: "/x/a.ts", edits: [{ old_string: "1", new_string: "2" }, { old_string: "3", new_string: "4\n5" }] }).added, 3);
  assert.equal(one("edit", { filePath: "/Users/me/proj/a.ts", oldString: "x", newString: "y" }).removed, 1);
  const k = one("StrReplaceFile", { path: "/Users/me/proj/b.py", edit: { old: "p", new: "q" } });
  assert.equal(k.kind, "edit");
  assert.equal(k.target, "b.py");
  assert.equal(k.dir, "");
});

test("写入：行数记作新增；工作目录外的家目录路径折成 ~", () => {
  const a = one("Write", { file_path: "/Users/me/Desktop/测试.txt", content: "测试\n" });
  assert.equal(a.kind, "write");
  assert.equal(a.target, "测试.txt");
  assert.equal(a.dir, "~/Desktop/");
  assert.equal(a.added, 1);
  assert.equal(a.removed, null);
  assert.deepEqual(splitPath("C:\\Users\\me\\x\\y.md", null), { name: "y.md", dir: "~/x/" });
});

test("运行：有说明就先说说明，命令放旁边；Codex 的 bash -lc 数组只取命令", () => {
  const a = one("Bash", { command: "npm test 2>&1 | tail -5", description: "跑前端测试" });
  assert.equal(a.kind, "run");
  assert.equal(a.target, "跑前端测试");
  assert.equal(a.note, "npm test 2>&1 | tail -5");
  assert.equal(a.command, "npm test 2>&1 | tail -5");
  const c = one("shell", { command: ["bash", "-lc", "cargo test"], workdir: "/x" });
  assert.equal(c.target, "cargo test");
  assert.equal(c.note, null);
  // 只读命令归进查阅（2026-10-20，docs/design-chat-structured-channels.md §4）：读文件写文件名、原命令放旁边
  const r = one("exec_command", { cmd: "cat a.md" });
  assert.equal(r.kind, "read");
  assert.equal(r.target, "a.md");
  assert.equal(r.note, "cat a.md");
  assert.equal(r.command, "cat a.md");
});

test("Codex 旁路的条目：commandExecution 剥掉 shell 外壳，fileChange 按文件说新建 / 编辑 / 删除（2026-10-21）", () => {
  const run = one("commandExecution", { command: "/bin/zsh -lc 'npm test'" });
  assert.equal(run.kind, "run");
  assert.equal(run.target, "npm test");
  assert.equal(run.command, "/bin/zsh -lc 'npm test'", "展开时仍给原命令");
  // Windows 上套的 PowerShell 外壳同样剥掉
  const ps = one("commandExecution", { command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'npm test'` });
  assert.equal(ps.target, "npm test");
  const changes = toolActivities(
    "fileChange",
    JSON.stringify({ changes: [
      { path: "/w/a.txt", kind: { type: "add" }, diff: "x" },
      { path: "/w/b.txt", kind: "update", diff: "y" },
      { path: "/w/c.txt", kind: { type: "delete" } },
    ] }),
    "/w",
  );
  assert.deepEqual(changes.map((c) => [c.verb, c.target]), [["新建", "a.txt"], ["编辑", "b.txt"], ["删除", "c.txt"]]);
});

test("shell 命令再分类：读 / 搜 / 看目录归查阅，改文件、取网页、其余照旧", () => {
  assert.equal(commandCategory("sed -n '1,120p' src/a.ts"), "read");
  assert.equal(commandCategory("sed -i 's/a/b/' x"), "edit");
  assert.equal(commandCategory("rg -n foo src | head -20"), "search");
  assert.equal(commandCategory("ls -la"), "list");
  assert.equal(commandCategory("cd src && ls"), "list");
  assert.equal(commandCategory("/bin/zsh -lc 'cat a.md'"), "read");
  assert.equal(commandCategory("echo mesa > mesa_probe.txt"), "edit");
  assert.equal(commandCategory("npm test 2>&1 | tail -5"), "other");
  assert.equal(commandCategory("cargo test > /dev/null"), "other");
  assert.equal(commandCategory("rm -rf build"), "edit");
  assert.equal(commandCategory("curl -s https://x.y"), "fetch");
  assert.equal(commandCategory("git status"), "read");
  assert.equal(commandCategory("git commit -m x"), "other");
  const s = one("Bash", { command: "rg -n TODO src", description: "找待办" });
  assert.equal(s.kind, "search");
  assert.equal(s.target, "找待办");
  assert.equal(s.note, "rg -n TODO src");
});

test("Windows：PowerShell 外壳与 cmdlet 也按读 / 搜 / 看目录 / 改 / 取网页分类", () => {
  const pwsh = (c: string) => `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '${c}'`;
  assert.equal(commandCategory(pwsh("Get-Content -Raw src\\main.rs")), "read");
  assert.equal(commandCategory(pwsh("gc README.md")), "read");
  assert.equal(commandCategory(pwsh("Select-String -Path *.rs -Pattern TODO")), "search");
  assert.equal(commandCategory(pwsh("Get-ChildItem -Recurse src")), "list");
  assert.equal(commandCategory(pwsh("Set-Content a.txt hi")), "edit");
  assert.equal(commandCategory(pwsh("echo mesa > mesa_probe.txt")), "edit");
  assert.equal(commandCategory(pwsh("cargo build > $null")), "other", "> $null 是丢弃输出");
  assert.equal(commandCategory(pwsh("Invoke-WebRequest https://x.y")), "fetch");
  assert.equal(commandCategory(pwsh("C:\\tools\\rg.exe -n foo src")), "search");
  assert.equal(commandCategory("powershell.exe -NoProfile -Command \"rg -n foo\""), "search");
  // 没有 PowerShell 外壳时别名不认（macOS 的 type 是 shell 内建，不算读文件）
  assert.equal(commandCategory("type ls"), "other");
  // cmd 内建不带外壳也认（Qwen 在 Windows 上删文件的原样命令）；Unix 上没有同名别义
  assert.equal(commandCategory('del "C:\\Users\\me\\proj\\notes.txt"'), "edit");
  assert.equal(commandCategory("copy a.txt b.txt"), "edit");
  assert.equal(commandCategory("dir /b"), "list");
  // 数组形态（Codex shell 工具）
  const r = one("shell", { command: ["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-Command", "Get-Content a.md"] });
  assert.equal(r.command, "Get-Content a.md");
});

test("Codex 脚本模式：从 tools.exec_command({cmd}) 里取出命令", () => {
  const script =
    'const r = await tools.exec_command({cmd:"sed -n \'1,20p\' \\"a b.md\\" && ls","workdir":"/w"});\ntext(r.output);\n' +
    'await tools.exec_command({cmd:"git status"});';
  const a = one("exec", script);
  assert.equal(a.kind, "run");
  assert.equal(a.target, "sed -n '1,20p' \"a b.md\" && ls");
  assert.equal(a.note, "还有 1 条");
  assert.equal(one("exec", "text('hi')").target, "运行脚本");
});

test("补丁：一次改多个文件拆成多行，新建 / 删除分开说", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@ fn a",
    " keep",
    "-old",
    "+new",
    "+more",
    "*** Add File: docs/b.md",
    "+# 标题",
    "+正文",
    "*** Delete File: tmp/c.txt",
    "*** End Patch",
  ].join("\n");
  const list = toolActivities("apply_patch", patch, CWD);
  assert.deepEqual(
    list.map((a) => [a.verb, a.target, a.dir, a.added, a.removed]),
    [
      ["编辑", "a.ts", "src/", 2, 1],
      ["新建", "b.md", "docs/", 2, 0],
      ["删除", "c.txt", "tmp/", null, null],
    ],
  );
  assert.equal(parsePatch(patch.replace(/\n/g, "\\n")).length, 3, "脚本里转义过的补丁也认");
});

test("shell 里调 apply_patch：bash heredoc 当改文件画差异，PowerShell 里调的不算（Codex 接不住、文件没改）", () => {
  // 2026-10-20 Windows 实跑 Codex 0.163 的原样参数
  const heredoc = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: notes.txt\n@@\n-banana\n+blueberry\n*** End Patch\nPATCH";
  const viaBash = toolActivities("exec_command", JSON.stringify({ cmd: heredoc, shell: "bash", workdir: CWD }), CWD, true);
  assert.deepEqual(
    viaBash.map((a) => [a.kind, a.target, a.added, a.removed]),
    [["edit", "notes.txt", 1, 1]],
  );
  // mac 上不带 shell 参数（默认就是 zsh / bash）
  assert.equal(toolActivities("exec_command", JSON.stringify({ cmd: heredoc }), CWD)[0].kind, "edit");
  // Windows 不带 shell = PowerShell；显式 powershell 也一样
  const ps = 'apply_patch "*** Begin Patch\\r\\n*** Add File: notes.txt\\r\\n+apple\\r\\n*** End Patch"';
  assert.equal(toolActivities("exec_command", JSON.stringify({ cmd: ps }), CWD, true)[0].kind, "run");
  assert.equal(toolActivities("exec_command", JSON.stringify({ cmd: heredoc, shell: "powershell" }), CWD)[0].kind, "run");
  // 补丁前后串了别的命令：Codex 不接（bash 里 apply_patch 不在 PATH，实跑报 command not found）
  for (const cmd of [`mkdir -p src && ${heredoc}`, `${heredoc}\npython count.py`]) {
    assert.equal(toolActivities("exec_command", JSON.stringify({ cmd, shell: "bash" }), CWD, true)[0].kind, "run", cmd);
  }
  // argv 形式（Codex 文档里的写法）
  const argv = toolActivities("shell", JSON.stringify({ command: ["apply_patch", "*** Begin Patch\n*** Add File: a.md\n+hi\n*** End Patch"] }), CWD);
  assert.deepEqual(argv.map((a) => [a.verb, a.target, a.added]), [["新建", "a.md", 1]]);
});

test("命令自带 workdir：补丁里的相对路径按它补全，点开预览不落到会话目录", () => {
  // 2026-11-18 实测：随手聊目录在 scratch，Codex 在桌面 workdir 里 apply_patch，补丁只写了文件名
  const patch = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: Mesa.html\n@@\n-a\n+b\n*** End Patch\nPATCH";
  const script = `text(await tools.exec_command({cmd:\`${patch}\`,workdir:"/Users/me/Desktop",max_output_tokens:500}))`;
  const [s] = toolActivities("exec", script, CWD);
  assert.deepEqual([s.kind, s.target, s.path], ["edit", "Mesa.html", "/Users/me/Desktop/Mesa.html"]);
  assert.deepEqual(activityFile(s, CWD), { path: "/Users/me/Desktop/Mesa.html", root: "/Users/me/Desktop", line: null });
  const [e] = toolActivities("exec_command", JSON.stringify({ cmd: patch, workdir: "/Users/me/Desktop" }), CWD);
  assert.equal(e.path, "/Users/me/Desktop/Mesa.html");
  // 相对的 workdir 接在会话目录下
  const [r] = toolActivities("exec_command", JSON.stringify({ cmd: patch, workdir: "site" }), CWD);
  assert.equal(r.path, `${CWD}/site/Mesa.html`);
  // 两条命令 workdir 不一样（或有一条没写）：不猜，照旧按会话目录
  const mixed = `${script}\nawait tools.exec_command({cmd:"ls"})`;
  assert.equal(toolActivities("exec", mixed, CWD)[0].path, "Mesa.html");
});

test("搜索 / 读取 / 网页 / MCP / 认不出的工具", () => {
  const g = one("Grep", { pattern: "connIssue", path: "/Users/me/proj/src" });
  assert.deepEqual([g.kind, g.target, g.note], ["search", "connIssue", "src"]);
  const r = one("read_file", { absolute_path: "/Users/me/proj/README.md" });
  assert.deepEqual([r.kind, r.target, r.dir], ["read", "README.md", ""]);
  const w = one("WebFetch", { url: "https://docs.example.com/a/b", prompt: "x" });
  assert.deepEqual([w.verb, w.target], ["打开网页", "docs.example.com"]);
  assert.deepEqual([one("WebSearch", { query: "GLM 限额" }).verb, one("WebSearch", { query: "GLM 限额" }).target], ["搜索网页", "GLM 限额"]);
  const m = one("mcp__consensus__search", { query: "x" });
  assert.deepEqual([m.kind, m.target, m.note], ["mcp", "search", "consensus"]);
  const o = one("FancyTool", { foo: 1 });
  assert.deepEqual([o.kind, o.verb, o.target], ["other", "调用", "FancyTool"]);
  assert.equal(one("TodoWrite", { todos: [{}, {}, {}] }).target, "3 项");
});

test("结果状态只看开头：报错 / 非零退出 / 被拒绝 / 中断；文件正文里碰巧有 Error 不算", () => {
  assert.equal(resultStatus("<tool_use_error>File has not been read yet</tool_use_error>"), "failed");
  assert.equal(resultStatus("Exit code 1\nnpm ERR! missing script"), "failed");
  assert.equal(resultStatus("Chunk ID: 1\nProcess exited with code 2\nOutput:"), "failed");
  assert.equal(
    resultStatus("The user doesn't want to proceed with this tool use. The tool use was rejected"),
    "denied",
  );
  assert.equal(resultStatus("[Request interrupted by user for tool use]"), "interrupted");
  assert.equal(resultStatus("     1\timport x\n     2\tthrow new Error: boom"), "ok");
  assert.equal(resultStatus("Process exited with code 0\nok"), "ok");
  assert.equal(resultStatus(null), "ok");
});

test("行级差异：首尾相同的行收成上下文，远处折成 ⋯", () => {
  const before = ["1", "2", "3", "4", "5", "6"].join("\n");
  const after = ["1", "2", "3", "4x", "5", "6"].join("\n");
  const d = lineDiff(before, after);
  assert.deepEqual(
    d.map((l) => `${l.op}${l.text}`),
    ["~", " 2", " 3", "-4", "+4x", " 5", " 6"],
  );
  assert.deepEqual(lineDiff("", "a\nb").map((l) => l.op), ["+", "+"]);
});

test("splitPath：Windows 下工作目录内判定跨大小写/分隔符/verbatim（isWindows 显式传入）", () => {
  const cwd = String.raw`C:\Users\Me\Proj`;
  assert.deepEqual(splitPath(String.raw`c:\users\me\proj\src\a.ts`, cwd, true), { name: "a.ts", dir: "src/" });
  assert.deepEqual(splitPath(String.raw`\\?\C:\Users\Me\Proj\b.md`, cwd, true), { name: "b.md", dir: "" });
  // 段边界：Proj2 不在 Proj 内
  assert.deepEqual(splitPath(String.raw`C:\Users\Me\Proj2\c.md`, cwd, true), { name: "c.md", dir: "~/Proj2/" });
  // 缺省大小写敏感（旧口径）：大小写不同不算工作目录内
  assert.equal(splitPath("c:/users/me/proj/a.ts", cwd).dir, "c:/users/me/proj/");
  const list = toolActivities("Read", JSON.stringify({ file_path: String.raw`c:\users\me\proj\src\a.ts` }), cwd, true);
  assert.equal(list[0].dir, "src/");
});

test("activityFile：读 / 写 / 改的文件能点开预览；项目外取文件所在目录作根；带起始行", () => {
  const inProj = one("Read", { file_path: `${CWD}/manuscript/draft.md`, offset: 120 });
  assert.deepEqual(activityFile(inProj, CWD), { path: `${CWD}/manuscript/draft.md`, root: CWD, line: 120 });
  // /tmp 里的中间图：根取所在目录，后端预览按它放行
  const tmp = one("Read", { file_path: "/tmp/view/fig3.jpg" });
  assert.deepEqual(activityFile(tmp, CWD), { path: "/tmp/view/fig3.jpg", root: "/tmp/view", line: null });
  // 相对路径按会话目录补全；没有会话目录就不给
  const rel = one("Write", { file_path: "notes/a.md", content: "x" });
  assert.equal(activityFile(rel, CWD)?.path, `${CWD}/notes/a.md`);
  assert.equal(activityFile(rel, null), null);
  // shell 里 cat 的文件同样能点
  const cat = one("Bash", { command: "cat src/a.ts" });
  assert.equal(activityFile(cat, CWD)?.path, `${CWD}/src/a.ts`);
  // 搜索、运行、删除、没有文件的读取都不给
  assert.equal(activityFile(one("Grep", { pattern: "x" }), CWD), null);
  assert.equal(activityFile(one("Bash", { command: "npm test" }), CWD), null);
  assert.equal(activityFile(one("Read", {}), CWD), null);
  // Windows：相对路径用反斜杠补全，盘符路径原样
  const win = toolActivities("Read", JSON.stringify({ file_path: String.raw`D:\tmp\a.png` }), String.raw`C:\proj`, true)[0];
  assert.deepEqual(activityFile(win, String.raw`C:\proj`, true), { path: String.raw`D:\tmp\a.png`, root: String.raw`D:\tmp`, line: null });
});

test("lineDiff：context=Infinity 摊开全文，不出 ⋯", () => {
  const before = ["a", "b", "c", "d", "e", "f", "x", "g"].join("\n");
  const after = ["a", "b", "c", "d", "e", "f", "y", "g"].join("\n");
  const lines = lineDiff(before, after, { context: Infinity });
  assert.equal(lines.some((line) => line.op === "~"), false);
  assert.equal(lines.filter((line) => line.op === " ").length, 7);
});

test("lineDiff：中段超过 maxCells 时整段删加并报 onCoarse", () => {
  let coarse = false;
  const lines = lineDiff("a\nb\nc", "x\ny\nz", { maxCells: 4, onCoarse: () => { coarse = true; } });
  assert.equal(coarse, true);
  assert.deepEqual(lines.map((line) => line.op), ["-", "-", "-", "+", "+", "+"]);
});

test("foldUnchanged：中段未改的长串也折成一个 ⋯", () => {
  const lines = lineDiff(
    ["1", "2", "3", "4", "5", "6", "7", "8", "9"].join("\n"),
    ["X", "2", "3", "4", "5", "6", "7", "8", "Y"].join("\n"),
    { context: Infinity },
  );
  const folded = foldUnchanged(lines, 1);
  assert.deepEqual(folded.map((line) => line.op + line.text), ["-1", "+X", " 2", "~", " 8", "-9", "+Y"]);
});

test("Antigravity CLI PascalCase 工具块与结果状态识别", () => {
  const edit = one("edit_file", {
    Path: `${CWD}/src/live-reply.ts`,
    Target: "const a = 1;\nconst b = 2;",
    Replacement: "const a = 1;\nconst b = 3;\nconst c = 4;",
  });
  assert.equal(edit.kind, "edit");
  assert.equal(edit.target, "live-reply.ts");
  assert.equal(edit.dir, "src/");
  assert.equal(edit.added, 2);
  assert.equal(edit.removed, 1);
  assert.equal(activityFile(edit, CWD)?.path, `${CWD}/src/live-reply.ts`);

  const multi = one("multi_replace_file_content", {
    TargetFile: `${CWD}/src/a.ts`,
    ReplacementChunks: [
      { TargetContent: "x", ReplacementContent: "y\nz" },
      { TargetContent: "m", ReplacementContent: "n" },
    ],
  });
  assert.equal(multi.kind, "edit");
  assert.equal(multi.added, 3);
  assert.equal(multi.removed, 2);

  const write = one("write_file", { Path: `${CWD}/notes/todo.md`, Content: "# 标题\n正文" });
  assert.equal(write.kind, "write");
  assert.equal(write.added, 2);

  const read = one("read_file", { Path: `${CWD}/src/main.ts`, StartLine: 42, EndLine: 80 });
  assert.equal(read.kind, "read");
  assert.deepEqual(activityFile(read, CWD), { path: `${CWD}/src/main.ts`, root: CWD, line: 42 });

  const cmd = one("run_command", { CommandLine: "cargo test --lib", toolSummary: "Run unit tests" });
  assert.equal(cmd.kind, "run");
  assert.equal(cmd.target, "Run unit tests");
  assert.equal(cmd.note, "cargo test --lib");
  assert.equal(cmd.command, "cargo test --lib");

  const sub = one("invoke_subagent", { Role: "Codebase Researcher", Prompt: "查找会话目录" });
  assert.equal(sub.kind, "task");
  assert.equal(sub.target, "Codebase Researcher");

  const ask = one("ask_question", { questions: [{ question: "选哪个方案？", options: ["A", "B"] }] });
  assert.equal(ask.kind, "ask");
  assert.equal(ask.target, "选哪个方案？");

  assert.equal(resultStatus("Command exited with code 0.\n\nCommand output:\nok"), "ok");
  assert.equal(resultStatus("Command exited with code 2.\n\nCommand output:\nerr"), "failed");
  assert.equal(resultStatus("Encountered error in tool execution: file not found"), "failed");
  assert.equal(resultStatus("The user denied permission to run this command."), "denied");
});

test("Codex 的搜索、画图、指挥子 Agent 各有说法", () => {
  const one = (name: string, input: unknown) => {
    const a = toolActivities(name, JSON.stringify(input), null)[0];
    return [a.kind, a.verb, a.target];
  };
  assert.deepEqual(one("web_search", { query: "mesa" }), ["web", "搜索网页", "mesa"]);
  assert.deepEqual(one("image_generation", { prompt: "a dot" }), ["other", "生成图片", "a dot"]);
  assert.deepEqual(one("spawn_agent", { task_name: "lit", message: "查三篇文献" }), ["task", "子任务", "lit"]);
  assert.deepEqual(one("wait_agent", { timeout_ms: 1000 }), ["task", "等待子任务", ""]);
  assert.deepEqual(one("close_agent", {}), ["task", "结束子任务", ""]);
});
