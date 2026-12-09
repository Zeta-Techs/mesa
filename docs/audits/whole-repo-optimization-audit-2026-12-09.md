# Mesa 全仓优化审计（2026-12-09）

> 范围：`src-tauri/src` 全部 Rust、`src` 全部前端、`tests`、构建与依赖、`docs` 全部文档与说明书。只出报告，**未改任何代码**。
> 方法：脚本逐文件扫描（重复实现、风险模式、依赖、死代码、文案对照），再对命中的热点人工精读核实。凡写「已确认」的都有实测或源码行号；写「待核对」的是信号、未下结论。
> 不评：审计期间另一会话正在改协作桌与新建 `src-tauri/src/agent_dispatch.rs`（未提交），这部分只记录与本报告直接相关的一处缺陷（§2.1），不评其余在途代码。
> 本报告是问题与建议清单，**不是已拍板的方案**；要做的项拍板后再进 `docs/architecture.md` §10。

## 0. 一页结论

| 规模 | 数量 |
|---|---|
| Rust | 208 个文件 / 28.3 万行（单 crate）/ 2678 个测试 |
| 前端 | 733 个 ts/tsx / 30.8 万行 / 3558 个测试 |
| Tauri 命令 | 756 个（688 个 async） |
| 文档 | 82 份 md / 5.5 MB；另有说明书截图 28 张 22 MB |

**总体判断**：卫生面（死代码、脱敏、原子写、命令注册、代码地图覆盖）已经做得很好；问题集中在三处：

1. **同一种基础能力各模块各写一份，且加固程度不一**：git 调用、HTTP 出站、跨 Agent 递话、小工具函数。已因此出了一个确定的缺陷（§2.1 中文文件名乱码）。
2. **规模没有被结构消化**：单 crate 28 万行、前端 4 个组件各 7000～9500 行、1668 处字符串 `invoke`、2630 行手写镜像类型。
3. **文档写成了流水账**：说明书 18.7 万字、单段最长近万字、带 300 多处「不再 / 以前 / 改为」式变更口吻；一个拍板同时写进 4～5 份文档。已确认说明书和教程有过时文案（§7）。

**优先级建议**（详见 §8）：

| 档 | 内容 | 量级 |
|---|---|---|
| P0 缺陷 | 中文文件名转义、PTY 锁中毒、说明书已确认的过时文案 | 1～2 天 |
| P1 基础件 | 统一 git 执行器、统一出站客户端、小工具合并、密钥检查合一、派活单内核迁移 `tell` / 委派单、reqwest 合版本 | 1～2 周 |
| P2 持续 | 前后端类型生成、巨型组件拆分、说明书压缩重写、文档单一事实源 | 分批 |
| P3 构建 | Rust 拆 workspace 子 crate | 单独立项 |

---

## 1. 已经做得好的（保持，不要动）

- **死代码几乎为零**：756 个命令全部有调用方；前端死导出 0；无条件 `#[allow(dead_code)]` 0；代码地图缺条目 0、条目指向不存在文件 0（`mesa-neat` 盘点）。只剩 `src/__conv-harness.tsx`（无人 import）与 `src/run-model.ts` 的 `inferTaskKind`（只剩测试引用）两处。
- **脱敏集中**：58 个模块调用 `sessions::redact_sensitive_text`，各处的 `redact_*` 都是它的薄包装。
- **原子写集中**：`storage::atomic_write`（0600、fsync、rename），`profiles::atomic_write` 只是转调；32 + 41 个文件在用。
- **无头调模型集中**在 `ai.rs`（`ai_prompt_impl*`）。
- **生产代码很少 panic 点**：剔除测试后 `unwrap()` 仅 151 处，集中在 `workspaces/scenarios.rs`（开发场景）与 `pty.rs`（见 §2.2）；前端 0 个 `any`、`console.*` 仅 2 处。
- **进程启动基本合规**：裸 `Command::new` 只在 `process.rs` 本体、macOS 专属的 `agents/external_os.rs` 与 `pty.rs` 的 unix `kill/ps`。
- **SQLite**：生产代码打开库基本都设了 `busy_timeout` 或只读标志。
- **「十家 Agent」口径**与 `agent_specs.rs` 一致（10 个 CLI + 4 个桌面客户端）。

---

## 2. 代码：已确认的缺陷（建议先修）

### 2.1 git 输出里的中文文件名被转义成八进制（已实测）

