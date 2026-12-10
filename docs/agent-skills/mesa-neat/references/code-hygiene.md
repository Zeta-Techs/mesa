# 代码与文档收尾：做法与坑

盘点脚本给的是候选，不是判决。每一项动手前按下面核对；删完再跑一遍盘点——删掉一个函数，常让它唯一调用的辅助函数也变死，
一直删到盘点稳定。

## 先查拍板与并行工作树

1. **查拍板**：前端入口撤了不等于功能作废。删命令或一整块功能前，在 `docs/conventions/`、`docs/archive/design/` 和 architecture §10 里搜命令名和功能名，
   看到「只藏不删」「保留为…回落」「先不删」就不删。2026-12-01 实例：学校图书馆内嵌登录窗 10-31 拍板只藏不删，
   三个命令和约 1700 行实现险些被当死代码删掉。
2. **查并行分支 / 工作树**：若盘点第 1 节列出并行工作树（或最近刚有别的分支在并行开发），删/挪跨模块 `pub(crate)` 常量与函数前先 `git log --all -S'符号名' -n 5` 看一眼。
   例：主线并行分支新写了 `crate::git_info::PLATFORM_GIT_CONFIG`，另一分支把常量迁去 `git_exec` 时若不在原模块留一行 `pub(crate) use` 转发，两边各自全绿、合并当场编译报错。

## 无调用方的 Tauri 命令与生成契约

1. `git log -1 --format='%h %ad %s' --date=short -S'"命令名"' -- src` 找到调用方被删的那次提交，读一眼提交说明：
   是功能下线、改走别的命令，还是改成后端内部直接调函数。
2. 在 `src-tauri/src` 和 `src-tauri/crates` 里 `rg -w 命令名`。盘点标了「后端仍有同名引用」的，分清是函数复用还是同名的 SQL 表 / 字段 / 事件名
   （例：`run_events` 既是命令也是表名）。函数被后端别处调用时只删 `#[tauri::command]` 注册和外壳，函数留着。
3. 删：`lib.rs` 里 `generate_handler!` 的那一行、命令函数、只为它存在的 DTO 和辅助函数、前端 `types.ts` 里只为它存在的手写类型、
   `docs/code-structure.md` 与 conventions 里提到它的现行说法（§10 历史条目不改）。
4. **刷新生成契约**：删了命令或动了带 `#[derive(ts_rs::TS)]` 的后端结构体后，运行 `npm run gen:contracts` 重新生成 `src/generated/commands.gen.ts` 与 `src/generated/dto.gen.ts`（`cargo test --lib ts_bindings` 与 `tests/ipc-contract.test.ts` 会只读校验零漂移）。
   注意：`src/generated/` 已被盘点脚本和 `tests/repo-hygiene.test.ts` 排除在命令调用方与导出扫描之外，不会掩盖死命令，也严禁手改 `src/generated/*`。
5. 盘点只认字符串字面量里的命令名。前端用变量拼命令名时（如 `invoke(cmd, …)` / `invokeCommand(cmd, …)`，`cmd` 来自一张表），那张表里的字面量也算调用，
   盘点能认出；真有动态拼接（模板字符串拼出命令名）的，先人工确认。

## 前端死代码与手写重复类型

- **完全没人用的导出**：直接删。类型（`type` / `interface`）也一样。若发现组件文件里私自手写了一份与 `src/generated/dto.gen.ts` / `src/types.ts` 同名的后端 DTO 接口（如局部 `interface GitStatusDto`），删掉局部重复定义、统一从 `src/types.ts` 引入。
- **只剩测试在引用**：生产代码已经不调用，测试在给死代码续命。函数和它的测试用例一起删；整份测试文件只测这些就删整份文件。
- **跨端契约例外**：前后端共读共享夹具（`tests/fixtures/*.json`，如 `src/run-model.ts inferTaskKind`）做对齐校验的导出不能删；前端彻底下线而后端仍用夹具时，只删前端死函数和前端测试，夹具留给后端。
- **没有源码 import 的入库模块**：确认不是独立入口（`index.html`、`src/pet/`、`src/file-viewer/` 下的页面入口、`vite.config.ts` 里列的）后，
  连同名测试整个删，`docs/code-structure.md` 与 `tests/fixtures/file-size-ratchet.json`（若有）条目一起删。`.gitignore` 里忽略的本机调试文件（如 `src/__conv-harness.tsx`）不算入库源码，别碰。
- 删完跑 `npm run typecheck`：`noUnusedLocals` 会报出因此变成未使用的 import 和局部函数，顺着删。
- 删声明用 TypeScript 编译器 API（`node_modules/typescript`）按语法树删，别用正则。
- 清测试的三个坑：① 除了 `import { x }`，还有 `const { x } = await import("../src/…")` 和命名空间导入（注意 Node 22 `--experimental-strip-types` 下测试文件运行时值导入本地 TS 模块要写 `.ts` 后缀）；
  ② 删掉一句后，它定义的变量也死了，后面用到的语句跟着删；删掉的是 `arr.sort(fn)` 这类原地修改时，后面的断言也要一起删；
  ③ 删完只剩构造数据、没有一句 `assert` 的用例是空壳，整条删——先确认它在 HEAD 里本来有 `assert`，别误删靠辅助函数断言的用例。

## Rust 死代码、Workspace 子包与告警