- **现象**：未设 `core.quotepath=false` 时，`git status --short` 把 `综述初稿.md` 输出成 `"\347\273\274\350\277\260\345\210\235\347\250\277.md"`（本机全局未设该项，已实测复现）。
- **受影响**：
  - `src-tauri/src/agent_dispatch.rs:153` `run_git_ro`（另一会话在途新代码，协作桌改动摘要、`--scope` 越界核查都用它解析路径）。中文文件名会以转义串参与比对，**越界判定会误报或漏报**，回信里的文件名是乱码。
  - 同样没设 `quotepath` 且自己起 git 进程的：`mobile_workbench.rs:1394` / `:1421`（手机端改动）、`dep_check.rs:117`、`ai.rs:4533`。是否解析路径需逐个确认。
- **修法**：所有 git 调用统一带 `-c core.quotepath=false`（或改用 `-z` 输出）。根治见 §3.2。
- **建议**：先通知在做 `agent_dispatch.rs` 的会话，在它提交前补上。

### 2.2 PTY 管理器锁中毒会连带所有终端

- `src-tauri/src/pty.rs` 生产代码里有 39 处 `.lock().unwrap()` / `cond.wait(..).unwrap()`（如第 155、274、286、293、309、402 行等）。
- 任何一个持锁线程 panic，互斥锁就「中毒」，之后每次加锁都 panic，**全部终端失灵**，只能重启。
- **修法**：统一成 `lock().unwrap_or_else(PoisonError::into_inner)` 的小助手（或换 `parking_lot::Mutex`，它没有中毒语义）。

### 2.3 默认编队里的「只读指挥」其实能写文件

- `src/collab-desk.ts:615`「代码攻关 4 栏」的统筹栏优先 `agy`、权限「先出方案」、不开独立工作树。
- 但 agy 的 `--mode plan` 只靠提示词约束、没有进程沙箱（`docs/agent-integration-matrix.md:214`）。
- **修法**：只读角色只分给有硬沙箱的 CLI；agy 当只读角色时自动放进隔离副本，或事后校验没有改动。`agent_dispatch.rs` 的只读能力表（Hard / Soft / Writable）正好可以用来卡这一点。

### 2.4 协作桌在途派活只在内存

- `desk_broker.rs:124` `PendingDelivery` 用进程内 `Instant`，broker 没有落盘。关窗或崩溃后，在途派活与「完工自动回信」都丢失。
- 另一会话的 `agent_dispatch` 已开始给派活挂 Run 账本。**建议**在途状态也随之落盘，重启后能找回。

---

## 3. 代码：同一能力多份实现（合并点）

### 3.1 跨 Agent 递话 / 派活：4 套通道

| 通道 | 模块 | 进 Run 账本 | 密钥 | 上限 |
|---|---|---|---|---|
| 协作桌 `desk send` | `desk_broker.rs` | 否（在途改造中） | 只打码 | 20 轮、单条 12000 字 |
| 同项目留话 `tell` | `project_mail.rs` | 是 | 只打码 | 只限长度 |
| 项目群委派单 `rework` | `delegation.rs` | 否 | 拒收 | 每天 3 张、同时 1 件、全局 2 件、只有一层 |
| 接力 | `relay.rs` / `handoff.rs` | 否 | 简报拒收 + 打码 | 深度上限 |

- 另一会话已在建 `agent_dispatch.rs` 作为统一内核，先接协作桌。
- **建议**：迁移顺序 `tell` → 委派单；接力只共享交接简报生成与脱敏，不强行改成派活单。委派单里按步骤类型判单类、只能往上游发这些科研专属规则，保留在 `delegation.rs`，作为叠加规则。

### 3.2 git 执行：至少 9 个模块各自起 git 进程，环境加固不一致

除 `git_info::run_git` / `run_git_owned` 外，自己起 git 进程的有：

- `workspaces.rs`：370、389、411、5726、5748 行；
- `coding.rs`：522、2122、2126 行；
- `turn_checkpoints.rs:277`、`mobile_workbench.rs:1394` / `:1421`、`dep_check.rs:117`、`ai.rs:4533`；
- `agent_dispatch.rs:153`（在途）。

各模块的加固项对比：

| 模块 | `GIT_OPTIONAL_LOCKS` | `quotepath` | 超时 |
|---|---|---|---|
| git_info | ✓ | ✓ | — |
| workspaces | ✓ | ✓ | ✓ |
| coding | ✓ | ✓ | ✓ |
| turn_checkpoints | ✗ | ✓ | ✓ |
| mobile_workbench | ✗ | ✗ | ✓ |
| agent_dispatch / desk | ✓ | ✗ | ✗ |
| dep_check / ai | ✗ | ✗ | 部分 |

- **建议**：一个 `git_exec` 执行器，统一四件事：
  1. 环境：`GIT_OPTIONAL_LOCKS=0`、`core.quotepath=false`、`GIT_TERMINAL_PROMPT=0`；
  2. 超时与回收进程树（`kill_process_tree`）；
  3. 只读白名单（`git_info::is_readonly_git_args` 已有）；
  4. Windows 不弹窗。

  其余模块只传参数。§2.1 这类缺陷会一次性消失。

### 3.3 HTTP 出站：16 个文件 27 处各自建客户端，线路策略散落

- 「读出站代理」的同一段代码复制了 5 份：`image_gen.rs:1024`、`mobile_workbench.rs:607`、`model_registry.rs:888`、`direct_llm.rs:1676`、`journal_metrics.rs:851`。其中只有 `direct_llm` 额外做了合法性校验，其余 4 份已经出现分叉。
- 哪类请求走代理、哪类直连，是**有意设计**的：设置注释写明「网关 API 启动不走这条，国内中转被全局代理绕路常挂」；`grok_login.rs` 注释写明「与子进程同一份进程环境」。但这些策略散在各文件的注释里，没有一处能看全。
- 只有 `direct_llm.rs:1663` 复用客户端（`shared_http_client`），其余每次请求重新握手 TLS。
- **建议**：一个 `net` 模块按用途给客户端，例如 `client(Route::Official | Route::Gateway | Route::ProcessEnv | Route::Outbound, timeout)`。线路策略在一张表里声明，客户端按用途复用。也便于排查你本机代理（7897）相关的线路问题。

### 3.4 小工具函数重复

| 函数 | 份数 | 所在文件 |
|---|---|---|
| `now_ms` | 6 | chat_channel、gateway_balance、image_gen_chat、prompts、subscription_quota、turn_checkpoints |
| `sha256_hex` | 5 | chat_channel、mobile_workbench、phone_drop、session_transfer、turn_checkpoints |
| `tail_chars` | 5 | agent_dispatch、ai、ask_aside、peek、profile_validation |
| `clip` / `clip_chars` | 5 + 3 | 字符截断，各家对多字节边界的处理需核对 |
| `default_true` | 5 | serde 默认值 |
| `iso_from_unix` / `now_secs` | 3 / 3 | 时间转换 |
| `prune_backups` / `helper_exe` / `app_db_path` / `output_tail` | 各 3 | — |

- **建议**：收进 `util`（或 `time` / `text` / `hash` 三个小模块）。截断类函数要统一按字符边界、带省略标记，避免切断 UTF-8。

### 3.5 「内容里有密钥就拒收」有三套

- `delegation.rs:236` / `:792` `check_order_no_secrets`、`project_group.rs:2965` `contains_secret_material`、`agent_dispatch.rs:84` `ensure_no_embedded_secrets`（在途）。
- **建议**：以 `agent_dispatch` 那份为准，另外两处改为调用它。

### 3.6 设置每次读盘

- `settings::read_current()`（`settings.rs:1669`）每次都读文件并解析，35 个调用点，包括每次联网请求前读出站代理。
- **建议**：按文件修改时间缓存。收益小，可与 §3.3 一起做。

---

## 4. 代码：性能与构建

### 4.1 单 crate 28 万行

- `src-tauri` 是一个 crate（含 2678 个测试），任何改动都会重编整个 crate；`target/debug` 曾堆到 146 G（记忆有记录）。
- **建议**：拆 workspace 子 crate，先拆不依赖 tauri 的纯逻辑，例如会话解析 `sessions/*`、git 层、网关与配置注入、科研工具（EndNote / Zotero / 文献）。好处是增量编译、并行编译、模块边界由编译器强制。属于大工程，需单独立项。

### 4.2 依赖重复

- `reqwest` 同时编了 0.12（Mesa 自用）和 0.13（`tauri-plugin-updater` 带入），两套 HTTP 栈。
- `Cargo.lock` 中同名多版本 crate 57 个（多数是 windows-* 系列，难以避免；`base64` ×3、`toml_edit` ×4、`rand` ×2、`png` ×2 值得看）。
- **建议**：Mesa 升到 reqwest 0.13 去掉一套；改依赖后跑 `npm run gen:notices`。

### 4.3 前端巨型组件

| 组件 | 行数 | useState | useEffect | invoke |
|---|---|---|---|---|
| `pages/TerminalView.tsx` | 9539 | 96 | 53 | 109 |
| `pages/ProfilesPage.tsx` | 7124 | 73 | — | 51 |
| `pages/TerminalPage.tsx` | 6996 | — | 64 | 54 |
| `components/StepFlow.tsx` | 6898 | — | 35 | — |