- 搜索与检查范围同时覆盖主包 `src-tauri/src` 与子包 `src-tauri/crates/*`（命令统一带 `--workspace`）。
- 查告警用 `cargo build --workspace` 和 `cargo test --workspace --no-run`（**不要**临时传 `RUSTFLAGS="-D warnings"`，改 `RUSTFLAGS` 会让 Cargo 作废全部 700+ 依赖缓存重编几分钟；直接看输出零 `warning:` 即可，CI 已锁死 `-D warnings`）。
- 按块删代码时要真做词法扫描：`r#"…"#` 原始字符串里常内嵌整段 JS（带大括号和引号），只数大括号会把块边界算错、删坏文件。
- rustc 的死代码分析是传递的：删完命令跑一次 `cargo build --workspace`，连带变死的就报全了，不必一轮轮试。
- 测试构建报「找不到函数」时分两种：测试只测这个死函数——连测试一起删；死函数是测试搭场子的工具（薄包装、构造器、
  读结果的查询）——改成 `#[cfg(test)]`（跨模块测试调用则 `#[cfg(test)] pub(crate)`）留着，别为删它丢掉对活代码的覆盖。包装上挂的行为说明搬到被包装的在用函数上。
- 本机交叉检查 Windows 目标不可行（`ring` 的构建脚本要 Windows 的 C 交叉编译器）。改用静态核对：找出所有
  `#[cfg(windows)]` / `cfg(not(unix))` / `cfg(target_os = "linux")` 块，看待删项有没有在里面被调用。
- 在 macOS 上编译看不到 `#[cfg(windows)]` 下的调用。一个函数在本机报 unused，先 `rg` 全部调用点，看是不是只在别的平台用；
  是的话用 `#[cfg_attr(not(windows), allow(dead_code))]` 这类按平台的标注，不删。
- `#[cfg_attr(test, allow(dead_code))]` 是「只在正式构建里用」，合法。
- 无条件的 `#[allow(dead_code)]` 要么删掉被藏的死代码，要么改成按平台 / 按测试的条件标注并写一句为什么。
- serde 反序列化进来、只为对齐外部格式的结构体字段，读不到也不是死代码。
- unused import / 多余 `mut`：直接修。

## 文档归档、说明书锚点与止血线坑

- **`docs/architecture.md` 死路径守门范围**：`tests/repo-hygiene.test.ts` 只豁免 `## 10.` 一节，到 `## 11.` 会恢复检查——所以 **§1–§9 与 §11–§12** 里的 `docs/design-*.md` 或源码路径一旦搬移删除，必须同步更新，否则 `npm test` 直接报红。
- **设计稿归档（`docs/archive/design/`）**：已完整落地的设计稿，确认其有效规则已写进 `docs/conventions/*.md`（特别留意 `AGENTS.md` 主题索引表有没有直接指着它）后再 `git mv` 到 `docs/archive/design/`，并把现行文档里的引用改指对应 `conventions/*.md` 或归档路径。
- **说明书（`docs/guide/user-guide.md`）两道硬门禁**：
  1. `tests/guide-ui-terms.test.ts` 会校验全书短 `「…」` 界面词条在 `src/` 或 `src-tauri/` 源码中真实存在——改/删界面按钮文案或重写说明书段落后必跑；
  2. `src-tauri/src/project_assistant.rs` 编译期嵌入说明书，丢弃 `< 12` 字的短行，并硬断言 35 个 `GUIDE_TOPICS` 标题与段首 `**加粗引导句**`（粗体段与下方列表之间不能空行）及 `### 9.7` → `### 9.8` 标题层级——动了说明书结构或小标题必跑 `cd src-tauri && cargo test --lib project_assistant::tests`。
- **更新日志归档（`docs/archive/CHANGELOG-*.md`）**：`CHANGELOG.md` 只留顶部 `## 未发布` 与最近 3 个已发布版本；搬移更早版本进 `docs/archive/CHANGELOG-*.md` 后跑 `tests/release-notes.test.ts`，确保 `scripts/release-notes.mjs` 对老 tag 能从归档文件取到说明而不误回落到 `## 未发布`。
- **大文件止血线（`tests/fixtures/file-size-ratchet.json`）**：只降不升。Rust 文件按 `#[cfg(test)] mod tests` 之前的生产代码行数计；删死代码减重明显时顺手收紧上限，删文件时同步删键。

## 不要做的

- 不拆巨型文件、不拆新 Cargo 子包、不搬目录、不改名、不引入新的抽象层或「统一封装」——整理只减不增。
- 不为了让告警消失加 `allow`，不注释掉测试或上调止血线阈值。
- 不删看起来旧、但盘点没列出的代码：没有证据就不动。

## 验证

- 纯文档/归档对齐：跑 `node --experimental-strip-types --import ./tests/dom-safe-assert.ts --test tests/repo-hygiene.test.ts tests/guide-ui-terms.test.ts tests/release-notes.test.ts`（动了 `user-guide.md` 标题或加粗引导句加跑 `cd src-tauri && cargo test --lib project_assistant::tests`）。
- 删命令、删导出等代码改动属于跨模块改动，按 `AGENTS.md` 跑全量：`npm test`、`npm run build`、`cd src-tauri && cargo test --workspace`。
- Rust 改动前确认 Mesa Dev 没在跑（盘点第一节会说）。