- 状态都堆在顶层组件里，任一状态变化都可能让整棵子树重渲染；全仓只有 22 处 `memo(`。
- 文件大小棘轮（`tests/fixtures/file-size-ratchet.json`）已经「只减不增」。
- **建议**：按区域拆成带 `memo` 的子组件，状态下沉或改用 zustand selector；每拆一次同步下调棘轮上限。

### 4.4 219 处关闭 `react-hooks/exhaustive-deps`

- 这类禁用会导致闭包读到旧值，是「点了没反应 / 用了上一次的值」类 bug 的常见来源。
- **建议**：新代码禁止新增；存量按 `useEvent` / ref 模式逐步替换，从 TerminalView（27 处）、TerminalPage（17 处）开始。

### 4.5 轮询

- `src/polling.ts` 已有可暂停的 `createPoller` / `usePolling`，但只有 20 个文件在用；另有 27 个文件用裸 `setInterval` 且不看页面是否可见。
- 其中不少只是界面计时（耗时秒表、动画），**需要逐个甄别**真正轮询后端的那些，改用 `usePolling`，窗口隐藏时自动停。

### 4.6 前端构建内存

- CI 注释记录 `npm run build` 曾 OOM。巨型模块与产物分包值得一并看。

---

## 5. 代码：前后端契约

- **1668 处字符串 `invoke`、222 个文件**；返回类型靠 `types.ts`（2630 行）手写镜像 Rust DTO；仓库里没有类型生成工具。命令改名、字段改名，tsc 都发现不了，只能靠 `mesa-neat` 盘点和测试兜底。
  - **建议**：由 Rust 生成 TS 绑定（tauri-specta 或 ts-rs），命令名、参数、返回类型在编译期校验，可删掉大量手写类型。属于新增依赖，需拍板。
- **双端镜像逻辑**：116 个文件、232 处「同口径 / 镜像」注释（如 `settings.rs` 的浅色主题判定与 `src/themes.ts`）。
  - **建议**：能下沉后端的下沉；必须两边都有的，继续用共读夹具守门（已有机制）。
- **localStorage**：36 个键散在 75 个文件，`settings-storage.ts` 已存在但多数绕过它。
  - **建议**：一个带版本号与迁移的偏好存取层，键名集中登记。

---

## 6. 文档：可精简

| 文件 | 体积 | 问题 |
|---|---|---|
| `docs/archive/architecture-decisions-2026-08-to-10.md` | 852 KB | 已归档，可接受 |
| `docs/guide/user-guide.md` | 723 KB | 见 6.1 |
| `CHANGELOG.md` | 596 KB | 已发布版本应移出主文件 |
| `docs/code-structure.md` | 480 KB | 平均每个源文件约 500 字节说明，偏长 |
| `docs/architecture.md` | 400 KB | §10 有 278 条、326 KB |
| `docs/conventions/pipeline.md` / `terminal.md` / `design-system.md` | 348 / 248 / 244 KB | 单文件过大，Grep 命中的段落也很长 |
| `docs/design-*.md` | 36 份 | 大半标「已落地」，13 份未标状态 |
| `docs/guide/*.png` | 28 张 22 MB | 最大单张 3.2 MB；被引用的约 25 张 |

### 6.1 说明书：写成了更新日志

- **体量**：18.7 万字（约 400 页书的量）；单段最长 9994 字节；「运行页」一章 150 KB、「科研任务页」100 KB。
- **变更口吻残留**：「不再」118 处、「以前 / 原来 / 之前」152 处、「改为 / 改成」43 处、CLI 版本号 11 处、日期 15 处。说明书应写「现在怎么用」，变化过程应写进 CHANGELOG。
- **内部词外露**：例如协作桌一段 1268 字一口气写完，里面有「44px」「`$MESA_DESK_TOOL`」「零重启」「防撞车」「唤醒汇总」「脱敏最终回复」，违反说明书写法（对「你」说话、专业克制、无内部词）。
- **它还影响项目助手**：说明书经 `project_assistant.rs:2401` `include_str!` 编进二进制，供项目助手检索。段落越长、实现细节越多，检索命中越不准。
- **建议**：
  - 按任务重组，每节「做什么 → 怎么点 → 要注意」；
  - 实现细节移到 `docs/conventions`，变化过程移到 CHANGELOG；
  - 目标体量约为现在的三分之一。

  属于大改写，需拍板风格与节奏。可以分章做，每章改完跑 `cargo test project_assistant`。

### 6.2 一个拍板写 4～5 遍

- 以 12-09 协作桌为例：`product-decisions.md`（单条最长 4275 字节，全文 71 条、平均 713 字节）、`architecture.md` §10、`design-collab-desk.md`、CHANGELOG、说明书各写了一遍完整叙述。
- **建议**单一事实源：
  - `product-decisions` 只写规则，不写来龙去脉；
  - §10 每条一两句加链接；
  - 设计稿定稿落地后，把规则折进对应 `conventions`，原稿移 `docs/archive`。

### 6.3 其余

- **CHANGELOG**：已发布版本移到 `docs/archive/CHANGELOG-2026.md`，主文件只留近几版。注意发版脚本从 CHANGELOG 读更新说明，迁移要同步脚本。
- **code-structure**：每个文件只留「职责一句 + 红线」，历史描述删掉。
- **截图**：转 WebP 或压缩 PNG，删除未被引用的。预计可省 70% 以上。

---

## 7. 说明书正确性核对

**方法**：

- 把说明书里所有「」引号词条（1100 个）和加粗词（2077 个）逐个拿到前端、后端源码里找。
- 「」词条有 270 个找不到，加粗词有 411 个找不到。其中大多数是举例、占位（N、……）或段首引导句，不是界面文字。
- 对其中像界面文字的，逐条人工核对。

**已确认过时**：

| 位置 | 说明书写的 | 实际 |
|---|---|---|
| `docs/guide/tutorial.md:119` | 默认停在 **工作台** | 侧栏这一页叫「专家团」（2026-11-30 改名），`App.tsx` 里已无「工作台」导航名 |
| `docs/guide/tutorial.md:198`、`user-guide.md:102` | 侧栏分组「资源与管理」 | 源码里没有这个分组名，侧栏现为「专家团 / 项目与对话 / 对话管理」等 |
| `user-guide.md:446` | 页头写「状态截至」「尚未成功读取」 | 源码无此文案 |
| `user-guide.md:1781` | 输入框下写「发一句就接着聊」 | 源码无此文案（只有「接着聊」类按钮） |
| `user-guide.md:1973` | 协作桌「收到回信」卡片、「+ 加一栏」按钮 | 源码无这两个精确文案（有「加一栏」） |

**文档之间互相矛盾**：

- `docs/conventions/agent-workbench.md:28` 写「Claude 不会调度 Codex」；同文件第 26 行写「界面仍叫工作台」。前者与协作桌（一栏指挥另一栏）冲突，后者与导航「专家团」冲突。
- `docs/architecture.md:806`（12-01「Agent 调 Agent」条）写「不设常驻协调 Agent、回执不叫醒 AI」，与协作桌「完工回信唤醒指挥栏」冲突。可以把协作桌界定为「人开桌、看得见、有轮次上限的临时指挥」，但需要写明。

**待核对**：

- `user-guide.md:134` / `:408` 引用系统设置「减少透明度」「减少动态效果」。macOS 中文系统里通常叫「降低透明度」「减弱动态效果」，需对照真机。

**防再漂移的建议**：

1. 约定说明书里**界面文字一律用「」**，加粗只用于段首引导句。
2. 加一条测试：抽出说明书里的「」词条，在源码里做存在性检查，举例句放白名单。这样改界面文案而忘了改说明书时，测试会报红。

---

## 8. 建议路线

### P0：缺陷，1～2 天

1. 统一给所有 git 调用加 `core.quotepath=false`（§2.1），并通知在做 `agent_dispatch.rs` 的会话。
2. PTY 锁中毒防护（§2.2）。
3. 修 §7 已确认的过时文案；`agent-workbench.md` 两处矛盾写明口径。

### P1：基础件，1～2 周，可并行

4. `git_exec` 统一执行器（§3.2）。
5. `net` 出站客户端与线路策略表（§3.3），顺带设置缓存（§3.6）。
6. `util` 小工具合并（§3.4）、密钥检查合一（§3.5）。
7. 派活单内核迁移 `tell` → 委派单（§3.1），在途派活落盘（§2.4），只读角色按能力表分配（§2.3）。
8. reqwest 合到 0.13（§4.2）。

### P2：分批持续

9. 前后端类型生成（§5，需拍板引入依赖）。
10. 巨型组件拆分与 `exhaustive-deps` 清理（§4.3、§4.4）；轮询甄别（§4.5）。
11. 说明书按任务压缩重写（§6.1，需拍板风格）；文档单一事实源（§6.2）；说明书「」词条守门测试（§7）。
12. CHANGELOG 归档、code-structure 瘦身、截图压缩（§6.3）。

### P3：单独立项

13. Rust 拆 workspace 子 crate（§4.1）。

### 四项拍板的推荐（2026-12-09 用户要求「给出推荐，整个方案交给另一个 Agent 执行」，执行会话按此默认推进）

1. **说明书**：按任务重组、分章改写，不做逐章删减。逐章删减保留流水账结构，删不掉变更口吻和内部词。
   - 目标总量约为现在的三分之一（约 250 KB）。
   - 先改最大的三章：§8 运行页、§4 科研任务页、§9 连接页。
   - 每节写成「做什么 → 怎么点 → 要注意」。实现细节（像素、环境变量、内部命令）移到 `docs/conventions`；「不再 / 以前 / 改为」类叙述直接删掉，CHANGELOG 已经记着。
   - 界面文字一律用「」，段首引导句用加粗；同时上线 §7 的「」词条守门测试。
   - 每改一章跑 `cargo test project_assistant`。章节标题与锚点尽量不动，避免断链。
2. **前端类型**：先引入 ts-rs，只生成 DTO 类型；不引入 tauri-specta。
   - tauri-specta 仍是 RC，还要改 756 个命令的注册方式，侵入面太大。
   - ts-rs 只在编译期派生、没有运行时开销，可以渐进：新改的 DTO 先接，`types.ts` 逐块替换。
   - 命令名另由脚本从已注册命令表生成 `commands.gen.ts` 的联合类型，`invoke` 包一层带类型的薄封装。
   - 引入后跑 `npm run gen:notices`。
3. **拆 crate**：要做，但放在最后，先拆一个试点。
   - 首选 `sessions/*` 会话解析：纯逻辑、测试多、不依赖 tauri。
   - 量一下增量编译时间（改一行后 `cargo test --no-run` 的耗时），拆前拆后对比，再决定下一批（git 层、网关与配置注入）。
   - 不影响 `mesa_helper` 与三平台打包。
4. **设计稿归档**：落地即归档。
   - 已标「已落地 / 已实现」的 `docs/design-*.md`：仍然有效的规则折进对应 `docs/conventions/*.md`（只留规则），原稿移 `docs/archive/design/`，并修好所有指向它的链接。
   - 未落地或在建的留在原处，补上状态行。
   - `architecture.md` §10 新条目每条一两句加链接。
   - CHANGELOG 只留近三个已发布版本加未发布段，更早的移 `docs/archive/`；先核对发版脚本从 CHANGELOG 读取的范围。

另外两处小取舍的推荐：

- PTY 锁中毒：用 `unwrap_or_else(PoisonError::into_inner)` 小助手，不引入 `parking_lot`。
- 协作桌只读角色：agy 担任只读角色时自动开隔离工作树。

---

## 9. 二轮深度补查增补清单与修正方案（2026-12-09 接手会话实证）

> 对全仓前端、Rust 后端、随包内置 Python 技能脚本、全部 35 份设计稿引用链、面向用户文档与构建守门脚本做二轮逐行核查后，补入以下此前遗漏的实锤缺陷、跨模块复用点与工程前置约束：

### 9.1 新增 P0 实锤缺陷（并入第一批修复）

1. **Claude Code / Cursor 官方订阅在负责人私聊与项目群 `@` 中 100% 丢失只读看文件能力**：
   - `src-tauri/src/project_group.rs:4214, 4498` 误将 Agent ID（`"claude-code"` / `"cursor"`）传给按可执行文件名查找的 `agents::resolve_binary`（实际二进制为 `"claude"` / `"cursor-agent"`），永远返回 `None` 静默退化为纯文本问答。应统一改走 `agents::resolve_profile_binary(&prof)` / `ai_inspect_readonly` 标准回落链。
2. **密钥读取无缓存放大 + 同步 Tauri 命令阻塞主线程**：
   - `profiles::stored_secrets()` 无 mtime 缓存，每次 `redact_sensitive_text` 都同步读 `keys.json` 与 `mcp-keys.json`（单次 `get_app_log(500)` 主线程同步读盘高达 2000 次）；
   - `logbuf`（`get_app_log` / `export_app_log`）、`feedback`（`feedback_error_log` / `set_feedback_smtp_secret` / `clear_feedback_smtp_secret`）、`pricing`（`read_pricing_file` / `write_pricing_file`）、`model_registry`（3 个 overrides 命令）、`session_secrets`（3 个写盘命令）、`route_check`（`route_accept_region` / `route_proxy_apps`）、`agents::clear_account_conflicts`、`pty::terminal_link_target`、`updater::install_method_preview`、`cli_permission::cli_default_permission`、`global_config::set_global_conflict`、`agent_specs`（`codex_win_sandbox_state` / `agent_capabilities`）、`model_aliases::official_model_aliases` 在主线程同步读盘 / `atomic_write`（fsync），需改为 `async fn` + `spawn_blocking` 并给 `stored_secrets()` 加 mtime 缓存。
3. **非 `pty.rs` 的锁中毒 `SIGABRT` 与运行时切片 Panic**：
   - `updater.rs:390, 407` 在 `Drop` 中 `.lock().unwrap()`（栈展开遇锁中毒会双重 panic 直接 `SIGABRT` 闪退），连同 `updater.rs`、`fs_tree.rs`、`agents.rs`、`sessions.rs` 共 22 处生产 `.lock().unwrap()` 统一改为 `PoisonError::into_inner`；
   - `official_login.rs:140, 143, 157` 的 `strip_ansi` 遇 `ESC` 后紧跟多字节中文时落在 UTF-8 续字节上触发切片 panic；`sessions.rs:2834-2841` OpenCode 负时间戳 `None.unwrap()` panic。
4. **Windows 中文环境内置 Python 脚本崩溃与跨平台路径比较漏项**：
   - `lit_records.py:358, 566`、`render_pages.py:133, 246, 288`、`render_figure.py:193, 231` 共 7 处 `subprocess.run(..., text=True)` 漏传 `encoding="utf-8", errors="replace"`（中文 Windows 默认 GBK 解 UTF-8 必崩），且 `render_figure.py:231` Windows `file://` URI 格式非法、临时目录未清理；
   - `research_tools.rs:161` 裸调 `which::which("quarto")`；`runs.rs`、`download_inbox.rs`、`workspaces.rs`、`usage.rs:1704`、`git_info.rs:2065`、`ai.rs:1868` 共 6 组跨来源路径比较未走 `paths::same_path` / `path_within` / `path_key`。
5. **前端项目群跨项目串屏、丢草稿、事件监听泄漏与 `localStorage` 裸写崩溃**：
   - `ProjectAssistantPanel.tsx` 在途提问未脱离组件托管，切项目会把项目 A 回答写进项目 B 界面与缓存，进私聊卸载即断；`ProjectAssistantPanel` 与 `OwnerDmView` 切项目/切成员时未隔离保存草稿；`OwnerDmView` 发送失败直接丢输入且不支持粘贴截图；`TeamChatFindBar` 缺中文输入法 `imeBlocksEnter` 守卫；
   - `WorkOrderCard.tsx:163` / `ReworkOrderCard.tsx:81` 已完结历史派活卡仍每 10s 起 git 轮询，共 14 处后端轮询需改走 `polling.ts`；
   - `file-watch.ts`、`FilePreviewEditor.tsx`、`FileTree.tsx`、`ProjectFilesView.tsx`、`App.tsx`、`PetApp.tsx`、`TerminalView.tsx:6186` 共 7 处异步 `listen()` 卸载竞态永久泄漏；
   - `store.ts`、`TopNavCapsule.tsx`、`TerminalPage.tsx`、`TerminalView.tsx:7147`、`lit-watch.ts:79` 等裸调 `localStorage` 无 `try/catch` 保护，配额满时导致白屏或后台孤儿进程。

### 9.2 新增「运行页聊天层 × 项目群聊 / 私聊 / 项目助手」底座合一（并入 P1 & P2）

- **产品边界**：运行页聊天层绑定长驻可写终端（含权限审批与 TUI 切换），项目群聊/私聊为多人只读会议室与任务提议卡——**保留各自顶层外壳，打通 4 层共用底座**：
  1. **后端只读流式问答底座**（`project_group` / `project_assistant` / `direct_agent` / `consult`）：统一连接解析（补齐 `preferred_ai_model` 与官方 `grok`/`agy` 只读检查）、统一流式取消注册表（补齐 `group_ask_member` 与 `assistant_mcp` 嵌套取消、修早到取消丢失）、统一流式 `step`/`text` 脱敏与 `direct-session.json` 落盘脱敏及嵌套子调用费用汇总。
  2. **前端在途问答与按槽位草稿托管**：参照 `owner-dm-inflight.ts` 将项目助手与群 `@成员` 在途流移入组件外托管（带取消通道），并给助手/私聊接入按 `(项目, 槽位)` 隔离的 `composer-drafts` 持久化与失败回填保护。
  3. **前端输入框与阅读导航共用件**：统一语音听写 `useComposerVoice`（修短词清洗丢失与发送丢弃缓冲）、草稿暂存 `useComposerStash`、自动增高文本框、贴图缩略与抓屏、带 IME 守卫的对话查找栏、左缘提问刻度轨、模型选择弹层共用查询 hooks。
  4. **跨 Agent 派活内核**：`project_mail`（`tell`）与 `delegation`（委派单）统一复用 `agent_dispatch` 的密钥硬拒收与公共安全校验。

### 9.3 文档、构建与 P3 拆包前置修正

- **全套面向用户与工程文档对齐**：除 `user-guide.md` 与 `tutorial.md` 外，一并修正 `README.md`、`README.en.md`、`CONTRIBUTING.md`、`CommandPalette.tsx:589`（统一「发送反馈」）、删除 `docs/guide/` 下 3 张 0 引用死截图（`22.png` / `25.png` / `28.png`）与 `tutorial.md:310` 外露的内部备忘；`user-guide.md` 对齐设置页 3 组 14 分区、清理 25+ 处旧工作台残留与 4 处 `#2-工作台` 断链，并严格守护 `project_assistant.rs` 全部 32 个 `GUIDE_TOPICS` 锚点与 `模型 · 思考` 单测；同步修正 `agent-integration-matrix.md`、`design-system.md`、`agent-binding.md`、`architecture.md`、`code-structure.md` 中十家原生聊天层、八家 hooks、十家 MCP 与 26 个内置技能口径。
- **构建防 OOM 与守门联动**：`package.json` 构建脚本补 `--max-old-space-size=6144`、`vite.config.ts` 设 `reportCompressedSize: false` 并将 `katex` / `highlight.js` 纳入首屏重包守卫；引入 `ts-rs` 生成目录 `src/generated/` 时同步在 `tests/repo-hygiene.test.ts` 与 `inventory.mjs` 排除生成目录，保留 `src/types.ts` 重导出门面。
- **P3 拆 crate 真实依赖修正**：实测 `src-tauri/src/sessions/*.rs` 反向调用主包 `dirs`、`paths`、`clipboard`、`usage`、`workspaces`、`context_breakdown`、`model_registry`、`projects`、`pdf`、`updater` 共 10 个模块，直接外拆会循环依赖。修正为：先在 `src-tauri/Cargo.toml` 建立 `[workspace]`（显式声明 `default-members`，不挪到仓库根目录以保住 `mesa_helper` 产物路径，并同步升级 `repo-hygiene.test.ts`、`inventory.mjs`、`file-size-ratchet.json` 与 `.github/workflows/build.yml` `cargo test --workspace`），抽出零业务依赖底层基础包（路径规范化、沙盒目录、通用时间/哈希/字符截断/ANSI 剥离、敏感信息脱敏或解耦回调后的会话纯解析子包），实测对比拆前拆后增量编译耗时。
- **P3 试点落地与增量编译实测（2026-12-09 `feat/repo-optimization`）**：已拆出零 Tauri 依赖子包 `src-tauri/crates/mesa-session-parse`（收纳跨平台基础层 `dirs.rs` / `paths.rs` / `util.rs`、会话共享 DTO、JSONL 与 `.jsonl.zst` 窗口化流式读取、标题清洗、密钥前缀打码，以及 `codebuddy.rs` / `cursor.rs` / `grok.rs` 三家会话解析器，主包 `sessions.rs` 减重 762 行至 5323 行）。同机热缓存下修改 `grok.rs` 单行注释实测：
  - **拆分前**：`cargo test --lib --no-run` = **7.22 s**；
  - **拆分后（子包独立测试构建）**：`cargo test -p mesa-session-parse --no-run` = **0.51 s**（提速约 **14.2 倍**；冷编译全套 23 个依赖 + 17 项单测仅 5.28 s）；
  - **拆分后（连带根包重链）**：`cargo test --lib --no-run` = **10.16 s**。结论：对高频迭代且无 Tauri 依赖的解析/校验/协议层，继续按子包拆出并用 `-p <子包>` 做日常开发单测闭环收益极显著；后续可将 `clipboard::materialize_inline_image` 与 `pdf::is_whitelisted_existing_file` 改为回调注入后，把 `claude.rs` / `codex.rs` / `gemini.rs` / `qwen.rs` / `kimi.rs` / `opencode.rs` 一并迁入该子包。
