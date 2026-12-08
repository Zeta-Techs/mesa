# Mesa 架构方案

> 一个「AI 科研工作台」：以 Project 为家，让不同 Agent 在长期环境里完成目标、结果经人验收。底层仍是十个 Agent CLI 的适配（启动器 + 配置 + 会话只读），表面是科研流水线，并覆盖编程/办公。**AI 负责干活，Mesa 负责环境和验收，人负责拍板。** 不是 CLI 聚合器，也不是任务编排器。
> 本文档是项目的总体逻辑架构，配合 `docs/agent-integration-matrix.md`（十个 CLI 的适配细节）使用。
> 所有关于各 CLI 的事实均来自 2026-07-30 对官方文档/源码的调研，标注「易漂移」的字段需防御式处理。
> v0.2：固化五项产品决策（命名 Ccode、项目自动聚合、终端↔对话联动、token 统计留在 P3、三平台同步）。
> v3.4：定位演进为 AI 科研工作台（§11 演进线）；通用控制台架构（§1–§10）作为其底层继续成立。

## 1. 产品定位与核心概念

> 2026-08 起定位演进为「AI 科研工作台」（§11）；本节三项能力是其底层控制台，继续成立。

让用户在一个桌面应用里：

1. 为多个终端 AI agent（Claude Code、Codex、Gemini CLI、Qwen Code、OpenCode、Kimi Code、CodeBuddy Code、Cursor CLI、Grok Build、Antigravity CLI）管理**多套 API 配置**（端点 + 密钥 + 模型），一键切换；
2. 在**内嵌终端**里一键拉起任意 agent + 任意配置 + 任意项目目录；
3. **可视化浏览**各 agent 的历史会话（按项目自动聚合组织），并与内嵌终端联动，实时观看进行中的对话。

三个核心领域概念：

- **Agent**：一种 CLI 程序（如 Claude Code）。每种 agent 对应一个「适配器」。
- **Profile（配置档）**：属于某个 agent 的一套 API 配置：`{ base_url, api_key, model, 额外参数 }`。一个 agent 下可有多个 profile（如「官方」「中转 A」「中转 B」）。
- **Profile 认证模式**：API（默认必须有 Mesa 密钥）、官方账号（由 CLI 自己登录）和明确的无密钥本地端点；无密钥模式启动时清理继承认证环境，禁止静默接管其他账号。
- **Session（会话）**：某 agent 在某项目目录下的一次对话，数据来源于该 CLI 自己落盘的会话文件（只读解析，零侵入）。

## 2. 已确认的决策

| 决策点 | 结论 |
|---|---|
| 应用名称 | **Mesa**（展示名；内部身份仍 `ccode`：bundle ID / `.ccode/` / `~/ccode/` / Codex `ccode` provider。v0.2 曾命名 Ccode） |
| 技术栈 | Tauri v2（Rust 后端）+ React + TypeScript + Vite 前端 |
| MVP 范围 | 配置中心 + 内嵌终端一键启动 + 历史会话浏览 |
| 会话数据源 | 解析各 CLI 本地会话文件（只读），文件监听实现准实时 |
| 切换机制 | 双模式：默认**启动时注入环境变量**（零污染），另提供「设为全局默认」写入 CLI 配置文件 |
| 终端形态 | 内嵌终端（xterm.js + Rust PTY），**与会话视图联动** |
| 项目来源 | **从各 agent 历史会话自动聚合「常用项目」并分类**，辅以手动添加 |
| Agent 范围 | 十家（MVP 时六家；v3.23/v3.24 起八家，v3.80 起九家，2026-11-14 加入 Antigravity CLI），差异由 `agent_specs.rs` 规格与各领域适配函数吸收 |
| 分发 | **三平台（macOS / Windows / Linux）同步**，代码从第一天起保持跨平台 |
| token/费用统计 | P3 顺带做（usage 字段已确认可解析） |
| 实现方式 | 主要由 AI 编码，架构保持简单直接 |

## 3. 总体架构

```
┌────────────────────────────────────────────────────────┐
│ 前端 React + TS（Tauri WebView）                        │
│  ├─ ExpertTeamsPage 专家团：流程模板与任务包一键成团     │
│  ├─ TerminalPage    运行页：内嵌终端标签 + 聊天层        │
│  │    ├─ xterm.js 终端（PTY）                           │
│  │    └─ ChatSurface  同一会话的结构化聊天层             │
│  ├─ WorkspacesPage  项目页（含编程车道、定时任务页签）   │
│  ├─ SessionsPage    对话管理：搜索/回放/归档             │
│  ├─ ProfilesPage    连接：网关 × 绑定                   │
│  ├─ SkillsPage / McpPage / StatsPage / SettingsPage     │
├────────────────── Tauri IPC（commands + events）────────┤
│ Rust 核心                                               │
│  ├─ ProfileStore    网关+绑定持久化（JSON + 0600 keys.json） │
│  ├─ AgentSpec       agent_specs.rs 注册表，十家（见 §4）  │
│  ├─ PtyManager      portable-pty 拉起/管理 CLI 进程     │
│  ├─ SessionIndexer  扫描各 agent 会话目录 → 统一索引    │
│  ├─ SessionParser   每种格式一个 parser（防御式）       │
│  ├─ ProjectAggregator 跨 agent 聚合/分类项目列表        │
│  ├─ SessionLink     终端标签 ↔ 新会话文件关联           │
│  ├─ FileWatcher     notify 监听会话目录，增量推送       │
│  └─ ConfigWriter    「设为全局默认」写各 CLI 配置文件   │
└────────────────────────────────────────────────────────┘
```

模块职责与边界：

- **前端不直接碰文件系统**，一切经 Tauri command；终端字节流和会话增量更新走 Tauri event/channel 推送。
- **AgentSpec 是能力与参数声明的中央入口**。新增 Agent 还须核对会话/用量解析、全局写入、MCP、技能、无头与恢复权限，并补逐平台样本测试；不能承诺只加一条规格即可完整支持。
- **SessionIndexer 只做索引**（session 列表 + 元数据），**SessionParser 按需解析**单个会话全文，避免启动时全量解析几百 MB 历史。
- 解析全部**只读**。写各 CLI 会话目录仅限用户显式操作（会话删除、会话导入，防护见 `docs/conventions/safety.md`）；写配置仅限用户显式点「设为全局默认」（先备份）。

## 4. AgentAdapter 接口设计

下面的 Trait 是早期职责示意，不是当前源码接口；当前使用 `agent_specs.rs` 注册表与各领域适配函数。

```rust
trait AgentAdapter {
    fn id(&self) -> AgentId;                    // "claude-code" | "codex" | ...
    fn detect(&self) -> DetectResult;           // 是否安装、版本、二进制路径
    /// 注入模式：把 profile 翻译成启动环境变量 + 额外 CLI 参数
    fn launch_plan(&self, p: &Profile) -> LaunchPlan;  // { env: Map, args: Vec, cwd }
    /// 全局模式：把 profile 写入该 CLI 的配置文件（先备份原文件）
    fn apply_global(&self, p: &Profile) -> Result<BackupHandle>;
    fn session_roots(&self) -> Vec<PathBuf>;    // 会话目录（可能多个/不存在）
    fn list_sessions(&self, project: Option<&Path>) -> Vec<SessionMeta>;
    fn parse_session(&self, id: &SessionId) -> Conversation;
    /// 联动支持：能否在启动时指定会话 ID（见 §6.7）
    fn supports_session_id_flag(&self) -> bool;
}
```

十个 agent 的关键适配结论（细节见 matrix 文档，此处只列**影响架构的事实**）：

| Agent | 注入模式可行？ | 注意点 |
|---|---|---|
| Claude Code | ✅ `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL` | settings.json 里的 `env` 块会**覆盖** shell env；`--session-id` 可固定会话文件名 |
| Codex | ⚠️ 有 `CODEX_API_KEY`，但**没有 base URL 环境变量** | base URL 只能走 `-c model_providers.x.base_url=...` 启动参数或写 config.toml；且只支持 Responses API 协议的中转 |
| Gemini CLI | ✅ `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` / `GEMINI_MODEL` | env 优先级仅次于 CLI 参数，注入干净 |
| Qwen Code | ✅ `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` + `--auth-type openai` | 多协议（openai/anthropic/gemini），profile 需记录协议类型；`--session-id` 可用 |
| OpenCode | ⚠️ **无通用 key/baseURL 环境变量** | 用 `OPENCODE_CONFIG_CONTENT`（内联配置 JSON）+ `OPENCODE_AUTH_CONTENT`（内联凭证）注入，优先级足够高且确定 |
| Kimi Code | ⚠️ **新版故意忽略 shell env 里的 API key** | 新版只能用 `KIMI_MODEL_NAME/API_KEY/BASE_URL/PROVIDER_TYPE` 合成模型通道，或写 config.toml；旧版（Python）可直接 `KIMI_API_KEY`/`KIMI_BASE_URL`。两个产品命令都叫 `kimi`，检测时必须区分 |
| Antigravity CLI | ⚠️ 只从环境变量读端点与密钥 `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` | 模型写会话级设置文件 `<config_root>/agy-settings/<uuid>.json` 传 `--model`，不改用户 settings；配置文件没有 baseUrl / apiKey 字段，「设为全局」只支持官方 Google 账号（matrix §9b） |

结论：注入模式**不能假设「每个 agent 都有统一的 env 三件套」**，`launch_plan` 返回 `env + args` 组合正是为了吸收这种差异（Codex/OpenCode 主要靠 args/env 内联配置）。

## 5. 核心数据模型

```rust
// 存储真相（已落地，见 docs/conventions/profiles.md）：
struct Gateway {
    id: Uuid,
    slots: { anthropic, openai, responses, gemini, cursor },
    header_env: Map<String,String>,
    models: Vec<GatewayModel>, // 稀疏：temperature / top_p / max_output / reasoning_effort
    last_probe: Vec<ProbeRecord>,
}
struct Binding {
    id: Uuid,                  // 复用旧 profile id，会话/定时任务锚不变
    agent: AgentId,
    gateway_id: Option<Uuid>,  // None = 官方账号
    models: Vec<String>,
    extra_env: Map<String,String>,
}

// Profile 是启动/列表用的扁平 DTO（Binding × Gateway 物化），不是落盘形状。
struct Profile {
    id: Uuid,                  // = binding id
    agent: AgentId,
    name: String,              // 来自网关名 / 「官方账号」
    protocol: Option<String>,
    base_url: Option<String>,  // 该 Agent 对应槽的 URL
    key_hint: Option<String>,
    models: Vec<String>,
    extra_env: Map<String,String>,
    request_policy: RequestPolicy, // 启动时按选中模型现算，不是连接级单份
    gateway_id: Option<Uuid>,
    slot_missing: bool,
}

struct RequestPolicy {
    temperature: Option<f64>,
    top_p: Option<f64>,
    max_output_tokens: Option<u64>,
    reasoning_effort: Option<String>,
    header_env: Map<String,String>, // Header 名 → 环境变量名，不保存 Header 密文
}

struct Project {               // 聚合后的项目条目
    path: PathBuf,             // 展示与启动用的工作目录
    git_root: Option<PathBuf>, // 用于跨目录归并
    agents: Vec<AgentId>,      // 哪些 agent 在此有过会话
    session_count: u32,
    last_active: DateTime,
    pinned: bool, hidden: bool, tags: Vec<String>,  // 用户可整理
}

struct Workspace {             // 任务工作区（借鉴 Conductor，§6.10）
    id: Uuid,
    repo_path: PathBuf,        // 所属 git 仓库（主工作树）
    name: String,              // 任务名（目录名 <repo>/<name>）
    branch: String,            // ccode/<name>，评审与合并单元
    worktree_path: PathBuf,    // ~/ccode/workspaces/<repo>/<name>
    base_branch: String,       // 创建时的基准分支名（如 main；起点固定为本地分支，不用 origin）
    port_base: u16,            // 分配的端口段起点（CCODE_PORT..+9）
    status: Active | ReadyToMerge | Archived,
    created_at: DateTime, archived_at: Option<DateTime>,
}

struct SessionMeta {           // 索引条目，列表页用
    agent: AgentId,
    session_id: String,
    project_path: PathBuf,     // 统一的项目维度（各 agent 推导方式不同，见下）
    title: Option<String>,
    created_at: DateTime, updated_at: DateTime,
    file_path: PathBuf,        // 源文件（opencode 则是 db 路径 + 行 id）
    token_usage: Option<TokenUsage>,
    cli_version: Option<String>,
}

struct Conversation { messages: Vec<ChatMessage> }
struct ChatMessage {
    role: User | Assistant | ToolCall | ToolResult | System,
    blocks: Vec<ContentBlock>, // text / thinking / tool_use(name,args) / tool_result
    timestamp: Option<DateTime>,
    usage: Option<TokenUsage>,
}
```

「项目」维度的统一是解析层最麻烦的部分，各 agent 推导方式不同（全部已核实）：

- Claude Code：目录名即 sanitize 后的项目路径，**可逆解码**
- Codex：读每个 session 首行 `session_meta.cwd`
- Gemini CLI：读 `~/.gemini/projects.json` 映射 + slug 目录里的 `.project_root` 标记文件，**不要自己推导 slug**
- Qwen Code：读 session 首条记录的 `cwd` 字段（目录名有碰撞可能）
- OpenCode：SQLite `project` 表的 `worktree` 列
- Kimi Code：新版读 `session_index.jsonl` 的 `workDir`；旧版读 `kimi.json` 的 `work_dirs[]`

## 6. 关键机制设计

### 6.1 配置切换（双模式）

- **注入模式（默认）**：`PtyManager` 拉起 CLI 时注入 `launch_plan` 的 env/args。不改用户任何全局文件，多个 profile 并存无冲突。
- **全局模式**：`ConfigWriter` 改写目标 CLI 的配置文件（如 `~/.claude/settings.json` 的 `env` 块、`~/.codex/config.toml` 的 `[model_providers]`）。同一 agent 的全部目标文件按事务批次处理：先生成并验证内容 → 建同批备份清单 → 写入并同步全部临时文件 → 统一替换；任一步失败回滚整批。恢复选择最近一个完整批次，恢复前再备份当前状态，原恢复点不消耗。每类备份保留最近 5 份。UI 上必须明示「这会修改该 CLI 的全局配置，影响你在其他终端里的使用」。**Codex 不写 `auth.json`**（v3.249 / v3.250）：密钥只落 provider 块的 `experimental_bearer_token`（ChatGPT 自带 Codex 的 ModelProviderInfo 认这个字段，不认 MCP 用的 `http_headers`）；`auth.json` 是官方登录 / API Key 单槽，中转密钥写进去，渠道一撤就会打到 `api.openai.com` 报 401。
- **Profile 可用性验证**：保存与可用分离。`profile_validation` 返回三层结构化结果：本地字段及活配置解析 → CLI doctor/启动预检 → 最小 API 请求（协议、鉴权、模型存在性、延迟）。密钥只在 Rust 层读取并参与请求，所有回传文本先脱敏。「设为全局」成功后至少自动执行前两层，避免写入成功却留下 CLI 无法解析的配置。**Codex doctor 0.154+** 注入自定义 provider 时会把中转探测 404、桌面 CDN、会话库等打成 overallStatus=fail / exit 1；CLI 层只认 `config`/`auth` 两项，连通性归 API 层与网关库测试，不得把整份 JSON 尾巴当失败原因。

### 6.2 密钥存储

- 密钥本体存 `<平台配置目录>/ccode/keys.json`，文件权限 0600（与 Codex `auth.json`、Claude Code 在 Linux 的 `.credentials.json` 同一威胁模型）；网关/绑定 JSON（`gateways.json` / `bindings.json`；旧 `profiles.json` 仅作拆层迁移输入）里只存尾号提示（`key_hint`）。MCP 引用变量的值另存同目录 `mcp-keys.json`（0600，键是环境变量名如 `CONSENSUS_API_KEY`），不与网关 id 混表。
- **不用系统钥匙串**（v0.1 曾用，已废弃）：macOS 钥匙串 ACL 与代码签名绑定，未签名的开发构建每次热重编译产生新 cdhash，旧条目即失配读不到，表现为「密钥消失」；Linux 的 Secret Service 在无桌面环境下也不可用。读取时保留从钥匙串的一次性迁移，兼容旧版本数据。
- 注入时从 `keys.json` 读出，只存在于子进程环境变量中，不进日志、不前端回显（UI 只显示尾号掩码）。MCP 引用变量同时注入 `mcp-keys.json`。

### 6.3 内嵌终端

- Rust 侧 `portable-pty` 创建 PTY 并 spawn CLI（带上 launch_plan 的 env/args/cwd）；输出字节流经 Tauri channel 推给前端 xterm.js；前端输入/resize 反向 command。Windows 走 ConPTY（portable-pty 已封装）。
- 支持多标签：每个标签一个 PTY 实例，`PtyManager` 按 id 管理。
- 每个终端标签记录 `(agent, profile, project_dir, linked_session_id)` 元数据，供工作区面板展示与联动。
- 应用重启只恢复**可重新启动的标签元数据**：label/cwd/agent/profile/model/sessionId 白名单写入 localStorage；PTY id、scrollback、密钥、环境变量、run 脚本命令均不持久化。重开后是明确的非运行占位标签，用户点击才创建新 PTY；目录/profile 失效时停在可编辑启动栏，不自动换目标。

### 6.4 会话索引与准实时监控

- 首次扫描 + 增量监听（`notify` crate 监听各 agent 会话根目录）。
- 索引结果缓存到 app 自己的 SQLite（app 数据目录），启动秒开列表；源文件 mtime/大小变化才重解析。
- 解析器防御式规则（调研确认各家格式都是**内部格式、随版本漂移**）：逐行解析、跳过未知 type、容忍最后一行截断、不依赖单一字段存在。Claude/Qwen 每行带 `version` 字段，可用于问题定位。
- 已知特殊处理：Codex 旧 rollout 会被 **zstd 压缩**成 `.jsonl.zst`；Gemini 有 `$rewindTo`/`$set` 控制记录（不能简单拼接）；OpenCode v1.2+ 是 **SQLite（WAL 模式只读打开）**，更早版本是 JSON 文件。

### 6.5 会话分类与保留（借鉴 Wave Terminal）

会话文件的两大风险：会被 CLI 自动清除（Gemini 默认 30 天）、格式会被迁移压缩（Codex zstd、OpenCode 换存储）。因此「分类」和「保留」必须由 Ccode 自己的存储承担：

- **整理数据存 app.db，源文件只读**：`session_meta` 表以 `(agent, session_id)` 为键，存 `{ pinned, archived, custom_title, tags[], note, pinned_at }`。借鉴 Wave 的 namespaced meta 思路——语义全在我们这边演进，不碰 CLI 任何文件。
- **pin 即保留（快照拷贝）**：借鉴 Wave「named = saved」的零按钮理念——用户点 pin 时，Ccode 把会话源文件**拷贝**为 `<app-data>/ccode/snapshots/<agent>/<session_id>.jsonl`（OpenCode 则导出该会话的消息行）。此后 CLI 端无论自动清除还是迁移，回放都走快照；未 pin 的会话源文件消失时，仅在列表标注「已失效」。
- **分类三个维度**：① 自动——按项目聚合（§6.6 的 ProjectAggregator）；② 手动——tags + custom_title；③ 状态——pinned / archived / 默认。列表页支持按 agent、tag、时间范围过滤，以及标题 + **会话正文**关键词搜索（Wave 恰恰没有全局搜索，这是我们可以做透的空白；机制见 v3.166）。
- **注意力标记（后续）**：Wave 用 Claude Code hooks + badge 做「哪个会话需要输入」的优先级汇总，P3 可借鉴，配合 SessionLink 在终端标签上显示状态。

### 6.6 项目聚合与分类（ProjectAggregator）

- 数据源：各 adapter 的 `list_sessions` 产出的 `project_path` 集合，跨 agent 归并。
- **归并规则**：路径规范化（resolve `~`、符号链接、尾部斜杠、大小写按平台）→ 若同属一个 git root（向上找 `.git`）则合并为一个项目，展示名取 git root 目录名。
- **分类**：自动标注每个项目「哪些 agent 用过 / 会话数 / 最近活跃时间」；默认按最近活跃排序；支持用户置顶（pinned）、隐藏（hidden）、打标签（tags）。这些用户整理数据存 app 自己的 `app.db`，不参与归并逻辑。
- 也支持手动添加一个尚无会话的目录。

### 6.7 终端 ↔ 会话联动（SessionLink）

工作区双栏：左边终端，右边该会话的结构化对话（随文件监听准实时刷新）。关联策略：

1. **优先确定性关联**：对支持 `--session-id` 的 agent（Claude Code、Qwen Code），启动时由 Ccode 生成 UUID 并传入，会话文件名即可预测，启动即锁定。
2. **兜底探测关联**：其余 agent 在启动时记录 `(agent, project_dir, launch_time)`，FileWatcher 在该 agent 会话根目录下发现 `mtime > launch_time` 且项目归属匹配的新文件，即关联到该终端标签；多个候选取最新。
3. 关联失败不阻塞终端使用，右栏显示「等待会话文件产生」；会话结束后仍可回放。

### 6.8 App 自身数据

```
<平台 app-data 目录>/ccode/
├── gateways.json          # 网关定义（无密钥明文，只存尾号 key_hint；旧 profiles.json 为一次性迁移输入）
├── bindings.json          # 绑定（网关 id × 实体/槽位/用途）
├── keys.json              # API 密钥（0600）
├── catalogs/              # codex model catalog（按 profile 生成）
├── snapshots/             # pin 的会话快照
├── app.db                 # 会话索引缓存 + session_meta（SQLite）
└── backups/               # 全局模式改写前的配置文件备份
```

### 6.9 工作区：工作树与并行可视化（借鉴 VS Code）

VS Code 的五区布局（活动栏/侧栏/编辑器区/面板/状态栏）映射到 Ccode 的产品逻辑——核心对象是「(agent, profile, 项目) 的并行会话」：

- **工作树（Explorer）**：终端页左侧可折叠栏，根目录 = 活动终端标签的 cwd，切标签即切根。借鉴 VS Code Explorer 的懒加载（展开才读子目录，`list_dir` command）与单击预览（右侧预览面板，只读、文本上限 256KB、二进制拒绝，`read_file_preview` command，路径限制在项目根内）。刷新：切回标签自动 + 手动按钮；文件监听自动刷新留 P4。
- **运行中总览**：工作树下方固定面板，列出全部终端标签（借鉴 VS Code 终端标签列表）：状态点（绿=agent 运行 / 蓝=shell / 灰=已退出）、agent、profile、模型、项目 basename、启动时长；点击激活标签。这是并行工作的可视化入口；P3 接 hooks badge 后叠加「等待输入」标记（Wave 思路）。
- **布局**（2026-10-24 改版，旧三带 `[上下文|聊天/终端|成果工作台]` 中左列已撤）：主区就是聊天/终端两层（先显示哪层由设置「打开对话时先显示」决定，2026-10-22；默认聊天，09-02–10-17 曾默认终端），右栏一次只开一块——**文件**（顶上文件树标签 + 预览标签，可树/预览左右并排）或**改动**（Git 面板），对话头的文件夹图标 / ± 切换；文件树不再占左列，对话更宽。聊天与终端共享同一 TerminalView、PTY、xterm 和会话文件；聊天可拉起同一会话的终端：底栏真实分栏并 fit（v3.168 / v3.177 界面名「拉起终端」；不能裁全高 xterm 底部，Codex inline 底下是空行）。右侧工作台只负责文件预览编辑和 Git 改动，避免重复渲染实时对话；任务审阅仍从改动页进入既有全宽覆盖层。右侧宽度可拖拽并记忆，宽屏动作不杀终端。App 主区与各栏均以 `h-full/min-h-0` 约束，外层裁切溢出，滚动只落在文件树、聊天消息、diff 等具体内容区；避免页面级滚动或无约束 flex 子项在窗口缩放、拖动或长内容后留下黑屏/空白。
- **改动面板（借鉴 VS Code Source Control 与 Codex 环境信息）**：右栏第三页签，量化 agent 的工作成果——当前分支、领先/落后远程、对比 HEAD 的 `+/-` 行数（含未跟踪文件）、文件级列表。普通仓库默认不选择文件，`git_commit(paths)` 与 `ai_commit_message(paths)` 使用 `--literal-pathspecs` 且重新校验当前 status，只暂存/读取用户勾选项；工作区任务维持全量提交语义。提交信息非空时按原文执行「提交 / 提交并推送」，留空时同一按钮切为「快速提交 / 快速提交并推送」，前端按所选文件状态或数量即时生成中性默认信息，不启动 AI。Git 失败保留默认信息。独立 ◈ 仍可按需生成更完整的信息。8 秒轮询刷新，非 git 仓库明确提示；git 写操作始终只由用户点击触发，命令输出与错误回显。
- **明确不借鉴**：VS Code 服务化 workbench 架构（过重）；文件树 git 装饰（标改动）留 P4；真正的编辑器留 P4 Monaco，预览只读先行。

### 6.10 任务工作区编排（借鉴 Conductor，全量整合）

Conductor 的核心模型「工作区 = git worktree + 分支」解决我们的并行冲突隐患：现在多个终端标签在同一目录跑 agent 会共享文件与 git 状态。整合方案：

**工作区模型与位置**
- 位置：`~/ccode/workspaces/<repo名>/<任务名>/`（worktree 实体）；元数据存 `app.db` 的 `workspaces` 表
- 一个工作区 = 一条 `ccode/<任务名>` 分支 + 一个 worktree；分支是评审与合并单元
- worktree 与主仓库共享对象库，创建是秒级；归档只移除 worktree 不删分支，可恢复（含会话历史）

**生命周期**
1. **创建**：SQLite `BEGIN IMMEDIATE` 原子预留端口并写 `status=creating` → 从**本地基准分支**拉 `ccode/<name>`（含未推送提交，镜像本地项目现状；曾从 `origin/<base>` 拉导致未推送工作丢失，已改）→ `git worktree add` → **files-to-copy**（`.env*` 等 gitignored 文件按 `.ccode/settings.toml` 的 `files_to_copy` 复制进 worktree）→ 激活记录 → **setup 脚本** → 自动开终端标签（cwd = worktree，注入端口段 `CCODE_PORT..CCODE_PORT+9`）。worktree/复制/激活失败执行补偿事务：移除 worktree、prune、删除分支和 creating 行并释放端口；复制错误必须中断并点名文件。setup 失败沿用非阻断语义，保留工作区供修复
2. **工作**：现有三带工作区全部适用；git 面板的 diff 基准从 HEAD 改为 `merge-base(base, branch)`，能看到任务累计改动
3. **合并**：改动面板扩展——提交后可选「合并回 `<base>`」（本地 merge）或「创建 PR」（复用机器上的 `gh` CLI 认证，不做应用内 GitHub 登录）；冲突时提示让 agent 解决
4. **归档**：先拒绝 merge 进行中、未提交改动和仍运行的 agent/run 脚本；脏工作区提供「提交并归档」→ 跑 archive 脚本 → `git worktree remove`（不带 `--force`，保留分支）→ 状态 Archived；恢复 = 从分支重新 `worktree add`。`--force` 仅用于用户明确确认的删除操作

**一致性与修复**：`workspace_drift` 对 DB、仓库、分支、worktree 注册和 merge 状态做显式对账。异常时普通危险动作停用，只暴露与问题匹配的修复：重新挂载/修复 worktree 链接、重新定位仓库、元数据标记归档、元数据清理记录，或进入统一冲突审阅。标记归档与清理记录不得删除磁盘/分支。`ReadyToMerge` 必须同时满足 `ahead > 0`、无未提交、无冲突、主仓在基准分支且干净；空工作区不能合并。

**操作呈现**：工作区列表是任务索引，只保留任务、状态详情和「终端 / 评审」主路径；PR、归档及其确认都定位到全宽评审内执行，避免在列表页形成第二套完成流程。唯一高频例外是已进入 merge 的冲突工作区：列表直接显示「解决冲突」，但仍只进入同一全宽审阅覆盖层。

**项目级配置**（三层合并：用户级 `~/.config/ccode/settings.toml` → 仓库 `.ccode/settings.toml`（可提交共享）→ `.ccode/settings.local.toml`（本地覆盖））：
```toml
files_to_copy = [".env", ".env.local"]
run_mode = "concurrent"            # nonconcurrent 时 run 按钮互斥
[scripts]
setup = "pnpm install"
archive = "docker compose down"
[scripts.run]
web = { command = "pnpm dev", default = true }
test = { command = "pnpm test" }
```
run 脚本在终端页以按钮呈现（在工作区上下文时），run_mode=nonconcurrent 保证单实例。

**与现有架构的咬合点**
- ProjectAggregator：worktree 路径（`~/ccode/workspaces/...`）的会话归并到「仓库 + 工作区名」标签下，不散落成独立项目
- 终端标签：携带 workspace 徽标；「运行中」面板可按工作区分组
- 会话/pin/回放：无变化（路径自然落进 worktree 目录的会话记录里）
- 端口注入走 pty 的 spawn env，与 profile env 叠加

**分阶段实施**
- **阶段 A（核心闭环）**：Workspace 模型与 app.db 表、创建/归档/恢复/删除、files-to-copy、端口注入、ProjectAggregator 归并、新「工作区」页面（仓库 → 工作区列表 + 状态 + 打开终端）
- **阶段 B（自动化）**：`.ccode/settings.toml` 三层合并、setup/archive 脚本执行、run 脚本按钮
- **阶段 C（评审流）**：diff 基准改 merge-base、合并回 base、gh PR 创建、状态机（ReadyToMerge 判定：`ahead > 0`、无未提交改动、与 base 无冲突、主仓位置与状态正确）

**明确不做**：云工作区、多人协作、应用内 GitHub 登录、城市命名游戏化、agent 系统提示注入（后续按需）。

### 6.11 P3 设计：OpenCode 解析、用量统计、注意力标记

**页面结构**：侧栏由四页扩为五页——配置 / 工作区 / 终端 / 会话 / **统计**。（P3 时点口径；现为九页：工作台 · 对话管理 · 项目 · 连接 · 技能 · MCP · 用量 · 设置，⌘1–⌘8，运行页不是侧栏页。）

**OpenCode 会话解析（补齐第六个 agent）**
- 数据源：`~/.local/share/opencode/opencode.db`（v1.2+ SQLite，WAL 只读打开，`busy_timeout`）；旧版（<v1.2）`storage/` 扁平 JSON 做兼容回退
- 表映射：`session`（id/title/cost/tokens_*/time_*/directory）→ SessionMetaDto；`message`（data JSON：role/model/tokens/cost）+ `part`（data JSON：text/reasoning/tool 判别联合）→ ChatMessageDto；项目归属：`project.worktree` 列
- 解析策略：只读查询 + JSON 列防御式解析；drizzle schema 随版本迁移，列缺失时降级而非报错；优先用官方 `opencode export`？否——用户机器上 opencode 未装时仍需能读库，直读 SQLite 为主

**用量与费用统计（新「统计」页）**
- 数据模型：解析层为 usage 事件产出 `{ agent, model, project_path, day, input, output, cache_read, cache_write, source, internal }`，按本机日期聚合存 app.db（避免每次全量重算；扫描增量更新）。普通 JSONL 与 Codex zstd 会话逐行流式解析，峰值内存由单条记录决定，不得以整个会话文件大小为由丢弃用量。普通会话默认为 `source=cli/internal=false`；Ccode 的 ◈ 无头调用在进程启动前写 `usage_provenance(agent, exact_project_path)`（独占临时 cwd，一次运行一个目录），重建索引时精确关联为 `source=ccode-ai/internal=true`；v3.255 起 `session_meta.internal` 的会话级登记（雷达解读/定时巡检按会话 id）同样纳入索引。项目/模型 DTO 保留该维度，同一模型的普通和内部用量不能混行。路径与模型名只允许做跨平台规范化，不得参与内部活动判定；用户在 `/tmp` 主动运行仍是普通活动。官方账号（订阅制）按会话级 provenance 登记（v7 schema，`usage_provenance` 加 session_id 列）；总额/趋势/榜单共用同一计费范围——官方账号与 internal 不计费，token 量单列展示
- 定价表：内置 `model_pricing.json`（模型名/前缀 → 每百万 token 输入/输出价，参照 cc-switch `model_pricing.rs` 与 models.dev，允许用户在设置里覆盖）；中转模型价格不明时只显示 token 数，费用标「~」
- 页面结构：顶部卡片（今日/本周/本月 token 与估算费用）→ agent 分布 → 项目排行 → 模型明细表
- 边界：codex/gemini 的非累计 per-turn 用量按行聚合求和；claude cache_read 单列（它的计费大头）

**注意力标记（哪个 agent 需要你）**
- v1 启发式（零侵入，覆盖全部 agent）：终端标签有进程在跑 + 会话文件最后一条是「assistant 文本收尾（无待执行工具）」→ 「已完成/等待输入」蓝点；最后一条是「工具调用待结果」或进程高速输出 → 「工作中」绿点；权限请求类提示 → 「待确认」琥珀点。数据源：SessionLink 已有的轮询 + PTY 输出速率
- v2 精确化（后续）：Claude Code hooks（`~/.claude/settings.json` 的 hooks 字段，Notification/Stop 事件 → 写临时状态文件供 Ccode 读）——写入用户配置需备份与用户授权，单独评估
- 展示位：终端标签圆点、运行中面板状态、工作区行

**实施顺序**：OpenCode 解析 → 用量统计 → 注意力标记 v1。

### 6.12 跨模块闭环功能（会话 ↔ 终端 ↔ 工作区 ↔ 配置）

四个模块不再是孤岛，通过五条连接形成闭环：

- **A. 会话一键恢复到终端**：会话行/回放页「在终端恢复」→ 开终端标签：cwd = 会话项目目录、agent 对应、profile 取该 agent 上次使用的、并把恢复参数传给 CLI（claude `-r`、codex `resume`、qwen `-r`、kimi `-S`、gemini `-r`、opencode `--session`）。`pty_spawn` 加 `resume_session_id` 参数：注入恢复参数、跳过 `--session-id`（恢复的是已有会话）、hint 直接用该 id，SessionLink 确定性联动
- **B. 会话「进行中」标记 + 反向跳转**：终端标签 SessionLink 关联成功后，在 zustand 注册 `liveSessions`（sessionId → tabId）；会话页显示 🟢「进行中」，点击 → `setPage("terminal")` + 激活对应标签（`focusTabId` 桥）
- **C. 工作区记住上次配置**：localStorage 按 worktreePath 存 `{agentId, profileId}`；「打开终端」预填
- **D. 工作区行 → 查看会话**：会话页搜索字段加入 workspace 名；工作区行「会话」按钮 → `setPage("sessions")` + 预设搜索词
- **E. profile 上次使用时间**：`Profile.last_used_at`（启动时更新），配置页行显示相对时间，识别死配置

### 6.13 技能管理（Skills，借鉴 cc-switch 与 Agent Skills 开放标准）

侧栏第五页「技能」（配置/工作区/终端/会话/**技能**；时点口径，现技能页在 ⌘5，全部九页见 §3/导航 `src/navigation.ts`）。技能 = 目录 + `SKILL.md`（开放标准，frontmatter `name`/`description` 必填，各 CLI 扩展字段防御式忽略）。

**模型：技能库（SSOT）+ 分发**
- 库位置：`<config>/ccode/skills/<name>/`；元数据存 `skills.json`（name、description、source、apps 按 agent 的布尔映射——动态键，遍历 `AGENT_SPECS` 九家，不再是固定六个）
- **应用到 agent** = 把库里的技能分发到各 CLI 的技能目录：
  - claude-code → `~/.claude/skills/`；codex → `~/.codex/skills/`；gemini → `~/.gemini/skills/`；qwen → `~/.qwen/skills/`；opencode → `~/.config/opencode/skills/`；kimi → `~/.kimi-code/skills/`
  - 分发方式 Auto（symlink 优先，失败回退 copy；Windows 无权限时自动 copy）
  - 嵌套技能目录（`skills/doc/docx/`）拍平为单段目录名；判定单位 = 含 SKILL.md 的目录，找到不下钻，跳过 `.` 开头目录
- 卸载自动备份（`<config>/ccode/skill-backups/`，保留 5 份）

**导入（四路）**
1. **本地目录**：选一个目录，递归扫描含 SKILL.md 的子目录批量入库
2. **ZIP 文件**：扫描 ZIP 内含 SKILL.md 的条目；安全三件套（解压预算 ≤128MB/10000 条、路径穿越校验、symlink 物化为副本）
3. **GitHub 仓库**：`owner/repo[/subdir]`，下载 `archive/refs/heads/<branch>.zip`（main→master 回退）后按 ZIP 流程；预设 anthropics/skills 等常用源
4. **从应用目录发现**：扫描九家 CLI 技能目录 + `~/.agents/skills/` 里未纳管的技能，一键收编入库

同名导入返回结构化 `added/updated/skipped/conflicts`；用户可选择跳过、备份后覆盖或另存为。覆盖先备份旧库，ZIP 先完整解压到 staging，元数据保存失败回滚库目录。GitHub 来源额外持久化 repo/ref/subdir/revision，`check_skill_updates` 提示 revision 变化；`apply_skill_update` 一键应用更新——按记录的 repo/ref/subdir 重下 zipball，`import_zip_impl` 加 `only` 过滤只覆盖同名技能（其余不新增不覆盖，走同一覆盖+备份路径），成功后刷新 revision 基线；上游改名/移动时明确报错并引导手动重新导入（仍走冲突确认）。

**内置技能种子（v3.124）**：内置技能（2026-10-31 为 21 个，以 `BUILTIN_SKILLS` 为准）内容单一出处在 `src-tauri/resources/skills/<name>/SKILL.md`，经 `include_str!` 编进二进制（dev 与打包行为一致，不配 bundle resources）；启动时 `seed_builtin_skills` 幂等播种——只补库里没有的同名项，**永不覆盖用户已有/改过的技能**；库目录下 `.builtin-seed-version` marker 记录已播种版本，集合有新增时 `BUILTIN_SEED_VERSION` +1 触发补播，用户删掉的内置技能不会被复活。元数据 `source = "builtin"`，更新检测只对 github 来源生效、天然不碰内置技能。新增 `research-writing` 专用于实证科研论文 IMRaD 写作，避免把综述写作规范误套到实证论文。

**导出**：单个/多个技能打包为 ZIP（系统保存对话框）。

**页面**：技能行（名称 + description + 按 agent 的应用开关徽标，九家）+ 操作（查看 SKILL.md、重新应用、导出、删除）；顶部 导入/导出 按钮。查看用只读预览复用现有组件。

**后续（v2）**：来源更新检测（content_hash 比对）、SKILL.md 在线编辑、自定义命令（commands/prompts）管理。

### 6.14 诊断包与 Windows 后台进程边界

设置页「诊断」提供一键导出 `ccode-diagnostics-<时间>.zip`，固定写入下载目录的 `ccode-exports/`。诊断包由 Rust 层统一组装，包含：

- Windows 版本、WebView2 版本、显卡与驱动；前端补充 WebView user agent、语言、屏幕和 WebGL vendor/renderer；
- 当前文化、用户语言、默认与活动输入法布局，以及 CTF/TextInputHost 活动；
- 应用功能开关的脱敏快照（不输出 profile id、密钥或环境变量）；
- `logbuf` 最近 500 条应用日志；
- 自 Ccode 启动后的进程生命周期：程序、脱敏参数、PID/父 PID、开始/结束/最后观察时间、CPU/内存、类别、采集方式与时间是否估算。

直接经 `process::background_command` 启动的后台命令在 spawn/wait 边界精确登记程序、参数、PID、父 PID 与退出码；2 秒一次的
进程扫描补齐 WebView2、conhost、命令包装器的子孙进程和 CPU/内存，扫描拿不到创建时间时明确标记为估算。记录采用内存环形缓冲
（上限 2000），只覆盖 Ccode 子孙进程；系统级例外仅观察
`ctfmon.exe` / `TextInputHost.exe`，避免采集无关应用命令行。诊断包不读取任何子进程环境变量，命令参数和日志写入 ZIP 前必须经过
Rust 层密钥脱敏；路径与普通参数仍保留，README 明示发送前可先解压检查。ZIP 只使用 UTF-8 JSON/TXT，目标是 Windows 现场采集后
带回 macOS 离线分析，不依赖注册表导出、事件查看器格式、Ccode 或 Windows 专用查看器。

Windows release 构建使用 `windows_subsystem = "windows"`，没有可继承的父控制台。后台 console 程序若直接
`Command::new` 会创建可见 `conhost.exe`，终端右栏 Git 的 8 秒轮询因此表现为周期性闪黑窗。所有非交互后台命令统一走
`process::background_command` 加 `CREATE_NO_WINDOW` 并登记生命周期；这些包装与进程扫描均由 `cfg(windows)` 隔离，macOS/Linux
仍直接使用标准 `Command` 且不启动监控线程。用户明确打开的外部终端是唯一可见窗口例外。

### 6.15 MCP server 清单与分发

MCP 页（⌘6，第六个页面入口；曾按旧页序称「第八页」）：Mesa 自有统一清单（`<config>/ccode/mcp-servers.json`，`mcp.rs`），按开关分发到各 CLI 的**用户级** MCP 配置（grok 首版只读清单、不分发，见 matrix §10.1）。规格与调研结论的单一出处是 `docs/agent-integration-matrix.md` §10（分发通道总表 / schema 映射 / 密钥插值 / 共性红线），改映射前先读它。

要点：

- **统一模型**：name（各家交集 `[A-Za-z0-9-]`，下划线禁——gemini policy 引擎按下划线切分）+ kind（stdio/remote）+ command/args/cwd/env + url/headers；env 与 header 的值允许 `$VAR`/`${VAR}` 引用形式。引用变量可在 MCP 表单密钥栏填写，存 `mcp-keys.json`，启动与体检时注入。
- **映射层**：codex 走 TOML `[mcp_servers.<name>]`（toml_edit 保格式；引用转 `env_vars`/`env_http_headers`/`bearer_token_env_var`，内联 bearer 会被 codex 显式拒绝）；opencode 顶层键是 `mcp` 且 command 为数组、env 叫 `environment`、引用语法 `{env:VAR}`；gemini/qwen 的 remote 写 `httpUrl`（url=SSE 已 legacy）；kimi 无插值（header 的 Bearer 引用转 `bearerTokenEnvVar`，env 引用直接拒写报错）；claude/codex/gemini/qwen 的目标文件是混合状态文件，只读-改-写一个键/段。
- **分发纪律**：只写用户级（项目级在 claude/qwen/cursor/codebuddy 有审批闸）；写前备份 + 原子写 + 读回校验；JSONC 容错读（注释/尾逗号 stripper 自实现）；claude 的 managed-mcp.json 存在即拒写；cursor 配置与 IDE 共享（UI 明示）。
- **不用 CLI 自带 mcp 命令分发**：各家语义不一（gemini 默认 project scope、codebuddy 默认 local、codex add 命中 OAuth server 会弹浏览器登录、kimi/cursor 没有可脚本化命令），直写文件八家统一且可批量。
- **编辑重投放**：save 时先重写到所有已开启 agent、全部成功才落库（防「清单说已分发但 agent 侧没写成」的假状态）；删除先逐 agent 移除条目再出清单。
- **安全闸**：清单文件 0600（对齐 keys.json）；明文密钥拦截——env/header 值命中常见密钥前缀且非 `$VAR` 引用时，保存/粘贴导入报 `PLAINDETECT:` 由前端二次确认；移除/删除前比对 agent 侧条目与当前映射产物，外部改过的报 `EXTMOD:` 确认后才强删；粘贴导入两阶段（预览命令清单 → 确认落库），stdio 命令等于任意执行必须明示。

## 7. 技术选型清单

| 层 | 选型 | 理由 |
|---|---|---|
| 壳 | Tauri v2 | 已确认；体积小，Rust 层适合文件/进程/PTY |
| 前端 | React 19 + TypeScript + Vite + Tailwind | Tauri 标配，生态熟 |
| 终端 | `@xterm/xterm` + `addon-fit`；Rust `portable-pty` | 事实标准组合，Windows 走 ConPTY |
| 文件监听 | `notify` | 跨平台 |
| SQLite | `rusqlite`（bundled） | 读 OpenCode db + 自身索引缓存 |
| 压缩 | `zstd` crate | Codex `.jsonl.zst` |
| 密钥 | 0600 `keys.json`（v0.1 曾选 `keyring` 系统钥匙串，2026-09 废弃，仅剩一次性迁移读取，见 §6.2） |
| 路径 | `dirs` crate | 三平台 app-data / home 目录 |
| 状态管理 | zustand | 轻量，够用 |
| TOML/JSON | `toml` / `serde_json` | 写各 CLI 配置文件 |
| CI | GitHub Actions 三平台构建矩阵 | 三平台同步的保障，P1 接入 |

刻意不做的事（MVP 阶段）：无后端服务、无账号体系、无云同步、无插件系统、不自研编辑器（后期直接嵌 Monaco）。

## 8. 分阶段路线图

> 以下为通用控制台阶段的原始规划；标记为完成的是对应历史阶段的验收范围，不代表后续 Run/Runtime 收口已全部完成。2026-08 起的新阶段见 §11 演进线。

- **P0 — 骨架跑通**：Tauri 工程 + Profile CRUD（含钥匙串）+ Claude Code / Codex 两个 adapter 的 detect + 注入式 launch + 单标签内嵌终端。验收：在 app 里用「中转 profile」拉起 claude 并对话。
- **P1 — 配置中心完整**：其余四个 adapter 的 detect + launch；全局写入模式（含备份/恢复）；多标签终端；启动面板；**接入 GitHub Actions 三平台构建**。
- **P2 — 会话可视化**：SessionIndexer + 四个 jsonl 系 parser（Claude/Codex/Gemini/Qwen）+ **ProjectAggregator** + 项目 → 会话 → 回放三级页面 + **会话分类与保留（session_meta 表 + pin 快照，§6.5）** + 全局搜索 + 文件监听准实时刷新 + **SessionLink 终端联动**。
- **P3 — 会话可视化补全**：OpenCode（SQLite + legacy JSON 双解析）、Kimi 双版本 wire 协议解析（**已提前完成**）、**token/费用统计面板**。
- **P4 — IDE 形态**：项目文件树、Monaco 编辑器、（可选）本地 API 代理用于精确计费/实时结构化对话。
- **W1 — 任务工作区核心闭环（§6.10 阶段 A）**：Workspace 模型、创建/归档/恢复、files-to-copy、端口注入、工作区页面、ProjectAggregator 归并。
- **W2 — 工作区自动化（阶段 B）**：`.ccode/settings.toml` 三层配置、setup/archive/run 脚本。
- **W3 — 评审流（阶段 C）**：merge-base diff、合并回 base、gh PR 创建、工作区状态机。

## 9. 主要风险与对策

| 风险 | 对策 |
|---|---|
| 各 CLI 会话格式是内部格式，随版本漂移（调研已确认九家都漂移） | 防御式解析；每行带 version 时记录；解析失败降级为「原始视图」而不是报错 |
| Codex 中转必须讲 Responses API，很多 Anthropic 系中转不支持 | UI 上对该 profile 类型给出协议提示；不强推 Codex + 任意中转的组合 |
| Gemini 会话默认 30 天自动清除 | 列表页容忍会话消失；重要会话提供「导出快照」 |
| 新旧 Kimi 命令同名、格式完全不同 | detect 时按版本号 + 数据目录区分，UI 显示为两个 agent 条目或标注版本 |
| 全局模式写坏用户配置 | 多文件事务批次 + 失败整批回滚 + 恢复前再备份当前状态 + UI 明示影响范围 |
| 三平台差异（路径大小写、ConPTY、keyring 后端、会话目录） | `dirs`/`keyring`/`portable-pty` 均已封装；P0 在 macOS 开发但禁写平台特定代码，P1 起 CI 三平台构建验证 |
| Windows 上 Gemini/Qwen/Kimi 依赖 Node 或 Git Bash 环境 | detect 结果里给出缺失依赖提示，不静默失败 |

## 10. 决策记录

### 2026-12-08 · 代码库防腐化五项治理规范（自动卫生看门狗、双端对账、巨型文件止血拆分、历史归档与弹窗按需加载）

用户要求系统性治理 AI 高速迭代下的代码堆积风险并按序落地五项长期防线：① **自动卫生看门狗与零告警门禁**：新增 `tests/repo-hygiene.test.ts` 随 `npm test` 秒级校验 `AGENTS.md` ≤22 KB 硬上限、现行规范零死路径、`docs/code-structure.md` 1:1 双向覆盖、Tauri 命令零漏注册/零悬空、前端零孤儿模块与死导出、后端零无条件 `#[allow(dead_code)]`，并在 `.github/workflows/build.yml` 开启 macOS `RUSTFLAGS="-D warnings"`；② **双端镜像逻辑全量自动对账**：代码地图标明前后端同口径的模块一律以共读夹具或交叉比对测试守住；③ **单文件行数止血棘轮与高频热点拆分**：建立 `tests/fixtures/file-size-ratchet.json`（新文件 ≤1200 行、中型文件封顶 3000 行、>3000 行存量巨型文件锁定只减不增并分批拆解高频热点，局部状态与类型禁盲目塞入 `store.ts` / `types.ts`）；④ **历史设计稿与早期日志归档**：已完结的网页效果图与单次设计稿迁入 `docs/archive/`、早期架构决策按月分卷归档以消除检索噪音与并行会话撞车；⑤ **低频二级大弹窗按需加载**：非首屏弹窗改为点开时懒加载以压降主包体积与启动内存。

### 2026-12-08 · 移除输入框打字随行刻度特效，仅保留底栏用量圆环悬停刻度仪表

用户反馈打字时输入框上方冒出的随行刻度尺显得多余，并拍板「只删打字冒刻度，保留鼠标移到底下用量小圆环时在框顶亮出刻度读数」。遂撤除 `ComposerAura` / `composer-aura.ts` 中的 `typingVernierPercent` / `typingVisualUnits`、`data-typing` 样式分支与顶边「隐藏特效 ×」胶囊，同步按「未发布不养闲机器」清理 `settings.rs` / `store.ts` / `SettingsPage.tsx` 中的 `composer_effect`（输入框特效）开关；平时与打字时四处输入台（聊天、启动输入卡、项目助手、负责人私聊）顶沿完全素净，仅在悬停底部上下文 / 订阅额度 / 钱包圆环时展开 64 格光学刻度尺与实时读数，1.8s 完全访问沿框扫光与右上角栖息宠物保持不变。

### 2026-12-08 · 专家团对话体系整体升级（私聊专属直读引擎、统一群内 @专家、只读岗位直连网关与私聊原地实时干活流）

用户追问专家团整体对话设计并拍板「整套做完」，一次收口四处结构性割裂：① **负责人私聊专属直读引擎与三处记忆贯通**：撤除 `OwnerDmView` 借用 `chat_ask_aside`（导致官方 CLI 反复 `--resume --fork-session` 冷启动且靠脆弱正则切 `[[DRAFT_PLAN:...]]` 卡）的做法，新增 `owner_dm_chat` / `owner_dm_cancel` 与 `direct_agent::run_direct_owner_dm`，在按量 API / 直连网关下直接调用结构化提议工具（`propose_draft_plan` / `propose_kickoff_ready` / `propose_task`）出卡，并用 `build_owner_unified_context` 贯通任务书草稿、待办箱、私聊历史、群内 `@` 发言与近期干活轮次；② **群内 `@负责人` 与 `@专家` 统一入口 + 项目助手即时问事**：新增 `group_ask_member`（支持 `step_name` 共享三处记忆与 `expert_id` 严格只读流式回答），群里 `@` 补全与底部点选栏统一收录步骤负责人与项目专家（选中专家时不显示「交给他做」），`assistant_mcp::handle_ask` 默认升级 `mode="instant"`（有直连目标时同轮直接查文件带三处记忆秒回，否则平滑退回待办箱），`handle_consult` 同步兼容直连网关与合资格按量 API 连接；③ **全部严格只读岗位支持直连网关（`gw:<gateway_id>`）**：后端 `projects::slot_allows_direct_gateway` 白名单严格限定 `assistant`、`reviewer`、`step:*#discuss`、`step:*#consult` 与只读 `expert:*` 可绑定 `gw:*`（任何可写/分路/定时/普通对话槽位拒收），`profiles::delete_gateway` 自动清理项目槽位死引用，`reviewer.rs` 原生支持直连网关且保持前后工作区哈希校验与多图视觉能力，`ChatSlotModelMenu` 与 `ProjectAgentsView` 在对应只读岗位置顶展示「直连网关」；④ **负责人私聊原地内嵌实时干活流（`OwnerLiveRunCard.tsx`）**：补齐 `OwnerDmView` 中接受任务提议、下游跟进与导入 Word 批注的后台留原地启动参数（全入口不再强制跳走），并直接订阅 `chat-channel-<tabId>` 在私聊时间线内嵌展示执行计划、实时工具流、上下文用量、流式正文与可原地点击的 `chat_channel_reply` 审批按钮，回合结束自动刷新落盘交差卡，同时保留一键「在完整对话页打开」。

### 2026-12-08 · 无头 AI 三层分流提速（直连模型引擎 + 内置只读工具引擎 + 合规 CLI 瘦身与流式输出）

用户反馈翻译、自动起名、提交信息、雷达解读、项目助手、审稿人、研讨与侧边提问等无头 AI 功能实际用起来普遍偏慢。根因排查确认：绝大多数无头调用（即便是纯文本翻译、起 10 字标题或只读审阅）此前都在后台现拉一遍 Node/Python/Go 编写的完整 Agent CLI 进程（冷启动、加载钩子与 MCP、读大段系统提示、不必要的高思考档、无流式输出），纯等待开销常占 3–12 秒且串联阻塞。用户拍板在不触碰官方订阅与编程套餐合规红线前提下彻底重做为三层分流架构：① **直连 HTTP 模型引擎（`direct_llm.rs`）**：面向用户自行配置的按量 API Key / 中转网关（`AccountType::Api` 及设置页新增的直连网关 `gw:<gateway_id>`），用共享 keep-alive `reqwest::Client` 直连四大协议（OpenAI Chat / Anthropic Messages / OpenAI Responses / Gemini GenerateContent），支持 SSE 流式输出、消费护栏、精确用量记账、`CaptureHandle` 即时取消及轻任务思考档自动降档，全量接管 14 项纯文本内置 AI 功能；② **内置物理只读工具引擎（`direct_agent.rs`）**：在 Rust 内存内直跑多轮工具循环，只暴露路径沙箱锁死的 `read_file` / `glob_files` / `grep_files` 三件纯只读文件工具，并让项目助手进程内直调 `assistant_mcp::McpSession`（零 CLI 启动、零 `mesa_helper` 子进程，保留多轮持久化历史与全套提议卡），同步接管项目助手、只读审稿人、研讨、侧边提问与群内 `@负责人`，摆脱对特定 CLI 安装的束缚；③ **合规边界 + CLI 瘦身 + 体验补齐**：官方订阅账号（`AccountType::Official`）、编程套餐端点（`is_coding_plan_url`）、Cursor 私有协议及带自定义 `extra_args` 的连接严格继续走未修改官方 CLI，绝不绕过；对 CLI 回落补齐瘦身参数（Claude Code `--tools "" --strict-mcp-config --setting-sources ""` + `disableAllHooks: true`，Grok 禁写/禁搜索/禁子 Agent，轻任务压思考档）；批量补名升级 4 路分批并发、PDF 平行翻译并发提至 5、`/context` 明细加文件指纹内存缓存；设置页「AI 专用配置」与按功能单配新增「直连网关（推荐）」分组并自动在删网关时清理引用（定时任务隔离过滤 `gw:*`）；审稿人、群内 `@负责人`、雷达解读、会话摘要与提交信息全面接入实时流式显示。

### 2026-12-07 · Antigravity 桌面客户端会话纳入 Mesa 列表与双通道续聊

用户反馈在 Antigravity 桌面客户端里的对话未出现在 Mesa 对话列表（此前因担心 CLI 接不住桌面端会话而只并入用量统计）。经本机 `agy 1.5.25` 隔离副本实测确认：桌面端（`~/.gemini/antigravity/`）与 CLI（`~/.gemini/antigravity-cli/`）共用同一套 `.db` / `brain/` / `conversation_summaries.db` 结构，传 `--app_data_dir=antigravity` 后无论是命令行续聊（`agy --app_data_dir=antigravity --conversation <id>`）还是原生聊天模式（`agy acp --app_data_dir antigravity` + `session/load`）均能完整加载上下文、正常续聊且保留原标题与 `app_data_dir`；同时确认客户端活跃对话通过 `presence/<id>.lock` 文件锁防冲突。遂取消桌面端排除：① `agy_data_roots_with` 自动收录同级 `~/.gemini/antigravity`（存在时）并按根区分 `desktop_mode` 过滤，统一纳入 `scan_sessions()`、全文检索、上下文明细与删除白名单；② `agy_session_launch_dirs` 与 `resume_args("agy", ...)` 为桌面端会话自动前置 `--app_data_dir=antigravity`，`acp_cli_args("agy", ...)` 同步透传，CLI/ACP 双通道自动路由；③ `claim_session_for` 排除桌面端会话、`pick_claim_successor` 强制同侧接续，防 Mesa 新建 CLI 对话误绑桌面客户端并发新开的对话；④ `usage.rs` 对来自桌面端目录的 `agy` 会话默认按官方订阅（`official = true`）记账，避免虚增 API 花费。

### 2026-12-07 · 对照 T3 Code 补齐八项工作台能力与 Antigravity 合规收口

用户要求对照 T3 Code 完整设计补齐 Mesa 缺项，并专项核对供应商登录方式与多 Antigravity (`agy`) 账号可行性。经拆查确认：① **Antigravity (`agy`) 严守合规底线**：T3 Code 靠注入未公开内部变量（`AGY_ACP_FORCE_FILE_STORAGE` / `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` / 伪造 `SSH_CONNECTION`）绕开系统钥匙串强行拆文件令牌，既易随上游升级失效又触碰 Mesa 2026-12-01 合规红线，用户拍板保留 **「1 个官方 Google 账号 + 任意多条 Gemini API Key / 中转」**，不引入未公开环境变量变通法；② **八项能力逐一落地并按单主题提交**：(1) `official_login.rs` + `OfficialLoginModal.tsx` 统一「添加连接 → 官方账号」与弹窗卡片式官方登录引导（仍驱动未修改官方 CLI，不读存令牌）；(2) `RuntimeOverrides` 补齐单条连接自定义程序路径/配置目录/额外启动参数（导出自动剥离本机路径与疑似密钥）；(3) `official_accounts.rs` 为六家官方目录隔离账号新增 `share_home` 白名单共享配置模式（严禁链接任何凭据文件，删除先解链再删目录）；(4) `gateway_balance.rs` 放开任意 New API 兼容中转站与自定义 HTTP JSON 余额查询，并新增每日 API 估算花费上限与防超额扣费自动拦截；(5) `screen_capture.rs` + `screen-capture.ts` 打通输入框/命令面板/托盘跨窗口「随手抓一屏」；(6) `visual-reply.ts` + `ChatVisualCard.tsx` 复用 `mesa-html://` 沙盒在对话内嵌可交互 HTML/SVG 卡片并增强 `CompareCard` / `ChartCard` 交互；(7) `session_secrets.rs` + `SecretInputModal.tsx` + `mesa-card` `type: "secret"` 落地明文不进对话的临时口令注入与自动脱敏；(8) `guest_share.rs` + `GuestSharePanel.tsx` 复用手机工作台回环加密通道落地单项目只读围观链接与待审批注队列。

### 2026-12-07 · Grok Build 补齐 MCP 原子分发与 OAuth 登录（十家 Agent 全部可写）

用户反馈 MCP 页仅 Grok Build 仍标「只读」询问能否跟进。经 `grok 1.0.100` 隔离 `GROK_HOME` 沙箱抓包实测确认：`[mcp_servers.<name>]` 的 stdio `env` 与 remote `headers` 均原生展开 `${VAR}`/`$VAR`，remote 的 `bearer_token_env_var` 原生注入 `Authorization: Bearer <env>`，`cwd` / `startup_timeout_sec` / `enabled` 均稳定识别，且已提供 `grok mcp login <name>` 浏览器 OAuth 登录子命令。遂将 `agent_specs.rs` 中 `grok.mcp_write` 升级为 `McpWriteCap::Full`，在 `mcp.rs` 新增 `entry_grok_toml` 并把 `write_codex_entry` 泛化为 `write_toml_entry(agent, name, entry)`（与 Codex 共享 `toml_edit` 保格式读-改-写 + 写前备份 + 原子写 + 读回校验，绝不动 `[models]`/`[model.*]` 等其余段），同时补齐 `entry_modified_externally` 与 `mcp_oauth_login_guide`；另注明 Antigravity CLI 与桌面客户端共用 `~/.gemini/config/mcp_config.json`。

### 2026-12-07 · 添加专家补齐：只读专家作答连接、内置按项目类型、添加不覆盖、研讨里就地添加

用户让审查「添加专家」是否做完善、与方案研讨里请专家的区别和整体设计问题。核对后：两处是「名册」与「座位」——成员页加的是长期角色（一份说明书），研讨里的成员是戴着这份说明的模型；问题集中在 ① 导入 / 自定义撞标识会悄悄覆盖已有专家文件；② 移除一点就硬删、绑定成孤儿；③ 只读专家没有绑定位，「用哪家在成员页绑定」不成立；④ 三期对编程、办公开放专家，内置却只有科研顾问；⑤ 加进来不能改、设计稿的「说一句起草」弹框里没有；⑥ 研讨里名册空着没有入口；⑦ 侧栏、开项目弹框与说明书仍把步骤负责人叫「专家」。用户「按顺序修」「一起改」：后端 `experts_save(replace)` 默认拒收重名、`experts_builtin_catalog(workMode)` 按项目类型给、`experts_delete` 顺带 `clear_agent_binding_slot`、助手 `consult` 先读 `expert:<id>` / `reviewer` 绑定且点名不到的专家直接报现有几位（不再拿审稿人口吻顶替），说明与研讨同用 `consult::expert_brief`；前端 `AddExpertModal` 改三种加法（内置分段 / 起草一位 / 导入）、支持编辑，成员页给只读专家加作答连接卡、移除确认，研讨弹框可就地添加只读专家，开项目弹框写「N 位负责人」。细则见 `product-decisions.md` 项目群一节。

### 2026-12-07 · 输入框栖息宠物与桌角摆件拖拽互动（新增机械小键盘 + 全套五件专属动画）

用户提出为输入框宠物与桌角摆件增加互动（如换出键盘拖给宠物触发敲键盘动画等），并拍板采用**全套 5 件摆件全互动**、**打字跟手快敲 + AI 干活匀速轻敲、空闲歇手**以及**键盘/台灯拖给宠物后桌角不再另出摆件**口径：① `buddy-sprite.ts` 新增 `typing` 姿势（黑猫 13×10 与小桌机 11×11 均配左右爪/臂交替拍键双帧），`MesaBuddy` 新增 `frameOverride` 支持由外部按键节拍直驱帧切换；② `composer-pet.ts` 扩展 `HabitatProp` 含 `keyboard`（机械小键盘），补齐非对称右边界吸附判定 `isPointNearPet`（右侧止于摆件缝隙前防原地微抖误投）与 `resolvePropDrop` 五件结算；③ `ComposerPet.tsx` 与 `ChatComposer.tsx` 接通摆件点击切件 / 拖拽浮影递物、单件常驻装备互斥留空（递出键盘或台灯后桌角隐去，点已装备件或气泡按钮收回/切换）、输入法 35ms 合并防双拍的 `keyBeat` 跟敲脉冲及五件专属纯像素动画（小键盘同步起伏亮键、咖啡 15s 提神热气、绿植 20s 开花、台灯克制暖光锥伴读免自动打盹、星月夜灯立即哄睡）。

### 2026-12-06 · 新建项目默认普通项目工作区、按需折叠请专家团（暂不再主动露出代码项目与日常工作）

用户走查专家团时指出 Mesa 当前尚未重点打磨编程与日常工作两种模式，新建项目时不应强制用户在 4 种模式间做选择，拍板按推荐收敛：① `WorkspacesPage.tsx` 的新建/添加项目弹窗去掉顶部四格项目类型栏，改为直接输入项目名与位置创建**普通项目**（`project-kind.ts` 的 `TEAM_CHOICE_LABEL.chat` 由「只要对话」改称「普通项目」），路径下方只留轻折叠入口 `ProjectTeamPicker`（「同时请入专家团」，默认收起；点开或从专家团页「用这个团开项目」进入时自动展开选流程并支持点「先不用」退回）；② `ProjectSettingsDrawer.tsx` 的「项目类型」默认只呈现「普通项目 / 专家团」两项，仅当当前项目本身已是老的 `coding` / `office` 项目时在末尾动态保留其自身选项（可照常打开并随时切回普通项目或请专家团），底层 `work_mode` 与编程/目标页代码暂不动以便后续重启。

### 2026-12-06 · 新对话界面升级：极简地平光晕 + 科研概览卡 + 方案 A 微光单排框 + 方案 B 星尘滑块 + 互动栖息宠物

经多轮 HTML 原型与真机截图复审后用户拍板落地：① 新对话空态背景选用纯光学**极简地平光晕**（`newChatHorizon`，深浅主题分别校准，开聊即卸载；否决程序化绘制的国风具象图案），问候行与可折叠**科研概览卡**（`NewChatOverviewCard.tsx` + `new-chat-overview.ts`，`max-w-[40rem]`，含概览/模型/配额三标签、严守 Mesa 单色阶 `var(--color-heat-N, var(--heat-N))` 的 26 周紧凑热力图与学术/名著用量换算，直连 `get_usage_stats` / `usage_activity` / `plan_quota_overview` / `gateway_balance_overview`，并支持点击有记录方块经 `usage_day_detail` 行内展开带官方图标 `AgentMark` 的当日对话列表，点选活会话直接走 `openConversation` 进聊天页、本地文件缺失时才回落对话管理页）在上方滚区居中舒展并留足底距，输入框稳稳落底，避免展开当日对话与宠物相撞（收起概览时恢复经典居中）；② 输入框保留既有单排紧凑布局、顶沿 64 格光学刻度尺与框下左右控件行，保持 100% 实心哑光 `var(--color-composer)` 与干净锐利 1px 中性细边（不加毛玻璃透雾、不加彩色边框或额外高光线，聚焦清晰提亮）；③ `ChatModelMenu.tsx` 合并为一屏展示无外框轻底 Agent/配置行、滚动模型列表与去内框线分隔的底部**方案 B 随档位变色星簇滑块**（`effortTone` 五档：中性 → 青绿 → 星蓝 → 靛紫 → 星尘紫粉，SVG 有机十字星簇随档递增；不支持手动选档的自动模型或不可切换态改展同高 `AutoEffortCrystal` **折射石英自动晶柱**；底部「换 Agent」图标替换为清晰 `ArrowLeftRight` 并附行内「下一句接力」轻提示；上下文详情浮层暂维持既有圆环形态不做试管）；④ `buddy-sprite.ts` 新增 11×11 **像素小桌机**（`bot`），新建 `ComposerPet.tsx` / `composer-pet.ts` 挂于输入框右上沿边（用户拍板暂只保留**单只**纯像素宠物不叠叠乐、禁用发糊背光雾与 `drop-shadow` 发光滤镜及常驻星标，`MesaBuddy` 新增 `tight` 模式抵消底部空行让脚严丝合缝坐在框沿，`crystalColor` / `auroraPhase` 实现小桌机晶体随思考档位变色及 1.8s 连点三下彩蛋；气泡升级为带定位尖角与图标胶囊操作行的实心迷你气泡，支持悬停暂停自动收起、点空白/Esc 立刻关闭、点击桌角微摆件轮换道具及拖回右角 16px 磁吸归零）；`settings.rs` 扩展 `buddy_style` 含 `bot` 并新增 `new_chat_horizon` / `composer_pet` / `new_chat_overview`（均默认开）。

### 2026-12-06 · 编程与日常工作不做假「团」，专家团专指有分工成员的流程团（方向 A）

用户指出编程与日常工作目前并无真实角色成员，硬叫「编程团 / 办公团」反而稀释了专家团心智，拍板先走方向 A（等以后真做带岗位的基础团再加）：① `ExpertTeamsPage.tsx` 撤掉底部「不套研究流程（编程团 / 办公团 / 只要对话）」三张小卡，专家团页只留真有分工成员的内置团与「我的团」；② `project-kind.ts`、`ProjectTeamPicker.tsx`、`ProjectSettingsDrawer.tsx`、`expert-teams.ts` 统一改称「项目类型」四项：**只要对话 / 专家团 / 代码项目 / 日常工作**，侧栏 `ProjectTree.tsx` 对 `goals` 项目改标 **工作**；底层 `work_mode`（`chat | research | coding | office`）与代码分支页/目标页全部能力原样保留、零迁移破坏。

### 2026-12-06 · 侧栏专家团常驻全部专家 + 最近对话，及项目群/私聊/工位视觉精修（推翻 2026-12-04 侧栏隐藏闲置负责人）

用户审阅 4 张专家团实机截图后，就侧栏与进度条取舍正式拍板并紧接着拍板将步骤对话直接归入对应专家名下折叠展示：① **侧栏专家团常驻全部专家 + 专家名下可折叠子对话**（推翻 2026-12-04 仅列活跃负责人的口径）：`ProjectTree.tsx` 对 `hasGroupRow` 项目在「项目群」下方常驻渲染全部步骤负责人行（点名字进私聊商讨任务书与工位，行尾附 `RunCaret` / 已保存轻勾 / 进行中轻点），各步骤关联的历史对话、活跃标签与步骤研讨直接归属到对应专家名下，默认收起并在专家行旁提供同分叉风格的可折叠圆钮（收起显计数，展开缩进直列并记住展开偏好，正看着的子对话自动展开）；不属于任何专家的零散对话才单列在下方「其他对话」，`OwnerStationPane.tsx` 同步移除重复的「这一步的对话」节；② **顶栏工具条与 `⋯` 弹出菜单统一升级同心圆角浮层**：`ProjectGroupView` / `CodingTeamView` / `GoalsTeamView` 顶栏「研讨」按钮齐高至 `28px` 并补 `Users` 图标，`ProjectAssistantPanel` 与 `OwnerDmView` 的 `⋯` 菜单及窄屏成员切换浮层统一改用 `.ccode-composer-popover`、逐项配 Lucide 图标并在危险项「清空记录」前加分隔线；③ **项目群顶栏进度条轻量化与窄栏完结文件适配**：`ProjectGroup.tsx` `StepperChain` 改用 3px 细圆点虚线链（10px 等距）与 18px 无矩形遮罩圆圈及 6px 末端菱形；`CloseoutPack.tsx` 新增 `compact` 窄栏模式（双行头 + 单列列表）；④ **负责人私聊与工位去重及归档根回落修复**：`OwnerDmView.tsx` 宽屏合并为单排编号专家切换条并去重双份「继续」主按钮，已拍板且有轮次记录的步骤收起顶部重复的方向总表与任务书卡（可在工位展开调整），`owner-dm.ts` 新增 `cleanRunReplyBody` / `formatRunPreviewSnippet` / `dedupeRunCardDisplay` 清洗截断符号、合并同会话重复摘要与累计费用并补直达「打开对话」；`OwnerStationPane.tsx` 与 `OwnerDmView.tsx` 严格区分 `status === "active"` 活跃工作树与已归档工作区，按需双根探测交付物并记录实际来源根（根治已保存步骤误显 `0/N` 与点不开真文件），同时自动隐藏空「要你」区。

### 2026-12-06 · 专家团（项目群 + 负责人私聊 + 工位）三批次根源重构与自动接力落地

审视专家团与旧步骤步进器的融合断缝后，用户拍板按三批次一次性根治：① **补齐全部断头路与回环**：有流程科研项目同级按需挂载 `ProjectUserTasksView reviewModalOnly` 原地承接目标与流程外专家任务的成果验收（零空闲轮询，采纳后自动完结对应单路任务）；`OwnerDmView` 区分首次开工与已有工作区续跑（`continueOrFreshRound` 经 `ensureActive`/`bringLatest`/`continueRoute`，绝不再对已有工作区调 `create_workspace`），行内开工卡直接带着所选连接、分路（`onOpenLanes`）与待办箱积压项启动且不二次弹框，补齐上游未保存提醒、窄屏顶部负责人下拉切换、EndNote 文献来源同步草稿、未开工实时拼装 `TASK.md` 预览及原生 RIS 文件选择导入；`TerminalPage` 顶栏新增 `← 某负责人 / ← 项目群` 一键原路返回胶囊（复用侧栏 `projectOwners` + `ownerReturn`，零额外 IPC），`WorkspaceReviewView` 保存后「去下一步」直达下一步负责人私聊；② **三区清晰分工与旧维护能力原生融合**：项目群中区保持纯粹对话，将待续走、待批单、流程外的活、定时动态、在办线程、负责人待办箱与「完结文件 / 收起临时副本」统一收归右侧 `GroupOverviewPane`，负责人间传话达 4 条上限时提供 `mail_release`「接着送」；输入框打 `@` 统一浮层先列步骤负责人再列项目文件，「交给他做」同步写入群聊可回溯回执，派活给未开工步骤平滑入待办箱；`OwnerStationPane` 原生融合退回补文献（`ReworkDialog`）、跟进更新、Word 批注导入、文件版本与交付物产出状态点，并以轻量 `ResearchOverlaysHost` 替代隐藏挂载的 `<ProjectGroup surfaceHidden>`；③ **私聊原地联动执行与授权清单自动接力**：`PendingTerminal.background` 允许在后台静默启动终端标签而不踢出私聊，运行中在私聊原地展示实时状态卡（含信任一键放行、回答人工问题、全屏看终端与经 `pty_id_for_run` + `pty_kill` 的真正停下）；只读私聊解析 `[[PROPOSE_TASK:...]]` / `[[KICKOFF_READY:...]]` 自动生成一键执行卡；新套研究流程项目在 `apply_pipeline_template_at` 自动初始化推荐 `[group.delegation]`，由 `ProjectGroupView` + `group-auto-relay.ts` 承接补料链、低风险待办与交前自查自动接力（严格遵守单项目 ≤ 1、跨项目 ≤ 2、单步每日 ≤ 4 与绝不静默跑重启前旧事的硬护栏）。

### 2026-12-04 · 项目群 / 团队对话 / 负责人私聊对齐聊天层 UI 与就地选模/思考强度

用户询问项目群能否直接复用聊天层 UI 与对话模型选择并拍板按推荐整体对齐：① **界面统一对齐聊天层**：`ProjectAssistantPanel`（覆盖项目群、编程/目标团队对话与右侧抽屉/停靠栏）与 `OwnerDmView`（负责人私聊）同步改用 `bg-chat-canvas`、`.ccode-chat-column`、贴输入框底缘 `.ccode-chat-fade`、带悬停复制/编辑重发的 `bg-chat-bubble ccode-chat-user` 提问气泡、无外框 `ChatMarkdown` 回答与 `ChatSelectionBar` 划词浮条、`ComposerAura` + `.ccode-composer-box` 单排输入框（含渐隐、展开/收起与 WKWebView 输入法锁）以及 32px 底栏，同时完整保留 `@负责人`、`问他们 / 交给他们做`、`@文件`、截图与派活/补料/项目知识卡片；② **就地切换直写项目槽位，双向同步不打架**：新建 `chat-slot-model.ts` 与 `ChatSlotModelMenu.tsx`（与 `ChatModelMenu` 同源的 `.ccode-composer-popover` 三视图菜单 + `EffortSlider`，预载 `combo_surface` 防首帧跳动），项目群/项目助手切 Agent/连接/模型/思考强度直接通过 `set_project_agent_binding` 写入 `assistant` 槽（支持一键「跟随项目默认」清槽），与成员页保持同一份真源；负责人私聊同步替换为同款菜单并直写 `step:<步骤名>#discuss`（支持一键「跟随成员默认」清槽，不改写该成员干活主槽 `step:<步骤名>`）；③ **全链路打通思考强度**：放开 `projects.rs` 对 `assistant` 槽的 `effort` 拦截（仍拒写权限），经 `project_assistant_chat` / `ai_assistant_agent`（含 Kimi ACP `session/set_config_option` 与持久会话键比对）/ `ai_inspect_readonly` / `ai_prompt_impl_full` / `chat_ask_aside` / `mobile_workbench` 全线透传，并在 `combo::apply_to_profile` 前写入 `request_policy.reasoning_effort` 以保证不支持思考档的模型/网关安全回落；成员页 `assistant` 槽同步露出「思考强度预设」。

### 2026-12-04 · 聊天顶栏下不加渐隐

同日给对话流顶部加了 20px 渐隐（字滚到顶栏下面淡出），用户看过后否决：顶栏下面直接切开即可，渐隐只保留贴输入框的底部那一段。

### 2026-12-04 · 侧栏去掉闲置负责人「另外 N 位」折叠行

用户看整页截图时指出项目群下的「另外 5 位」意思不明，拍板去掉。侧栏仍只列在做 / 要你 / 没看完的负责人（2026-11-30 §22.2 第 3 条），闲着的不再留折叠入口，到项目群步进器或成员页找。

### 2026-12-04 · Kimi 2.9.0 默认全屏，Mesa 不钉回普通模式

macOS 金丝雀复核 Kimi 2.9.0 时一度怀疑默认全屏读不到实时预览，排查后确认真因是新信任问句「Trust this project?」（已修）；另抓全屏对照，实时预览与审批菜单同样读得出。是否注入 `KIMI_CODE_TUI_FULL_SCREEN=0` 换取终端回滚，用户拍板 **保持现状**：不覆盖用户在 `tui.toml` 的模式选择（`product-decisions.md` §一）。

### 2026-12-04 · 侧栏底部「设置与工具」与各家用量圆环自适应合并单行（方案 A · 形态 1）

为消除侧栏底部两行半空叠放（约 `106px` 占去近两条对话空间），用户选定 **方案 A · 形态 1**：① 从 `RailQuotaStrip.tsx` 抽出 `useRailQuotaItems()` 给 `App.tsx` 同步判断，展开侧栏且存在 ≥1 个额度/钱包圆环时，底栏自动合为约 `56px` 的单行——最左固定 `40px` 宽「上 28px 圆形齿轮钮 + 下『设置』小字」（与右侧圆环双层基准线严格齐平，有新版本时齿轮角亮绿点并切为「有新版 / 更新中」），细竖线分隔后右侧横排各家圆环（默认宽稳排 4 个，超宽平滑横滑）；② 未配置任何额度时自动退回原整行「设置与工具 + 更新胶囊」，收起图标侧栏维持竖排叠放；③ 补齐互斥联动：打开设置菜单立刻收起圆环详情卡且悬停不抢弹，点击圆环则自动收起设置菜单，详情卡锚定到底部操作坞左缘对齐侧栏。

### 2026-12-04 · agy 第三方网关原生模式复测后仍不放开

agy 1.5.24 假网关复测：`agy acp` 仍无 `--settings` / `--model`，Mesa 自定义型号（`mesa/*`）仍报 `Unknown model ID`；选内置 Gemini 型号时请求会带官方型号名打到 `GOOGLE_GEMINI_BASE_URL`。但 ACP 不读会话级设置文件，不写全局 `modelProvider` 时 `session/new` 报 `Authentication required`，须先 `authenticate` `gemini-api-key`，而 agy 会把登录方式持久写进 `~/.gemini/antigravity-cli/cache/acp-auth-state.json`（覆盖用户原有的 `oauth-personal`，影响 Zed 等其他 ACP 客户端）。用户拍板**先不放开**：agy 第三方网关继续一律走兼容模式，`nativeModeAllowed` 与 `pty.rs` 护栏不动。细则 `docs/design-chat-native-mode.md` §3 第 3 条。

### 2026-12-04 · 撤除即时可见界面操作的多余右下角提示与撤销弹窗

用户贴出「已切到浅色外观」右下角提示遮挡输入框发送键的截图，明确要求去掉这类「多余提示与不需要的撤销弹窗」。确立统一口径：**界面当场已肉眼可见的直接操作，成功时不弹右下角 `toast`，也不附多余撤销钮；仅失败/异常或结果不在当前视野（如剪贴板复制、文件导出、后台任务启动、收件箱 5 秒审批防误触窗口）才出提示**。本轮清理涵盖：顶栏一键深浅外观切换（`TopbarQuickActions`）、关闭打字刻度特效及其「撤销」弹窗（`ComposerAura`）、快捷键缩放界面大小及其「恢复 100%」弹窗（`App.tsx`）、分支菜单创建/切换/删除工作树成功提示（`ChatBranchPicker`）、对话重命名成功提示（`TerminalPage`）、侧栏对话移入/移出步骤成功提示（`ProjectTree`）、手动刷新手机状态（`MobileWorkbenchCard`）、暂停/恢复自动流转开关（`DelegationSettings`）、聊天内新建对话文件夹切回提示（`WorkspacesPage`）与移除专家成功提示（`ProjectAgentsView`）。

### 2026-12-04 · 取消新会话输入框下方整排起手胶囊，保持空态界面干净

用户反馈新会话输入框下方的起手标签（「梳理课题进度」「把新文献做成笔记」「检查引用是否齐全」「请几家研讨」等）日常几乎不点，并拍板「整排全部去掉」。在 `src/components/ChatEmptyStart.tsx` 中撤除全部起手提示词、随手聊「接着做」与空态「请几家研讨」胶囊（研讨在侧栏项目 `⋯` 菜单与对话管理栏头照常可用，切换项目直接使用框下项目按钮），普通新会话下组件返回 `null`（外层居中留白容器不动，保持视觉居中与切出空态动效），仅在重启后的恢复占位标签保留「这段对话还没接回 · 接着聊 · 看离开时的画面」一行链接；同步清理 `src/chat-empty-start.ts` 中不再使用的 `STARTER_PROMPTS` 与 `recentProjectStarters`。

### 2026-12-04 · 取消侧栏「按空位自动补满对话」，各文件夹固定默认列 5 段

用户反馈在侧栏收起一个项目文件夹时，上方的「随手聊」会自动把新腾出的纵向空位吃满、突然多展开十几段对话导致整个列表乱跳。正式取消 2026-10-23 引入的 `chatQuotas` / `chatSlots` 按侧栏高度从上往下补满设计，改为纯函数 `folderChatLimit(count, extra)`：每个展开文件夹独立按固定默认 **5 段**（`SIDEBAR_CHAT_LIMIT`）显示，仅在用户主动点「显示更多」时按 10 段增加、点「收起」回到默认 5 段，收起或展开任何文件夹都不再连带改变其他文件夹的显示条数；移除 `ProjectTree` 的 `ResizeObserver` 高度测量与 `quotaOf` 联动计算。

### 2026-12-04 · 预付钱包与订阅额度解耦：默认纯余额三色状态 + 按钱包就地自设「参考满额」（方案 A）

用户指出预付钱包并无天然上限、用历史累计充值算百分比既不准确又与侧栏固定水位口径冲突，经三案对比正式拍板 **方案 A**：① 新增 `src/wallet-budget.ts`（`ccode.wallet.budgets` 本地快照，按 `origin|account` 归属）与共享内联编辑器 `src/components/WalletBudgetInlineEditor.tsx`，让 `RailQuotaStrip` 与 `ChatQuotaRing`（含输入框光学刻度尺悬停与详情浮层）统一收口至 `resolveWalletMeter`；② **默认纯余额模式**：预付账户钱包不画基于历史总充值的假进度条与假百分比——侧栏画整圈三色状态环（CNY < ¥50 / < ¥10、USD < $10 / < $2 分别转黄/红）+ 紧凑金额（如 `¥4.9k`，隐私遮罩时写 `充裕/偏低/告急`），聊天底栏与详情卡仅展示真实余额与累计已用；③ **可选自设参考满额**：用户在任一钱包详情卡里点「设参考满额，按百分比看余量」填入金额后，三处立即同步按 `余额 ÷ 参考满额` 画进度环、40 格刻度条与剩余百分比（≤20% 黄、≤5% 红），随时可修改或清除回纯余额；单把有限额密钥（`source !== "wallet"`）始终保留真实网关上限比例。

### 2026-12-04 · 侧栏亮度与图标精修 + 侧栏底部新增「各家用量圆环条」与「设置与工具」入口

用户审阅侧栏截图并附上多厂商圆形用量环与 40 格刻度条参考图后拍板四处改进：① 撤去顶部「新对话」常显突出底框（`.ccode-rail-new-chat`），顶部 4 项入口与侧栏所有会话标题统一恢复原 `text-l1` 主亮度；② 编程项目节头统一换回文件夹图标（`Folder / FolderOpen`），消除与下方 `</> 编程` 入口行的双 `</>` 重叠，保留右侧 `main` 分支胶囊；③ 左下角底座文字从 `Mesa v0.2.3` 改为直白的 **设置与工具**（副标展示当前所在工具页名或 `已就绪 N 家`，版本号收进菜单顶行）；④ 在「设置与工具」上方新增 `src/rail-quota.ts` + `src/components/RailQuotaStrip.tsx`：展开态横排、图标态纵排展示所有带额度的订阅套餐与钱包网关 32px 品牌进度环（绿/黄/红语义弧 + 中央品牌图标 + 剩余百分比，遵守用量页隐藏/排序与隐私遮罩偏好），悬停或点击在侧栏右侧弹出复用 `ChatQuotaRing` 同一份数据与 `QuotaTicks` 的 40 格刻度条详情卡。

### 2026-12-04 · 输入框特效转轨拍板「方案 A：打字随行光学刻度尺 + 用量悬停仪表 + 1.8s 沿框完全访问扫光」，钱包底栏统一圆环

用户对比 Antigravity 深色双排高输入盒与 Mesa 46px 单排紧凑输入框后指出：紧凑单排框内不适合放冰霜花纹，且平时无需常驻静态刻度点或游标——**只有在输入框打字时，顶沿光学刻度随输入文字视觉长度动态生长，平时彻底素净无特效**；同时鼠标悬停底栏上下文 / 订阅额度 / 钱包圆环时，直接在输入框上方展示完整 64 格额度刻度与精简读数，**点击**才弹出完整详情卡。同时明确两点精修：① 钱包余额底栏同样改用 `MicroRing` 圆环（隐藏具体金额时改显「余额 N%」），悬停读数与点击详情卡一并展示剩余百分比、总额度及本密钥额度；② 切到「完全访问」不把 64 格刻度染红，改为沿输入框圆角外圈从容扫过一圈 **1.8 秒**（`FULL_ACCESS_SURGE_MS = 1800`，权限字 `.ccode-perm-flash` 同步 1.8 秒）。实现收口在 `src/composer-aura.ts` + `src/components/ComposerAura.tsx` + `src/App.css` + `src/chat-quota.ts` + `ContextRing.tsx` / `ChatQuotaRing.tsx`：① 彻底去掉 Canvas 每帧循环与框内花纹，改为纯 CSS 64 格光学刻度尺：`typingVernierPercent` 按视觉宽度（全角=1.0、半角=0.52、换行=12；首行线性映射到 84%、多行平滑渐近 100%）驱动仅在文字对应区间生长的随行刻度，空输入零噪点、零动画；② `useComposerMeterPreview` 经 120ms 移出防抖承接 `ContextRing` 与 `ChatQuotaRing` 的悬停汇报，点击展开详情卡时立即清掉上方读数避免重叠；关闭打字特效（打字态顶边 `隐藏特效 ×` 胶囊或设置开关）后，悬停圆环仍可在输入框上方干净呼出刻度尺读数；③ `walletRingRemainPct` 统一计算限额密钥、不限额、有/无总量账户钱包的 0–100 剩余圆环比例。

### 2026-12-04 · 输入框特效改版拍板「方案 4：景深细雪 + 真分形冰霜」（彻底去除顶部波浪）

用户实机评估「山岚轻雾」初版后反馈输入框上方波浪厚重不够精致，随后在 6 套基于 Magic UI / Motion Primitives / React Bits / Aceternity UI / Apple 灵感制作的实机对比图鉴中正式拍板 **方案 4（景深细雪 + 真分形冰霜）**。`src/composer-aura.ts` 与 `src/components/ComposerAura.tsx` 随之整体替换：① 彻底取消顶部起伏波浪，保留干净圆角与 1px 冰晶微光边；② 飘雪画布覆盖整个待发队列与上方 74px 空间，分近景清晰雪粒与远景柔焦散景雪两层斜向飘落，并在输入区顶边下 ≤38px 处平滑淡出不挡正文；③ `ComposerCornerFiligree` 改用确定性 60° 递归分形算法在按需重绘的 Canvas 上绘制右上与左下边角冰霜枝晶与微霜粒（静态零每帧开销）；④ 切到「完全访问」时，2.4 秒内沿输入框上沿由中心向两侧扫过 1.5px 警示微霞光弧，并同步暖化细雪与霜花边角。

### 2026-12-04 · 聊天输入框回归 Mesa 单排紧凑布局，框下控件行统一对齐

用户评估嵌套托槽输入台后决定回归 Mesa 原有的轻盈单排输入框，并确认两处顺手理顺方案：① `ChatComposer` 撤回外槽 `topDock` / 内嵌 `.ccode-composer-inner` 双层壳，恢复单排紧凑 `.ccode-composer-row`（`+` · 正文 · 发送块，14px 圆角），同时完整保留无蓝框中性聚焦、山岚轻雾微星特效直贴输入卡上沿，以及升级后的 `.ccode-composer-popover` 同心圆角菜单；② `ChatSurface` 把原先会在开聊后掉去窗底状态栏的控件统一收成框下正下方一行（`mt-1.5` 与输入框左右齐平、底留 `pb-2.5` 呼吸距），按 Mesa 原序排布 **左：权限 · 项目 · 分支/工作树（或对话中 Git 改动） / 右：上下文 · 额度 · 模型**，并接入 `showStatusMeta`（跟随「设置 → 外观 → 底部状态栏」开关仅显隐分支改动与上下文/额度指示，权限、项目、新对话分支与模型始终保留）。

### 2026-12-04 · 顶栏右上角改为可自定义纯图标快捷操作栏，并修复「问项目助手」定位与跳转

用户反馈右上角「⌘ ⌘K」命令面板按钮重复且询问是否需要保留、手机添加等功能应放哪里，同时指出「问项目助手」跳转异常；经方案确认拍板 **方案 A（自定义纯图标快捷操作栏）**：① 新增 `src/topbar-quick-actions.ts` 与 `src/components/TopbarQuickActions.tsx`，用统一 `size-7` 纯图标组取代原文字按钮（告别 macOS 双 `⌘`），紧邻 `#ccode-titlebar-chat-actions` 左侧并以自动显隐的细竖线 `.ccode-titlebar-chat-sep` 分隔；内置 **从手机添加 / 问项目助手 / 命令面板 / 深浅外观 / 常用提示词 / 隐藏或展开侧栏** 6 项（默认露出前 3 项，全关可极简），右键任意图标可就地增删改序，并在 **设置 → 外观** 与命令面板同步开放管理入口；② 修复 `assistant-dock.ts` / `assistant-actions.ts` 遗留跳转问题：旧 `toggleProjectAssistant`、`case "step"` 与 `case "split"` 仍在工作台退役后误跳至 `workbench`（专家团页）且未过滤纯对话文件夹；现统一经 `resolveAssistantTarget` 按「当前对话所属团项目 → 项目页正看团项目 → 唯一团项目 → 最近问过/进过的团项目」定位，多团项目且不在具体项目里时顶栏图标直接弹出轻选单挑选，回答内「看某一步」「拆目标」准确落回对应项目页。

### 2026-12-04 · 新对话输入台支持选择分支与工作树（方案 A · 护主仓）

用户询问新对话能否像 Antigravity 一样在输入框顶槽直接选分支与工作树，并在「未建工作树的本地分支：自动挂独立工作树（方案 A）vs 原地切主文件夹（方案 B）」中正式拍板 **方案 A（护主仓）**：① 新增 `src/chat-branch-picker.ts` 与 `src/components/ChatBranchPicker.tsx`，在聊天空态（`ChatSurface` 顶槽）和终端启动卡（`TerminalLaunchPanel`）紧邻 `ChatProjectPicker` 挂载，选中 Git 仓库时自动露出；② 所有已有工作树（主仓与关联工作树）均可直接点选切入其目录，左侧项目芯片通过 `onResolvedRepo` 保持显示主项目名且不丢项目默认 Agent 绑定；③ 点选未建工作树的本地分支直接调 `coding_create_worktree(source=Local)` 建独立工作树并切换，绝不改动主文件夹检出；底部提供「在新工作树中开始」（`source=FromBase`，留空自动命名 `chat/MMdd-HHmm`）；④ 后端 `coding.rs` `overview_at` / `create_with_source` 增加 `resolve_primary_repo`（沿 `--git-common-dir` 归一化），确保身处关联工作树时再查列表或再建新树仍准确归属到主仓与 `~/ccode/worktrees/<主仓名>/`。

### 2026-12-04 · 侧栏左下角单入口弹出菜单 + 聊天层悬浮设置大窗

用户对照 Claude Desktop 左下角单按钮弹层与 Antigravity 悬浮设置大窗，在「纯左下菜单 / 全收进弹窗 / 两者融合」中拍板推荐融合方案：① **左下角收成单一底座 + 向上弹出菜单**（`App.tsx`）：撤掉底栏一排 5–6 个小图标与拖拽排序，换成 `[M▁] Mesa ⌃` 单行底座（图标态为单枚居中徽标），点开弹出 14px/7px 同心圆角菜单，清晰列出 **连接 / 技能 / MCP / 用量**（含快捷键，直达宽屏整页，避免重型表格、热力图、编辑抽屉和添加向导出现弹窗套弹窗）、**设置（⌘,）**、**帮助 ›**（原地子视图）与 **发送反馈**；② **设置改为聊天层悬浮大窗**（`store.ts` `settingsOpen` + `Modal bare` + `SettingsPage mode="modal"`）：`setPage("settings")` 与 `goEntry("settings")` 统一拦截为打开悬浮大窗，不切走当前页面，保留对话滚动与输入草稿；复用 `Modal` 的 `openStack` 让嵌套的反馈/许可/确认框按层 `Esc` 关闭，再按 `Esc` 或 `⌘,` 秒回聊天。

### 2026-12-04 · 整窗外壳与聊天质感升级「方案 C · 旗舰融合」（单层顶栏、去脏玻璃、双层输入台与精排排版）

用户对照 Claude Desktop 与 Antigravity 截图指出 Mesa 整体视觉偏粗糙，评审离线交互对照稿（`docs/design-shell-upgrade-mockup.html`）后在 A / B / C 三案中正式拍板 **方案 C · 旗舰融合**（严格对齐当日定稿的「风格 A · 主题建筑感」，继续禁用高饱和亮琥珀与生硬黑白反色）。落地五处结构升级：① **单层 42px 无缝顶栏 + 零外缝贴边**：`App.tsx` 按侧栏宽度 `railWidth` 将顶栏无缝分色（左玻璃、右画布），`TerminalPage` 经稳定槽位 `#ccode-titlebar-chat-title` / `#ccode-titlebar-chat-actions` 把对话标题与 3 枚工具图标直接挂入顶栏右半，彻底消除旧版双层顶栏与 5px 浮盒外缝；② **去脏玻璃与暖曜石炭灰底色**：`--ccode-shell-base` 从 28%/60% 提至 84%/86% 压住壁纸混浊透色，默认 `neutral` 深色从 `#111111` 精校为 `#1b1a18`（同步 `XTERM_BG_FG.neutral`）；③ **侧栏静谧降噪与完整底栏**：`新对话` 做成 `.ccode-rail-new-chat` 柔抬药丸，非激活对话行压到 `text-l2` 并新增右对齐紧致相对时间（`compactRelTime`），底栏取消「2 图标 + ›」折叠抽屉改为左「设置」+ 右快捷图标与「帮助」；④ **双层一体化输入台**：`ChatComposer` 升级为 `rounded-2xl` 建筑景深卡，微凹顶槽（`topDock`）收拢项目/分支改动/权限/上下文环，底行整合 `+`、模型菜单（`bottomRight`）与风格 A `SendBlock`，聊天态撤去冗余外部 `TerminalStatusBar`；⑤ **编辑级阅读节奏与轻量化本轮改动卡**：正文 `--chat-base` 提至 `14.5px`（Windows 守 `14px` 整数）、行高 `1.68`、行内代码去硬框，`TurnDiffCard` 折叠态收成贴合内容宽度的紧致胶囊。

### 2026-12-04 · 输入框极简特效「山岚轻雾与微星尘」（全素色无琥珀、包裹待发队列、完全访问联动）

用户参考 Antigravity 下雪特效，要求给 Mesa 输入框加上契合 Mesa 风格、深浅色自适应、常驻开启（设置页与悬停边缘均可关闭）、包裹待发队列并与「完全访问」提醒相呼应的输入框特效；同时明确去掉刺眼的琥珀强调色，走一眼可辨的极简自然观感，最终拍板 **「山岚轻雾与微星尘」**。实现收口在 `src/composer-aura.ts` + `src/components/ComposerAura.tsx`（`ChatComposer` 与 `TerminalLaunchPanel` 共用）：① 画布取当前主题自身的中性前景色与雾灰（`--color-l1` / `--color-l3`，零 `--color-mesa-amber`），在输入框圆角上沿画双层徐徐流动的轻雾脊，向上飘散细碎微星点与稀疏十字星芒；② `ResizeObserver` 测量输入框相对 dock 顶部的真实距离（`offsetTop`），有待发队列（`AcpQueuedBubbles`）时粒子天空自动向上延伸覆盖整张队列卡（`z-20`、`pointer-events: none`，不挡点击也不压过 `z-40/z-50` 弹层）；③ 框内边角以轻矢量 SVG 绘出玻璃折射雾纹与微星（正中打字区保持素净）；④ 特效上沿设轻量悬停带，悬停浮出简约 `×` 关闭钮并持久化 `settings.composerEffect = false`（附一键撤销提示，可在「设置 → 外观 → 输入框特效」重开）；⑤ 切到「完全访问」时，2.4 秒内同步掠过中心向两侧荡开的克制警示微霞光浪并扬起一批警示微星（关闭常驻特效后仍以同款纯 CSS 光浪与边角轻辉呼应）。隐藏标签页、后台窗口与系统「减弱动态效果」自动停帧省电。

### 2026-12-04 · 卡片与 UI 成熟质感正式拍板「风格 A · 主题建筑感」（去刺眼亮琥珀、非生硬黑白反色）

用户评审聊天交互/显示卡片风格图鉴（`docs/design-chat-cards-mockup.html`）时明确两条底线——不用过于抢眼的高饱和亮琥珀，也不用生硬死白的纯黑白反色块——并在三套成熟候选（A 主题建筑感 / B 期刊鼠尾草 / C 烟熏微光玻璃）中正式拍板 **风格 A · 主题建筑感**。规范已同步定稿进 `docs/conventions/design-system.md`：全站聊天显示卡、交互提问卡、互动小工具卡与后续 UI 收敛统一跟随当前主题的克制主色 `--color-cta`（默认「极简灰蓝」为沉稳钢蓝 `#376da8` / 浅色 `#2e5d91`），主按钮带 1px 顶部微光沿与细边，选中态与多选芯片采用 `13%` 主题色柔和淡染 + `36%` 温和细边，信息显示卡保持 `.ccode-well` + `0.5px` 细线克制分层，交互卡以 `--color-composer` + 顶部 1px 主题色微光沿与轻景深区分。

### 2026-12-04 · 新建项目弹窗里就选团（改附录 B.4）

用户走流程时指出新建项目的方式与弹窗样子要改，选了「弹框里就选团」，并给了一张简约参考稿（一排铺满的分段控件、一句说明）。改成：弹窗顶上 `ProjectTeamPicker`（只要对话 / 研究流程团 / 编程团 / 办公团，默认只要对话），研究流程团多一行「流程」挑哪一套，注册后经 `team-apply.ts` 直接套上并落到项目群；原来那段让人建完再去专家团页请团的长说明去掉。专家团页「用这个团开项目」原是另一个功能重复的弹窗，删掉，改开同一个弹窗预选好（`newProjectOpenReq.teamId`）。对话文件夹仍是默认、请团离开与老项目归类不变。

### 2026-12-04 · 团项目三期：成员页同一段序，编程办公只请只读专家

按 `docs/design-team-project-shell.md` 三期落地成员页：三种团同一段序（项目默认 → 项目助手（含动手）→ 工作单元 → 专家 → 其他用途），原「专属绑定」拆成两段、各卡内容与开关不变。专家段对编程、办公开放时定为**只请只读的**：能动手的专家靠项目群的单路活认领开跑，编程、办公没有这条路，要动手的活本来就走开工单 / 派活单，再给「能动手」只会请进来用不上。专家进研讨同日落地（用户「全部执行完成」）：成员仍按「连接 × 模型」挑，另带专家身份；发起时把专家说明快照进这场研讨（之后改专家文件不影响这场），每轮开场放在规矩前、写明只给意见；没有新开专家自己的连接选择，默认用成员页给他绑的那条，没绑挑和已请的不同家的。

### 2026-12-03 · 团项目：三种工作方式一种干法（方案第二版，用户「都按推荐定」）

用户说三种工作方式各有一个项目面板、展示各不相同，现在又加了专家群，要求调研 Orca、T3 Code 和 GitHub 上做得好的 Agent 团队、项目 bot 再定设计。调研（Orca、T3 Code、Multica、Paperclip、Linear、Claude Code agent teams、MGX、ChatDev 2.0、Vibe Kanban）收敛出五条：工作单元是骨架、对话挂在单元上；Agent 是被指派的成员而非人设，只 @ 不算派活；一个收件箱只收要你拍板的；一个外壳服务不同的活；花费与额度看得见、新成员先只读。方案写进 `docs/design-team-project-shell.md`，外壳七处统一（侧栏、页签、概况、项目助手与说话规矩、要你、成员页、花费），不学常驻领队、预算硬停、拖卡看板、全局 bot。第一版只统一外壳、三种工作面原样；用户指出项目群从步骤卡改成群聊卡片是因为卡片操作繁琐，这个理由对编程、办公同样成立，第二版定原则「操作靠说，卡片只放结果与拍板」：三种团都是顶上全景条（步骤 / 车道 / 目标）+ 中间项目对话 + 右栏概况，编程新增开工单与进展卡（一张单开一条车道、人点才开，守 §5.4），原分支地图与目标清单收进「全部」、不删按钮；车道与目标不设负责人。三处用户「都按推荐定」：① 编程、办公团中间换成项目对话（改第 80 条前一半）；② 编程开工单点了在新工作树里开对话；③ 页签同名同序与专家、研讨开放。按设计稿 §7 分三期落地。

### 2026-12-03 · 专家团到项目群的大方向收口（用户「都按推荐定」）

用户问整个框架方向对不对，Claude 判断骨架对（负责人是岗位、事实由程序算、授权与封顶写在程序里、调度归程序），风险是「群」的比喻把功能往聊天带、角色与说话的路越来越多、扇出花费。用户要求先定大方向，写进 design-expert-roster 附录 C：团 / 群 / 私聊三层各管一件事；角色收成项目助手、负责人、专家三类；群里与私聊一套说话规矩（回车只读、动手落成单、研讨一个入口）；群里放什么不放什么；「要你」一处真源；一个动作默认最多调一次 AI、自动化到第三级为止；名词预算与新手金线；页形随活的形状。三处待定用户「都按推荐定」（名字先否「外援」、再定「专家 / 添加专家」）：① 顾问与流程外专家合称「专家」、入口叫「添加专家」；② 编程 / 办公团不套群、附录 A 多路派活搁置；③ 冻结新角色、新消息样子、新自动化层级。收敛活按附录 C.10 逐件提交。

### 2026-12-03 · 项目群里 @ 负责人默认「问他们」

用户问「我在项目群里问所有人，为什么只有项目助手回答，那群的意义是什么」，按方案定（「按这个做」）：@ 菜单顶上加「所有负责人」、单个可多选；@ 了回车默认「问他们」，被 @ 的各位用各自研讨连接同时只读作答（复用 `chat_ask_aside`，带群里最近几轮与这一步情况），答案按流程顺序以成员发言（`AssistantTurnDto.member`，`assistant_log_append_member`）记进群记录、项目助手下一轮的上下文也带上；「交给他做」照旧写待办箱；不 @ 仍由项目助手答；拿不准的仍走研讨。代价：问所有负责人花费约 N 倍。细则 design-expert-roster §15 第 78 条、§6.1、§20.2。

### 2026-12-03 · 「请了专家团才有项目页」四处待定按推荐定并落地

用户「都按推荐定」：① 对话文件夹的定时任务放项目设置抽屉；② 编程团、办公团也加侧栏入口行（「编程」「目标」），所有已添加项目的名字只开合；③ 没套流程但记过目标的科研项目按办公团显示，页面不动；④ 对话文件夹不出项目助手。新文件夹加进来是对话文件夹（`work_mode = chat`，后端白名单加 `chat`，`chat` 不算目标、照科研补 git 底座），建项目弹窗不再问工作方式；归类只在显示时由 `project-kind.ts` 现算、不写盘；抽屉「工作方式」一行改为「专家团」。细则见 design-expert-roster 附录 B。

### 2026-12-03 · 「请了专家团才有项目页」方案（待用户定）

用户提出工作、编程项目也做成简单的专家团，选了团才出现项目页，否则像普通客户端，添加项目只有对话。方向用户已认可，完整方案写进 design-expert-roster 附录 B：项目分「对话文件夹」（`work_mode = chat`，无项目页）与「团项目」（研究流程团 / 编程团 / 办公团，后两者是现有页面原样包成团）；建项目不再问工作方式；对话文件夹的连接绑定进项目设置抽屉；老项目只在显示时现算归类、不写盘。四处待定（对话文件夹的定时任务与项目助手、编程 / 办公团是否也加入口行、记过目标的轻量科研项目归哪）等用户拍板后再实现。

### 2026-12-03 · 项目群上方压缩为两层，有项目群的课题点名字只开合

用户嫌项目群上方「标题行 + 页签行 + 步进器 + 项目群对话条」四层压缩了群聊空间。定：① 项目名、页签与「＋ 新对话」并成一行——编程、办公项目页共用项目头，一起改以免切页签跳；路径不常驻（项目名悬停、⋯「复制项目路径」），课题主题入口只留图标；窄窗时页签整段折到下一行；② 步进器圆下「短名 · 状态」两行并一行（第 69 条「待开始不写状态字」不变）；③ 撤「项目群对话」标题条，研讨 / 搜索 / 项目知识 / ⋯ 挪到步进器右侧，「暂停自动」「刷新」收进 ⋯，只有已暂停时露琥珀胶囊（点了恢复）——代价是条上的项目助手小人不再常驻；④ 侧栏有项目群的课题点名字只开合，进项目走项目群行，选中底亮在项目群 / 负责人行，收着时才亮节头；没有项目群的课题照旧点名字进项目页。实现上页签与群工具都用 portal 挂进宿主槽位（`barHost` / `embeddedToolsHost`），状态仍归原组件。细则 design-expert-roster 第 77 条。

### 2026-12-03 · 侧栏负责人行改写步骤圈号，工位补「这一步的对话」

用户看着侧栏问「只有项目成员了吗、对话没有了吗、每个步骤的头像该怎么表示」。核对后定两条：① 侧栏负责人行行首改写步骤圈号（①②…，沿用原按步骤分组的组头写法），不写首字头像——首字紧挨步骤名（「检 检索」）是重复，圈号带出流程顺序；首字头像只留在气泡、卡片与右栏这些名字不一定挨着的地方。原规格「头像按 `stepKind` 分类上色」撤回、暂不上色：侧栏的颜色已表示状态（琥珀 = 轮到你、蓝 = 没看），再上类别色会混读。② 带流程项目的侧栏按 §22.2 不再按步骤列对话，但工位只能跳到正在跑的那段，没在跑的旧对话只能去对话页找；负责人工位右栏补「这一步的对话」（`sidebar-chats.ts::stepChats`，按步骤名或工作区名认，同侧栏负责人行；先列 5 段、显示更多），点开走 `openConversation` 接回。侧栏仍守「不挂子行」。细则 design-expert-roster.md §22.2 与拍板第 76 条。

### 2026-12-03 · 聊天底栏订阅用量改写剩余，浮层换成「X 用量」+ 剩余刻度条

用户给出一张 Antigravity 用量小组件参考图，要求底栏用量显示照它做。对照既有规则逐条定：① **读数方向改回剩余**，底栏数字与圆环、浮层一起改（只改浮层会出现底栏 3%、浮层 97% 对不上），推翻 11-25「都写已用」中订阅用量那一半，上下文圆环仍写已用，两者靠 `5h` / `7d` 标签区分；② 浮层照参考图版式：顶栏「X 用量」+ 更新时间 + 套餐档位，每窗「N 限额」+ 40 格剩余刻度条 +「剩余 N% …… 重置时刻」，钱包浮层的条同步换成刻度条；③ 刻度条正常档先选了主题强调色，看过后用户改为**固定语义绿**——有的主题强调色偏粉 / 橙，会和警示黄、危急红撞色；底栏圆环平时仍是灰色，「平时不上绿」只对底栏成立；④ 底栏仍是 14px 小环 + 数字，否决参考图「环内放厂商图标」的大环（底栏只有一行高，会与上下文圆环不同大）；浮层跟主题走玻璃面，不强制黑底。参考图里 Antigravity 的 Claude / GPT 第三方桶照 11-15 决定不展示。同日钱包浮层跟进两处：站点域名从标题旁胶囊并进第二行淡字（与订阅浮层同一顶栏）；两个「已用」分写「账户累计已用」与「本密钥 …… 不限额 · 已用」，免得读成同一个数；钱包仍不画比例条。细则 design-system.md「底栏用量浮层」「底栏读数圆环」。

### 2026-12-03 · 新版 Codex 客户端适配：保留共用 `custom` 兼容口径，补齐渠道展示名与客户端内切回识别

基于本机 ChatGPT.app `26.1123.92249`（随包 `codex-cli 0.173.0-alpha.4.1`）源码与隔离 `CODEX_HOME` 双假网关实测确认：新版桌面客户端侧栏已通过 `codex.db` `local_thread_catalog`（`modelProviders: []`）同列全渠道本地会话，0.168+ 跨渠道续聊自动按会话记录的原渠道路由；但 `model_catalog_json` 仍全局覆盖含 `openai` 在内的 `model/list`，`auth.command` 仍与 `requires_openai_auth = true` 互斥，且旧版客户端与终端 `codex resume` 仍按默认渠道过滤。用户明确拍板：① **否决把 API 全局写入从共用 `custom` 拆成按网关 `ccode-<短id>`**，以兼容广大旧版客户端、终端 `codex resume` 与既有 `custom` / cc-switch 用户，并保留 `codex-global.json` 隐藏官方/老对话模型；② Mesa 写入 Codex `config.toml` 与内联 `-c` 的渠道展示名改为 `Mesa · <连接名>`（向后识别旧 `"Mesa"`，且漂移比对容忍旧盘 `"Mesa"` 不误报「外部改过」）；③ 新增 `codex_continuity::resolve_disk_active_profile` 与 `GlobalDriftDto.active_profile_id / switched_externally`，自动识别用户在 Codex 0.168+ 客户端/TUI 内切回官方或切到另一条 Mesa 渠道（连接页与托盘同步高亮生效项，不误报外部漂移、不暗写 `settings.json`，对 cc-switch/手写第三方绝不误认）；④ 同步更正 `restart_note`、冲突说明与说明书中关于侧栏隐藏与 0.166 拒续的过时表述（细则见 `docs/conventions/profiles.md` 与 `docs/agent-integration-matrix.md` §2）。

### 2026-12-02 · 项目群 P6「整件审」技术验证报告完成并已拍板维持逐步审（§15 第 75 条）

按 `docs/design-expert-roster.md` §11 完成 P6 整件审技术验证并落盘 [`docs/report-p6-whole-item-review.md`](report-p6-whole-item-review.md)（只出报告、不动生产代码）。通过源码核对（`workspaces.rs`、`review-freeze.md`、`WorkspaceReviewView.tsx`）与真实双工作树 Git 实验，确认三项结构性限制：① 下游直接并入上游未保存分支时，PDF/数据/图表等非 Git 科研产物（口径 C）对下游不可见，恰恰卡住最高频的 `检索 → 精读` 补料链；② 在步骤常驻工作树上做未保存链式合并后整件退回，`reset` 会误伤用户手改，`revert -m 1` 会触发 Git 合并历史投毒；③ 串行写回主仓中途撞冲突会产生半保存态。用户已拍板采纳方案 A（2026-12-02「按推荐做」，§15 第 75 条）：现阶段维持「逐步审」为正式默认与唯一主路，不做整件审；纯文本增量链「临时影子工作树 + 集成预演合并」（方案 B）留作日后确有痛点时的独立备选，明确否决复用常驻分支（方案 C）。

### 2026-12-02 · 项目群 P5 落地：流程外专家单路任务、定时职责挂成员与助手动手槽合规提示

落地 `docs/design-expert-roster.md` P5（§17.7–17.8 / §26.4–26.6 / §26.10）：① `projects.rs` 槽位白名单新增 `assistant#work`（项目助手 · 动手）与 `expert:<id>`（流程外专家），均拒绝 `discuss` 权限档；② `experts.rs` 新增单路任务台账（`.ccode/local/specialist-tasks.jsonl`，出站脱敏、密钥拦截、同槽同时最多 1 路、严格拒绝向 `advisor` 派动手活）及 §26.6 `unattended_compliance_hint_for_profile`（识别 `AccountType::Official` 与 `subscription_quota::is_coding_plan_url`，只提示不拦截）；③ `scheduler.rs` 跑完且 `!noop` 时调 `deliver_schedule_result_to_member_inbox`，按 `linked_step` 或技能自动匹配（`lit-watch` 默认归检索负责人）把命中结果写入所属负责人待办箱（`kind = "schedule"`，去重），`project_group.rs` 同步派生群里定时职责动态 `schedule_threads` 与单路任务 `specialist_tasks`；④ `assistant_mcp.rs` 新增 `run_own`（开一路 `assistant#work`，上限 1 路）与 `apply_draft`（管理类文件改动提议卡，绝不直写项目盘）；⑤ 成员页签新增 `项目助手 · 动手`、`expert:<id>` 绑定槽与 §26.6 无人值守合规提示；定时任务页签行内展示所属成员头像与新建「交给谁」下拉；项目群呈现流程外专家/助手的活单路卡与定时职责动态。

### 2026-12-02 · 项目群 P4 落地：顾问与加专家三种办法、导入禁止键剥除、助手跨厂商会诊与群里研讨

落地 `docs/design-expert-roster.md` P4（§17.5–17.7 / §26.4 / §26.10 / 附录 A）：① 后端新增 `experts.rs`，实现 `.ccode/experts/<id>.md` 附录 A 格式读写、内置 4 位只读顾问（统计/作图/方法学/领域模板）与 4 位流程外专家、导入 `.claude/agents/*.md` 与 `.codex/agents/*.toml` 自动剥除 `model / tools / permissionMode / sandbox / hooks / mcpServers / apiKey` 等禁止键并回传 `stripped_fields` 明示、顾问硬锁 `permission = "discuss"` 只读边界、每项目上限 6 位（拍板第 28 条）及全正文密钥拦截；② `assistant_mcp.rs` 新增 `propose_expert`（出起草卡，用户点「请进项目」才落盘）与 `consult`（只读第二意见，`pick_cross_vendor_inspect_profile` 默认优先挑选与主助手不同厂商的 `INSPECT_AGENTS` 连接）；③ `project_group.rs` 现算群里研讨线程摘要卡（`consult_threads`，读自 `.ccode/consults/`，只列每位成员一句结论与同模型族提醒，不总结不投票）与 `experts` 列表；④ 成员页签挂载顾问与流程外专家区及 `AddExpertModal` 三入口（内置/导入/自定义），项目群挂载 `GroupConsultCard` 与「请几位研讨…」入口，撤掉旧步骤卡 `TaskCardsSection` 的冗余「方案研讨」链接。

### 2026-12-02 · 项目群 P3 落地：只读审稿人、长期要求沉淀（含 #63 同步我的团）与 K12 转载许可提前提醒

落地 `docs/design-expert-roster.md` P3（§9 / §7.7 / 拍板第 63 条 / K12）：① `projects.rs` 槽位白名单新增 `reviewer`，`validate_slot_agent` 硬限为进程级只读四家 `INSPECT_AGENTS`（`claude-code / codex / kimi / grok`），非四家直接拒绝并给中文原因；② 后端新增 `reviewer.rs`，复用 `ai::ai_inspect_readonly` 在步骤工作区只读审阅、前后对非 `.ccode/` 文件做 SHA-256 字节校验防任何写盘、按 `(step_key, commit_sha)` 落 `.ccode/local/reviewer-cache.json` 同轮去重、结果逐行解析并经 `redact_sensitive_text` 脱敏、初稿/定稿自动审开关持久化在 `[group.reviewer]`；③ 长期要求「记住你的口径」经 `reviewer_remember_rule` 写入 `.ccode/project.toml` 对应步骤简报的「本步补充要求」（去重 + 密钥拦截），勾选「也记进我的团」（#63）时调 `task_packs::append_rule_to_pack_step` 同步更新自定义任务包同名步骤简报（尚无自建团时前端唤起 `SavePackModal`）；④ K12 `scan_original_figure_permits` 扫描初稿/图清单中的直接引原图字样，自动浮进项目群「要你」与评审页顶部提醒尽早申请转载许可；⑤ 评审页挂载 `ReviewerGroupPanel` + `RememberRuleCard`，成员页挂载 `审稿人（只读）` 绑定槽，线程详情页接入审稿人只读气泡。

### 2026-12-02 · 项目群 P2 落地：负责人提单、授权清单、硬封顶、K4/K14 与助手 MCP 协作工具

落地 `docs/design-expert-roster.md` P2（§8 / §18.2–18.3 / §23 K4、K14 / §25.2 / §26.3–26.5）：① 后端新增 `delegation.rs` 与 `mesa_helper rework` 子命令，步骤工作区 AI 写 `.ccode/local/outbox-rework.jsonl` 后由 Mesa 汇总——严格按 `paths::same_path` 认发单方、按目标 `stepKind` 机械判类（绝不信 AI 自报）、仅允许指向上游、全正文密钥扫描拒收（§26.2 第 6 条）；② 授权清单持久化在 `.ccode/project.toml` 的 `[group.delegation]`（老项目无此段时 `configured = false` 默认全手动，群里出一次「按推荐开启」激活卡），三档分清（7 项默认自己办 / 5 项默认要你点可放开含 K4 `quota_auto_resume` / 3 项永远要你点写盘强剔除）；③ 硬封顶全在 Rust 侧执行（单件 ≤4 步、本项目每天自动发单 ≤3 张、同项目同时自动 ≤1 件、跨项目全局同时自动 ≤2 件、链上负责人再提单必进待批单、每步每天自动开轮 ≤4 轮），连续 3 次原样批准出放开建议卡（拍板第 64 条），项目群顶栏与成员页均支持「暂停自动」总开关；④ `project_group.rs` 增加 `pending_orders`、`delegation_promotions`、§8.1 负责人间问事折叠行（`peer_mail_summaries`，读自 `project_mail`）与 K14 交差固定三段（`handback_summary`，`mobile_workbench.rs` 复用 `overview_sync` 自动透传，评审留回电脑端）；⑤ `assistant_mcp.rs` 新增 `delegate`（与负责人共用同一套授权与封顶闸门）、`ask`（过脱敏、日封顶 `RELAY_CAP`）、`task_status`（只返短状态）、`stop`（停补料链）4 个工具；⑥ 成员页挂载 `DelegationSettings`、专家团右栏补齐「默认能自己办的事」、`task-md.ts` 上游问题说明接入 `mesa_helper rework`。

### 2026-12-02 · 项目群 P1b 落地：每步待办箱与同类合轮（含按件退回验证结论）、交前自查、下游通知与 K1/K5/K9

落地 `docs/design-expert-roster.md` P1b（岗位行为与 K1/K5/K9）：① 后端新增 `owner_inbox.rs`，每步待办箱落 `<项目根>/.ccode/local/owner-inbox/<步骤键>.jsonl`（顺应 `git_exemptions.rs` `.ccode/local/` 豁免、只追加、持锁读写、出站脱敏），覆盖四种来源（`you / owner:<步> / assistant / mesa`）、同类去重（同一上游多次保存合并、同一新全文只进一次）、`pending → in_round → done` 状态流转与启动失败自动释放；② **§7.3 按件退回技术验证结论**：因 Git 单工作树一轮共享改动树无法对混改同一文件的异类待办无损按件回滚，落地按 §7.3 回退口径——`selectBatchableInboxItems` 仅合并同类待办（上游更新 / 新全文 / 核验拦下合并；你交代的话与跨步补料单按类分轮；实验步永不合轮），并在 `WorkspaceReviewView` 顶部列出本轮认领的全部待办条目支持一键「针对此项退回」；③ `step_loop.rs` `RoundStart.kind` 新增 `inbox` 并记录 `inbox_item_ids`；`workspaces.rs` `merge_workspace` 合并成功后后台完结本步待办并自动向下游待办箱写 `upstream_saved`；④ `owner_self_check_eval` 实现交前自查（`dry_run` 只读窥探不扣次、正式返工最多 2 次、崩溃/撞额度/手动停下不扣次、「待你判断」留给人）；⑤ `project_group.rs` 现算工位事实计数（拍板第 64 条）并把重启前未处理待办并入 `pending_resumes`；⑥ 前端落地群内快捷 `@负责人`（交给他做直写待办箱不调 AI / 问他一句只读）、私聊运行中「排到下一轮」真写待办箱、开工前主动提问、固定三段交差说明、对话页「去负责人页」、K1 待获取分三档（必须下/建议下/可以不下）与纯文本文献传递清单、K5 三大订阅库检索式复制卡、K9 检索评审边界篇优先折叠。

### 2026-12-02 · 项目群 P1w 落地：专家团页取代工作台、顶栏待处理浮层接管拍板队列、默认启动落点改为「上次待的地方」

落地 `docs/design-expert-roster.md` P1w（§25 专家团页与撤工作台）：① 撤掉旧 `WorkbenchPage` 及专属子组件（`WorkbenchProjectGroup` / `WorkbenchTaskPanel` / `WorkbenchSchedules` / `workbench-hero.ts`），在同一内部页面 id `workbench` 上替换为 `ExpertTeamsPage`（侧栏与灵动岛改名「专家团」、图标 `Users`），直接从 `PIPELINE_TEMPLATES` 与任务包派生内置 6 团、「我的团」及「不套流程」三张小卡，右栏展示成员职责、技能、要你动手、「不做什么」边界（拍板第 65 条）与只读审稿人（P2 落地前不展示默认能自己办的事），支持一键「用这个团开项目」与「请进已有项目」，0 项目时页顶出现首次使用引导；② 顶栏与 Linux 页内 `InboxPopover` 经 `use-inbox-queue.ts` 接管原工作台拍板队列——收件箱与 `pending_review` 待验收目标按项目分组，支持行内「允许一次 / 拒绝」、5 秒撤销窗口与键盘 `J/K/Enter/A/R/E/Esc`；③ 「启动时进入」默认改为 `last-place`（上次待的地方：直接回到上次停留的项目群、负责人私聊或对话页，还没有项目时落到专家团页，正式推翻 2026-10 默认进工作台口径），同步扩展 Rust `settings.rs` `KNOWN_START_PAGES`。

### 2026-12-02 · 手机工作台做成远程操控客户端：自有域名固定地址、锁屏推送、跨项目等你的事、会话现场与「让它停下」

用户问手机工作台「如何完善，做成一个成熟客户端的远程操控体验」。盘点差在五处：Cloudflare 临时地址重启即变（设备 Cookie 随域名失效、须回电脑重新配对，主屏图标失效）、无离线外壳与锁屏推送、「等你的事」只有人工请求与定时授权（卡住状态只在主窗口 `run-blocker.ts` 判定、未送手机工作台）、看不到在跑会话也插不上话、手机动作无记录。用户拍板四项（均为推荐项）：① **固定地址主推自有域名一键 Cloudflare 命名隧道**（地址永久不变，主屏图标 / 推送订阅 / 通行密钥才稳；Cloudflare 能看到明文、地址公网可达只靠配对挡，如实写明），临时地址降为试用，Tailscale 与自定义 HTTPS 照旧，不建公司中转、不做临时地址换址续连；② **手机动作新增「让它停下」**（`interrupt`，tap 档，手机与桌宠同档，语义同桌面「停下这一轮」），确认命令、评审采纳写回、删除仍只在电脑；③ **加 Web Push 锁屏推送、飞书兜底**，同一件事只走一个通道，推送只带项目名与类别、不带正文，电脑主动发出、不开端口；④ **「等你的事」由主窗口快照转交**，作为 11-24「手机工作台全部直连 Rust」的唯一例外，不新加前端循环，常驻后端落地时连同调度台一起搬。另定：接电源时保持电脑醒着（默认开，合盖照睡）；离线外壳只存概览摘要不存正文；「端到端加密」只指 Tailscale；cloudflared 固定版本并核对 SHA-256。分三期：连得上 → 看得全插得上 → 放心。设计稿 `docs/design-mobile-remote.md`，安全口径落地时并进 safety.md「手机工作台」。

### 2026-12-02 · 项目群 P1a 落地：按成员绑定解析塔推翻旧 `discuss` 中间层、私聊轻量落盘与全应用引用计数防睡眠

落地 `docs/design-expert-roster.md` P1a（负责人私聊 + 工位右栏 + 成员子槽 + 侧栏负责人行 + 撤科研任务页签 + K2/K6/K7）：① 后端 `projects.rs` 扩展 `valid_agent_binding_slot` 支持 `step:<步骤名>#discuss | #lane | #schedule | #consult` 并双端禁止步骤名含 `#`；前端 `project-agents.ts` 新增 `resolveMemberTaskLaunch`，步骤内商量与负责人私聊改按成员走（`step:<名>#discuss > step:<名> > 项目默认`，正式推翻 2026-10-15 口径），步骤继续链去掉 `discuss` 中间层；② 负责人私聊只读问答与 `mesa_helper kickoff-ready / propose-task` 卡片状态落配置目录 `project-assistant/<项目键>/owner-dm/<工作区键>.jsonl`（出站脱敏、`propose-task` 含密钥直接拦截、硬暂停缺决定拦截出开工卡）；③ 抽出全应用引用计数 `sleep_guard.rs` 统一接管定时无头租约与前台运行会话防睡眠（macOS 单例 `caffeinate`，Windows 专用后台线程持 `SetThreadExecutionState`），顶栏 `RunActivityButton` 同步并展示「防睡眠中」；④ 有流程科研项目撤「科研任务」页签并将「Agent 分工」显示为「成员」，侧栏改渲染 §22.2 单行负责人行与「另外 N 位」折叠。

### 2026-12-02 · 项目群方案落地前收口：对齐原生模式与方案 D 右栏、补齐重启与并发口径（第 67–74 条）

启动「项目群：每步一位负责人」分期落地前，逐项对照 `main` 现有代码与规范做全量复用盘点和全局走查，发现原设计稿依赖的聊天层原生模式、方案 D 统一右侧栏、12-02 顶栏三键与官方余量合规整改均已合入 `main`，同时查出重启断链、私聊只读记录未落盘、`.ccode/local/` 豁免规范冲突等 8 处待定项，经用户「全部按你推荐」拍板写入 `docs/design-expert-roster.md` §15 第 67–74 条并同步界面稿与 P0 对照稿：① 不再为原生模式留占位，项目群「概况」与负责人「工位」接入方案 D 统一右侧栏作默认页签（资料卡同栏打开，不外叠 `#ccode-assistant-dock`），私聊顶栏沿用 12-02 统一三键；② P0 直接落三栏骨架、不做过渡期 `OwnerCard`，项目群默认收起重复的页内左侧项目列表栏；③ 步进器式花名册守住 22px 无字纯色圆 + 亮灰已完成空心环 + 末端 9px 菱形；④ 重启 Mesa 后对上次未走完的补料链 / 自动待办出合并确认卡「上次离开前有 N 件待接着走，继续吗？」，解决 §5 场景 G 与 `SESSION_STARTED_AT` 的冲突；⑤ 「问他一句 / 私聊默认先聊」复用已支持全 10 家的 `ask_aside.rs` 引擎；⑥ 待办箱与提单发件箱落 `.ccode/local/`（免 Git 污染与老项目升级），私聊只读问答与卡片状态落配置目录 `owner-dm/`；⑦ 权限确认立刻进「要你」（30 分钟仅升级推送），跨项目自动并发全局封顶 2 件，撞额度恢复自动重开仅认明确 `resets_at`；⑧ 正式收口原「待用户修缮」的第 32/33/38/39/40 条，补齐步骤短名防撞、清空保护派活、待办入轮失败释放、`stepKind` 双端镜像（`other` 归要你点）、开工卡去预测与合轮花费加注。

### 2026-12-02 · 补齐超大表格与实验数据「只读探查」闭环（`data-peek` 技能 + `peek_data_file` 后端命令 + 右栏一键探查）

用户拍板把「超大表格与实验数据只读探查」一并补上，避免各家 CLI 对几百 MB 表格或多 Sheet Excel 手写全量加载脚本导致卡内存、烧上下文或误改原始数据：① 新增内置技能 `data-peek`（`src-tauri/resources/skills/data-peek/SKILL.md` + 随包脚本 `scripts/data_peek.py`，纳入 `BUILTIN_SKILLS`/`BUILTIN_SUPPORT` 与 `skill-list-display.ts`「数据与作图」分组）：脚本严格只读（SQLite 走 `?mode=ro` 只读 URI），纯标准库覆盖 CSV/TSV（自动识别 UTF-8 BOM / GB18030 中文编码与分隔符）/JSONL/SQLite，按需借 openpyxl/pandas/pyarrow/duckdb 覆盖 Excel/Parquet，提供 `profile`（流式扫表结构、缺失率、数值分布、混合列/常量列/重名表头警告）、`sample`（头行与随机水塘抽样）与 `groupby`（带上限流式分组统计）；② `src-tauri/src/office_view.rs` 新增异步命令 `peek_data_file`（白名单路径校验、`usable_python()` + UTF-8 IO 环境变量、30 秒超时与 5 万行/40 列摘要上限）；③ `src/data-peek.ts` 与 `TerminalPage.tsx` 在右侧 **文件** 预览的表格与数据文件顶栏新增一键 **只读探查** 按钮，秒出结构化字段画像发入当前对话。

### 2026-12-02 · 补齐成品文档「视觉自检」闭环（PDF / Word / PPT 逐页渲染 PNG + `doc-visual-check` 技能 + 右栏一键自检）

用户拍板与高频 MCP 预设一并落地「成品文档视觉自检」，弥补各家 CLI 只能抽文字、看不见论文/Word/PPT 真实排版的短板：① 新增内置技能 `doc-visual-check`（`src-tauri/resources/skills/doc-visual-check/SKILL.md` + 随包脚本 `scripts/render_pages.py`，均纳入 `BUILTIN_SKILLS`/`BUILTIN_SUPPORT` 及 `skill-list-display.ts`「审查与校对」分组）：脚本只读原文件，Office 先走独立配置 LibreOffice 转 PDF，再用 PyMuPDF（回退 `pypdfium2`/`pdftoppm`）渲染指定页码为 PNG 并吐单行 JSON；② `src-tauri/src/office_view.rs` 复用该脚本（经 `dep_check::usable_python()` + UTF-8 IO 环境变量）新增异步命令 `render_doc_visual_pages` 与启动 7 天清理 `prune_old_doc_visuals`，渲染结果直接落进已在 `pdf.rs` 白名单内的 `<config>/ccode/tmp/doc-visual/<hash>/`（零额外白名单暴露面、零仓库污染）；③ `src/doc-visual-check.ts` 与 `TerminalPage.tsx` 在右侧文件预览补齐 `.pptx` 的 `SlidesPreview` 分支，并在 PDF / Word / PPT 预览顶栏新增 **视觉自检** 按钮，一键预渲染前 8 页并将截图路径与六类排版排查清单发入当前对话（缺 PyMuPDF 时给一键跳「设置 → 诊断 → 依赖体检」），AI 汇报问题页路径后由聊天层直接展示可放大缩略图。

### 2026-12-02 · MCP 页补齐 Context7 / GitHub / DBHub 三套官方预设与数据库 / GitHub 审批护栏

用户在浏览器验收闭环后进一步拍板同时补齐高频外挂 MCP 预设与对应风险护栏：① `src/mcp-presets.ts` 新增 **Context7**（`https://mcp.context7.com/mcp`，免费只读免密钥可试用）、**GitHub 官方托管 MCP**（`https://api.githubcopilot.com/mcp/`，`Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}` 一次填完分发各家 CLI，说明里注明 `/readonly` 只读端点与 OAuth 切法）与 **DBHub**（`npx -y @bytebase/dbhub@latest` + 同名 `DSN=${DSN}` 满足 Codex `env_vars` 转发规则且不落明文，复用本机 `npx` 只读探测；注意新版 DBHub 已移除 `--readonly` 命令行参数故不写该 flag），`src/mcp-display.ts` 补齐三项中文密钥字段名；② `src/approval-risk.ts` 新增 `databaseMcpRisks`（先剥 SQL 单引号字面量防误报，拦截 `DROP/TRUNCATE/ALTER/DELETE/UPDATE/INSERT/GRANT/REVOKE`，纯 `SELECT` 零误报）与 `githubMcpRisks`（拦截删分支/删文件/合并推送/公开发评论与 PR/Issue，只读查 PR/Issue 零误报），全部接入 `approvalRisk` 并强制 `noAlways: true`。

### 2026-12-02 · 为各家 CLI 补齐浏览器验证与验收闭环（Playwright / Chrome DevTools MCP 预设 + 截图直显 + 安全护栏 + `web-verify` 技能 + 预览一键验收）

用户询问 Mesa 内运行各家 CLI 时能否像桌面客户端那样操控浏览器做页面验证与验收，拍板走 **路线一（标准浏览器 MCP 一键化 + Mesa 验收体验闭环）** 并一次做齐五块：① **官方预设与只读环境探测**：新增 `src-tauri/src/mcp_browser.rs`（`probe_browser_mcp_setup` 异步命令 + `<config_root>/browser-captures` 托管截图目录及 7 天启动清理），在 `src/mcp-presets.ts` 与 `src/pages/McpPage.tsx` 加入 **Playwright 浏览器验收**（`npx -y @playwright/mcp@latest --isolated` + `PLAYWRIGHT_MCP_OUTPUT_DIR={browser_captures}`，借环境变量避开 macOS `Application Support` 路径含空格导致的 `argsText` 切分坑）与 **Chrome DevTools 调试验收**（`npx -y chrome-devtools-mcp@latest --isolated`）两套隔离预设；② **聊天截图直显**：`src-tauri/src/pdf.rs` 白名单仅追加 Mesa 托管 `browser-captures` 目录（不开放系统 `/tmp`），`src/chat-reply.ts` 升级路径提取以兼容含空格绝对路径并导出 `extractToolResultImagePaths`，`ConversationView.tsx` 在 MCP 工具结果下直接渲染 `<ChatImageCard>` 缩略图与放大查看；③ **安全护栏**：`src/approval-risk.ts` 新增 `browserMcpRisks`，对访问非本机外部网页、网页执行脚本及上传本机文件出中文风险提示并 `noAlways: true`（本机 `localhost`/`127.0.0.1` 零误报）；④ **内置验收规范**：新增 `src-tauri/resources/skills/web-verify/SKILL.md`（登记进 `skills.rs` 与 `skill-list-display.ts`），约束端口检查 → 页面打开 → 控制台与网络报错排查 → 关键交互 → 截图留证 → 登录/验证码/破坏性动作停下交回人；⑤ **一键验收入口**：`RightPanePreview.tsx` 工具栏新增 **验收** 按钮，已开浏览器 MCP 时把当前地址、视口和验收要求一键发入主对话，未开时给出轻提示直跳 MCP 页 Playwright 预设。

### 2026-12-02 · 工作概览与后台任务面板补齐「子 Agent」与「对话内后台任务」实况

用户对照 Antigravity 概览卡询问 Mesa 工作概览能否展示当前对话的子 Agent 清单与后台命令，经核对现有数据通道（无需新增后端协议）并拍板加上：① `src/right-pane.ts` 新增纯逻辑 `extractSessionWorkItems`，合并对话历史 `tool_use`/`tool_result` 与实时通道 `liveTools`，统一汇总各家子 Agent（`Agent`/`Task`/`invoke_subagent`/`spawn_agent`/`swarm add` 及 `parentId` 实时子步骤计数）与对话内后台命令（`run_in_background`/`IsDaemon`/`Monitor`/异步转后台命令，剔除普通命令并感知 `manage_task`/`taskstop` 停止状态）；② `RightPaneOverview` 保持零空态噪音原则，仅在存在数据时于底部新增「子 Agent (N)」与「后台任务 (N)」两小节（各露最多 3 条 + **查看全部**），点击直达右栏并定位展开；③ `RightPaneTasks` 升级支持「全部 / 子 Agent / 任务 / 端口」筛选与输出展开，右栏底条仅在存在活跃进行项时自动浮现。细则见 `docs/conventions/terminal.md`「统一右侧工作栏与对话顶栏三键」。

### 2026-12-02 · 对话顶栏右上角彻底统一三键，撤除兼容模式遗留的 `>_` 终端快捷按钮

用户在 macOS 真机点验 `agy` 网关对话时指出：兼容模式聊天在右上角单独留着 `>_` 可一键切去终端，但切过去之后按钮消失、无法一键切回聊天，既不对称又破坏方案 D 三键顶栏的一致性；拍板统一去掉兼容模式的 `>_`。现全模式对话顶栏右上角一律只保留 **工作概览 / 右侧工作栏 / `⋯`** 三键，`topBarModeSpec` 移除 `primaryButton`，聊天与终端互切对称收进 `⋯` 菜单的 **改用终端模式打开 / 改用聊天模式打开** 与快捷键 `⌘⇧T`（Windows `Ctrl+Shift+T`），菜单内来回切时继续挂载 `noteMouseToggleSurface` 快捷键提示。细则见 `docs/conventions/terminal.md`「对话头右上角统一三键与模式切换分流」。

### 2026-12-02 · 项目群负责人对照 Orca 的 bot 补四处

用户问项目群里的专家角色和 Orca 的每个专家 bot 有什么区别、该怎么优化、能不能像 bot 一样跟每位专家研讨并让它干活。核对后结论：Orca 的 bot 是跟着人走的助手（家目录、人设 `SOUL.md`、自带记忆、盯 Slack 等外部来源、常驻监听、worker 自报完成）；Mesa 的负责人是长在项目某一步的岗位（步骤名、待办箱由程序管、记忆就是简报、有待办才拉起、做完由核验和人审）。骨架不改，人设、常驻、外部来源、嵌套派活都不学，只补四处（设计稿 `docs/design-expert-roster.md` §15 第 63–66 条）：

- 口径跟着「我的团」走：「记住你的口径」卡可勾「也记进我的团」，写进你的版本里这一步的简报；引文格式、写作语气这类要求多半跨课题重复，原设计换个项目就要重教。
- 按记录建议放开授权：工位写事实计数；「要你点」档某类单连续 3 次原样批准且交差没退回，程序出卡建议改自己办，你点才改。老项目清单先全关，人很难判断何时放手；建议由程序算，守住 AI 不改授权清单。
- 团卡写「不做什么」：借 Orca 的「Never」一节，取 §7.1 与 §8.3 现有边界，不写人设。
- 私聊默认先聊：原设计开工后私聊里每句话都是交代、会进待办开一轮，随口一问也烧额度；改为默认只读作答，干活靠你点「交给他做」或它经新 `mesa_helper propose-task` 请 Mesa 出卡由你点，哪句话算派活仍由人点、程序记账。

### 2026-12-01 · 侧边对话接入流式取消与 Codex `app-server` 原生无落盘分叉；项目助手一档经 ACP 扩展至 Kimi Code

主聊天全部十家 CLI 迁至原生协议后，用户追问侧边对话（`/btw`）与项目助手是否需同步更新协议，经分析利弊并获拍板「执行三项高收益演进、不做项目助手常驻进程池」：① **侧边对话实时流式与真取消**：`chat_ask_aside` 复用项目助手同源 `StreamState` 经 `aside-stream-<streamId>` 边跑边推脱敏正文与只读步骤，新增 `chat_ask_aside_cancel` 真正终止后台子进程/分叉回合，关栏/切会话/卸载自动取消；Claude 官方订阅因合规红线继续保持单次 `claude -p --fork-session --no-session-persistence` 而不改双向控制协议；② **Codex 侧边对话零冷启动无落盘分叉**：真机探针核实 `codex 0.172.0` `app-server` 支持 `thread/fork`（`ephemeral: true`、`sandbox: "read-only"`、`approvalPolicy: "never"`），在主线程流式忙时仍可并发分叉并在 63ms 内读全记忆、零新增 rollout 文件、写文件 100% 拦下且支持 `turn/interrupt` 与 `thread/unsubscribe`；`ask_aside.rs` 在主对话为运行中 Codex 且侧边同连接（不跨网关串凭据）时直连该私有 `app-server` 短连 WebSocket，不可用时静默回落 `codex exec --ephemeral`；③ **项目助手一档扩展至 Kimi Code（一等 CLI）**：真机探针核实 `kimi 2.8.1` `kimi acp` 的 `session/new` / `session/load` 原生支持 `mcpServers` 直曝全部 `mcp__mesa__*` 工具（`-p` 模式无 `--mcp-config` 旗标），叠加 `session/set_mode("plan")` + 宿主 fail-closed 白名单拦截 `Bash`/`Write`/`Edit`/`Agent`/`FetchURL`，同时补齐逐字流式、原生多模态图片块直传与 `session/cancel`；同批探针测得 Gemini CLI 0.71.1 忽略 `mcpServers`、维护级 Qwen 0.28.4 / CodeBuddy 2.186.0 / Grok 1.0.92 将 MCP 工具藏在延迟搜索后未直曝，故不强扩一档、保持第二档 Rust 真源回落；项目助手属低频按需问答，不做跨项目常驻进程池以免浪费内存。

### 2026-12-01 · 运行页右侧工作栏与对话顶栏重构（方案 D · 按需动态标签 + 概览浮层 + 空态启动页）

用户对照成熟桌面客户端审视 Mesa 右侧栏并交互式对比四套方案后拍板 **方案 D**，以 Mesa 自身克制、功能化的视觉语言统一收编右侧全部伴生能力：① **单一右侧伴生栏消除双栏冲突**：原先独立的 `asideSlot`（侧边对话）与 `rightPane`（文件 / 改动）合并为同一右侧工作栏，按需承载 **文件 / 改动 / 终端 / 本地预览 / 侧边对话 / 后台任务** 六大模块；标签按需经 `+` 分组菜单（上组高频创作视图、下组辅助视图）动态开合，全关或空态展开落回 **空态启动页**（支持文件名搜索、`:PORT` / URL 直达预览与本轮修改文件芯片），右上角「铺满 / 收起」恒定固定，底部后台状态条仅在存在活跃 Run 或监听端口且未停留在「后台任务」时出现；② **对话顶栏零红点极简 + 三段式 `⋯` 菜单**：取消图标角标圆点，以 **工作概览** 浮层承接跨模块实时状态并一步直达；`⋯` 菜单按「对话动作（搜索 / 重命名 / 分叉 / 导出 Markdown）· 模式与接力（切换模式 / 外部终端继续 / 客户端打开 / 文件夹显示 / 随手聊转为项目）· 停止（中性色，不染危险红）」三组收纳；③ **六大模块内功与现有后端零新增命令复用**：文件树默认过滤 `__pycache__` / `node_modules` / `.venv` 等噪音目录并支持多文件子标签，Markdown 衬线/字号收进 `Aa` 浮层；改动面板新增文件名筛选、Diff 行内 `+` 批注打包回流主对话，以及非 Git 目录列出本轮修改文件并支持一键 `ensure_git_repo`；辅助终端以 `shell_spawn` + `pty_subscribe` / `pty_ack` 懒启动，经 `createPortal` 在右栏与主对话底抽屉间无损迁移；本地预览专注 `portwatch` 本地端口与 `HtmlPreview` 本地 HTML（不替代外部浏览器）；后台任务复用 `active_background_runs` 与 `list_listening_ports`。纯状态逻辑沉淀在 `src/right-pane.ts`（`tests/right-pane.test.ts` + `tests/right-pane-ui.test.ts`），快捷键（`⌘;` / `⌃\`` / `⇧⌘G` / `⇧⌘E` / `⇧⌘B`）避让 `mod+j`、`mod+shift+f` 与 `mod+e`。

### 2026-12-01 · 警告色降饱和为暖沙琥珀，中断提示改中性灰，审批卡/方案卡改高对比中性主色（方向 A）

用户看截图指出「这一轮已中断，可以继续输入。」整句亮黄字及多处审批卡高饱和琥珀色刺眼，经深/浅双主题对照页拍板 **方向 A（极简中性高对比）**：① 深色主题 `--color-warn-text` 由荧光黄 `#f0c010` 降至低饱和暖沙琥珀 `#d4a759`，`--color-warn` 按画布 14% 混色（对齐 2026-11-15 柔和绿口径）；② 常规中断回执改为中性灰（`text-l3` + 停止小圆标），重试/断连/待拍板提示改中性正文 `text-l2` + 左侧暖沙小点，不再整行染黄；③ 审批卡、提问卡、方案确认卡与本轮改动批注的主操作按钮、默认序号与多选勾统一改用 `bg-l1 text-canvas`（深色柔白底黑字、浅色深墨底白字），风险提示条改为左细线 + 仅图标暖沙色 + 正文浅白灰；亮琥珀 `--color-mesa-amber` 收归输入光标、发送块与品牌光标动效等极小面积点缀。同步更新 `docs/conventions/design-system.md`。

### 2026-12-01 · 撤除聊天层「和终端对不上」一键对照反馈

用户截图指出最新回答底部的「和终端对不上」图标已可移除，并拍板彻底撤除该功能（原 2026-10-30 为兼容读屏聊天层设立）：聊天层现已默认原生协议，多数会话本就没有后台终端画面可对照，最新回答底栏与确认卡/说明页里常驻反馈入口显得冗余。移除三处入口（最新回答底部、确认卡右上角、模型菜单说明底栏）、`src/chat-mismatch.ts`、`TerminalPage reportChatMismatch`、`TerminalView terminalText` 与后端 `feedback_chat_snapshot` 命令；反馈统一走顶栏帮助菜单「反馈与提需求」。保留 `FeedbackModal` 的通用预填事件（迁入 `src/feedback.ts` 为 `FEEDBACK_PREFILL_EVENT` / `FeedbackPrefill`）与 `submit_feedback` 的 `chat_snapshot` 出站脱敏，继续供项目助手「报告给开发者」复用。细则见 `terminal.md`「聊天和终端对不上」条。

### 2026-12-01 · Codex 与 OpenCode 聊天模式改用无头后台服务 + 原生审批卡 + 按需零重启挂远程 TUI

用户指出此前 Codex / OpenCode 聊天层同时常驻后台服务与后台远程 TUI（靠 ConPTY 转发并从 TUI 菜单兜底审批）既浪费资源又增加 Windows ConPTY 风险，拍板按三步演进至「平时只起服务端、用到终端再按需挂 TUI」终态（Claude 官方订阅仍保持终端 + hooks）：① **Windows 实测摸底**：`codex 0.172.0` 双客户端单标签净增 +3 进程 / +178.1 MB WS / +54.6 MB Priv（未计前端 xterm/WebGL），审批挂起或流式输出途中晚挂 `codex resume <tid> --remote` 可无缝补画，仅 0 轮未落 rollout 线程需直起不带 `resume` 的 `--remote`；同日实测 `opencode 1.19.6` 单个 Bun `opencode.exe` 占 230–360 MB WS / 380–536 MB Priv 且 1.x 原生具备 `opencode serve` + `opencode attach <url> --dir <cwd> --session <sid>`，1.x 与 2.x 均可直接走无头按需挂载；② **Codex 原生结构化审批卡**：`app-server` `initialize` 声明 `experimentalApi: true`，完整消费命令与文件修改审批的 `availableDecisions`（前缀规则、网络白/黑名单、本会话允许、拒绝/取消），`menuOutgrowsChannel` 不再强制把 Codex 审批退回读终端菜单；③ **统一无头启动与按需挂载（`pty_attach_lazy_tui`）**：聊天模式（非分叉）对 Codex 仅起 `codex app-server`、对 OpenCode 1.x/2.x 仅起 `opencode serve`，`PtyEntry.live` 留空并延迟建 `xterm.js`/WebGL，发话 / 停止 / 审批 / `/compact` 与协议内热切（Codex 走 `thread/settings/update` 保留口径 C `writableRoots`；OpenCode 同连接模型热切走 1.x `prompt_async.model` / 2.x `/api/session/<sid>/model`，且 `full`/`plan` 权限折进 `OPENCODE_CONFIG_CONTENT`）全走官方协议，**无头态一律等建线/接回回包后再放出 `Session` 杜绝首句竞态**；仅切终端、执行 TUI 独有斜杠 / `!` 命令或遇到非标准 TUI 提问时经异步命令 `pty_attach_lazy_tui` 零重启挂到同一运行中后台服务与 `pty_id`。修正 2026-11-27「Codex / OpenCode 保持常驻双客户端」与 2026-11-26「`/model --reasoning` 交终端」两处口径；细则见 `docs/design-chat-native-mode.md` 第 1 期收尾第 6、8、9 项与 §五。

### 2026-11-30 · Qwen 原生模式由 Dual Output 改走 ACP

用户问各家协议能否换得体验更好，核对本机后只 Qwen 值得换：Dual Output 停止只能按 Esc、审批只回允许 / 拒绝、换档要重开；`qwen --acp`（0.28.4）补齐 `session/cancel`、全套审批选项、四档原地热切与 `session/load`，代价是不再与终端同进程。用户拍板「改成 ACP」。OpenCode（自家 HTTP 接口更好）与 Codex（没有 ACP）不换。Qwen 的两项「总是允许」都写进它的设置文件：卡上只给「这个项目里都允许：<规则>」并照实写明，不给写全局那项。细则 `docs/design-chat-native-mode.md`「Qwen 原生模式由 Dual Output 改走 ACP」。

### 2026-11-29 · 撤掉纯协议原生聊天的「运行日志」入口

用户看过新版确认卡后拍板：「查看日志」没什么实际用途，卡片上不显示，聊天页也不放这个入口。撤掉 `NativeLogDrawer` 与它的全部入口（对话头右上角图标、确认卡 / 提问卡右上角「查看日志」、`/terminal`、模型菜单说明底栏）；纯协议原生要看终端统一走 `⋯`「改用终端模式打开」（切前确认）。推翻 2026-11-27「原 `>_` 位置换成运行日志」。后端 `pty_native_log` 环形缓冲未动。细则 terminal.md「对话头右上角三路分流」。

### 2026-11-29 · 聊天确认卡 / 提问卡参照成熟客户端补齐：风险行、点了就锁、带话拒绝、序号选、确认页回看

用户要求审批卡、提问卡「根据成熟客户端优化一下设计」。调研 Zed、VS Code、T3 Code、Codex TUI 源码与 Claude Code / Cursor 官方文档后，在 Mesa 现有骨架上补五处：①删文件 / 强推 / 丢改动 / 提权 / 下载即执行 / 改磁盘 / 删库 / 项目外路径 / 看不见的字符写成卡上风险行，**有风险不给「本会话都允许」**；②经官方通道回的审批点了就锁、换一行回执（8 秒兜底放开）；③按钮悬停写明范围；④原生 Claude 审批开着时输入框写的话 = 带话拒绝（原先 ACP 回合未结束会把这句挡下，与占位「或者直接回复」不符）；⑤提问卡序号选、未答计数、确认页点题回改。否决：拒绝快捷键、离屏悬浮副本、范围下拉。同日用户补充「优化所有卡片」：锁定改为按选项带回执（只给一次性起事的动作：换连接、重启、退出登录、一键改认证、方案开工 / 改方案），兼容模式审批卡也挂风险行但不改终端原文选项，信任卡标题改问句、路径另起一行、主目录写成风险，长说明折叠，终端摘录贴底跟随。细则 design-system.md「等你决定」2026-11-29 段。

### 2026-11-27 · 工作界面收口为「聊天 / 终端」单一预设，聊天模式默认原生并摘掉测试版标签

用户在实测原生模式后拍板彻底拆清聊天模式与终端模式：工作界面按用户单一预设决定（设置 → 外观 **工作界面：聊天 / 终端**，复用 `openSurface`，默认聊天；移除设置里的「新建对话默认开启原生模式」和模型菜单里的每对话原生开关）。① **聊天模式默认原生且摘掉「测试版」标签**，用四道工程护栏替代原测试版保护：ACP / Claude 原生启动失败自动回落兼容模式继续（未登录直接引去终端登录）、每日双平台金丝雀继续跑作告警、本机 CLI 新于核对版本时保留提醒并附「改用终端模式打开」按钮、Windows 真机冒烟覆盖；② **兼容模式保留既有测试版标**：Claude 官方订阅账号、Antigravity 第三方网关、ACP 分叉回落与启动自动回落的对话继续走后台终端 + 读屏聊天层，沿用 `chat-fidelity.ts` 分档与测试版标记；③ **Codex / Qwen / OpenCode 保持双客户端**（保留 PTY 以承接斜杠/`!` 命令、Qwen Esc 停止、进程树回收与零重启模式切换）；④ **推翻 2026-11-26「终端模式保留且默认、原生标测试版」**。决策正文 `product-decisions.md`「单一工作界面预设与聊天层原生模式」。

### 2026-12-01 · 编程套餐密钥：网关测试不直连、后台自动挑连接不挑套餐

官方订阅令牌整改之后接着核对编程套餐（用户在连接页配的网关密钥，不是官方登录）。智谱 GLM Coding Plan 常见问题与使用须知写明只能在官方支持的指定工具与产品环境中使用，指定工具之外调用不能用套餐额度，违规限流、冻结，3 次以上可能封号；Kimi For Coding 帮助中心与社区准则写明套餐密钥只能在列出的工具里用、仅供交互式使用，脚本批量执行等非交互用途超出正常使用；MiniMax 没查到条款，按同类处理。Mesa 有两处踩线：网关体检探针绕开 CLI、由 Mesa 直接拿密钥发最小对话请求；内置 AI 功能「自动（最近使用）」可能挑到 Kimi 套餐去跑起标题、翻译。用户拍板「改必要的三处」：探针对套餐端点改为只读模型列表（`profile_validation::probe_mode`，按测试模型记结论，连接状态照常亮通过 / 失败，流式与参数不测）；`ai::resolve_profile_from` 的自动回落整档跳过套餐连接，只剩套餐时报错让人去设置选，点名的照常尊重；设计稿 §26.2 第 5 条、§26.6 的无人值守提示改为「按量计费的标准 API Key」，绑套餐同样提示。套餐识别复用额度查询的规则，抽成 `subscription_quota::is_coding_plan_url`，与前端 `gatewayHasPlanQuota` 共读 `tests/fixtures/coding-plan-urls.json`。取舍：按域名认，智谱 `/api/anthropic` 两种计费共用、MiniMax 套餐与按量同址，分不出时按套餐处理，这部分按量用户的测试也只读模型列表、自动挑选也跳过——宁可少测，不冒封号的险。核对过 `gateway_store.rs`（无网络请求）、`gateway_balance.rs`（只 GET 钱包站余额），没有别处拿套餐密钥直发对话；官方账号行的「测试」（经 CLI 无头发一句）不在此列。

### 2026-12-01 · 合规底线加「不做反代」，对照 Antigravity 附加条款第 6 条

用户给出 Antigravity 新条款问调用 agy 要不要改方案。第 6 条明确允许经 ACP 套第三方界面、从另一个框架当工具或子 Agent 调用、无头运行、接 MCP 与技能；禁止把凭证拿到官方程序外用、改动或绕开官方程序、把它改作外部循环或推理后端的纯模型代理、多人共用权益；处罚只停 Antigravity、可申诉。核对后 Mesa 拉起完整官方 agy 的用法（负责人、委派、定时、项目助手接 MCP、研讨、一次性无头调用）都在允许一侧，凭证一条已由同日整改撤掉，代码不改；只在 `docs/design-expert-roster.md` §26.2 加第 8 条「不做反代」并把 Google 依据换成条款原文。

### 2026-12-01 · 官方余量只经官方 CLI：不读令牌、不直连厂商接口

同一条红线下核对余量卡：Claude 从钥匙串读登录令牌调 `api.anthropic.com/api/oauth/usage`；Codex 读 `auth.json`（及 cc-switch 暂存文件）里的令牌、带 `User-Agent: Mozilla/5.0` 调 `chatgpt.com/backend-api/wham/usage`，用重置卡直接 POST `wham/rate-limit-reset-credits/consume`；Grok 读 `auth.json` 令牌、冒充 grok.com 网页调计费接口；Kimi 读凭据和设备 ID、带 `X-Msh-Platform: kimi_code_cli` 冒充 Kimi Code CLI 调 `/usages`、`/me`。本机实测找到的官方渠道：Claude Code 2.1.326 `claude auth status --json`（账号、套餐）+ `claude -p /usage`（本地命令、0 token，文字里有本次会话 / 本周百分比与重置时刻，令牌过期时 CLI 自己续期）；Codex 0.172.0 `codex app-server` 的 `account/read`、`account/rateLimits/read`（窗口、重置卡明细、此刻是否被卡住）与 `account/rateLimitResetCredit/consume`；Grok 1.0.92 的 `grok usage --json` 要走后台服务、本机无官方登录未实测；Kimi 2.8.0 只有界面 `/usage`。用户拍板：Codex 重置卡改走官方 app-server（功能不减）；后台自动查沿用 11-26 口径，**配了出网代理才自动拉 CLI，没配只在用户点刷新时查一次**。定下：新模块 `official_cli.rs` 取代 `official_renew.rs`（续期并进查询本身）；`official_quota.rs` 不再有任何 HTTP 请求；Claude 文字只认两行、认不出就写「没报」；Codex 登录在不在只看 `auth.json` 有没有 `tokens` 段（`IgnoredAny` 跳过内容），不再回落 cc-switch 暂存；Grok / Kimi 登录在只出一行「暂不提供」（`PlanQuotaDto.note`，前端中性色）；删 Claude 隔离号改用 `claude auth logout`，不再直接删钥匙串项；连接页 Claude 隔离号探测改问 `claude auth status`，隔离号探测并发跑。真机端到端（ignored 测试 `official_cli_real_claude_and_codex`）跑通。连接页的账号邮箱 / 套餐同口径不再解 id_token：Codex（默认号与隔离号）改问 app-server `account/read`（不带 refreshToken；实测把代理指向不通端口照常应答、无外连，故不受出网代理条件限制，按 `auth.json` 修改时间缓存），Gemini 读 `google_accounts.json`，Grok 只认明文 `email` 字段。

### 2026-12-01 · 官方订阅令牌红线：撤下 Antigravity 托管快照多号

起因是账号安全：Anthropic 法务页写明第三方不得收集、存储或经手 Claude.ai 凭证与会话令牌，也不得用订阅凭证替用户路由请求；Google 2026 年起封禁把 Antigravity 登录令牌用于非 Antigravity 客户端的付费账号。核对代码发现 Antigravity 托管多号正踩在线上：把钥匙串里的 agy 凭据（含刷新令牌）复制进 `official-accounts/agy-accounts.json`，切号时写回钥匙串，用内嵌的 agy OAuth 客户端密钥自己去 Google 刷新令牌，再带 `antigravity/cli` 标识调 `daily-cloudcode-pa` 内部接口查非激活号余量。agy 1.5.20 没有多账号参数或环境变量。用户拍板：撤下并删快照库。定下：Antigravity 只留一个默认官方号；`OfficialAccountMode::ManagedSnapshot` 读入时并成 `Default`（serde 别名），启动时 `official_accounts::retire_agy_snapshots` 删掉快照库、清掉旧托管连接残留的快照 ID 与收录时记下的邮箱（已不对应 agy 当前登录的号），连接 ID、模型与各处引用不动；收录、切号、单活护栏、余量卡「当前激活」标记一并去掉。迁移在本机连接配置副本上干跑过（21 条连接，改 2 条）。同一条红线下余量查询的整改另记。细则 safety.md「官方订阅令牌红线」。
### 2026-12-01 · Agent 调 Agent：调度归程序，委派单做完回执；定下合规底线

用户问 Mesa 能否让一个 Agent 调用、协调别的 Agent，项目助手能否动手改活，并强调调用必须合规、不能触发风控封号。调研 Paseo、Orca、T3 Code、vibe-kanban、happy、magpie、ekko-studio 与 Claude Code / Codex 自带多 Agent，核对 Anthropic、OpenAI、Google 条款与封号案例后定为（`docs/design-expert-roster.md` §26）：
调度由 Mesa 的程序做，不设常驻协调 Agent（不学 Orca 协调者循环、Paseo 心跳）；补料单与交代统一成委派单（交接书八栏），回执只发一次、写明成没成、交给程序与用户而不叫醒 AI；子任务权限不宽于发起方（借 T3）、只有一层（借 Orca）、权限确认只给人；项目助手新增发单、传话、请顾问（默认跨厂商）、自己的活（隔离副本 + 验收）、起草管理文件等工具；合规底线七条授权清单不能放开，magpie 的号池 / 换号 / 预热列为反例。核对中查出订阅余量与多官方账号读取、刷新令牌并带伪装标识调厂商内部接口（agy 风险最高），同日另起会话整改，方案由用户拍板。分期并入 P2 / P4 / P5。

### 2026-11-30 · 工作台改为「专家团」页：开项目的起点，拍板队列搬进「待处理」浮层

用户：「我好像平时根本也不会去看这个工作台……工作台是否可以展示各种预设专家团，让用户一键启用」。核对后，工作台几块在项目群下全是重复：等你拍板 = 顶栏「待处理」浮层同一份数据，正在进行 = 侧栏光标与项目群「概况」，定时任务 = 项目页签。
定为（`docs/design-expert-roster.md` §25）：侧栏「工作台」改「专家团」，一个团就是一套流程模板（`PIPELINE_TEMPLATES` + 我的任务），不新建团文件；「用这个团开项目」只问文件夹，课题进项目群后由项目助手问；拍板队列的行内审批、5 秒撤销与键盘搬进「待处理」浮层，按项目分组；跨项目的定时总览与离开摘要不留；默认打开上次待的地方，推翻「默认打开工作台」；「科研项目不先套流程」不变。新增 P1w 期，排在 P1a 后。

### 2026-11-30 · 项目群侧栏收紧；执行原则「先用 Mesa 现有设计」

用户看界面稿侧栏问「列这么多东西吗」：每位成员两行、九位加子行占满一屏，还和步进器、概况重复。按推荐改为七条（`docs/design-expert-roster.md` §22.2，取代同日原 1–4 条）：一行一个、不写预览；只列在做 / 要你 / 没看完的负责人，其余收进「另外 N 位」；审稿人顾问不进；不挂子行。
用户同时定执行原则（§24）：「真正执行的时候要更多关注那些可以用 Mesa 现有设计，那些现有设计过时了或不适合，那就重新设计」，每期开工前列复用盘点表。照此把侧栏另三条改为沿用现有：状态只用 `RunCaret` 四态（不另造转圈圆点）、项目行用现有合并光标不加数字（守「侧栏不显示统计数字」）、不加「在做」分组与额度条（守 2026-10-24 撤「运行」行），用户同日「按沿用现有定」。

### 2026-11-30 · 项目群走查：28 步、14 处卡点，改法按推荐定

用户要看「整个科研项目工作流程是怎样的，哪里还有卡点」。按设计稿 §0–§22 把一篇英文综述从建项目走到定稿做成逐步演示（`docs/design-project-group-walkthrough.html`），
示例估算：回答与逐条决定 39 件、审 12 次、下全文 9 篇、机器干活约 5 小时。高的五处：付费墙全文一篇篇下、合盖就停、审的次数多、撞额度中途停、订阅库查不到。
「按推荐写进去」（`docs/design-expert-roster.md` §23、§15 第 44–46 条）：付费墙守住 2026-11-09「不代下」，保持手动下（同日用户再定：「依次打开官网」也不做，用户实测程序代下会被出版商封 IP，批量找全文同险），只把待获取清单按需要分三档、提醒跟大纲走；开工卡写预计时长与额度、跑活时防睡眠；
薄节合成一张补文献单；订阅库出检索式清单卡由人导出 RIS；「已定方向」总表防重复问；决策卡组「剩下的都按建议」；检索评审先列边界篇；开场卡附导览；转载许可提前列出。
碰旧规则的两条用户定：建项目表单多问一句是否写整篇（补充 2026-11-08「科研项目不先套流程」，不弹选模板、不默认套）；授权清单加「撞额度停了，额度恢复后自动重开」，默认关（改 §18.3）。

### 2026-11-30 · 整体三栏：中间对话、右栏概况；侧栏带成员状态，聊天层收拢过程（借鉴 Orca 与 T3 Code）

用户给了 Orca 与 T3 Code 的截图，要求读两家项目，看聊天面板、工作面板、侧边栏、聊天层与整体布局可借鉴之处。两家共同点：中间永远是对话，右边是这件事的工作面板，左边一眼看出谁在等你、谁在做。
「按推荐定」（`docs/design-expert-roster.md` §22、§15 第 41–43 条）：工位从「点圆圈就地展开」改进右栏「概况」，「要你」改为概况角标（推翻同日 §20.4 两条）；负责人运行中发话默认「排到下一轮」，「插一句」一键可选（改 §7.8）；
其余为加法：侧栏成员状态行、成员下挂轮次与分路、在做分组、额度条；聊天层过程折叠、动作行 + 对象胶囊、分路块、定时标记、输入框记号与上下文；概况按要你 / 在做 / 待办 / 做完 / 定时职责排。
不学：全局 bot、新对话默认完全访问、侧栏写分支名、外部聊天来源挂成员对话。过程折叠、分路块、两种发话方式取聊天层数据，待用户原生模式完善版合并后复核。

### 2026-11-30 · 项目群：开工在私聊里聊出来，执行卡片进对话，Agent 绑定改按成员

用户不想在卡片上点开工：「我在专家团里和检索步骤专家私聊好任务书，或者添加专家进行方案研讨……随时可以 @ 别的专家一起讨论，然后由他引导我来进行开工，甚至聊天页面就可以加上各种执行卡片」，
并指出这牵涉原来的 Agent 绑定，「可能需要换成每个专家下的任务 agent 绑定」。按推荐定（`docs/design-expert-roster.md` §20、§15 第 34–38 条）：
负责人在私聊里一次一问、答清写进任务书，聊完经 `mesa_helper kickoff-ready` 由 Mesa 出开工卡；第一步你点开工，后面没要定的按授权清单直接开；@ 人默认「拉进来一起聊」（只读调用、带对话尾部、接话封顶 4 次），
研讨改为明确的「请他们各自想」；卡片由 Mesa 按现有记录现算、AI 不能自己画卡，「要你做的」只是索引；花名册改用步进器画法、点圆圈就地展开。
绑定改为成员主绑定 + 任务绑定（`step:<步骤名>#discuss|#lane|#schedule|#consult`、`reviewer`、`expert:<id>`），解析塔变为本次手选 > 成员任务 > 成员主绑定 > 项目默认，`chat` / `reader` / `discuss` 只管非成员入口；
由此推翻 2026-10-15「商量类不吃步骤绑定」，步骤「继续」链去掉 `discuss` 一层。槽位与解析塔细节待用户修缮；落地前 `agent-binding.md` 照现行口径。

### 2026-11-30 · 项目页改为群为主：花名册 + 要你做的 + 群，负责人页 = 工位 + 私聊

用户问流程面板要不要重构、能不能和每位专家私聊、方案研讨能不能在群里、怎么加专家、项目页各页签怎么优化。调研 Grok Bot、MuleRun、Slack、Claude agent teams、Virtual Lab、Claude `/agents`、WorkBuddy、Paperclip、Multica、ChatGPT Projects：
共同点是一份成员名册、每位成员能一对一说话、群用来协调、定时的活归某位成员、加人 = 说一句 → 起草 → 人批准。
用户定（`docs/design-expert-roster.md` §17、§15 第 23–30 条）：有流程项目页签改为项目群 / 文件 / 定时任务 / 成员，撤「科研任务」；步进器变花名册；「要你做的」并入原「等你的事」成为唯一一份轮到你的清单；
负责人页 = 工位 + 私聊，私聊里交代的活进群、商量不进；方案研讨改在群里；「Agent 分工」改名「成员」；加专家做顾问 + 流程外能动手的专家（提前附录 A 的专家文件与单路）；定时任务挂到成员。
落地那一期改写 `step-panel.md`（R6 与 2026-11-16「步骤卡只回答现在该做什么」改为工位口径）、`codex-style-ui.md` §6.3–6.4、user-guide §3.4 与 §4。同日用户「按建议定」：审稿人默认进研讨、顾问 + 流程外专家上限 6、雷达命中按补检类走清单。

### 2026-11-30 · 项目群负责人改为岗位：待办箱、几件事合成一轮、交前自查

用户追问：「如果每个步骤所有操作不变，那项目专家的意义在哪」。第二版初稿只给步骤 AI 起了名字，哪个按钮该点、什么时候点仍要人判断，协调者还是人。
改定（「先按照这个更新设计稿」，`docs/design-expert-roster.md` §7、§15 第 15–22 条）：负责人是这一步的岗位，对交付物长期负责；每步一个由 Mesa 管的待办箱（`.ccode/owner-inbox/<步骤键>.jsonl`，四种来源）；
能一起做的合成待办轮（`RoundStart.kind = inbox`），按件退回先验证、做不到只合同类；开工前它带建议来问七类必问；交给人前按核验拦下的自己改最多两次；交差三段并往下游待办放「上游变了」；步骤卡变工位、原按钮收进「我自己来」；
授权清单加三项（保存后自动往下走、新全文自动补读、交前自己改）。负责人不是常驻进程，有待办时 Mesa 才拉起。每步每天自动开轮上限 4（同日用户「按建议定」）。流程面板与项目页的重构另议（设计稿 §17）。

### 2026-11-27 · 项目群：每步一位负责人，负责人之间按授权清单自己办，人只审结果

用户要「一个项目总管统筹几位专职专家」，讨论中明确：科研流程每步是一个工作区，每步有一位专家掌控，有需求只跟他说；专家之间能互相沟通，补什么文献、补读什么笔记不用人协调、点很多按钮，人只负责审阅结果。
调研二十多个产品（本地多 CLI 控制台、总管 + 专家团、官方 agent teams / subagents、国内 WorkBuddy / 豆包 / MuleRun、科研 Virtual Lab / Kosmos）后的共同点：群只是外壳，底下是程序维护的任务清单；能动手的各干各的；群聊一定封顶；自报完成不等于做完。
拍板（「按建议采纳」，设计稿 `docs/design-expert-roster.md` §15 共 14 条）：先做有流程项目；步骤工作区 AI 即负责人；@ 负责人「交给他做」以人写的话为批准；负责人用 `mesa_helper rework` 提补料单，单的类由 Mesa 按目标步的步骤类型机械认，
授权清单内自动发出、清单外进「等你的事」，封顶写在程序里；先逐步审、整件审先做技术验证；初稿、定稿每轮自动请审稿人只读看一遍；线程从现有补料单、轮次、派活记录现算；链只在 Mesa 开着时走。
由此推翻：流程贯通（2026-11-06）不做项「步骤间靠留言传话、AI 自己决定回头」、按大纲的节转回路（2026-11-11）不做项「AI 自己发单」、补料单「人点才生效」——三者改为授权清单内例外；保存进项目仍只由人点，自动保存仍不做。
同日上午的第一版（独立专家文件 + 专家团 + 多路派活账本）压成设计稿附录 A，留给无流程项目以后做。已在 `product-decisions.md`、`pipeline.md`、`agent-workbench.md` 相关条旁标「落地前照旧」，各期落地时改写正文。

### 2026-11-26 · 订阅余量 Claude / Codex 令牌过期时代调官方 CLI 续期，没配出网代理不调

用户问「为什么不能直接显示额度」：卡上写着 Claude 登录凭证已过期。原因是用户平时经网关用 Claude Code，官方登录没人用就没人续期，而 2026-10-31 定下 Mesa 不刷新令牌（刷新会轮换令牌＝改 CLI 登录存储）。本机实测找到两家官方 CLI 的零消耗续期入口：Claude Code 2.1.326 的 `claude -p /usage` 是本地命令（`local_command: "usage"`、0 轮、0 token），令牌过期时会先续期（`claude auth status` 不续期）；Codex 0.172.0 的 `codex app-server` `account/read {refreshToken:true}` 会在返回前主动续期，不建会话。用户担心清掉网关变量触发风控，结论是这与用户自己敲一次 `/usage` 相同（官方客户端、官方接口、无模型调用、约 8 小时一次），真正的风险在出口地区，于是拍板：**设置里没配出网代理就不调**。定下：新模块 `official_renew.rs` 只拉起 CLI、由 CLI 自己续期写回，Mesa 仍不碰令牌；Claude 不加载任何设置源（用户级 settings.json 的 env 可能写着网关地址）并关 hooks，Codex 暂存回落的凭证不调；同一行 10 分钟内只试一次；续上后重读凭证照常查用量接口，不解析 CLI 的文字输出。Grok / Kimi 本机无官方登录、没实测零消耗续期命令，暂不接入。细则 safety.md「官方账号余量」。

### 2026-11-26 · 聊天层原生模式扩至全十家、加默认开启开关并纳入双平台金丝雀

在首批五家落地后，用户拍板将剩余规划一并补齐：① 设置 → AI 与 Agent 增加可选开关 **新建对话默认开启原生模式**（`chatNativeDefault`，默认关，已开对话不受影响，仍严格受连接资格护栏约束），「测试版」标签继续保留至双平台金丝雀连续两周全绿；② **Antigravity（`agy`）** 与 Claude 严格对称，只对官方 Google 登录账号开放 `agy acp`（前后端双重拦第三方网关）；③ 逐家真 CLI 探针验证后，维护级四家全部复用通用 ACP 客户端接入（`gemini --acp`、`codebuddy --acp`、`grok agent --no-leader stdio`、`cursor-agent acp` + `cursor_login` 握手），Grok 原生模式停止走 `session/cancel` 不再隐藏停止按钮；④ 核对真实 `opencode 2.4.2` OpenAPI（`POST /api/session/{sessionID}/prompt`）并端到端实测通过 OpenCode 2.x 原生发话；⑤ `scripts/cli-canary/canary.py` 放开 Windows `native_phase` 并覆盖全部 9 路可连假网关原生对象。详见 `docs/design-chat-native-mode.md` §八。

### 2026-11-26 · 聊天层加「原生模式」：终端模式保留为默认，Codex → Kimi → Claude 逐家点亮

用户问聊天层怎样做到原生消息、原生审批卡、绝不按错。只要终端是事实来源、聊天只在旁边看，审批菜单、提问表单、正在写的字就锁在 TUI 画面里，读屏随 CLI 改版会悄悄失效，到不了「绝不出错」。第 0 步探针（只连假网关，`docs/design-chat-native-mode.md`）实测 Claude Code `-p` 双向 stream-json、Kimi / agy 的 ACP：审批、提问表单、计划确认、边写边显示、斜杠命令、两向续接 Claude 与 Kimi 都齐；agy 的 ACP 不认 Mesa 的第三方自定义模型、缺「帮我批准」。用户拍板：加原生模式（CLI 跑协议模式、无 TUI、聊天层是会话主人），终端模式保留为默认，原生按家标「测试版」由用户按对话选；能双客户端的家同进程两种看法，其余空闲且无后台任务时停进程按会话 id 接回、切换后核对模型 / 思考档 / 权限档；首批 Codex → Kimi → Claude；Claude 原生只开放 API 密钥 / 中转网关连接（Anthropic 条款不允许第三方产品提供 claude.ai 登录）；agy 原生先不做。推翻 `design-chat-structured-channels.md` §11「ACP 不进交互聊天层」与 §12「切换界面就杀进程不借」。否决：原生设为默认（功能未对齐前会丢 TUI 独有的面板与命令）、经 `claude-agent-acp` / `codex-acp` 适配包接入（违背 `resolve_binary` 单一来源）、接各家 Node / Python SDK（后端是 Rust，SDK 底下也是同一套协议）。决策正文 `product-decisions.md`「聊天层原生模式」。

### 2026-11-26 · 工作台「全部 / 各类」筛选下每个已添加项目都画卡，安静行只留给「进行中」

用户截图：「进行中 1」切到「全部」后整页只剩一行「另有 3 个项目没有进行中的事」——11-05 定的「其余筛选下什么都没在动的也收进安静行」把进行中那张卡也收走了（没登记时两头都不进）。用户问全部不展示面板吗，选「全部展开成卡片」。定：「全部」与科研 / 编程 / 工作筛选下，已添加的项目每个一张卡（没有任务行也画，排序照旧按要你出手程度 + 侧栏顺序）；未添加的文件夹只在进行中或有要你出手的任务时画（`workbench-cards.ts filteredGroupCards`）。「进行中」不变，安静项目仍收成框底一行。取代 11-05 那条安静行规则在其余筛选下的部分。

### 2026-11-26 · 底栏用量浮层改「标签 · 重置时刻 · 已用%」+ 横条，重置时刻上屏

用户截图指出浮层看不出什么时候重置（左侧小环挤占宽度，「还有 6 天 3 小时」被截成「还有 6 …」），给了一张「标签左、`14:00 重置  2%` 右、下方进度条」的参考。改为每窗一行：左写「5 小时已用」，右写短重置时刻 + 已用百分比，下方 4px 已用横条（正常档主题强调色 `bg-cta`，与用量页订阅卡同色；警示 caution、危急 err），积分绝对值降为条下小字；倒计时退到重置时刻的悬停。同日用户问钱包浮层要不要优化（它只重复了底栏那个数、标题「Codex」读不出是哪个站），照同一行式补：站点域名胶囊、累计已用、密钥额度与到期、底部更新时间（`gateway-balance.ts walletPopoverDetail`）。用户再问不想在底栏显示余额能否切成圆环：钱包没有上限、画环会误导，改为浮层眼睛钮「底栏不显示金额」只留图标（告警色保留，本机偏好）。短时刻规则 `planResetClock`：今天只写 `HH:mm`、明天写「明天」、2–6 天写周几、第 7 天起写 `MM-DD`（第 7 天与今天同为周几，写周几会读成今天）。底栏圆环本身不变。

### 2026-11-25 · 聊天底栏读数圆环统一为同形细环、都写已用，钱包写余额不画环，去掉竖线

用户看底栏截图问竖线要不要、两个圆环怎样更协调。原状三处不一致：上下文是实心扇形饼盘、用量是带圆头的描边环；用量本周窗常显绿色、在灰底栏里最抢眼却表示「没事」；上下文写已用、用量写剩余，两个裸百分比方向相反。拍板 **A 方案**：两者同一 `MicroRing`（同尺寸、线宽、灰色），都写已用、越满越接近上限，只有临界才着色；预付钱包的 total 是累计充值不是上限，写余额、用钱包图标、不画比例环，只有限额密钥画已用环；读数与模型芯片之间靠留白分组、不画竖线（竖线会随有无余量环时有时无）。否决 B 方案（保留饼 / 环异形只去绿）。用量页订阅卡的「剩余」口径本次不动。细则 design-system.md「底栏读数圆环」。

### 2026-11-25 · 对话顶栏减至 4 颗分组图标、合并右栏「文件 / 改动」页签并清理「⋯」菜单

用户反馈对话顶栏右上角 5 颗图标显得拥挤且「⋯」菜单里混有聊天层无效项，对比三套方案与右栏展开预览后拍板 **方案 B**：① **4 颗纯图标按语义分组**：左组「`>_` 终端 · `MessagesSquare` 侧边提问」+ 细竖线 + 右组「`PanelRight` 文件与改动（合并原改动与文件两颗钮，有未提交改动且收起时点微点）· `⋯` 更多」；同时将侧边提问全站图标从 `MessageSquareQuote` 统一换为 `MessagesSquare`，消除与消息下方引用回复图标的撞脸；② **右栏顶头内置「文件 / 改动」页签**：展开右栏后在窗格头直接以 `tablist` 切换 **文件** 与 **改动（N）**，打开具体文件预览时保留文件胶囊并在旁放紧凑 `FileDiff` 跳转钮，状态栏改动计数与 `/查看改动` 仍直达改动页签；③ **清理「⋯」菜单冗余项**：按当前层只放 **搜索聊天（⌘F）** 或 **查找终端输出** 与底部的 **关掉这段对话（⌘W）**，移除未分屏时的「分屏对照」（仅已分屏时出现 **退出分屏**），**显示启动配置行** 仅在终端层且配置行已隐藏时出现。

### 2026-11-25 · 聊天页「侧边提问 / 问它一句（不打断）」（Side Question / `/btw`）：右侧全高对称分栏 + 独立选模型 + 10 家全覆盖

用户要求把工作台任务面板里已有的「问它一句（不打断）」扩展到聊天页，并拍板对齐 Antigravity 式**右侧全高独立分栏 + 多页签线程 + 与左侧同构底栏及独立选模型**形态：① **左右对称分栏与底部齐平**：`TerminalPage` 的 `pane-body` 拆出右列插槽 `asideSlot`，宽屏下 `ChatAsidePane` 经 `createPortal` 挂入全高右列，与左侧「主对话 + 主状态栏」平级并排，彻底杜绝主状态栏横穿右栏底下；右侧采用单行页签顶栏（+ 新建 / × 关单条 / 清空 / 收起）、与左侧 `ChatComposer` 像素级等高的单行圆角输入盒，以及同高 `32px` 独立底栏（左只读徽标、右独立模型选择器）；容器 `<720px` 时自动叠加覆盖右侧；② **独立选模型与四入口打通**：右侧底栏 `AsideModelPicker` 列出本机已安装连接的全部模型并标注「可读文件 / 按记录答」，记住本机偏好（可随时切回「自动跟随」）；对话顶栏右上角常驻开关图标（亮着即开着，收起有记录点微点），同时支持主框 `/btw <问题>` 回车直发、`/` 斜杠面板（Tab 补全）与 `+` 菜单；③ **全 10 家 Agent 只读分流**：后端 `ask_aside.rs` 新增异步命令 `chat_ask_aside`（支持 `override_profile_id` / `override_model` 显式覆写，Claude Code 同家切模型仍走原生无落盘分叉）并与 `run_ask_aside` 共用核心执行——默认自动策略下 Claude Code 走原生无落盘分叉（`fork`），Codex / Kimi / Grok 走同家只读记忆副本（`copy`），其余 6 家借项目助手或默认只读连接读脱敏副本代答（`delegate`），本机未装上述 4 家时回落无工具纯文本按记录答（`text`）。

### 2026-11-24 · 手机工作台：127.0.0.1 加密 PWA + 可插拔 Tailscale / 自定义 HTTPS 通道

用户要求落地「手机工作台（PWA + Tailscale 加密通道）」将跨网看进展、答人工请求、项目助手流式问答、只读审阅文件/Diff 与跨网传资料合而为一。拍板四项架构边界：① **物理隔离普通局域网**：新增 `mobile_workbench.rs` 只监听 `127.0.0.1:<端口>`，绝不碰 `phone_drop.rs` 局域网网卡，普通 Wi-Fi 严守「只收不出」（否决“受信任私有 Wi-Fi 明文只读开关”）；② **可插拔加密通道**：内置 Tailscale CLI 诊断与 `tailscale serve --bg --https=8443` 专属端口开关（绝不调 `tailscale serve reset`，不抢用户 443 端口），同时支持自备 `https://` 隧道（Cloudflare Tunnel / FRP / WireGuard / Nginx）；③ **直连 Rust 唯一真源**：借助同日落地的 `assistant_state.rs` 与 `project_assistant::chat_sync`，概览、人工请求答复、流式项目助手问答、只读文件/PDF/图片/脱敏 Diff 与复用 `phone-inbox/` 的跨网上传全部直连 Rust（零 WebView 拼装依赖），仅派活经桌面桥校验；④ **高危仍留桌面 + 纵深防护**：确认命令、评审采纳写回与删除不放给手机端；0600 设备簿只存 SHA-256（≤8 台）、5 分钟一次性二维码换 `HttpOnly; SameSite=Strict` Cookie、`POST` 强验 `X-Mesa-CSRF` 与 `Origin`、严格无内联 CSP。细则 `safety.md`「手机工作台」。

### 2026-11-24 · 研讨可以不放项目

用户在随手聊新会话里点「请几家研讨」，弹层悄悄选上了项目列表里第一个项目，问「必须要在项目里吗」；在给出的三个选项（允许不放项目 / 仍要项目但别悄悄选 / 随手聊不出入口）里选了允许不放项目。定下：弹层「项目」下拉首项「不放项目（随手聊）」，记录写随手聊目录 `~/ccode/scratch/.ccode/consults/`；不是已添加项目的入口一律预选它；研讨页藏掉记进项目知识、起草派活单、提升到研究档案，结论复制带走；侧栏挂「随手聊」下。成员在随手聊目录照样只读，能看项目的四家仍能看文件和贴图。细则 `pipeline.md`「研讨」。

### 2026-11-24 · 看图灯箱改版；出图描述按模型家族写

用户问看大图面板好不好看、如何最大化生图模型能力，在给出的选项里选了：① 灯箱改版——标题一行「文件名 · 尺寸 · 大小」，图直接铺在弹窗面上（去掉内层带边框面板与顶部细条），缩放收成底部居中浮条，棋盘格只垫在有透明像素的图本身下面（预解码时缩成 64px 数 alpha，jpg 直接判无），文件预览同一个 `ImagePreview` 一起变；② 出图描述按模型家族写（技能 image-gen「描述怎么写」改成家族表：Gemini 叙事段落 + 正面描述、gpt-image 长而细 + 文字进引号、国产中文模型直接中文，保住用户原词、完整提示词原样用）。没选「原话直出」开关。另修：对话里选的出图模型跟着标签当前会话改记，不再留在标签先前挂的旧对话名下。

### 2026-11-24 · 出图进度按调用记录画；看大图灯箱首帧即最终尺寸

用户试用出图后报：生图几分钟聊天层没有任何状态（Antigravity 这家不报命令在跑）；点开图先闪一下再呈现；重启后对比没了。定下：① 出图进度不依赖各家 Agent 的状态旁路，生成中每 2 秒读 `image-gen-calls.jsonl`，开始了没出完的每个模型一根估算进度条（与连接页试出共用耗时记录）；② 灯箱 `ImagePreview` 改走 `image-cache`（聊天图片卡同一份 blob 缓存 + 预解码记下的宽高），框尺寸在上屏前量，删掉另走 base64 通道重读与「先按原尺寸铺再缩」两个闪烁来源——按机制修，不加延迟露出；③ 对比勾选按标签存 localStorage，与「选择跟着对话走」一致。细则 `profiles.md`「出图进度」。

### 2026-11-24 · 聊天出图支持几个模型对比，挑中一张回到那个模型接着修

用户问「同时调用多个改图模型对比效果」「改完换一个模型去修」。后者已能做（点新图「改图」、胶囊换模型）；前者原来只能靠嘴说，且胶囊那一行钉死一个模型、技能要求不换，AI 多半只用一个。拍板做对比：胶囊选择框「对比几个」多选 2–4 个（复用连接页对比的多选），那一行点名全部「各出一版对比」，技能每个模型各调一次、同一描述、能并行就并行、文件名带模型名、并排列出不替人挑；聊天里每张图下写模型名；看中哪张点它「改图」，胶囊回到出这张的模型（按调用记录查）。对比只在前端，不改这个对话记着的模型，也不改连接页默认；文字出图同样能用。细则 `profiles.md`「几个模型对比」。

### 2026-11-24 · 出图胶囊收进输入框「+」旁边；出图模型选择框网关列写成「某某 网关」

用户看了第一版（输入框上方一整条带底色的横栏）问 UI，并问选择框里同一模型后面的「Antigravity / Codex」是不是「哪家 Agent 用」、要不要放进目录、真实调用走哪个配置。查实：那是网关库里的网关名（用户按 Agent 起名，四条都指向同一中转、密钥不同），出图走所选网关的地址 + 密钥，与聊天的 Agent / 连接无关，不进任何连接的模型名单。用户在三种放法（收进输入框 / 上方一行轻字 / 挪到底部模型行）里选了收进输入框：「+」右边一个小胶囊（图标 · 模型 ⌄ · ×），「连接页默认」挪进悬停与选择框搜索框下的说明，缺模型、没开技能才在框里多一行小字。选择框多网关时行尾统一写 `gatewayLabel`（「Codex 网关」，已以「网关」结尾不重复），连接页出图块同一个选择框一起改。胶囊的图标用户问「有其他形式吗」，在调色盘 / 画笔 / 厂商标识 / 图片加号里选了**所选模型的厂商标识**（认不出退调色盘，不再用通用图片图标——放在「+」旁像附件），「+」菜单「画图」与消息上方小字同一个（`ImageModelMark`）。细则 `profiles.md`「对话里的出图模型」。

### 2026-11-24 · 聊天出图模式：对话里换出图模型、Mesa 写固定行保证调用出图工具

用户问「出图模型只能设一个吗」，要求设计成能在聊天会话里直接切换，且不会出现「用户不知道怎么说、模型没调出图工具」。拍板三点：胶囊发完留着、× 退出；对话里选的模型跟着对话走（重启接回、侧栏重开都还在）；第一期只换模型，不放画幅 / 透明底。落地：输入框 **+ → 画图** / `/画图` 打开「出图 · 模型」胶囊，模型选择复用连接页 `ImageModelPicker`，只写这个对话（`image_gen_chat.rs`，`<配置根>/image-gen-chats.json` 按标签 + 会话记）；PTY 与 Codex app-server 注入 `MESA_IMAGE_TAB`，出图工具每次现读，顺序 `--model` > 本对话 > 连接页默认，Agent 不加 `--model` 也用对。发出去由 Mesa 在描述前加一行 `使用 image-gen 技能出图（出图模型 X，用 $MESA_IMAGE_TOOL 出图工具）：`，技能 image-gen 加「聊天里的出图模式」一节：必须调工具、不换模型、不自己写代码画；这一行在聊天里画成小字、标题 / 历史 / 接力剥掉（前后端镜像）。发前检查（没工具 / 没模型拦，没开技能提醒）；出图工具开始 / 出完 / 失败记 `image-gen-calls.jsonl`（不记描述与密钥），聊天据此在图下写模型名，出图模式那一轮结束却没调用就提示「这一轮没有调用出图工具」并可放回输入框。仍经 Agent 出图，否决 Mesa 在聊天里绕过 Agent 直接调出图模型（2026-10-25 定的，且 Agent 不知道这张图、后续接着改会断）。细则 `profiles.md`「对话里的出图模型」三条。

### 2026-11-24 · 项目助手重构为真只读持久 Agent（Rust 唯一真源 + 本地 stdio MCP）

用户在反复撞见前端 17 路拼接项目快照导致的状态漂移（已归档步骤的内部 `pipeline_step` 任务冒充失败目标、保存前历史故障混入当前出错等）后提问「项目助手就像一个 Agent 一样不行吗」，审阅四阶段架构方案后拍板「按真 Agent 方案立项重构」。定下四项边界：① **唯一真源下沉 Rust**（`src-tauri/src/assistant_state.rs`）：直读 `app.db` / `project.toml` / 工作区 / 核验 / 人工事项 / 定时任务 / 研讨 / 完结产物 / 近期真实错误，统一过滤 `pipeline_step`、应用异常退出、已保存步骤历史失败与已归档副本目录消失噪点；顶部状态条 / 飞书 / 桌宠统一调单次 `assistant_project_brief`（前端仅叠加实时终端注意力）；② **零依赖本地只读 + 提议 stdio MCP**（`src-tauri/src/assistant_mcp.rs`，经 `mesa_helper assistant-mcp` 暴露 8 个只读工具与 4 个严格 schema / 路径校验的提议工具）：提议只写每轮 0600 临时 `proposals.json`，绝不直接写项目或配置，仍由用户点确认卡走既有执行链路；③ **两档 CLI 分层执行**（`ai::ai_assistant_agent` + `project_assistant_chat`）：第一档 Claude Code / Codex（覆盖其下全部第三方网关）经临时 `--mcp-config` / `-c mcp_servers.mesa` 零污染挂接 MCP、进程级只读（`--tools Read,Glob,Grep --strict-mcp-config` / `-s read-only` 与 `resume` 的 `-c sandbox_mode="read-only"`）、按项目 `session.json` 多轮续接并立标 `internal`，`StreamState` 实时把 MCP 工具调用译为白话中文步骤；第二档其余 CLI 直连 Rust `render_compact_context` + `guide_search` 回落；④ **前端彻底瘦身**：删除 `src/project-snapshot.ts` 与前端快照缓存，`resolveTurnParts` 统一消费 `turn.proposals` 并向下兼容第二档与历史文本块，同步修复 `ReworkOrderCard.tsx` 裸路径比较与已归档步骤漏计。

### 2026-11-24 · 连接页「连接冲突」按真实风险分档，消除 Mesa 自己写全局 API 却报冲突的自相矛盾

用户把 CodeBuddy 的 API 连接设为全局后（且未添加 CodeBuddy 官方账号），连接页左栏与组头仍亮出琥珀「! 2 项连接冲突」，弹层主按钮还是会删坏全局配置的「备份后清理已识别项」。拍板将冲突展示改为按实际风险分档（`src/profile-connection-ui.ts::agentConflictState`）：① 未添加该家默认目录官方账号（含仅添加隔离目录官方号）时不报冲突；② 当前全局默认是 Mesa 写入的 API 连接时，进程级可覆盖的三家（`claude-code` / `codebuddy` / `qwen`）不报冲突（Mesa 内官方启动由 `--settings` / `--auth-type` 盖过，外部走 API 本就是设为全局的意图），进程级盖不过的几家（`gemini` / `grok` 等）归为 `mesa_global_api`，明确说明由哪条全局 API 引起、主按钮改为 **将官方账号设为全局**（走正常全局切换事务并支持撤销，不露裸删按钮）；③ 非 API 全局时的外部残留归为 `residual`，可直接在弹层切回官方或备份后清理；④ 清理后若原全局记录为 API 同步调用 `forget_active_global` 并刷新漂移，全局写入 / 撤销 / 恢复备份后同步刷新官方冲突探测。

### 2026-11-24 · 项目助手界面全面去噪：移除「换个查法」，工具收口顶栏，状态条二合一

用户反馈项目助手窄栏里按钮与文字链过多、界面显得复杂，并明确赞成移除聊天框内「没答到点上？看项目记录重问 / 翻说明书重问 / 按派活起草重问」这类暴露内部路由概念的选项，同时要求**简化视觉架构而不删减有效功能**。定下：① **移除「换个查法」**：删除 `retryIntents` 与回答底部整串重问链接，底部只保留极淡一行 `依据`（说明书小节仍可点，翻出轮数与花费收进悬停提示），在回答行右上角提供悬停才露的极轻 `⋯` 菜单，仅放面向人话的「复制回答」「据此起草派活」与「进文件核对 / 借用 `<Agent>` 查文件」；② **顶部状态条二合一**：将「等你的事」与「现在的情况」合并进 `AssistantDesk` 顶部唯一粘滞条（无事隐藏、有事缩成 1 行摘要、点开分区处理），聊天区不再穿插卡片；③ **会话工具收口顶栏**：将搜索（内含「仅派活」切换）、项目知识弹窗入口（带条数角标）与 `⋯`（整理定下的事 / 清空记录）收进顶栏右上角图标，移除底部多按钮行与常驻「仅看记录」贴纸，输入框下方只留模型入口；④ **已有对话后收起常驻常用问题**：空态保留大图与 3 个推荐问题，有对话后收进输入框左侧星标图标按需弹出；⑤ **派活单编辑态两层折叠**：`WorkOrderCard` 编辑态默认只展核心 4 栏（交给、标题、要做、依据材料），交付物 / 验收标准 / 任务 / 技能 / 假设 / 停下来问收进「更多合同项」折叠区。

### 2026-11-23 · 步骤工作区归回当前步骤、「流程之外」仅放目标与独立工作区，同屏有「完结文件」时「本步文件」不再重复画 4 张大号成稿卡片

用户截图科研项目页定稿完成态（上方「完结文件」展开 4 张最终稿卡片与 5 个分类胶囊，下方「流程之外 · 目标 0 · 工作区 5」里紧贴目标空态条又塞着展开的「润色与定稿 · 本步文件」及另一套 4 张成稿交付大卡片与过程文件清单），反馈「这一块看着有点乱」，同时要求保留本步工作区状态显示、「继续」会话与「本步文件」入口。定下：① **步骤工作区移出「流程之外」、归回当前步骤**（`workspace-visibility.ts` `filterFocusedStepWorkspaces` / `filterOutsideFlowWorkspaces`）：研究流程步骤绑定的工作区卡（工作区状态、「继续」「本步文件」「⋯」）归属流程内当前步骤，紧跟 `TaskCardsSection` 当前步骤卡正下方渲染；「流程之外」只统计和展示流程外「目标」与未绑定任何步骤的手动独立工作区（无独立工作区时标题仅显示 `目标 N`，不再把 5 个流程步骤工作区算作流程之外）；② **同屏「完结文件」与「本步文件」消除双套 4 张大卡片**（`CloseoutPack.tsx`、`ArtifactChecklist.tsx` `compactDeliverables`）：整条流程已保存进项目时，「完结文件」在定稿步默认展开、4 张最终稿卡片补齐 OS 拖出手柄（`DragOutHandle`）；此时点开本步工作区卡的「本步文件」，成稿文件统一走紧凑单行清单（含用途、修改时间、大小、外部打开与拖出），不再在同屏重复渲染第二套 4 张大号 `PDF / DOCX / EN / ZOT` 卡片。

### 2026-11-23 · 提交验证改为按改动范围跑定向测试 + 增量 tsc，修复沙箱 Matplotlib 重复扫字体

用户质疑「为什么每改一个小毛病都要跑这么长时间测试」。排查实证三处耗时根源：① `tests/check-scripts.test.ts` 的 `fig_lint` 在沙箱里因 `~/.matplotlib` 只读不可写，导致每个 Python 子进程每次新建随机临时目录并重扫 macOS 全系统字体（单文件耗 143 秒，并发还易撞 120s 超时重跑）；② `tsc` 未开 `incremental`，每次冷检 27 秒；③ 局部小改也被要求跑全量 143 个测试文件 + `vite build` 生产打包（50 秒）。用户拍板三项提速方案：① `AGENTS.md` 改为按改动范围分层验证——局部 UI / 文案 / 单模块小改动只跑相关测试文件 + `npm run typecheck`（Rust 跑 `cargo test <模块>`），仅跨模块公共契约、构建/依赖改动或发版前跑全量；② `tsconfig.json` 开启 `incremental: true`（缓存至 `node_modules/.tmp/tsconfig.app.tsbuildinfo`）并新增 `npm run typecheck`；③ `tests/check-scripts.test.ts` 固定 `MPLCONFIGDIR` 到 `/tmp/mesa-mpl-cache` 并从 `~/.matplotlib` 预拷 `fontlist-*.json`（`check-scripts.test.ts` 从 145 秒降至 6.5 秒）。

### 2026-11-23 · 移除流程步进器「角色提示」图例、圆点与步骤卡「你来 / 一起」标签

用户反馈流程步进器上的「角色提示 · 你主要负责 · 你和 AI 一起定」以及步骤卡头部的「你来 / 一起」标签没有实际用途，拍板移除。定下：撤掉 `ProjectGroup.tsx` 步进器顶部的角色提示图例与步骤名旁的小圆点/悬停括号，撤掉 `TaskCardsSection.tsx` 与 `PageFrame.tsx` 的 `RoleBadge`（「你来 / 一起」）组件；底层 `step.role` 字段仅保留用于内部判断该步骤是否显示「请几家 AI 研讨」入口。

### 2026-11-23 · 移除「聊天层转到终端」设置模块与前后端计数

用户查看设置「诊断 → 聊天层转到终端」模块后反馈「这个模块感觉没啥用 删了吧」（日常计数中 95% 是用户主动点顶部切换钮在聊天与终端间切换，既占诊断页篇幅也无实际诊断价值）。定下：整体移除 `ChatHandoffStatsPanel.tsx`、`chat-handoff-log.ts`、`chat_handoff_log.rs`、`tests/chat-handoff-log.test.ts`、各处 `recordChatHandoff` 埋点及诊断包里的 `chat-handoffs.json`。

### 2026-11-23 · AGENTS.md 严控 22 KB 以内，产品决策与子系统细则拆入 product-decisions.md

用户发现 Antigravity 每次做完任务不会按约定自动提交，排查实证根因是 `AGENTS.md` 涨到 56.5 KB，撞上 Antigravity 单规则文件 24,000 字节（24 KB）硬截断上限，第 138 行往后的提交纪律、私有暂存区流程与关键约定全部在注入上下文前被裁掉。拍板采取「瘦身 `AGENTS.md`」方案：① `AGENTS.md` 总大小严控 **22 KB 以内**（本批压缩至约 14.7 KB），只保留每会话必守的通用硬约束、Git 提交与私有暂存区流程、文档同步表、构建/验收锚点与主题索引，且把提交纪律与文档同步表置顶靠前；② 原「已确认的产品决策」全文、各子系统实现细则、测试/CI/发版细则与说明书写法细则原样拆入 `docs/conventions/product-decisions.md` 按需 Grep 检索，一条不丢；③ 以后新拍板的单一领域规则不再往 `AGENTS.md` 堆长段，只落 `docs/conventions/` 并在 `AGENTS.md` 留指针。

### 2026-11-23 · 重启恢复的普通聊天标签沿用按连接记住的「完全访问」

用户反馈会话因重启断开后原本的「完全访问」回落成「自动改文件」，拍板 **跟着恢复完全访问**。定下：`TerminalView` 按连接校准 `rememberedFullAccess` 的三处不再用 `!restored` 拦掉重启恢复出的普通聊天标签（仍严格限定 `chatPermissionMemoryApplies(reuseKey)`，流程步骤、沉浸阅读、商量任务书等非普通聊天入口不受影响；`permissionMode` 本身仍不进标签持久化白名单，在该连接上换回别的档即同步失效）。细则 `docs/conventions/safety.md`「本机原生权限档」与 `src/chat-permission.ts`。

### 2026-11-22 · 模态弹窗卡片升级为「84% 烟熏玻璃 + 内部精雕层阶」

用户反馈新建项目、检查更新等弹窗卡片样式缺少质感；经 A（精雕实底层阶）/ B（通透烟熏玻璃）/ C（头身脚分舱底盘）三套交互对照后拍板采用 **克制版 B（84% 烟熏玻璃壳）+ A 内部精雕层阶**。定下：① 弹窗材质与顶栏导航岛（58%）→ 右键菜单（64%）→ 模态弹窗（84% 深 / 88% 浅）拉出连续玻璃厚度阶梯，配 `blur(32px)`、光学边线、顶部 `1px` 高光与深空/纸面投影，遮罩补 `blur(3px)` 柔化背后文字，Windows 与降低透明度模式回退近实底防糊字；② 严格同心曲率（外壳 `16px` → 内卡 `10px` → 控件 `8px`），并反向消除「灰壳挖黑洞」——弹窗内 `.ccode-well` 改为雾面微亮层、次按钮改为微抬雾面、输入框改为柔和微凹配圆角强调光晕、分段器走 `.ccode-modal-seg`、页脚左侧低调按钮负边距对齐正文左缘；③ `Modal`、`ConfirmDialog`、`DoctorDialog`、`KickoffConfirmDialog`、`CommandPalette` 全部统一挂 `.ccode-modal-backdrop` / `.ccode-modal-panel`。细则 `docs/conventions/design-system.md`「主题令牌」浮层段。

### 2026-11-22 · 应用更新入口迁至侧栏底部最右，撤出收件箱

用户要求在侧栏底部图标栏最右侧放可更新快捷按钮，并确认有了这个按钮后不再需要收件箱里的更新提醒（2026-09-04 旧口径作废）。定下：① 检测到新版本时在侧栏底部最右侧（图标态沉底）显示 **更新** 按钮，点击原地弹出 `HelpUpdateDialog` 直接下载安装，下载 / 安装 / 重启状态经 `app-update-install.ts` 模块级共享、与弹窗和设置页实时同步；悬停抽屉限定在左侧图标组内，窄栏展开抽屉时收成纯图标、最窄或拖拽中让位；② 移出收件箱与工作台「等你拍板」队列中的 `update:` 类别（`inbox.ts` / `store.ts` / `WorkspacesPage.tsx`），避免软件维护提示与项目待办混排，完全隐藏侧栏时仍由顶栏帮助按钮绿点与 `⌘K` 承接；③ 仅开发版（`import.meta.env.DEV`）提供完整「可更新预览」开关（`⌘K` / 帮助 → 检查更新 / 设置 → 更新），可安全演示侧栏按钮与三段下载安装动画。细则 `docs/conventions/design-system.md`「侧栏底部一排」与 `docs/conventions/terminal.md`。

### 2026-11-21 · 同工作副本续跑继承权限 + `agy` 内置 `gemini-4-neon` + 精读补读工具链加固

用户实跑 12 篇补读复盘后拍板同步修齐三块根因：① **步骤内续跑完整透传与工作副本级权限记忆**——`launchContinuation`（`TaskCardsSection.tsx`）与 `launchRound`（`step-round.ts`）改为整包透传 `buildWorkspaceTerminalRequest` 结果（不再手工列字段漏掉 `permission`/`permissionMode`/`effort`/`railStep`）；新增 `ccode.wsPerm.<worktreePath>` 仅记录同一已开工工作副本的确认权限（含完全访问），同工作副本内补读/跟进/退回修改/继续/导入批注自动沿用，跨步骤新开工仍遵守「完全访问须重新确认」的安全口径；② **`agy` 内置家族改为动态读 `agy-display.json` 优先 + 静态兜底**——从本机 `agy models` 缓存自动按 `-low/-medium/-high/-xhigh/-max` 归纳多档内置家族与显示名（反向排除 API 模式会改写成 `-preview` 的 `gemini-3.1-pro`，单档/无档模型如 `gemini-pro-orchestrator-*` / `gpt-oss-120b-medium` 不误发 `--effort`，启动遇未知型号带 60 秒冷却自动刷新缓存），彻底解决 `agy` 升级发新模型（如 1.5.14 新增 `gemini-4-neon`）被包成 `mesa/` 自定义模型压成保守小窗口提早压缩的问题；③ **精读补读粒度、防爆与 `lit_records.py` 工具链**——补读提示词与 `lit-notes` 技能明确「初轮仅速读的研究论文补全文后只更新 `skim.md`/`extraction.md`/`index.json`，不强建单篇八段笔记」、明确 `SI_ONLY` 口径与 >5 篇分批（每批 4–5 篇、子 agent 只回 ≤400 字卡片）规范；worktree 统一注入只读 `MESA_PROJECT_ROOT` / `MESA_PAPERS_DIR`（跨平台零符号链接）；`lit_records.py` 支持 `git-common-dir` 自动找项目根并新增 `extract-text`（清控制字符 + SI 检测）、`table`（按 `@bibKey` 精确读写大宽表并自动转义 `|`）与 `validate`（一键只读校验闭环）。

### 2026-11-21 · Mesa 过程文件与台账 git 豁免收口为单一真源 + `.git/info/exclude` + `.ccode/local/`

用户实测点击「补读新到 12 篇」时因 `.ccode/next-actions.json` 前后端口径不一致触发「没有需要提交的改动」，追问此类问题能否根治，拍板落地四步根因收口：① **单一真源**——抽出 `src/mesa-git-exemptions.json`（分 `workspaceTransient` / `ledgerAnyState` / `ledgerUntrackedOnly` / `gitExcludeLines`），Rust 编译期 `include_str!`（`src-tauri/src/git_exemptions.rs`）、前端 `src/git-status-groups.ts` 直接 `import`，`git_info`、`workspaces`、`review_contract`、`projects` 与前端全部从同一份派生，消灭 7 处手抄名单；② **统一同步 `.git/info/exclude`**——`git_exemptions::sync_git_exclude` 在开步/同步/落盘时批量写入仓库共享 `<git_common_dir>/info/exclude`，主仓与所有已存在 worktree 立即生效且不脏 `.gitignore`；③ **新过程文件一律落 `.ccode/local/`**——该目录已预置在单一真源、`.gitignore` 模板与 `.git/info/exclude` 中，以后新增运行期/界面过程文件无需再改 git 豁免规则（老路径留在清单里兼容）；④ **提交前检查容错**——`commitLeftovers` 收到后端「没有需要提交的改动」时按工作树已干净放行，不打断并入主流程。

### 2026-11-21 · 步进器「已完成」改称「已保存」，已保存步骤的收尾建议卡默认收成一行

用户在检索步（已合并保存进项目）的截图上反馈：上方步进器写着「已完成」，下方收尾卡片却还在列「下一步建议」，语义打架。拍板：① 流程步进器与步骤状态文案的 `done` 统一改称 **已保存**（表示本步产物已评审保存进项目，后续仍可补 PDF、退回补料或跟进更新，不再暗示彻底封口）；② 已保存步骤（`runStatus === "done"`）上的收尾导航卡默认收起成一行（左侧温和 **已保存** 徽标 + 过去时摘要、右侧主行动按钮与 **展开 N 项可选**），待评审态才默认展开，且已保存态兜底文案一律切换过去时（不再出现「可直接评审保存」「可先评审」）。

### 2026-11-21 · 多官方账号、用量卡多号展示筛选与满额无缝换号接力

用户询问用量页各家显示卡能否绑定不同账号，以及不同会话能否分别用不同官方账号并在额度用完时无缝换号继续，拍板完整落地设计方案（`docs/design-multi-official-accounts.md`）并扩展到全部可隔离的 CLI。取舍与规则：① **账号归连接页统一管理，用量卡映射展示**——放开 6 家原生目录隔离 Agent（Claude Code `CLAUDE_CONFIG_DIR`、Codex `CODEX_HOME`、Grok Build `GROK_HOME`、Kimi Code `KIMI_CODE_HOME` + `KIMI_SHARE_DIR`、Gemini CLI `GEMINI_CLI_HOME`、CodeBuddy `CODEBUDDY_CONFIG_DIR`）与 Antigravity CLI 多条 `BindingKind::Official`（`OfficialAccountRef` 区分本机 `Default`、隔离目录 `IsolatedDir` 与托管快照 `ManagedSnapshot`），老数据零迁移；Qwen OAuth 已停用、Cursor 写死 `~/.cursor`、OpenCode 无官方账号，均不开放多余官方多号入口；② **按 CLI 底层真实机制隔离**——6 家目录隔离 Agent 原生支持多会话真并发，均坚持凭据绝对只读不回写，同步扩展 `SessionRoots` 扫描与删除白名单、Codex 重置卡按行 ID 定向消费，并补齐 Grok Build（SuperGrok）与 Kimi Code 官方 OAuth 订阅额度卡（均只读不刷新）；Antigravity CLI 因写死全局单条系统钥匙串，不支持多官方号并发，改为 `0600` 本地凭证快照库（`official-accounts/agy-accounts.json`）+ 切号前必收回 + 副本刷新直查 `daily-cloudcode-pa`（仍只映射自家 Gemini 桶）+ 进程内单活并发防串号护栏（详见 `safety.md` 当日例外条）；③ **跨官方号无缝续聊统一走接力简报**——`relay_prepare` 增加显式 `allow_same_agent` 支持同厂跨官方号接力，避免跨目录或跨账号强接原 session 触发上游 400/403，对话内检测限额报错或用量卡 100% 时给出轻提示条，一键换同厂未满号重发上一句或挂接力待发；④ **用量卡维持收起态简洁滑动**，展开态在多账号时新增轻量本机筛选与排序偏好。细则 `docs/conventions/profiles.md`、`docs/conventions/safety.md`、`docs/design-multi-official-accounts.md`。

### 2026-11-20 · 上下文圆环悬停只写比例与用量

用户在四个方向里选了「只留占用比例和用量」。定下：悬停只两行；对话累计 token、经哪条连接、首轮说明、Codex 存图提醒都只在点开的上下文卡里；卡底说明一律短句（用户：这类说明保持简洁），累计与连接并一行，连接名等于 Agent 名时不写；卡正文 text-sm、卡底 text-micro（Mac 上 xs 与 micro 只差半像素，正文不升一档看不出小）；卡底左累计与连接、右压缩钮，说明整行在下；「离自动压缩还有」与「剩余」同数，不再写。细则 design-system.md「输入框三芯片」第三版段。

### 2026-11-20 · 评审验收后「给下一步留备注」去掉 AI 起草，改纯手写一步直达

用户评审完验收后反馈「带到下一步」展开区文案偏内部机制、动线断裂，并拍板去掉此处的 **AI 起草**。
理由：`ai_distill_review` 只读截断产物和审阅意见，拿不到人机对话里真正拍板的细节，容易产出空结果或冗余废话；下游本就会直接读取已验收产物，真要借助 AI 规划下一步应去下一步用「跟 AI 商量一下」。
定下：顶栏改称 **给下一步留备注**（展开态高亮可收起），只留简洁手写框，提供 **保存并去下一步**（`⌘/Ctrl+Enter`）与 **仅保存**；点顶栏 **去下一步** 时若框里有未保存内容，先可靠落盘再跳转（写入失败不静默丢稿）。

### 2026-11-20 · 模型芯片不挂「CLI 比核对过的新」小点

用户：聊天层模型芯片旁的黄点不要显示，点开能看见提示就行。定下：芯片上不再挂点，提醒只留在模型菜单底部「测试版」那一行（带点）与芯片悬停。细则 design-system.md「输入框三芯片」第三版段。

### 2026-11-20 · 侧栏对话可手动归步骤，研讨与接力随步骤走

用户要求：步骤里发起的研讨挂在那一步下面；商量任务书换一家接着做后不能从步骤里消失；能自己把对话拖到步骤下面。
定下：手动归步骤只写 Mesa 的 `session_meta.step_name`，不碰会话文件；工作区里的对话由工作区定、不给拖也不给移出；接力对话各段一起写，
代表段没有归属时接过前面几段的。拖动用 pointer 事件自实现（HTML5 拖放会被 Tauri 原生文件拖放拦掉）。细则 pipeline.md「接力与提炼接力」。

### 2026-11-20 · 项目默认也能预设思考强度与权限

用户要求顶部「项目默认」面板同专属绑定一样能设思考强度和默认权限。定下：预设按 Agent 存进 `projects.default_presets`，
只在最终启动的是这家时生效；专属绑定里留空的项（跟随默认 / 按默认）也按它补；权限只给写树三档，问 AI / 聊想法只吃思考强度；
开工权限排在步骤槽之后、本项目上次之前。细则 agent-binding.md「项目默认预设」。

### 2026-11-20 · 网页预览放开脚本：隔离代替消毒

用户在右栏点开 AI 做的 SVG 动画（脚本驱动），只看到第一帧，选「改规则：应用里也能播」，推翻 10-26「不放开 iframe 脚本」。
前提已核实：Tauri 2.11 的 IPC 脚本与调用密钥只注入主框架，不带密钥的调用直接丢弃。定下：预览页经专用协议 `mesa-html`
出自己的 CSP（不透明源沙箱、禁 fetch 联网、只放内联与 https 静态资源），HTML 预览消毒器撤掉；主窗口 `frame-src` 只放该协议；
以后不得给任何脚本开「注入所有框架」。细则 safety.md「本地 HTML 预览」。

### 2026-11-20 · 期刊指标表：拿来就用（后台自动同步 + 跨年自适应 + 多镜像）

用户明确要求期刊影响因子/分区指标表做到「拿来就用」，不要求用户自己注册第三方 API Key 或手工导表。
定下：继续坚持受版权保护的 JCR / 中科院分区 CSV **不随安装包分发**，但解除 `JCR2025` / `FQBJCR2025` 年份硬编码，
改为启动后后台静默下载与每 14 天按需自动更新（与 `model_registry::spawn_auto_refresh` 同口径），远端按可选指针
`sources.json` → jsDelivr 文件列表 API → Gitee / GitHub Contents API 自动发现最新年份文件，下载走多镜像
（jsDelivr / Fastly / Gitee / GitHub raw）并挂载出网代理、落盘前校验有效期刊数，完成后广播 `journal-metrics-updated`
自动刷新前端徽章；同时补本地 CSV 导入命令作断网/自备表兜底。细则见 `docs/conventions/pipeline.md`「期刊指标徽章」。

### 2026-11-19 · 双语对照：打开文献就在后台翻全文

用户试用双语后定：「应该点开双语就全文已经翻译好了」。由此取代同日条里「自动只翻当前页往后三页、整篇由人点翻译全文」：沉浸阅读区一打开 PDF 就在后台按段翻全文（双语关着也翻，只是不画译文栏），点开双语时从当前页往后先补、再回头；「翻译全文」按钮撤掉。花的是翻译配置的额度，同一段只翻一次、翻好的存进项目，重开不再花。抽查核对档、没有翻译配置时不翻。同日用户又定「参考文献不用翻译」：参考文献起往后、以及作者单位 / 通讯作者 / 期刊页眉 / 版权这类题录都不翻不列；跨页断开的段并成一段翻。细则 terminal.md「双语对照」。

### 2026-11-19 · 读文献的翻译改成「双语对照」为主，浮窗只管划词

用户看了 NeoRead 的阅读器后要「最合适、使用体验最好的翻译方式，不管我之前的排版」，并同意推荐方案：精读时原文与译文按段并排、两边同步滚，后台提前翻、点开就有，同一段只翻一次。由此推翻 2026-11-06「翻译只留浮窗」：PDF 工具条加「双语」开关，右边一条按段对齐的译文栏；划词 / ⌘+点段落的浮窗保留。用户定：自动只翻当前页往后三页，整篇由人点「翻译全文」（不像 NeoRead 那样 50 页以内一打开就整篇翻）。界面词叫「双语 / 双语对照 / 译文栏」，与看图的「对照窗」、文件页「对照」分开。切段先用内容流顺序 + 栏位规则，不上版面模型；译文按段落哈希存进项目 `.ccode/reader-translations/`（不进 git），重开不丢。细则 terminal.md「双语对照」。

### 2026-11-18 · 项目体检：老项目、乱操作都要有出口（根治）

同日修完「主文件夹改动」死结后，用户要求在自己的老项目上把每一步的退回修改、执行、审阅和用户可能的各种操作、卡点都过一遍：「不可能等用户去发现，用户总会有奇怪的操作，尤其是 git、工作树、工作区；以后继续优化项目，总会有旧项目旧模板，这个问题要根治」。用户再拍板：0.2.1 不单发，根治做完一起发；在 Mesa 外手动合并过的步骤，人确认后如实补记。定三件：①**项目体检**——一个后端入口按入口（开一轮 / 恢复 / 评审 / 保存 / 归档）列出主文件夹与工作副本的全部异常，不丢东西的直接处理、要人点的给一键处理（点前说后果）、要人看内容的给去处；前端各入口统一过 `doctorGate`；②**项目结构版本**——档案卡 `layout` 与有序升级表，改结构必加一级与老项目样本；③**乱操作场景测试**——不变式「每个拦截都有出口」由 25 种乱操作 × 4 个入口的测试守着，新发现的乱操作先写进测试再补体检。干跑撞出「复制了整个项目文件夹，副本的保存指回原项目」，主文件夹定位改为优先工作区记下的文件夹。否决：入口各自继续打补丁；把模板内容（步骤说明、验收条件）纳入自动升级（仍走 Mesa 提出、人勾了才换）；取消跟踪老项目里已进历史的台账。HER 综述拷贝整条流程干跑通过。设计稿 `docs/design-project-doctor.md`，细则 pipeline.md「项目体检与老项目升级」。

### 2026-11-18 · 保存进项目：老项目兼容，用户乱操作 git 也能走下去

用户转来打包版用户的截图：第一步评审顶上一直报「主文件夹里还有没保存的改动」，点开提交面板却说没有改动，保存不进项目；精读那步又出现，随后「卡在提交中」。实查是后端读 `git status` 时把首行状态码前的空格 trim 掉、路径错一位，老项目里已被跟踪的 Mesa 台账与笔记全被当成「你的改动」，而前端照规则把它们滤掉；用户贴来的 status 证实主文件夹只剩台账与笔记。用户拍板：修掉这些，并把**旧项目兼容、用户不懂 git 乱操作、步骤出错**这一系列一起完善后再发版。定：豁免清单前后端共读一份样例；合并前主文件夹被豁免的改动与这一步重叠时 Mesa 先替人存进历史再三向合并；残留锁文件、没做完的 git 操作、不在主分支三种状态由评审页给一键处理（人点了才做）；提交链限时并说清卡在哪；老科研项目开工 / 评审时补齐 `.gitignore` 里 Mesa 自有的忽略行（只追加、不取消跟踪）。这一条推翻 10-26「存量迁移不重建」在 `.gitignore` 上的适用——已有打包版用户。真实项目拷贝（HER 综述）干跑通过。否决：取消跟踪老项目里已进历史的 Mesa 台账（`git rm --cached` 会和在途工作区分支互相删改，收益只是少显示几行）。待拍板：在 Mesa 外手动合并过的步骤仍按「没有验收凭证不补记」拒绝。细则 pipeline.md「合并闸门台账豁免」补充段。

### 2026-11-18 · 接第三方 API 只换渠道与模型，其余照 CLI 官方默认（Mesa 内外一致）

用户反馈同一中转同一模型（Codex · gpt-6.2-sol）画「鹈鹕骑自行车」，在 Mesa 里粗糙、cc-switch 配的 Codex 客户端正常，问 Mesa 是不是改了很多不必要的设置。核对会话首行与假网关实发请求：Mesa 写的 Codex 模型清单对所有中转模型套了上一代 GPT 的长提示词与 verbosity=low，认不出的模型还多带计划工具说明并因此打开计划工具；OpenCode 查不到的模型写死一次输出 8192（官方默认 32000）。用户拍板：**不论在 Mesa 里启动还是「设为全局」后在外部用，只换渠道（地址、密钥）与模型，其余照 CLI 官方默认**；中转接不住必须关的（Codex 的 Responses Lite、hosted 搜索、ChatGPT 专属插件 / 服务档、freeform apply_patch；Claude 对非自家模型的 `ENABLE_TOOL_SEARCH=false` 防弱模型搜内置工具卡死）才动。同日二次复核后用户再拍板撤掉 10-21 对非 Claude 模型注入的 `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`（旧版设为全局写过的下次自动撤），并规定 Codex 与 Claude 自家模型的上下文窗口只在权威层（用户手动覆盖或网关自己报值）有值时才改，不让随包公共能力库估值盖掉官方窗口和压缩点。由此：Codex 官方认得的模型名用本机 Codex 自带官方条目（关 Lite 与升级提示，无头运行同带模型清单）；认不出的通用模板去掉 verbosity、提示词取 Codex 实发版本（探针失败退回会话首行不进缓存）；OpenCode 确知窗口才写 limit。改写 10-21「计划工具随提示词打开」的前提与「非 Claude 模型开待办工具」。细则 profiles.md §6.2 / §6.4 与「声明层与估值层分家」条；AGENTS.md 硬约束一行。未做：从 ChatGPT 官方接口拉最新条目（cc-switch 做法），待用户试用后再定。

### 2026-11-16 · 科研步骤卡减字：没轮到的事只留一行

用户反馈科研模板每个步骤的界面文字多、显得用起来复杂，看过前后对比页后同意按推荐改，并要求一眼看过去好看。实测字数本身不多，复杂感来自还没轮到的事提前摊开、同一句话每步重复、长说明直接铺在行上。定：步骤卡只回答「现在该做什么」——没开工时 AI 做完才轮到人的事项收成一行件数，长说明收进「怎么做」，常驻句和首次气泡压短；步进器、竖排节点、右缘唯一主动作与工具行不动。同日用户再拍板：工具行商量组只留一个入口，按钮「TASK.md」改叫「任务书」，任务书、方案研讨、导入 Word 批注、文件版本收进行末「⋯」，回头组行上只留退回 / 补文献与警示色待办（改写 11-12「三行分组」第二、三行）。暂不改：人工事项标题与模板说明原文（存量项目各自存了一份，改模板不生效）。细则 step-panel.md「已定论」同日条。

### 2026-11-16 · 仓库首页收拾：入口 HTML 挪进源码目录，提交信息统一格式

用户看 GitHub 仓库首页觉得文件列表「不专业」：根目录摆着桌宠、文件查看窗的 HTML 入口，旧图标源文件 `icon/`、构建顺带生成的 `vite.config.d.ts`，每个目录旁露出的最后一条提交格式五花八门（`feat:` / `feat：` / `新增：` / 英文整句）。用户拍板四项都收：`pet.html`、`file-viewer.html` 挪成 `src/pet/index.html`、`src/file-viewer/index.html`（根目录只留主窗口 `index.html`，Rust 建窗路径同步改）；删 `icon/` 与 `vite.config.d.ts`（后者进 .gitignore）；提交信息第一行统一 `类型(范围): 中文说明`，细则写进 AGENTS.md「git 提交」①。`.ccode/project.toml`（Mesa 自己的档案卡，按设计进 Git）与 `.vscode/extensions.json` 保留。已推送的旧提交不改写。

### 2026-11-16 · 对话管理列表与 Agent 分工的 Agent 标记用官方图标，不用品牌色 M / 胶囊

用户问品牌色胶囊和标题前品牌色 M 哪种好，同意改成第三种。定：标题行开头只放运行状态（等宽空位，标题对齐），第二行 agent 名前放官方小图标、名字灰字；否决标题前品牌色 M（Mesa 自己的标志代指别家、只靠颜色分）与品牌色胶囊（满屏同一家时抢标题）。同日用户追问 Agent 分工卡片，一并换（`ProjectAgentsView` 卡片与选 Agent 列）；随后用量分布、技能、MCP 也换；聊天模型芯片与菜单起初保留，用户再问意见后同日拍板也换（芯片不写 Agent 名，M 只靠颜色最难认）——**品牌色 M 不再用来标 Agent**，思考档小 M（`EffortMark`）保留。规则见 design-system.md「Agent 标记」。细则 design-system.md「列表行」。

### 2026-11-15 · 「目标」与「＋ 新对话」同屏时首次弹对比气泡

用户点名要：项目页「目标」和右上角「＋ 新对话」都能让 AI 干活，不说清容易用反。定：两者同屏可见时（无流程科研、工作项目，以及展开「流程之外」的科研流程项目）首次自动弹一次对比气泡（coach-tips `goalVsChat`），说清「＋ 新对话」是临时提问 / 小改、直接改项目文件夹，「目标」是在独立副本里做、验收通过才写回；关掉后标题旁留 `ⓘ` 随时再看。例外于气泡规矩「不首次即弹」「一次打开只出一条」。细则 design-system.md 一次性提醒气泡「第八条」。

### 2026-11-16 · 英文综述全流程商量继承、补文献自动跟进链与前三步执行卡点收口

用户要求全面审查英文综述全流程（与 AI 商量、跨步衔接、补文献、回退与反复修改）及前三步（文献筛选、文献精读、综述大纲）的真实执行卡点，审阅四类诊断清单后拍板「按你推荐 修复所有问题」。定：① **商量草稿动态刷新与跨步继承**：桩草稿扩展认 `## 本步补充要求` 与 `## 待拍板`，非桩全文草稿在预览和开工时经 `syncDynamicTaskSections` 自动刷新项目规则、文献来源、项目知识、脚本路径与上一步提货单（不覆盖用户手改的本步说明），并把前面步骤草稿里的「已定方向」汇总注入 `## 上游已定方向`；商量开场允许在用户推翻已有全局设定时同步更新 `.ccode/project.toml` 的 `settings`，`pickDiscussResume` 严格过滤 `workspace` 非空的工作树执行会话，开工后的 `TASK.md` 弹窗显式提示改动下次重开生效；② **进行中发起补文献纳入自动跟进链**：大纲第 6 问（尚未首次保存进项目）发起「补文献…」时，将发起步自身纳入 `接着自动跟进` 并在链轮到它时放行未保存工作副本直接并入新笔记接着重看，闭合「大纲发单 → 检索 → 精读 → 回到大纲」全链路；③ **前三步指令对齐与脚本确定性**：检索步 `lit_records.py write` 在 `included.json` 持久化确定性 `bibKey`（消除精读并行分路速读表与引文库键名漂移），移除精读对 `included.md` 的矛盾验收门与大纲的实证假设门，要求大纲第 5 问先落暂定拟引用再算第 6 问覆盖检查、且 `outline-check` 对无全文 PDF 的「补读」建议标待你判断；同步收口待获取追加 RIS 过滤、Zotero 笔记产物阶段归属、旧项目 `outline.md` 初稿分路回退与 `extract_figure.py` / `figure_sources.py` 可移植相对路径及花括号转义。细则 `docs/conventions/pipeline.md`「综述回路」。

### 2026-11-16 · 统一三类项目的项目设置四段结构，将「项目说明」收敛为背景自动附带开关

用户审查科研、编程、工作三类项目的「项目设置」并询问「项目说明有必要吗、这类设置该如何优化」，审阅盘点方案后拍板执行。定：① **取消「项目说明」自定义模板编辑器（`SessionTemplateEditor` / `session-template-blocks.ts`），收敛为「新对话附带项目背景」单开关 + 全文预览**——「规则 + 长期知识 + 项目说明自定义模板」三处填给 AI 的话造成严重职责重叠，且自定义首行会破坏 `PROJECT_PACK_HEAD` 聊天折叠识别；保留自动拼装背景的机制与关闭开关（盘上旧 `custom` 模板读取仍兼容渲染并提示一键升级自动）；② **三种工作方式统一四段式抽屉（`ProjectSettingsDrawer`）**：`基本信息`（三方式均具备抽屉内就地重命名、就地编辑课题主题 / 项目简介、复制路径 + 打开文件夹、`set_work_mode` 切换科研/编程/工作）→ `AI 规则与项目记忆`（规则待填项拆成独立输入框并隐藏保留 `科研工具/` 机器键、自动识别仓库根 `AGENTS.md` / `CLAUDE.md` 提供一键预览；项目长期知识在人工直接新增时依据改为选填、修订与作废仍必填，且仅科研项目展示「提升到研究档案」；移除编程项目里实际不生效的项目技能池）→ `模式专属`（有流程与无流程科研统一展示「研究流程」（补齐「编辑步骤」直达）与可直接切换文献来源的「文献与数据」）→ `记录与管理`（只读验收账本与研究记录从规则卡拆出沉底，并补「从 Mesa 移除」）；③ **项目页头新增直达 `⚙` 按钮，且在「文件 / 定时任务 / Agent 分工」页签打开设置就地滑出、不再强切回任务页签**。

### 2026-11-16 · 外部桌面软件优先深挖官方原生接口一步闭环，禁止拿操作说明替代自动衔接

用户在 HER 催化综述实走「同步到文献库 / Word 更新引文」时，连续遇到 `papers/endnote-library.xml` 藏在项目子目录难找、EndNote 手动 `File → Import` 默认停在 `PDF File or Folder` 导致选 XML 点导入无反应、macOS 26+ 搭配 Mac App Store 沙盒版 Word 触发 Zotero `Zotero.scpt` 误报 Rosetta、以及催化晶面记号 `{110}`/`{001}` 触发 CWYW 临时引文匹配框等断层，追问为何一开始未直接接入一键导入并拍板将此立为设计规矩。定：① **区分「禁界面模拟点击」与「调官方原生接口」**：严禁键鼠模拟点击和无人值守操控 Word CWYW / Zotero 文档插件改写用户正打开的稿件，但对接外部桌面软件前必须先拆查其安装包自带的官方可编程接口（如 macOS `.sdef` AppleScript 字典、CLI 参数、本地只读 SQLite/索引）把导库、建群组、重绑记录号等确定性步骤在后台一步闭环，禁止图省事写长段文字让人找深层文件或手改隐蔽选项；确需人工点外部弹窗的回退路径（如 Windows 导 EndNote XML），必须真机走完默认目录与默认选项（文件置顶放入系统「下载/`<课题名>-EndNote导入.xml`」配一键定位与 `EndNote generated XML` 提示）；② **真上下标富文本入库与按需分流**：同步同时生成保留 `<style face="subscript|superscript">` 的 XML 与纯文本 RIS（单篇精读外自动以 `notes/skim.md` 速读表补齐子笔记/研究笔记），macOS 已开或已选 `.enl` 库时经 EndNote 原生 `import`（RSXML）直接把条目、PDF 链接与研究笔记一键导进库并建同名群组，无上下标课题回退直走 `.ris` 一键关联；③ **未手改域稿自动重绑与学术花括号防呆**：`output/endnote.docx` 与 `output/zotero.docx` 在未经字处理软件保存改写前，选库、重导库或点「Word 打开」时自动按最新记录号重绑（`zotero.docx` 未唯一匹配时内嵌完整 CSL 题录防清空）；正文含 `{110}` 等学术花括号时保持 ASCII 原文不篡改，在报告与打开按钮行内提示点「全部忽略」。细则 `AGENTS.md`、`docs/conventions/pipeline.md`「科研外部工具与交付合同」。

### 2026-11-15 · 飞书通道交互闭环、原地卡片流转、引用回复与睡眠重连优化

用户询问飞书接入有哪些可完善的体验点，审阅九项改进建议后拍板「按你推荐全部优化」（严守 `assistant-ops.ts` 手机只做 auto / tap 两档、确认命令与评审采纳仍回桌面的安全边界）。定：① 全量卡片启用 `update_multi: true` 并接入 `PATCH /open-apis/im/v1/messages/:message_id`（`feishu_update_card`，校验 `is_safe_message_id`）——提问先发 `thinkingCard` 实时流式展示查看进度与排队位置、答完原地替换为 `answerCard`（消除「收到…稍等」刷屏），所有操作按钮点击后原地置为已完成态防重按；② 补齐非流程步骤会话在手机上的回复闭环（消除 `回第 ? 步`），支持飞书左滑引用回复卡片（`parent_id` 对位投递）、卡片「写一句回它 / 写一句自定回答」免前缀直回与 `回：…` 简写，人工请求展示超过 4 个的全部选项并支持答完顺手「同时记进项目知识」，后端兼容 `post` 富文本并剥除 `@_user_N`；③ 新增 `进展 / 状态` 零 Token 秒回项目快照卡与 `项目` 按钮切换卡，主动推送补齐科研步骤与非派活目标的待评审 / 出错里程碑通知（复用 `petItemsFromBrief` 单一真源，首次建基线不倒旧账，支持一键「先让项目助手看一遍」只读预审）并由 `echoTick / helpTick` 事件驱动秒级快推，新增 `notify_milestones` 与 `quiet_night`（23:00–08:00 免打扰，联动桌宠 `PET_DND_KEY`）；④ 首次配置补齐一键复制最小权限 JSON、配对倒计时与复制口令、`feishu_send_test_card` 收发与回调闭环自检，长连接改用 `2s → 5s → 15s` 阶梯快重连、`45s` 心跳上限、合盖唤醒 / 网络恢复自动重连及 6 秒 `feishu_ack_inbound` 前端未就绪看门狗。细则 safety.md「飞书通道」。

### 2026-11-15 · 订阅余量官方卡只展示各平台自家订阅，收起态维持纯滑动无额外按钮

用户审视用量页「订阅余量」后要求：① 各官方卡仅展示自家订阅额度（否决在 Antigravity 卡内并排展示 `Claude / GPT` 第三方模型桶）；② 补回未退出的 GPT（Codex）官方订阅余量；③ 去掉卡头的 `‹ 1/N ›` 切换按钮与「去连接页」按钮（维持 2026-10-31 收起态不放切换按钮、仅左右滑动切换的简洁卡头，避免挤断平台胶囊）。定：`official_quota.rs` 中 Antigravity 仅映射 `gemini-*` 自身额度桶（统一归入 `5 小时` / `本周` / `Argon 本周`，过滤 `3p-*`）；Codex 在 `{CODEX_HOME|~/.codex}/auth.json` 不在盘时只读回落 `~/.cc-switch/codex-login-stash.json` 的 `logins[last]`（用户真登出时 `last` 为空不复活，切第三方暂存时正常显示 GPT 余量）；Claude 官方令牌因后台续期 `invalid_grant` 被清空但未手动登出时保留 `Claude · Pro/Max` 行并文字说明原因，卡头不额外加「去连接页」或收起态箭头切换钮。细则 safety.md「官方账号余量」。

### 2026-11-15 · 侧栏会话行左列统一顶格拉齐，接力 / 研讨 / 分支工作树 / 精读微标归入行尾

用户审视侧栏接力会话后指出行首双色圆点破坏对齐且在深灰选中底上露出黑圈，拍板将侧栏会话身份微标统一收进行尾静默位，并同步补齐编程分支工作树、科研 PDF 沉浸精读与研讨行的同款呈现（推翻 2026-11-11「研讨人形图标放在标题前」）：① 课题下除带步骤号的折叠组头外，研讨行与所有对话标题统一在 `pl-2` 左缘顶格对齐；② 接力会话行尾采用 `10px` 官方 `AgentIcon` 无箭头紧凑叠放簇，前序 Agent 经径向透明遮罩（`mask-image`）镂空衬后、当前接手置前，在毛玻璃与任意深浅选中底上均直接透底不露黑圈；③ 非主仓 Git 工作树对话（`workspace` 非空且非流程步骤）行尾显示 `GitBranch` + 等宽分支短名，PDF 沉浸精读对话行尾显示 `BookOpen` 书本标（悬停提示论文文件名），研讨行尾显示 `Users` 人形标；对话行静默微标在悬停时统一原地让位给 `⋯` 菜单。细则 design-system.md 侧栏条。

### 2026-11-15 · 状态通过绿统一对齐「✓ 已存」低饱和柔和绿

用户指定界面中的状态绿色（如网关库「● 正常」胶囊与页脚「N 正常」、连接「● 全局」与通过状态等）改用待获取清单「✓ 已存」的低饱和柔和绿（`--color-done`），视觉更柔和不刺眼。定：深色主题 `--color-ok-text` 直接取各主题自身的 `var(--color-done)`，`--color-ok` 取 `color-mix(in srgb, var(--color-done) 14%, var(--color-canvas))`（随主题画布柔和融底，彻底淘汰高饱和亮薄荷绿 `#4cc38a` 与死黑墨绿底 `#10331f`）；浅色主题同步收敛为同色相柔和鼠尾草绿 `#e2efe9 / #286e53`（对比度 5.21:1 满足 AA）。细则 design-system.md「状态语义色分深浅两套」。

### 2026-11-15 · 项目六个核心子页界面层次优化与 Agent 分工顶部默认聚光灯卡

用户要求全面优化项目详情下的六个核心工作面（科研任务步骤及本步文件清单、编程任务、目标、定时任务、文件、Agent 分工），审阅对照稿（`docs/design-project-ui-optimization-mockup.html`）后拍板执行，并在执行中明确指定 `Agent 分工` 仅将顶部「本项目用哪家 Agent」升级为聚光灯卡、下方的专属绑定与步骤等区块保留既有两列卡片形式。定：① 项目页签栏改为无横贯底线的分段胶囊条；科研步骤上方提示收进 `.ccode-well` 通知条，内嵌 `本步文件` 将 `.pdf` / `.docx` 等成稿置顶并标注标准产物角色、按需折叠核验报告；② 编程任务合并 `⑂ <基准> →` 开工栏与两层工作树卡片；目标卡片按状态补齐胶囊与内嵌详情抽屉；定时任务顶部独立后台收为单行开关状态栏、巡检行升级为带胶囊的内嵌子卡；文件页补齐显式 `新建（+）` 菜单与宽屏常驻右栏占位；③ `Agent 分工` 顶部「本项目用哪家 Agent」由多卡两列名册收敛为单张默认聚光灯卡（主行突出当前默认 CLI、`★ 项目默认`、`连接 / 模型` 与右侧 `换默认模型`、`连接页 ↗`，其余可用 CLI 收进卡底 `切换默认到：` 胶囊排），下方专属绑定、定时任务、目标与科研步骤维持原两列 `SlotCard` 不动。细则 design-system.md「项目 Agents 默认聚光灯卡与下方两列槽位」。

### 2026-11-15 · 聊天层 M▁ 品牌标识五态物理编舞与正在执行步骤动作合一

用户提出聊天层品牌标识在「思考中、写文件」等状态下的显示需要更有设计感，审阅对比稿（`docs/design-chat-brand-status-mockup.html`）后拍板按推荐方向 A（光标编舞 + 动作合一）执行。定：① 提炼共享字标 `MesaStatusMark`，摒弃旋转圆圈或花哨特效，只用 `M` 与基线琥珀光标演绎五种物理直觉动作——`thinking` 柔光正弦呼吸、`read` 微暗导轨往返扫描、`write` 三拍离散打字步进、`cmd` 终端双节拍脉冲、`steady` 等你确认满格实心琥珀锁定；② 消除原先「工具落盘后上面一行闪字、下面孤零零空挂一个无字 `M▁`」的上下割裂：工具已落盘进 `ConversationView` 且正在执行（或等你确认）时，`M▁` 直接接管该顶层步骤行的图标位领衔主演（`suppressLiveMark` 保证全屏恒最多一处 `M▁`），底部不再空挂重复行；③ 旁路与思考状态行（`MesaStatusLead` + `chatStatusParts`）按杂志级排版拆分为动词、等宽文件名虚下划线、命令 8% 微胶囊、`·` 思考摘要与 `+N −M` 增删行数，状态切换采用 190ms 纵轴翻牌过渡。细则 design-system.md「生成中那一行」。

### 2026-11-15 · 项目 Agent 分工专属绑定分层筛选面板与思考档位 / 权限预设

用户指出项目 `Agent 分工` 的专属绑定单列「连接×模型」展开太长，要求借鉴聊天层的筛选结构，并支持在专属绑定里提前设好每个配置的权限和思考档位；审阅设计对照稿（`docs/design-agent-binding-picker-mockup.html`）后拍板按推荐方案 A 执行。定：① `projects.task_bindings` 槽对象扩为 `{profile, model?, effort?, permissionTier?}`，后端按槽职责校验（`assistant` 忽略 `effort`；`chat` / `reader` 接四档权限，`step:*` 接写树三档，`discuss` / `assistant` 只读槽忽略权限预设）；② 专属绑定与科研步骤卡片改用 `SlotBindingPopover` 分层面板（顶部「跟随项目默认」→ 两列品牌标 Agent 筛选 → 多连接胶囊 → 可搜模型列表 → 底部按 `combo_surface` 动态挂载琥珀 `M▁` 思考强度标尺与按槽位匹配的权限预设，选「完全访问」须过 `confirmPermissionChoice` 二次确认），卡片第二行以 `.ccode-preset-chip` 回显已设档位，名册与定时任务仍走轻量 `ProfileMenu`；③ 预设值端到端接入 `chat`（`openProjectChat` 及输入栏起步态）、`reader`（沉浸阅读自动拉起）、`discuss`（`AskAiModal` 与直接拉起的 `effort`）与 `step:*`（`KickoffConfirmDialog` 预选及「存为本步骤默认」写回、不经弹层的自动继续/派活/跟进 `buildWorkspaceTerminalRequest`）。细则 agent-binding.md。

### 2026-11-15 · 工作台卡片层次、任务两区对齐与右栏定时任务降噪

用户审阅工作台对比稿（`docs/design-workbench-v2-mockup.html`）后拍板执行：① 拍板队列、项目分组、定时任务及空态卡片从偏灰的气泡底色统一回归全站 `.ccode-well` 内容卡片层次，项目分组左侧仅在出错 / 等人处理 / 正在跑时亮起 `2.5px` 语义微锚线（`data-signal`），卡点聚拢为内嵌式提醒条，「其他 N 个项目没有进行中的事」升级为可点击项目轻胶囊；② 项目任务行改为左（图标 + 名称 + 在跑 Agent 轻标）右（状态短语 + 光标 + 待拍板 + 等宽时间）两区对齐，消除长短标题造成的视线折返，组尾记目标入口平时轻隐、悬停显露；③ 修正 340px 右栏下定时任务把操作按钮折到第三行的问题，闲置行的常规「现在跑」改为悬停 / 聚焦显露（停止 / 重跑 / 重新打开 / 去拍板常显）。细则 codex-style-ui.md §5。

### 2026-11-15 · 全局外壳与新对话面板细节打磨（顶栏帮助书册胶囊、项目头同名去重、滚动柔边与模型切换面板）

用户审阅全局 UI 对照稿后拍板执行，并点名两处精修：① 顶栏帮助不用裸问号挂在最右，改为书册图标 +「帮助」轻胶囊置于右组最左（命令面板左侧），中间为「搜索或跳转… ⌘K」胶囊，最右以琥珀光标「待处理 N」收尾；② 顺手打磨新对话面板与模型菜单二级「换 Agent / 配置」（加宽至 `21.5rem` 防 `Antigravity CLI` 截断、两列十家补品牌色 `M` 装饰标并去掉已装项冗余原生 `title` 气泡、配置行右补默认模型或 `CLI 登录`、空态「接着做」项目芯片与起手提示词视觉分层）；③ 项目详情头在课题主题与项目同名时折叠为「补充课题说明」，页签底线加 14px 滚动顶边渐隐遮罩，`Agent 分工` 专属绑定与步骤卡取消多卡 `bg-seg-sel` 明暗棋盘格、改用「已指定」轻胶囊。细则 codex-style-ui.md §3.1、open-source.md。

### 2026-11-14 · 移除「创建示例课题」入口与演示生成链路

用户拍板移除「创建示例课题」。定：侧栏「新项目」菜单（`project-add.ts`）、工作台空态、项目页空态及全屏上手向导第三屏均移除「创建示例课题」，收敛为「新建项目…」与「添加已有文件夹…」两条路径；同步移除后端 `projects::create_demo_project`、`pipeline-review.json` 导出脚本与同步测试，仅保留 `StepSpec.seed_complete` 反序列化兼容本机已注册的存量项目。细则 pipeline.md、codex-style-ui.md §3.2。

### 2026-11-14 · 逐条决定审查意见：右侧文件栏笔记本常驻停靠、独立文件窗口与精确按行定位

用户在走英文综述定稿步「逐条决定审查报告」时提出三点体验问题：① 在右侧列出涉及文件以便对照看意见；② 笔记本屏幕没那么宽时始终退成压暗抽屉、一点左侧意见文件就没了，并询问能否在新窗口打开文件；③ 含多张本地图的文稿点击行号定位不准。定：① 步骤卡保留 `对照文件` 与 `新窗口打开` 两个短入口，右侧文件栏（`ProjectFilePaneHost`）与独立文件窗口（`file-viewer`，`file_window.rs` + `file-viewer.html`，最小内尺寸 480×360 支持半屏贴靠）左侧共用可收起的 `FileSelectionTree` 目录树；右侧文件栏头与「文件」页签同步提供 `新窗口`，跨窗口未保存草稿经 `file-draft-handoff` 5 秒交接，且独立窗口开着期间 `showProjectFile` 直接同步并聚焦该窗口；② 右侧文件栏停靠阈值与项目助手解耦（`dockedFilePaneWidth`：主区保底 520 px、侧栏按剩余宽度收窄至 360 px），使窗口 ≥ 1100 px 的 13/14 寸笔记本默认常驻并排停靠，不压暗、点左侧意见不关栏；③ Markdown 阅读态定位直控滚动容器，对表格行、多行列表子项（`itemLines`）常驻 `.md-target` 浅底高亮，在本地图片异步解码撑高正文期间（2.5 秒内 `ResizeObserver` + `load` 捕获，人滚轮立即让位）持续稳住目标位置，并在预览工具条给出 `第 N 行` 按钮一键切源码精确核对。细则 codex-style-ui.md §6.4。

### 2026-11-14 · Kimi Code 与 Grok Build 升入研讨「能看项目」，修复 Antigravity CLI 研讨「只看材料」

用户查看研讨成员选择菜单后询问还有哪几家可升为「能看项目」，听完实测边界后拍板「1 和 3 加 agy 修复」。定：① `INSPECT_AGENTS`（研讨与项目助手只读查看共用 `ai::ai_inspect_readonly`）扩为 `claude-code`、`codex`、`kimi`、`grok`——Kimi 2.x 经 0600 临时 `--agent-file` 白名单锁定 `Read / Glob / Grep / ReadMediaFile`（关子代理并天然排除用户 MCP），Grok 1.0.77 用 `--permission-mode dontAsk --sandbox read-only --disable-web-search --no-subagents --tools read_file,list_dir,grep --deny use_tool`（不传 `--add-dir` 防 1.0.77 拒建会话，`read-only` 下 `read_file` 原生可读工作副本与附图）；② `agy` 因无进程级只读工具锁保持「只看材料」，修复 `ai_prompt_impl_full` 此前一刀切拒掉 `agy` 导致研讨只看材料与项目助手只看记录报错的问题（对显式指定连接或 `consult / project-assistant` 放行，未指定连接的后台起名/翻译自动回落仍跳过 `agy`）；③ 落盘 CLI（`kimi`、`grok`、`agy`）按会话 id 标 `internal` + `set_session_profile`，单次花费回传界面展示而不写 `record_ephemeral_usage` 防双计。细则 pipeline.md「研讨」、matrix §6/§9/§9b。

### 2026-11-14 · Antigravity CLI 升为一等支持并补齐聊天层与外部会话链路

用户要求「将 antigravity 也作为一等优化」，并指出聊天层流式显示异常与外部 Antigravity CLI 对话在 Mesa 内不显示。定：① `agy` 升为一等支持（`TIER1_AGENTS` 扩为 `claude-code`、`codex`、`kimi`、`agy`），接入跨厂商复核与定时任务分轮无头续跑（`-p ... --output-format stream-json` + `--conversation <id>` 锁原会话，只收 `result.response` / `agent_response` 增量，不误吃用户提示词）；进程级只读场景（研讨、项目助手只读查看）仍按能力表单独拦截；② 聊天层与一等 CLI 对齐：`program-status` 旁路只报状态不推正文，开放 xterm 实时流式预览与盲文转圈思考块提取（过滤 `⎿` 工具回显与 `└ Tip:`），补齐 `agy` PascalCase 工具卡片 / 差异对比 / 命令摘要 / 退出码状态、审批菜单按键提示剥离与回复中排队提示；③ 实测 `agy` 1.5.8 TUI `/model` 会写回全局 `settings.json` 且无 `/effort` 斜杠命令，运行中换模型与思考档统一走重开接回（`SWITCH_PERSISTS.agy` + `effort_levels: None`），保护全局配置零污染；④ 外部对话发现补齐 `conversation_summaries.db` 的 `conversations_fts` 纯文字会话解析（运行中生成 `transcript*.jsonl` 后无缝升级）及 `cc-switch` 等 `--gemini_dir` 隔离根目录扫描与续聊自动带目录。细则 AGENTS.md「CLI 支持分级」、`docs/design-agy-integration.md`、matrix §9b。

### 2026-11-14 · 接入第十家 Agent：Antigravity CLI（agy）

用户拍板接入 Antigravity CLI 作为第十家 Agent（内部 id `agy`，展示名 `Antigravity CLI`，归维护级），方案见 `docs/design-agy-integration.md`。定：① 中转 / API 连接不改用户的 `~/.gemini/antigravity-cli/settings.json`、也不往 shell 配置写包装函数，每次启动在 `<config_root>/agy-settings/` 生成 0600 会话级设置文件（原样合并用户非 `mesa/` 自定义模型，注册 `mesa/<模型>`），经 `--settings` + `--model mesa/<模型>` 与 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL` 注入；② 会话与用量只读解析 `brain/<id>/.system_generated/logs/transcript_full.jsonl`（回落 `transcript.jsonl`），工作目录只读查 `conversation_summaries.db` 且限定 `app_data_dir = 'antigravity-cli'`（排除桌面版对话与子 Agent），不解析 protobuf，暂不支持会话包导出；③ `agy` 只从环境变量读端点与密钥，「设为全局默认」仅支持官方 Google 账号（撤 `mesa/*` 条目与 `modelProvider: "gemini"`，保 JSONC 注释），API / 中转连接置灰并写明原因；④ MCP、技能、hooks 均写 `~/.gemini/config/`（MCP 远程用 `serverUrl`、拒写 SSE；技能不写 `~/.gemini/skills/` 以免与 Gemini CLI 互串；聊天层取数用 OSC 7501 程序状态加可选 `mesa-attention` hooks）；⑤ plan 模式仅靠提示词约束、无进程级只读保证，研讨、项目助手只读查看等进程级只读场景暂不纳入 `agy`。细则 matrix §9b、profiles.md §12、safety.md。

### 2026-11-14 · 后台分轮跟进的人工请求须显式确认才续跑

审查指出：后台分轮跟进（`waiting`）在人工请求弹层点选选项即写 `已答：…`，若直接触发续跑会在用户改答案或答多题最后一题的瞬间抢跑拉起下一轮；且未作答时弹层出现「去终端回答」会在 `watch-isolation` 隔离目录拉起交互终端。用户拍板按推荐收口：后台跟进与交互对话统一口径——卡片点选只落盘草稿回答，须把待答条目答齐并点「交给 Agent 继续」（或经调度台 / 飞书 / 桌宠提交）写入投递确认后，调度器才续跑下一轮；改写回答即撤掉确认；后台来源不提供「去终端回答」。细则 pipeline.md「分轮跟进与独立后台」。

### 2026-11-14 · 综述放开基于已核验抽取表的跨文献数据重绘综合图

用户跑完 HER 英文综述全流程指出：原先规则防虚构数据只强调从单篇 PDF 裁子图拼板（`拼`）或无数字机理图（`自绘`），整篇综述 14 张图里 12 张成了别人论文截图拼盘，缺少高水平综述最有价值的跨文献统一坐标系定量综合图。定：大纲与初稿新增「重绘 图N = 数据源 notes/extraction.md」，只要每个数据点来自已核验的 `notes/extraction.md` 并输出配对 `.csv`（含 `bibKey`、测试条件、原文位置）+ 登记 `figures/manifest.json` 过 `fig_lint.py`，鼓励按 `figure-forge`（挂综述初稿可选技能）重绘多篇散点/分布/器件对标综合图，无需转载许可；仍禁止凭眼估单篇曲线或手抄硬编码数据。细则 pipeline.md「科研做图」。

### 2026-11-14 · 科研示意图升级三明治图层架构与科研矢量原语

用户指出 `schematic-forge` 只靠二维纯色方框加扁平小图标画出来的机理图仍像「大号彩色流程图」，拍板按五块升级并吸收开源科研绘图技能经验（AutoFigure-Edit 图文解耦、PaperBanana 配色与审稿闭环、happy-figure-skill 实体图元与箭头语义）：① 增加 `hero_panel` 三明治图层（柔和浅色背板 + `MESA_IMAGE_TOOL` 生成无字 2.5D 主视觉底图 + `asset_sheet.py hero/grid` 读归一化锚点叠矢量引出线 `callout` 与真文字），坚守「出图模型不写字、不接重型分割依赖（SAM/RMBG）」；② `figlib.py` / `render_figure.py` 双端（SVG 与可编辑 OOXML PPTX）补齐二次贝塞尔弯曲与分叉耦合箭头、自由能台阶 / 火山线 / DOS 科学曲线、3D 径向高光球与晶格/团簇阵列、胶囊标题卡片与渐变微阴影及 `chevron` 横幅；③ 内置图元扩充升级至 89 个多层半透明科研图元并内置 5 套顶刊配色；④ 放宽 `schematic_check.py` 局部对比度达标时的背板/留白叠字误拦、纯化学分子式/坐标轴/阶段号原文匹配与 `GRAY-PAIR` 刷屏，纳入多模态冷读闭环，`extract_figure.py --erase` 角落面积上限放宽到 4%。维持三档核验、不打总分。细则 pipeline.md「科研做图」、code-structure.md `schematic-forge/scripts/`。

### 2026-11-13 · 并行会话只提交自己的改动

用户：「只提交自己的改动，记到规则里」。起因：初稿核验会话的 663f3465 / b707cb20 把另一个会话写到一半的 global_config.rs、tray.rs 一起提交，配套的 Cargo.toml 没进去，main 编译不过，由原作者往前补 1a929d76 修好。定：每个会话只提交自己的文件或片段，别人的（含半成品）不碰；提交走私有暂存区 + `commit-tree` / `update-ref` 防 HEAD 中途移动；提交后核对文件清单；带错了往前补、不改历史，并告诉对方会话。细则 AGENTS.md「git 提交与单人开发流程」①。

### 2026-11-13 · 聊天的完全访问按连接记住

用户：在一个连接配置里手动设了完全访问，下次这个配置下应该自动是完全访问，除非换连接或换 Agent。定：只记人亲手确认过的完全访问、按连接 id 记，换回别的档就忘；换连接 / Agent 不带过去；只管聊天对话，步骤、阅读、商量不受影响；重启恢复的标签仍不自动带完全访问（原规则不变）。确认框改说「之后这条连接开的对话也默认完全访问」。细则 safety.md「本机原生权限档」。

### 2026-11-13 · 事件文件名走清单文件，关着期间的事件留给人决定

审查指出：直接跑档把文件名原样拼进提示词，文件名可携带指令；规则关着期间来的事件被静默丢掉。定：文件名只写进副本里的清单文件，提示词只给数量和清单路径；关着期间的事件单独存为「漏掉的」，不自动补跑，由人点补跑或不用。不做文件名内容过滤（规则只认合法相对路径）。细则 pipeline.md「事件规则」。

### 2026-11-13 · 文本比较保留红绿增删为默认，左右对照是可选视图

用户指出左右对照把原来的红绿增删视图替掉了。定：默认恢复单栏「增删对照」，红删绿增且标符号；「左右对照」作为显式切换项，不再只由宽度强制选择。两种都只读、可只看改动，现稿/历史的比较对象不变；Monaco 差异颜色与应用增删令牌同源。细则 pipeline.md「现稿对照」。

### 2026-11-13 · 文件比较默认旧版对现稿，按内容类型给对照

用户同意从「先挑两版历史」改为选一份旧版直接「和现稿比较」，先做文本对照与图片同步缩放，不堆叠加和复杂文档比较。定：左旧版右磁盘已保存的现稿，标清版本；历史互比保留，文本宽栏双栏/窄栏单栏、只看改动，图片共用缩放/移动。比较只读，不恢复、不自动合并，另存沿用系统窗口；Word/PPT 仍预览或外部比较，不假称内容比较。细则 pipeline.md「现稿对照」。

### 2026-11-13 · 授权内分轮跟进与可选独立后台

用户在可靠投递首批后要求「继续下一阶段的所有开发」。放行本机无窗口核心与任务级跟进：默认关闭，只有人批准的定时任务可按原连接/模型/授权分轮执行，限轮数、期限和累计预算；等人退出进程、回答后接回原会话，预约复查只在授权内。机械探测脚本只能人配置，回执不能交命令。回执只做确定性格式修补，字段损坏保留业务结果交人，不额外叫 AI 猜、不重做业务。独立核心不接管交互终端、手机窗口循环，不开放公网，不自动采纳；更新与卸载先停核心。改写 §11.5 的 daemon 否决仅至此范围；完整常驻后端/远端多端接入仍非本批。细则 pipeline.md「分轮跟进与独立后台」，设计 `docs/design-reliable-dispatch.md`。

### 2026-11-12 · 步骤卡选分组三行，按步骤类型保留差异

用户从两种布局预览中选择「分组三行」，要求核对全部步骤差异并修正项目卡的其他布局问题。定：标题与本步主要计数同一行，商量／任务书／研讨下一行，细项与回路入口同一行；检索、精读、大纲分别按既有文件取数，不给写作或实验加文献统计。不改变前置人工决定、角色、主动作与评审顺序；长标题自然换行，不往右侧留白塞新模块。细则 step-panel.md「步骤工作区分组三行」。

### 2026-11-12 · 旧版另存用原生保存窗口，目的地只来自用户选择

用户要求完成上一任务的系统「另存为」窗口，替代手填路径。定：默认原文件旁、原名加「-副本」，可改名或选项目外文件夹；取消不写入，同名不覆盖，不替换现稿、不自动登记到项目或触发流程。Rust 弹系统窗口并直接使用返回路径，前端不传任意外部写入目标；写前复核历史内容、目的地、项目保护与内部记录目录。细则 pipeline.md「按文件留存版本」与 safety.md「文件版本另存」。

### 2026-11-12 · 文件版本复用右侧文件栏与聊天文件树，查看不以留存为门槛

用户指出版本查看不应另开弹窗，文件选择要参考聊天层文件树、平铺路径或下拉框太麻烦。定：复用已有右侧文件栏显示内容，选文件用聊天树同一节点、按目录展开并允许收起；步骤卡仍只留短入口。当前文件和已有 Git 保存历史直接查看，不要求先勾「保留后续版本」，留存选择只管以后保存哪些文件。修正同日上一条「列表和操作进弹层」的呈现方式，存储、流程与不覆盖现稿规则不变。细则 pipeline.md「按文件留存版本」。

### 2026-11-12 · 借鉴 agent-autoloop：先收口可靠投递，不另起调度器

用户要求调研后设计并执行适用于 Mesa 的方案。定：先在现有事件规则与人工请求链路落地持久领取、逐条回答快照、发送后确认及不明结果保留；不把安排启动当送达，不明执行不盲目重跑。保留人写规则、原执行身份、七类必问、授权和评审采纳；不引入可执行插件或全库事件溯源。daemon、Agent 自约复查、无头问人自动续跑仍另期实施，不以本批替代其授权与 Runtime 设计。方案 `docs/design-reliable-dispatch.md`，细则 pipeline.md「可靠投递与异常恢复」。

### 2026-11-12 · 从轮次计数转为按文件留存，步骤卡只留短入口

用户关心每轮的重要文件有没有留下、能否对比并另存修改，而不是做了几轮；同意「人选文件、后续采纳自动留变更版本、手动备注重要版本」，要求步骤卡简洁、不影响流程。定：步骤卡只留「文件版本」入口，详细列表与操作进弹层；旧版只读、可另存，不覆盖现稿、不回滚步骤，不改变验收、跟进和非 Git 同名文件不覆盖规则。不自动全量备份、不按每次编辑存档。细则落 `docs/conventions/pipeline.md`「按文件留存版本」。

### 2026-11-12 · 综述自绘示意图一律走 schematic-forge，缺风格参照先问一句

用户看 HER 初稿的示意图：Agent 照 review-figures 旧写法用 matplotlib / SVG 字符串拼出几个方框加 Arial 字，粗糙到不能用，要求达到期刊综述机理图的观感。定：综述 / 论文里计划「自绘」的示意图一律按 schematic-forge 画（图纸 → 可编辑 PPTX + SVG，检查脚本拦重叠出框），禁止自写绘图脚本或 `/tmp` 临时脚本；跑不起来照实报缺什么、正文暂改引用原文 Fig.n，不退回手画。没有参照图或 `figures/style-profile.json` 时，定档后问一句「照哪张图的风格」，这是 schematic-forge 除挑构思外唯一新增的停点；同一篇共用一套 theme。细则在 `review-figures/SKILL.md`「自绘示意图」与 `schematic-forge/SKILL.md` 定档节。

### 2026-11-12 · 聊天过程行的文件名可点开右侧预览，项目外文件同终端口径

用户看聊天过程里「读取 fig3.jpg /tmp/view/」问能否点开在右侧看。定：读取 / 写入 / 编辑行的文件名单独成链接（样式同 `.md-file-link`），点了走 `previewReq` 开右侧预览、带起始行；行的其余部分照旧展开细节，编辑行的「在改动里查看」保留（一个看现状、一个看这次改了什么）。
项目外文件以文件所在目录为根，同终端点路径——人亲手点一下才打开，越界与类型限制仍由后端预览守。会话页回放没有右侧预览，文件名不可点（免得点了没反应）。细则 safety.md「引用健康检查」条末。

### 2026-11-12 · 终端底栏思考档改菜单胶囊，底栏不用渐变与发光

用户看终端底栏截图：「这个模型调档位的有点丑」。原内嵌滑块是写死的蓝紫渐变 + 发光圆点，档名还挤着滑块。
定：思考档与模型同款灰调胶囊「思考 档名 ▾」，点开列档位、行尾勾选中、点一下即切（同输入框芯片，只写命令不先点亮）；模型名不再标蓝；提交并推送按钮改纯色、不渐变不发光。
理由：一排里彩色只留给状态点、增删数和那一个主按钮，其余同一套灰调。细则 design-system.md「终端卡」条。

### 2026-11-12 · 综述拼图只取研究论文的子图，综述的总结图参考着自绘

用户看 HER 初稿的图问「英文综述是否不能把别人综述里的总结图直接拿来用」：初稿图 1、图 2 四块全来自两篇综述，图 3、图 4 各有一块取自 Account / 综述汇编。
定：拼图只取研究论文的子图；综述（含 Account）的总结图只作参考，借它思路的写「自绘」由初稿用 schematic-forge 画；要原始数据就追到原始研究论文。
理由：综述图多半本身是转引，照搬显不出综合、审稿人会问，转载许可也是二手的。Mesa 在大纲核对里机械查（按 included.json kind），报待你判断、不拦下——
有时人确有理由用（比如综述独有的统计图），由人定。存量项目的档案卡不自动改，HER 在初稿评审的补图一轮里照新规则换。细则 pipeline.md「科研做图」。

### 2026-11-11 · 研讨与商量：商量写任务书、研讨挑毛病，结论「带回商量」

用户在第 4 步步骤卡上点「请几家研讨」后问结论怎么接上任务书。定：两者分工不合并——商量（一家 AI 一问一答、写任务书）、研讨（几家只读、先各答各的、挑毛病）；
研讨**不加直接写任务书的口子**（草稿为空时追加一节会在开工时整份顶掉模板，且多一条写入路径），改成补两处衔接：
步骤卡发起的研讨记下是哪一步（`step`），结论下面多「带回商量」——照「继续讨论」原路接回 / 新开这一步的商量，结论放进输入框**不发送**，人改了再发，由商量那家 AI 改任务书；
步骤卡预填的研讨问题点名列出这一步还没答的决策项、问各自怎么定，全答完才退回泛问。另：没开工也没草稿时把任务书预览存进研讨附件（不当草稿）。
不做：研讨做成商量里的一种模式、商量里的 AI 自己开研讨。细则 pipeline.md「研讨」。

### 2026-11-11 · 侧栏课题下：流程步骤在上、研讨居中、普通对话在下，三种行字顶格对齐

用户看侧栏截图问「项目流程对话、研讨对话、普通对话该怎么展示」：研讨行、步骤组头、组里的对话三种行字的左缘各不相同。
定：流程步骤组照旧在最上面当骨架（按步骤号）；研讨不再单挂最上面（一出一没把步骤组整排顶着挪），和普通对话一起按最近活动排，只靠图标认，不另起分区。看过实物后用户又改：研讨默认单列一段，排在步骤组下面、普通对话上面（不和对话按时间混排）。
对齐方式用户在两案里选了「对话保持顶格、图标挪到行尾」，否决「每行留前导格、对话缩到课题名」（推翻 10-25「对话不再缩进」）；看过实物后研讨的人形图标改回标题前，只有步骤组头的开合箭头在行尾（平时藏、悬停才出）。
同日另提的「一个课题的流程步骤收成一行（流程 ①②③）」与「步骤块缩进加竖线」用户不做。
细则 design-system.md 侧栏条（2026-11-11 用户再定）、pipeline.md「研讨页与侧栏」。

### 2026-11-11 · 研讨挪到聊天层那一格：侧栏课题下挂研讨行，课题 ⋯ 能发起

用户在对话管理里看研讨，觉得从侧栏的对话切过去还要进对话管理，研讨应放在聊天层（可以和对话的聊天层长得不一样），入口放项目的更多菜单。
推翻同日「研讨的家在对话管理」：研讨在主区有自己的一页（研讨页，不在导航里），侧栏课题下最上面挂研讨行——有人在答 / 等你发话的全列，
其余 3 天内动过的补到 3 场，正打开的那场总在；点了打开研讨页，同点对话一下就到。课题 ⋯ 加「请几家研讨…」；「去看看」与工作台进行中的研讨也打开研讨页。
不做成终端标签：研讨没有 CLI 进程（每次作答是一次性无头调用），标签那套存档、键盘切换、分屏都按进程设计。对话管理里研讨一组保留，作翻历史的地方。同日用户又要新对话页一个简单入口：起手胶囊末尾「请几家研讨」，输入框已写的字作问题。
细则 pipeline.md「研讨」，设计稿 `docs/design-group-consult.md` §4.1 / §6。

### 2026-11-11 · 正文与写作配套文件只留一份名单

起因：HER 大纲那步交了写作规范 `manuscript/style-sheet.md`，一天里冒出三处误报（「标题里写了序号」、大纲挂复核、「引用缺 1」），用户问「怎么改一个出来一个」。
查实「哪些不算正文」有七处各自维护（写作扫描、复核入口、引用计数、cite_check / ms_check / num_check、初稿核对），名单互相对不上（num_check 连章节状态都没排除）。
定：名单以 fixture 为准，代码只留三份（前端 manuscript-files.ts、随包 mesa_checks.py、单独分发的 cite_check.py），测试逐条比对；挑主稿按名字不按顺序。
引用计数的跳过名单是另一种（写法说明类），不并进来。细则 pipeline.md「核验记录与研究记录」同日条。

### 2026-11-11 · 聊天里换权限：会话内能换、不写全局配置的家不重开，回复中也能换

起因：用户在 Kimi 2.5.3 回复期间点不了聊天的权限菜单，在终端里 /permission 却能切。用户拍板先实测九家再改。
实测（matrix「会话内换权限 / 思考档」节）后定：只对「会话里能换、不写全局配置、又能精确落到某一档」的家走会话内换——Kimi（/permission 选择器）、
Codex 0.166+（/permissions 选择器，完全访问另答一层确认）、Qwen 0.26.7（/approval-mode 带参数）；Claude、Gemini、Grok、CodeBuddy 只能用快捷键轮着换档
（CodeBuddy 从 default 按一下就是 bypass），Mesa 不替人轮，维持重开接回并在菜单里写原因。替人选选择器之前逐项核对屏上原文，对不上不按、交给人点
（实跑里权限选择器与工具审批抢屏，按错格的回车批准了工具调用）。完全访问照旧二次确认。思考档同一原则：Kimi 走选择器 Alt+S 只改本段，带参数的 /effort 写配置不用。
设计稿 docs/design-chat-inline-switch.md，细则 terminal.md「运行中换权限」条。
同日补定：会话里的实际档与所选不一致（Kimi 不带参数接回一段切过 Never Ask 的对话仍是 Never Ask）时，徽标只如实显示，Mesa 不替人发命令改回，要改由人点徽标换（细则 terminal.md「徽标读会话里的实际档」条）。

### 2026-11-11 · 「Mesa 核对」推到精读、初稿、定稿；检索暂缓；脚本规则只移植便宜确定的几条

大纲核对上线后用户问其他步骤要不要也做。定：精读、初稿、定稿都做，检索暂缓（检索评审页已有待确认清单，人在那里逐篇定）。做法照大纲那条取舍：
评审页打开时现算、合并进核验清单、不写文件、不靠 AI 跑脚本，只出拦下 / 待你判断。起因实例：HER 的 Huang2027 有完整精读笔记，索引却一直标 pending + skimmed，
进度少算、大纲却当可写正文在用。随技能分发给 AI 跑的核验脚本（ms_check / num_check / cite_check）规则不变、照旧给 AI 跑；Mesa 只把便宜、确定、离线的几条
（标题编号、图表编号重复跳号、「Adapted from」后无引文、引用键能否解析、库里重复键）移植成 TS，并各加一条与脚本跑同一份样例的对照测试，免得两边说法打架；
联网核 DOI、重跑出图、对原文摘录不移植。细则 pipeline.md「核验记录」Mesa 核对条。

### 2026-11-11 · 发给 AI 的话里称呼使用者为「用户」

起因：评审退回时 Mesa 以用户名义发的开场话写「人在评审里退回本步」，用户看了觉得称呼诡异，定改「用户」。
本次先改以用户名义发出、在对话里看得到的开场话（退回 / 重写、跟进、补料、Word 批注、交叉复核、各类开轮补句）；
任务书模板（pipeline-presets 等）、技能说明与脚本里存量的「人」量大，逐步改，新写的照此写。细则 step-panel.md「三、文案规范」第 4 条。

### 2026-11-11 · 科研评审页整体重排：决定上右上角，请 AI 帮看收一个菜单，意见栏挪右侧

起因：用户看 HER 大纲评审页——工具栏十来样全是同号小字（核验、项目助手、复核、研讨、引用、产物、黄字提醒、写意见），覆盖检查对照表整块压在大纲正文上面，
第一次进来的人不知道这些做什么，写意见要先找到折叠的输入框。用户：「整体设计一下」「初次进评审加气泡提醒」「更方便地观看和反馈」。
定：按「状态 / 请 AI 帮看 / 人的决定」三类分组——决定上右上角（退回修改… + 保存进项目），请 AI 帮看的三样收进「请 AI 看看 ▾」并各带一句说明，
Mesa 查出的写作扫描并进核验清单；对照表挪进核验清单末尾默认收起；退回意见改右侧意见栏，核验清单每条可「加进意见」，草稿按工作副本存本机。
首次进评审三步说明气泡。没做的：意见不拆成结构化列表（一条一行文本，改删在框里，退回时原样写进 review-notes.md，与 AI 那头的读法不变）。
细则 codex-style-ui.md §14.6「科研评审页的分组」。

### 2026-11-11 · 大纲核对由 Mesa 自己算，评审时合并进核验清单，不写核验文件

起因：另一个会话评审 HER 大纲时靠脚本比对查出引了已排除的文献、同一块子图用了两次、覆盖检查篇数对不上等错，用户问新用户找项目助手能不能得到同样的评审——
不能（项目助手只在问出错时才打开文件，Claude Code 只读时也跑不了脚本）。定分工：数得清的事实 Mesa 每轮自动算、进评审页核验清单；要读懂内容的才交 AI；
项目助手解释核验项、给下一步、起草派活单。取舍：核对项在**评审页打开时算好合并进清单**，不写 `.ccode/checks/outline-check.jsonl` 进 SCRIPT_CHECK_FILES——
不依赖 AI 去跑脚本、每次打开都按当下的笔记索引算（精读保存进项目后马上变）、不往工作副本里多写一份会过时的文件；代价是项目助手、「现在的情况」要各自再算一遍（同一个纯函数）。
核对项只出拦下 / 待你判断，不出通过；来源标「Mesa 核对」。篇数以 Mesa 数的为准，够 / 薄仍由 AI 给理由、人拍板，Mesa 不替它改判。细则 pipeline.md「按大纲的节转回路」③。

### 2026-11-11 · 项目页的文件统一开在右侧文件栏，与项目助手同一位置轮流

用户：本步文件「现在要么是弹窗、要么会跳到会话从侧边打开，现在改成项目页面的文件统一从侧边打开」。查实有四种去向（文本弹窗、pdf/表格/图弹窗、
跳对话页右栏、切「文件」页签）。定：项目页打开单个文件只经 `showProjectFile`，开在右侧停靠位；与项目助手的关系用户在「同一位置轮流 / 两栏并排」里
选**同一位置轮流**（并排要让出 700px 以上，常退成浮层）。做的过程中用户看了界面说「这一行是不是可以放在顶部」：栏头动作并进标题行、不另起一栏。
否决：留弹窗给文本类就地编辑（文件栏里同样能改能存）；文件栏跨页常驻（文件属于项目，离开项目页只藏）。细则 codex-style-ui.md §6.4「项目页文件栏」。

### 2026-11-11 · 研讨原地打开；家在对话管理、进行中的在工作台露出

用户在 Mesa Dev 里点「请几家研讨」发现会跳到对话管理，问「是不是该放工作台」。定：发起弹层全局一个、原地打开不跳页（压得住评审覆盖层，
人工请求弹窗不关），开始后提示里点「去看看」才过去；研讨的家仍在对话管理（设计稿 §6 不变），有人在答或停在「等你发话」的研讨在工作台
「正在进行」挂在所属项目下露一行，答完 / 停掉 / 24 小时没动静不列；不另开轮询、不进收件箱（§7 不变）。细则 pipeline.md「研讨」，设计稿 §4.1 / §6。

### 2026-11-11 · 步骤卡讨论入口重排：话题收掉，研讨上步骤卡与人工请求卡

用户在综述大纲步骤卡上同时看到「与 AI 商量（继续讨论）」「＋ 话题」，加上研讨，觉得入口重复，问怎么安排；按另一会话的推荐拍板。分工：
**商量** = 和一家 AI 聊这一步怎么做，聊定了直接改 TASK.md（主入口不变）；**研讨** = 拿不准一个判断，请几家不同模型只读各给意见，结论由人记；
**话题**（想法区 kind=idea）和商量是同一家 AI 聊同一步、只差改不改稿，收掉——不再新建，老卡照样列出能接着聊、能写入任务书，数据不迁移；
预置话题 chip 与决策项「开聊」改为带着问题开商量。研讨在 role 为 you / both 的步骤上以「继续讨论 · TASK.md · 请几家研讨」同一行文字链接出现
（读工作副本同评审页口径），人工请求卡片加次要按钮「请几家研讨这一问」（研讨不替人答，答案仍在卡上点）。
推翻两条旧拍板：2026-08-20「想法区零态入口仅 role=you 的步骤常显」（step-panel.md R5）；2026-11-11「研讨不在步骤卡上加按钮」（设计稿 §4.1）——
要人拍板的步骤正是研讨最有用的地方，且只占同一行一个文字链接、不抢右缘主动作。细则 step-panel.md R5、pipeline.md「研讨」。

### 2026-11-11 · 科研任务页在原样式上做减法：撤资料全貌、压小字、流程外的折起

用户截图 HER 项目页：「很杂乱没有流程……非常多的小字 要素」。先给了按「现在该做什么 → 流程 → 这一步」重排的效果图，用户否决（「我原来的这种形式完全不要了吗，
我的想法还是在我这个简洁 UI 的基础上优化」）；改出「左现在 / 右减法」对照图后拍板「就这么改吧」。规则：**步进器、步骤卡竖排节点、右缘唯一主动作的结构不动，
只删重复、压小字**——① 资料全貌整块撤掉（计数步骤卡已有、状态步进器已有，只留在途补料链改成步进器卡底部一行）；② 发出补料单的步骤写「等补料」，
不因中途存档提交显示「待评审」；③ 步骤卡回头链接与「做过几轮」并一行、抽查说明进悬停、评审说明一句、不可用的按钮按需出现；④ 目标与工作区折进「流程之外」一行。
细则 pipeline.md「流程贯通」⑤、design-system.md「项目页减法」。

### 2026-11-11 · 回路以大纲的节为单位：一张补文献单两种做法

HER 大纲覆盖检查后，用户问补料「是补精读的文献吗、要按大纲补检索怎么办」，并嫌「补充文献…」标题有歧义；
随后问「闭环该怎么设计，让用户可以不断优化大纲、补新文献、做笔记」。用户对推荐方案说「可以」，四期全部按推荐：
① 按钮改「补文献…」，一张单子按节写、每条选「找新文献」或「精读已有的」，Mesa 拆给检索 / 精读并按顺序走（有找新文献时链上强制带精读，
精读那一轮把新纳入的和点名的一起做）；② 从大纲补检来的新篇直接精读，改写「研究论文全部速读」只对第一轮与非大纲来源成立；
③ 覆盖检查的篇数由 Mesa 按笔记状态数，AI 只判够 / 薄；④ 积累清单可挂到大纲的节。不让 AI 自己发单、不按节拆多张单。
设计稿 `docs/design-outline-loop.md`，细则 pipeline.md「综述回路」。

### 2026-11-11 · 步骤里问人只走人工请求，不用 CLI 自带提问面板

HER 大纲第①问：Kimi 写了人工请求，又弹自带的 question 面板问同一句，人在 Mesa 里答的那句排在面板后面送不进去。用户问要不要改成让 Agent
直接在终端里提问；核过九家里至少八家都带提问工具（Claude / Qwen / CodeBuddy / Grok 的 AskUserQuestion、Kimi / OpenCode 的 question、
Codex 的 request_user_input 限 Plan 模式、Cursor 的 AskQuestion），用户定「按你推荐」：步骤里问人只走 `.ccode/help-wanted.md`——
九家一套卡片、收件箱 / 手机 / 桌宠都能答、问的时候这一轮不卡住；任务书规则写明不用自带提问工具问同一件事。各家面板仍按碰到的补聊天层读法
（不进步骤的对话里它们照样会弹）。细则 pipeline.md「人工请求」。

### 2026-11-11 · 研讨：同一个问题请几家 AI 只读作答（借鉴 ClawChat 群聊）

用户问「ClawChat 的哪些 Mesa 可以借鉴，创建群组？」。对照后不照搬「什么都能干的群」（11-03 协调对话已因另开对话没必要并回工作台；
群里 AI 能写文件、互相派活会绕过隔离副本与「AI 提议、人批准一次」），只做只读、先各答各的、人收尾的多家讨论。用户追问「同一个 CLI 换不同模型
有什么区别」后定：成员差别看模型族、能不能看项目看 CLI 外壳（Claude Code / Codex 接任何模型都能看项目），默认先保证模型族不同；
又说「会诊」偏医疗，改名 **研讨**；聊天里成员头像用所选模型的图标；其余待拍板项「按你推荐」：第一轮全部回来再一起展开、交叉默认 1 轮、
人不说话时接力最多 2 次、成员上限 4、研讨花费算正常用量。用户让决定是否结合已有的多家评审：评审页加「请几家研讨」与「请 X 复核」并存不合并
（复核逐条核引用进核验清单，研讨是开放问题），评审页发起时成员读这一步的工作副本。否决：AI 私聊、分身、跨机器联合群、投票 / 共识 / 打分、
自动开研讨、按问题自动挑模型。一期已落地；同批另提的三处小改动（留话来回上限、问正在干活的那段一句、Codex 会话图片过重提醒）未做。
细则 pipeline.md「研讨」，设计稿 `docs/design-group-consult.md`。

### 2026-11-11 · 对话页提炼接力整套删掉，换 Agent 进对话页

用户看对话页截图问「对话管理加上换 agent 了吗」，定回放头部「继续」旁加「换 Agent」（同聊天里那组选择），⋯「接力到…」删；
随后问「那些 AI 接力对话还要吗」，看过分析后「照这样删」：新简报已接住提炼接力的活，两个入口做同一件事让人犯难。
对话页 ◈ 提炼简报、⋯ / 右键「提炼接力…」、提炼接力窗口与收件箱「待发送」删；又问步骤卡那个接力是什么，定步骤「继续」换了 Agent 时的「带上，接着做」
也走新接力，AI 提炼接力后端整个删；设置项改名「结论提炼」，只剩评审沉淀与融合任务书用。改判 11-10 的 D8（保留对话页两个接力入口）。以后要让 AI 先归纳，加在「换 Agent」第二层，不单开入口。
细则 pipeline.md「接力与提炼接力」。

### 2026-11-10 · 聊天里换一家 Agent 接着做（接力三期）

用户问「一段对话能交给另一个 CLI 继续吗，聊天里只能换配置换模型」，对照 HarnessHub（ADR-055 接力与上下文调度）讨论出设计稿
`docs/design-chat-relay.md`，九项取舍 D1–D9 用户「全部按照推荐、三期全部做完」。定：接回旧对话 / 运行中能换 Agent，换 = 接力
（取代 11-05「接回旧对话时 Agent 不能换」）；同一个标签上下分段显示，侧栏一段接力对话只占一行；简报软上限 32KB、用户原话永不压缩；
换回默认接回原来那段只补增量，原记录不在 / 上下文 ≥70% / 3 天没动时建议新开；补充简报口径「简报和工作区比你记得的新」；
步骤与目标里的对话也能换，只换这段不改绑定；对话页两个接力入口保留并改用新简报。否决：照搬 HarnessHub 让一段原生会话换 CLI
（各家会话文件只读，做不到）、换人那一刻调 AI 提炼、跨厂商先问同意（换给谁本就是人亲手选的）。细则 pipeline.md「接力与提炼接力」、
design-system.md 对话页 ①。

### 2026-11-10 · 精读交棒只留现行约束，检索排除的篇跟进时撤下

HER 检索补料轮排除了一篇综述，精读跟进只管新纳入的篇（还写着「已有笔记一字不动」），被排除的那篇仍留在 `notes/handoff.md` 写作约束、
`notes/angles.md` 和 `references.bib` 里，下游大纲 / 初稿照着就会引；补全文那轮又让 AI 往 handoff 里「记一句补读了哪几篇」，旧的「仅摘要」约束不删。
用户拍板「按推荐的方式改，从根本上就是对的，别的用户也是」。定下：handoff 只写现在仍成立的约束，每轮改到现在的样子、不记经过；
精读跟进同时算出检索后来排除、精读这边还留着（索引或引文库里有）的篇，交 AI 从写作约束、可写点清单、索引撤掉，笔记文件留着；
`lit_records.py bib` 每次跑都把已排除篇移出引文库，还在大纲 / 稿件里引它的点名交人，精读不改稿件。细则 pipeline.md「精读收尾写 notes/handoff.md」条。

### 2026-11-10 · 检索的清单只归检索，精读只读不改

HER 补文献时精读（待评审）和检索补料轮都改了 `papers/included.json`、`to-fetch.md`，保存时冲突；精读 AI 手改 JSON 还把两条全文路径贴到了相邻记录。
用户问过不影响 RIS 题录质量后拍板「改，精读别写清单」。定下：精读不跑 `lit_records.py write`、不改 papers/ 下的清单与 RIS，认全文用只读的 `pdfs` 子命令，
人工对上的全文记在笔记头「来源 PDF」；待跟进文献留在笔记里，要进库走「补充文献…」。细则 pipeline.md「人工补投的 PDF 不改名」条、lit-notes 技能。

### 2026-11-10 · 同步到文献库挪到初稿步，导入分三档由人选

用户走 HER 综述时指出「同步到文献库」挂在精读步太早：大纲定下来之前，文献清单和笔记都还在改。核对后定下：
挪到三套模板的初稿步（初稿保存后、定稿开工前）——每次同步都是整份导入，定稿的两份带引用域的 Word 要库里每篇恰好一条，同步一次就够。
用户另要求同步时可选只导条目 / 带 PDF / 带 PDF 和笔记三档，默认只导条目；笔记导进去是副本、再同步会重复，**只告知、不替人解决**
（用户原话：「告知用户这个问题就行了，至于怎么解决让用户自己决定」）。导入前在 Zotero、EndNote 测试库各完整导过三档。细则 pipeline.md「同步到文献库挂在初稿步」。

### 2026-11-10 · 侧栏流程对话按起因起名、组头不写段数

HER 解冲突后的跟进轮在侧栏里成了第二个「收尾」，用户：「名字还叫收尾吗」「3 段 6 段删了」「这一系列名字规范一点」。
定下：开轮开的对话按起因写，用词与「这一步的几轮」同一套（补料轮 / 跟进轮 / 补读轮 / 意见轮 / 新开一轮），「收尾」只指分路后合各路那一段；
分路之后开的排在分路子组下面；组头只写圈号和步骤名。细则 code-structure.md sidebar-chats.ts 行。

### 2026-11-10 · 跟进上游可以接在没保存的一轮后面、两轮一起评审

HER 补文献回到精读时，用户问「为什么要保存进项目才能继续精读」，听完「每轮单独评审、单独退回」的理由后选加选项。
定下：「跟进上游的新增」在待评审时也给，确认框说清两轮合在一起评审、不能只退回其中一轮，人点「接着做，一起评审」才开；默认推荐仍是先保存。
补料链自动往下不走这个例外。补料、补读、导入批注的拦法不变。细则 pipeline.md「开一轮前两道拦」。

### 2026-11-10 · 侧栏流程对话按步骤分组、行名写角色

HER 精读分 4 路后用户看侧栏：「标题也长，步骤也在后面，一眼看过去分不清是哪个任务」，看了两种方案选「按步骤分组」。
定下：课题下的流程对话按步骤分组（组头第几步 + 步骤名，可开合），行名由 Mesa 按 Run 复用键认的角色写（商量任务书 / 执行任务书 / 第 k 路 / 收尾），
分路收进子组带做完数；AI 起的标题只进悬停，人改过名的照写；只是显示，不改任何会话标题。取代 2026-11-05「行尾写步骤名」。
细则：code-structure.md sidebar-chats.ts / runs.rs 行，说明书「项目内置顶」段。

### 2026-11-10 · 分路不另设花费上限

HER 精读开工弹层上，用户看到分路下的「这一步最多花 $」说「这个花费我觉得没必要放」。分路是人勾了才开（即人批准），不属于「免批准自动展开须有预算」那一层；
删掉开工弹层的上限输入与到点停路的机制（`fan_out_spent`、`lanesToStop` / `capStopNote`）。在乎花费就不勾分路。细则 design-project-coordination.md 预算行。

### 2026-11-10 · 影响因子只从 Mesa 期刊指标表来

HER 检索步评审时用户退回「再找 10 篇影响因子 ≥ 10 的，10 以下都不采纳」；Agent 提示 AI 手里没有影响因子、只能凭记忆估，用户同意补上。
定下：AI 按影响因子 / 分区筛只经 `lit_records.py impact`，由 helper `journal` 用 Mesa 本机期刊指标表（JCR 2025、中科院分区，评审清单同一份、同一套匹配）查，
经 `MESA_JOURNAL_TOOL` 注入 PTY 与无头运行；查不到写「表中无此刊」进待确认，不估、不从网页抄；表没装时不按影响因子筛并发人工请求。
细则：AGENTS.md 题录条、lit-search 技能「按影响因子 / 分区筛」条。

### 2026-11-09 · 浏览器扩展也撤掉

代下队列撤掉后，用户问「这个浏览器扩展留着是干嘛的」。核对：只剩文献页一键「存到 Mesa」和报告存到别处的下载两个用处，
前者等于点「官网」后在浏览器里点下载，后者收货链已读 Chrome / Edge / Firefox 的下载设置覆盖（当晚实测：下载文件夹监听比扩展报告早 4 秒收进 papers/）；
本机记录只用过两次，却要开发者模式安装、往各浏览器写清单。用户拍板「也删掉」：扩展、浏览器桥、helper 的消息循环一并删除，
付费墙全文只走「官网」→ 浏览器下载 → 自动收货 / 「关联」。细则 pipeline.md「通道 C」条。

### 2026-11-09 · 代下队列整个撤掉

同日「只找开放获取」之后，用户看 HER 待获取清单 44 篇全是「没有免费版」，问「那留着干嘛」。核对：46 篇交给队列只多下到 1 篇，
且是检索技能按「来源级别」故意不下的投稿版；能免费下的检索步 `lit_records.py fetch` 已按版本规则下过，队列只是重复。用户拍板「整个删掉」：
Mesa 不再代下全文，付费墙由人点「官网」下；取代同日「全文代下只找开放获取」与 11-08「全文可由 AI 代下」。细则 pipeline.md「机构访问通道」同日条、AGENTS.md「终局方向」。

### 2026-11-09 · 全文代下只找开放获取

HER 检索步 46 篇付费墙文献交给 Mesa 代下，实测 Wiley / RSC 拒脚本请求（403）、Elsevier 封 IP，只有 ACS 下成，用户拍板「根本不可行」。取代 2026-11-08「全文可由 AI 代下、Mesa 限速熔断」：代下只找合法的开放获取版本，付费墙由人点「官网」用学校账号自己下；撤掉学校通道直取、浏览器扩展后台取、AI 指候选链接，以及按出版商的间隔 / 每日上限 / 熔断 / 整队暂停与对应设置项；浏览器扩展改为可选（存到 Mesa、收别处的下载）。理由：出版商按指纹和 IP 拦，限速救不了，硬试只会连累学校 IP。再放开须重新拍板并先在真实项目干跑。细则：pipeline.md「机构访问通道」2026-11-09 条、设计稿 `design-autonomy-roadmap.md` §6 开头、AGENTS.md「终局方向」。

### 2026-11-09 · 商量时答清楚就记下、不逐条确认

用户走 HER 检索步商量时问「为什么我每回答一个问题他都会让我确认，回答了直接问下一个不行吗」。查明是开场指令第 4 条要求「每定一件复述确认再写」。定下：答清楚的直接写进「已定方向」，同一条回复说记下了什么并接着问；只有回答含糊或 AI 补了自己的解读才先问。取代 2026-11-05 条里的「每定一件复述确认」。细则 pipeline.md「商量走苏格拉底式提问」。

### 2026-11-09 · 桌宠默认安静

用户「桌宠在桌面一直在动，有没有安静一点的，我在 Mesa 里会话，思考、待确认、已完成都在动」。定：设置加「小桌动作」安静 / 活泼，默认安静——
换状态时放一遍、停在说明状态的那帧、隔 35–50 秒再动一下；Mesa 窗口在前台或勿扰时不动；朝鼠标倾身只在活泼档。
桌面上一直在动的东西会抢注意力（同「少占注意力」口径），动是为了说「状态变了」，不是为了显得活。细则 `docs/design-desk-pet.md` §3.1。

### 2026-11-09 · 桌宠第二期：问小桌、朝鼠标倾身、系统通知不重复

用户「接着第二期」。定：①问小桌交给选中项目的项目助手（与手机同一条 askProjectAssistant，问答记进那个项目），默认问上次的项目、否则最上面那件事的项目；
追问选项可点（tap），派活单 / 补料单 / 以后照这样办只说一句、回 Mesa 里点（desktop）。②「眼睛跟鼠标」照 hatch-pet 出了两版看向八方，眼睛是实心黑椭圆、
112px 下分不出方向，否决进图，改成整个身子朝鼠标倾一点（封顶 6° / 4px）；16 向逐帧等改长相（眼白）时再议。③桌宠开着且会说话、不在勿扰时，
等确认与新人工请求只由小桌说、不再弹系统通知；定时跑完、手机发来照旧。细则 `docs/design-desk-pet.md` §5。

### 2026-11-09 · 桌宠：小桌待在桌面上跨项目报信，清单由主窗口拼

用户问「桌面助手可以做成桌宠吗，任务跑完、步骤跑完、各种事项交给桌宠」，看过方案后拍板「按你推荐全部做吧，设置里也要对其设置」。定：
桌宠是项目助手之外的第三个出口（桌面、手机、桌宠），「等你的事」与「做完 / 出错」只照搬调度台与「现在的情况」的取数，不另判；
能点什么按 `assistant-ops.ts` 分级与手机同档，只在桌面的一律「去看看」；话由 Mesa 按记录拼、不经 AI；新来一件才冒一句、只说最要紧的一件，可设成不说话，右键勿扰一小时；默认关。
方案里原说「汇总挪到 Rust 后端」，动手时改为主窗口拼清单发给小窗：「等你的事」有一部分（终端等确认、AI 在对话里问你）只在主窗口读屏才知道，
后端另做一份既重复判定（违「卡在哪只经 run-blocker.ts」）又比手机看到的少；主窗口关着只是藏到后台、照常供数，常驻后端落地时连同调度台一起搬。
第二期再拍板：对着小桌问项目助手（多项目时问哪个）、眼睛跟鼠标、与系统通知去重。细则 `docs/design-desk-pet.md`。

### 2026-11-09 · 有流程的项目也给「新建目标」入口；目标名字只用标题

用户反馈三处：项目助手派的目标「归档目标根本操作不了」、目标详情显示太多、有流程的项目「新建目标在哪」。
查实：`goalDisplayName` 让更长的描述顶替名字，派活单的整份合同成了名字，确认框无限高、按钮被挤出窗口；有流程的项目目标栏空时整栏隐藏。
规则：描述只有一句话（单行 ≤80 字）才顶替名字；详情「要求」默认露四行可展开；全局确认框限高、正文框内滚；有流程的项目目标栏空时只留标题、一句说明与「新建目标」，不铺空态。
取代 11-08 条「一个都没有时这一栏不出现」。细则 pipeline.md「科研项目不先套流程」。

### 2026-11-09 · 小桌改成出图模型孵的逐帧精灵图

用户：「项目助手小桌的形象没有 Codex 的宠物生动，参考一下宠物创建技能」。对照 hatch-pet 与已孵的宠物，差在逐帧动作（身子挤压、手脚在动）、会看鼠标、状态与 Agent 对应；
给了两条路，用户拍板「用出图模型孵一张精灵图」，否决「矢量里学机制」。规则：小桌的长相以基准图为准，每行以它为参考出、整行重出不跨批次拼帧；
深浅主题同一张（烤米白贴纸边）；不做 16 个朝向（只在面板里）；「等你回」与左右走同日做桌宠时补上（见同日桌宠条）；全站仍只有项目助手用这个形象，入口按钮仍是线条笑脸图标。
重孵材料与步骤 `scripts/buddy-sprite/`，设计稿 `docs/design-project-assistant.md` 形象条。

### 2026-11-08 · 学校图书馆改成三种访问方式，去掉假的「已登录」

用户看设置页「学校图书馆」说「这个功能我也不知道对不对」。核出：默认在 CARSI 首页登录对出版商下载没有作用（CARSI 要在各出版商页面「机构登录」）；
「已登录」只是记人点「登录好了」的日期、显示 7 天，不是真状态；最常见的校园网 / 学校 VPN 不用设置，界面没写。用户拍板「按方案改学校图书馆」：
改成选访问方式（校园网或学校 VPN / 校外访问链接 / 出版商网站登录），前缀只在选了校外访问链接时生效，去掉登录标记与登录入口，WebVPN 如实写明不自动支持。
同日顺带修：只填前缀时代下全文误报「学校登录已过期」。细则 pipeline.md「学校访问方式」。

### 2026-11-08 · 手机动作分级新增「放宽重跑这一次」

终局设计稿第 4 期写明「改动作分级要动手前拍板」，用户已说「按顺序全部做完」，据此落地：定时任务被授权范围拦下时记成授权请求，
手机与桌面都能点「放宽重跑这一次」（tap 档 `grant_once`：只下一次联网不限、预算照旧）；「以后都放宽」（改任务授权）仍只在桌面。确认命令、采纳、写回、删除照旧不经手机。
细则 safety.md「授权范围」「飞书通道」。

### 2026-11-08 · 定时任务按授权范围跑，取代 11-01「Claude 定时加 bypassPermissions」

用户拍板终局方向后让「按顺序全部做完」，第 3 期落地授权范围：定时任务默认「只放行学术网站」，Claude Code（Mac / Linux）改用它自己的系统沙箱
（只写工作副本和临时目录、命令只连名单网站、到预算自停），Codex 用 workspace-write 沙箱；做不到的几家照旧全权限并在界面写明。11-01 定 bypass 的理由
（acceptEdits 跑不了 curl）由沙箱 + Bash 整体放行解决，真跑核对过。细则 safety.md「授权范围」。

### 2026-11-08 · 终局方向：执行离开笔记本、授权在前、核验在后；全文可由 AI 代下

对照 T3 Code、OpenMausBot 后，用户问远程手机、浏览器与外部应用、机器人自建定时任务、自动挑模型、语音五件事，要求「按产品最终的方向排」，
看完排序后拍板「好的 整个设计规划一下 至于下文献 只要不连累学校IP 可以用AI computer use下或者怎么方便怎么设计」，并说明本条以后于另一会话的初判为准。
定下：终局五根支柱依次为**执行离开笔记本**（SSH 远程执行 → 常驻后端 → 官方云端）、**授权在前核验在后**（开工圈定目录 / 联网 / 身份 / 预算 / 时限，范围内不逐条问，越界找人）、
**核验与出处为主轴**、**对外的门由 Mesa 管**（凭证不给 AI，经 `mesa_helper` 出门、计数、记账）、**长期活由 AI 起草、人批准一次**（定时任务一键建成默认暂停）。
**全文代下当日放开**：AI（含无头与定时）可请求下载，Mesa 用全局单线程队列 + 按出版商限速、每日上限、遇验证码 / 403 / 429 熔断并交还给人，真浏览器一级走已有浏览器扩展在后台标签取 PDF，
不接管整块屏幕；取代 2026-09-16「只由人逐篇触发、无头不携带会话、不做批量」，「不存密码、不自动登录、会话不进 Agent env」不变。
维持不做：自动挑模型、语音朗读与通话、接管屏幕、替人填表提交、AI 解验证码、公网端口。其余要改的已定规矩（§11.5 daemon 化、手机新增「扩大授权（一次）」、对外 MCP 入口）**逐期动手前再拍板**。
设计稿 `docs/design-autonomy-roadmap.md`；全文代下细则 pipeline.md「机构访问通道」、safety.md「机构访问会话罐」。

### 2026-11-08 · 项目记忆：交给 AI 只算一份，记什么仍由人点

对照 ChatGPT / Claude Projects、Grok、Linear、Asana、GitHub Copilot 复盘 Mesa 的项目记忆，核出：任务书、开对话、项目助手三处各截各的（30 条 / 6000 字 / 15 条），
条目多了规矩不一致、最早定下的「不做」最先丢；看不到 AI 实际拿到了什么；新项目一开始是空的；问答只带最近几轮。用户拍板「全部修复，怎么用户用的顺手怎么做」。
定下：后端 `knowledge_for_ai` 是交给 AI 的唯一出口（已定 / 不做优先、按字数封顶、没带上的标出来）；项目设置可看 AI 拿到的原文；项目知识为空时提议从项目文件起草、
聊满十轮提议整理，**两者都只起草、人逐条点才记**（不学 ChatGPT / Asana 的自动记忆）；更早的相关问答按词翻出、不调 AI。否决：自动记忆、常开会话。细则 pipeline.md「项目助手接活」与人工请求条。

### 2026-11-08 · 项目助手：主动给情况、问题按状态换、评审前先看一遍

用户请从功能和表现形式两面看项目助手还能怎么完善，看完推荐清单后拍板「全部做 按你推荐」。核出：它总在等人开口（三句固定的进度问题，没流程的新项目问「到哪了」没有意义）、
入口少（评审页、⌘K 都叫不出）、一条回答里卡片与按钮同一级堆叠。定下：打开面板时由 Mesa 按记录给「现在的情况」卡、常用问题按状态换，**都不调 AI**；
评审页加「让项目助手先看一遍」，只读列出值得人看的地方，**不判通过、不打分**；回答只一个显眼按钮、派活单默认收起、「等你的事」钉顶收起；补 ⌘K 与快捷键入口、长记录按天分隔；
开场白缩成一句。夜里小桌曾改成亮台灯，同日用户改回「夜深了换成睡觉的样子」：随后再定：18 点到零点亮台灯，零点到 6 点盘腿睡、一问就醒。否决：让 AI 在打开时自动总结（每次打开都花钱，且话与事实要分开）。细则 pipeline.md「项目助手接活」。

### 2026-11-08 · 科研项目不先套流程：模板是可选路线，不是入口

用户从科研专家、导师、审稿人等角度复盘时提出：研究模板会固定使用者的思维——「我不需要写综述，我用它干嘛」。核出入口三处都在把人往综述带：
上手向导推荐的示例课题是综述流程、添加科研项目后立刻弹「写论文请挑一套流程」、六套模板只有英文综述实测过。而目标、项目助手接活、内置任务、技能轻量模式早已能接住一件件具体的事。
用户拍板「可以」（先改添加项目这一处，向导第三步另议）：**新科研项目默认落在「目标」上（注册时写 `pipeline_opt_out`），注册后不再弹选模板**；
目标空态给「问项目助手」和「套一整套流程…」，项目助手能力清单列出六套模板、只指路不代套。否决：保留注册后弹窗只改文案（仍是必经的一道「先挑流程」）。
同时定下：报告规范清单、模拟审稿一类新能力优先做成技能 / 核验 / 随时能叫的任务，而不是只加进某套模板。细则 pipeline.md「科研项目不先套流程」。

### 2026-11-08 · 已有 Word + EndNote 稿只体检、不改写引文域

替用户直接改一份别人维护的 Word + EndNote 综述稿时，Agent 用脚本重写了全部引文域并把 fldData 换行写成 LF，用户在 Word 里一保存，35 条引文数据被截断。
用户拍板「引文域你别乱写 改一下位置 引用位置别出错就行 其他的我可以在 endnote 里改 同步」：**已有稿件的引文域只读**——不重编号、不增删引文、不改域数据和参考文献表；
Agent 只核对引用位置、出「在 EndNote 里怎么改」的清单，换文献、删多余条目、合并重复记录由人在 EndNote 里做再点 Update。同时把实证写进域格式契约：fldData 必须 CRLF，LF 会被 Word 存盘截断。
落地为 endnote-bridge 的只读体检脚本 `audit_docx.py`（核验文件 `cite-docx.jsonl` 进内置脚本白名单）。细则：pipeline.md「已有 Word + EndNote 稿只体检、不改写引文域」、endnote-bridge SKILL.md §3 / §6。

同一次审改里用户问「哪些地方过于 AI 化、不像科研人员的话术」，并要求把经验做进内置技能。用户拍板「不像 AI 写的 产品决策冲突吗 只是优化内置 skill」：
写作规则可以加，**口径只从读者清晰度和数值正确写**（衔接、数值自检、跨体系证据只说一次、虚设对比 / 段尾说教 / 限定语叠加 / 句式重复），不提检测、不打「AI 率」分，与「不做降 AI 率」不冲突。细则：pipeline.md「写作质量规则的口径」、review-writing SKILL.md 阶段三。

### 2026-11-07 · 对外定位：科研是主线，九家 CLI 控制台是底层

整体评估时核出：GitHub 1 星 0 fork、无外部 issue，README 第一条卖点是「一套密钥，九家 Agent 通用」——这一层已有 AionUi、cc-switch 等多款同类且官方客户端在挤压；
「科研流程 + 核验 + 人拍板」的桌面工作台在检索里没找到直接对手。用户拍板「改一下我的定位，重点和次要点」：
**主线 = 给研究生和科研人员的 AI 科研工作台**（流程模板、出处可查不编造、AI 干活人拍板），**次要 = Agent 控制台**（九家连接、聊天终端同会话、会话管理、用量）。
对外文案（README 中英、介绍、宣传）先讲科研，CLI 控制台归「底下 / 同时也是」一段，不再作首要卖点；不删任何一家（CLI 分级照旧）。规则写在 AGENTS.md「项目简介」。

### 2026-11-07 · 用量费用按官方价估算，缓存价按各家实价

用户问「用量的计算准确吗」，对本机数据核出：缓存读一律按输入 1 折、缓存写一律按输入全价（Claude 实为 5 分钟 1.25 倍、1 小时 2 倍），单个模型差 ±20%～40%（总数相抵后约多 7%）。
用户拍板「1、2 按官方价格估算」：缓存读 / 写价取公共库（models.dev / LiteLLM / OpenRouter）各家实价，Claude 的 1 小时缓存写单列、按输入 2 倍；
**不做中转倍率**，用量页写明「按官方价估算，走中转的实际扣费以中转站为准」；长上下文加价不按单次请求计、只在说明里写未计。细则：profiles.md「能力库与价目怎么认模型」。

### 2026-11-07 · 模板新增的全局设定要送到老项目

HER 项目走流程前，Agent 让用户自己往项目规则里手写「文献数据抽取表：让 AI 提议列」，用户反问「这不是步骤自带的吗、不是你来完善吗」。定下：模板新加的全局设定是 Mesa 的事，不能靠用户知道去手补；老项目按问题名比出缺的，项目页提示、点选写进规则，仍守「人点了才改」，不自动补。细则：pipeline.md「已有项目的模板更新只提示」条下「模板新增的全局设定送到老项目」。

### 2026-11-07 · 科研流程补全：实验室实验、抽取表、定稿前更新检索、意见回流、初稿写法

用户请 Agent「整体看一下每个科研步骤流程，给我你的专家建议」，看后追问「初稿按章节分几路写会不会伤全文一致性」，最后「可以 所有按你推荐完善」。定：
①科研工具加「实验方式」（计算 / 实验室），实验室模式由人做实验，AI 只写协议、处理规则、登记数据、做质控，不编造测量值；
②定量文献的数据抽取表（列由项目规则定，末两列固定出处与页码）；③定稿前检索超 14 天给「更新检索」入口，走退回补料；
④Word 批注由 Mesa 抽成意见清单，AI 分类并改本步能改的，其余走退回或交人；⑤初稿默认一段对话顺序写、先定写作规范、引言结论最后写，
只有综述初稿声明分路且默认不勾，分路必须带写作规范并统稿（用户问一致性后改，取代「一两百篇就分路」的说法）；
⑥小项：图形摘要、选刊候选、数据处理分探索与确证、学位论文多项研究按研究分组（不复制步骤）、投稿在原项目追加、LaTeX 模板改名为排版已有稿件。
细则：设计稿 `docs/design-research-completion.md`，pipeline.md「科研流程补全」节，AGENTS.md 产品决策同名条。

### 2026-11-06 · 流程贯通推到全部科研模板

用户：「其余的科研步骤也根据这样合适的完善」（同日先说「也不用他的说法当作宗旨，主要是进行正确合适的完善」）。回头 / 跟进 / 链 / 资料全貌的机制本不认模板，
这一轮只补按步骤类型该不同的地方，定：①步骤按技能槽与专属产物归类（`step-kind.ts`），回头 / 跟进开场话按类补一句做法（清洗改规则重跑、实验只重跑受影响组合、
分析脚本重出、写作只改受影响段、定稿重跑核对）；②补料链对会重跑实验的步骤默认不勾；③资料全貌给实验矩阵、清洗待裁决、分析图与结论条目计数；
④任务书固定一句：下游发现上游产物有问题不改上游交的文件，写进报告、提醒人点退回（悄悄改等于绕过上游那一步的评审）。否决给其余模板硬造覆盖检查式预填。
细则：设计稿 `docs/design-flow-weave.md` §8.1，pipeline.md「综述回路」节「推到全部科研模板」条。

### 2026-11-06 · 流程贯通：从哪一步都能回头，回头一次跟到底

用户看过「回头只在已保存步骤、聊天回头不可靠、下游逐步点、没有全局一页」的核对结果后：「这一块是做完善了吗……有一个可以掌握全局的感觉，
而不是被步骤钉死。论文是一个不断打磨的过程，我之前想简单了，经常要回去补充文献、精读笔记、修改大纲」；看过方案后「按这个方向做」。定：
步骤是轮流打磨同几份资料（文献库、笔记、大纲、稿件），不是一次过的关卡。①任何入口开一轮前先并入项目最新内容，「待跟进」改按最后一次并入判（本步保存不算并入）；
②项目助手可起草补料单，人点才发；③步骤做到一半也能退回；④补料单可勾一条下游链，上一步保存后下一步自动跟进，每步仍评审保存——
**推翻 2026-11-05「跟进逐步点」与同日上一条「一次确认连着跟进暂不做」**（「进行中退回」同样由暂缓转为做）；⑤项目页「资料全貌」。
同日上一条里「给上游的反馈」预填、「从综述章节找」专门勾选、对话里的话转项目知识仍不做。否决合并前三步为一个工作区（丢每步评审、换 AI、分路）。
细则：设计稿 `docs/design-flow-weave.md`，pipeline.md「综述回路」节「流程贯通」条，AGENTS.md 产品决策同名条。

### 2026-11-06 · 步骤之间的交接：项目知识全给到流程步骤，回路扩展先不做

用户转来一位用户对英文综述的反馈（步骤之间没法来回、各步对话的信息是不是像豆包那样共通、节点衔接与步序还能优化），讨论中用户：
「也不用他的说法当作宗旨 主要是进行正确合适的完善」。核对后定：
① **步骤之间靠文件交接，不靠对话记忆**：各步是各自的对话，交接走上游产物、评审意见、任务书「已定方向」与项目知识；
项目内互相留言只服务同时开着的几件活，顺序推进的步骤回头走「退回上一步补料… / 跟进上游的新增」。
② **项目知识是每个项目的全局记忆，流程步骤要拿全**：此前任务书只带「已定 / 不做」（最多 15 条），人在「项目长期知识」里手写或改过的条目
（分类「人工维护」）流程步骤看不到、只进问 AI / 目标等入口——改为全部有效、来源没变的条目（最多 30 条，旧知识原文截断附末），节名改「项目知识」；
修订保留原分类；研究档案按设置开关一并写进任务书「研究档案（跨项目）」。
③ 补料轮开场指令指给 AI 看大纲与可写点；退回弹层按退回目标换说法（退回大纲 / 初稿不再问「补多少篇」）。
④ **暂不做**：下游报告固定「给上游的反馈」预填补料单、步骤进行中就退回、「从已下载综述的对应章节找文献」专门勾选、把对话里说过的话转进项目知识、
一次确认连着跟进——回路还在未发布版里、没人真用过，发版后按实际使用再议（「一次确认连着跟进」仍按 11-05 拍板需重新拍板）。
细则：pipeline.md「人工请求」决策账本条与「综述回路」节。

### 2026-11-06 · 官方账号线路体检：看结果不看配置

起因：用户把官方账号出口接到一条固定的英国住宅线路，两地实测一整天，暴露出设置里代理端口早已失效没人知道、端口活着但下一跳断了、
规则分流下出口随域名变、代理软件自己把节点塞进别的分组、长对话变慢被误认作网络慢。用户看过设计稿 `docs/design-outbound-route.md` 后拍板「§11 全部按建议」：
官方启动前预检被拦下要问一句；出口类型只做按钮、默认不查；中转启动继承的 shell 代理只显示来源不改行为；Mesa 普通终端标签不注出网代理；后台复查只在有官方会话运行时。
一期落地：设置 → 网络「线路体检」卡 + 官方启动预检（取代同一件事的 `proxy_down` toast）。不变的旧拍板：不当代理客户端、不建本地反代、官方连不上不回落中转。
2026-11-07 用户拍板补原生 IP（RDAP 注册国家对比所在地，随「查出口类型」一起查，只提示不改判定）；第三方风险分 / 黑名单 / 时区仍不做。
细则 profiles.md「线路体检」。

### 2026-11-06 · 内置技能新用户一键装：上手向导 + 开工弹层「现在装上」

用户问新装 CLI 时内置技能会不会自动配置。核实：播种只进 Mesa 技能库、各 Agent 开关默认关；开工弹层已有必需技能分发检查（拦开工），但新用户第一次开步就被拦、要跳技能页。用户拍板两处一起做：
上手向导「接上 AI」接好后，每家已装且接好的 Agent 给一张「把 Mesa 内置技能装给 X」卡，人点才写；开工弹层「开工前要处理」块加「现在装上」，只装本步没就绪的技能。
仍不在播种、装 CLI 或开工时静默分发（写 CLI 目录须是用户显式操作）。细则：pipeline.md「有研究流程不用项目技能池」条。

### 2026-11-06 · 沉浸阅读划词翻译只留浮窗

用户「翻译这里叉掉会残留这个，翻译整体的 UI 需要优化，包括钉住和悬浮」，在「只留浮窗 / 浮窗可停右栏 / 保持两种只修毛病」里选「只留浮窗」。定：
划词翻译只有一个浮窗，和对照窗同一手感（拖表头换位、拖右下角改大小、尺寸记住），弹在原文段下方（放不下放上方）、不压原文；
× 彻底关掉，不留横条、不留「译」悬浮球；PDF 顶栏「译文 N」再打开；历史在窗里列。同日用户追问「没有悬浮球不是就不能收起了」后先加「—」收成原处小标记，用后改口「还是用之前的悬浮球代替这个标记吧，点悬浮球控制收起和展开，比这个方便，悬浮球的 UI 用 Mesa 图标风格」，定：有译文时浮窗左侧挂「译」悬浮球（Mesa 图标样式），点球收起 / 展开、窗开着球也在，× 关掉连球收掉；做出来球与窗各自定位后用户又说「这个翻译窗口不能随着悬浮球动啊 整体做好了啊」，定为球与窗一体（球贴窗左侧，拖谁都一起走，新译连球带窗摆到原文段旁）；「—」与小标记撤掉。收起 / 关掉后再开都回原位置。否决右栏原位档与「钉在 PDF 上（悬浮球）」两档摆位（三种「关」法各留一样东西、钉住与悬浮分不清）。
细则：terminal.md「译文浮窗」。

### 2026-11-06 · 开工弹层能选权限；Claude 计费说明中文卡 + 可选自动略过；不用气泡推完全访问

HER 精读时 Claude Code（经智谱网关、帮我批准）中途弹英文「auto mode 分类器计费」说明，按回车前这一轮停着；用户「不懂的用户弹出这个可能不知道怎么解决」，
又问「改成完全权限是不是就会避免很多终端交互，要用气泡提醒用户吗，还是增加一个自动权限」，看过分析后「照建议一起改」。定：
① **不用气泡推完全访问**：气泡只教快捷键一类「绕远路」，劝人放开权限等于替人做安全决定；完全访问也省不掉 Claude 的提问、信任文件夹，自己还多一屏警告。
② **开工弹层「权限」一行改成可选**（推翻 2026-09-15「不做成选项」）：请求批准 / 帮我批准 / 完全访问三档（这家没有的不列，一档原生参数都没有的照旧按本机设置），
预选 本项目上次 > CLI 本机设置 > 帮我批准；完全访问要二次确认、不记成项目默认；只加在这次命令行，不改 CLI 配置。
③ **计费说明认出来换中文卡**（「不用处理」+ 网关名），可点「以后自动略过」，之后由 Mesa 替人按回车——只认这一条（照 CLI 原话回车不改任何设置），
设置「AI 与 Agent」能关；不写 `~/.claude.json` 的确认时间来压掉它（CLI 配置只读）。
④ 要按回车才继续的通知算「在等你」（进收件箱与系统通知），勾了自动略过的那条不算。
细则：terminal.md「认得出的通知」、agent-binding.md「开工弹层的权限档」。

### 2026-11-06 · 精读对话按篇接回、侧栏默认不列

用户「精读笔记的会话多了列表很乱，侧栏只保留重要的会话和用户自己发起的对话，这种会话隐藏起来，项目菜单设置显示，还是放在对应的位置（文献精读那里）；之前精读过的文献应该直接打开之前的会话」。定：沉浸阅读对话一篇一段，再点这篇精读接回上次那段；侧栏、工作台、任务卡默认不列精读对话，项目菜单「显示精读对话」按课题打开；认精读对话只认 Run 记录、不认标题（原标题提示在自动起名后失效，是漏进侧栏的根因）。「对应的位置」落在文献的「精读 / 继续精读」与沉浸阅读入口本身——点它就是那段对话，不另加对话列表。细则 terminal.md「阅读会话按篇一段、侧栏默认不列」。

### 2026-11-06 · 项目助手这一串失败的三个根源，按根改

用户「所有这一系列的失败源头是什么，我不可能一个个修」→ 看过分析「按这三条改」。定：① 项目助手派出去的目标改走**后台无头运行**（同定时任务，在隔离副本里按目标声明的权限跑完进待验收，不经交互终端，信任菜单 / 终端确认这一类卡死整体消失；交互终端仍留给桌面上想看过程、插话的活）；② 「卡在哪」只有一个出处 `run-blocker.ts`，十几个判断归一，加十分钟没出字的兜底，消费方只读它；③ 话与事实分开：项目助手回答里声称自己做了动作的句子显示前换成如实说明，结果只由 Mesa 按记录说；派活链加端到端测试，交给用户前先跑通。细则 pipeline.md「项目助手接活」、terminal.md「卡在哪」。

### 2026-11-06 · 项目助手只读查看的 Claude 工具改白名单

Windows 实测 Claude Code 开着 PowerShell 工具时，只读查看的黑名单禁不掉它（用户设置里放行过的命令 -p 里不经审批即可写文件），同一份工具表里还放行着建 worktree、定时任务、发消息等。
项目助手定位为项目 bot（调度台）后仍「自己永远不写文件」，只读查看还放宽到起草派活单前、用得更多；用户看过建议后「做吧」。定：Claude 只给 Read / Grep / Glob、不加载用户 MCP，
2.1.186 以下退回补全的黑名单；Codex 只读沙箱 Windows 实测拦得住，不动。细则 safety.md「各 CLI 会话/配置目录一律只读」条。

### 2026-11-06 · 信任文件夹进「等你的事」、经手机可点；PDF 打开宽度改四成半

飞书真机派活后发现目标停在 Claude Code「是否信任这个文件夹」、调度台与手机都看不到；用户「两项都做」：停在信任菜单算等你的事、调度台可点；手机上只对经项目助手派出去的活给信任按钮（仍是人点、读屏核对后选上，不自动信任），其余只提醒——动作分级多一档 `trust_folder`（tap，限派出去的活）。同日用户反馈打开 PDF 右栏太宽：PDF 自动放宽由约六成改为四成半，「专注内容」仍约六成；对话里列表形式的 PDF 路径剥列表符号再认。细则 pipeline.md「项目助手接活」、terminal.md 右栏条。

### 2026-11-06 · 项目助手调度台、动作分级、飞书通道与总助手

用户问项目助手能否像子 bot 统筹项目里的会话、能否在手机上做主 bot 派指令并在 bot 里回会话的问题、要不要服务器；看过分析后「所有按照设计需求安排，直接做」。定：三层（总助手 → 项目助手 → 工作者），项目助手不是常开会话、身份是 Mesa 保管的状态；调度台收「等你的事」就地回、原路原话转达不经 AI 改写；动作分级 auto / tap / desktop 为唯一真源，手机只做前两档；**改写 10-20 手机定位的一部分**：经飞书机器人长连接（Mesa 主动连出、不自建服务器），手机上可做 tap 档，确认命令 / 采纳 / 写回 / 删除仍只在桌面，网页采集口不变；接受会话摘要与问题经飞书外发（密钥与文件正文不发）；机器人由用户自建、配对要人点开始、只听绑定的一个人；总助手只路由与汇总、不跨项目搬数据、不靠 AI 猜项目。设计稿 `docs/design-assistant-dispatch-desk.md`，细则 pipeline.md「项目助手接活」、safety.md「飞书通道」。

### 2026-11-05 · 项目助手：记录与记忆分开、派活回音、三期

用户问项目助手的对话要不要都留、和新对话的区别、怎样真正像个助手，看过分析后「按你推荐的全部做完善」。定：问答记录照留、满 200 轮只丢普通问答，派过活的轮次与回音不丢；记忆走项目知识——用户说出以后都要照办的偏好，项目助手起草「以后照这样办」，人点了才记进「已定 / 不做」；派出去的活做完 / 失败 / 停了，项目助手补一条进展、进收件箱新类「项目助手」，不弹窗不发系统通知；三期「存成我的任务」「内置另存为我的版本」「做成定时任务」（走新建巡检技能，定时任务必须挂技能）。参数按字面预填、不另调 AI；常开会话提速仍不做（11-04 否决口径）。细则 pipeline.md「项目助手接活」。

### 2026-11-05 · 项目助手接活一期落地：§9 八项按建议定，内置科研任务单独成类

用户「按建议定并开工」：设计稿 `docs/design-assistant-intake.md` §9 八项全部采纳——窄放开「不自动推荐任务包 / 技能」（只在用户自己提需求时、只写在草稿里、人能改）、起草前允许只读查看（11-04 只限查错，放宽到接活）、项目地图进快照（只列文件不读内容）、一张单多交付物不做自动链式派活、最多问三问、实验记录不定格式、编程项目不在本稿、先做一期。落地时改一处：组会汇报 / 进展周报 / 实验规划不写成流程模板（选中会把整条流程换成一步），单独成「内置科研任务」（`builtin-tasks.ts`），只用在派活单「按任务」与科研项目新建目标；「另存为我的版本」挪到三期。科研通则唯一出处 `RESEARCH_ORDER_RULES`。细则 pipeline.md「项目助手接活」。

### 2026-11-05 · 综述精读第一轮改为「综述精读 + 研究论文全部速读」，不标「核心」

用户追问同日定的「第一轮只读综述 + 核心篇」：核心怎么定（检索时 AI 只看了标题摘要，一篇没读、大纲没定，等于猜）；不把所有论文读一下总结，怎么有大局观（综述只到它截止那年，之后的新工作正是研究论文）。定：综述照旧精读；研究论文全部速读进一张 `notes/skim.md`（一篇一行，速读表即整批文献的大局），不建单篇笔记；取消「核心」标记，要写进正文的篇由大纲覆盖检查按章节「补读」点名精读，只速读过的在大纲里算仅线索。否决：只读综述 + 核心（无大局、核心靠猜）、维持全量精读（框架没定就全读，花费大）。细则 pipeline.md「综述回路」、设计稿 §7.3。

### 2026-11-05 · 项目助手接活：范围内的需求都接住，不按场景补浅层功能

用户设想「实验数据和实验记录放进项目，让项目助手总结进度和现象、规划实验、画图、准备组会」，听完分析后补充：「这不过是一个方面，科研需求很多，不要补浅层的，而是项目助手可以接住用户的任意需求，或在范围内的所有需求」。定（方向）：不为组会、周报、实验规划等场景各加专门入口；项目助手把需求分到问 / 做 / 定 / 常做 / 改流程 / 范围外六种去向，「做」先看材料、问清楚、再起草与目标同字段的完整任务合同（派活单 v2），人点才派；所有科研单子带同一套通则（数字由脚本出、结论标出处、规划只给候选）；深度靠「存成我的任务」与项目知识由课题组自己积累，Mesa 只出通用能力。实验记录不定格式。仍守 11-04「项目助手自己不写文件」、「AI 提议、人批准一次」、不做模型路由。细则与待拍板项（窄放开不自动推荐任务包、起草前只读查看、项目地图等八项）见设计稿 `docs/design-assistant-intake.md` §9。同日用户问「那些科研任务不做了吗」后拍板：组会汇报、进展周报、实验规划照做，但做成内置模板（`pipeline-presets.ts`，能另存为我的版本），不做专门入口；提前到一期，同期带精简版能力清单（内置模板、我的任务、已装技能），供项目助手起草时点名。

### 2026-11-05 · 科研做图方向：示意图走图纸出可编辑 PPTX / SVG

起因：用户转来同行聊天——用 skill 从大纲做带大量中文的图形摘要、把生成图转成可编辑 PPT、「Origin 有点落伍，Python 画完到 Adobe 拼图」。
调研 GitHub 高 star 项目（image-to-editable-ppt、AutoFigure-Edit、PaperBanana、K-Dense scientific-schematics、schematic-figure、scipilot）后出设计稿
`docs/design-research-figures.md`，用户「都按建议定」，八项定：一个 `schematic-forge` 管全部示意图；PPTX + SVG 都出；SVG 渲染进 `mesa_helper`（resvg）；
「科研工具」示意图字段默认图纸；构思阶段允许人要时出效果参考图；人改过的文件为准定为铁律；复刻模式放三期、只给能看图的模型、不接第三方 OCR；Origin 维持现状。
取舍：主路是「大模型写图纸 + 出图模型只画无字图标」，否决「出图模型出整图再拆」作主路（字靠识别、重依赖、贵）与模型打分门槛（与核验不打总分冲突）；
不做 Mesa 内画图编辑器（沿用 2026-09-20 裁图界面口径）。细则 pipeline.md「科研做图」。

### 2026-11-05 · 综述前三步改成可来回走的回路

起因：用户试用综述流程后说「前三步是一要不停循环的过程」，想在大纲不满意时回到检索补文献，并先读综述找可写点再定框架。设计稿 `docs/design-review-loop.md`，用户「按推荐拍板」，六项定：回路 = 退回补料 + 跟进上游 + 轮次留痕，不造新引擎、不自动连跑；跟进逐步点，否决「一次批准一路到大纲」；综述模板精读第一轮只读综述 + 核心篇（改写 2026-09-24 全量精读在综述模板上的口径，论文 / 学位论文不动）；大纲改一问一答六问，取代「先报候选再融合」单问；轮次只看不回滚；存量项目经升级提示、人点才改。另定：可写点由 AI 给证据、不判能不能写，指令不写「必须创新」。分三期落地。细则 pipeline.md「综述回路」。

### 2026-11-05 · 沉浸阅读加「对照窗」对照着看图

用户：读文献时图一般在后面几页，想对照着看。定：把图钉成 PDF 栏上方的浮窗（正文照常滚、窗不动），入口是正文 / 笔记里的图号和圈选「钉住对照」；否决再开一栏并排的第二个 PDF 视图（三栏已挤）。分两期，第一期整页定位到图注 + 圈选钉住，第二期自动裁图与悬停预览。细则 terminal.md「对照窗」。同日用户看了第一版嫌关在 PDF 栏里太小，选「阅读区内自由浮窗」：挂整个窗口、可拖到笔记 / 对话栏上、默认窗口一半宽；否决独立系统窗口（另开 webview、跨窗口联动代价大）。

### 2026-11-05 · 侧栏加「项目内置顶」，流程对话自动钉在课题最上面

用户：科研流程发起的检索 / 精读 / 大纲对话要一直留在侧栏、随时接着沟通，现在混在课题下按最近活动排、被新对话挤进「显示更多」；要一个项目内置顶，形态不必照分叉。定：会话带 `stepName`（工作区命中流程步骤）的自动进课题最上面一块，按开工先后（即流程顺序），行尾写步骤名；其他对话经 ⋯「在项目里置顶」放进来、行尾一枚图钉；这块全列、不进段数限额；人手取消的流程对话记下来不再自动钉。与树顶跨课题「置顶」并存不合并（钉到那里的不在课题下重复列）。只记本机 localStorage。细则在 `src/sidebar-chats.ts` 与说明书「侧栏里的对话」第 7 条。

### 2026-11-05 · 雷达「积累」从卡头抽屉改成单独一块

用户看到积累抽屉挤在新命中上面、没有底板，三个方案（单独成块 / 同块分页签 / 保持抽屉只理样式）里选单独成块：新命中上面一块「我的积累 · N 篇」，样式同新命中，块头折叠、按项目记住，卡头「积累 N」去掉、入口只留一个。细则 pipeline.md 双台账「运行期规则」。

### 2026-11-05 · 文献雷达命中后加一次性引导气泡

用户：雷达推送后不知道该做什么（挑文献加入积累、下全文、先读写笔记）。定：积累清单还空时在第一条命中下面出一次气泡，三步说清，出着时行内操作常驻；加入过一篇或关掉就不再出。例外于气泡规矩「不首次即弹」「一次打开只出一条」。细则 design-system.md 一次性提醒气泡「第七条」。

### 2026-11-05 · 确认弹窗文案改短，不写内部机制

用户看到雷达采纳确认四行多，要求把同类弹窗全简化。定：一句问句当标题，正文最多一两句只写人在意的后果，不写内部机制、不以「继续？」收尾；
不可恢复、会中断运行、会覆盖人改过的内容必须写。当日改了约四十处。细则 design-system.md「确认框文案要短」。

### 2026-11-05 · 项目助手改右侧常驻侧栏

用户看着项目助手抽屉问「该如何设计还是保持这样」，分析后说「可以」。定（取代抽屉形态）：够宽时右侧常驻、不压暗不挡页面、跨页留着、项目页换项目跟着切、宽度可拖记本机；窄窗仍是浮层抽屉。按钮跳转与开任务面板不关常驻侧栏。提问附「用户此刻在看哪」，带截图按说明书 + 项目记录一起看。细则 codex-style-ui.md 项目助手条。

### 2026-11-05 · 积累进检索只认开工快照、全部进纳入清单；项目定时任务页只列本项目

用户在走 HER 综述前提出：定时任务（雷达）攒下、写了笔记的文献在检索时要纳入，开工后不再纳入、不影响后面的工作；空的定时任务页太复杂。
定：开工快照无论积累空不空都写，Agent 不回落读活文件；积累里每篇都写进 included.json、Agent 不排除（同 Zotero 导入），已有笔记注明；
项目「定时任务」页签不再列其他项目（总览在工作台右栏），空态只留一句说明 + 示例。细则 pipeline.md「开工接驳与进料冻结」。

### 2026-11-05 · Agent 分工页：看得出「到底用谁」，「跟随默认」只说一次

用户走 HER 综述时问这页排版要不要改。两列名册的版式（09-11 定稿）不动；拍板改四处展示：标题改「本项目用哪家 Agent」与页签对上；
默认那家排第一；没设默认时如实写「开始或开对话时再选」，设了就在未指定的卡里写出实际会用的那家；右上角标签只给「已指定 / 已失效」。
不改解析塔与操作位置。细则 design-system.md「项目 Agents 两列名册」。

### 2026-11-05 · 英文综述检索步：核心问题前移、问纳入规模、任务书只带相关段落

用户走 HER 综述逐条过检索步任务书后拍板按顺序全改：核心问题从大纲步前移到检索步（主题只是领域名时先提候选）；标准四项给默认建议值，
同一条人工请求问纳入规模（精读全量精读的决定不变，规模在检索步由人定）；缺全文的篇数与后果在收尾时说清；任务书去掉与本步无关的
G1 选题关卡、系统综述套话和写作红线，停工规则不再引用简报没有的原话。细则 pipeline.md「英文综述检索步」「任务书只带与本步相关的段落」。

### 2026-11-05 · 「模型 · 思考」菜单点开只显示思考强度

用户看截图：「打开仅显示思考档位，模型选择以及更换 agent 你来设计怎么出现和排版」（参照一张只有档名大字 + 「连接 · 模型 ›」+ 滑块的小卡）。
定：主屏只有思考强度（大字当前档 + 「M · 连接 · 模型 ›」一行 + 滑块），模型屏（最近搭配 / Agent · 配置 / 模型名单 / 手填）与换 Agent 屏逐层点进，
各屏左上返回上一层；选完模型回主屏。同日用户问底部「发第一句时按这里的选择接回这段对话」是干嘛的，定：删去这句，接回旧对话时主屏那一行前缀「接回用」，「Agent 不能换」写在换配置那层。取代 10-17「一个单栏菜单从上到下列全」的排法（单栏、同形、三种情形共用仍成立）。细则 design-system.md 对话页 ①。

### 2026-11-05 · 工作台按「要你做什么」重排，项目助手按需出现

用户看工作台截图问「项目助手和时间为什么空那么大」「这个工作台该如何优化」，看过分析后说「全部按你的思路改」。定（取代 10-27 项目顺序跟侧栏、
11-04 项目助手在项目头常显）：外框宽度不变（10-29「宽度用之前的宽度」仍成立），大屏分两栏——项目在左、右栏放等你拍板与定时任务（同日比过 960 居中 / 1080 靠左 / 两栏三种对比页后定）；项目按要你出手程度排（等你 > 在跑 > 手上在做，同档按侧栏顺序）；
只落后基准的分支不单列、项目头写「需同步 N」；什么都没在动的项目收进末尾一行；项目头时间只在收起时写；项目助手在页头放一个全局入口（先选项目），
项目头上的改为悬停露出，有卡点时常显并写「问问怎么回事」。同日「拆成几路做」改名「拆成几个目标同时做」、并进记目标那一行，对用户只说「目标」。
细则 codex-style-ui.md「工作台」与项目助手条。

### 2026-11-05 · 「跟 AI 商量一下」改苏格拉底式提问，并用气泡主动引导

用户走英文综述时提出：要引导人先点商量，把自己的想法问进任务书，成稿质量更好、更贴合他；按钮旁的说明小字显得界面乱，不要。定：
开场指令改为苏格拉底式（一次一问、先开放再追问、答不上来给选项并推荐、每定一件复述确认后写「已定方向」、不问模板已定的流程细节）；
各步提问方向只进开场指令、不在步骤卡上摆话头；引导用每个项目一次的气泡，不加常驻说明。细则 pipeline.md「商量走苏格拉底式提问并主动引导」。

### 2026-11-04 · 项目助手：项目里唯一的「问」入口，只解释不动手

用户：「科研流程步骤太多，能否在工作台做一个总控 AI，有不明白或者哪里出错的可以问」，补充「不知道哪里出错更可能是 Mesa 的问题，用户无从知晓」，
随后拍板名字叫项目助手、连接走 Agent 分工专属绑定、问答记录要存、两期一起做。定：
- 问进度、查报错、问规划、要修复建议都在项目助手问；显示与操作不搬家（任务面板、步进器、收件箱、拆成几路做、商量对话照旧），它只给跳到原入口的按钮，人点了才发生。
- 不恢复 11-03 删掉的协调对话：不开终端、不自己探、不派活、不传话；每问一次由 Mesa 拼项目快照、无头调用一次。不替人回答人工请求 / 决策项 / 评审采纳（「Mesa 不替人自动回答」照旧）。
- 为让「Mesa 的问题」看得见，前端统一接住失败的后台调用，按参数路径归到项目记下（Mesa 出错记录）；步进器加「出错了」、任务面板写出错原因、工作台项目头加卡点行。
- 出错记录与问答记录放配置目录、不进项目 `.ccode/`（那里每多一个文件要同步忽略规则、合并判定与保存排除表）；代价是不跟项目换机器。
细则 `docs/design-project-assistant.md`，槽位 agent-binding.md，入口与按钮 codex-style-ui.md「工作台」。
同日追加：项目助手要有生动的卡通形象（用户否决「直接用应用图标」与「只有头的简笔形象」），定为原创「小桌」——活过来的小工作台（Mesa = 西班牙语「桌子」），
深浅主题同一套、平面零投影，问着 / 答完 / 出错有动作，没在问时按本地时间换样子（夜深盘腿睡）；全站唯一的角色形象，只用在项目助手。细则设计稿 §11。
同日再追加（用户：「问怎么换模型也要看项目记录吗」）：问题先在本地分流，怎么用 Mesa 只翻打包进后端的说明书、问项目才拼快照、打招呼什么都不带；
由此说明书成了项目助手的知识来源——改说明书标题 / 段首引导句要跑 `cargo test project_assistant`（AGENTS.md 项目助手条）。
同日又拍板：问出错原因时让它在项目里只读查看文件（改了「正文不交给它」的约定），只开 Claude Code / Codex（进程级只读 + 不落盘），别家只看记录。
同日再拍板（用户：「能不能像 Grok Bot 的子 bot 那样真正干活」）：三选一定「它起草派活单、人点一下就派」——交给那一步的 AI（留话 / 接回对话）或另起目标（隔离副本、验收）；
否决「项目助手自己直接改」（绕过隔离与评审）与「派活不用问」（即 v3.5 否决的不经批准拆工，前提仍未就位）。细则设计稿 §11。
同日再定：只读查看项目文件**不加开关、不加首次提示**（用户：科研步骤里干活的 AI 本来就读项目文件发给服务商，项目助手用的是同类连接，没有多出一种外发）；说明书写清读哪些、不读哪些。
项目助手改为全局宿主，项目页、步进器「出错了」、红色报错提示都能叫出；派活进度接回卡片与快照；AI 在对话里自己说出错也进卡点。细则设计稿 §11。

### 2026-11-04 · 模板全局设定的选择题改点选，「去向」排第一

用户走英文综述时提出设定屏五项都要照着灰字自己打字、「综述深度」看不出两档差在哪。定：括号里是几个短选项的设定画成点选 +「其他…」，
说明 / 示例类照旧输入框；综述深度画成两张带白话说明的卡片、只能二选一（检索步按原文认档）；目标篇幅改成常见范围点选；「去向」排第一
（它决定篇幅、文风、深度），选「投期刊」追问可选的目标期刊并进同一行答案。存盘仍是「问题：答案」一行，下游读法不变。
同日追加：设定屏只写给人看的「选了会怎样」，「篇幅不是凑数」「严格检索不等于系统综述」等给 AI 的纪律不上这一屏（留在任务书与技能）。
细则 step-panel.md 第三节第 4 条、`src/setting-choices.ts`。

### 2026-11-04 · OpenCode 1.x / 2.x 两版都支持，以 2.x 为主

OpenCode 2.x（npm `@opencode/cli`）换了包名、启动参数、会话表和服务形态，npm 的 latest 仍是 1.x，Mesa 原先遇到 2.x 就拦下启动。定：过渡期
两版都支持，按 `--version` 大版本分开走（`agents::opencode_v2`），以 2.x 为主——新能力先按 2.x 做、1.x 保持能用；不做 1.x / 2.x 共存
（同命令名、同一个会话库，2.x 迁移后回退 1.x 大概率坏）。由此定下的规则：① 2.x 启动与无头调用一律私有服务（`--standalone`，开旁路时换成
Mesa 自起的 `opencode serve`），禁止连共享后台服务——那里内联配置被忽略、带密钥的配置会留给别的客户端（safety.md 同名条）；② 只讨论在 2.x
上写顶层权限，对所有 agent 生效，恢复的对话也兑现，代价是这段对话里切到 build 也改不了文件；③ 2.x 交互界面没有分叉，按不支持；④ 更新跟着装的
大版本走，全新安装暂仍装 1.x；⑤ 金丝雀另有 `opencode2` 一份基线（暂只 macOS）。细则 matrix §5「OpenCode 2」行与 §14、
`scripts/cli-canary/README.md`。

### 2026-11-04 · 金丝雀加「上游通道雷达」：上游新出结构化通道时主动提醒

用户：「想跟进各个聊天层能不能更接近上游，但不知道怎么办；今天才知道 Kimi 能做旁路，这个也帮我解决。」Kimi 2.4.0 的更新日志写了
OSC 7501，金丝雀当时没取 Kimi 的更新日志、也不看这类线索，Mesa 隔了几版才偶然发现。定：金丝雀每天看三处线索（伪终端探询、`--help`、
更新日志），与 `scripts/cli-canary/upstream.json` 里每家每条线索的结论（用上 / 不接及原因 / 未定）比，新线索**不算红**、CI 开 / 追加
issue 且同一条只提醒一次；结论由人（或 Agent 评估后经人）写，不自动采纳。同日接上 Kimi 程序状态、Codex 会话内切换即按此流程。
细则 `scripts/cli-canary/README.md`「上游通道雷达」、design-chat-fidelity.md 规则 5。

### 2026-11-04 · 网关库一键配置各 CLI

用户要求网关库加一键配置：给每个已装 CLI 在一个网关上各建连接、模型用各家最新的，单厂商网关（智谱、Kimi）全用这家。拍板：
已有连接不动、一律另建（名单完全相同的后端本就拒，预览标出）；每条放旗舰加同家轻量各一个；只建连接，预览里可勾设为 Mesa 启动默认，不写 CLI 全局文件。
用户原想 OpenCode / CodeBuddy 按「跑分评价高」挑厂商，因与「不做模型研判」冲突改为：名单放目录里各家最新旗舰、按目录出现顺序、默认由人在预览里选。
「最新」只按型号版本号比；聚合网关上原厂 CLI 配原厂模型、缺这家就不配不顶替，Cursor 不配。细则 profiles.md「一键配置各 CLI」。
当日追加拍板：入口加到网关库列表行；名单从「旗舰 + 轻量」改为**最新一代整套产品线**（用户：「最简单就是各家官方的推荐模型，Claude 那四款最新的」）——
不内置官方推荐表（会过期），按目录现算「同一大版本、每条产品线最新一款」；上一代的轻量款不配（用户：grok-3-mini 不是最新就不需要）；
名字看不出的轻量档（gpt-6-luna）按同代单价认，价格是能力库事实字段、不算研判。
再追加拍板（用户：「应该一个模型一个槽位，不然怎么替换；但模型多了槽多了也不美观」「原本的设计是网关后面点一键设置，是一个弹窗，选完之后配置动画直接配置好」）：
入口改为弹窗（列表行魔棒原地弹出，编辑页留一个打开它的入口，不再是折叠块）；名单一个模型一个槽，用可换行的小胶囊而不是每个模型一行下拉——点胶囊换（可搜索）、× 去掉、＋ 加一个、「设为默认」挪到第一个；点「建」后逐家转圈→打勾。看过实物后用户：「这个 UI 太乱了」——改为模型名平铺不画框、一行最多露 4 个其余收「+N」、多厂商行未定默认时只露一格「选默认模型」、协议列移进悬停提示。细则 profiles.md「一键配置各 CLI」。

### 2026-11-04 · 已核对 CLI 版本改为联网前移

用户问「CLI 比核对过的新就不替人按，会不会 CLI 没实质变化、体验却直接下滑」，拍板按推荐改：核对版本原只随包，Claude Code 几乎天天发版，
装好的 Mesa 一两天后就一直「未核对」。改为后端半天一次取 main 上的金丝雀基线，**指纹与随包基线完全一样才认更新的版本**，指纹变了照旧降级
（main 为新画面改过的代码旧包没有）。否决「去掉版本闸门、只靠读屏严格匹配」：保留 CLI 真改版时提前降级这层保护。
细则 design-chat-fidelity.md 规则 3、terminal.md「按版本降级」。

### 2026-11-03 · 去掉协调对话：进展、留话直接在工作台，拆分方案改为工作台无头调用一次

用户点验时问「这个协调会话是干嘛的，还要重开一个终端」「这个问答直接放在工作台是不是更好」，「按推荐改」拍板：进展与留话用不着 AI——
任务面板直接列改了哪些文件、人直接给某段留话（与 Agent 间留话同一条送达 / 撤回链路）；只有拆分要 AI 判断，改成项目分组下「拆成几路做…」
写一句、带项目概况无头调用一次出方案，方案卡可「让它改」。理由：一段一直开着的对话 + 一个终端标签只为转述 Mesa 已有的记录，绕了一圈还占注意力。
「只起草、人批准一次」、跨项目不直连、并行三层不变。细则 agent-workbench.md「项目内协作」、设计稿 §11。

### 2026-11-03 · 本机没配 git 署名时 Mesa 代填，agent 提交失败不重试

用户反馈：文献检索退回修改后 agent 在 Windows 上提交失败（Codex 沙箱写不到主仓 `.git/objects`，且没配 `user.name/user.email`），
「保存进项目」因工作区有未提交改动被拦。用户拍板「改吧」：①Mesa 自己发起的提交 / 合并在得不出署名时只用 `-c` 代填缺的那项，不写用户
gitconfig、配过的不覆盖；②任务书收尾节让 agent 遇权限 / 署名失败不重试、不改配置，人在评审页提交。否决「任务书让 agent 不提交」——
步骤是否做完靠 agent 的提交判定。是否给 agent 沙箱开放主仓 `.git` 写权限另议。细则 safety.md「应用内提交 / 合并没署名时代填」。

### 2026-11-02 · 根目录稿件的 quarto 输出目录写 `output`（数据处理报告渲 Word / PDF）

用户授权「全权处理、代为批准」后由 Agent 定：数据处理的 `analysis-report.md` 在项目根（科研论文读它的根目录位置，不挪），要渲给业务方。
`--output-dir` 相对稿件所在目录解析，根目录稿件写 `output`、一级目录稿件写 `../output`，两者都落项目根 `output/`（macOS quarto 1.10.19 实测）。
AGENTS.md 规则加这一条例外；测试按稿件深度校验，最多一级目录。

### 2026-11-03 · 项目内协作四期：一步按数据分几路——同一工作区分片 + 收尾一路，先给精读，默认不分

用户对设计稿 §9 三件事「按推荐执行」：①同一工作区里分片、各路只写自己的条目、最后一路收尾写共享文件（否决「每路一个工作区再合并」——评审成本翻 K 倍）；
②第一批只给精读（每篇一份笔记）；③开工弹层默认不分，人勾了才分。几路由数据定，AI 不判断。细则 agent-workbench.md「项目内协作」、设计稿 §10。

### 2026-11-03 · 项目内协作：看一眼 / 传话 / 协调对话，并行规则改写为三层（`docs/design-project-coordination.md`）

用户问借鉴 Grok Bot「子 bot 会话间、项目间沟通」能做什么（本机 Grok Bot.app 0.78.1 包内代码核实：协调员 `send_task` 派活、
`peek_changes/runs/agents` 只读看、`work_landed/overheard` 分档回报），两次「按你推荐」定下：①项目内传话自动送达，留记录、可见、可撤回；
②协调对话只起草方案、人点一次开齐，不替人答人工请求；③跨项目不直连，只经研究档案或人转发；④**改写 v3.5「否决自动拆任务」**为并行三层——
Run 内部子 agent 不限制；Mesa 层拆分 AI 提议、人批准一次；免批准自动展开只限模板 / 任务包声明的可机械分片步骤；模型路由仍不自动。
理由：一刀切把 CLI 自带子 agent 也框进去，且「人亲手开每一路」本身耗注意力，与「少占注意力」冲突；评审成本、科研判断藏在拆分里、
共享产物冲突、花费与可复现四条风险仍在，所以批准与机械分片两道闸留着。先做一期「看一眼」（只读）。细则 agent-workbench.md「项目内协作」。

### 2026-11-03 · 任务包第四期：旧「我的模板」直接拆、内置模板不迁成包文件

用户说「做第四期」。取舍：①本机没有 `pipeline-templates.json`（GitHub 上的版本只是测试版、没有外部老用户），按「未发布不养闲机器」
**不写迁移，直接拆掉旧「另存为模板 / 我的模板」与 `list/save/delete_pipeline_template`**，用户自己的版本一律是我的任务。
②**偏离设计稿 §6「六套内置模板改成包文件随应用分发」**：内置简报仍在 `pipeline-presets.ts`（模板长度预算测试、withResearchTools、投稿分支
都直接吃它，迁成文件只是换存放处、不给用户多一样东西），只做「另存为我的版本」——包记 `based_on`（当时的内置步骤），内置升级时逐步比差异；
没改过的自动跟新版，改过的人逐步勾，没有「手动合并」第三个按钮（不勾 = 保留我的，部分勾 = 合并）。③差异比较的三份步骤一律经后端
同一套归一再比，前端不抄缺省值（不归一时六套内置全被误判「改过」，当日实证）。④导入的包首次加进项目前再确认一次随包文件，后端没确认就拒。
细则 pipeline.md「任务包」第四期条。

### 2026-11-03 · 任务包：用户自己定义专属科研任务（`docs/design-task-packs.md`）

用户问怎样借鉴 DeepSeek「一切皆插件」让用户自主定义专属科研任务，看过设计稿后「按建议拍板」。定下：①任务包 = 声明 + 文字 + 可选脚本
（参数、步骤合同、随包技能、核验脚本、可选触发），**不含跑在 Mesa 进程里的代码**——继续不做代码插件（不能自定义界面组件、不能新增事件来源种类），
脚本只由 Agent 在隔离副本里跑或作核验脚本跑。②**部分解禁 2026-11-02「科研包暂缓」**：本机自建、另存、导出 zip 分享放开；公开分发、市场、在线目录仍暂缓。
③包内核验脚本判「通过」一律降为待你判断，不得冒用内置五个核验文件名。④包只能加必问事项、不能减七类，改不动隔离 / 评审 / 核验三档 / 密钥 / 长度预算等不变量。
⑤不按任务特征自动推荐或套用包，包带的 MCP 只列推荐不自动装。⑥第四期内置模板也改成包，旧用户模板一次性迁移、不留两套。⑦先做第一期（另存为我的任务 + 参数）。
细则随各期写进 pipeline.md「任务包」。

### 2026-11-02 · 少占注意力：结构化人工请求、决策账本、本机事件规则（`docs/design-attention-dispatch.md`）

用户看过卡兹克 Agent 自动化体系与 DeepSeek Super-agent 两篇后，要求「按最终合适的发展方向做，不要管之前拍板的」。逐项重新判断后定下：
①人工请求改结构化：仍是 `.ccode/help-wanted.md`（三十多处简报引用、评审页「过程」要人读），每条下缩进写建议、A–D 选项与后果、不回时、类别、依据；
收件箱卡片点选即答，Mesa 把「已答」「已送」写回该条，经原对话送达（与「让 Agent 按决定继续」同一条路）；只有一行的旧写法照读。
②只有七类必须停下来问（范围、数据、合规、对外、花钱、人写的内容、保护路径；落地时补「合规」，与 auto_continue 原有的隐私 / 伦理 / 合规对齐），其余 Agent 自己定、写进本步报告。③卡片勾「以后同类照此办」即写一条项目知识，
分类「已定」或「不做」，下一步任务书带上；Mesa 只提示「你定过」，不替人自动回答。④**撤回 2026-10-23「不做事件触发」中的本机事件部分**：
目录落新文件、雷达命中、手机投递可触发定时任务；新建默认只记录（不调模型、不花钱）；Run 记依据（哪条规则、哪一版、什么事件）；只开流程外的活，
不自动采纳。⑤同一对象的后续并回原 Run；后台运行用确定性规则判卡住。重新判断后仍不做：模型决定派给谁或要不要做（规则写不出来的就不自动做，
跨厂商中立）、投机执行、自动采纳 / 合并、webhook 与 GitHub 入站（要公网入口或常驻进程）、Mesa 退出后也跑。细则随各期写进 pipeline.md。

### 2026-11-02 · 后续方向：核验、研究记录、研究档案（`docs/design-research-moat.md`）

用户问各家 Agent 产品百花齐放时 Mesa 怎么守住科研用户，拍板按设计稿推进，并「全权处理」分期执行。定下：
①重心从「管活」移到「核活、记活」——核验层、项目内研究记录、用户层研究档案三根支柱本轮做；课题组、机构版写进设计稿但等试点与客户再立项；
科研包（学科包分发）暂缓。②核验结果只有三档：通过（机器能确定的事实）/ 拦下（机器确定有问题）/ 待你判断；凡要读懂内容的检查最多到「待你判断」，
**永不自动通过**，不打总分、不做质量仪表盘（延续 2026-09-08 试跑「不做自动语义裁判」）。③Run 关键事实写进项目 `.ccode/record.jsonl`，
与 `acceptance-log.jsonl` 同口径（append-only、进 .gitignore、合并闸门台账豁免）；本机数据库只是索引。④CLI 支持分级：一等 Claude Code、Codex、Kimi，
新功能先在这三家做全；其余六家维护级（能启动、能注入连接、能看会话、金丝雀不红），新功能做不到的在界面写明，不删任何一家。
⑤本机只记几项使用计数（不记内容），反馈时用户勾选才随反馈发出，默认不发。⑥流程减负：任务书里由核验脚本接手的叮嘱删掉，靠核验兜底；
不再新增模板与步骤；签字点收拢与步骤合并等试点反馈。研究记录与 AI 使用声明是透明说明，不做「降 AI 率」或规避检测。
细则随各期落地写进 pipeline.md / safety.md；分级见 AGENTS.md「已确认的产品决策」。

### 2026-11-01 · 应用内更新说明只给本版要点

v0.1.1 的更新说明把整段 CHANGELOG（10 条要点 + 282 条改动，约 3.5 万字）塞进几行高的滚动框，用户只看得到开头。
用户拍板只保留要点：`scripts/release-notes.mjs` 遇到段内 `**全部改动**` 即截断，`latest.json` 与 Release 正文同源，都只剩要点；
逐条清单仍写在 CHANGELOG。细则见 AGENTS.md「更新说明来自 CHANGELOG」。

### 2026-11-01 · 结果当场看得见的成功不弹提示

用户删对话时嫌右下角「已删除」多余（行当场就没了，Mac 进回收站慢，提示晚到一拍），要求把同类的都删去。定下的规则：
行消失、开关翻、字段清空这类当场看得见的成功不再提示，失败照报；复制、后台办完、带数量或附加信息的照报。
本次删掉侧栏删除 / 多选归档对话、MCP 逐家分发开关与整条删除、出图模型移除与出图技能开关、清除邮箱直发配置、删标注的成功提示。
细则 design-system.md「操作结果提示统一口径」。

### 2026-11-01 · 「看实际会拿到什么」改成逐项对照表

用户看了原来的两栏（左边启动命令行原文、右边只列设为全局还要改的键，已是全局默认时只剩一句「磁盘已是这份配置」）说「对比也看不出什么」，
在「改成逐项对照 / 直接拿掉」里选了前者。定下的规则：每行一项（地址、默认模型、密钥、上下文窗口、思考档、温度、top_p、输出上限），
左列在 Mesa 里启动落在哪、右列设为全局后外面落在哪，**都报实际值和落点，不只报差异**；不按家写映射，拿连接自己的值去两份真实产物里找
（`effect_preview.rs`）；启动侧不注入的项算「照读 CLI 自己的配置」、不标不一致。命令行原文与文件改动收进表下折叠行。细则 profiles.md「连接弹层生效预览」。

### 2026-11-01 · Codex 0.166 起对话只能在原渠道续：Mesa 续聊按对话自己的渠道

发版前复核官方更新日志查出 openai/codex#57840（rust-v0.166.0）：续聊核对对话记下的渠道，与当前不同就拒绝（本机实测）。
Mesa 续聊原先对不是 `ccode-…` 的对话一律套当前连接的 `ccode-…`，客户端开的 `custom`、官方 `openai` 对话在 Mesa 里都续不上。
用户拍板「按对话自己的渠道续」：指回对话记的渠道，这条连接的模型、目录、密钥不带；否决「API 连接统一叫 custom」（Mesa 靠 `ccode-<短id>` 认连接，改动大）。
客户端升级后切全局，别的渠道下的老对话在客户端里续不上，由 Codex 自己提示切回，说明书写明可在 Mesa 里接着聊。10-31「只加不删」保留。细则 profiles.md 同名条，事实 matrix §2。

### 2026-11-01 · 添加 / 编辑连接与网关库由弹窗改成整页面板

用户：「添加连接、编辑、网关库现在是弹窗，需要设计成整个页面抽屉那种形式，作为一个成熟的软件」。三处拍板（均选推荐）：形态是盖住整个内容区的
整页面板（左侧主导航留着，右滑入、左上返回，否决右侧宽抽屉）；~~长表单加左侧分区目录~~（同日用户看过实物说「没啥用」，撤掉，回到居中单列）；网关库一起改、层层返回
（连接 → 网关库 → 编辑网关 → 为此网关添加连接）。表单内容、顺序与按钮位置不变（10-29「只统一观感」口径）。规格见 design-system「整页面板」。

### 2026-11-01 · 编辑连接加「配置」视图：每家用自己的格式显示连接

用户指着 cc-switch 的「编辑供应商 · 配置 JSON」要按连接编辑，「有的是 json 有的是 toml，每一家都要做」。两处拍板：编辑的是连接本身
（否决「连接带的 CLI 附加配置」，注入层每家不同、量大）；片段里写了连接之外的 CLI 键拦下，指去「⋯ 编辑配置文件」。另定：地址、密钥、
请求参数归网关（编辑连接本来就不改它们），片段里只显示、改了拦下指去网关库。九家映射与细则见 `docs/design-config-file-editor.md` 第二部分。

### 2026-11-01 · Grok 同名模型段压过注入：启动前拦下说明

Grok 配置里与这次模型同名的 `[model.<id>]` 段（设为全局写的，或给 Mesa 老对话补的续聊段）的地址和密钥压过 Mesa 注入，覆盖层与命令行都盖不了。
两条路：启动前拦下说明，或保持现状记为已知限制。用户选拦下：段的地址不是这次连接、或 helper 取的是别的网关的钥时不启动，提示换模型 /
把这条连接设为全局 / 手动删段（老对话在外面会接不上）。细则 profiles.md §12「Grok 全局不写 [endpoints]」段。

### 2026-11-01 · 连接页加「编辑配置文件」，CLI 配置只读规则多一个用户显式例外

用户对照 cc-switch 的供应商编辑页提出：每家 Agent 的详细配置文件放进连接页，作为「更多操作」。拍板方式：做 Agent 级（节标题 ⋯），
编辑这家 CLI 自己读的全局配置文件原文（清单同设为全局，不含 Codex `auth.json`，Cursor 没有）；否决按连接存配置片段在启动时注入（另一个功能）、
cc-switch 式快捷勾选（各家键名随版本漂移，先给原文）。密钥受「绝不回显」约束，Rust 层换成可还原占位；写入复用设为全局的锁与批次事务，
所以能撤销。细则 safety.md「各 CLI 会话/配置目录一律只读」第 1a 条、`docs/design-config-file-editor.md`。

### 2026-11-01 · CodeBuddy 设为全局的 models.json 条目不再写地址和密钥（取代 10-31「apiKey 直接写密钥」）

对照 Ekko Studio 后用户要求执行全部修复。假网关实测（CodeBuddy 2.179.0）：`models.json` 条目自带的 `url` / `apiKey` 压过环境变量与
`--settings` 覆盖层——设为全局后在 Mesa 里用别的连接启动同名模型，请求被带到全局那条连接、用那把密钥。条目不写 `url` / `apiKey` 时，
Mesa 启动走所选连接，外部终端走 settings.json env 里的全局连接，两边都对；10-31 为躲 `${VAR}` 展开竞争而写明文的理由随之消失。
细则：`models.json` 只写名字、能力与 `vendor: "Mesa"` 标记，地址和密钥只在 settings.json env（profiles.md 第 3、8 条与 CodeBuddy 段）。

### 2026-11-01 · 首个正式发布用 0.1.1，不删 0.1.0 重发

用户说明 v0.1.0 是发给内测用户的草稿、从没发布。两条路：删草稿和 tag 仍发 0.1.0（内测用户版本号相同、收不到更新提示，要手动重装），或发 0.1.1。
用户选 0.1.1：更新检查只查 `releases/latest` 的 `latest.json`（草稿不算），已装版本更低才提示，内测的 0.1.0 点一下就能升上来。
以后草稿发给内测的版本号同理：正式版要比它高。§12「发布前检查项」同日条。

### 2026-11-01 · 对外称呼由「AI 科研工作台」改为「AI Agent（科研）工作台」

用户指出「AI 科研工作台」说窄了，Mesa 底层是通用的 Agent 工作台。当日先试「AI Agent 工作台」+ 副标题并列编程线，用户否决：
编程（工作树、PR 环）还没做完善，对外不写。拍板：称 **AI Agent（科研）工作台**，副标题只讲科研流程；README（中英）、关于页、
说明书 §1、NOTICE、仓库简介同步。编程线完善前不进对外文案。商标声明里的旧称呼照留（仍受保护），内部身份 `ccode` 不动。

### 2026-10-31 · Windows 根字号回到 14px，与 Mac 同一套尺寸

用户截设置页说 Windows 字号不对，要求看 Windows 全站、Mac 已调好不动。查明 2026-08-28 起 Windows 把 `html` 根字号抬到 16px
（为了 text-xs / sm 不在 14px 根下缩小），此后各页都在 Mac 上调，Windows 上所有 rem 尺寸（字号、间距、控件高、侧栏宽）一律大 1/7：
设置页行标题 text-base 成了 16px、说明 text-sm 14px，和小节标题一般大。定下：**Windows 根字号同 Mac 为 14px，尺寸以 Mac 为准**；
只在 `:root[data-platform="windows"]` 把字号令牌钉成不低于 Mac 的最近整数（xs 12、sm 13、base 14、lg 16、xl 18、2xl 21），
保住 08-28 要防的半像素发糊和 xs / sm 撞档。聊天正文本就按 px（`--chat-base` 14px），不受影响。取代 08-28「Windows 根 16px」。
细则 design-system「字号阶梯令牌化」。

### 2026-10-31 · Windows 启动：建窗即无标题栏，Windows 11 启动即磨砂

用户要求把 Windows 的启动过渡对齐已完善的 Mac。最小 Tauri 探针（同 tauri 2.11.5 / wry 0.55.1、同窗口配置）与 Mesa Dev
重启逐帧录屏查明三段：① 配置建窗时窗口带原生标题栏先亮，lib.rs 到 setup 末尾才 `set_decorations(false)`，开发版实测
白底 + 标题栏约 0.7s、带标题栏的 Mica 再挂约 2.8s；② 页面出来后 index.html 的主题色实心底盖住已露出的 Mica，0.4s 后
再淡回，与 10-30 Mac 的「玻璃→深蓝→玻璃」同病；③ WebView2 首次出画面前窗口是白的（release 约 0.15–0.9s，随机器负载）。
定下：**主窗口改由 setup 一开头自己建**（各份 tauri*.conf.json `create: false`，`main_window.rs` 按同一份配置
`from_config`），Windows 建窗即去标题栏；**Windows 11 启动页同 macOS 首帧透明**——Rust 读注册表 build ≥ 22000 时注入
`__MESA_BOOT_GLASS__`，index.html 据此打 `data-boot-glass`（UA 分不出 10 / 11）；Windows 10 / Linux 仍走实心底淡出。
WebView2 从第一次出画面起就是透明底，实测无白帧。`win_snap::is_windows_11` 改读注册表 API，不在建窗路径上起 `reg` 子进程。
③ 用户拍板：**Windows 窗口建好先隐身（DWM cloak），启动字标首帧画好再露出，最多等 1 秒**——窗口晚零点几秒、一出来就是
完整画面，好过先白一下；**这一条在 Windows 上取代 10-16「窗口创建即见」**，macOS 不变（本就没有白屏段）。index.html 两次 rAF 后调
`boot_window_painted`（另有 0.5s 定时器补调），Rust 1 秒到点兜底露出并记日志。探针交替对比三轮：毛玻璃出现时刻与不隐身时相当
（约 1.0–1.6s，随机器忙闲），白屏段消失。否掉：给窗口设背景色（Mica 失效，透出后面的窗口）。
Mesa Dev 实测又定两条：**setup 不得长时间占主线程**——隐身期间 WebView2 要靠主线程消息才上屏，setup 里同步建托盘
（逐个连接 dry-run 比对磁盘，开发版 2.5s）时窗口先隐身 4s，改成 1s 兜底后露出一块白到 3s；**Windows 上托盘改在后台线程建**
（tauri 自己转主线程建图标与菜单项，`tray::rebuild` 加锁防与前端刷新各建一个），macOS 不动。兜底线程用建窗时在主线程存下的
HWND 直调 DWM，不经 `window.hwnd()`（它要经事件循环取，主线程忙时会一直等）。改后 Mesa Dev：露出即毛玻璃（约 0.3s），无标题栏、无白、无深蓝。开发配置改了 `create` 要重启 `npm run tauri:dev` 才生效
（CLI 启动时读一次 `--config`）。

### 2026-10-31 · 侧栏开着的对话行悬停加回 ×（改同日「行上不放 ×」）

用户实测：分叉标签认出新会话、变成对话行后鼠标移上去 × 没了，「不放 × 用户怎么关？快捷键不是人人都用」。拍板：悬停时 ⋯ 原地换掉光标，
Mesa 里开着的那段 ⋯ 左边再出 ×；没开着的只出 ⋯；⋯「关掉这段对话」与 ⌘W 照留。悬停那一下标题短一格，换来人人看得见的关闭。
细则 design-system.md 侧栏对话行「行尾」条。

### 2026-10-31 · 分叉成新对话改走各家 CLI 原生分叉

用户对照 Claude 客户端的 fork 指出 Mesa 的分叉是「写简报 + 只读新对话」，新对话没有上下文、要先读简报。用户拍板改成原生分叉：
整段分叉（`/fork`、侧栏 ⋯、对话页右键）在有原生分叉的家走 CLI 自己的 fork（`agent_specs` 的 `fork`：Claude / CodeBuddy / Qwen / Grok
`-r <id> --fork-session`、Codex `codex fork <id>`、OpenCode `--session <id> --fork`），权限照常、不注入首条消息；能和 `--session-id`
同用的（Claude / CodeBuddy / Grok）当场锁定新会话 id，其余按标签认领。Kimi（`kimi fork` 未实测交互形态）、Cursor（没有）、Gemini（本机未装）
退回写简报；「从这里分叉」截到某条回复，原生分叉做不到，仍写简报。CLI 写的上游指针分不清分叉和「接着聊另存」，Mesa 发起的分叉在标签认出
新会话时登记进 app.db `session_forks`，扫描时这些会话不按接续并进原对话、`forked_from` 指回原对话。2026-10-31 六家经假网关端到端核实
（`E2E_FORK=1`）；Codex 0.163 的分叉 rollout 只存 `forked_from_id` 不抄历史，Mesa 回放只看得到分叉后的内容（已写进说明书）。

### 2026-10-31 · CodeBuddy 设为全局：models.json 直接写密钥，收窄「能引用不写明文」

Windows 复核九条写入规则时，金丝雀全局层查出 CodeBuddy `models.json` 的 `${CODEBUDDY_API_KEY}` 常原样发出（本机 2.176 七次六次）。
读 bundle 定性：settings.json 的 `env` 在每轮 Agent 运行前才灌进进程环境，models.json 加载时就展开 `${VAR}`，先后不定，三平台都会
（10-30 记的「macOS 系统临时目录下不展开」是同一竞争）。用户拍板：`apiKey` 直接写这把密钥（同目录 settings.json 本就存同一把明文，不新增暴露面），
没密钥的连接仍写引用；第 8 条收窄为「引用经真 CLI 实测可靠才算能引用」。细则 profiles.md §12 第 3、8 条与 CodeBuddy 条，matrix §7。

### 2026-10-31 · 活跃度格子按设备像素分档、主区恒居中

用户反馈窗口突然缩放时热力图「变化不自然」，并让看整数格子随窗口一跳一跳是否也不自然。定：格子取整单位从 CSS 像素改为设备像素
（2x 屏 0.5px 一档，网格每档跳动减半；非整数缩放维持整 px），保住 10-13「列与列不得宽窄不一」的本意；主区恒收成内容宽居中，
余量左右均分（原只在 28px 封顶后）；新尺寸与卡片同帧到位。否决小数格子吃满卡宽（相邻列/间距差 1 设备像素，即 10-13 否掉的宽窄差）、
否决给尺寸变化加过渡动画（遮掩不治本）。细则 design-system.md「活跃度热力图」。

### 2026-10-31 · 关窗口默认留在后台，退出只走「退出 Mesa」

用户问关闭 Mesa 是收进托盘还是直接退出（当时是直接退出），采纳推荐：关主窗口默认只藏窗口、Mesa 留在后台，
两个平台按各自习惯——Mac 程序坞图标保留、点它回来、⌘Q 退出；Windows 收进托盘、首次通知一次、双击或托盘菜单打开、托盘「退出 Mesa」退出。
设置 → 通用加「关闭窗口时」（留在后台 / 退出 Mesa），默认留在后台。否决 Mac 上藏掉程序坞图标、只留菜单栏图标（⌘Tab 找不到，不适合主力工作台）。
顺带：预置 ⌘Q 不经 ExitRequested、跳过确认与收尾，改自建；退出确认统一到前端并计入在跑对话。细则 terminal.md「关窗与退出」。

### 2026-10-31 · 技能页「Mesa 内置」组内按用途分小节、行首按用途给图标

用户问技能页要不要优化。先做了「简介只显示第一句」，用户看了说「中间太空了」，又否决了宽屏两栏，给了一张参考图（行首图标 + 整段简介铺满 + 右端元信息），
让按「美观、符合 Mesa」定。定稿：简介回到整段一行截断（悬停看全文）；行首 16px 线条图标按用途取，不用每行一样的占位方块；「Mesa 内置」组内按用途加小标题。
10-11 拍板的「Mesa 内置」分组保留，不改成按用途的分类（那会动用户可改的 category 口径）。行尾图标、「N 个 Agent」不动。细则 codex-style-ui.md §10.1。

### 2026-10-31 · 新建项目记住上次的位置，同步盘只提醒不拦

用户问新建项目弹窗是否该直接选好地址。结论：默认「文档」保留，但要**记住上次选的上级文件夹**（不另加设置项），
不在了回落「文档」；默认位置可能被 iCloud「桌面与文稿」/ OneDrive 同步，`.git` 与大数据放进去易冲突，
用户采纳**只提醒不拦、不改默认到 `~/Mesa Projects`**（换默认会让人在访达里找不到项目）。示例课题仍固定「文档」。细则 design-system.md「新建弹窗」。

### 2026-10-31 · 内置技能的长度红线放宽到约 150 行，承认随包脚本

MCP / 技能整体审查时发现 21 个内置技能里 10 个超过「约 100 行、禁脚本」的红线，7 个带脚本，而 lit_records.py 正是 10-22 定下的做法——红线与实情脱节。
用户采纳推荐方案：**改规则，不硬压**——SKILL.md 约 150 行内；确定性的活用随包 `scripts/` 固定脚本（SKILL.md 只写何时调用、怎么读结果）；
仍禁 JSON 中间件 / lint 体系。只压了明显超长的 lit-search（178→152，推荐 MCP 的粘贴片段改指 MCP 页预设）与 image-gen（165→150），
不删规则条目。同批补了技能描述的互相排除（作图三家、两份写作技能）。细则 code-structure.md skills.rs 条目「技能内容红线」。

### 2026-10-31 · 学校图书馆设置收成一个折叠，旧通道只藏不删

用户看设置 → 网络「学校图书馆」嫌太复杂。两个折叠合成「校外访问与登录入口」，只留校外前缀与登录入口两个框；内嵌窗登录、保存会话、
安装浏览器桥从设置页撤下。用户拍板**只藏不删**：后端命令、无头阶梯、桥的启动自愈保留，存量内嵌会话仍可见并能退出。细则 pipeline.md「通道 B」。

### 2026-10-31 · Codex 老对话的模型隐藏、按实际走哪起名

用户先在客户端实测：把老对话用的模型标 `visibility = "hide"` 后，新建对话的列表只剩当前连接，官方老对话、GLM 老对话照样能聊——定为常规写法
（验证过的替代路：渠道上的 `model_catalog_url` 能配各自的目录，但客户端取列表不分对话，分不开）。隐藏后这些名字只在老对话里露面，
用户拍板改名：官方照原名、中转「连接名 · 模型」、多条连接同名只写模型名，取代同日「官方老对话 · / 连接名 老对话 ·」。
用户另测：官方对话可用客户端「分支」转到中转接着聊，中转对话分支到官方不行（官方不收中转的历史）。细则 profiles.md「Codex 客户端续聊」、matrix §1。

### 2026-10-31 · 其他家也「切全局只动默认」：OpenCode 留旧渠道、Kimi / Grok 官方切回留密钥

用户拍板「其他家按推荐全部修复」。OpenCode 设为全局不再删别的 Mesa 渠道（`{file:}` 文件在的留，认得出网关的按引用重写并补回老对话的模型；
引用的文件不在的照撤——1.19.5 实测会让整份配置加载失败）。Kimi 官方切回不再撤渠道里的密钥（取代 10-30），全局另写 `__kimi_env_model__`
别名让 Mesa 开的会话离开 Mesa 也能续。Grok 官方切回留带自己密钥的中转段（取代 10-30「Mesa 写的整段撤」）。取舍：Kimi / Grok 切回官方后
配置里仍留着中转密钥（两家没有可现取的引用写法），换来老会话能续。细则 profiles.md 官方切回表、「Kimi 老会话」「OpenCode / Kimi 全局写入」。

### 2026-10-31 · Codex 切全局只动默认，老对话要用的只加不删

用户两张截图：切到 API 连接后官方老对话报「This model isn't available」，Mesa 开的对话在客户端报
「Model provider `ccode-796158b0` not found」。根因同一类：Codex 对话开时定死渠道，渠道定义和模型目录却是全局的。用户拍板按推荐改：
设为全局补齐老对话引用的 `ccode-<短id>` 渠道（认证走 `auth.command` 由 mesa_helper 现取，不落明文——0.166 实测支持）、全局模型目录改成
Mesa 专用文件并追加老对话的模型（官方默认下有中转老对话也写，取代 10-28「官方切回撤目录」）、连接页加体检与「补齐」、Mesa 启动刷新目录文件。
取舍：新建对话的选择器里会出现别的连接的模型，选错了会报错——比老对话整条打不开好接受。共用渠道 `custom` 暂留明文 bearer。
细则 profiles.md「Codex 客户端续聊」，事实 matrix §1「渠道命令取令牌」。

### 2026-10-31 · 连接行只说要处理的事：取消「测试通过」常驻

用户看连接页问「测试通过需要常驻吗」，看过设计稿（`docs/design-connection-row-mockup.html`）选方案 A，并否决了图标右下角健康小点
（保留图标完整）与行上时间。取代 2026-10-23「状态列说例外 + 测过且通过」：状态列只说要人处理的例外，测试通过 / 官方账号都不写，
行上刚测的通过亮 3 秒；组头报「N 条要处理」；「全局使用中」改名称旁「全局」小签（外部改过变黄可点）；上次使用进名称悬停；编辑悬停出、
点整行 = 编辑（网关库同口径）；设为全局按钮维持悬停出、不常驻。细则 design-system.md 连接行状态列条、profiles.md 全局那条、codex-style-ui 连接页。

### 2026-10-31 · 订阅余量卡收起态滑动切换 + 首次提示气泡

用户要求收起时不放切换标签、改成滑动切换，手感要细腻；并点名要「多个订阅卡刚开始给一个气泡提示」。定下：触控板按「一次手势」判定
（一次轻扫最多切一家、反向立即生效、惯性抖动不重复切），内容跟手 + 滑进 / 弹回；提示气泡作为 coach-tips「不首次即弹」的第一个例外登记
（收起态没有任何可见的切换入口）。细则 design-system.md 一次性气泡第六条、code-structure `quota-swipe.ts`。
同日追加：网关余额卡收起态也改成一次一个账户 + 滑动切换（原「收起时各写一个余额」作废）；接入 Codex 重置卡（用户问「可以直接使用 codex
重置卡吗」）。与智谱「劝退不拦」不同，Codex 由服务端报「此刻能用几张」（没被限额卡住恒 0），为 0 时按钮置灰、后端也不发消费请求——
不是 Mesa 替人拦，是服务端本就不让用。消费接口取自 codex2api / ai-tools-mng 两家一致的实现，本机账号 0 张，未做真实消费验证。

### 2026-10-31 · 订阅余量卡接入 Claude / Codex 官方账号，只读 CLI 登录凭证

用户拍板做 Claude、Codex 官方订阅余量（兑现 2026-09-19 条「OAuth 余量挂同一 DTO 另立批次」）。取舍：两家都要拿 CLI 自己的登录令牌
去问官方用量接口（Claude 的令牌在 macOS 钥匙串，Codex 在 auth.json）；Codex 本地会话文件也有余量，但只到上次运行为止，弃用。
定下：凭证**只读**、绝不刷新或回写（刷新会轮换令牌，等于改 CLI 的登录存储），过期就提示用户用一次 CLI；令牌不进 DTO / 日志；
官方行走设置里的出网代理（与官方账号启动同源），网关行仍不注代理。同批小修：DTO 带 `console_url`（MiniMax 国内用户被带去国际站的 bug），
认出 `api.minimax.cn` / `api.kimi.ai`，连接预设补 Kimi For Coding、MiniMax Coding Plan 套餐条。细则 safety.md「官方账号余量」条、
code-structure `official_quota.rs`。

### 2026-10-31 · 侧栏对话行尾只占一格，删除改就地确认

用户看到对话行悬停时光标和 ⋯ 两格并排、标题被挤，问光标、关闭按钮和 ⋯ 怎么摆更好看。拍板：行尾只占一格，平时是运行光标，
悬停时同一格换成 ⋯，行上不放 ×（取代 10-26「× 顶替光标、⋯ 另加一格」），关掉走 ⋯「关掉这段对话」与 ⌘W；没有 ⋯ 的开着行
（新对话 / 终端）悬停时 × 原地顶替光标。同日：侧栏删除不再弹屏幕中央的确认框，菜单项 / 选中条垃圾桶第一下原地变红字确认、
再点才删（`ContextMenuItem.confirm`）。细则 design-system.md「行尾一格」条。

### 2026-10-31 · 网关库与添加连接优化；建连接只留一个入口

用户要求把网关库和添加连接的界面与操作都优化。两路审查（网关库 14 条、添加连接 15 条）后按 A（修出错 / 不生效 + 统一口径）、B（常用操作顺手）、
C 三批，用户拍板「全做，含 C」。C 推翻 profiles.md「网关库新建即绑」：库内的「Agent 配置」是第二套建连接表单（名称不能改、没有模型分工和
Claude 映射表、协议列内部值），改为「用这个网关的连接」+「＋ 为此网关添加连接」打开预选好网关的添加连接弹层，建连接只剩一个入口。
网关库改用全站 Modal。顺带修了能力声明表单把「未声明」当「不支持」的 bug。细则 profiles.md §10「建连接只有一个入口」「添加连接弹层」与网关库段。

### 2026-10-30 · 连接弹层：Claude 显式别名映射表 + 生效预览，不做九个页面

用户贴 cc-switch 的 Claude「模型映射」表，问要不要做成这样、每家连接页要不要单独设计、以后怎么保持每家正确。设计稿 `docs/design-connection-agent-forms.md`，
用户拍板五项都按推荐：一个骨架 + 每家一块「怎么用这些模型」（按规格渲染，不手写九个页面；否决照搬 cc-switch 每家一套表单，会把网关的共享字段拆成九份）；
Claude 别名改显式映射（`role_models.slots`，旧绑定保存时按顺序规则转，不迁移数据）；1M 写全局能力声明、不做 Claude 专属勾选；显示名可改；
生效预览折叠成一行；先做 Claude，其余八家第二批。保持正确分四层（单一来源互锁、金丝雀、应用体检、发版前复核官方文档）。细则 profiles.md「Claude 显式别名映射」「连接弹层生效预览」，发版项见 §12。

### 2026-10-30 · 「设为全局」九家对照官方文档审计，定下九条写入规则

用户要把连接模块「完美应用在全局 CLI 上」，问要不要逐家查配置文档。三路并行对照官方文档 / 源码 / 本机实测审计九家后，查出三处写了白写或写坏
（Grok 顶层 `api_key` 1.0.70 不读；删除已设为全局的 Codex 连接会删掉 config.toml 还引用的模型目录，外部 codex 起不来；
Qwen 官方切回写的 `qwen-oauth` 免费档已停用）和六类共性缺口（目标路径不认搬迁变量、被 shell / 项目配置盖掉不提示、换连接残留、
启动有而全局漏写、写在压住用户选择的 env 层、官方切回写死登录方式、明文密钥）。用户拍板「全部都修复」。定下九条写入规则（目录同源、
与启动同源、只管自己的键先清再写、写前说清盖掉来源、写用户层、官方只撤自己的、被引用文件不删、能引用不写明文、金丝雀复核），
细则 profiles.md §12 开头九条与当日各家条；纠正两条旧认识：`GEMINI_CLI_HOME` 顶替的是家目录（MCP / 技能曾写错），
`ANTHROPIC_DEFAULT_*_SUPPORTED_CAPABILITIES` 经网关不生效（审计建议不采纳）。新写法（CodeBuddy `models.json` 引用、OpenCode `{file:}` / `{env:}`、
Kimi `default_effort` 须连 `support_efforts`）都用真 CLI + 假网关验过。

### 2026-10-30 · 聊天层如实说明数据来源，并给一键对照反馈

用户问要不要向用户说明聊天层的短处：显示和交互依赖终端，不是 CLI 原生数据源，希望用户出问题时对照着反馈。用户拍板做一键对照反馈：
入口放在聊天层说明、确认卡和最新一条回答下，自动附 Agent / CLI 版本、取数来源、两边当时的内容（脱敏）。取舍：说明用请求口气、
不写免责式「仅供参考」，不做常驻横幅；对照材料在 Rust 层脱敏后才进表单，单独勾选可预览。细则 terminal.md「聊天和终端对不上」条。

### 2026-10-30 · 工作台行首图标只表类别，「停了」改黄

用户截图问目标行前面的红色图标是什么、合不合适（被停掉的目标：红靶心 + 红字「上次停了，需要处理」）。红靶心像警报，又把状态字说过的再说一遍；
停下只是没跑完，不算失败。用户拍板：行首类别图标只随实时信号上色（在跑 / 等确认 / 排队 / 当前步），静态状态只由状态字上色；
目标 stopped 改黄字、排进「等你」一档，红字只给 failed；图标仍用 Target。细则 codex-style-ui.md「黄点只给真在等你的」条。

### 2026-10-30 · 聊天的复制类操作放进选中文字时浮出的小条

用户问消息下的「复制」是不是只有带 Markdown 的，要能只复制文字，并挑了「表格一键复制」「公式复制 LaTeX」一起做。
用户拍板：消息下面的悬停操作保持现在几样、不再加按钮；纯文本复制、复制 LaTeX、复制表格放进选中文字时浮在选区上的小条，
⌘C 走同一口径；消息下的「复制」仍是 Markdown 原文。「存为文件」「悬停看发送时间」这次没要。细则 design-chat-layer.md §5「选中文字」行。

### 2026-10-30 · 置顶一节只有一个课题时行尾不写课题名

用户看到置顶四条行尾都写「Ccode」，问要不要放项目名。10-26 加行尾课题名是为了分清置顶的对话属于谁；全是同一个课题时
它分不出谁、只挤标题。用户拍板：置顶里不止一个文件夹（课题 / 随手聊 / 不在任何文件夹里的各算一类）才在行尾写，
悬停提示一直写。细则 design-system.md「置顶一节的行尾补小字」条。

### 2026-10-30 · macOS 启动不再铺实心底，窗口一出来就是毛玻璃

用户问启动时为什么先闪一块深蓝面板才变玻璃。查明那块是 index.html 的主题色实心底（深 #11131a / 浅 #eef0f4，0.4s 后
0.45s 淡出），是 10-16「启动底跟随应用主题」为罩住「WKWebView 加载期自铺的不透明白底层」加的。本日用最小 Tauri 探针
（同 tauri 2.11.5 / wry 0.55.1、同窗口配置）录屏逐帧量：wry 在 WKWebView **创建前**就在 configuration 上关了
drawsBackground，页面加载拖慢到 1.7s 期间窗口始终是材质色，深浅外观都没有白帧，也没有错外观的一帧；实心底反而让
画面变成「玻璃 → 深蓝 → 玻璃」。改为 **macOS 启动底透明**（`html[data-boot-glass]`，按 UA 判 Macintosh），字标直接压在
毛玻璃上；Windows / Linux 未实测，保留原主题色实心底与淡出。10-16 条里「白底层」一说在当前依赖版本下不成立；
lib.rs 的 400ms 二次清底无害，暂留。

### 2026-10-30 · 常用提示词放进对话输入框，不新增侧栏页

用户问底部要不要加一个「提示词管理」，明确要的是「存一些提示词，一段话那种」。定下：不新增侧栏页（侧栏九页闭集不变），入口放在对话输入框——「＋」菜单「提示词」组（前 8 条 + 管理 + 把输入框存成提示词）与 `/` 面板最后一组；选中只填进输入框、不发送；`/` 面板里提示词排在 CLI 命令之后，不改原来「/clear 回车」这类命令选中谁。存配置根 `prompts.json`（`prompts.rs`，原子写 + 文件锁），不跟项目走、不写任何 CLI 配置目录；不做分组、变量占位、导入导出（以后要再拍板）。细则 design-system ⑨，代码地图 `prompts.rs` / `prompts.ts` / `prompt-store.ts` / `PromptManager.tsx`。

### 2026-10-30 · 行内代码改中性底，「关闭」改「墨色」

用户：行内代码几种颜色「用起来一般」，问有没有更合适的。对比图（七主题 × 五写法）看出问题在字和底同色、颜色上两遍，换哪种颜色都一样。用户拍板按推荐：四色只上字、底一律中性薄灰；off 档改名「墨色」（不上色、l1 加粗一档），默认仍陶红。
否决「跟随主题强调色」（与链接撞色 / 浅色太淡）。存储值仍是 `off`，Rust 白名单不动。细则 design-system「聊天正文排版」⑫。

### 2026-10-30 · 侧栏玻璃调强，玻璃上的字上提一档

用户：「透明效果看不出来、侧栏没有玻璃质感，帮我调强」，贴 Codex 侧栏：「这种玻璃态可以看清字，我的看不清」，又补「不用和他一样，基于 Mesa 的设计出最好的观感」。
实测（Mesa Dev，棕色壁纸、全透档）：同为 menu 材质，Codex 看得清靠字亮（正文约 205 灰），Mesa 侧栏灰字 l4 在玻璃上只有 2.4–3.3:1；默认档看不出玻璃是 48% 近黑罩把材质压平。
定稿：深色壳罩 48% → 28%；浅色侧栏不再另铺（原壳、侧栏各 78%，侧栏合成约 95% 等于实心），壳一层 60%，与深色同构；侧栏子树 l3 / l4 各上提一档。
规则：**玻璃上读不清靠提字，不靠加厚罩色**。推翻 10-23「48% 介于 42% 与 62% 之间」的取值（结构「侧栏、顶栏、缝同一块玻璃」不变，且扩到浅色）。细则 design-system「侧栏桌面磨砂」10-30 条。
未验：默认档（原样）在 Mesa Dev 里的观感——本机设置停在「全透」，只实测了全透档的字。

### 2026-10-29 · 管理页页名统一到工作台「项目」那一档

用户发现工作台、对话管理、连接等页的页头大小不一，拍板「用工作台那个项目页头大小就行了」。定下：`PageHeader` 页名由 text-2xl 改 `text-lg font-semibold`，对话管理栏头「对话」同字同高（h-12），工作台顶距调到第一块标题与各页页名同高；页内节标题不得大过页名。细则 codex-style-ui §3.4，design-system 同步。

### 2026-10-29 · 管理页视觉统一第三轮：收起的余量 / 余额加圆环，窄宽与宽屏两头补齐

落地版复查列出的六处用户一并拍板「都修」，并要求收起的用量和余额加圆环。定下：收起态每项前一个小圆环（订阅画已用，余额画剩余、与余额条同向，无总额度不画）；`PaneSplit` 内容区窄于 48rem 时左栏收到上方（设置页整宽横排、连接页换下拉）；MCP 与连接列表宽于 60rem 时「类型 · 命令」「端点 · 模型」改成名字右边一列；设置页不再画分区大标题（h2 只给读屏）；浅色主题「继续」底色加深一档；用量概览卡脚注贴底；没人用的对话头式页头与单列件从 `PageFrame.tsx` 删除。细则 codex-style-ui §3.4、§8、§9、§12、§13，design-system「设置页借鉴 Claude 设置页」。

### 2026-10-29 · 管理页视觉统一：页头与宽度各页保持原样，用量页一律卡片

用户看过落地版后否掉「各页同款对话头式小页头 + 对话栏宽度单列」：「这些页面不需要同样的小页头，根据每个页面设计合适的；宽度用之前的宽度，所有页面都是」。定下：各管理页页头与 `PageFrame wide` 外壳保持原样（工作台仍无可见标题），统一只落在列表、节标题、控件写法上；设置、连接的左栏改成页内吸顶可拖宽的 `PaneNav inline`。用量页参考 Claude 客户端用量页一律卡片，订阅余量 / 网关余额默认收起、收起只显示 5 小时 / 本周已用与当前余额。连接页搜索收成页头放大镜；Agent 图标换品牌标识（Claude 星芒、OpenAI 等），不用 app 方块图标。对话管理「继续」反色实心太亮，改浅底细边。细则 codex-style-ui §3.4、§8、§9、§12、§13，design-system 同名条。

### 2026-10-29 · 管理页视觉统一第二批：对话管理、连接、用量、设置落地

第二轮设计稿看过后用户拍板：工作台、技能、MCP 小优化即可；其余按方案改，并补三条：**连接页左栏用各家 Agent 的官方图标、不用色点**（lobe-icons 9 个，`AgentIcon.tsx`，署名进 THIRD-PARTY）；**二级栏宽度可调**（`PaneNav` 拖右边缘、双击恢复、按页记住，设置 / 连接 / 对话管理三处）；**对话管理保留 Agent 品牌色胶囊与底部「在外部继续 / 在客户端打开」**。连接页由按 Agent 分组长列表改为左选右看，原「全部 / 已安装 / 未安装」分段与「全部折叠」并进左栏。细则 codex-style-ui §3.4、§8、§9、§12、§13，design-system「设置页借鉴 Claude 设置页」，open-source「预设与服务商图标」。

### 2026-10-29 · 管理页视觉统一到对话页（第一批：工作台、技能、MCP）

用户要把工作台、对话管理、连接、技能、MCP、用量、设置统一成对话页的简洁观感。第一版设计稿加了「底部输入框回车交给 AI」、按状态重排分组、开关挪进展开区，被否：**只要视觉一致，不改功能、顺序与操作位置**。七页设计稿（`docs/design-quiet-pages-mockup.html`）看过后拍板：工作台、技能、MCP 按单列方案小优化落地；对话管理、连接、用量、设置借鉴 Claude 设置页重做（连接的 Agent 用官方图标、二级栏可拖宽，对话管理保留 Agent 品牌色胶囊与底部「在客户端打开」），作第二批。第一批取代 2026-10-13 / 10-27 这三页的 wide 1440 外壳与内容卡口径（`tests/content-surfaces.test.ts` MCP 最低卡数 6→3）。细则 codex-style-ui §3.4、§5.2、§10、§11，design-system「页面与控件规范」。

### 2026-10-29 · 内置技能在普通对话里走轻量模式

用户问：内置技能在聊天里能不能调、会不会不恰当——只想检索文献时不需要走完整流程模板。核实：技能分发到各 CLI 全局目录，对话里会被点名或按描述自动触发；lit-search 在对话里会默认标准档、写满 `papers/` 六份文件并可能重写正式纳入清单，lit-notes / review-writing 等会因流程前置（清单缺失即停、先通读 notes/）拒绝随口请求。拍板：会落盘的内置技能区分「有 TASK.md 或用户明说要正式产出 → 完整规范」与「否则 → 轻量模式」，轻量模式结果回在对话里、不写流程正式产物，用户要存只走积累面（`papers/reading-list.md`、单份 `notes/` 草稿、`output/quick/`）。轻量模式写进各技能自身，不另做一套对话专用技能。细则与逐技能清单在 pipeline.md「技能位与个性化替换」同日条，说明书 §10.1。

### 2026-10-29 · 客户端接力：装 Mesa 前的 Codex 老对话也能补写渠道

用户截图：一条渠道为 `zetatechs` 的老 Codex 对话点「在 Codex 客户端打开」被拦下（「不是 Mesa 创建的，Mesa 无法代写」），问装 Mesa 之后原有的 Codex 对话能不能在客户端继续。定下：用户自起名的渠道缺定义时不再拦，走与 Mesa 渠道同一个「写入并打开」，由用户选一个同家服务的 Mesa 连接，按**原渠道名**补写定义块、不改默认渠道（端点域名含渠道名的连接排前默认选中）；定义带 `http_headers` 的提示改写。Codex 内置渠道名不代写。细则在 design-client-handoff.md §6，说明书 §7.1。
### 2026-10-29 · Windows 新用户沙盒与打包版自动点验

用户要求「给 Windows 加一个能换配置目录的新用户沙盒实例，再用它对本机打的安装包做一遍自动点验」。Windows 上 Mesa 找目录走系统已知文件夹、
改 HOME 无效，原沙盒只能用于 macOS / Linux。定下：系统目录一律经 `crate::dirs`（`dirs` crate 改名 `os_dirs`，直接用编译不过），
设了 `MESA_SANDBOX_HOME` 就全换到它下面，**生产构建同样认**（点验的就是打出来的包；变量只有手动设才生效）；`scripts/dev-sandbox.sh` 兼容 Windows 并加
`--app` / `--debug-port`；`scripts/win-package-smoke/` 经 WebView2 远程调试自动点验。不跑安装包本身（会改写已装 Mesa 的卸载登记与快捷方式），
按安装布局摆好 `target/release` 的程序。细则 environment.md「新用户沙盒实例」「打包版自动点验」。

### 2026-10-29 · 打包版 style-src 不让 Tauri 注入 nonce

首轮自动点验实证：安装版打开代码文件没有语法色、行号错位，开一个文件就有几十条 CSP 拦截——Tauri 打包时给 style-src 注入 nonce，
`'unsafe-inline'` 随之失效，Monaco 运行时插的样式全被拦；开发版不注入。取舍：只对 style-src 关掉注入（`dangerousDisableAssetCspModification: ["style-src"]`），
内联样式本来就是 CSP 有意放开的；script-src 的 nonce / hash 保护不动，否决整体关闭（`true`）。细则 safety.md「审计收口规则」条。

### 2026-10-29 · Windows 诊断进程扫描由 250ms 放宽到 2 秒

排查 Windows 打包版时实测：打包版开 4.5 小时累计 1306 秒 CPU，其中一个常驻线程约占一个核的 3%；单独测同一调用，每次枚举全系统进程要 8–15ms
（换 Toolhelp 快照、精简刷新项都降不下来）。用户拍板「按你推荐修」：扫描间隔改 2 秒（`diagnostics::PROCESS_POLL_MS`）。取舍：Mesa 自己起的后台命令
仍由 spawn-hook 在 spawn/wait 边界精确登记，不受影响；两秒内起落的孙进程（CLI 再起的 git / conhost）扫描可能漏记，诊断包里少这部分。
以后加常驻轮询线程先在打包版量一下占用。细则 environment.md「Windows 正式版没有父控制台」条。

### 2026-10-29 · 上手引导做完的步骤可回看；「不再显示」即永久收起

用户截图「接上 AI」做完后只剩一张「连接已添加」卡，问「每一个步骤之后不能再回顾过程了吗」；又问引导没用之后能不能手动永远关掉。定下：一，做完的步骤结果卡在上、原内容照常在下，接上 AI 的流程收进「再接一个」（官方账号探测在向导开着时也跑，否则回看卡在「正在检查」）。二，「不再显示」= 永久收起：帮助菜单 / ⌘K 回来看只开向导，不再把状态改回进行中（此前会招回侧栏行与提示 toast），回看时底栏去掉「稍后再说 / 不再显示」。细则在 design-system.md「上手引导」，说明书 §1.8。

### 2026-10-29 · 上手向导完善：保留三步，交互状态不冒充完成

用户要求优化上手引导 UI 和交互，沿用当天已定的全屏三步，不另起导览机制。按既有设计体系收敛：完成由真实数据推导，末屏只退出时写「先去体验」；连接配置已添加不称作已经验证接通。补充说明按需展开，账号探测和安装 / 接入有明确状态；在途锁导航，表单支持回车并防重复提交。版式、焦点与控件口径落在 design-system.md「上手引导」，操作说明在 user-guide §1.8。

### 2026-10-29 · 上手引导改全屏向导，七步并成三步（接上 AI / 聊第一句 / 建第一个项目）

用户要「按别的专业客户端的形式」优化上手引导，选定**全屏首启向导**（占满主窗口、一次一件事、进度点 + 下一步 / 跳过）和**七步并成三段核心**。定下：一，**形式**：新装首次判定后自动弹一次全窗口覆盖层（`OnboardingWizard.tsx`，盖住标题栏、自带拖动条，口径同沉浸阅读区）；取代欢迎弹窗、清单浮层、连接页引导条；侧栏「上手引导」行保留，点击重开向导；帮助菜单 / ⌘K 照旧。这**不推翻**此前「不做聚光灯遮罩式导览」——向导是独立的一整页，不是压在真实界面上的遮罩。二，**步骤**：接上 AI（装 Agent + 连账号或密钥，向导内做完）→ 聊第一句 → 建第一个项目；完成仍全由数据现算，不存「做到第几步」。「切到终端看」「对话标题」降为第一段对话出现时弹一次的小提示（`acks` 记已知晓，旧存档沿用）。三，**接上 AI 在向导里做完**：就地安装（`agent-install.ts` 的 `useAgentInstall`，命令先亮出、缺 Node 同屏一键装）、官方账号已登录一键接入（只读探测，`connect-official.ts`）、服务商密钥走精简表单 `GatewayQuickForm`（预设服务商 → 测试 → 存网关 → 绑定，自定义端点仍去网关库）。官方账号**未登录**时仍要去终端标签登录（向导不嵌终端），回来点侧栏进度行接着走。细则见 user-guide §1.8；连接页自己的安装 / 更新流程不动，只共用 `diagnose` / `installToolHelp`。

### 2026-10-29 · 官方账号网络不通：认得出就指向出网代理，只对官方账号，中转连接不加

用户在官方账号连不上 OpenAI / 发消息没反应时，要求其他家需要代理的失败也加提示，并限定「只对官方账号启动加，中转连接不加」（出网代理只管官方启动、中转多在国内，提示填代理会误导）。落地：只认本机抓屏实录过的形态（Claude Code「Connection refused — a firewall or proxy…」、Cursor「Reconnecting to …」、Grok「Connection failed | Retrying」、CodeBuddy「连接被拒绝」，重试类第 2 次起才算）；Codex 官方启动失败走退出横幅提示（terminal-wait `launchFailureHint`）。Gemini / Qwen / Kimi 没有官方账号实录，不认、不猜。细则 terminal.md「连接出问题换连接接着聊」。

### 2026-10-29 · 系统通知必须带提示音，发送只走一个出口

用户反馈通知「大声点」，查实是 Mesa 从没给系统通知指定声音，而 macOS（`soundName` 为空）与 Windows（toast 库写 `<audio silent>`）都是不指定即静音、名字认不得也静音——等确认、雷达完成、人工请求、手机投递四类通知一直无声。规则：所有系统通知经 `src/system-notification.ts` 一个出口发，声音名按平台取自 `src/notification-sound.ts`（Mac 取系统音里实测最响的 Hero，Windows 取系统默认通知音，Linux 给 XDG 音名），`tests/notification-sound.test.ts` 锁名字合法与「src/ 无旁路 sendNotification」。不另加声音开关：「系统通知」一个开关管横幅和声音，只想静音横幅去系统设置关该应用的通知声音。细则 terminal.md「OSC 9 / 777 抽出标题发系统通知」段。

### 2026-10-28 · 公共能力库：随包快照 + models.dev / LiteLLM 合并

用户问公共库有没有更好的办法，拍板先做两条：安装包带一份快照（发版前 `npm run gen:model-db` 刷新），联网更新加 LiteLLM（jsDelivr 镜像，国内直连可达）并与 models.dev 按型号合并，OpenRouter 只作两家都不通时的兜底。理由：models.dev 国内常连不上，退到 OpenRouter 后写法与原厂不一致、只列它转售的模型；新装用户此前这一层为空。细则 profiles.md「能力库与价目怎么认模型」，发版步骤见 AGENTS.md 与 §12「发布前检查项」。

### 2026-10-28 · 模型能力库认模型的口径；官方账号别名改为按 CLI 版本实测

用户审阅能力库后拍板「全部修」，并要求官方账号别名不靠 Mesa 写死的对照表。规则：查表统一写法（点当横杠、去变体）；逐个型号的层（网关实测、公共库）只认同一型号，不按前缀退到别的型号；公共库原厂优先、自动更新、走出网代理；Claude 别名对应的型号由本机 CLI 实测、按版本缓存，名单放共享 fixture 由金丝雀核对。理由：曾按前缀把 Opus 5.5 退成 Opus 5 算价；写死的型号表随 CLI 升级必然过时。Gemini 别名起不到本机假接口，暂不接。细则 profiles.md「能力库与价目怎么认模型」「官方账号模型别名」。

### 2026-10-28 · 对照 cc-switch 补连接参数缺口，并补网关兼容选项、共用环境变量；Claude 桌面版接中转暂缓

用户要求把对照 cc-switch 查出的 5 处缺口与功能层面的完善全部做掉。规则：按「连接键」口径（地址、鉴权、模型、协议），Mesa 启动时别家留下的连接键一律在进程级盖掉，设为全局时清掉别家的；兼容开关跟着网关走；共用环境变量只收与连接无关的键。细则 profiles.md「别家留下的连接键」「网关兼容选项」「共用环境变量」等同日各段。
Claude 桌面版接中转暂缓、待用户定：cc-switch 为此写了约 3000 行，要在桌面版两份配置间切部署模式，非 claude-* 模型名还得靠本地代理改写——与本文「不走本地代理主线」冲突。只做「中转本身就按 claude-* 名字提供模型」的直连版，还是重新拍板代理，需用户决定。

### 2026-10-28 · 侧栏底部图标：设置换齿轮、技能换魔杖

用户问底部五个图标要不要换，按建议拍板只换两个：设置 `Settings2`（滑杆）→ `Settings`（齿轮），技能 `Sparkles`（星光）→ `Wand2`（魔杖）。
理由：这排平时不带文字，滑杆易读成「筛选」；星光在 AI 应用里读作「AI 生成」，与技能页对不上。连接 / MCP / 用量不动；「设置」排第二的顺序不动（悬停展开时不跳位）。
细则见 design-system.md「侧栏高度让给项目树」第一条。

### 2026-10-28 · 官方账号逐家补齐：登录检测问 CLI、中转模型名不带到官方、能查到的官方名单列出来

用户追问其余几家官方账号是否完善。逐家本机核对后定下：登录凭证在钥匙串的（Claude、Cursor）文件查不到就问 CLI 自己的状态命令；中转留下的模型名一律不带到官方账号——进程级能盖的盖（Claude 顶层 model 写空串），盖不过的启动前拦（Gemini .env、Grok 默认模型）；官方模型名单只用可靠来源（Codex 缓存、Kimi config、Cursor `cursor-agent models` 缓存 6 小时），其余不猜。细则 profiles.md「官方账号在 Mesa 里启动」「官方账号的模型名单」「Claude / Cursor 官方登录检测」。

### 2026-10-28 · Codex 官方账号不进共用渠道 custom；官方账号列出账号可用的模型

用户实测：Codex 官方账号在 Mesa 里发消息报「deepseek-… model is not supported when using Codex with a ChatGPT account」，官方账号也没有模型可选；外部切到官方后客户端里接着聊老对话报 `input[13].content: array too long`。
原因：官方启动没带 -m 时 Codex 用磁盘里中转留下的 model；官方写进共用 custom 后，同渠道名下中转跑过的老对话被接到官方，历史条目官方接口不收。
定下的规则（否决同日「官方也写进 custom」）：官方账号设为全局改回撤 `model_provider` 回内置 openai，custom 块原样留着；官方与中转在客户端侧栏互相藏对话，是两者不能共用渠道的代价。官方账号没列模型时从 CLI 缓存补名单（Codex `models_cache.json`），启动没选到模型用名单第一个。另补 Cursor 图标（lobe-icons npm 包）。细则 profiles.md §12「官方账号的模型名单」与 Codex 行。

### 2026-10-28 · 官方账号：在 Mesa 里进程级盖过磁盘残留，一键添加，按 Agent 配图标

用户问官方账号能不能在 Mesa 里直接启动（印象里要重新登录），要求加官方图标、看清怎么添加和切换。查明：原口径是磁盘有 API 残留就拒绝官方账号启动；Claude 在 Mac 上凭证在钥匙串，Mesa 只看文件，已登录也显示「未登录」。
定下的规则（按既有拍板「官方账号可用、Mesa 只在启动时复现账号状态」落地）：能在进程级盖过的家（Claude / CodeBuddy 用 `--settings` 内联空串、Qwen 用 `--auth-type qwen-oauth`、Codex 用 `-c`、Kimi 用 `-m` 官方模型）不再拦；盖不过的（Gemini 认证方式、Grok config 的 api_key）照旧拦，文案指向地球图标切回官方。Claude 登录状态文件查不到时问 `claude auth status`。组头一键「＋ 官方账号」，官方账号行按 Agent 配厂商图标，新增 Gemini 图标。细则 profiles.md「官方账号在 Mesa 里启动」等三段，实测事实 matrix §1。

### 2026-10-28 · 一键设为全局不弹框；全局那条照 cc-switch 显示；外部改过可点开看

用户给出 Mesa 与 cc-switch 的对照截图：Mesa「全局生效」胶囊 + 高亮地球不好看；「外部 CLI 文件已被改过」只说改了不说改了什么；每次写全局都弹预览、进度两个框太麻烦。
用户拍板按方案改：地球图标一键直接写，提示里可撤销，复检后台跑、失败才提示；cc-switch 提醒每家只问一次（之后托盘也直接写）；⋯ 菜单保留完整预览入口。全局那条整行淡强调底 + 左缘短条 + 行尾「● 全局使用中」，去掉名称旁胶囊。外部改过可点开看逐项「Mesa 写的 → 现在」，可按 Mesa 重写或保留外部改动（只清记录）。
取代：profiles.md §12 开头「确认前 preview」对一键入口的要求，及 v3.252/253 挡路「每次二次确认」（一键入口改为每家一次）。细则 profiles.md §12「一键设为全局」「全局那条怎么显示」。

### 2026-10-28 · 设为全局：Codex 共用渠道名 custom，七家官方账号都能一键切回，全局那条地球常亮

接上条。用户拍板：Codex 所有连接（含官方账号）共用一个渠道名，用 cc-switch 同名 `custom`，切换后客户端侧栏不再藏对话；Claude Code、Gemini、Qwen、CodeBuddy、Kimi、Grok 的官方账号也改为「撤掉 Mesa 写的 API 键、交回 CLI 登录」的写计划，不再恢复首次快照；连接行当前全局那条的地球图标常亮高亮。
取舍：Mesa 自己启动的会话仍用 `ccode-<短id>`（恢复会话靠它认网关），不迁移已有会话文件的渠道名（CLI 会话目录只读）。官方计划比对改整份比（子集比对对删键恒真）。OpenCode 没有官方账号，只得到行内一键与生效说明。细则 profiles.md §12。

### 2026-10-28 · Codex 官方账号设为全局改为只改几行，连接行一键设为全局

用户问 Codex 设为全局后外部 CLI / 客户端是否立即生效、再设另一条是否覆盖、能否像 cc-switch 一键切回官方。实测（隔离 CODEX_HOME，客户端同款 app-server 0.164）：新建对话每次重读 config.toml 的渠道，已开对话沿用旧渠道；模型目录与 `thread/list` 默认渠道过滤只在启动时定，客户端侧栏（`modelProviders: null`）只列启动时默认渠道下的对话。
用户拍板按方案改：Codex 官方账号「设为全局」不再整份恢复首次快照，改为写计划——只撤 `model_provider`、`model_catalog_json` 与非官方模型名，渠道定义块与其余配置不动；走同一预览、备份与 cc-switch 挡路；托盘按磁盘比对出勾。连接行悬停给「设为全局默认」图标。确认框对 Codex 写明「外部终端新开生效、客户端重启」。其余 Agent 官方账号仍是恢复首次快照。
当时未决的渠道名问题见上一条（同日改为共用 `custom`）。细则 profiles.md §12，实测事实 matrix §1「桌面客户端」行。

### 2026-10-28 · 对话标题收短：主题 6–16 字、只写一件事，回落标题截到 24 字

用户问自动命名为什么有的很长。查明两个来源：主题上限 28 字且 AI 常用「并」把两件事连在一起；没起名的对话回落到 CLI 自带标题（Grok 英文长句）或首句前 60 字。
用户拍板：主题收到 6–16 字、只写一件事；回落标题截到 24 字左右。字数按字宽算（ASCII 两个算一个字）。旧规则起的自动标题材料没变也重起一回，人手改的不动。
取代 2026-09-10「主题 8–28 字」。细则 terminal.md（搜 `MMDD|类型|主题`）。

### 2026-10-28 · 侧栏字色：内容亮、说明暗、状态交给光标

用户问 Mesa 侧栏是不是比 Claude 客户端字小、发暗。实测字号相同（入口与对话行），分节标题小一号；字色明显暗（入口与分节 l3、对话 l2，Claude 近白）。
用户同意按建议改：入口与对话标题一律 l1，分节标题与课题名同为 13px 加粗 l2，附加小字保持暗；未读不再靠标题变亮，只靠行尾蓝光标。
推翻 2026-10-24「标题不用全亮着」。细则 design-system.md「侧栏字色」。

### 2026-10-28 · 侧栏行距放松、分节标题不写数字

用户看重排后的侧栏说「有点太紧了」，给了 Claude 客户端侧栏作参照；又要求「置顶」「项目」后面的数字删掉。按截图同比量出：红绿灯到第一行、
入口行距、分节间距、图标与字的间隔都比参照小一档，照参照放松；分节标题与「项目」标签不再写数字（段数只留给读屏）。数值落在 design-system.md「侧栏行距」。

### 2026-10-27 · 侧栏顶部：去掉 Mesa 品牌行，两个「新建」放最上面

用户：新建项目很关键（项目页和对话是两种面板），侧栏顶部却只有「新对话」，添加项目藏在「项目 N」右边的 ＋；Mesa 字标要不要去掉；
「搜索对话和项目」占一行分散注意力。拍板：品牌行撤掉，收展挪到标题栏红绿灯右边的侧栏钮，搜索变成旁边的放大镜（⌘⇧F）；侧栏最上面
新对话、**新项目**（用户定名，⌘⇧N 直接开「新建项目」，按钮是三项菜单）并列，再是工作台、对话管理；「项目 N」标签行不再带 ＋（同一件事不放两处）。
推翻 2026-10-16「工作台 / 新对话在 Mesa 下」。细则 codex-style-ui.md §3.2、design-system.md 侧栏结构条。

### 2026-10-27 · 执行侧栏可读性与交互优化

用户在侧栏评审后要求「执行优化」。保留现有项目归属、顺序、无缩进布局和状态光标；提高项目名可读性，多选用勾选及读屏反馈补足仅靠底色的问题。搜索与收纳入口按同一评审方案完善，细则落在 `docs/conventions/design-system.md` 侧栏条目。

### 2026-10-27 · 工作台精修：限宽、一行读完、安静项目收一行

用户看改过的工作台说「有点粗糙」。实拍诊断：列表铺满宽屏，一行横扫整屏；行高 54–56px 而多数行只有一行字；每行 → 和每组常驻按钮重复；
同页时间写法五种；空项目也各画一组；「等你下一句」标绿；定时任务一项 09:00 写四遍；外加随手聊显示成 scratch、对话标题带自动起名前缀。
用户拍板按精修方向改：工作台限宽 1040px（推翻「工作台铺满主区」的横向信息工作区口径）、任务 34px 单行（推翻同日 HTML 原型定的 56px 行）、
项目头按钮悬停出现、颜色只给有事的、时间统一、安静项目收一行、定时任务合成一张表。细则 codex-style-ui.md §5.2「精修」条。
同日用户再问「和全站字体一致吗」「全是文字、右边时间没对齐」：撤销工作台局部字号覆写（Mac 上比全站大一档、Windows 上 sm 反而小一档），回全站令牌；行首点换成类别图标；项目头时间与任务行时间同列。细则同上与 design-system.md 字号条。
再一轮用户问宽屏怎么占、嫌「有活的」随意：拍板工作台用与连接 / 技能 / MCP / 用量 / 设置同一档外壳（PageFrame wide，最宽 1440px 居中），不像对话管理铺满；筛选改名「进行中」，区块标题改「项目」。
再一轮（用户：新用户看到什么、进度条突兀、按钮离时间太远、抽屉一大段文字）：补新用户空态（三入口 + 三步说明）、项目头去进度条、任务面板改为产物与验收在前、任务书折叠、machine: 验收条目翻白话。细则 codex-style-ui.md §5.2。

### 2026-10-27 · 聊天视觉验收后精简入口、调整底栏顺序

用户追加要求：删去回复下方的文件记录与验证记录，原始依据仍从过程展开；取消文件树及预览页签双击进入专注内容，避免误触，保留显式专注按钮；输入框下方交换用量环与模型选择的顺序，圆环在左、模型在右，输入框内部保持原样。细则落在 `docs/conventions/design-system.md`「聊天层完善」与 `docs/conventions/terminal.md`「对话头右上角四个与两块宽度」。

### 2026-10-27 · 聊天完善方案执行，输入框布局保持现状

用户审阅聊天层评审与 HTML 后拍板：输入框这一块的布局不改，圆环可以加上百分比，其他按照方案全部执行。保持现有权限、项目、模型与发送的位置；不常驻快捷键提示。采纳异常分类与定位、回复旁可核实依据、顶栏可发现性、引用追问与聊天搜索，继续遵守各 CLI 的真实审批与排队语义。细则落在 `docs/conventions/design-system.md`「聊天层完善」，方案见 `docs/design-chat-review-2026-10-27.md`。

### 2026-10-27 · 工作台采用可读性与交互完善稿，费用收进任务详情

用户在审查与单文件 HTML 提案后拍板「按你设计的执行」。维持分组列表、原 Project → Task → Run 归属与开工 / 验收入口；
列表优先容纳任务、状态和时间，费用收进详情，解决窄区域里名称与状态争宽的问题。项目头按实际导航落点命名；
审批待发送 / 已送达 / 失败分别反馈，详情只展示 CLI 已提供的请求，不推断权限与安全性；普通通知默认收起，定时同刻项合并展开。
细则落在 `docs/conventions/codex-style-ui.md` §5.2，设计与首轮审查见 `docs/design-workbench-refinement.html`、`docs/design-workbench-review-2026-10-27.md`。

### 2026-10-27 · 工作台加跨项目定时任务总览，项目顺序跟侧栏，键盘贯穿全页；按项目花费暂不做

用户看真实画面说「UI 需要优化、定时任务那些呢」。第二批把定时任务收进项目分组后，项目不算有活的时它的雷达 / 巡检整个看不到。
提了 UI 四处（零值、空列、步骤措辞、半屏空白）、定时任务总览和三个功能（按项目本周花费、顺序跟侧栏、键盘覆盖到项目分组），
用户拍板「除了用量都做」——按项目花费需要后端按项目汇总用量，这次不做。定下：定时任务只在总览里列（项目分组不再列，同一件事只说一次），
行内动作只走已有命令、在拍板队列里的不给第二个按钮；项目先后读侧栏同一份置顶 / 拖动顺序。细则 codex-style-ui.md §5.2。

### 2026-10-27 · 工作台项目区只做分组列表，不做多视图；落后基准不算「有活的」

用户看真实数据截图问要不要做卡片 / 列表 / 大卡片三种视图。判断：毛病在卡片这个形态（一排按最高那张对齐、只有一行的卡下面空一大块，
状态 / 时长 / 花费横着对不齐），多一个视图开关不治，还把选择推给用户、多几套排版要维护。用户同意改成**唯一一种分组列表**
（一行项目头 + 缩进任务行，与拍板队列同一种列表），界面词「项目分组」（「项目卡」已是项目页那张卡的叫法）。同一张截图暴露
「有活的 5」里两个十几天没动的编程项目只因分支落后基准被算进来、还标黄：改为落后 / 领先基准是事实不是待办（灰点），
「有活的」= 此刻有事或手上在做且 7 天内动过；停掉 / 失败的目标写明是哪一种。细则 codex-style-ui.md §5.2。

### 2026-10-27 · 工作台留下，改成「拍板 + 项目与任务总管」；第一批落拍板队列

用户问工作台有没有必要。先给的判断是「现有做法和侧栏、项目页重复，只该留拍板」；用户补充：以后科研项目要按实验记录、数据自动分析，
编程与工作项目也要管，每个任务都有任务面板——工作台要留。按设计稿 `docs/design-workbench-mockup.html` 定三层：
最上面「等你拍板」（所有项目一个队列，行内处理、键盘、撤销）→ 每个项目一张按类型的卡（科研流程 / 实验、编程分支、工作目标）→
点任务行在右侧开任务面板。用户拍板先做第一批：拍板队列 + 删掉「继续工作」大卡与「最近对话」。

定下的规则（细则 codex-style-ui.md §5.2）：行内只做旁路能回复的待确认（Codex / Qwen / OpenCode，只送允许 / 拒绝）和信息类收起，
其余照旧跳去处理；行内处理先藏行、5 秒后才送出、可撤销；队列按钮不用主 CTA。同日用户「你来处理，把后面的做完」：
第二批项目卡 + 任务面板落地（同一件事只说一次：单列的「定时任务」区删掉、并进项目卡；记目标改在卡底），第三批任务行实时状态与花费、
离开期间摘要也已落地（花费只用 session_usage 的定价结果、未计价不写；离开摘要只数有记录的事，不估花费，细则同上）；实验数据自动分析放后期，触发规则由人在项目里设（同定时任务机制、隔离副本、结论经人确认），不做 Mesa 自己判断分析什么
（守「禁止自动拆任务 / 智能路由」）。

### 2026-10-27 · 别家 Agent 第一次启动：Gemini 认证方式卡、Cursor 登录卡

另外八家空 HOME + Mesa 启动参数逐家实录：Codex / Qwen / OpenCode / Grok 无首次设置，Kimi / CodeBuddy 只有信任文件夹（已有卡）。
Gemini 没选认证方式时先问认证、再要把密钥存进系统钥匙串（输密钥那屏原先被认成「面板」）；Cursor 没登录停在「Press any key to log in」。
用户拍板按推荐做：Gemini 在终端里起之前拦下，聊天里出「设成 API Key 并启动」卡，点了**只**改 settings.json 的认证方式（先备份）再启动——
「CLI 配置目录只读」新增这一项例外（safety.md 读写例外第 8 条、AGENTS.md）；输密钥屏与 Cursor 登录屏改用专门的卡（terminal.md「终端在等你」条）。

### 2026-10-27 · 从访达打开时读一次登录 shell 的环境，凭据不带

排查打包版问题时实测：从访达打开的 Mesa 只有 launchd 给的短 PATH、没有 LANG，`.zshrc` 里的 conda、Homebrew 都没有——安装版 python3
落到 Xcode 自带（诊断页 PyMuPDF 报未装，技能里裁 PDF 图的脚本跑不起来），node 版本也和终端不同。逐个补候选目录只能治标。
用户拍板「按 VS Code 的做法，启动时读一次登录 shell 的环境，补给 Agent 和后台命令；API 密钥类变量不带」。取舍：同步读、在起线程前
写进本进程（所有子进程、which、reqwest 读代理自然继承，不改调用点），代价是从访达打开时窗口晚约 0.4 秒，最坏 5 秒超时回落现状；
否决后台读再逐个调用点注入（裸 `Command::new` 与 Mesa 自己读代理覆盖不到）。从终端启动（有 `SHLVL`）不读，开发版行为不变。
细则 environment.md「从访达打开的 Mesa 读一次登录 shell 的环境」条。

### 2026-10-27 · 不再自动弹出底部终端，聊天里出「终端在等你」卡

用户反馈：第一次用 Mesa 打开刚装的 Claude Code，先弹配色选择、底部终端自己升起来，第一印象很差；问要不要把自动弹终端删掉、换一种方式让人处理终端里的事。
看过样稿（`.claude/mockups/terminal-waits.html`，不进 git）后拍板「就按样稿做」：**任何情况下都不自动露出 / 切到终端**，去终端只在卡片右上角由人点；
聊天层认不出终端在等什么（认不出的确认、启动卡住、斜杠命令打开的选择器、Agent 停在没有输入框的画面上）时，出通用卡：终端那一块原文（实时）+ ↑ ↓ 回车 Esc 与数字键，
要输入文字给输入框，网址做成按钮。认得出的屏照旧走专用卡。Claude Code 首次启动的配色、安全须知两屏 Mesa 替人走完（配色选「跟随终端」，Windows 按主题明暗），
信任文件夹仍由人点；Agent 一启动就退出时出「没能启动」卡（退出码 + 最后几行 + 认得出的原因）。
否决：预先写 `~/.claude.json` 跳过首次引导（破「CLI 配置目录只读」）、`IS_DEMO` 演示开关（未写进文档、副作用藏邮箱和命令）。细则 terminal.md「终端在等你」条。

### 2026-10-27 · 仓库转到公司组织 Zeta-Techs/mesa

用户拍板首发前转仓库：`hongtongzhou-design/ccode` → `Zeta-Techs/mesa`（产品名与仓库名对齐，版权主体是公司）。首发包里的 updater 地址、
关于页 / 帮助菜单链接、各处请求的 User-Agent 都用新地址；旧地址只靠 GitHub 跳转，个人账号下不得再建 `ccode` 仓库（规则写进 AGENTS.md「git 推送」与 open-source.md）。
已记入历史的决策行、审计记录保留旧地址原文。

### 2026-10-27 · 首个公开版本仍叫 v0.1.0，覆盖掉八月的测试版

用户拍板：正式首发版本号定 **0.1.0**，GitHub 上八月那个 v0.1.0（当时名 Ccode，只是测试版）的 Release 与 tag 删掉，新版本用同一个号重新发；
对外文档一律按「第一次发布」写，不出现「从某某版本起提供」「不再提供 .msi」「以前装过的…」这类以有老版本为前提的说法。
CHANGELOG 收成一段 `## v0.1.0（首个公开版本）`，写产品能做什么，作为应用内与 Release 页的首发说明；此前「未发布」段约 500 条开发期改动与八月测试版那段留在 git 历史里，不再进文件。
代价：装着测试版的机器版本号相同、收不到这次更新，只有用户自己的测试机，手动重装。

### 2026-10-26 · 关掉一段对话：侧栏行尾 ×、对话头 ⋯、⌘W 三处入口

用户问「每个会话就是一个终端，但没有快捷关闭的入口，要不要加、加在哪」，商定后拍板三处都加。查实：已列出的对话只能 ⋯ →「停下 Agent」两下才关，对话头 ⋯ 没有，
**⌘W 是「关闭窗口」**——顺手一按整个应用没了。定案：①侧栏开着的对话行悬停时 **× 顶替运行光标那一格、⋯ 固定最右**（用户在三种排法里选；行宽不变、⋯ 每行同位）；
②对话头 ⋯ 最后一项「关掉这段对话」带快捷键提示；③macOS ⌘W 关正看着的这段（「文件 → 关闭对话」），关窗口改 ⇧⌘W；Windows / Linux Ctrl+Shift+W（Ctrl+W 留给终端删词）。
确认口径（用户选）：只在 Agent 干活 / 等确认时问，回完话等下一句的直接关；注意力还不知道的按可能在干活处理，照样问。「停下 Agent」统一改叫「关掉」。
推翻 10-24 第二期「⌘W 不占」（当时担心与关窗守卫冲突：关窗另立 ⇧⌘W 一项、仍走 CloseRequested，守卫不受影响）。不做：对话头常驻 ×（与查看类按钮挨着易误点，停掉干活的 Agent 代价大，10-24 撤掉的理由仍成立）。
**同日修订（用户问「Agent 已退出、标签还开着的行为什么悬停也出 ×」，选我的建议）**：标签条撤掉后用户看不见标签，没光标的行出 × 等于让人关一个看不见的东西——改为 **× 只跟着光标走**，
退出后留下的标签由 Mesa 自己收：切走时或每分钟空闲检查，退回 shell 满 5 秒、没人看、没草稿、shell 里没命令在跑（新命令 `pty_shell_busy`）才收；收掉只丢退回 shell 后那段终端输出，记录照旧可接回。
同日另修：⌘W 焦点在机构登录窗时关那个窗（不再误关主窗对话）、确认框开着时不接 ⌘W。

### 2026-10-26 · Grok 卡在续期过期的官方登录上：看出来、一键退出接回

用户问「grokbuild 发消息没反应，是不是官方登录的原因」。查实：Grok 1.0.70 取密钥时会话登录优先于 `XAI_API_KEY`，每条消息前先刷新 `~/.grok/auth.json` 里的 OIDC 登录（令牌 6 小时过期）；连不上 auth.x.ai 时每次卡约 32 秒，多个标签还轮流抢 `auth.json.lock`，屏上无报错。用户确认按方案接前端。
定案：①只读判断（`grok_login.rs`）——`grok_login_check` 看 `auth.json` 有无已过期登录，再看是否真卡住：运行中读 Grok 日志自本次启动以来带 `network_unreachable` 的刷新失败，启动时探 auth.x.ai（4 秒）；`$GROK_HOME` 优先。②只对用 API 连接启动的 Grok 标签检查（官方账号类连接不提示），启动探一次、之后每 8 秒看日志。③提示与连接出问题同一套样式：终端顶条 + 聊天层确认卡（`grokLoginDecision`）。④「退出官方登录」= 停 Grok → `grok logout`（CLI 自己的命令，不由 Mesa 改 auth.json）→ 重读确认清掉 → 按原会话接回；没清掉（别的标签占着锁）照样接回并报原因。用户显式点按钮即授权，属 CLI 配置目录只读规则的用户显式操作例外。
不做：自动退出登录（官方登录是用户的，不替人决定）；改 Grok 注入绕过刷新（未验证）。

### 2026-10-26 · 聊天生成中那一行：「思考中」同步出、光标按阶段动

用户问图标与「思考中」是不是同步出，查实先出 M▁、「思考中」第 2 秒才出（1.5 秒门槛 + 每秒刷新一次）；又嫌图标动效单一。按设计稿 `docs/design-chat-status-motion-mockup.html`（用户：「这版可以，按它改」）定案：
①「思考中」与 M▁ 同一帧出、字淡入 180ms——出字时整行本来就让位给实时预览，早出字不会多闪一下；真会晃眼的是状态字连跳，改由 `settleStatus` 让每条至少停 800ms、期间来的只留最新一条。②M▁ 光标按阶段动、每次只变一个属性：在想呼吸（同侧栏运行光标，用户在侧栏否过一直硬闪）、工具 / 计划横向伸缩、等你确认常亮加重余辉；实时预览末尾的插入符照旧硬闪（那是「在往下写」）。③光带连着扫过 M 和字：M 改用 CSS 遮罩画（`MesaStatusLead`），整段共用一个渐变坐标，进度用 `@property --ccode-sweep` 挂在外层一处动，换字时不重头扫；旧 WebKit 不认 `@property` 时退成静止 l3。`chatStatus` 去掉 `sinceStartMs` 与 `none`，「过程里已经有那一行在动」改为 `{ kind: "tool", text: null }`。
被否：三枚光标换队形（留给「回到最新」浮钮，两处都用就不特别了）、M 缩放 / 旋转 / 弹跳 / 换色、等得越久节奏越快（越等越该平静）。
同日用户：新对话发第一句「闪一下才出现」（续聊正常）。根因在先启动再发的那条路：`showEarlyBubble` 气泡与「等回复」先亮，`launch` 开头的 `resetLink` 把「等回复」收掉，启动那几百毫秒生成中那一行消失，回来 `reRegister` 再亮——原先那一刻只有一直在闪的光标，看不出断；字同步出之后就露出来了。改为先启动再发的那一句在路上时（`earlyLaunchRef`）`resetLink` 不收「等回复」；启动失败照旧由撤气泡收掉。

### 2026-10-26 · 新用户默认主题改为极简灰蓝深色、首装不跟随系统深浅

用户：「将新用户的默认主题设置为极简灰蓝 深色」。取代 2026-10-22 的「琥珀 + 跟随系统深浅」：`DEFAULT_THEME = neutral`、`DEFAULT_THEME_FOLLOW_SYSTEM = false`（前端 `DEFAULT_THEME_ID` 同步）。
跟随一并改关：开着时系统浅色的机器会被校正成「极简灰蓝 · 浅」，「深色」就落空了。只管没存过设置的新用户，老用户存的主题与跟随开关不动；琥珀仍是 Mesa 自己的配色、品牌琥珀光标不变，只是不再是首屏。

### 2026-10-26 · 切对话直接显示：撤掉「排好再露」遮罩，点开前先取好记录、标签第一帧就带着整段

用户：切换会短暂黑一下才显示，「直接显示新会话不行吗」，拍板「逐个消掉切换后还会变高度的地方，然后去掉遮罩」，并问以后的新对话怎么办。
在 Mesa Dev 挂临时探针（本机 WebSocket，量完已撤）逐帧点 6 次切换：点下去约 200–300ms 后新标签先空一帧（15–70ms），记录到了被遮 150ms 再淡入；**出字之后一个字都没动**——黑是空帧 + 遮罩，遮罩没东西可遮。
真 WKWebView 用本机三段真实对话（中位 / 九成位 / 最大 5042 条）复现，另查出两处：①React 19 按对象引用比 `dangerouslySetInnerHTML`，ChatMarkdown 每次重画都重设 innerHTML（切过去后整屏段落被重写两次，表格壳 / 高亮 / 文件链接重做）；②整段接上的那一下内容在上方长高，滚动事件把「跟着底」断了，偶发停在中间一帧再跳回底（3 次里 1 次）。
定案：遮罩（`chat-veil.ts`）删除，聊天层与对话页回放都直接显示；点开只看的对话前和接回身份一起等记录页 + 更早整段（最多 350ms，原画面留着），TerminalView 摆记录改 `useLayoutEffect`、缓存里有就同步摆（`VersionedCache.peek`）；innerHTML 对象按 html 记住；跟底只在往上挪时断。修后真 WKWebView 切换 6 组（三段对话 × 整段一次到 / 先一页再接齐）、往上翻 3 组全 0 次错位；没在 Mesa Dev 里复点（窗口在后台时页面不跑）。
回答「以后的新对话」：这几处是机制层面的，跟哪段对话无关；会晚到的内容只有固定几类（图片、公式、高亮、文件链接），规则写进 terminal.md（上屏后不得再改高度、innerHTML 对象要记住），量测页面收进 `scripts/chat-layout-measure/`，改聊天区后跑。
被否：保留遮罩只缩时长——遮的是空，越短越像闪；新旧两个标签叠着、新的排好再换上——取好记录再切更简单，且原画面本来就留着。

### 2026-10-26 · 实时预览去掉分段提问的回显

用户截图：项目里新对话的第一句带项目说明，几段之间隔空行；读屏的回显续行只跳到第一个空行（`echoStart`），其余几段连同人说的话被当成回复，聊天层灰字把整段提问再画一遍、光标接在末尾。改在聊天层算预览处：`dropAskedEcho` 按顺序把开头能在最近一条用户消息里找到的行去掉（短行只在紧接上一行时算），各家读屏共用，不改每家的画面布局。

### 2026-10-26 · Codex 的 app-server 拿齐 PTY 上的 Agent 变量

用户实测 Codex 里出图技能用不了，`$MESA_IMAGE_TOOL` 为空。Codex 在 Mesa 里经私有 app-server 跑（chat_channel.rs），命令由 app-server 执行、不经 PTY，而出图工具路径只在 `spawn_tracked` 注入 PTY。**规则**：PTY 上另加给 Agent 用的变量收在 `pty.rs pty_agent_env`（出图工具路径、Windows 的 `PYTHONIOENCODING`），同时交给 app-server；以后往 PTY 加这类变量要一并加。10-25 的九家核对没走 app-server，漏了这家。

### 2026-10-26 · 长对话只画视野附近；遮罩收紧到 400ms

复查记下的第四处，也是「为什么别家点了就出来」的主因：整段一次取齐后几千条一次全画（最大那段开发构建 270ms），遮罩只好等满 600ms。照 VS Code 聊天面板的做法（虚拟列表：没量过的估高、量过的记实高）做 `src/virtual-window.ts` `useVirtualWindow`，ConversationView 用，聊天层与对话页回放都走它：
30 段以上只画视野上下各 1.5 屏，其余是上下两块占位。关键取舍：**往上接画时上方占位先不动**，画完按「新旧窗口都画着的第一段」位置差一次扣掉——首版按估高先扣，新画的几段比估高矮时内容先变矮，浏览器把滚动位置压回去还发一次 scroll 事件，聊天层当成人离开了底部（实测打开最大那段停在离底 425px）；改后贴底正常。窗口还盖得住视野上下各半个余量就不换，防抖。
真 WKWebView 用真实会话量（开发构建）：换上整段 max 5042 条 270 → 87ms、p90 1422 条 105 → 69ms；模拟人往上滑 5 秒，max 内容错位 0 次、遮罩外的 scrollTop 改写 0 次，p90 两次 5px 以内的错位（窗口边界上 `.ccode-chat-user-row` 外边距差）。
遮罩随之收紧：停稳 120 → 90ms、上限 600 → 400ms；后端 120ms 内交回整段时露出在 250–340ms，两份缓存都命中时只等排版。后端慢（开发版 Rust 交回要 500ms）时到 400ms 先露出，整段接上那一下滚动条变一次。
已知限制：没画出来的段落不在页面里，网页自带的查找找不到它们（Mesa 没有接网页查找；对话页的搜索走后端 `locate_session_matches` 定位，命中那段钉住必画，不受影响）；也没法一次框选复制整段对话。

### 2026-10-26 · 看过的对话整段记录留在内存里

复查记下的第三处：只看不接的标签切走就收掉，切回去要重新读最近一页、再读整段更早的（最大那段后端 219ms、传 9MB）。最近一页本来就按会话更新时间缓存（`conversationPageFor`），这次给「更早的全部」也加缓存：`conversationRestFor` 按「会话 + cursor」认版本——[0, cursor) 这一段写完就不会再变，留最近 8 段（`REST_CACHE_LIMIT`），聊天层与对话页回放共用。两份都命中时同一拍拿到整段，遮罩只等排版。

### 2026-10-26 · 只看不接的对话用到才建终端

复查记下的第二处：侧栏每点一段只看的对话都会新开一个标签，xterm（含 WebGL）虽已推到第一帧之后建，仍是一次约 30ms 的长任务，大多数时候根本用不上。改为被聊天层盖着、不自动启动的标签不建 xterm：切到终端层 / 窥视时建，发第一句接回时 `launch` 先 `ensureTerminal()` 现建（等它挂好、再等一帧让 fit 量到真实大小，最多 2 秒；建不起来照旧报「这次没能按画面大小启动」）。有 `resumeKick` 的不推迟；恢复占位标签的目录检查不再依赖终端建好。没改成「复用同一个只看标签」：一个标签换会话要把 TerminalView 里几十份按会话的状态逐个清掉，风险比收益大。

### 2026-10-26 · 藏着的对话不再白重画

用户：「没做完的全部做完」。复查时记下的第一处：打开着、没在看的标签，记录一刷新聊天层就整段重画、跑一次贴底（实测四段每 0.7 秒各一遍）。`memoWithLatestFunctions` 加 `frozen`：为真时比较直接判「没变」，不重画；终端页给没在看、也不在阅读区右栏的标签传上。露出来那一下 `frozen` 变假，按最新的记录画一次，贴底照常。只冻画面：TerminalView 读会话、判回合、发通知都不受影响。

### 2026-10-26 · 操作流畅性这一轮复查：改错的三处

用户：「你改了这么多，哪里改错了，有没有没修复的」。逐个复查当日 9 个提交，查出三处是这一轮带进来的，当场修掉：
一，**排好再露把人刚发的第一句也遮了**（6b41f7e）：新对话从空到有一条，同样算「从没有到有」，自己发的话要等 120–600ms 才出现。`useSettleVeil` 加 `skip`：等回复中、或列表里只有人说的话时直接露出。
二，**启动后预载 PDF 阅读把 pdf_viewer.css 的全局 `:root { color-scheme: light dark }` 提前带了进来**（914ace9）：它插在 App.css 之后、同权重，盖掉应用自己的配色模式，原生控件改跟系统明暗走（真 WKWebView 实测：加载后从 dark 变成 light dark，浅色主题同样）。原先打开过一次 PDF 也会这样，预载让它每次启动都发生。App.css 加 `:root:root` 两条把原结果钉住（其余平台 dark、Windows 浅色主题 light），复测加载后仍为 dark。
三，**对话页回放后台接齐更早记录时按旧长度截**（c280292）：接的那一会儿若轮询刷新过、并进了滑出窗口的几条，会把它们截掉。改为在现有列表前面接（`mergeConversationPages`）。
其余逐项核过没发现问题的：34 个命令挪后台（前端调用点逐个看过等待关系）、对话页分段渲染、轮询统一（驱动通知的计时器没动）、聊天层不陪跑重画（比较时只忽略函数、转发到最新闭包）、启动包守卫、目标卡停止、切对话不再停在上面、整段一次取齐。

### 2026-10-26 · 对话整段一次取齐：往上翻不再一页页接，滚动条一开始就是全长

用户：切一段对话往上划不丝滑，滚动条由长一下变短，问能不能做成 Claude 客户端那样，再不济看看别的客户端怎么做。
**别家的做法**：VS Code 的 Copilot 聊天把整段会话放在内存里，用虚拟列表渲染（`.reference/vscode` `chatListRenderer.ts` `ChatListDelegate`：没量过的按估计高度、量过的缓存），列表一开始就知道全部条目，滚动条从头就是全长；
Claude 等网页客户端打开对话也是一次拿到整段再渲染（据我们所知，未在本仓库验证）。共同点：滚动范围一开始就覆盖整段，不靠「滚到顶再接一页」。我们原先是从尾部按 192KB / 40 条一页往前接，每接一页滚动条缩一截，滑到顶还要停下来等。
**量过再定**：本机 129 个 Claude 会话文件中位数 4.9MB、p90 15MB、最大 93MB；后端整段解析（release）17ms / 55ms / 219ms，传给前端 0.7 / 3 / 9 MB；真 WKWebView 里一次渲染整段（开发构建）52 / 101 / 270ms，之后滚动 p95 18ms。
同一组真实会话模拟人往上滑 4 秒：原分页 p90 那段滚动条变了 21 次（最多变 48%）、有 112 帧卡在顶上等下一页、p95 39ms；整段取齐后 0 次、0 帧、p95 18ms。最大那段露出要到遮罩上限 600ms，之后同样 0 次。
定案：首屏照旧先拿最近一页，随即调新命令 `get_session_conversation_rest`（`before` = 首屏 cursor）在后台接齐更早的全部，接齐后不再分页；聊天层与对话页回放都这样，读不出时退回分页。
顺带修两处老问题：开着的对话已接上更早记录后，最新一页往后挪会让中间那段从画面消失（每次刷新先把滑出窗口的并进「更早」，`slidOutOfWindow`）；只看不接的对话转接回同一份文件时，已接齐的更早记录带过去，不再缩回一页重接。
没做：虚拟列表（ConversationView 按轮分组、展开状态都在里面，改动面大；当前最大会话整段渲染开发构建 270ms 一次，先不做）。

### 2026-10-26 · 切对话时上方文字不再抖：刚摆出的对话排好再露，程序滚动不再触发补页

用户截图：每切到「文档与代码一致性全面核查」，上方文字都会抖两下，问切换对话还有哪些观感问题、怎么根治。在 Mesa Dev 里挂临时探针逐帧量（本机 WebSocket，记聊天区 scrollTop 改写、ResizeObserver、DOM 改动；量完已撤）：
第一屏贴底摆出后 50ms 内表格套壳与文件链接等改动让内容矮了 60px，370ms 时又接上一页更早的（+200px），随后一处正文重排又矮了 59px；贴着底时每次变高，上面的字就整体挪一下。补页是贴底这一下程序滚动发出的 scroll 事件被当成「人往上翻到离顶三屏内」触发的。
真 WKWebView 小页面复现（18 条带表格、行内文件路径、代码块的对话，文件核实延迟 90ms，有更早一页）：修前露出后 2 秒内上方文字可见地挪了 4 次，其中一次有 23ms 整屏换成更早的一轮；修后 0 次，露出时刻从 120ms 推迟到约 320ms。
定案：①`useSettleVeil`（`src/chat-veil.ts`）：从没内容到有内容起把内容根设成透明，尺寸 120ms 不再变且没在接更早一页时淡入，最多遮 600ms；聊天层与对话页回放共用，已开着的对话切回来不遮。②`useAutoLoadOlder` 只认滚动区里有过滚轮、拖滚动条、触摸、按键之后 1.2 秒内的滚动。③行内文件链接的核实结果：是文件的记 5 分钟（原 15 秒），重开一段对话时链接在第一帧前套上；不是文件的仍 15 秒。
被否：逐个装饰改成上屏前同步做——文件核实、引用查询、代码高亮都要异步取东西，堵不完；只在贴底时禁止滚动修正——贴底本身就是要让最新的露在底部。
没做（另记）：打开着的对话在后台仍随记录刷新重画（实测四段藏着的对话每 0.7 秒各跑一次贴底）；只看不接的对话每点一段就新建一个标签，xterm 虽已推到第一帧后建，仍是一次约 30ms 的长任务。

### 2026-10-26 · 切到一段对话不再停在上面：自动接更早一页时贴着底就继续贴底

用户：切一次对话，不在最底部，闪一下后跳到这段对话的上面；怀疑是上一轮「聊天层不陪跑重画」造成的。在 Mesa Dev 里挂临时探针（本机 WebSocket，记聊天区每次改 scrollTop 的调用栈、ResizeObserver 回调；排查完已撤）点开同一段对话复现：
最新一页 1407px、窗口 1086px，贴底后一次滚动事件落在「离顶三屏内」，`useAutoLoadOlder` 自动接更早一页，`loadOlder` 先把「跟着底部」关掉；接上后内容 2124px，锚点没挪，停在 321/1038。
再用真 WKWebView 小页面把聊天层套与不套 `memoWithLatestFunctions` 各跑一遍，最新一页只有一轮半时两者都停在最顶上——**不是那次改动引起的**，是 10-21「往上翻自动加载」与 10-24「阅读位置自己锚」叠出来的老问题，对话越短越容易碰上。
两处改：①`loadOlder` 只在离底超过 56px 时才关跟随，还贴着底就接着贴底；②`pickAnchor` 选到整块在顶线以下、但它是这一层唯一子元素的包装层（聊天的栏宽容器）时往里找——往包装层开头插内容它自己不挪，锚它等于没锚。同一小页面复测：一轮半 / 两轮半 / 三轮半三种长度都停在底部；先翻到最顶再接更早一页，眼前那一轮（回答 25）留在原处。

### 2026-10-26 · 操作流畅性一批：写库命令挪出主线程、长列表分段渲染、定时刷新统一、聊天层不陪跑重画、启动包瘦身、目标卡能停止

用户问「整体的操作流畅性可以优化哪几个方面」，看过五个方向（主线程等待、长列表、轮询、运行页重渲染、首次打开大模块）加两处操作路径缺口后说「全部都做」，按主题逐个提交。

一，**写 app.db / 扫目录的同步命令挪出主线程**。10-24 只挪了四个轮询命令；剩下仍有 34 个同步命令要开 app.db 写锁或扫目录（目标 / Run 增删改查、对话元数据、接力登记、自定义运行时、`read_project_status`、`run_artifacts`、`font_status` 等），后台在写库（用量重建、会话扫描落缓存）时主线程最多等满 `busy_timeout` 5 秒，所有终端一起停。全部改 async 外壳 + `_sync` 本体，守卫测试名单扩到 13 个文件。只碰内存、读写一两个小文件的（`pty_resize`、配置读写、`save_terminal_replay` 封顶 256KB）照旧同步，不为挪而挪。挪出后不再按调用顺序串行：逐个核过前端调用点，fire-and-forget 的只有两个 `claim_next_session_for_*` 与 `run_attach_session`，前者在会话文件出现前几秒就登记完、后者只回填 session id，顺序无关。

二，**对话页列表分段渲染**（`src/progressive-rows.ts`）。本机 Claude 一家就有 1325 个会话文件，列表每次切筛选、选中、轮询刷新都整列重画上千行。改为先画 150 行，滚到离底三屏内再接下一段；不放「加载更多」按钮和提示行（同 10-21 回放往上翻「要无缝衔接」口径）。换筛选 / 搜索词回第一段，同一筛选下刷新不收回；选中项（↑↓ 切换、外部跳转）在后面时画到它为止。「全选筛选结果」与计数仍按完整列表。没用虚拟滚动：行高随标签、正文命中摘要变化，虚拟化要量高度，代价和收益不成比例。

三，**定时刷新统一走 `src/polling.ts`**。前端约 20 处 `setInterval`（2–120 秒）各写各的：多数窗口最小化 / 关到托盘后照样拉后端，慢命令还会一轮叠一轮。改为 `usePolling`（声明式，`null` = 不轮询）/ `pollEvery`（已有 effect 里用）两个入口：窗口隐藏时停、回前台立刻补一次再接着定时，上一次没回来不叠下一次，`alive()` 丢弃卸载后回来的结果。迁了 17 处数据轮询（目标列表、定时任务、评审、Git 面板、后台任务、雷达书标、对话页、用量余额、侧栏会话、工作台定时摘要、终端 cwd 等）。**不迁**：终端页认会话（`linkTick`）、PTY 静默 / 生成中判定、空闲 30 分钟收标签、回放快照保存——窗口藏着时也要照常判断，通知靠它们；纯界面计时（倒计时、动画、相对时间刷新）也不迁。

四，**运行页：别的标签出字，这个标签的聊天层不再跟着重画**。先量：每个标签的聊天层（`ChatSurface`）与状态栏都在 `TerminalPage` 里一起画，`sessionByTab` 任何一个标签变（实时预览约每 300ms 一次）整页重画，几十个内联闭包让 `memo` 形同虚设——JSDOM 里量一个聊天层白重画一次，200 条消息 10.7ms、600 条 30.8ms（开发构建，量级参考），5 个 Agent 同时出字时每秒白画几十次。改法 `src/stable-props.ts` `memoWithLatestFunctions`：比较时函数算相等、交给子组件的是按路径转发到最新闭包的固定函数（跳过重画后点按钮拿到的仍是这次渲染的闭包），`onPickLaunch` / `runtime` / `mesaCommands` / `colors` 按指定深度往下比，其余 props 只比一层、空数组算相等；同一测量换上后 0.1ms。没拆 `TerminalPage`：一万行的页面拆组件改动面太大、收益集中在这一处。被否：给 `ChatSurface` 直接 `memo` + 忽略函数的比较器（跳过重画后子组件手里是旧闭包，会拿到过期状态）。

五，**启动包瘦身 + 空闲预载**。原想的是「首次打开大模块时顿一下」，量下来先发现启动包回退了：v1.6 首屏 224KB，现在入口连静态依赖约 8.2MB——`manualChunks` 把共用的 `vite/preload-helper` 收进了 monaco 块、把 `dompurify` 收进了 mermaid 块，入口为一个小函数静态带上整个 3.9MB monaco 与 2.6MB mermaid；另「从手机添加」弹层 → 文件预览弹层静态引了 PDF / Word 预览，pdfjs（827K）与 mammoth 一串（约 800K）进了入口块。修：两件小东西单独成块，预览弹层里的七种预览改 `lazy`；入口块 1.45MB → 0.47MB，连静态依赖约 0.7MB。加 `entryGuardPlugin` 守住（入口及其静态依赖出现这六家就构建失败；删掉 runtime 那行实测会报出 monaco 块）。瘦身后运行页、项目页、文件预览编辑器（monaco）、PDF 阅读第一次打开要现载，`src/idle-preload.ts` 在启动 2 秒后趁空闲依次 import（一次一块、载完再等下一个空闲；WKWebView 没有 `requestIdleCallback`，退回 1.5 秒定时）。mermaid 不预载，只有带图笔记用得到。

六，**收起侧栏时找不到没说话的对话 / 纯终端**：核对发现 10-24「探出整栏 + 岛上对话切换器」已经解决（`RailPeek` 探出的是同一棵树，开着的都挂着；岛上切换器 `paletteOpenChats` 列全部打开的对话，纯终端也算），§12 那条遗留没跟着划掉，这次只更正文档。

七，**进行中的目标卡加「停止」**（§12 普通目标待拍板第①条，用户这次说全部做）：在「继续」旁，次要样式，确认后交互运行杀这条 Run 的终端进程（`pty_id_for_run` → `pty_kill`，后端按「用户主动停止」收尾，有可审成果照旧进待验收），无头运行 `run_cancel`。这个 Mesa 里找不到进程时不调 `run_close` 兜底——另一个 Mesa 开着时进程在那边，兜底会把还在跑的标成已停止；只提示点「继续」打开再停。归档按钮的禁用提示改指「停止」。

### 2026-10-26 · 浮层入场 / 退场只淡入淡出，不再缩放

**同日追加（用户：还是有，「最后面少一个字符」）**：用户两张截图对比，打开瞬间与停稳后右侧提示字差 6px、截断多吃一个字——打开那一刻滚动条按系统原生浮层画（宽 0、拇指闪一下），随后换成自绘 6px 经典滚动条占掉布局宽。拍板 Mac 上 `.ccode-float-surface` 设 `scrollbar-width: thin`，同侧栏树 / 输入框 / 聊天区的 Mac 口径，全程原生浮层滚动条、布局宽 0；WKWebView 实测内容宽从第一帧起不变。Windows 仍走自绘。

用户：点开聊天输入框「＋」菜单，「后面的字符缩进一下」。真 WKWebView 逐帧量：滚动条宽度从第一帧就定（排除），右对齐的提示字 150ms 里从 295.4 滑到 298——`ccode-pop` 的 scale(.98→1) 以中心缩放，右侧文字先内缩再弹回。拍板全站浮层（`.ccode-float-surface`、悬停提示、toast 共用 `ccode-pop`）入场只淡入、退场 `ccode-pop-out` 只淡出；改后同一测量从第一帧起停在 298。锚定 transform-origin 两条类暂留不起作用。

### 2026-10-26 · 项目说明内容收口：文件清单折叠同类、规则说白话、去重、撤「人的决定」、Windows 补 Python 提示

用户让整体看一遍新对话附带的项目说明。对照两段真实对话的原文，拍板按六条全改，会话包 / 目标包的范围（2026-09-10「对话不带目标」）不动：①文件地图目录在前，同一扩展名 ≥6 个折成「另有 N 个 PDF 文件（未逐个列出）」，不占 24 项上限——实证「综述流程测试」根目录 93 篇 PDF 列了 18 篇，`references.bib`、`outline.md` 被挤掉，规则却让 AI 优先用 references.bib；②规则里的档案卡机器键 `科研工具/manuscript：word` 渲染时换成界面说法「稿件载体：已有 Word（人工插件验收）」，认不出的工具键不带；字段表拆到纯模块 `research-tool-fields.ts`，TASK.md 同口径；③「按用户这次说的做」原在工作环境和技能纪律各说一遍，归技能纪律；工作环境补一条新文件放哪（科研：已有对应目录，否则 output/，不散在项目根；办公：和同类放一起；编程不写）——实证 Agent 翻了四个目录才决定总结图落点；④「人的决定」从来没有数据来源（两种包都不传）却是可勾选项，撤掉：旧模板里的 `{{人的决定}}` 仍认得、渲染为空，勾选模型读模板时略过，旧档案照样能用勾选改；⑤Windows 的「本机 Python」两条与 TASK.md 共用一处，自动包与自定义模板都追加在末尾。包头「你正在项目「」不动（工作台与 Rust 侧靠它认包）。

### 2026-10-26 · 改动面板 diff 对照 Claude 桌面版重排：行号列 + 左缘色条 + 淡底

用户截图对比 Claude 桌面版：Mesa 改动面板整块饱和墨绿底、`+` 混在正文里、没有行号。拍板照 Claude 改：每行分四列——左缘 3px 语义色条（加绿删红）· 行号（加行 / 上下文取新文件行号、删行取旧行号，`diff-intraline.ts diffLineNumbers`）· `+`/`-` 标记（语义色）· 正文（l2 阅读色），折行对齐正文列，行号与标记 `select-none` 不进复制；整段 diff 文本里的 @@ 行也换成块头白话。深色主题 `--color-diff-add/del-bg` 从实色 #10331f / #381e24 改为同色相 13% 半透明淡染，叠在各主题自己的底色上；浅色主题沿用浅底深字不变。令牌全站共用，审阅视图与对话里的改动对比同步变淡。

### 2026-10-26 · 收掉「想法期只读保护」开关，聊想法固定只读开聊

用户问这个开关有没有用：保护本身有用，开关没用——它只管任务卡「聊想法」一路，而聊想法在项目根开对话、不建工作区，关掉就是 AI 在主仓直接改文件、没有验收（与「派生产物直写项目根 = 未验收产物」相悖）；想让它改，聊天输入框的权限现在随时能换（重开接回），比全局开关更明确。拍板收掉设置页那一行、想法区标题行开关、⋯「聊想法（允许改文件）」单次豁免；`onDiscuss` 固定 readonly + discuss + discussOnly；`settings.discuss_readonly` / 前端 `discussReadonly` 删除（serde 不拒未知键，旧文件里的键读进来忽略、写回丢掉，`retired_discuss_readonly_key_is_ignored` 钉住）；设置页那一小节只剩精确注意力标记，改名「对 Agent 的标记」；当前 Agent 做不到只读时想法区标一句「X 不能只读开聊」。

### 2026-10-26 · 聊天权限第一档改名「先出方案」；只讨论的目标 / 想法里不给开工

用户问「只讨论」要不要改名，按推荐拍板：聊天权限菜单第一档改叫「先出方案」（id 仍 `discuss`，菜单说法「方案你点头了再…」，本机设置注记同改）——六家的这一档是计划模式，方案写好点头就在同一段对话里开工，「只讨论」说不准了；Codex / Grok 这一档虽只读，也确实只出方案。「只讨论」留给项目页目标权限与任务卡「聊想法」（以及 MCP 登录），那是只聊不做、没有验收环的约定：新增 `PendingTerminal.discussOnly`（goal-run 不验收的目标、TaskCardsSection 想法保护、StepFlow MCP 登录置上，Tab 透传、只进内存），这类标签方案卡不给开工与结束计划模式（`planCardChoices`），`onPlanLeft` 与 Claude 会话文件的模式跟随都不把它改成可写——之前加的「按方案开工」会在这里绕过验收直接改项目文件。常用词对照新增「先出方案 / 只讨论」一行写明区别。

### 2026-10-26 · Qwen / OpenCode 接上只讨论（计划模式），方案确认卡扩到六家

用户拍板接上。实测（同日假网关 TRIGGER_PLAN）：Qwen 0.25.3 `--approval-mode plan` 是硬保护（改状态的命令被拦），`exit_plan_mode(plan)` 弹「Would you like to proceed?」四项；OpenCode 1.19.3 `--agent plan` 自带权限只禁改文件、bash 照跑，plan_exit 要实验开关。改法：① `readonly_args` 填上两家，`agents::readonly_min_version`（Qwen 0.25.3、OpenCode 1.19.3）在启动与检测（`readonly_supported_at`，徽标置灰）两处把关，查不到版本当不支持；② `readonly_launch_env`：OpenCode 只讨论加 `OPENCODE_EXPERIMENTAL_PLAN_MODE=1`，并把 agent.plan.permission（`"*":"ask"` 兜底、只读几样放行、edit 只放行方案文件）并进内联配置——不写用户配置，pty_spawn 在拿到只读参数后调；③ Qwen 的结束计划旁路只有允许 / 拒绝两键，`channelOwnsMenu` 遇到结束计划工具让给屏上菜单，ChatSurface 方案卡排在旁路审批卡前；④ `tui-menu colorMarkedMenu` 认 OpenCode 那种没有 ❯、当前项只靠序号颜色的菜单（要有按键提示、颜色恰好一行不同；两项时看夹在中间的说明行定「没选中」的颜色）；⑤ 选项表加 Qwen「restore previous mode (<模式>)」（写「回到原来的权限」，和手动批准那项区分）与 OpenCode「Yes / Switch to build agent」；⑥ e2e 计划导出 `discuss_env`，chat-capture 只讨论档用它。

### 2026-10-26 · 界面缩放、最小窗口尺寸、换屏 / 缩放后画布重画

用户问「不同分辨率下能不能清晰显示」，查出四处缺口后拍板补上。① 缩放走 webview 原生 zoom（`ui_zoom.rs`：WKWebView `pageZoom` / WebView2 `ZoomFactor`），不用 CSS `zoom`：原生缩放同步改 `devicePixelRatio`，终端与 PDF 按新像素比重画就清楚；CSS zoom 下 xterm 鼠标坐标错位。档位 80/90/100/110/125/150% 以前端 `ui-zoom.ts` 为准，Rust 只夹 [0.8, 1.5]（测试读 Rust 常量钉两端）；存在 `settings.uiZoom`，`update_settings` 带上它时顺手套到主窗口，开机在 setup 先套免得首帧跳。快捷键 ⌘= / ⌘-（Windows Ctrl），**不设复位键**——⌘0 已是「光标移到侧栏」（2026-10-24），复位走提示里的「恢复 100%」与设置页；Windows 上光标在终端里让给终端（`globalHotkeyAllowed` 同口径）；编辑器调字号、Mermaid 大图缩放先 `preventDefault`，全局见 `defaultPrevented` 让路（Mermaid 监听改捕获阶段）。② 最小窗口尺寸 = 网页 720×480 × 缩放（对齐 App.css 最窄断点 720px），封顶所有屏里最小可用区域的 90%，小屏放大后仍拖得动；不写进 tauri.conf（dev 配置整体替换 windows 数组会丢）。③ **像素比变化统一走 `device-pixel-ratio.ts`，媒体查询 + resize 两路都听**：真 WKWebView 实测 pageZoom 1→1.25 后 dpr 2→2.5，但 `(resolution: 2dppx)` 仍匹配、不发 change，只有 resize（xterm 自己也是两路都听）。终端单元格宽补位、PDF 页（`PdfPreview` 渲染依赖加 dpr，连续阅读共用一份监听）都接它。④ 原生红绿灯不随缩放变：标题栏让位写成 `calc(78px / var(--ccode-ui-zoom))`，80% 时不压项目芯片；垂直方向随缩放偏移不处理（tauri 2.11 没有运行时改红绿灯位置的接口）。⑤ PDF 首页缩略图按像素比出图（封顶 3 倍）；文稿 / 表格缩略图本是 SVG，不动。

### 2026-10-26 · 文件页并排对照与 PDF「整理为笔记」

同批第十条。并排对照不做多页签（文件页定位是「列表 + 一份预览」，多页签要重做 ↑/↓、未保存确认与窗口态）：预览头「对照」把当前文件钉到左栏（`compare`），主预览照旧随列表与 ↑/↓ 换；左栏有独立的未保存确认（`compareDirtyRef`），改名 / 移动跟到新路径、删除即收，关预览一起收；宽屏侧栏与窗口预览出现，窄屏不出；换宿主同样 arm 草稿。PDF「整理为笔记」从 TerminalPage 抽到 `pdf-organize.ts`（运行页与文件页共用：精读步在跑时预填终端，项目页调用经 `onLaunch` 跳运行页）。

### 2026-10-26 · 表格预览：排序、框选复制、加载更多、日期格

同批第九条。`read_sheet_preview` 加 `maxRows`（默认 200，前端每次 +1000，后端封顶 2 万）；CSV 改经 `read_text_document` 整份读（原来 256 KB 截断后再按 200 行切）。calamine 开 `dates` feature（chrono 已是直接依赖，不新增 crate），日期 / 时间 / 时长格按类型格式化——原先 `ExcelDateTime` 的 Display 打出序列号。排序与复制是纯前端（`sheet-preview.ts`：`sortedRowOrder` 稳定排序、第一行当表头、数按数比含千分位与百分号、空格在后；`rangeTsv` 制表符分隔、含换行引号按 Excel 规则加引号）；有合并格时不排序（合并区坐标按原行算，排了就对不上）；排序只作用于已载入的行，提示里写明。

### 2026-10-26 · Jupyter 笔记本与音视频预览

同批第八条。① `notebook.ts` 解析 nbformat 4（旧版提示用 Jupyter 另存）：相邻同流输出合并、图片优先于 text/plain、svg 输出转 base64 当 `<img>`（不进 DOM）、traceback 去 ANSI；`NotebookPreview` 经 `read_text_document` 读整份，Markdown 单元走文档渲染、代码单元转围栏复用代码高亮与复制钮，text/html 输出走文档清洗（不跑脚本）；「源码」回 Monaco 编辑 JSON。② 音视频不再整份 base64 过 IPC：**开启 Tauri asset 协议（cargo feature protocol-asset，tauri.conf `assetProtocol.scope = []` 默认什么都不放行）**，新命令 `pdf::grant_media_url` 过读取白名单后 `asset_protocol_scope().allow_file` 只放行这一个文件，前端 `convertFileSrc` 流式播放；CSP 的 media-src 加 asset 源。WebView 放不了的编码由播放器 onError 提示系统打开。随包许可清单已重新生成（http-range）。

### 2026-10-26 · 方案确认卡扩到 CodeBuddy / Gemini / Kimi；Codex、Grok、Cursor 不做

用户追问其他几家。假网关 TRIGGER_PLAN 扩成各协议通用（`plan_step`：按这一轮已有几个工具结果走「写方案文件 → 结束计划 → done」，方案路径从各家系统提示里取），逐家实测出口：CodeBuddy 2.175（只有 REPL，写方案文件在 ptc 下要先批一次；Ready to code? / 1. Yes / 2. No, keep planning / 3. Exit plan mode——Yes 回到启动时的权限，Exit plan mode = 结束计划但不按方案做）、Gemini 0.65（框里 Ready to start implementation? / 自动 = Auto-Edit、手动 = Default / 3. Type your feedback 直接打字）、Kimi 2.3.1（Ready to build with this plan? / Approve 回到启动权限 / Reject / Revise 要先回车再打字）。四家改方案的意见都是「带意见的拒绝」、留在计划模式。改法：① `plan-approval` 选项表加这几家的写法，新增 kind `leave`、`openFirst`；② 方案原文三级来源：旁路 plan > 会话文件里写进 `plans/` 的那次调用（Write.path / write_file / CodeBuddy REPL 代码里的 Write）> 屏上读（`screenPlan`：Claude「Here is Claude's plan:」、CodeBuddy「Ready to code?」、Gemini「Ready to start implementation?」、Kimi「┌ plan:」框；编号清单只在碰到菜单第一项时停），屏上读的照原样分行、注明可能只有一截；③ `answerMenu(index, { text, openFirst, onDone })`，开工 / 结束计划的键真按下去才 `onPlanLeft` 把标签从只讨论换到所选档（不在四档里的 = 跟本机设置）；④ `PLAN_FIRST_AGENTS` 扩到四家。**不做的**：Codex（只讨论是 `-s read-only`，没有结束计划的工具；自带的 Plan 协作模式 Mesa 没接）、Grok（只讨论是 dontAsk + 只读沙箱，exit_plan_mode 会弹 a/s/c/q 方案查看器，但沙箱不变、批了也动不了手）、Cursor（假网关下起不来，没法核实）。另查到 Qwen 0.25.3 已有 `--approval-mode plan`、OpenCode 有自带的 plan agent，只讨论可以接，待拍板。

### 2026-10-26 · 「＋ → 引用项目文件」改成挑文件弹层

用户：点了只在光标处插个 `@`，选不了文件，要像 Codex「从资料库添加」那样点开就能挑。改法：新弹层 `ProjectFilePicker`——列这个项目最近改过的文件（新命令 `list_recent_files`，不限类型，跳过点开头与依赖 / 构建目录，最多扫 2 万个、取前 300，只读元数据），搜索走现成的 `search_files`（只留文件），缩略图（同日用户追问「不可以以缩略图的形式展示吗」：不只图片——`file-thumb.ts` 给 PDF / Word 画首页、表格 / CSV 画前几行、文稿和代码画开头几行，后三种排 4:3 小纸免得缩成几道线；滚到看得见才画、同时最多三张、按修改时间缓存，读取走后端白名单）；每次打开是列表（同日用户：默认用列表，列表行也带小缩略图），右上角可换网格看大图、不记忆，点行勾选可多选、双击直接添加。添加的落点定为**附件卡**（与「文件或图片」、拖入同一条路，发送时绝对路径跟在正文后），不是 `@相对路径`：卡片能看缩略图、能进看图标注台，和截图里「添加」的语义一致。打 `@` 就地搜、插 `@相对路径` 保留，给只想在句子里提一下文件的人。

### 2026-10-26 · HTML 报告、Word、PowerPoint 预览补强

同批第七条。① HTML：预览消毒改为 DOMPurify html+svg+svgFilters+mathMl 配置（保留内联 style、内嵌 SVG、MathML），仍剥 script / 框架 / 表单 / base / srcset；编辑器只读到 256 KB 时渲染另经新命令 `read_text_document`（同根约束与编码识别、32 MB 封顶、不给保存）读整份；不跑脚本——交互图表给「在浏览器打开」（openPath，系统默认浏览器），**不放开 iframe 脚本**（不透明源沙箱里跑任意本地 HTML 脚本的风险没有收益）。② 新模块 `office_view.rs`：`docx_features` 数 mammoth 丢掉的公式（m:oMath）、修订（w:ins/w:del）、批注、页眉页脚、文本框、文献引用域，前端黄字如实说；`slides_outline` 按 presentation.xml 放映顺序抽每页标题 / 段落 / 第一张图（单张 3 MB、总 30 MB）/ 备注与首页缩略图；`office_to_pdf` 找本机 LibreOffice（PATH + 三平台默认位置）转 PDF 到 `<config>/ccode/tmp/office-pdf/<路径哈希>/`（读取白名单内，独立 UserInstallation 不抢用户实例，3 分钟超时走 capture_command 杀树，比原文件新则复用）。不装 LibreOffice 的照旧可用，按钮不出现。③ 分流：pptx/ppsx/potx/pptm → 幻灯大纲；doc/rtf/odt/ppt/pps/odp → 中性态 + 可转 PDF；文件页、运行页右栏、办公弹层同一套。

### 2026-10-26 · 文本预览认编码：非 UTF-8 认出来可看可改、照原编码写回

同批第六条。`read_file_preview` 遇非法 UTF-8 时用 chardetng 认编码（新增依赖 `chardetng` 0.1、`encoding_rs` 转为直接依赖），带 BOM 的 UTF-16 先于 NUL 嗅探放行；DTO 新增 `encoding`，版本号仍按原始字节算。`save_file_preview` 新增 `encoding` 参数：按原编码写回，表示不了的字符拒绝（不换问号），UTF-16 手写带 BOM。前端工具条编码小标记，点一下切「改用 UTF-8 保存」（标脏，保存才写）。**台账通道（read/save_research_ledger）不认编码**，非 UTF-8 照旧只读——台账是 Mesa 自己写的 UTF-8，不能被悄悄转码。随包许可清单已重新生成。

### 2026-10-26 · 文件页 / 文件树补齐新建文件、重命名、移动、复制一份、拖入

同批第五条。后端 `fs_tree.rs` 新增 `fs_create_file` / `fs_rename_path` / `fs_move_path` / `fs_duplicate_path` / `fs_import_paths`，与删除同口径（项目根内、受保护路径与根本身拒绝、`validate_fs_name`、重名拒绝；只改大小写经临时名中转；复制不跟随符号链接）。**拖入只复制、只认原生拖放登记的源**：`attach_grants` 原来只登记文件，补一张「拖进来的文件夹」表，`user_supplied` 判定，前端传的任意路径不复制。移动的目标经系统选文件夹窗口选，前后端都校验在项目根内（不做树内拖拽移动——Windows 上开着原生拖放时 HTML5 拖拽不可靠）。前端 `file-ops.ts` 共用：名字输入行（新建文件 / 文件夹 / 重命名，改名默认只选主名）、改名或移走正在预览的文件时预览跟到新路径（先过未保存确认）。运行页文件树不接拖入（终端页有自己的拖放 = 贴路径）。

### 2026-10-26 · 聊天输入框长文：折行就分上下两层，超高渐隐 + 展开

用户拿 Codex 网页端对照：Mesa 输入框写长文时左边一列 ＋ 把字挤成窄条，滚动条露在框里，底边硬切。改法（`ChatComposer`）：一行时仍是「+ · 字 · 发送」同排（2026-10-23 一行口径不变）；字折行或有换行就换成上下两层，字铺满整宽、＋ 与发送挪到下一排，删回一行又合回（按进入时的字数做回差，免得在临界宽度来回跳）。三格同一组节点只换 grid 区域，不重建 textarea——焦点、光标、输入法组词都不丢。平时封顶九行（原六行半），超出时滚动条同侧栏树——滚动时出现、停下消失（同日用户：和聊天层、侧栏一样；先做的「藏起滚动条」作废），按可滚方向给上下沿渐隐；右上角「展开」至少占四成窗口高，Esc / 再点收回，清空或发送后复位。量高度时先压到 0 会把滚动位置挤到底，量完放回原位，在长文中间改字不再跳到末尾。规则落 design-system.md「聊天输入框长文」。

### 2026-10-26 · Claude 计划模式的出口：方案确认卡「按方案开工 / 接着改方案」，只讨论按家分说法

用户问权限菜单要不要加「计划模式」一档：不加——Claude Code / CodeBuddy / Gemini / Kimi / Cursor 的只讨论本来就是各家的计划模式参数，再加一档两档等价。缺的是出口，假网关实测（`gateway.py` 新增 TRIGGER_PLAN：先 Write 方案文件、再调 ExitPlanMode，2.1.308 起方案不在参数里，不写文件只问「Exit plan mode?」）：原来聊天层把这一屏当通用菜单——标题英文、预览是参数 JSON、第三项粘上了按键提示「shift+tab to approve…」。改法：① `approval_from_tool` 认 ExitPlanMode，`ApprovalDto.plan` 带方案原文（hook 的 tool_input 由 CLI 补了 plan / planFilePath，上限 40k 字）；② `plan-approval.ts` 认屏（旁路 ExitPlanMode 或问句「ready to execute」「Exit plan mode?」，且至少一项开工，否则交回通用卡），选项仍照终端原文逐项，只把认得出的说成中文并标开工后哪一档（auto mode → 帮我批准、manually approve → 请求批准、bypass → 完全访问、clear context → 清空上下文再开工），认不出的照原文；③ 卡片 PlanCard：整篇方案 Markdown + 开工几行 + 「接着改方案」输入行，聊天输入框发出的话也当意见；意见 = 挪到「Tell Claude what to change」、打字、回车（实测工具结果是带意见的拒绝，留在计划模式）——`answerMenu(index, text)`，挪完仍先读屏核对高亮再打字；④ `tui-menu` KEY_HINT 认组合键开头的提示行，不再粘进上一项；⑤ 只讨论的标签在 Claude 离开计划模式后跟到所选档（原来 discuss 一律不跟，徽标停在「只讨论」、接着聊又按计划模式重开）；⑥ 只讨论的说法按家分：只有核实过出口的 Claude Code 写「先出方案，你点头再…」（`PLAN_FIRST_AGENTS`），其余照旧。其余几家计划模式的出口未核实，没有这张卡。

### 2026-10-26 · 预览换宿主带上草稿、预览不了的文件给中性态、图片按真实宽高缩放

同批第四条。① `file-draft-handoff.ts`：宿主搬家（文件页侧栏 ⇄ 窗口预览、宽窄屏换位）前 `armDraftHandoff(path)`（5 秒有效），旧编辑器卸载时脏内容连同基线、阅读/编辑态、视图状态寄存，新编辑器读到同一路径取走并标脏，磁盘已变则同时出「磁盘上有新版本」黄条；没 arm 的卸载不寄存（关预览前确认丢掉的不能复活）。文件页侧栏与窄屏两份预览原来同时挂、CSS 藏一份（同一文件两个编辑器各自读盘监听），改 matchMedia 只挂一份。② `UnsupportedPreview`：二进制 / 旧版 doc、rtf 是「本来就不预览」，中性说明 + 系统打开 / 在文件夹中显示；`PreviewErrorState` 只留给真读取失败，并修「无法预览此 文件 文件」叠词。③ 图片：原 transform: scale 在居中滚动框里放大后左上溢出滚不到；改按倍率设真实宽高 + `w-max min-w-full` 包一层 `m-auto`，默认适应窗口（小图不放大），以指针为锚缩放、拖动平移、双击切适应 / 100%，显示像素尺寸与文件大小（`image-view.ts`）。

### 2026-10-26 · 文件预览编辑器：⌘S、撞车对比合并、字号、阅读态查找、切换保位置

同批第三条。① ⌘S 挂在编辑器根节点 capture（沉浸层与对比界面都在根内；对比界面自己 window capture 先接）。② 编辑中不再停订目录监听：dirty 时磁盘内容与基线不同只记 `diskChange` 出黄条，不覆盖；保存被 `save_file_preview` 以「已被 Agent 或其他程序修改」拒绝时直接读盘打开 `MergeConflictView`（Monaco diff：左磁盘只读、右我的可改、`renderMarginRevertIcon` 行间搬块），「保存右边」以磁盘版本号为基线，再撞车就刷新左边提示；「用磁盘上的版本」经确认整文替换并留 undo。后端拒绝文案去掉「请重新打开文件对比合并」（界面已承接）。③ 字号 `editor-font.ts` 存本机、CustomEvent 广播给所有编辑器，⌘= / ⌘- / ⌘0 只在编辑器有焦点时接。④ md 阅读态查找 `md-find.ts`：按块拼文字找、跨行内元素逐节点包 `<mark>`，不进 `.md-cite`（胶囊异步改字会冲掉标记）；查找范围带 `.md-find-scope`，终端页与 PDF 的 ⌘F 监听让位。⑤ 阅读⇄编辑保位置：复用双击跳行的块映射，阅读态顶块→源码行滚到编辑器顶（不动光标），编辑器可见首行→阅读态对应块。

### 2026-10-26 · 预览跟随磁盘变化，字节缓存带版本戳

同批第二条。PDF 字节缓存（`loadPdfBytes`）与图片缓存（`image-cache`）原来只按路径作键，quarto 重新渲染同名 PDF 后同一次运行里看到的一直是旧版。新增后端 `pdf::file_stamp`（大小 + 修改毫秒，与 read_pdf_bytes 同一白名单，白名单收集拆成 `collect_whitelist` / `whitelisted_target` 复用）：PDF 每次打开先比戳，图片缓存「先画缓存、后台核戳、换了再换图」（`revalidateImageUrl`，旧 blob 地址延迟 60 秒释放）。新增 `fs_tree::watch_file`（非递归监听所在文件夹、只认这个文件名、300ms 防抖）+ 前端 `useFileVersion`：PDF / 图片 / Word / 表格预览开着时自动重载——PDF 保留缩放并回到原滚动位置，Word 与表格旧内容留到新的出来、不清空闪一下。md 阅读态借编辑器已有的目录监听，每次变动核一遍已上屏的本地图。

### 2026-10-26 · 文件预览的 Markdown 按「文档」渲染：YAML 头成卡、脚注、引用胶囊

用户「文件预览的问题全部修」第一批。marked 不认 YAML 头，`---` 开头的 qmd / SKILL.md 被排成横线 + setext 二级标题（实测）。新模块 `md-render.ts`：`splitMdFrontmatter` 拆头（至少一行顶格 `key:` 才算，防文首分隔线误判），字段画成 `MdFrontmatterCard`，正文行号偏移 `lineOffset` 加回双击跳源码行；脚注是全局 marked 扩展但**只在文档模式（`withDocMode`）生效**——聊天、任务书照旧，不会因收集了没人输出而吞字；`md-block-map` 改用同口径的 `lexMarkdownDocument`，脚注定义不占顶层元素。引用复用聊天的 `chat-inline-refs.decorateCitations`（cite_lookup 从文件所在目录往上找 references.bib，只读），先于页码链接化执行、`md-pdf-refs` 跳过 `.md-cite`。页内锚点（脚注互跳）只在本预览内找并滚动，不交 WebView 改 hash。文件页、运行页右栏、办公弹层同一套。
### 2026-10-26 · 做完一处就同步文档并提交

用户：「以后做完一个地方就更新文档提交」。定下：一个问题 / 一处改动做完、验过，当场按 AGENTS.md「文档同步」表改受影响的文档、
跑该跑的基线、提交，不攒到用户回头说「提交」；工作区里有别的会话的改动时只提自己这一处。细则在 AGENTS.md「git 提交与单人开发流程」①。

### 2026-10-26 · 运行状态光标加第四态：做完了、还没看＝蓝色

用户：「再加一个，agent 干完活了但是不在那个聊天页面，显示成合适的蓝色，然后点进去查看变成更淡的灰色光标，常亮不动。这个不是等你确认，
别弄混了」。定下：`unread` 用链接蓝（`--color-link`，各主题都有）常亮，取 chat-unread.ts 已有的「跑完了没看」那一笔，看过回 idle；
不用琥珀（琥珀只表示轮到你拍板）。合成取最要紧时排在等确认之后、干活之前。细则见 design-system.md「运行状态光标」。

### 2026-10-26 · Windows 字色整体提亮，聊天正文走满格 l1

用户并排对照 Claude 客户端截图：Windows 上 Mesa「看着有点模糊、发暗，整体字体和 UI」。实测两边都是灰度抗锯齿、字号相当，差在亮度：
Claude 正文约 #f0f0ef，Mesa 聊天正文是 l2（#c2c2c2），侧栏对话名是 l3。定下：Windows 平台块里 l2 向 l1 收 50%；聊天正文与加粗都走满格 l1
（取代 2026-10-25 的「Windows 留 l2 + 六成 l1 加粗」——Mica 下本就只有灰度字，和 Mac 细字是同一处境）；侧栏子树 l3→l2 从浅色扩到深浅都做。
仍不走 ClearType 合成层（2026-10-19 否决不变）。细则见 design-system.md「Windows 正文 l2 也抬」。

### 2026-10-26 · Grok 的思考在聊天层照终端原样显示，只去掉竖线、Thinking 头这些无关的

用户报 Grok 思考时聊天层把竖线框里的思考原文连竖线一起当回复显示。同日试过三版都被否决：脑形图标 + 多行思考栏（别家生成中没有这个样子）、
只在 M▁ 那一行写最新一句（挤牙膏，还和「思考中」来回跳）、逐帧拼出思考全文。用户定：「就之前那种原生的思考显示就可以了，只是把竖条、
thinking 符号这些无关的去掉」。定下：思考框不进回复预览，读屏另读、去掉竖线 / 头一行 / 折叠的「…」后，正文出来前显示在实时预览的位置；样子用别家思考展开后的那一套（小一号、浅灰、左边细线），与正文区分开。
细则见 terminal.md「思考框照原样显示、只去掉无关的」。

### 2026-10-26 · AGENTS.md 收紧：文档按需检索、文档同步只改受影响的

用户：「优化一下 AGENTS.md 以及相关文档，不要反而浪费了时间和精力，使 Agent 作无用功」。定案写进 AGENTS.md 文首：①**省力原则**——每次会话只读 AGENTS.md，architecture / code-structure / conventions 大文件按关键词 Grep 读命中小节，「改动前必读」指相关条目不指整份；§10 用关键词搜、同主题以最新为准。②**文档同步改成对照表**，取代「每次提交前把说明书、教程、README、CHANGELOG、§10、代码地图、conventions 全过一遍」：只改命中行的文档，纯重构 / 按既有规则修 bug / 只加测试不改文档。③**§10 只记拍板、取舍、否决及由此定下的规则**，写拍板、理由和细则落点，细则进 conventions。④AGENTS.md 只留每次会话都要守的硬约束：会话标题、开源与许可、热力图、定时雷达、从手机添加、聊天层旁路、CLI 金丝雀、客户端接力等单领域细则收成一行指针，原文迁进 terminal.md / 新建 `conventions/open-source.md` / design-system.md / `scripts/cli-canary/README.md`（其余已在 pipeline.md、safety.md、design-phone-drop.md、design-client-handoff.md 里的不重复搬）；`.reference/` 只在设计新机制时查。

### 2026-10-26 · 提交前基线按改到的那一侧跑

用户问「每次修改提交前都要三样全跑吗」后拍板改 AGENTS.md：取代 2026-09-22「提交时 `npm test` + `cargo test` + `npm run build` 都过」。只改文档不跑；只改 Rust 跑全量 `cargo test`；只改前端跑 `npm test` + `npm run build`；两侧都改或动了两侧共用的东西（共读的 `tests/fixtures/` 样例、Tauri 命令名与参数、DTO 字段名、双端镜像逻辑）三样全跑，拿不准就全跑。理由：Windows 上一次 Rust 全量构建就要几分钟，跨侧跑换不来信号（改 Rust 不会让 tsc 报错，反之亦然）；CI 每次 push 两平台三样全跑兜底。「基线必须保持全绿」「改了前端必须跑 `npm run build`」不变。

### 2026-10-25 · z-30 全屏页三平台都让出标题栏

用户贴截图：全屏编辑的头一行（文件名 · 全屏编辑 · 保存 · 退出）和 macOS 红绿灯、右上帮助 / ⌘K / 待处理叠在一起。原来只有 Windows 规定页内全屏层从标题栏下沿起铺；现在 `.ccode-app-shell .fixed.inset-0.z-30:not(.ccode-covers-titlebar)` 三个平台都 `top: var(--ccode-titlebar-h)`（全屏阅读 / 编辑、流水线编辑器、保存历史一起好）。z≥40 的弹窗遮罩在 macOS / Linux 照旧盖住标题栏（只压暗不叠字）。

### 2026-10-25 · 文件行悬停与右键的「沉浸阅读」也只给配得上 PDF 的笔记

用户接着上一条拍板。新模块 `note-pdf-pair.ts`：reader_for_note 结果按路径缓存 30 秒、同路径并发只问一次；项目页文件行在悬停 / 聚焦时才去问（不逐行预查），配上了刷新出图标；文件树右键在菜单打开时问，问到了这一项再出现；预览右上角改用同一个 `useNotePaired`。PDF 照旧永远有入口。

### 2026-10-25 · 「沉浸阅读」只给配得上 PDF 的笔记，其余叫「全屏阅读」

用户：「右上角的沉浸阅读是有 PDF 精读笔记的，放在其他没有 PDF 的文件预览这里是不是会有歧义」。原先运行页右栏、项目页预览给每个 md 都挂「⛶ 沉浸阅读」（点了走 reader_for_note，配不上才报错），非 md 文本的全宽单栏层也叫「沉浸阅读 / 沉浸编辑」。改为：FilePreviewEditor 打开 md 时先调 `reader_for_note`（只读：归属 + 配对），配得上才给「⛶ 沉浸阅读」进三栏阅读区；配不上与其它文件的单栏层改名「⛶ 全屏阅读 / 全屏编辑」。「沉浸阅读」一词只指笔记｜PDF｜Agent 阅读区（§14.1 补词）。文件行悬停与右键里的入口这次没动（逐行预查开销大，点了照旧给配不上的原因）。

### 2026-10-25 · 聊天正文落在 l1 八成五

用户：「正文字体现在有点暗了」（上一版 l1/l2 五五混，再上一版满格 l1 嫌太亮），提到七成后「还是有点暗」。`--color-chat-text` 定在 l1 八成五，加粗仍满格 l1；对比度测试钉 Mac 11–15.5:1。

### 2026-10-26 · 名称与图标使用规则（TRADEMARKS.md）

用户问图标被盗用怎么办，同意补一份公开规则。定：仓库根新增 `TRADEMARKS.md`，权利人落款泽塔前沿科技（杭州）有限公司，范围 = 「Mesa」名称及含 Mesa 的产品称呼 + 应用图标各版本与近似图形。四档：如实提及 / 原样再分发 / 「基于 Mesa 修改」/ 自用——不用问；对外发布修改版——换名、换图标、改应用身份（窗口标题、安装包名、关于页、更新地址）、保留 LICENSE 与 NOTICE；冒充官方、上架改版、抢注商标域名账号、推广收费中转——不允许；拿不准发公司邮箱。NOTICE、README「许可与商标」、CONTRIBUTING 挂链接，PR 不收图标改动。规则只是事先公开的口径，权利本身还要靠著作权登记与商标注册（第 9 / 42 类，「Mesa」常见词且有 Mesa 3D 同名，宜用图形或组合商标）兜底，属线下待办。

### 2026-10-26 · 聊天「回到最新」浮钮四改：撤立体珠，光标随机变换队形 + 呼吸

用户：「不要这个 3D 感，我说错了，动画增加呼吸感就行；Claude 的不是 3D，但感觉在空间变换一样，除了横着排列可以有多种形式；这个 3D 图标有点格格不入」，追加「变换的节奏可以慢一点，队形随机」。定：圆钮回扁平浮层（32px，`.ccode-float-surface`），零阴影不开特例（design-system 记为已否决）。三枚琥珀横光标（`MesaThinkingDots`）每 3.2s 随机换一个队形（`jump-formations.ts`：一行 / 三角 / 倒三角 / 一摞 / 台阶 / 竖排圆点 / 折行，不重复上一个），格子按总路程最短分配（换队不交叉），1.1s 缓入缓出滑过去，横光标 ↔ 圆点随队形变；呼吸 = 每枚明暗 2.4s 错开 0.3s + 整组张缩 2.4s，与换队节拍不同步。Chromium 的 button overflow 非 visible，光标探出会冒滚动条，按钮行内写死 `overflow: visible`。下面一段的立体珠作废。

### 2026-10-26 · 聊天「回到最新」浮钮三改：立体小珠 + 琥珀光标呼吸

用户：「做成类似 Claude 这种 3D 形态，有呼吸感」（附 Claude 客户端截图：深色圆珠、三个橙点）。定：浮钮换 `.ccode-jump-orb`，36px，径向渐变面 + 上内高光下内暗边 + 短影与内收柔影、两成透明加背景模糊，悬停上浮 1px、按下回落略缩——零阴影原则的唯一特例，记进 design-system。生成中保留 Mesa 的横光标形（两头圆、上亮下暗的琥珀粒），三枚错开 0.18s 依次缩放 + 明暗呼吸（1.5s 缓入缓出），圆钮外琥珀光晕 2.4s 慢明暗；「写一行」阶跃动画作废。

### 2026-10-26 · 聊天「回到最新」浮钮（二改：三分之一屏 + 琥珀光标「写一行」）

用户二改：「超过一屏太晚了」；生成中「做成琥珀光标组成的进行中动画，不要那个转圈」。定：出现阈值改离底 > max(160px, 三分之一屏)；转弧撤掉，换 `.ccode-jump-typing`——三格 6×2.5px 横光标演一行字：琥珀光标逐格阶跃前进、身后留 l3 半透明「写过的字」，到行尾按 M▁ 节拍亮灭一次，整行淡出再从头（1.8s 一拍）。跳格必须阶跃不滑动（滑动读作进度条）；琥珀只给光标所在那一格；减弱动态效果停在「两格已写 + 行尾光标」。下面一段的转弧口径作废。

用户：往上翻找内容时要有浮钮回到最新；Agent 在生成时浮钮是生成中动画、悬停变 ↓；追加「不要离底立马就显现，用户可能需要的时候再显示」。定：离底超过一屏（`farFromBottom`）或底下有新内容（hasNew）才出现；零高粘底层挂在滚动区本身，出现收起不推正文。生成中 = 圆钮外圈 l3 弧匀速转 + 中间琥珀光标（不闪，弧已在动），悬停 / 键盘聚焦换 ↓；不生成且有新消息 = 「↓ 有新消息」胶囊；生成中不写「有新消息」。减弱动态效果时弧不转。

### 2026-10-25 · 用户消息的悬停操作挪回气泡下面

用户：「复制和编辑后重发怎么跑到左边去了」。同日第一批把它浮到气泡左侧，否决；改挂气泡下面靠右缘（absolute top-full right-0，仍不占高度）。为放下这一行，问题行 mb-2 → mb-4、连发不再收成 0：问→答与连发约 21px，回答→下一问约 28px（回答 mb-6 + 0.5rem）。

### 2026-10-25 · 工作台紧凑行行尾 › 换「继续 →」

用户：「工作台的这个继续按钮是不是换个，看着像展开」。紧凑行整行就是继续，行尾单个 ChevronRight 在列表里通常读作「展开 / 进下一级」；改成悬停才出现的「继续 + ArrowRight」（micro l3，hoverReveal + 行内获焦也显示）。「待你处理」列表的 › 是跳去项目页，不动。

### 2026-10-25 · 侧栏底部记号换 ›、展开改抽屉动画

用户：「侧栏底部的 ⋯ 是不是需要换个符号，动画也优化一下，现在是直接出现」。⋯ 是「更多菜单」的通用记号，这里其实是往右展开，换成 › （ChevronRight 15px l4）；三个图标常驻在抽屉里（不再按开合增删节点），抽屉 max-width 200ms 从一个 › 滑到三格，图标 opacity + translate 依次入场（40ms 起每个 +35ms）、› 同时淡出右移，收回不排队；收着时三个图标 tabIndex -1。Tailwind v4 的 translate-x 走 `translate` 属性，transition 列表写 translate 不写 transform。

### 2026-10-25 · 聊天 / 终端切换加快捷键

用户：「聊天层切换到终端 加一个快捷键切换」。默认 `mod+shift+t`（⌘⇧T / Ctrl+Shift+T），设置「全局快捷键」卡可改可禁（`hotkeyToggleSurface`），只在运行页可见时挂、走 window 捕获阶段——光标在终端里也要接（从终端切回聊天正是这时候按），所以不走 `globalHotkeyAllowed`；不选 ⌘J（Windows 上 Ctrl+J 是 CLI 的换行）、不选 ⌘`（macOS 系统轮换窗口、非美式键盘位置不一）。切到终端时光标落进 xterm（>_、/terminal 一并受益，只认整块终端由盖着变露着这一下）；切回聊天先放掉终端焦点，免得接着打的字进 PTY。转终端计数 detail 记 `hotkey`。

### 2026-10-25 · 正文退一档、悬停提示照原生样子、侧栏底部悬停展开

用户三条反馈：①「正文字体现在有点太亮了」——`--color-chat-text` 从满格 l1 退到 l1/l2 五五混，加粗留 l1（加粗又分得出了），测试钉 Mac 10–13:1；②「底部图标的悬浮说明做成这种样式」（贴侧栏对话行悬停的原生提示）——HoverTip 换 `.ccode-tooltip`，固定中性灰 + 1px 描边，全站 HoverTip 一起换；③「三个点点击比较麻烦」——撤掉 ⋯ 菜单，鼠标进底部这一排就把技能 / MCP / 用量接在设置后面展开、移开收回，⋯ 只当记号不可聚焦（Tab 进「连接」时整排已展开）。

### 2026-10-25 · 聊天区细字 + 正文提亮（A/B/C 对照选 C）

用户在真 WKWebView 渲染的三张对照里选 C。只动聊天区：`.ccode-chat-scroll` / `.ccode-chat-composer` / `.md-chat` / `.ccode-chat-user` / `.ccode-chat-body` 用 `-webkit-font-smoothing: antialiased`，`--color-chat-text` 与 `--color-chat-strong` 都改 l1（细笔画下 l1 不再刺眼，加粗靠字重）；Windows 没有这条渲染开关，`[data-platform="windows"]` 留原口径（l2 / 六成 l1）。全站 body 的 `auto` 不动——2026-10 那次「字发白发飘」的取舍仍对其余页面成立。`tests/theme-contrast.test.ts` 改钉 Mac l1 11.5–16:1、Windows 原区间。

### 2026-10-25 · 顶栏帮助改纯图标（对照 Claude 客户端第三批 11）

顶栏「? 帮助」去掉文字只留 ? 图标（size-6，悬停 title「帮助」），菜单内容不变；「待处理」本来就只在 `inboxGroups` 非空时出现。命令面板入口（⌘K + 「命令面板」）待用户定，本条不动。

### 2026-10-25 · 输入框：空发送块只留淡箭头、占位字去掉结尾「…」（对照 Claude 客户端第三批 10）

`.ccode-send-block[data-state=empty]` 不铺 seg-sel 底，l4 箭头 55% 不透明；ChatSurface / ChatComposer / `runningPlaceholder` 的占位字去掉结尾 U+2026——源码里本来就是「…」，但 SF 字体把它画成底线上的三个点，读作「输入消息...」，Claude 的占位字也不带省略号。

### 2026-10-25 · 侧栏：课题名降为分组标题、对话不缩进、「还有 N 段」、底部收进 ⋯（对照 Claude 客户端第二批 5/7/8）

用户选第二批 5（保留文件夹图标）、7、8。推翻 2026-10-24「分层靠图标和缩进、课题名与对话同字号」：课题名 xs 12px l4（悬停 l2，未读仍亮 l1）、对话 `pl-2` 不缩进，分层改靠字号字色；「展开更多」→ 最后一段下的小字「还有 N 段」（h-6、micro、l4）；展开侧栏底部只留连接、设置两个图标 + ⋯（技能 / MCP / 用量，`RAIL_MORE_PAGES`），在这三页时 ⋯ 亮选中；图标态五个照旧竖排。原悬停出名字本就是即时的，不用再提速。

### 2026-10-25 · 聊天区节奏、对齐、过程行（对照 Claude 客户端第一批）

用户贴 Claude 客户端与 Mesa 对照：「Mesa 缺少一点专业感」，第一批全做。①节奏：悬停操作改浮层不占高度（用户消息贴气泡左侧，回答挂在 mb-6 留白里），回答→下一问约 32px、问→答 16px、连发 8px，原先每条下面垫一行隐形按钮导致问答间 60–75px；②对齐：对话流外层 px-4、栏内不再 px-5，正文左缘 / 气泡右缘与输入框两边对齐，栏宽 `fs×52+2.5rem` → `+1rem`（正文仍约 52 字，输入框窄约 21px）；③过程行没有时长时摘要自己就是那一行，不再「过程 · 运行 3 条命令」。字体渲染（antialiased）只出对照图待用户定，不随本条改。

### 2026-10-25 · 完全访问细线只认人亲手换档

用户：「切换对话的时候让这个特效不显示……用户自己切换访问权限才显示」。原先按档位变化认（`useToneFlash`），切到一段对话、档位刚读进来（null → full）也算「切到」，每切一段亮一下。聊天层改用 `useFlashOnSeq`：ChatSurface 把权限菜单、模型菜单、⇧Tab 的换档包一层，换到完全访问（且之前不是）才加一，输入框经 `toneFlash` 用同一个值；最近搭配一键换不算。单独用输入框时仍按档位变化认。

### 2026-10-25 · 聊天层弹出卡片一个骨架，主按钮 ⌘↵

用户贴 Claude 客户端的提问卡（问句 + 「1 of 4」翻页 + 单选圈整行选项 + Skip / Next ⌘↵）和批准条（Reject / Revise 在左、主按钮在右），
要求提问 / 批准照这个样子、其余弹出卡片都用一种视觉，并适配到 Mesa 的视觉逻辑。定下：一，`ChatDecisionCard` 所有卡片共用 `CardShell`
（浮层表面、标题区、右上角终端链接、底栏），按钮只用 PageFrame 三档，主按钮 CTA 在最右——不照搬 Claude 的白色主按钮与蓝色单选；
二，主按钮 = ⌘↵ / Ctrl+Enter，只在焦点落在本卡所在聊天区时生效、输入框写了字不抢，键帽只标真能按的键；三，选项多或长时整行列表；
四，提问卡题签条换成右上角翻页 + 问句上方小标签。细则 design-system.md 对话页 ③。

### 2026-10-25 · Claude 会话里闲时到的后台通知不算用户说的

核对 Claude Code 2.1.310 金丝雀变化（Monitor 工具在第三方网关下开放、少一个 beta 头、会话多 `base` / `sandboxed` 字段，均无需适配）时查出：
Agent 闲着时到的后台通知记成普通 user 行（`origin.kind: task-notification`、`promptSource: system`、不标 `isMeta`），`parse_claude` 只看 `isMeta`，
于是以用户身份显示一段 `<task-notification>`，起名 / 接力的「用户原话」也会带上（本机 5 天 29 条；Monitor 每行输出一条，开放后更多）。
定下：Claude user 行只认 `origin.kind` 缺省（旧版）或 `human`，其余跳过，与 `queued_command` 同口径；助手对通知的回复照常显示。

### 2026-10-25 · CLI 金丝雀 CI 两平台从 10-22 起天天红：macOS 假网关等不到端口，回合状态比较不看 `running`

合并 windows/feat/1025 后用户问金丝雀两个系统能不能正常跑。查 CI：10-22 起每天两边都红、都没出报告——Windows 是 lib 测试 exe 0xc0000139（caeac16 嵌 manifest + 本次合并的 canary.py 兜底已治），
macOS 三天都是「假网关没起来」。定下：
一，**假网关不用 `HTTPServer` 默认的 `server_bind`**：它在 listen 之前做 `getfqdn` 反查，GitHub 的 macOS runner 上会卡好几秒，金丝雀只等 5 秒。网关跳过反查；金丝雀等 30 秒、进程退了立刻报，网关 stderr 留成 `gateway-stderr.log` 进 artifact。
二，**`channel.statuses` 比较时不看 `running`**：假网关秒回，批准前后那一下「在干活」抓不抓得到看时序（同版本 Grok 两次跑一次有一次没有，Codex darwin / win32 基线也不同），按它报变化就是假红；审批、走完这些稳定信号照比。
三，macOS 本机九家检查全过；CodeBuddy 2.175.0（系统提示词多一节记忆说明）与 Grok 1.0.70 无需适配，darwin 基线已 `--accept`。
四，**CLI 子进程不带 CI 标记变量**（同日手动触发后 CI 首次跑完，Gemini / Kimi / CodeBuddy 两平台、Qwen / Grok 的 Windows 报「假网关没收到请求」）：GitHub Actions 的 `CI=true` 一路传给 CLI，Gemini 见了走无头模式、Ink 界面不画动态画面、这一轮发不出去；本机加 `CI=true` 原样复现。`canary.py` 启动即去掉 `CI` / `GITHUB_ACTIONS` / `CI_*` 等（`CI_ENV`）。另修抓屏脚本把 kimi 写死成 `~/.kimi-code/bin/kimi`（CI 上是 npm 装在 PATH 上）。
五，**输入前等画面安静，Qwen 界面语言钉英文**（再触发一次后 macOS 8/9、Windows 6/8 全过）：e2e（`chat_channel.rs e2e_channel`）与抓屏（`chat-capture.py`）原来固定等 9 秒就输入，CI 慢机器上字进了还没准备好的输入框，Windows Codex、macOS Grok 同版本时过时不过；改为至少 9 秒、之后输出安静 1.5 秒、最多 45 秒，过对话框后同样再等。Qwen 按 `QWEN_CODE_LANG` → `LANG` → 系统区域取语言，win32 基线在中文系统上记成中文菜单、CI 是英文，`canary.py` 设 `QWEN_CODE_LANG=en`；**win32 的 qwen 基线要在 Windows 上重新 `--accept`** 才能和 CI 对上。Grok 1.0.70 在 Windows CI 上停在浏览器登录页、没认注入的连接，待在 Windows 上查。

### 2026-10-25 · 改图不要求对话模型能看图；九家出图 / 改图逐家核对

用户看到改图时输入框下的「glm-5.3 看不了图：带图发出去会报错」，问这个提示还要不要留，并要求确认九家 Agent 都能出图预览和改图。定下：
一，**改图的图不再写成单独一行的路径**：写「原图：路径」，标过的另加「标注图：路径」（`chat-image.ts attachmentLines`）。依据是当日按聊天层发法九家实测：只有 Claude Code 把单独一行的图片路径升级成图片附件，前面带字的行九家都按文字发。改图时 AI 只要拿路径交给出图模型，不用自己看图。
二，**「看不了图」提示分两种**：普通图片附件照旧（「带图发出去会报错」）；接着改的图没标过不提示；标过的提示「图上的标注它看不到，只会按你写的字在原图上改」（`composerImageKind`：plain / marks / null）。
三，**九家逐家核对**：`MESA_IMAGE_TOOL` 对所有 PTY 注入；九家在完全访问档都跑通出图工具（八家经假网关 + 同参数桩，Cursor 只能官方账号，`cursor-agent -p` 真跑一次）；聊天里出图预览按回复文字出图片卡，与 agent 无关。Codex 默认沙箱不让命令联网，真出图要它申请出沙箱。细节见 matrix §11 末两条。
四，假网关加 `E2E_DONE_TEXT`（工具跑完后那句回复），方便以后带图片路径复测。

### 2026-10-25 · 终端回放剥掉 Mesa 自己的提示行

用户贴截图：终端突然断开，回放画面末尾两行「点恢复任务后重新接上」。断开是 Mesa Dev 改 Rust 后自动重启（tauri dev 监听 src-tauri，进程重启 PTY 全断；装好的 Mesa 没有这一条）；
叠行是回放后没点恢复、30 秒快照把头尾提示连同旧画面又存了一遍。`terminal-replay.ts` 存快照时剥掉 `REPLAY_HEAD` / `REPLAY_TAIL` 两行并收掉尾部空行，重启多少次回放都只有一份。

### 2026-10-25 · 会话「在干活」（live）不再只看文件刚写过

用户：「侧边栏的光标在终端开着但没有会话在进行、Agent 没在工作的时候也在闪烁」。查实 Claude Code 闲着也往会话文件补写元数据行（away_summary / cost-state，实测回合结束十几分钟后还在写），
`live` 只看 mtime 60 秒内，于是没在 Mesa 里开着的对话侧栏光标照样呼吸。改为：mtime 60 秒内**且**尾部不是确定的回合结束（`settled`，Claude turn_duration / Codex task_complete / Kimi / Cursor / Grok 同口径）才算 live（`sessions.rs refresh_live_flag`）；
其余尾部态（working / done / confirm / unknown）照旧按 mtime，免得尾部认不准的家丢掉在跑的提示。Mesa 里开着的对话不走这条，仍按标签注意力。

### 2026-10-25 · 聊天里点图接着改：看图标注台进改图口径，出图工具加 `--image`

用户贴 ChatGPT 的改图界面：「生成的图片点击可以这样编辑、继续改」。推翻 2026-10-23 design-chat-layer §4.7「不做移除背景 / 擦除（Mesa 不另接图像模型）」——出图模型 10-23 已接上，改图同一条路：
一，**入口**：聊天层（ChatSurface）里点对话中的任何图（回复里提到的、`![]()` 内嵌的、自己发过的）＝ 把它放进输入框并直接展开看图标注台，不再是放大预览；只读视图（会话浏览）点图照旧预览。经 `ChatImageEditContext`，没有提供方就是旧行为。
二，**标注台改图口径**：提示换成「发出去由 AI 用出图模型在原图上改」，占位字「描述修改内容」，工具条后多「移除背景 / 调整画幅」两个常用说法——点了**写进输入框**、不直接发（Mesa 不替人发、也不绕过 Agent 自己调出图）。标过的图发送时在标注图下面另写一行「原图：路径」：标注只是指位置，出图模型要在原图上改。
三，**出图工具改图**：`mesa_helper image --image 原图 …`（可多张，最多 4）。豆包 Seedream / SeedEdit 走出图接口带 `image` 字段（data URL）；其余 OpenAI 口径先 `/images/edits`（multipart，手拼、不给 reqwest 加特性），网关不认再退出图接口带 `image`；Gemini 原生把图放 `inlineData`，对话接口退路放 `image_url`。2026-10-25 真网关实测：Seedream 4.0 与 gpt-image-1-mini 各改一张均成功。技能 image-gen 加「在已有图上改」一节（认「原图：」行、新图另存不覆盖）。
四，**不做**：真擦除（按蒙版重画）、在 Mesa 里直接调出图模型改图——改图仍经 Agent，模型、存放位置、交代由技能管。

### 2026-10-25 · 对话头标题后不画运行状态光标

用户贴截图：「聊天层顶部标题后面不需要加这个光标，侧边栏已经有了」。对话头只写标题、OSC 进度与终端面的 ✦；运行状态只在侧栏对话行尾画一处（同一段对话两处同亮是重复）。
2026-10-24「同一个概念一个画法」清单里的「对话头（标题后）」一项撤掉，其余照旧。

### 2026-10-25 · Windows CI 的 cargo test 红了五天：测试 exe 没有 manifest、CI 临时目录是 8.3 短名

用户问 Windows CI 为什么没过。主线 build 的 Windows cargo test 从 10-21 起没绿过，按日志分三类：①五次 0xc0000139——lib 测试 exe
没有应用 manifest（tauri-build 只把 manifest 资源链给 bin），comctl32 落到 5.82 缺 `TaskDialogIndirect`，测试进程一启动就退；
environment.md 原写「CI 不受影响」不对，有的 runner 镜像触发、有的不触发；②两次 Windows 编译错（8ca9bb4 已修）；③最近两次
`pty::tests::windows_shells_report_cwd_after_cd`——runner 的 TEMP 是 8.3 短名 `C:\Users\RUNNER~1\…`，PowerShell 报回长名 `runneradmin`，
测试只认短名。定下：
一，**manifest 由链接器嵌进所有链接产物**（`build.rs`：MSVC 下 `WindowsAttributes::new_without_app_manifest()` + `/MANIFEST:EMBED`
`/MANIFESTINPUT:windows-app-manifest.xml` `/MANIFESTUAC:NO`），测试 exe 也有；应用与 mesa_helper 的 manifest 与原来一致（mt.exe 核对）。
本机裸跑 `cargo test` 从此可用，同日给金丝雀加的「改跑带 manifest 副本」绕法随之删掉（取代下条第一点）。
二，路径断言碰上系统临时目录时，先把临时目录 `canonicalize_plain` 成长名再比（本机用 8.3 短名 TMP 复现了 CI 的失败；合并时与主线同题的两种修法只留这一种，fbfb102 上 Windows CI 已绿）。

### 2026-10-25 · Windows 金丝雀补齐九家基线与抓屏样本

用户让把 Windows 端金丝雀做齐（macOS 九家齐，Windows 只有 Claude Code / Codex）。本机九家检查全过后在 Windows `--accept`，
各家画面（审批菜单 / 边写边显示 / 回到输入框）同批存进抓屏语料库的 `win32-*` 样本，读屏结果与 macOS 同形（Qwen 菜单跟系统语言走中文）。定下：
一，**本机 Windows 跑金丝雀不再手工绕 0xc0000139**：`canary.py` 碰上就改跑带 manifest 的测试副本（environment.md 同条），CI 不受影响、行为不变（同日改为从根上修、绕法删掉，见上条）。
二，**本机跑金丝雀前先把 CLI 升到最新、不与另一轮同时跑**：Qwen 0.26.0 在 npm 出了 0.26.1 后于干净 HOME 里启动即自更新，提示重绘吞掉发出的那句，
旁路端到端连红两次；两轮并发时 Gemini 慢到 10 秒内没画出审批菜单。两者都是环境假红，不得据此改基线。
三，抓屏脚本在 Windows 上 CLI 中途退出不再整段崩（pywinpty 抛 EOFError，统一当「已退出」收尾）。
基线依赖同日 e06a932（Windows 不接 Grok 程序状态、Qwen / OpenCode 会话层在临时 HOME 里找），须在它之后进主线。

### 2026-10-25 · Mac 端 10-22～10-25 的改动在 Windows 上核一遍：程序状态旁路 Windows 不接，金丝雀 Windows 会话层不读本机对话

用户让查 main 上 Mac 端新提交在 Windows 上有什么问题。基线（npm test / cargo test / npm run build）在 Windows 全绿，问题出在只能实机跑出来的聊天层，
所以在本机跑了一遍九家金丝雀。定下：
一，**程序状态（OSC 7501）旁路 Windows 不接**：ConPTY 两个方向都吞 OSC（与 terminal.md「OSC 底色握手」同一机制），本机 Grok 1.0.67 经 ConPTY 的输出里
只有 OSC 0 / 12 和 DA1，`OSC 7501;?` 没了，e2e 一轮的回合状态始终是空。接了只是一条永远空着的旁路（还会让启动期的信任菜单读屏多等），
`chat_channel::prepare` 在 Windows 直接不建；聊天层说明按平台分（`chatFidelity(agent, isWindows)`，Windows 上 Grok 第 3 档「简化」）。
以后再借 OSC 类协议做旁路，先在 Windows 上抓一次 ConPTY 原始输出确认过得来。
二，**金丝雀在 Windows 上的会话层核对不能用 Mesa 的扫描兜底**：`dirs::home_dir` 在 Windows 不看 HOME / USERPROFILE，扫的是本机真实 HOME，
旁路没报会话文件的家（Qwen、OpenCode）会读到用户自己最近的一段旧对话、报「解析器没读到用户这句」。Windows 改在临时 HOME 里按会话 id 找；
Windows 上 Grok 不跑旁路端到端，只抓屏。
三，界面文字里写死的 Mac 键位（看图标注「撤销（⌘Z）」、固定快捷键说明里的「⌃Tab」）按平台写；启动字标给 Windows 补 Segoe UI。

### 2026-10-25 · 合并 Windows 分支 windows/fix/1022（科研流程 HER 一轮），Mac 端同类问题同步修

用户让把 Windows 上做的科研流程修复合进 main，冲突逐处核实，并查 Mac 端是否有同样问题。定下：
一，**冲突口径**：阅读区右栏先显示聊天还是终端以 main 的统一设置「打开对话时先显示」为准（分支里的 `loadReaderSurface / saveReaderSurface` 记忆不再引入）；
运行页认回已有标签时分支的两道兜底（`focusSession` 持有者、同一工作树里正在跑的 Agent 标签）接在 main 的 resume 认回之后、`reused` 判定之前。
二，**Windows 上发现的科研流程问题要按平台核一遍 Mac**：本轮核出三处——
① Claude Code 按页读 PDF 要 pdftoppm，macOS 默认同样没有 poppler：非 Windows 任务书单列「读 PDF」一节，写成「报 pdftoppm is not installed 时改用 PyMuPDF」（条件句，装了 poppler 的机器不受影响）；
② 「选这个 EndNote 库」的候选：macOS 没有 Recent Libraries 登记，改问 Spotlight 家目录里的 .enl（`kMDItemLastUsedDate` 有值的算「最近打开」按时间排前，其余排在文稿 / 桌面之后，废纸篓与 ~/Library 不列，5 秒超时）；
③ 路径闸门在 canonicalize 之前先拒带 `..` 的相对路径：Windows 的 canonicalize 按字面消 `..`，macOS / Linux 要每级目录存在，同一输入两边报错不同（抽查笔记 `notes/../x.md` 实证，Mac 上 cargo test 红）。
其余分支改动（Python 编码、注册表找 EndNote / Zotero、`-url` 交 Zotero、CRLF 测试）核过是 Windows 独有，Mac 走原路径。

### 2026-10-24 · 5 个 Agent 并发的卡顿定位：Agent、PTY 后端、WebGL 渲染都不是瓶颈，先收掉主线程上等 app.db 写锁这一条

用户问「运行 5 个 Agent 卡顿怎么办、终端卡顿会不会让聊天层显示异常」，随后要求测试定位并按推荐优化。四层测量（脚本留在 /tmp，不入库）：
Agent 进程自身（5 家流式合计均值约 0.6 核、峰值约 1.65 核、内存约 3GB，opencode 单家偏重：空闲 1.1GB）；Rust PTY 管线（复刻真读路径，5 路 × 200KB/s 读线程约 0.3% CPU，
前端确认慢过约半秒才开始背压；debug 构建比 release 的持锁时长慢约 40–60 倍）；WebView 渲染（WebGL 下 5 个同屏仍稳 60 帧，DOM 的 CPU 约 2.6 倍；Mesa 隐藏标签不渲染，分屏最多同时 2 个）；
主线程静态审计。结论：不是吞吐问题，嫌疑在「所有终端同时冻一下」——同步 Tauri 命令在主线程上等 app.db 写锁。
**实证**：`ensure_schema` 里项目归属回填的 UPDATE 命中 0 行也要写锁（SQLite 实测，只读语句、`CREATE … IF NOT EXISTS`、重复 `ALTER` 都不要），而 `runs::db()` 每次调用都跑它，
项目页每 2.5–5 秒轮询 `task_list` / `run_list` / `list_schedules`；5 个 Agent 同时落库时主线程最多等 `busy_timeout` 5 秒。
**改法**：回填先判断再写；四个轮询命令改 async + `spawn_blocking`（Rust 内部调用走 `_sync` 版）；`ensure_wal_mode` 保证新库也是 WAL（本机 app.db 实测早已是 WAL，对本机是空操作，审计时误报为 delete）。
**对聊天层**：返回数据不变，聊天层不直接依赖这几个命令；`run_get` 的前端调用点都 await，改异步不改顺序。
**同日另两项各为单独提交**：`pty_get_cwd` 不再持 PTY 全局锁跑 `lsof`（并挪到后台线程，守卫测试 `waiting_commands_stay_off_main_thread` 一并钉住上面四个轮询命令）；流控先发后记账的竞态（`send_counted` 先记账再发，发送失败退账，`flow_ack_arriving_during_send_is_not_swallowed` 钉住；复刻里 5 路刷屏即时确认 5 次触发 3 次，真实路径窗口小得多、未在真实环境复现）。**未验证**：真实窗口里 5 个 Agent 的端到端体感，React 重渲染与 IPC 开销没量。

### 2026-10-24 · 侧栏挂对话：开步对话不再先落「其他打开的」；接力对话照列，问 AI / 沉浸阅读仍不列

用户问「科研流程去商量、开步等新开的会话会直接显示在侧栏项目下面吗」。核对：商量在项目根开，直接挂课题下；开步在工作副本里跑，后端把会话归并回主仓，最终也挂课题下。
两处问题，用户「都改」后改口「问 AI 和沉浸阅读不算列，其他按推荐改」：
一，ProjectTree 的工作区清单只在 projectsVersion / 项目路径变时重读，开步刚建的工作副本不认识，那段对话认出会话前挂在「其他打开的」。
改为开着的对话里出现认不出归属的目录就重读一次清单（签名去重，主目录终端这类重读后仍认不出的不反复读）。
二，`PROJECT_SESSION_EXCLUDE_HINTS` 去掉 `.ccode/handoff-`：接力简报（在一步里换 Agent 接着做）是这一步的正式工作，原随项目页「对话」页签的口径藏掉，
侧栏挂对话后就找不到了；侧栏、工作台最近对话、任务卡共用这一份，一起放开。「看这份文件」（问 AI）与「【阅读上下文】」（沉浸阅读）照旧不列，搜对话里找。

### 2026-10-24 · 文件树并进右栏：文件、改动各开各的窗格，树是固定标签、文件是预览标签

用户先问「文件树应该放在右边吗」，看过对照稿后贴 Claude 客户端的文件页（树是标签条最左的图标标签、点开的文件在它右边出斜体预览标签）、再指出「他的改动和文件是分开的」，说「可以改吧」。
**推翻本日早些时候「文件树留左边」的决定**——那次的理由是「合并会让预览盖住树，对翻 PDF / 笔记的人是倒退」。这次用两个办法接住它：树是固定标签、一点就回，文件是替换式预览标签（不攒标签）；「↑ ↓ 同夹上一个 / 下一个」原样保留，连着翻同一夹的文件不用回树。
结构：对话头 ± 后面加「文件」钮（`FolderTree`），右栏一次只显示一个窗格（文件 / 改动），「文件 | 改动」标签条撤掉；左边单占一列的树、`ccode.terminal.treeOpen` / `treeWidth`、主目录树自动收一次（`collapseHomeTreeOnce`）、⋯ 里「打开文件预览」全删；`run-layout.ts` 三块变两块（对话 ≥ 360 / 右栏 460、≥ 360 可拖）。
**一期只做「树 + 一个预览标签」**：`preview` 仍是单状态，`previewFiles` 只是同夹兄弟列表，不是多标签；固定标签与多开留二期（要先把 `preview` 改成列表、每个自带未保存状态）。
**同日追加（用户：「文件树和预览加一个左右对照显示」）**：文件窗格头加并排钮，开了就左树右预览、树栏可拖宽、偏好记住；专注内容仍只拉宽，不自动并排。
**没做的**：设计稿里「? 开头搜文件内容」（后端没有内容搜索）、Claude 式浮起圆角卡片（与我们的线条语言冲突）、专注内容下自动并排（并排会让 PDF 阅读区变窄，专注内容只拉宽右栏；要并排走并排钮）。
细则 terminal.md「对话头右上角四个与两块宽度」，说明书 §8，对照稿 `docs/design-files-in-right-pane-mockup.html`。未验：Mesa Dev 里窗格切换、预览标签替换、PDF 自动拉宽的手感。

### 2026-10-24 · 收起侧栏时切对话：探出整栏 + 岛上对话切换器，撤掉图标态「运行」

用户看过对照稿（docs/design-collapsed-rail-chats-mockup.html）选 **A + D + E**：「图标态和隐藏态都用探出整栏，岛上对话名当切换器，做好后撤掉图标态的『运行』图标」。
一，**探出整栏**（`RailPeek.tsx`，`store.railPeekOpen`）：图标态悬停图标栏中段空白停 0.12 秒（初版 0.32 秒，用户两次「再快一点」：0.2 → 0.12）、完全隐藏时贴窗口左边缘 8px 停 0.32 秒（鼠标常往左边甩，防误弹）探出；⌘0 在这两种形态下也改成探出
（**推翻同日「⌘0 侧栏收着时先展开」**——不改用户选的形态）。探出的是同一棵 ProjectTree，宽度同展开侧栏，盖在内容上（实心 rail2 底，不用侧栏半透明罩色；
字号、选中左条与侧栏共用 `.ccode-rail-peek` 选择器），从左滑入。收：换页 / 换正看着的标签 / 选了项目（订阅 store 比对）、鼠标离开 0.28 秒、Esc、点外面；
开着菜单或正在改名时离开不收（菜单在 portal 里，离开是去点菜单）。ProjectTree 的 `focusRailReq` 改为**只认挂载之后的新请求**：探出层每次新挂一棵树，
照旧值抢焦点会让鼠标路过图标栏就把光标拽出输入框；⌘0 探出时下一帧再发请求。
二，**岛上对话切换器**（`ChatSwitcher.tsx`）：运行页时休眠面写正看着的对话名（同侧栏去掉「MMDD|类型|」），展开面恢复侧栏后紧跟一格切换器，点开列打开的对话
（`paletteOpenChats`，同 ⌘K 一组，纯终端也算）+「搜对话…」。活动胶囊仍只管谁在跑 / 等你。
三，图标态「运行」图标撤掉；在跑的看顶栏活动芯片。`navigation.ts` 的「运行」只留给岛上没有正看着的对话时报页名。
同日调手感：图标栏悬停延时 0.32 → 0.2 → 0.12 秒（用户两次「再快一点」）；「弹出和收起的动画丝滑一点」——原先进场是 `ccode-sheet-left` 关键帧、收起直接卸载，
改成 data-shown 驱动的过渡（左移 16px + 透明 ↔ 归位；进 260ms easeOutQuint、收 180ms 加速离开，`useExitRender(180)` 播完再卸），半路叫回从当前位置改向；
无头 Chrome 逐帧量过位移与透明度。未验：Mesa Dev 里悬停触发的手感（误触）、WKWebView 下实际观感、Windows 上左边缘触发，交用户点。

### 2026-10-24 · 上次的项目按最后那段对话；⌘K「打开的对话」；引导条统一；图标态 / 隐藏态切对话出对照稿

用户对我列的收尾项拍板：图标态侧栏「运行」**不留**，「收成图标后如何切换对话，这是个设计问题，你设计一下，我排版」；「上次的项目」选**最后那段对话所在的项目**；
侧栏完全隐藏时回不到对话要优化建议；命令面板与引导条「两处都补」。
一，**上次的项目 = 最后看的那段对话所在的项目**（推翻同日「最后看的项目页」）：App 在运行页正看着一段对话、目录落在已添加项目里（`start-page.projectOfCwd`，
取最深的项目根，段边界比较）时写 `ccode.lastProject`；随手聊、主目录终端不覆盖；项目页不再写。
二，**⌘K「打开的对话」**（`sidebar-chats.paletteOpenChats`）：运行页开着的全部（侧栏列着的也列，侧栏这时可能看不见），纯终端也算；等确认 > 干活 > 其余按开的顺序，
正看着的沉底；默认列 6 段、其余搜得到；行尾写状态 · 所在项目。只看了记录、没起进程的那段切走就被运行页收掉，所以不另列。
三，连接页引导条改成清单同一套（琥珀序号 +「上手引导 · 段名 进度」+ 步名），侧栏那一行环放大到 20px、悬停写段名（`onboarding.phaseOf`）。
四，**图标态 / 隐藏态切对话出对照稿** `docs/design-collapsed-rail-chats-mockup.html`：A 探出整栏（悬停图标栏空白 / ⌘0，同一棵树盖在内容上）、B 课题图块 + 弹出列表、
C 一个「对话」切换器（等于把「运行」换样子留着，不建议）；隐藏态 D 岛上「你在哪」变切换器、E ⌘0 / 贴左边缘探出。建议 A + D + E。
**图标态「运行」图标等用户定稿、探出做好后再撤**——先撤就没有鼠标路径回到对话。

### 2026-10-24 · 「运行」从页面快捷键与灵动岛撤掉；启动时进入改四种去处；上手引导视觉重做

用户贴「启动时进入」下拉（九个页面）：「应该是工作台、上次会话、上次的项目、新会话这么安排」；又问「灵动岛岛上显示入口怎么还有运行，快捷键也还有运行」；
「上手引导的视觉效果做好看一点」。
一，**「运行」只留在图标态侧栏**：页面快捷键改八条 ⌘1–⌘8，顺序同展开的侧栏（工作台 · 搜对话 · 项目 · 连接 · 技能 · MCP · 用量 · 设置）；
**推翻同日早先「九页按图标态侧栏排、⌘2 运行」**。灵动岛可配入口与 `isNavCapsuleItemVisible` 都不认「运行」（正在运行页也不临时补上），
岛上回对话走活动胶囊；Rust 岛入口白名单同删。图标态侧栏的「运行」图标保留（那时没有树，是唯一回到对话的入口），但不再挂快捷键提示。
二，**启动时进入 = 工作台 / 上次的对话 / 上次的项目 / 新对话**（`start-page.ts`，Rust `KNOWN_START_PAGES` 换掉页面白名单，旧存值落回工作台、不迁移）：
上次的对话 = 进运行页，靠它重启只摆回上次那段，存档里没有标签就回工作台；上次的项目没有现成数据（`last_opened_at` 只在登记时写），前端在项目页可见时记
`ccode.lastProject`，已移除退到项目页默认、零项目回工作台；新对话走 `openQuickChat`。去处在首屏数据就位后才定（要项目表与连接表），与导航形态分开。
用词按 §14.1 写「对话」不写「会话」。
三，**上手引导视觉**：七步分三段（`ONBOARDING_PHASES`：接上 AI / 跑通一段对话 / 开始做课题，测试钉住覆盖全部步骤），段名同侧栏分节标签手法，全做完写「已完成」；
段内步骤用细竖线串成时间线（做完的那截带绿）；序号圈——当前琥珀实心深字（整张清单只有它最亮）、做完淡底绿勾（原实心亮绿一排抢过当前步）、未做 field 描边；
欢迎页标题前加 M▁ 字标；清单头换成 30px 进度环 +「下一步：…」，撤掉和环重复的细进度条；展开的做法放进 `bg-inset` 内嵌块。真组件截图（无头 Chrome，深浅两套）看过；
未验：Mesa Dev 里实际观感与启动去处，交用户点。

### 2026-10-24 · 快捷键重排的后账：存量撞车标红、固定快捷键名字收短、引导与说明书跟上

用户贴设置截图（项目 ⌘2 与运行 ⌘2 同时在、「切到刚才看的那段…」被截断）和命令面板截图，要求设置、上手引导同步，并看看还漏了什么。
一，**重排时「改过的绑定不受影响」有后账**：按页 id 存的覆盖值里有人存成了旧默认（项目 `mod+2`），重排后与新默认（运行 ⌘2）撞，按下去只到排在前面那页，
设置页还看不出。定为**存量撞车两行都标红、写「和「X」重复」**（`hotkeys.hotkeyClashes`，页面九条只在总开关开着时参与），不做自动迁移（未发布，不养只服务假想老用户的机器）；
用户本机的过期覆盖（项目 ⌘2、已撤页面 schedules、与默认相同的 MCP ⌘7）直接替他删掉。二，**固定快捷键名字不超过 8 个字**（测试钉住）：双列时键帽后还留着「恢复」「禁用」两格空位，
长名字被截成「…」；侧栏一条键帽收成「↑ ↓ ↵」，做法放悬停说明。三，上手引导按钮「去对话页看看」→「打开搜对话」（走 `goEntry`，光标落搜索框）、「建示例课题」→「创建示例课题」（同侧栏 ＋ 菜单原名）。
四，侧栏改版此前没进 `CHANGELOG.md` 未发布段（发版时「更新说明」取自那里），补三条；README 界面表与快捷键行按新侧栏改写；说明书补 Mac「文件 → 新对话」。

### 2026-10-24 · 默认主题重配：「琥珀」改为 Mesa 自己的暖炭配色

用户：「帮我重新设计 Mesa 的默认主题配色」。原「琥珀」是照搬 Ayu：深色冷墨蓝底（H≈264）配暖纸白字（H≈90），冷暖两套；
强调色 `#e6b450` 与品牌光标 `#f5b83d` 差一截，同屏两种琥珀；rail2 比画布还暗，与其余主题阶梯次序相反；l1/l2 只差 12.8 对 10.8:1，层级发平；
浅色是暖纸底配冷石板字。做了三套候选对照（`docs/design-default-theme-mockup.html`：A 暖炭 / B 夜蓝 / C 台地），按推荐 A 落地：
底、字、强调同一暖色相，CTA = 品牌琥珀（深 `#f5b83d` / 浅 `#e39a1c`），深色阶梯改回沉浸黑次序，文字四档按对比度目标在 OKLCH 里重算，
浅色是米白纸 + 墨棕字（正文 9.6:1，原聊天正文覆写随之取消）。主题 id `ayu` / 名称「琥珀」不变，选过琥珀的用户直接换到新配色；
终端底跟画布（XTERM_BG_FG 两行同步）。规则写进 design-system「主题令牌」。B / C 留在对照稿里，用户改选时整套替换两块值即可。

同日用户看过实机后选定 A，并对其余六套按同一把尺子量出的问题拍板「全部都改」：
一，**底色与文字同一色调**：沉浸黑深色底去掉残留冷蓝（H≈271 → 暖中性石墨，亮度不动，文字本就是暖白；自定义主题默认种子同步），
哥特深色文字改成带紫蓝调的冷白（底色是 Dracula 官方值不动）。
二，**深色浮起次序七套统一** rail < canvas < rail2 < strip < inset < raised：陶土、暮紫、极简灰蓝、哥特的 rail2 原比画布暗，改到画布与 strip 正中；
`tests/theme-contrast.test.ts` 新增深色次序断言。设计规范旧写法「rail/rail2/canvas/inset 逐级变亮」与沉浸黑实际值本就相反，一并改正。
三，**文字层级**：极简灰蓝标题 18.4 → 15:1、正文 12.5 → 10.6:1（去掉聊天正文覆写）；暮紫标题 11.3 → 13.3:1（与正文 9.2 拉开）；
暮紫·浅正文 7.1 → 9.4:1（去掉聊天正文覆写）。终端底字表随改。
四，用户看实机后：「暮紫太紫了」。暮紫深浅两套去紫：深色底彩度减半（OKLCH C 0.030 → 0.015）、文字降到四成；用户再看后「底色再去一些紫」，深色底再减半到 C≈0.008，浅色底约五成半、文字五成，
色相与亮度不动（对比度与阶梯断言照过），Mauve 强调色、cta-pill、热力图不动；深色聊天正文去色偏覆写取消。
五，用户：「陶土和哥特再调整一下」，问过后定为陶土「整体太灰太亮」、哥特「底色太紫」。陶土深色画布 L 0.30 → 0.21，底色阶梯按其余深色同步距重排，
文字四档按琥珀同一组对比度目标（14 / 10.2 / 5.6 / 3.3）重算，原「画布偏亮、热力图比例上调」的覆写与测试特例随前提一起删掉，回通用梯子；
哥特深色底彩度降到约三分之一（C 0.022 → 0.008），粉强调与文字不动。浅色两套未动。

### 2026-10-24 · 侧栏分三层：课题带文件夹图标、对话缩进到课题名

用户贴侧栏截图：「侧栏有些分不清哪些是项目、哪些是会话，看一下侧栏的整体 UI」。原因：节头 12px l3、对话 13px l3、「展开更多」12px l3，
同色同起点、字号只差 1px，「展开更多」和课题名一模一样。定为**靠图标和缩进分层，不靠字号、粗细、亮度**（用户先前已否过加粗与全亮）：
分节标签（项目 / 置顶 / 其他打开的）小字加字距；课题行最前一格文件夹图标（展开换打开的文件夹，随手聊是对话气泡），悬停换箭头、点它开合，
名字后的小箭头撤掉；课题名与对话同为 13px；课题下的对话缩进到课题名第一个字（**推翻 10-23「与名字左对齐、不再缩进」**——那时节头没有图标，
左对齐就是同一起点，分不出层）；「置顶」「其他打开的」下的对话不缩；「展开更多 / 收起」同缩进、淡到 l4；节间距 8 → 12px。
样式类 `.ccode-rail-chat` 改名 `.ccode-rail-text`（课题名也用）。同日追加（用户：「点击项目名字右边的空白区域无法展开收起」）：名字右边到行尾的空白点了开合，点名字仍是进项目页。真组件截图页（无头 Chrome）看过展开、收着、悬停、置顶、开着的新对话几种；
未验：Mesa Dev 里磨砂底上的观感。

### 2026-10-24 · 侧栏补齐五件；设置里的快捷键跟着侧栏改版同步

用户对我列的「侧栏还缺什么」答「都做」，并指出「侧栏结构改动，设置里快捷键等设置你还没同步改」。
五件：①**跑完没看**（`chat-unread.ts`）——这一轮做完的那一刻没在看就记，看到即消，标题亮到 l1（不铺底、不加粗），收着的课题名同亮；按会话记，空闲被收也留着；
不进收件箱、不弹通知。②**⌘N 新对话**（设置可改；Mac 加「文件 → 新对话」菜单，固定 ⌘N 同 ⌘K 先例；Win / Linux 焦点在终端里让给 shell）。
③**侧栏宽度可拖**（`rail-width.ts`，14–26rem，双击回默认，窗口小时自动收）。④**置顶对话**——树最上面「置顶」一节，跨课题、原处不重复，记本机；
我原先说可复用对话页「保留」，核对后「保留」是存快照防 CLI 清理，与排序无关，另起一个本机列表。⑤**键盘**——⌘0 把光标放到侧栏正看着的那段（同 VS Code Ctrl+0），
↑↓ / Home / End / 回车 / ←→。
设置同步：页切九条按图标态侧栏重排为 工作台 ⌘1 · 运行 ⌘2 · 搜对话 ⌘3 · 项目 ⌘4（原 ⌘2 项目 / ⌘3 运行 / ⌘4 对话；改过的绑定按页 id 存，不受影响），
「对话」改叫「搜对话」并在快捷键 / 命令面板 / 灵动岛进页时都聚焦搜索（`store.goEntry`）；全局卡加两条；新增「固定快捷键」只读卡；启动页下拉写页名；
灵动岛与「岛上显示的入口」顺序同侧栏、新对话插在工作台后；侧栏入口悬停带快捷键。Rust 只动设置两个字段与 macOS 菜单。
未验：Mesa Dev 里拖宽、⌘0 后方向键、⌘N 在 Windows 终端里不被抢、跑完没看的亮法——手感交用户点。

### 2026-10-24 · 运行状态改画 M▁ 的光标；侧栏对话标题 13px

用户：「正在跑的那段对话行尾有绿点，这个绿点换成 Mesa 的独有设计，用一个光标代替，运行中就是灰色光标闪烁，其他你根据这个设计」「侧边栏的对话标题字号再小一点点」。
定为三态（`src/run-caret.ts` + `RunCaret`）：**灰光标亮灭＝在干活；淡灰常亮＝开着、这一轮做完在等下一句；琥珀常亮＝等你确认**。
原先绿点不分「在干活」与「开着闲着」（注意力 done / 未知也画绿），借这次拆开；琥珀只表示「轮到你」，与输入框插入符、发送块同义。
同一个概念一个画法：侧栏对话行 / 节头 / 项目切换面板、图标态「运行」、活动芯片与列表、灵动岛、对话头（标题后，替掉 8 段虚线转圈与黄点，闲着不画）、
对话页列表与徽标、工作台课题行与大卡、待确认提醒条都换；定时任务、连接测试等别的对象的状态点不动。光标坐在文字基线上（items-center 行里下移 0.4em），
减弱动态效果不闪、高对比度用系统色。字号：对话标题 14 → 13px（`.ccode-rail-chat`），节头等侧栏小字 12.5 → 12px，保持差一档（同为 l3，差半像素分不出节头）。
静态样子用无头 Chrome 截组件页核过深浅两套；未验：Mesa Dev 里实际在跑时的闪烁节奏与侧栏观感。
**同日二改**（用户：「闪烁的光标运行态做成呼吸态显示，不要闪烁；鼠标放在上面呼吸态消失，不再让位」）：working 改为 2.4s 缓入缓出的一明一暗（最暗 22%），
不再硬亮灭；鼠标放到所在那一行（或节头、或直接指着它）上停在常亮；侧栏对话行、开着的行、节头的光标悬停时都不再藏起来给 ⋯ / ＋ 让位，它们出现在光标右边。
聊天里跟着字走的琥珀插入符（`MesaCaret`，「正在打字」）不在此列，照旧亮灭。
**同日三改**（用户贴截图：「光标放在标题垂直居中的位置，光标的大小长短粗细你看如何更合适」）：从基线挪到与标题字竖着居中（flex 居中，量过与中文字墨中线差约 0.2px）；
尺寸 0.62em × 2px → 0.5em × 0.2em（侧栏约 7×2.8px）——居中后细长的读成减号，收短加厚到聊天插入符同样的 2.5:1 才读作一小块光标；比过 6×3、5×5（成了圆点）与竖条（丢了 M▁ 的横向）。
居中后夹在句子里读成破折号，所以工作台课题行的光标从名字后挪到行尾「运行中」后面，待确认提醒条的挪到最前；`RunCaret` 的 place 参数随之删掉。

### 2026-10-24 · 往上翻接更早一页：阅读位置改成自己锚；展开侧栏撤「运行」行

用户问「聊天层往上滑的时候无缝展示，看这一块是否完善」。拿真 WKWebView（本机）和无头 Chromium（= Windows 的 WebView2）各跑一遍原做法：
两家现在都自带滚动锚定，前插时浏览器已经把位置挪回，ChatSurface / 对话页又按 scrollHeight 差值补一次——**每接上一页，阅读位置多往下跳一整页**
（前插 20 轮 2400px，应停 5400 实停 7800，两家一致）；只有正好停在最顶时浏览器不管、原做法才对。另一处缺口：接上的那页里图片晚到撑高，原做法不管。
改为 `src/reading-anchor.ts` `useReadingAnchor`：滚动容器 `[overflow-anchor:none]` 关掉自带的，滚动时记下眼睛看着的那块（每层第一个越过顶线的子元素，
跨线往里找一层），内容尺寸一变（ResizeObserver，绘制前）挪回原处；前插、图片晚到、窗口重排一个口径，老系统 WebKit 有没有自带锚定都不影响。
聊天层跟着底部时改贴底，人刚在聊天区点过（800ms 内，多半是展开了过程）先锚住、再按离底远近重算跟不跟。两家实跑新钩子：中间前插、顶上前插、上方变高、
下方变高、跟随追加、点开后变高六种都对。对话页同换。
同轮用户问「新对话和运行这两个都要保留吗」：**展开态工作入口只留工作台 · 新对话 · 搜对话**。「运行」行的两件事——进运行页、行尾在跑计数——
标签条退场后树里都有（在跑 / 等确认看各对话行尾与折起项目头上的点，没挂在树上的在「其他打开的」，点哪段进哪段）；
「新对话」是唯一的空白开聊入口，留。图标态没有树，「运行」图标留着回到对话（跑着时一个点、等确认转黄），⌘3 不变。`RunActivityButton` 的 rail 变体同删。
未验：Mesa Dev 里实际翻长对话（尤其带图的）与图标态的手感。

### 2026-10-24 · 对话头右上角照 Claude 改成三个；文件树留左边；三块宽度定规则

用户贴 Claude 客户端右上角那一排（☰ / >_ / ± / ▷ / 📁 / ⋮）问「这四个功能要重做吗」。原四个（💬/⌨ 切换、成果面板、分屏、查找）的毛病：
切换图标随状态翻转、看不出点了去哪；「成果面板」名字抽象，开了还要再选文件 / 改动；分屏、查找低频却常驻。
我先提「文件树并进右边文件窗格」，用户问「那就不能左边点文件、右边看了」——合并会让预览盖住树，对翻 PDF / 笔记的人是倒退；定为**文件树留左边，其他照方案**（~~同日晚些被「文件树并进右栏」取代，见本节首条~~）。
落地：右上角 >_ 终端 / ± 改动（带文件数）/ ⋯（打开文件预览、分屏对照、查找终端输出、显示启动配置行）；「成果面板」取消，右栏自带收起、不跨重启恢复。
Claude 的 ▷（本地网页预览）与 ☰（任务清单）不做：Mesa 没有开发服务器预览这块，AI 的计划已是聊天里的卡片。
同轮用户追加「文件树、对话、右边面板的宽度你也需要设计一下」：`run-layout.ts` 定规则——对话 ≥ 360（主角）、树 15rem（12–22 可拖）、右栏 460（≥ 360 可拖），
偏好与实际分开（窗口变窄不改写偏好）；不够时先压右栏、再让树（树「让位」时左上角开关 = 收起右栏换回树）。没有自动收应用侧栏：那是用户自己的位置，说明书建议窄窗口时 ⌘\。
细则 terminal.md「对话头右上角三个与三块宽度」，说明书 §8 开头。未验：Mesa Dev 里拖动手感与窄窗口让位的观感（静态样子截图页验过两种宽度）。
**同日看整体 UI（用户截图：「标题是不是不用加粗，也不用全亮着，其他的 UI 你看一下」）**：侧栏对话行 l2 → l3（同工作入口，选中才 l1；l2 在磨砂侧栏上整列发白、读成加粗）；
对话头标题 l1 → l2；在运行页时「运行」入口不再铺选中底（选中只落在树里那段，免两处同亮）；± 改动的文件数（146 是整个仓库没提交的数）改成小点 + 悬停；
侧栏列表顶边 6px 渐隐，往下滚不在「项目」标题行下面硬切半行。底部「…▬ 完全访问」是 10-22 定的权限符号（完全访问 = 线没了、块走远），不是残影。

### 2026-10-24 · 第二期之后：左栏重做成「这段对话的文件」、对话注入改名「项目说明」、撤对话头 ×

用户试用第二期后：「已附项目说明就是对话注入吧，相应的设置是不是要改」「行尾的 × 能关掉这段，这个作用是什么」「感觉还有很多地方用的怪怪的」
「左侧的这个上下文重新做一下，没必要的就删了」。
**左栏**：原「上下文」栏 = 项目区（进行中的项目 + 步骤工作区）+ 最近项目下拉 + 可钻取 / 可上翻的文件树，三样都在帮人「换上下文」——
侧栏挂对话后换课题、换对话归侧栏，左栏只该回答「这段对话的文件夹里有什么」。改为：栏头即目录名（随手聊 / 主目录 / 文件夹名，在工作区分支里标「分支」，主仓库是常态不再标黄字）+ 隐藏文件 / 刷新 / 收起，
下面搜索与树，**树根恒等于对话目录**；撤项目区（`ProjectRail` + `project-rail.ts` 删除）、最近项目 ⌄、悬停「进入」与「← 上一级」、「回到当前目录」、⇄ 主项目 / 分支互切、悬停 ↗；
搜索命中改为逐级展开定位。连带：各处「在终端打开」原本借 `enterCwdReq` 改正在聊的那段的目录（Agent 在跑时静默无效），统一改开纯终端（`shellOnly`）；
`enterCwdReq` 只剩「进这个目录」——空白新对话就挪过去，否则另开一段。
**项目说明**：聊天里折起的「已附项目说明」与项目设置的「对话注入」是同一段，按 AGENTS 术语规则一个概念一个词，界面改名「项目说明」（三态的「不注入」改「不附带」），
说明文字写清何时附、附在哪、聊天里怎么显示；附带改在发第一句时按 cwd 现查项目（新对话换到项目也附），撤掉入口预塞的 `launchPack`。
**对话头 ×**：标签时代「关标签」的遗留——客户端模型里对话没有「关」，进程由空闲 30 分钟自动收，要立刻停有对话 ⋯「停下 Agent」，× 只会让人以为会删对话，撤；「恢复」小字同撤。
对话头标题改用与侧栏同一个（会话标题去前缀；还没说话写「新对话」——原先新项目对话头上写的是项目名）。顺带把运行页里「标签」口径的提示改成「对话」（确认框、分屏、分叉、出错提示、连接页与设置页的几处说明）。
细则 terminal.md「左栏只剩这段对话的文件」「标签条退场」、pipeline.md 对话注入三态条，说明书 §3.3 项目说明、§8 开头、§14.1。
未验：Mesa Dev 里左栏与对话头的实际观感、在终端打开开出的纯终端在侧栏的那一行；左栏组件测试覆盖了栏头、撤掉的入口与搜索定位。

### 2026-10-24 · 侧栏挂对话（第二期）：运行页标签条退场；点开一段对话用它自己上次的配置；项目 ＋ 不再自己开跑

起因：第一期用了一轮，用户报三件事——点侧栏的项目应该进项目页**并展开它的对话**；点一段对话，输入框底部应该是**这段对话之前用的模型配置**，
而不是只有一句「发一句就用 GLM 接着聊」；切换对话时弹「这段对话可能正在别的终端里运行」。要求先出第二期计划再统一修，计划过目后拍板
「按计划开修：先做第 1 步，再拆标签条；后台进程用 A，空闲 30 分钟自动收」。
**查实的根因**：①只看不接时 `launchPickOpen` 要求没有消息，权限与「模型 · 思考」两颗芯片都被藏掉；接回的连接顺序是项目默认压过会话自己的——
Mesa 其实给每段对话记了连接（`session_meta.profile_id`，当日那段记的就是 GLM）却没用上，模型直接取连接名单第一个。②误报：Mesa 只认
「开着且已登记」的标签（`liveSessions`），不认自己刚停掉的——Run 记录里 03:54:48 Mesa 停掉一段 Codex，文件最后一笔 03:54:45，一分钟内点它就弹。
③**新查出**：项目行 ＋ 新对话把项目上下文包当第一句直接启动，Agent 不等人开口就开始翻项目（当日 03:30、03:54 各起一次，关掉后留下两段按包起名的
「HER 硼化物…」空跑对话）；且全项目共用一把复用键，再点 ＋ 切回旧标签、把包再注入一遍。④聊天气泡、自动起名、↑ 取回都把项目包当人话。
⑤发过话的标签不清 `preview`，Agent 退出后切走会被当成看了没说的收掉。
**第 1 步**：点课题名进项目页同时展开；接着聊默认用这段对话上次的连接 / 模型 / 思考档（`resumeProfileChoice`、`session_resume_config`：模型取会话
文件最后一轮实际用的，Codex 思考档取 rollout 每轮 turn_context，其余用 Mesa 启动时记的 `launch_model / launch_effort` 新列），只看不接时底部芯片照摆、能改、
Agent 锁定；误报改为先认 Mesa 标签（含未登记的）、再按 Run 收尾时刻放过 Mesa 自己的最后一笔（`lastWriteIsMesas`）；项目 ＋ = `openProjectChat`：
空白对话、发第一句才启动、每次新开（只复用该项目没说过话的那个，键 `<类型>:<项目>:project:<uuid>`，`infer_task_kind` 前缀不变），包作 `launchPack`
塞在第一句前（开聊前换了目录不带）；`splitLaunchPrompt`（前端）/ `strip_mesa_launch_pack`（Rust）镜像，气泡折成「已附项目说明」、列表标题与起名只认人话；
⌘ 点 ＋ 先选 Agent 的旧路径删掉（Agent 在输入框里选）。
**第 2 步（标签条退场）**：第一性原理第一期已定「对话是唯一的对象、侧栏就是这棵树」，标签条成了第二份列表。顶上换对话头（只写正看着的那段 + 行尾 ×）；
开着、列表里还没有的（新对话、纯终端、刚起来的 Agent）挂进树、带 ×，不在项目里的单列「其他打开的」；在跑的从工作入口「运行」行尾的点 + 数点开跳过去（同顶栏活动芯片那张列表）；分屏从对话 ⋯
「在右侧分屏打开」进；⌃Tab 按最近看过切；**⌘W 不占**（Mac 菜单里是关窗，挪用会和关窗守卫打架；2026-10-26 改为关对话、关窗口挪 ⇧⌘W，见当日条）。重启只回到上次看的那段（别的恢复占位按
`pty_id_for_run` 查，进程不在就收；开发热更新时活着的照旧 adopt）。标签条的拖拽排序、＋、单标签 ×、后台标签的进度徽章一起撤（后台进度改看侧栏状态点）。
**第 3 步（用户选 A）**：空闲自动收——普通对话 Agent 回完话、没在看、输入框没字，满 30 分钟停掉进程收掉标签并 toast；纯终端、步骤、车道、阅读、自定义运行时不收
（`idle-stop.ts`）。选 A 不选「一直留着手动停」：标签条没了，开着的进程看不见，越积越多；只看不接已经把「再点开接回」做顺，收掉的代价只是下次多等几秒接回。
细则 design-system「侧栏挂对话」第二期、terminal.md「只看不接」「标签条退场」，说明书 §1.1「侧栏里的对话」、§8 开头。
未验：Mesa Dev 里的点击手感（对话头 ×、侧栏开着的行、「运行」行尾点开跳转、分屏打开、⌃Tab、空闲 30 分钟收、重启只回上次那段）；单测与组件测试覆盖了逻辑与菜单。

### 2026-10-24 · 出图模型一块按连接页长相重做：选择器、自写描述对比、估算进度

用户确认用法（「无论哪个模型、哪个 Agent，我只要说生图都能生成，模型是这里设的」——是），并要求：长相与连接页一致、选择框太长要把常用和最新放前面、试出要能自己写描述、多个模型出图对比后挑一个、生成时给大致进度。落地：这一块改成组头 + 一行（列模板与连接行同一个 `PROFILE_GRID`）；原生下拉换成选择浮层（搜索 → 最近用过 → 推荐「各家最新」→ 按家族折叠，下方放不下翻到上方）；「试出与对比」：自写描述、1–4 个模型并行各出一张、并排看、「用这个」设为出图模型。排序与推荐按名字判（`src/image-models.ts`：正式版先于快照/预览、版本高先、旗舰 > 本体 > 变体 > 轻量，家族按常用度排）。进度：出图接口不报进度，**按该模型在本机以往耗时的中位数估**（首次用家族默认），估计内线性到 90%、超出后逼近 99%、图回来前不满格，文案写明是估的；耗时与最近用过存 localStorage。后端不改。

### 2026-10-24 · 出图模型的编辑处挪到连接页

用户：「连接这里配置生图模型为什么用不了」。核对实际配置：连接页有一条 Codex-GPT 名单只有 `gpt-image-2.5`（10-23 报错的那条），设置里出图模型已选好。用户的心智是「模型都在连接页管」，出图模型只在设置里可配，这条路是断的。落地：连接页 Agent 分组下方加「出图模型」一块（`src/components/ImageGenPanel.tsx`，选 / 试出一张 / 给已装 Agent 打开技能），这是**唯一编辑处**；设置「AI 与 Agent → 出图」只留一行现状 + 「去连接页设置」。名单全是非对话模型的连接，状态列写「只有出图模型」，行上给「改作出图模型」（把其中能直接出图的那个设成出图模型、滚到那一块；连接本身不动、不自动删，删留给用户）；已设过的写「已作出图模型」不再给按钮。前后端报错、技能 image-gen、目录面板提示的指引一律改指连接页。说明书出图一节从 §13.5 挪到 §9.8。

### 2026-10-23 · 非对话模型不进对话菜单；出图模型可配置、Agent 可调

用户报：Codex 报 `The model 'gpt-image-2.5' does not exist`，「我的网关支持这个模型」。查实：New API 的 `/models` 目录把出图模型和对话模型混着列，Mesa 拿来当对话模型选项，Codex 每轮走 `/v1/responses` 被拒；同模型在 `/v1/images/generations` 实测能出图。用户拍板「改模型菜单，并且出图模型可以直接配置使用，包括各家的出图模型」。落地：
①**模型分类**按名字判（目录的端点类型只有 gpt-image 系标了，不可依赖）：出图 / 视频 / 向量 / 重排 / 语音 / 审核六类非对话模型；前后端镜像（`image_gen.rs` ↔ `src/model-kinds.ts`），两侧测试共读 `tests/fixtures/model-kinds.json`。连接编辑的目录面板不列（报隐藏了几个）、手填标「不能对话」、对话模型菜单置灰说原因、启动栏名单过滤；后端闸放在 `agents::validate_launch_compatibility`，终端 / 无头 / 内置 AI 功能三条启动路径都拦。
②**出图模型**：设置「AI 与 Agent → 出图模型」存网关 id + 模型 id（同进退）。各家接口按模型自动选：Gemini 系走原生 `generateContent`，不通退对话接口取 markdown 图；其余走 OpenAI 出图接口（gpt-image 回 b64，Grok / 豆包 / 万相回下载地址）。下载地址不带鉴权头；直连不通改走设置的出网代理（x.ai 图床国内直连超时实测）。当日实测 gpt-image-2.5、gemini-3.1-flash-image、grok-imagine-image 三家出图成功；qwen-image 在该网关无通道（网关侧问题，照实报错）。
③**Agent 怎么调**：随包 `mesa_helper image …` 子命令，密钥由 helper 从 keys.json 现取，**不进 Agent 环境变量**；Mesa 启动 PTY 时只注入 `MESA_IMAGE_TOOL`（helper 路径，试跑 `image --probe` 通过才注入）。内置技能 `image-gen`（种子版本 14）教 Agent 调用、落 `figures/`、不覆盖、不生成冒充实验数据的图；设置卡上「给已装的 Agent 打开」走 `apply_skill`（没装的跳过）。不做：Mesa 内单独的出图页面、MCP 形态、无头运行注入（定时任务里的 Agent 暂无 `MESA_IMAGE_TOOL`）。
未验：Mesa Dev 窗口里设置卡与对话菜单置灰的实际观感（截图页验过设置卡静态样子）；Windows 上 helper 子命令与 PowerShell 调用。

### 2026-10-23 · 侧栏挂对话（第一期）：对话挂进项目树，点一下就能写，砍掉四处重复入口

起因：用户先要「新对话默认随手聊、空态列最近对话、加切换文件夹自动列对应对话」（当日一度做成空态「最近的对话」跟着输入框项目芯片走），
随后指出项目「对话」页签不能像客户端那样一段段点着直接写、问会话该怎么做。三轮讨论里否决了两个方案：项目页右栏嵌活的聊天（多出第二个能说话的地方，
入口更多）、运行页加「这个项目的对话」左栏（侧栏 + 对话栏 + 聊天三栏太挤）。用户要求「从头考虑、第一性原理」，定稿三条：**对话是唯一的对象**
（在跑 / 等确认 / 闲置只是状态点）、**每段对话只有一个家**（某个项目或随手聊）、**说话只在运行页一处**；落到界面是两栏——侧栏项目树挂对话，
主区显示选中的那一样。用户：「做仔细了，先做第一期」。
**第一期落地**：①侧栏项目树最上面加「随手聊」，每个课题行首开合对话，展开列最近 5 段 + 「全部 N 条」，默认只展开运行页正看着的那个课题，
状态点黄 / 绿（课题行收着也报黄，推翻 10-22「树里只认在跑」）；行尾悬停 ＋ 在课题里开新对话；对话行右键重命名 / 归档 / 在对话页查看。
②点对话 = 进运行页这段对话、记录先摆出来、输入框能写，**发第一句才接回**（`resumeLazy`，只看不起进程）；只看没说的标签切走后收掉。
工作台「最近对话」与对话页「继续」同一条路。③撤掉重复入口：项目页「对话」页签（页签行右端改放「＋ 新对话」）、新对话按钮右键菜单（侧栏与灵动岛）、
聊天空态最近列表（含当日早些做的跟着文件夹走那版）、工作台页头「新对话」；侧栏「全部对话」改名「搜对话」（点进对话页光标在搜索框）。
**第二期待定**：运行页标签条是否退场；分屏、阅读区右栏、重启接回、纯终端的去处先写清再动。
**不切分支**：AGENTS 约定几天的功能开 `feat/`，但本机多个会话共用这份 checkout 并在 main 上提交，切 HEAD 会把别的会话的提交带到分支上，
第一期留在 main 工作区未提交。细则 design-system「侧栏挂对话」、terminal.md「只看不接」，说明书 §1.1「侧栏里的对话」。
未验：Mesa Dev 窗口里的点击手感（悬停出 ＋ / ⋯、开合、点对话后记录摆出与发第一句接回、丢弃型标签收起）；组件静态样子在截图页验过。
**同日二改（用户贴 Claude 客户端侧栏：「侧栏参考 claude 的侧栏，原本的科研编程工作分类不要了」）**：项目树**不再按科研 / 编程 / 工作分组**、不画缩进线（推翻 10-22 起的分组组头与组内拖动），改成一节一节平铺：随手聊 → 置顶课题（名字后小图钉）→ 其余课题 → 没添加的仓库沉底。节头是灰色小字课题名（点名字进项目页、名字后的箭头开合），对话行是正文字号、与节头左对齐、状态点放行尾；收着的课题在节头行尾报黄 / 绿。对话主题在 208px 下从七八个字放到十二三个字，侧栏宽度先不动。顶栏项目切换面板（侧栏收成图标时用）仍按工作方式分组，它是选择器不是这棵树。
**同日三改（用户：「侧栏太窄了，侧栏的字体也是有点小」）**：侧栏 `w-52` → `w-64`（Mac 224px、Windows 256px，对齐 Claude 客户端约 230px；
推翻 10-22「224 显得宽」——那时侧栏只放短课题名，现在要放对话主题）；对话行不写字号、跟 body 14px（与工作入口同档），节头 / 「项目」标签 /
「全部 N 条」用 xs 并在侧栏里提到 12.5px（`.ccode-app-rail .text-xs`，照终端工作台整体提一档的先例），对话行高 h-8。
**同日四改（用户：「侧栏可以再宽一点，每个会话后面还没加更多操作；查看全部改成展开更多，根据侧栏空位多展示一些；会话标题和工作台、搜对话字号一致」）**：
侧栏 `w-64` → `w-72`（Mac 252px、Windows 288px）；对话行尾加 ⋯（与右键同一份菜单，悬停出现、状态点让位）；「全部 N 条」改「展开更多」——
每个展开的文件夹至少 5 段，侧栏滚动区还有空位从上往下补满，「展开更多」原地多列 10 段、点过出「收起」，看全部改走节头 ⋯「在对话页看全部对话」；
对话标题与工作入口同为 body 14px（核对过计算字号一致：两者都不写字号、跟 body 走）。

### 2026-10-23 · macOS 窗口材质换菜单材质，全屏时壳铺实心

用户对照 Codex 客户端截图：「他的全屏不会太透彩色壁纸」。拆 Codex 安装包核对：主窗 `vibrancy: 'menu'`、网页层侧栏不铺色，失焦或物理像素 ≥ 3840×2160 时整窗转实心（本机 2560×1664 全屏不触发，所以它全屏不花靠的是材质本身）。Mesa 原用 `underWindowBackground` 叠 48% 罩，前者只模糊不压色，全屏时整面壁纸色相透上来。用户拍板按推荐做两处：①macOS 材质改 `menu`（lib.rs 与各份 tauri 配置同步，测试对账），48% 罩色基数不动；②macOS 全屏时壳铺实心 `--color-rail`，不乘透明度系数。失焦转实心不做。细则 design-system.md「侧栏桌面磨砂」。

同日用户追加「全屏变实心、缩回窗口态的过渡可以优化吗」：原先进全屏一开始就硬切实心，退全屏实心底撑完整段缩回动画才跳回磨砂（tao 在 didExit 才翻状态）。改为原生订阅 NSWindow 将进 / 将出全屏通知预告前端，底色在系统动画期间 0.5s 淡变，标题栏红绿灯让位进出都一步到位（试过滑动：退全屏时先出现的红绿灯压住项目芯片，进全屏是动画套动画，用户拍板都不滑）；transition 只在动画窗口内挂，常驻不挂。

### 2026-10-23 · 工作台撤掉右栏，改单栏

用户看工作台截图：「工作台不要两栏了吧，很怪异」。宽屏时「待你处理 / 待你验收 / 定时任务」原放右栏，只有一两行时右边大片空着、左边「正在进行」被挤窄。改为单栏自上而下：正在进行 → 待你处理 → 待你验收 → 定时任务 → 最近对话，各块间距同「最近对话」；三块有内容才出现的口径不变。

### 2026-10-23 · 对话界面两处质感小改：折叠走 grid、图标对第一行（输入框柔环试后否决）

用户拿一篇「大厂 AI 界面质感五细节」问 Mesa 要不要理会。对照现状：微对比色阶、等宽数字、段末防孤字早已做到；暗色降字重与逐字模糊渐显不做（前者与 macOS 深色下改用 `font-smoothing: auto` 防笔画变细的取舍相反，中文再降一档发虚；后者逐字包元素在长回答上开销大，且对话文字是成段到的）。用户拍板做三处：①折叠区展开改 grid 0fr↔1fr（`PageFrame` 的 `Collapse`，先接对话里一轮的过程 / 过程行详情 / 长回复分节，原先瞬切）；②多行文字旁的图标统一进 `.ccode-icon-line` 壳对准第一行，替掉十处手调上边距；③聊天输入框聚焦由「边框换亮色」改为边框小加深 + 两圈无模糊外环——用户看过后当日要求恢复原来的 `focus-within:border-l4`，柔环否决。细则见 design-system.md「动效口径」。

### 2026-10-23 · 文件拖进聊天输入框成附件卡，PDF 带首页

用户对照 ChatGPT 截图：「输入框可以像这样拖入文件吗」。原先拖进聊天面板只把转义后的路径插进正文。改为：拖进来的文件和「+ → 文件或图片」同一条路——成输入框上方的附件卡，发送时一行一个路径；拖着悬停时面板盖一层虚线框；PDF 卡显示首页缩略图（pdf.js 按需加载）。用户追问「word那些文件呢」：非图片附件统一成文件卡，Word（docx）与 Excel 表格也出首页预览（排进一张纸、SVG foreignObject 成图，不在输入框挂活文档），PPT / 旧版 doc / csv 画类型色块并写类型字。开聊前单拖一个文件夹仍是「在这个文件夹里聊」。读取白名单新增「用户亲手交来的文件」：只认原生拖放事件和 Rust 侧弹的附件选择器，进程内按精确路径放行、不落盘；不提供「前端传路径就登记」的命令（safety.md PDF 预览条）。

### 2026-10-23 · 工作台右栏加「定时任务」摘要

用户让做工作台摘要，并问工作台能放定时任务的哪些部分。定：只放「此刻值得看一眼、又还不到待处理」的三样——正在跑的、上次失败或超时
但还没自动暂停的（悬停写再失败几次会暂停）、24 小时内要跑的前三条；点行去该项目「定时任务」页签。不放：自动暂停与有产物待评审
（已在「待你处理」，同一事实只说一次）、跑成功 / 无新内容 / 跳过（守「无头巡检成功工作台不出现刚巡检过」）、新建与编辑（在项目里）。
三样都没有整块不出（空闲不报状态）。数据每分钟与定时事件时重拉 `list_schedules`，筛选口径 `schedule-tasks.ts workbenchScheduleRows`。

### 2026-10-23 · 定时任务不单独开页，使用上六处收口

用户问定时任务要不要单独放一块、使用怎么优化。拍板「不放单独一页了，6 条全做」：定时任务仍只在项目「定时任务」页签
（跟项目的隔离目录、订阅、评审采纳绑在一起），跨项目看靠页签底部的「其他项目的定时任务」总览。六处：①新建的默认种类按项目
类型——科研默认文献雷达，编程 / 工作默认新建巡检技能且不列文献雷达（雷达卡只在科研项目有）；②空态给示例（按项目类型三两个，
点了预填种类、名称、要做什么）；③任务行去掉技能目录名和行内连接下拉（连接改在编辑弹层，行上只在钉了连接或连接已删时写一句），
加第二行「上次 …」直接给结果和「去评审 / 看过程」；④统一叫「定时任务」，「巡检技能」只指技能；⑤新建弹层把运行配置和模型
收进「更多设置」；⑥建好后行下提示「现在试跑一次？」。工作台跨项目摘要不在这次范围。细则 pipeline.md「定时雷达 · 运行管理」末条。

### 2026-10-23 · 定时任务对照别家客户端补齐运行管理

用户问定时任务怎么完善、让看别的客户端怎么做；对照 Claude 桌面版本地定时任务、Claude 云端定时任务、Cursor Automations、
GitHub Agentic Workflows 后列了三批建议，用户「全部做」。保留 Mesa 已领先的隔离运行 + 人评审采纳；补的是运行管理：
周期加工作日 / 每 N 小时（24 的因数）/ 仅手动（不开 cron）；到点没跑也记一行「已跳过」（应用没开、电脑睡着、上一轮还没评审、
没关键词，同因合并计数，错过只往回数 7 天），补跑时通知并在任务说明里告诉 Agent 原定时刻和上一次成功运行；历史行记后台对话
可「看过程」，被引用的对话不进内部对话保留期清理；无新内容不弹通知不进待处理；其他巡检默认「上一轮没评审就跳过」（雷达默认
不跳）；定时触发连续 3 次没跑成或钉的连接被删就自动暂停并进待处理；跑的时候阻止空闲睡眠；通用巡检有跨轮记忆文件；立即跑可带
附言；单次上限每任务可调（5–180 分钟）；新建巡检技能由 AI 顺带建议周期、落盘时人确认。跨项目总览不恢复全局页（09-13 移除），
只在项目「定时任务」页签底部折叠列出其他项目的任务。不做：cron、云端或关机也跑、事件触发、自动开 PR / 合并、任务自改计划。
细则 pipeline.md「定时雷达 · 运行管理」。

### 2026-10-23 · 带图发给看不了图的模型：发送前就说清后果

用户实测：Grok + glm-5.3 带图发送，中转回 400「messages.content.type 参数非法，取值范围 ['text']」，而输入框的「看不了图」提醒没出现。根因：`model_capability_for` 把视觉能力折成「能看 = Some(true)，其余 = None」，公共能力库里确知 glm-5.3 不能看图的 false 到不了界面，提醒条件 `vision === false` 永不成立。规则：**能力 DTO 的 vision 三态如实出线**（显式 false 不得折成 None，查不到才 None）；提醒写明后果——带图发出去会报错、图进了对话之后每条都会再报——并给出路（先移除图片，或换能看图的模型），提醒折行显示不截断。不拦发送：能力库可能误判，用户可在连接页「能力声明」改正。

### 2026-10-23 · 聊天输入框的图片：看着图写消息、在图上标注

用户对照 ChatGPT 的点图编辑，问能不能做、要不要看后端；补充「点图只能放大，并不能看着编辑消息」。拍板（用户说「接着做」）：
点附件缩略图在输入框上方展开看图标注台，盖住对话区、不挡输入框（不用弹窗）；工具五样——意见框（编号，输入框末尾自动接 ①，
意见直接写在消息里）、画笔、箭头、打码（实心块，不做马赛克）、裁剪；标注只存原图坐标，发送时才画进新图发出去，原图不动。
后端与九家 CLI 不改（仍是一行图片路径）。ChatGPT 的移除背景 / 擦除靠图像模型重画，不做。顺带：选来的图片也有缩略图，
「编辑后重发」把图还原成缩略卡，随手聊里点对话中的图弹大图。细则 design-chat-layer.md §4.7。

### 2026-10-23 · 没走完过的研究流程模板标「未实测」

用户：除英文综述五步外，其他模板都没完整走过，问要不要标注。拍板：标，且如实——只有在真实课题上从头到尾走完一遍的内置模板
才算实测（`fieldTested`，目前仅英文综述），其余五套在三处模板选择器带「未实测」小徽标与悬停说明，不挡使用、不改步骤。
走完一套再摘标。细则 pipeline.md「未实测模板如实标注」。

### 2026-10-23 · 启动字标换成「Mesa + 琥珀光标」，字晚出、换手叠化

用户问启动动画要不要优化，拍板「三条都做、先看效果」，看静帧后又定了字号与光标长短。**机制不动**（10-16 定的跟主题
实心底→磨砂、窗口创建即见、首屏数据就位或 2.5s 硬顶放行全部保留），只改画面，取代 10-16 的整词呼吸占位：
① **字标与图标同义**——灰色 "Mesa"（22px、常规字重 400、字距 0.3em）静止，后面一个落在基线上的块状光标
（0.5em×0.14em，带同色柔光）以 1.1s 周期闪（亮长灭短）；光标固定用图标的品牌琥珀（浅 #e39a1c / 深 #f5b83d），
**不跟主题强调色走**，同应用图标。字与光标包在一个 span 里走行内排版（直接做 flex 子项光标会被居中到 x 高度）。
② **字晚 0.2s 淡入**——底色仍首帧即现；首屏数据很快就位时直接进应用，不闪一下字。
③ **换手叠化**——就位后 BootGate 在应用树上叠一层 `.boot-handoff` 字标淡出 0.3s，与应用淡入同时走；z-40
（页面模态档，不造新档）、不接点击，计时器 400ms 卸载（不靠 animationend：动画被关掉就永远等不到）。
React 换上的字标用负 animation-delay 接 HTML 占位的进度，挂载时刻只取一次（重渲染改 delay 不重启动画、只会跳进度）；
时长常量 `BOOT_SHOW_DELAY_MS` / `BOOT_BLINK_MS` 与 index.html 的 boot-show / boot-blink 同步改。减弱动态效果：
光标常亮不闪，淡入淡出属溶解不是位移，保留。

### 2026-10-23 · 聊天输入区照 Claude 客户端收字

用户拿 Mesa 与 Claude 客户端两张截图对比，嫌输入区底部信息多（框内一排 + 框外一排共九样）。拍板：照推荐做，另定三条——
完全访问的颜色跟输入框细线同一下闪、平时灰字；Grok 没有圆环照写 token 数；终端底栏同步处理；四周缝见下一条。
① **输入框只剩一行**「+ · 正在写的话 · 发送」，权限 · 项目（开聊前）与模型 · 思考 · 圆环挪到框下面那一行：居中空态紧贴输入框，
开聊后经 portal 挂进聊天变体状态栏两格（`chatMetaRef` / `metaSlots`，芯片状态仍归聊天层），输入框下面只有一行；状态栏关掉时画在框下。
② 「测试版」收进模型菜单底部一行（二级页说明 + 切到终端），CLI 比核对过的新时芯片带小点；「经 连接」与本段 token 收进圆环 / 芯片悬停，
没有圆环的家照写 token 中文计数；随手聊不带图标。③ 权限字平时 l3 灰，切到完全访问时 `.ccode-perm-flash` 与上沿细线同一条 2.4s 曲线亮 caution。
④ 终端底栏同口径：有圆环时 ↑↓ 收进圆环悬停（悬停加累计与连接），没有圆环照写 ↑↓。⑤ 开聊前居中输入框也是一行（原两行高：+ 落在左下角、占位字悬在它右边；改上下两排后用户仍嫌大），只是栏宽收窄。
这条推翻 10-17/10-22「三芯片在输入框底栏」、10-22「测试版在输入框左下」、10-23 早些「状态栏右侧写经连接 + token」。
细则 design-system「输入框三芯片 · 第三版」。未验：Mesa Dev 窗口里的实际观感与菜单弹出方向。

### 2026-10-23 · 深色侧栏、顶栏、四周缝合成一块玻璃

用户先提「深色加一点磨砂或缝再细」，随后要求按设计判断而不是照他说的。定稿：深色**侧栏、顶栏、四周缝同一块玻璃**——罩色只铺壳上一层 48%，侧栏基数 0（不再分展开 42% / 图标态 28%）；缝保持 5px。理由：问题不在缝宽而在缝与侧栏、画布是三种颜色，彩色壁纸在画布四周围成一圈亮框；合成一块后画布是玻璃上唯一浮起的面板。试过的「壳 24% + 侧栏补偿到原值」「缝收到 4px」弃用（前者仍两种颜色，后者细缝更像亮线）。
推翻 09-24「深色壳不铺色、顶栏如实透出桌面」与展开 42% / 图标态 28% 两套基数。细则 design-system「侧栏桌面磨砂」。未验：Mesa Dev 里深色彩色壁纸下的观感。

### 2026-10-23 · 改动面板：主仓不再被误当 Run 评审；diff 折行、块头白话、行内高亮

用户截图问 diff 查看器怎么完善。查下来头部「main 相对主分支 HEAD」、勾选框消失、「1 个文件」与「修改的 70」对不上是同一个 bug：
`workspace_diff` 找不到工作区行时按路径回落「Run 评审」，而项目里开的聊天也登记 Run（隔离路径 = 项目根），主仓就被当成了隔离树。
改为只认非主工作树（`git rev-parse --git-dir` 与 `--git-common-dir` 不同）。界面同批收口：长行折行、块头「第 N 行 · 上下文」、
成对删加行行内高亮、「提交并推送」去渐变降为次要钮。细则 coding-git.md「改动面板收口」。未验：Mesa Dev 里的实际观感。

### 2026-10-23 · 托盘「设为全局」被 cc-switch 挡路时转连接页确认，不再只发通知

用户报托盘点连接没反应。根因：本机有 `~/.cc-switch`，v3.253 起托盘点击一律不写盘，唯一反馈是系统通知，通知没弹出来就等于
没反应，且这条路不记日志。拍板：挡路时子菜单首行改成可点的说明（点了打开连接页）；点连接 = 打开主窗口跳连接页并弹该连接的
设为全局确认（复用连接页预览 + 挡路说明，托盘仍不替人过二次确认）；外改提示在装着 cc-switch 时加「多半是 cc-switch」（比对
不知道是谁改的，不写成断言）；每次被挡记一条诊断日志。v3.253 的挡路范围不变。细则 profiles.md §12「托盘挡路转交」。

### 2026-10-23 · MCP 页与用量页按 HIG 审查收口

用户请审 MCP 页和用量页后「全部修」。MCP：健康状态不再只靠颜色（异常写「需登录 / 连不上」）；「N 个 CLI」改「N 个 Agent」、全正常不画点；
「添加 MCP」「预设 ▾」「⋯」三处添加入口合成一个菜单；协议徽章去色；配置列提亮。用量：金额加千分位（新 `money-format.ts`）；
总览卡小格随后按用户「没用的不要」只留「对话 N 次」「不计费」（场均、缓存命中、缓存省下删掉，后端 cache_savings 仍算、前端不再读）；走势图加峰值虚线与「最高 X · 日期」；「花费 / 用量」页签改「花费 / tokens」；
币种改两格分段；全站页头滚动后出底边细线。细则 design-system.md 同名条。

### 2026-10-23 · 连接页与运行页空态按 HIG 审查收口

用户贴连接页和运行页两张截图要整体意见，审查后拍板改连接页全部、运行页三处。连接页：第四列由「密钥状态」改为「状态」，只说例外和
测过且通过——原来 22 行全是绿点「已保存密钥」、副标题又写「未测试」，绿点和未测试互相矛盾，整列没有信息；未测试不常驻，悬停给「测试」
去网关库测。「默认」「全局生效」提到名称旁（推翻 v3.93「收进 caption」），卡片上方加一行列标题，同组重名补首个模型显示并在编辑时提醒，
「全部折叠」从筛选胶囊旁挪成搜索框左侧图标，组头「登录」改「官方登录」，行内阅读灰字 l4→l3（neutral 主题 l4 对画布 3.70:1、对 inset
3.16:1，不到 4.5:1）。运行页：通用目录的起手提示前放至多两个「接着做〈项目〉」——这是有意放开 10-17 三轮删掉的「换到项目里聊」的一小块，
只做芯片、走输入框同一条换目录路径、总数不变；聊天层开聊前状态栏内容隐藏（只剩与输入框重复的目录胶囊，且压在窗口底边），
高度保留；输入框占位字与「测试版」标签 l4→l3。规则见 design-system「连接列表状态与标记」与「聊天空态内容」六轮。
同日追加两轮：连接行「测试」改为就地测、结果写在原位（体检记录地址指纹改按网关槽地址算，修掉 Claude / Gemini 槽带 /v1 时结论被丢的问题）；
添加 / 编辑连接弹层按审查 1–9 全改（保存常驻底部、标题写 Agent、添加顺序改为 Agent → 账号类型 → 网关 → 模型 → 名称且名称自动起、
模型分工改 MenuSelect 并按需出现、验证并获取贴密钥、标签统一「服务商 / 地址 / 密钥」）。交付前用真实连接干跑：真实 gateways / bindings
拷进沙盒配置根（密钥用占位），JSDOM 挂真弹层点保存截下参数，再交后端写沙盒比对——无改动保存零差异、改分工只动 role_models、
选用已有网关新增一条「GLM · glm-5.3」；真实配置文件哈希前后一致。

### 2026-10-23 · 对话页与技能页按 HIG 审查收口

用户请审对话页和技能页整体 UI 后「全部修」。对话页：Claude 会话缺工作目录时项目名显示成编码目录「-Users-…」，改为按编码规则认回已添加项目、
认不出不写；按 Agent 筛选后不再逐行画同一枚品牌胶囊；「恢复」全改「继续」；搜索框占位字 l4→l3（3.16→5.58:1，全站共用样式）；列表滚动后上沿
出细线；行内 ⚑ ⋯ ▾ 换 Lucide。技能页：简介去宽度上限；「N 处」改「N 个 Agent」，只在装了却没分发时画琥珀点；悬停钮 ✎ ◈ 换 Pencil /
WandSparkles，MCP 页共用的 RowAction 同批换掉 ↯ ✎ ✕；搜索框给宽度不再截占位字。细则 design-system.md 同名条。

### 2026-10-22 · 工作台按 HIG 审查收口：「上次停在」不显示上下文包、字号不倒挂、删「最近项目」、空闲不报状态

用户问「整体 UI 有问题吗」，按 apple-design 审查工作台后「全部修」。定因与改法：一，「上次停在」显示了 Mesa 开对话时塞的项目上下文包
（`lastUserInstruction` 只认 `<标签>` / `caveat:`），改为认默认包头，带分隔取其后、只有包则跳过；自定义模板认不出，宁可偶尔显示包也不误删人话。
二，Mac 根字号 14px 让 `text-xs`（10.5px）小于 `text-micro`（11px），区块标题比旁边「查看全部」还小；工作台改用 micro / sm 两档。全站同类倒挂未动，
列入 §12。三，「最近项目」与侧栏、大卡三处重复，删栏，最近对话行尾补项目名。四，大卡「准备好从上次位置继续」+ 灰点与「继续工作」同义，删。
五，工作台 l4 小字改 l3（4.5:1 以上）。同日追查：注入包里项目名成了 jpg 文件名，是「问 AI」对着文件开聊（`beginAskAi`，从手机添加的图片
也走它）把 `AskAiFile.name`（文件名，标签标题用）当成了包里的项目名；改为 `askAiProjectName` 按根目录取注册名，找不到用根目录末段。

### 2026-10-22 · 打开对话先显示哪一层由设置决定，入口不再各写各的

用户发现科研步骤里「问 AI」「开始」进聊天，「跟 AI 商量一下」「聊想法」「继续」进终端，精读又是另一套，问要不要统一、要不要加设置、
默认哪一层。查实不一致不是设计：商量 / 聊想法 / 继续是 09-13–10-15 终端为默认时写死的 `surface: "terminal"`，10-17 默认改回聊天时漏改；
精读单独记 `ccode.readerSurface`。用户「全部按推荐做」，定下：①设置「外观 → 打开对话时先显示」（`openSurface`，聊天 / 终端，默认聊天，
延续 10-17「点到运行默认显示聊天层」）；②凡进入 Agent 对话的入口都跟它走，禁止再写死 `surface`；只有两类例外——「新对话」固定聊天
（选 Agent / 模型在聊天空态），没有对话可看的固定终端（登录、更新、run 脚本、MCP 登录、自定义运行时、「去终端看看」）；
③切回已开着的标签不改它当前的层（以前写死终端的入口每点一次都把人切过的聊天翻回终端）；④精读不再单独记忆，进入时跟设置，
右栏里切只管这一次——修订 10-17「精读右栏选择跨次记住」。纯逻辑 `src/tab-surface.ts`，口径见 terminal.md「表层默认」。

### 2026-10-22 · 项目页对话预览与对话页回放同一套排版：删掉窄版 compact

用户截图问项目「对话」页签的预览为什么用户的字那么小、格式和对话页不一样。定因：预览给 ConversationView 传了 `compact`，10-21 聊天排版改成
「一切按聊天字号取比例」时留了一句「窄预览仍用 text-xs」，结果回答走 `.md-chat` 照常大、用户气泡被压成 10.5px；过程行是 `<button>`，
text-xs 被全站 `button { font: inherit }` 吃掉反而变大；中途说明不降级；气泡令牌按 canvas 混，在项目页的井里与底色几乎一样，看不出气泡。
定下：删掉 `compact`（只有这一处用），预览与对话页同排版、同悬停操作；井里的回放外包 `.ccode-chat-in-well` 按井底色重混气泡。

### 2026-10-22 · 工作目标 / 无流程科研「新建目标」补齐：跟随项目默认、可编辑、折叠可见、短名与全文分开

用户问工作任务和无流程科研的新建目标流程还缺什么。核对代码与本机真实目标（4 条，3 条停在「已停止」）后定下并实装：
①开始失败的提示不再被 2.5s 轮询抹掉——读取失败与操作失败分两条提示，读取成功只清前者；②弹层不点 Agent / 连接 / 模型就存空
（跟随项目默认，与工作台「记下一个目标」同口径，兑现 agent-binding「新建目标不单开槽」），点了才钉连接，可「改回跟随项目默认」；
未绑目标开工用哪条与弹层摘要共用 `goalDefaultProfile`，显示的就是会用的；③「资料和 Agent」收着时右侧一行写明资料 / 权限 / 技能 /
谁来做；④「记下」后还没跑过的目标可在详情里「编辑」（新命令 `task_update`：只认人声明、未归档、pending 且无任何 Run，跑过即拒——
副本已复制、上下文已冻结，再改历程对不上），资料超预算的报错指向这里；详情加「设置」一栏（资料、权限、点名技能、谁来做），没跑过不显示
「释放副本空间」；⑤目标名 = 全文第一行（超 40 字截断加…），全文进 description 交给 Agent 不裁剪——终端标签、通知、验收标题不再是一整段；
⑥新建 / 编辑共用后端校验（`normalize_goal_scope` / `normalize_goal_launch`，task_create 也走连接三件套），界面与报错统一叫「目标」。
未改：卡片上没有「停止」、只讨论目标的完成语义、「验收后写入」开聊会在目标列表留「项目对话（验收后写入）」条目——见 §12。

### 2026-10-22 · 侧栏把高度让给项目树：资源段压成一排图标、搜索收成放大镜、「对话」入口改名「全部对话」

用户问侧栏还要不要优化，截图里 8 个课题就出了滚动条、最后一个被截一半。定因：上面 4 个入口 + 下面 5 个管理入口全是整行，项目树只分到
中段。用户「全部都做，注意整体美观简洁」，定下：展开态连接 / 技能 / MCP / 用量 / 设置压成底部一排五个图标（悬停出名字，图标态照旧竖排）；
项目搜索框平时收成「项目」标签行的放大镜，点开才占一行；组头数量只在收起时显示，置顶组头不写数；项目树选中行在缩进线上亮实心强调色短条，
低透明度档位胶囊淡没了也认得出；侧栏「对话」改叫「全部对话」，与旁边的「新对话」和项目页「对话」页签区分，页面名不改。
用户同批问「会不会显得太宽」：宽度没变，但课题名短、右侧空白多，展开态由 224 收到 208px。
同日追加：底部图标悬停名字对不上图标——`useHoverTip` 按最宽 288 把中心钳在离窗口边 150px 内，靠左的短提示全挤到同一处；改为 HoverTip 量实际宽度贴边才挪。
项目组内拖动排序（用户「按你推荐的做」）：只在同组内拖、不跨组（分组由工作方式定），顺序记本机，默认仍是最近打开降序，拖过的组固定、新加的排组尾，切换面板同表。
顺带修置顶组头比其它组头小一号（div 写了 text-xs，button 组头吃不到 text-xs）。细则 design-system.md「侧栏高度让给项目树」。

### 2026-10-22 · 聊天层标「测试版」，按档承诺；版本降级、认准再按、金丝雀扩到九家、抓屏语料库

用户问：哪些 CLI 的聊天层更接近上游、CLI 不断更新维护成本是不是很高、用户升级 CLI 聊天层会不会坏、怎么设计；拍板「都做，先标测试版」。
结论与规则全文见 `docs/design-chat-fidelity.md`：聊天层接近上游的程度由数据来源决定（结构化通道 > 会话文件 > 读屏），维护成本几乎全在读屏，
它坏了不报错。所以不追求九家一样，按档承诺：
一，**测试版说明**：输入框左下「测试版」点开说当前这家的档与要回终端的事（`chat-fidelity.ts` 单一出处：Codex / Qwen / OpenCode 接近完整，
Claude / Grok 常用的事都能做，Gemini / Kimi / CodeBuddy 简化，Cursor 简化版）。
二，**按版本降级**：已核对版本 = 金丝雀基线的 `version`，构建时随包（`cli-verified.ts`）；用户的更新时不替人自动按键（Claude 提问表单自动交卷停掉）、
菜单卡提醒、徽标带点；读不到版本不降级。基线要跟上：版本前进而指纹没变跑 `--accept-unchanged`。
三，**认准再按**：替人选菜单项 / 信任目录，先挪高亮、读屏核对停对了才回车，对不上不按、卡片重画。
四，**金丝雀扩到九家**：有旁路的六家跑旁路端到端，Gemini / Kimi 只抓屏，Cursor 连不上假网关只记版本；macOS 基线九家齐，Windows 还差七家
（要在 Windows 上 `--accept` 一次，之前 Windows 那一路金丝雀对这七家报「无基线」）。首跑抓到并修好：CodeBuddy 2.172 工具调用 Mesa 一直没读；
Qwen「有新版本」提示框混进实时预览。
五，**抓屏语料库**（`tests/fixtures/screens/`）：九家里八家各版本的真实画面与该读出的结果，读屏解析器改动要过它。
未验：Mesa Dev 窗口里看「测试版」弹层、点菜单项的手感；Windows 上七家的基线。

### 2026-10-22 · 借 Orca 的程序状态（OSC 7501）补上 Grok；借 Paseo 的匀速显示改实时预览

用户看了 Orca（MIT）、Paseo（Apache-2.0）后要「做第一项和第二项」。快照在 `.reference/orca`、`.reference/paseo`（不抄代码，学机制）。
一，**程序状态旁路**（`program_status.rs`，旁路 kind `program-status`）：CLI 自己往终端流写 `OSC 7501` 状态，终端答一次探询就开始报，
不写任何配置。只在这家没有别的旁路时用——Grok（没开全局 hooks）、Claude Code（hooks 起不来）；探询只对这类标签答（答了 Claude 不再往标题写转圈，
有别的旁路的标签保持原样），排在 DA1 应答前。working 开回合、blocked 只在回合进行中当审批（启动时信任 / 登录交读屏，守住「启动不转圈」）、
done / idle 收、error 失败；msg 当「现状一句」进聊天层生成中那一行。本机实测：Claude 2.1.306 问并报 idle（环境里有
`CLAUDE_CODE_DISABLE_TERMINAL_TITLE` 就不问）；Grok 1.0.67 信任菜单报 blocked、干活报进度一句；假网关 e2e_channel（E2E_AGENT=grok）走完
running → awaiting_approval → running → completed。设置页 Grok 一行说明「不开也行」，开关保留（开了卡上多出命令）。
二，**实时预览匀速显示**（`src/text-reveal.ts`）：到达只改目标，每帧放积压 × 帧长 / 220ms（至少一字）；第一次见整段、接着长才匀速、
换了一段整段；不在生成一次放完；不切开字形。时间常数按 Mesa 的到达间隔（读屏 400ms / 旁路 150ms）定，比 Paseo 的 150ms 长。
未验：Mesa Dev 窗口里实际开 Grok 标签、看长回复预览的手感。

### 2026-10-22 · 终端定位为「引擎 + 逃生口」，聊天层转到终端按次数排优先级

用户问：做了聊天层，终端还要不要；聊天层是不是做不到接近上游。结论：终端不能去——聊天层是同一 PTY 里 TUI 的另一层显示（发消息写 PTY、
审批经官方通道或按键、状态来自旁路 / 会话文件 / 读屏），拿掉终端聊天层无物可显示；想与上游完全齐平只有改无头协议驱动一条路，
与「终端是事实来源」冲突（design-chat-structured-channels §11 已否决），且要把九家的选择器 / 登录 / 斜杠命令重做一遍。所以定位：
终端 = 引擎 + 逃生口；聊天层不追平上游每个交互，把高频的做到比 TUI 好用，低频的明确交给终端。补哪一项不凭印象，按真实次数排：
一，**记数**（`chat_handoff_log.rs` + `src/chat-handoff-log.ts`）：每次聊天层接不住、露出或切到终端记一笔——日 × agent × CLI 版本 × 原因 × 细分；
原因闭集八个：自动的「等确认，卡上认不出菜单」「等确认，这家没有精确状态」「启动后没有会话文件」「模型 / 思考档只能在终端选」，
手动的「确认卡上点露出 / 打开终端」（细分 = 卡的种类）「看实时输出」「卡住提示里点露出 / 打开」「切到终端」。只计数，不记屏上文字与会话内容；留 180 天。
二，**看**：设置「诊断」→「聊天层转到终端」按次数排，近 30 天 / 全部，可清空；诊断包附 `chat-handoffs.json`，用户反馈时带回真实分布。
未验：Mesa Dev 窗口里实际触发几类再看设置页的数。

### 2026-10-22 · Claude 提问卡片照表单重做：选项带说明竖排、能自己写答案、多题能切

用户截图：Claude 用 AskUserQuestion 问「红、绿、蓝喜欢哪一种」，聊天层卡片是通用菜单卡——题签「☐ 颜色」当说明、选项名和说明挤成一个按钮
（「红 选择红色」）、「Type something.」当成普通按钮（点了是空着回车）、底下一句「高亮的是终端当前默认的那一项」。假网关回 AskUserQuestion
逐步抓屏（2.1.306，`TRIGGER_ASK` / `TRIGGER_ASK2`，每按一个键记一帧）后还看出：多选题光标停在「Submit」那行时通用读法整张认不出、卡片消失；
「Type something.」要光标停上去直接打字（多选打字自动勾上、回车反而取消勾）；表单开着时从输入框发话，字打进终端、回车选中的是光标停着那项。定下：

一，**按表单读**（`tui-ask.ts`）：题签（多题时当前题只靠底色标，读格子样子 `screen-cells.ts`）、问句、选项与说明、勾选、「自己写」里已打的字、
多选的 Submit 行、「Chat about this」、确认页（每题答案 / 没答完的提醒）。认不全回落通用读法。
二，**卡片照表单画**：选项竖排整行可点（单选序号、多选勾选框），说明另起一行；最后一行直接写自己的答案；多选「提交这一题」；「先不答，直接聊」；
多题时题签可点着切、答过带勾；确认页列出每题答案，「提交回答 / 整组不答」。终端光标停在哪项不画（那不是推荐）。
三，**输入框里写的话就是答案**：表单开着时发送 = 写进「自己写」再交（多选再按 Submit）；确认页拦下并提示先提交或取消。
四，**按键排队、先照结果画**：键排成一队隔 80ms 写；多选勾选 / 写字先照预测画、从预测光标算下一次键；会换题 / 交卷的先停用按钮等屏上换了再画；
键没按完不拿半路画面覆盖卡片；扫菜单也等同步输出那一帧画完。
五，**交了卷不再多一道确认、不再卡几秒**（同日用户实测：一道多选题交了还要「确认提交这些回答？」，点了之后卡住几秒）。只有一道多选题时
Claude 交了这一题也要过确认页（抓屏实录）；卡住是扫菜单用的 250ms 防抖——生成中转圈每一两百毫秒出一帧，每帧重新计时，答完后 Claude
接着想、屏一直在动，扫屏要等这一轮说完才轮得到，停用的卡片一直挂着。改为：扫菜单节流不防抖；交卷（`askFinishes`）卡片当场收起，之后
1.5 秒扫到的表单不拿回来；卡片上交过卷又到了确认页，替人按「Submit answers」（确认页只在人自己点到、或还有题没答时出卡）。
连按两下回车（隔 80ms）实测也能直接过确认页，但慢机器上第二下可能落在旧画面上，所以按扫屏看到确认页再按。
未验：Mesa Dev 窗口里让 Claude 真问一次、在卡片上点完单选 / 多选 / 自己写 / 切题 / 确认页。

### 2026-10-22 · Claude「猜你下一句」进聊天输入框

用户：「终端里的这种 agent 自带的提示消息好像不会出现在聊天层输入框里」（截图：Claude 输入框里灰着「再运行一次看看输出」）。这是 Claude Code 的
prompt suggestion：一轮做完另发一次请求（系统提示带 SUGGESTION MODE）猜你接下来想说什么，当占位字灰着放进输入框，Tab 填入、空着回车直接发。
会话文件和 hooks 都不记，只能读屏。2.1.306 源码与假网关实测：开关在服务端（growthbook `tengu_chomp_inflection`），假网关下要设
`CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1`；第二轮起才猜；终端失焦（聊天层盖住终端时 xterm 发 ESC[O）之后照样出；占位字整句 SGR 2 灰、
终端有焦点时第一个字反色，「❯」后面是 U+00A0；同一位置还会出新手示例 `Try "…"`、排队提示 `Press up to edit…`、队友会话 `Message @…`。定下：

一，**读法**（`prompt-suggestion.ts`）：输入框那一行（顶格「❯」、上一行整条横线）除第一个字外全是灰字才算，按原文排除三种固定提示；出字时节流 400ms 读、
等同步输出画完；发出一句 / 进程重开时清。只认 Claude Code。
二，**给法**：只在它停在输入框、没有等你决定的事时给；聊天输入框空着时当占位字灰着显示，右上「Tab 填入」，Tab / → 填进来再改再发。
**空着回车不替你发**——终端里会直接发出这句猜的话，聊天层不照搬，免得手滑替用户发出一句猜的话。
未验：Mesa Dev 窗口里真模型出建议时的样子（假网关下已回放核对读法）。

### 2026-10-23 · 抽查精读笔记改在沉浸阅读里对照原文看

用户：「抽查三篇笔记还要跳转到运行页，太麻烦了，且无法对照原文。」原先点名单走运行页单栏预览，看不到 PDF；能对照原文的
沉浸阅读又拒收未合并的工作区笔记（`reader_for_note` 报「评审合并后再进」），而抽查恰在保存进项目之前。设计两处由用户拍板
「都按推荐做」：

一，**抽查 = 沉浸阅读的核对档**：点一篇直接盖上阅读区（左笔记、中原文，仅摘要的篇中栏放题录摘要），三篇在顶栏切，退出回流程页。
二，**笔记只读**：工作区笔记是待评审产物，人在这里改，评审看到的就不再是 AI 交付的那一版；写笔记的动作（标注、插图、存译段、
让 AI 起草）在核对档全收。
三，**右栏是问题单，不派阅读会话**：阅读会话在项目根运行，改的是主仓笔记，会改错地方。划段「记成问题」带出处进问题单，看完一次
「发给这一步的 AI」（接回原对话，要求改这几篇并复查同类，事项不勾），或「N 篇都没问题」勾上。
后端新命令 `spot_check_item` 解析每篇（不复用 `reader_for_note` 的主仓映射）。实现口径见 terminal.md「抽查核对档」。
同日追加（用户：问题单窄一点，左侧保留阅读宽度）：核对档栏宽另记一套，缺省笔记 34%、问题单 18%，放不下先压问题单。
同日再追加（用户：翻译悬浮球脱出了 PDF）：「译」球的坐标域从整窗收回 PDF 栏（修订 2026-10-14「整窗可拖」），球与卡共用 `readerTlBallOffset`；核对档译文卡不出「问这段」。
同日第三批（用户：译文悬浮窗可以做什么优化，「1–4 都做」）：卡开着时 PDF 上常驻标出它的原文段，悬浮卡压到就挪到那段上方或下方；表头只留原文 / 存进笔记 / 复制 / ⋯ / ×；悬浮卡译文改阅读字号 13px；下面还有字时卡底渐隐。逐句对照（第 5 条）暂缓。

### 2026-10-24 · HER 综述走完全程后的一轮收口（评审提速、逐条决定、AI 写人填、EndNote 对库、完结文件）

用户用 HER 项目把英文综述从检索走到定稿，逐步反馈；最后让「按这次经验把其他科研步骤整体优化一轮」。定下：
一，**评审页先出改动清单再补检查**：健康度、冲突、附带文件冻结三路并行，git 调用并行（Windows 每起一个 git 100–150 ms）；附带文件快照只留最新 3 份。
二，**逐条决定**：条目带「建议」预填（审查报告的「建议改法」、待核实清单新增「建议」栏），→ / Tab 收下；列表随步骤状态重读，清单没写出来时锁勾选；接回对话的话要求把 Mesa 写进的决定文件一起提交。待核实「接受」= 人对过原文、去标记，无「全部接受」。论文、学位论文定稿也列待核实清单（共用 `verificationListClause`）。
三，**AI 写、人填、交回**一类事项（`handback-tasks.ts`）：许可清单按论文一篇一行，其余按「## 小标题」一节一框离开即存，「交给 AI」接回原对话；投稿声明、论文投稿前清单、投稿材料清单、数据字典的「待确认」字段都走这一类，不再给「提交产物」。
四，**接回会话发消息**：刚起来的 20 秒内输入框安静 1.5 秒才写，写完 1.6 秒还在框里就补粘贴结束标记 + 回车；接回带步骤绑定 / 项目默认作预填，不换模型。
五，**EndNote 对库**：库路径不是域稿前置；「选这个 EndNote 库」列 EndNote 最近打开的库（Windows 读其 Recent Libraries 登记；macOS 没有这张登记，问 Spotlight 家目录里的 .enl，打开过的按上次打开时间排前——2026-10-25 合并 Windows 分支时补）；X9 及更早的库读不了，引导导出 XML，脚本从 XML 取记录号与 db-id；没有 DOI 的按题名 + 年份唯一才绑；同步后提醒去重（HER 实证：重复条目是 27 条只挂上 8 条的主因）。
六，**完结文件**：最终稿卡片带用途、域稿直接 Word 打开；「在 Word 里换样式」撤出定稿步人工事项改到这里；其余文件一行一份带用途。
七，任务书商量不得把可选事项改成硬前置；新增模板检查清单补「人工事项入口对不对、定稿事项顺序」两条（step-panel.md §四）。

### 2026-10-24 · 定稿步人工事项按做事顺序排、待核实「接受」去标记、作者与投稿声明

用户让核对综述「润色与定稿」五项人工事项是否需要、是否完善（「全部按你建议的来」）。定为：
一，**顺序即做事顺序**：审查报告 → 逐条裁决 → 更换引用样式 → 域稿 → 投稿前人工事项；论文、学位、期刊格式、返修的定稿步同样把审查报告挪到换样式前面。
二，**逐条裁决的「接受」= 人对过原文**：AI 保留该句、去掉 [待核实]（原「确认的保留」会连标记留在定稿里）；所以逐条裁决不给「全部接受」。裁决在渲染之后做，接回对话的话要求重渲 PDF / Word / 两份域稿、复核引用；核不了的走「修改」写降级或保留标记。
三，域稿事项改名「在 Word 里换样式（打开域稿）」，紧跟「更换引用样式」，说明讲清是另一种换法、不在 Word 里改稿就跳过。（同日用户再拍板：这件是保存进项目之后人自己的可选事，撤出定稿步人工事项，入口改在项目卡「完结文件」——两份域稿点开用 Word 打开，下附一句换样式做法。）
四，综述流程后面没有投稿材料步（HER 初稿 author 写着待补，全流程无一处提醒）：定稿步写 `submission/declarations.md` 空白模板，新增人工事项「填作者、单位与投稿声明」，AI 只起草 AI 使用声明、其余不代填。
同日顺带修：`figure_permissions.py` 没登记进随包技能清单，用户装到的 review-figures 里没有它；加测试——技能目录每个随包文件都必须登记。

### 2026-10-24 · 拼图块数按可读性、每块记来源、定稿步换原图与转载许可

用户三问：系统综述一段论述可能拼 9 块；拼图是 PDF 裁的，作者要去期刊换原图；换原图和许可谁来做。定为：
一，块数不设死上限（撤掉 2–6），`assemble_panels.py` 按栏宽卡可读性——任一块印出不到 3.5 cm 或整张高过 23 cm 不出图。
二，每块落来源记录（`--label` 原图编号、PDF 页、裁框），`figure_sources.py` 汇总 `figures/sources.md`，进初稿预期产物。
三，换原图与许可只能作者本人做：定稿步 `figure_permissions.py` 写 `submission/figure-permissions.md`（Crossref 查许可，TDM 许可不算；
CC BY 无需申请），人工事项「换原图与申请转载许可」manual 完成、不挡渲染；原图放 `papers/figure-originals/`，`extract_figure.py` 直接收图片重裁。

### 2026-10-23 · 拼图裁框由脚本查边、开工提醒看图能力

按子图重拼后 HER 初稿复跑（glm-5.3）：模型看不到图，经第三方看图工具读坐标格，子图在 0.505–1.0 读成 0.30–0.60，
图 1、2、4、5、6 全裁错，README 却写「逐块核验内容正确」。用户「全部按建议来，HER 的图你直接重裁」：
一，**裁框由脚本查边**：`--box` 四条边先挪到附近空白缝（先往框外，外沿边不动），挪完仍切进曲线 / 文字（墨迹 > 0.08）退出码 7 不出图；
`--no-snap` 手定边仍查边；`--erase` 可多个。实测好框四边 ≤ 0.12（挪后为 0）、错框至少一边 ≥ 0.17。README 不许写「已核验」。
二，**开工确认提醒看图能力**：步骤挂 review-figures、所选模型能力库查到不能看图或查不到时，「技能」行下提醒一行，不拦开工。
三，自绘示意图要断言任意两段文字外框不相交（只查「在框内」漏掉了图 7 斜体压正文）。
HER 五张图由 Mesa 侧按坐标预览逐块重裁、逐块打开核对，图注按实际子图改，提交在初稿工作区。

### 2026-10-23 · 综述拼图按论点取子图

用户：英文综述的拼图应是「一个逻辑段从不同文献里取一个或几个图拼成一幅」。原设计粒度是整张——笔记按整张登记可引用图、
大纲写「[@A] Fig.2 + [@B] Fig.4」，HER 初稿 6 张拼图全是两篇整张多联图并排（一张塞进 10 个子图、原图 a–f 与新 (a)(b) 叠着）。
定为**一张拼图 = 一个论点，按子图取材**：笔记可引用图细到子图；大纲逐块列（2–6 块、至少两篇，整张只限示意图 / 照片）；
初稿逐块裁，`extract_figure.py` 加 `--grid` 坐标预览 + `--box` 按比例裁 + `--erase` 抹原图字母（只许角上小框）+ `--page` 整页兜底，
裁完 Agent 必须自己打开看，看不了图的模型只用 `--panel`、切不出的块去掉。不做 Mesa 内裁图界面（沿用 2026-09-20 口径），人在评审时看 PNG。
同批修两处旧缺陷：`--panel` 没算 clip 偏移（切出空图）；拼板字母字体在 Windows 上找不到 `Arial.ttf`、落到 10 px 位图字体。

### 2026-10-23 · 初稿步复查整改：参考文献表在渲染时整理

用户跑完 HER 综述「综述初稿」后让查产物（「全部按建议来」）。PDF 文献表三处毛病：Pandoc 读 BibTeX 把英文标题改成
句首大写，元素符号跟着变小写（Ru → ru、Ni-Mo-B → ni-mo-b）；Zotero 题名前的人手编号（【74】、19~.）与「p. 待补」
印进文献表；没有 References 标题。定为**渲染时整理、引文库不改**：quarto-render 新增 `scripts/references.lua`，
`manuscript_font.py` 拷到源稿旁并写进 YAML `filters`（标题整体加保护、去编号、缺口标记字段不印、缺 `#refs` 时补不编号标题）。
不选「引文库标题统一加双花括号」：写引文库的入口多（Zotero 导入、lit_records、Agent 手写），读的地方也多，渲染是唯一咽喉。
稿件内容的事实错误（摘要把非贵金属 NiSb 写成贵金属标杆等）与自绘示意图文字重叠发回该步 AI 改，不改模板。

### 2026-10-23 · 大纲步复查整改：用户自己的库不由 Agent 排除、Zotero 只登记正文 PDF

用户跑完 HER 综述的「综述大纲」后让看会话（「全部按建议来」）：大纲本身扎实，问题都在上游。

一，**用户自己的库不由 Agent 排除**：检索步把人从 Zotero 导入的 9 篇按检索年份窗口排掉，只写在 screening.md、不进
included.json——Mesa 文献清单里看不到、改不回，大纲步任务书拍板「改判纳入」后 Agent 只能让人手改 JSON。定为：
人导入的每条都进 included.json，检索过滤不套用，Agent 最多标待确认、写「建议排除」；Zotero 导入登记的正文 PDF 即全文，
不进待获取。`lit_records.py check` 机器点名。细则 pipeline.md「用户自己的库不由 Agent 排除」条。

二，**从 Zotero 导入只登记正文 PDF**：一个条目挂正文和 SI 两份时按数据库顺序取第一份，Fan2022 拿成了 SI。按附件标题、
下载地址、文件名与 Zotero 全文索引第一行认补充材料，缺 %%EOF 的没下完文件也不算；只剩这些时不当全文（列待获取）。
项目资源名同时去掉人手编号前缀。

三，Windows 任务书「读 PDF 用 PyMuPDF」提示扩到输入提到 PDF 或项目资源挂着 PDF 的步骤（大纲步要直读原文）。

### 2026-10-23 · 同步到文献库：Windows 真导入、整份导入、导出题录写法

用户在 Windows 上点「同步到 Zotero / EndNote」导不进、核查导出题录后定下：

一，**Windows 交给 Zotero 用 `zotero.exe -url <百分号编码的 file URL>`**：「用 Zotero 打开」在 Windows 是裸路径参数，Zotero 命令行不理；
`-file <中文路径>` 转给已开着的 Zotero 时路径变样。**Zotero 6 一律导不进**（自动更新来的 2026 年格式转换器在 Firefox 60 内核上解析失败，
用户调试日志实证），同步前读 application.ini 版本，低于 7 提示升级、不交文件。EndNote 装在非默认目录时先查注册表（只读）。

二，**整份导入、库里已有的也交**（改 2026-10-11 的「Zotero 按 DOI 差量」）：Mesa 题录字段全是卖点，重复条目由人在文献库里挑着合并；
检索时排除的篇不导；同步写单独的 `papers/zotero-library.ris` / `endnote-library.ris` / `endnote-journals.txt`（gitignored），
不改检索清单那份 `endnote-import.ris`。

三，**导出题录与界面同一写法**：化学式按整词判定（bridge.py 与 screening-review.ts 镜像、测试逐条比对）；题名去人手编号前缀；
缩写收拾写法；ACS 与 ISO 4 不同的刊两种都给（Mesa 兜底表第三列；EndNote 缩写 2 + 期刊术语表，Zotero「其他」）；
缺字段、有 DOI 的老条目同步前补到临时副本。细则 pipeline.md「同步到文献库写单独的整库文件」条。

### 2026-10-23 · 精读步复查整改（HER 文献精读与笔记）

用户跑完 HER 综述的「文献精读与笔记」后让看会话：23 分钟读完 9 篇 117 页，没有空转；查出的问题用户「全部按建议来」，定下：

一，**「继续」接回原对话带上绑定的模型**：resume 时只带连接（autoLaunchProfileId），启动侧落到连接名单第一个——glm-5.3
的对话接回成 glm-5.3-flash。同一家 Agent 时绑定的模型一并预填（agent-binding.md resume 行）。

二，**只按卷编排的刊期号记「无期号」**：Appl. Catal. B、Chin. J. Catal. 在 Crossref 有卷没期，旧口径写「待补」——永远补不上，
引文库 `number = {待补}` 会渲染进参考文献。`lit_records.py` 补字段时 Crossref 有正式记录、有卷没期就记「无期号」，
不算缺口、不进 RIS、引文库不写 number（早先写的待补行拿掉）；`screening-review.ts` 与 bridge.py 同口径，「待核」也不再漏进 RIS 标签。

三，**精读步不给项目根 PDF 改名**（推翻 v3.97「精读开工统一重命名」）：Agent 照简报把 9 个 PDF 改成「作者年份-短标题」，
流程期间暂缓的资源登记（`.ccode/pending-registrations.json`）全指向旧名，收尾回放会登记一串不存在的路径；沉浸阅读的标注与笔记
也按路径认。改为开工跑 `lit_records.py write --root`：按 DOI、标题认已有 PDF，在 included.json 记 `pdf`、给 to-fetch.md 打 ✓，
to-fetch.md 不手改。认 PDF 多一层：原始字节里搜不到 DOI（元数据在对象流里）时有 PyMuPDF 就抽前两页文字找。

四，**评审移出文献后待获取篇数重算**：`drop_fetch_line` 只删行，留下「还没有全文的 16 篇」下面列 9 行。

五，**Windows 读 PDF 的步骤提示用 PyMuPDF**：本机没装 poppler，Claude Code 读 PDF 报 pdftoppm is not installed，Agent 只抽文字层、
图一张没看；任务书「本机 Python（Windows）」节对精读 / 拼图 / 输入含 PDF 的步骤多带一行（抽字 get_text，看图先 get_pixmap 存图）。

核对后不改的一条：照 PDF 首页补的摘要只进了 references.bib——同步到文献库本就按 references.bib 生成（`zotero.rs refresh_library_ris`），不缺。
HER 当日处理：lit-notes 工作区三篇改「无期号」、引文库去掉 number 行、清单经 write 重出（9 篇 pdf 全认出，先在副本干跑一致）；
主仓暂缓登记里 9 条旧文件名换成新名（备份在临时目录）。

### 2026-10-22 · 检索步复查整改（Windows 实跑 3 小时没跑完）

用户在 Windows 上跑 HER 综述的「文献检索与筛选」（Claude Code 2.1.307 经网关跑 deepseek-v4.1-flash，权限档「自动」），3 小时没收尾。
逐条看会话记录：等模型约 80 分钟、每条 Bash 前的自动档安全检查约 65 分钟（含 9 次超时），真正跑命令约 14 分钟；补字段 / 出 RIS
整条链重跑 26 次；116 次 Python 调用加了 `-I`，69 次输出乱码。用户「按建议全部改」，定下：

一，**开工首句的 MCP 盘点只看工具列表**：Agent 为找 MCP 去读 `~/.claude/settings.json`，网关密钥进了会话记录（已请用户作废换新）。
首句与 lit-search 技能写明不读 `~/.claude`、`~/.codex` 等 CLI 配置文件；某个 MCP 只剩 `authenticate` / `complete_authentication`
两个工具 = 没登录，不调用、不停下来问，记覆盖缺口后继续（登录是步骤面板「配置学术检索 MCP」那一项）。

二，**开放获取版本规则**（`OA_VERSION_CLAUSE`，进检索与精读两步的共用合同）：先正式发表版，其次机构库里的已录用稿；预印本服务器
（arXiv、Research Square、bioRxiv、ChemRxiv、SSRN 等）上的版本只在来源级别允许预印本时才下——看托管处，不只看版本标签
（OpenAlex 把 Research Square 标成 acceptedVersion）。原简报把「作者主页 preprint」列进开放获取，与「不收预印本」矛盾。

三，**要提交的脚本放 `scripts/`**：TASK.md 产物目录段写明「简报没指定位置就放 scripts/（进 git），产物目录只放一次性调试脚本和接口
缓存」。实证：14 个脚本写进被忽略的 `artifacts/`，收尾提交不了又整体搬家。

四，**步骤「继续」默认接回原会话**（改 2026-10-15 的「新会话、不接回」）：上次工作区对话是同一家 Agent 就 resume 它，下一句
`CONTINUE_RESUME_PROMPT`（接着做到完成标准，任务书有改动以新版为准）；另一家仍先问带不带接力简报；没有可接的才新开。有可接对话时
「继续」前面跟一个次要的「新开一轮」（原对话太长或跑偏时用）。理由：新开的 Agent 不知道上次做到哪、卡在哪（本例它正在修
to-fetch.md 32 行对 RIS 16 条的不一致），只能从文件重新摸索；代价是长会话每一步上下文都大，所以留「新开一轮」。

五，**聊天层状态行的计划跨轮找**：Claude Code 的 Task 清单整个会话共用，终端转圈行一直显示进行中那一项（「检索候选…」）；聊天层原先
只在最后一句提问之后拼计划，人发过「继续」就拼不出、只剩光标。这一轮没动计划时改用整段对话的（`conversation-tools.ts sessionPlan`，
只扫待办类工具块按 callId 配结果，不做整段分组）；这一轮自己更新过的仍以这一轮为准。与平台无关，Mac 同样受益。

六，**题录走固定脚本，检索 → 精读 → 文献库一条数据链**（用户：「后面要同步到文献库作为参考文献的，每个步骤任务是一环扣一环的」）：
`lit-search/scripts/lit_records.py`（lit-search、lit-notes 各随一份，依赖同目录的 bridge.py 与 Mesa 缩写表）。`papers/included.json` 是唯一来源：
enrich 一次补齐（Crossref 为准、OpenAlex 补摘要与论文关键词、ISO 4 查表，接口缓存在系统临时目录、6 路并发，HER 28 篇首轮 25 秒、重跑 0 次联网），
fetch 按版本规则下开放获取全文并在 json 记 `pdf`，write 只从 json 出 included.md / to-fetch.md / 两份 RIS，check 校验同序与标签，
精读步 bib 从 json 写 references.bib（已有条目不改键、只补空的）。RIS 拼法与 `screening-review.ts risBody` 双端镜像、测试逐条比对。
顺带修了链上四处：Crossref 日期（issued 取早的，拿它比网络出版日永远相等，网络出版日一直丢）、JabRef 缩写表逗号后带空格
（缩写带上引号）、刊名里的 `&amp;`、引文库里的「待补」被原样同步进 Zotero / EndNote；TS 侧数组作者用逗号拼、RIS 整串成一个作者。
干跑：HER 检索步的 28 篇在临时目录跑 enrich → write → check 通过，4 篇已有全文按文件名认出。

七，**同一步只有一个终端标签**（用户实证：收件箱「去终端回答」新开了终端，标签名一会儿 lit-notes 一会儿「文献精读与笔记」）：
「继续 / 新开一轮」也带 `ws:` 复用键；工作区复用键进重启持久化白名单；最近那条还在外部跑时不 resume 更早的、带 `focusSession`
认回持有它的标签；复用键与会话 id 都对不上（Claude 接续换了新会话文件）时按工作树认正在跑 Agent 的标签；标签名统一步骤名。

八，**人工请求一步一份、只放没答的**（用户：「这个人工请求的作用在哪」——收件箱里全是检索步早答过的问题、一张表被拆成九条）：
`.ccode/help-wanted.md` 进 `.gitignore`（新项目模板；HER 当日补上并停止跟踪，已在临时克隆里试合并精读分支无冲突）；
任务书写明答完删、不写历史、不放表格；Mesa 只认条目行，已拍板 / 备查小节整节跳过。

### 2026-10-22 · 实时预览长回复不再重贴整屏：接法按位置对齐，读屏避开半帧

用户截图：Claude Code（经网关跑 gpt-6-luna）流式写一段一千五百多字的 Markdown，聊天层预览上下滑全是重复段落，第二节写到一半
接着又是第一节的后半段。复现：假网关按 6 字一块流出同一份回复（`E2E_LONG_FILE` / `E2E_LONG_CHUNK`），抓下终端原始输出
（`chat-capture.py CAP_RAW=1`），用真 xterm.js 逐块回放读屏（`live-replay.ts`）——旧接法重复 158 行（Kimi 1150、Gemini 1123）。

原因：回复长过一屏后屏上只剩续行，`mergeLiveReply` 要求「上一次结尾 = 屏顶开头」逐字相同才接；CLI 生成中会重画正在写的那一块
（列表项先画「-」再出字、「4.」后才跟内容、表格每多一格列宽和行都重排、「**加粗**」收尾前后两样），尾巴一变就判成对不上、整屏
接在后面，300ms 一次。定下：

一，**接法按位置对齐**：只比字母数字汉字（空行、表格边框、光有「-」的行不参与），在上一次里找屏顶第一行，连续对上两行以上
（或一直对到上一次结尾，末行可只写了半截）就从那儿起换成屏上这一截——屏上画的是最新的样子。对不上时屏上大半已有不接，大半是新的
才接（两次读之间滚过了一整屏）。三家回放重复都降到 0、不漏行。

二，**读屏避开半帧**：同步输出 `?2026h` 没收尾时不读（Claude 每帧都包，一帧常分两块到；逐块读约四成落在半帧上），50ms 后再看，
连等 20 次照读，免得 CLI 忘了收尾时预览不动。

同日回放还看出三处，用户「全部修复」，同日修：

三，**Gemini 完全访问认不出输入框**：输入框行首按状态换字（平时「>」、YOLO「*」、shell「!」、翻历史「(r:)」，0.65 InputPrompt），
原先只认「>」。连带三处跟着坏：预览整轮不出；`terminalHasInputBox` 为假，生成中「esc to cancel」被 `tui-panel` 认成开着面板
（YOLO 抓屏 40 帧里 31 帧），聊天层按代码会出「关闭面板」卡、按了是 Esc 取消这一轮；`promptIdle` 恒假。另跳过「YOLO Ctrl+Y」那行。

四，**表格和工具框分开认**：Gemini 工具框是圆角 ╭ ╰、表格是直角 ┌ ├ └，行首都是 │，原先一律当工具框，表格只剩边框。现按连续一段
框线里有没有「直角 + 横线」认表格（所有家通用；Codex 工具输出的「└ total 8」框角后不是横线，不算）。

五，**Grok 钉住提问时读成一截**：回显下面隔空行是「▲」= 回复开头卷上去了（`scrolledHint`），按 `anchored: false` 接；卷动的过渡帧
（回显还在、头两行已裁掉、「▲」还没画）看着像「看得见开头」，`mergeLiveReply` 在上一次的开头不在屏上、屏顶对得上上一次中段时
保留上一次的开头。为免把上一轮的开头补到这一轮，读屏记下回显，换了一条回显（在终端里直接发的下一句）就从头攒。

回放（`live-replay.ts`，五份抓屏）：Claude、Gemini（完全访问 / 请求批准）、Kimi、Grok 都是重复 0、漏 0，结构与原文逐行一致（差别只在
各家渲染：Gemini 代码行号、公式上标）。

六，**预览长一行就当帧贴底**（同日用户：Claude 生成时一行一行出，「下一行显示上去前在原来那一行重复出现一下」）。查证：用户 Mesa 里
Claude 的终端是 126×29（`stty -f` 读 PTY），按这个尺寸和另外八种尺寸抓屏，逐次核对接出来的每一版预览，都没有重复行，读屏这边是干净的。
原因在聊天视图：只在消息列表变化时贴底，生成中靠 700ms 一次的会话轮询，预览新出的行先落在底部留白和渐隐里，下一次轮询才整段上跳一行。
`ChatSurface` 改为预览文字一变就在同一次提交里贴底（往上翻着时不动）；拿真组件在无头 Chrome 里按抓屏序列回放：旧版 104 次更新里
13 次最后一行在可视区外（最多 209px），新版 0 次。「一行一行出」是 Claude Code 自己的画法：段落按整行画、表格按字画（2.1.304 抓屏
115 次读屏只有 2 次末行是半截；Kimi / Gemini / Grok 是逐字），终端里也是这样，与读屏改动无关。未验：Mesa Dev 窗口里实点一遍长回复。

### 2026-10-22 · 首装主题改琥珀 + 跟随系统；终端与聊天层配色对齐；聊天回答的字按长读调

用户问「第一次安装用哪个主题、默认主题要不要换搭配」，补充「有的主题在聊天层不适合长时间聊天」，看过对照稿
（`docs/design-theme-defaults-mockup.html`）后「全部按推荐改」。定下：

一，**首装 = 琥珀 + 跟随系统深浅**（原沉浸黑、不跟随）。沉浸黑同屏四种强调色（粉 CTA、靛蓝侧栏、琥珀发送块、珊瑚行内代码），
琥珀的 CTA 就是品牌琥珀光标，一种强调色。存过值的老设置不变；跟随开着时启动不强制窗口外观，避免系统浅色的机器首帧闪深色。

二，**深色终端底 = 画布底**（沉浸黑 `#0e1015`、灰蓝正红 `#111827` 两行改；editor-bg 同步）。浅色终端保留近白卡：跟灰画布同色时
Light+ 的绿 / 黄掉到 2.2:1。

三，**终端调色板默认「跟随主题」**：深色 One Dark、暮紫 Catppuccin、浅色 Light+；手动选过的照旧，设置页加「跟随主题」一格。

四，**沉浸黑侧栏选中色跟 CTA**（原靛蓝），十四套同口径。

五，**聊天回答的字按长读调**：加粗与小标题只往 l1 走六成（回答里加粗多，满格 l1 对画布 13–18:1，在 10:1 的正文里跳）；正文
落在 8.5–11.5:1、色偏收住——极简灰蓝（12.5→10.2）、暮紫（去一半蓝紫色偏）、暮紫·浅（7.1→9.0）、琥珀·浅（8.0→9.5）覆写。
只管 `.md-chat`，其余页面层级不动。

### 2026-10-22 · 用量口径：输入一律存「没命中缓存的部分」，对话 token 合计算上缓存

用户：「底部状态栏的 token 数是不是显示有误」。核对本机真实数据，两处错：

一，**状态栏合计漏了缓存**：只加「新输入 + 输出」。Claude 这类带缓存的长对话每轮把整段上下文从缓存读一遍，读缓存才是大头
（本机一段对话新输入 4 万、输出 54 万、读缓存 1.87 亿），显示五十多万、旁边的费用却按含缓存计价，对不上。改为合计 = 新输入 + 读缓存 +
写缓存 + 输出（`token-format.ts usageTotal`），悬停拆四项并说明读缓存为什么大、按一折计费；`session_usage` 多给 cacheRead / cacheWrite。
终端变体 ↑ 同样含缓存。

二，**Codex / Gemini / Qwen 入库口径错**：三家的输入数本就含缓存读（实机：Codex total_tokens = input + output，Qwen totalTokenCount =
prompt + candidates，Gemini total = input + output + thoughts），原样入库后缓存在费用里按全价再加一折、在合计里算两遍；Codex 的
output_tokens 已含 reasoning_output_tokens，又加了一遍。统一走 `usage::uncached_input`（Grok camelCase 原先已拆，并入同一个助手），
三处解析（usage.rs 用量索引、ai.rs 一次性调用记账、sessions.rs 会话列表 / 聊天消息用量）同口径。**规矩：各家入库的 input 一律是没命中缓存的输入，
含缓存的在解析处拆，新增一家先拿实机 total 核对字段关系。**

用量表 v8→v9 只重抽这三家能从会话文件重抽的行（有 seen 标记）及其 seen 标记，文件已不在的行与其它 agent 不动（用量历史永久保留）；v7 直升 v9 时
Grok 一并重抽。提交前在真实 app.db 副本上干跑（HOME 指向副本、会话目录只读链接）：Codex 1116 行一条不少，输入 44.6 亿 → 6.6 亿、输出 2241 万 → 1459 万，
另有两段旧索引重复入账的会话读缓存减半；其余 agent 不变。

### 2026-10-22 · 聊天画布、气泡、输入框三层配色统一

用户：「画布和输入框的颜色该如何设计」→ 看过对比稿（`docs/design-chat-color-mockup.html`）后「全部执行」。原来输入框借 raised、气泡借 bubble 75%，
这两样是给浮层 / 通用气泡、每套主题各调各的：深色七套里气泡比输入框还亮（默认深色 +12 对 +10），默认深色与 shadcn 的输入框像一整块砖；
浅色七套反而层级对（输入框白、气泡嵌入）。定下：新令牌 `--color-chat-bubble` / `--color-composer` / `--color-composer-edge` 由 canvas 与 l1 在 OKLab
按固定比例混出（深色 +3 / +5 / +9~10，浅色 −4 / 纯白 / −10），新主题不用再配；输入框顶部 1px 内高光（零阴影）；对话流底部渐隐进画布；
画布不动（牵连终端、侧栏全应用）；聚焦只提亮描边一档、不加彩色焦点环，琥珀只留给光标 / 发送块 / 思考滑块，警示色只留给完全访问那道线。

### 2026-10-22 · 聊天输入框与底部状态栏第二版：Mesa 自己的样子，状态栏去重

用户：「输入框可以做什么 UI 优化和功能……不要仿照他们（现在的权限界面就和 Codex 一样），要有 Mesa 自己的小巧思，偏 Claude 客户端的简洁」，
看过两版设计稿（`docs/design-chat-composer-mockup.html`）后：「开聊前底栏一句话太复杂」「权限符号不想和 Codex 一致」「思考滑块融进 Mesa 图标，
发送钮做成图标里的小方块」「状态栏去掉重复信息、同步设计」「全部做完」。定下：

一，**品牌元素只取 M▁**：琥珀光标（`--color-mesa-amber`，浅色主题深一档）用在三处——输入框插入符（`caret-color`）、发送钮（横向圆角块
`.ccode-send-block`：没字灰块 / 有字琥珀带余辉 / 回复中琥珀描边 + 实心方块、不闪 / 回复中又打字时旁边写「排队」并亮出发送块）、思考强度滑块的光标块。
发送钮不跟主题 CTA 色（品牌光标，与 M▁ 同色）。思考档用小 M 表示：中间那道 V 随档位加深（`effort-depth.ts` / `EffortMark`），默认档画灰 M，
滑块下一句白话说这一档意味着什么。

二，**权限符号「界线」**（用户选 A，否决沿用 Codex 的眼睛 / 手掌 / 盾牌）：竖线 = 要你点头的那条线，小方块 = Mesa 的光标；空心块停线外 = 只讨论，
实心块抵线 = 请求批准，线剩上半截、块从下面过 = 帮我批准，线没了、块走远 = 完全访问（caution 色）。菜单不再是「图标 + 标题 + 说明 + 勾」：
拿一件具体的事说明四档（示例按项目类型取，`chat-permission.ts`），选中整行铺 seg 底；开聊前输入框里 ⇧Tab 轮换（跳过没有的档，完全访问照旧二次确认）。
权限写在输入框本身上：完全访问上沿一道 caution 细线，只讨论虚线框，其余档不加东西。同日用户追加：完全访问的细线常驻太花，改为只在**切到**这一档时亮约 2.4 秒后淡掉（挂载时已是完全访问不亮），常驻提醒交给权限芯片的琥珀字；只讨论虚线框照旧常驻。

三，**开聊前回到三颗芯片**（项目 · 权限 · 模型；第一版「一句话底栏」用户否决）。只有项目芯片带小箭头。项目弹层与另外两个同一族：能搜、按项目类型给图标、
编程项目写当前分支、写项目默认 Agent；选了已添加项目且这个标签没手动换过 Agent / 连接 / 搭配，按项目「＋ 新对话」同一条塔带上用谁
（chat 槽 > 项目默认，`projectChatLaunch`），输入框上闪「按项目默认」。终端空态卡的目录菜单走同一个入口（`pickDir`）。开聊前把文件夹拖到聊天面板 = 在那里聊。

四，**模型菜单先给搭配**：从聊天层开聊时按工作目录记一整套（Agent + 连接 + 模型 + 思考档，`launch-combos.ts`，本机 localStorage、只存 id，最多 3 套），
菜单顶上「最近在某项目用过」一点四样一起换；和当前一样的、连接已删的不列。输入框里有图时，能力库确知看不了图的模型标「看不了图」，
当前模型看不了时附件下面说一句；查不到的不标。芯片最前是**品牌色 M**（Mesa 标志的 M 染成这家 Agent 的品牌色，形状固定，同日用户修订：圆点换成品牌色 M、M 只代表哪家 Agent，模型与思考档照写文字），芯片不再写 Agent 名；模型菜单里 Agent 行与「最近用过」各行同用这个 M。

五，**输入框**：开聊后一行起（空态居中仍两行）；↑ / ↓ 在自己发过的话里一路翻（`userTextHistory`），翻出来的那条改过就回到移动光标。

六，**底部状态栏（聊天变体）去重重排**：输入框管「这一句怎么发」，状态栏管「这段活落在哪、花了多少」，两边不重复字段。去掉状态圆点（对话末尾的
M▁ 那一行与「AI 已停下」已说）、Agent 名（看芯片圆点）、目录胶囊（开聊前项目芯片选、开聊后不能换）、运行时长（每一轮用时在生成那一行）、
「换模请重开」（模型菜单已写）。分支与改动加强：是 git 仓库就常驻（干净写「无改动」）、不铺胶囊不用等宽字不用绿色渐变、只 +/− 带增删色、点开改动面板；
「提交…」与终端变体同一套流程同一道门（Agent 在跑不给提交），旁边小齿轮进提交设置；右边「经 某连接」+ token 总数（中文万 / 亿，`token-format.ts`）与费用，
悬停分输入 / 输出。不是 git 仓库只写项目名 / 随手聊。终端变体布局不动，提交流程的英文文案全部改中文（「提交并推送」「生成提交信息…」「已推送」「只预览」）。

### 2026-10-22 · Mac 终端默认改走 WebGL

用户看过上一条的复测结论后拍板：「Mac 自动档改走 WebGL，设置页『终端渲染』的选项文案和使用说明一起改」。取代 2026-09-19 的
「Mac 默认 DOM、只有 Gemini 例外」。定下：

一，**自动档两个平台都走 WebGL**：`wantsWebglRenderer` 只看设置，不再看平台和 agent；按 agent 加载 / 卸下 WebGL 的那套随之删掉，
上下文丢失退回 DOM 时补上重挂滚动按行挪位（原先只有卸下路径会挂）。软件渲染探针与 ≤3 次重试照旧。

二，**设置只留两档**：「自动（WebGL）」与「兼容（DOM）」。原「流畅（WebGL）」与自动行为完全相同（同一探针、同一回退），留着只会让人
以为两者有别，故收掉；旧设置里的 `webgl` 显示成自动、后端闭集照收，`dom` 显示成兼容。「清晰」一词不再用——复测下 WebGL 不比 DOM 糊。

三，**说明书 §13.2 同步**：写清两档各自的样子（显卡绘制、框线连成片 / 网页排版、带连写、框线留缝）和何时选兼容，并告诉老用户旧选项
对应到哪一档。未验：Mesa Dev 窗口里实机看字与框线（Mac Retina 与外接屏）、Windows。

### 2026-10-22 · 聊天层生成中再发一句：排队与立即发送照各家终端的真实行为

用户：「对话没结束的时候，发送消息排队以及立即发送这一块，需要和终端联动吧」。原口径（2026-10-18）是「发出即写进终端、由 CLI 排队，气泡一律写
『排队中 · 这一轮结束后处理』」——逐家实测后这句话对一半的家是错的。定下：

一，**照实写**：本机假网关逐家实测（`chat-capture.py` 新增 `QUEUE_*` 一幕，看那句落在哪个请求里），结论写成 `mid-turn-send.ts` 一张表与 matrix §14 一节。
Claude / Codex / CodeBuddy / Qwen / OpenCode 是「下一步时交给它」（做完手头这一步就插进这一轮），Gemini / Kimi / Grok 是「这一轮结束后处理」。
Mesa 仍不另设队列、仍不做撤回（撤回在终端里 ↑ 拿回来改）。

二，**立即发送 = 按这家终端里提示的那个键**：Claude / Codex / CodeBuddy / Gemini 按 Esc（打断手头这一步并马上发），Grok 输入框空着再按回车（不打断），
Kimi 按 Ctrl+S（插进这一轮，按钮写「插进这一轮」不写「立即」）；Qwen（Esc 会丢掉排着的那句）、OpenCode（未核实）、Cursor 不给。
入口在最后一条排着的气泡旁。

三，**Claude 插进这一轮的话补进解析**：它不记 user 行，记 `attachment/queued_command`（`origin.kind: human`）；原先聊天层与回放里这句话直接消失
（本机历史里 67 条）。只认用户自己发的，后台任务通知与别的会话发来的不算。

### 2026-10-21 · 终端性能第二批：聊天层盖住停画、输出走通道加流控、WebGL 单元格宽就近取整

用户：「之前提到的优化都做；现在有聊天层作为显示，终端画面是否更应该高性能优化了」。聊天层成了主显示后，xterm 多数时间
被盖住，但它不能停——聊天层读屏（信任菜单、实时回复、连接错误、模型读回）都读它的缓冲。所以方向是**照常解析、看不见就不画**，
看得见时用更快的渲染。定下：

一，**聊天层盖住时停画**：xterm 宿主加 `content-visibility: hidden`，xterm 的可见性观察判为不可见、停画，揭开整屏重画一次。
WKWebView 实测盖住期间 20 次写入：`visibility: hidden` 照画 19 帧，content-visibility 0 帧，揭开后内容一致（DOM / WebGL 同）。

二，**输出走 Channel + 流控**：替掉 `pty-output-<id>` 事件。≥8KB 的帧发原始字节（Tauri fetch 取回，不转义不拼脚本），更小的仍是
JSON 字符串；前端每画完 5000 字确认一次，后端未确认超 10 万字停读 PTY（VS Code 同参数），刷屏时 Ctrl+C 立刻见效；停读 5 秒无确认
视为前端失联、放行。用一个最小 Tauri 应用实测过通道四种帧（小 JSON、<1KB 原始字节、≥8KB 原始字节走 fetch、尾帧）按序到达，
解码后长度与 Rust `encode_utf16` 计数一致。

三，**WebGL「发软」复测**：同字体同字号逐像素量锐度，DOM 与 WebGL 持平（细节见 terminal.md「终端渲染器」），
2026-09 的结论在 xterm 6 下已不成立；真正的差别是 addon-webgl 把单元格宽向下取整（Retina 窄 3.8%，1 倍屏窄 10%），改成就近取整。
DOM 渲染器反而在框线与半格方块上断线留缝。**Mac 自动档是否改走 WebGL 交用户拍板**，拍板前默认不动。
复测脚手架：Swift 起 WKWebView（关掉窗口遮挡检测才有 rAF）跑测试页、截图，再按像素算半调占比与梯度/墨迹。
未验：Mesa Dev 窗口里实机点验（刷屏 Ctrl+C、聊天 / 终端来回切、外接屏、Windows）。

### 2026-10-21 · 聊天正文排版：对照 Claude / Codex 客户端，只管已落盘内容怎么排

用户：「借鉴 Claude 客户端以及 Codex 客户端的聊天层 UI 和文字布局显示……交互方面有另一个对话正在优化，你不要和他做重复」→ 看过十四项方案后「全部都做」。
与同日「生成中那一行」分工：那边管这一轮在动时怎么呈现（状态行、光带、光标、过程行进行中、审批卡），这里只管落盘后的正文、版式与科研内容。定下：

一，**AI 回复不截断**：原先超过 4000 字先切成纯文本原文、要点「展开全部」才排版，作废；一律按 Markdown 排。用户自己的长消息改为量行收起（约 12 行、底部渐隐）。

二，**聊天字号阶梯**：聊天里一切字按正文字号（`--ccode-chat-fs`，默认 Mac 13.5 / Windows 14）取比例——回答 / 气泡 / 预览 1、过程 0.94、过程里的代码 0.86。
起因：Mac 根字号 14px 下 `text-sm` 只有 12.25px，用户气泡与回答同屏两种字号，过程行与代码不跟设置走。聊天里不再用 text-sm / text-xs 写正文与过程。
顺带修 Windows：`.md-body` 的 Windows 块把字体写死 Segoe 且选择器更具体，聊天字体设置在 Windows 上从未生效。

三，**栏宽按字数**：聊天字号 × 52（回答一行约 52 字），对话流、输入框、状态栏、对话页回放同一类，字号调大栏跟着变宽；不再固定 max-w-4xl。

四，**节奏与层级**：新问题前留大空、一轮之内收紧；做完的一轮里中途说明降一级（还在写时不降，那时它可能就是回答）；长回复分节小标题照 Markdown 级别渲染（原 button 被 `font: inherit` 吞成正文样）。

五，**中文排版**：text-autospace / text-wrap: pretty / line-break: strict，本机 WKWebView 实测支持，WebView2 同；不开 hanging-punctuation。这是与两家英文优先客户端拉开差距的一处。

六，**科研内容**：公式（聊天另认 `\( \)` / `\[ \]`，笔记不开以免改变已有笔记）、代码高亮（highlight.js 按需加载，只认写明的语言，配色复用聊天强调色，新增依赖已 gen:notices）、
表格横滚壳与数字列右对齐、`[@key]` 引用胶囊（新命令 `cite_lookup`，与引用健康检查同白名单，只读 bib）。

七，**文件路径就地可点**：正文与行内代码里的路径经新命令 `existing_files` 核实在会话目录内才变链接，点开预览；回复末尾文件胶囊行删除（同一路径出现两次）。
原胶囊点开走右侧改动面板，改为预览——与同一回复里 Markdown 本地链接的行为一致；看改动仍走过程行「在改动里查看」。

规格见 `docs/conventions/design-system.md`「聊天正文排版」，使用说明见 user-guide §8.1「读回复：公式、表格、引用和文件」。

### 2026-10-21 · 聊天层生成中那一行：说在做的事，不说程序阶段

用户：「借鉴 Claude 客户端以及 Codex 客户端的聊天层 UI 和显示交互……现在的『正在生成回复』『正在用』太机械了」→ 看过方案后「全部做，也要注意 Windows 的显示」。定下：

一，**状态说这一轮在做的事**（`chat-status.ts`）：正在跑的工具用过程行同一套动词 + 对象（「运行 npm test」「编辑 store.ts」「调用 blender · get_scene_info」），
不露工具原名；没有工具时说思考的小标题（Codex 推理摘要 `**小标题**`，别家取第一句）、计划里进行中的一项（Claude 的 activeForm），都没有写「思考中」；
刚发出 1.5 秒内只亮 M▁ 光标。「已送出 / 正在生成回复 / 正在用 X」三段式作废（「正在生成回复」实为在等会话文件，词不达意）。

二，**同一件事只说一次**：过程里已经有那一行在跑时，状态行不再重复（只留光标，或说计划里那一项）；那一行自己不再写「进行中…」，改为动词与对象共用一道光带，
等你决定时写「等你决定」。实时预览在出字时不另起状态行，Mesa 光标（`MesaCaret`）接在最后一个字后面。时间满 10 秒才写，「看实时输出」安静满 10 秒才给。

三，**取数**：旁路快照新增 `activity`（正在跑的工具，按开始 / 结束登记，开始写正文或一轮结束清空；参数截断并逐个脱敏）与 `thinking`
（Codex `item/reasoning/summaryTextDelta`，没摘要时用原始推理兜底；Qwen `thinking_delta`；OpenCode reasoning part）。没有旁路的家照会话文件推断，慢几秒但说法一样。
出站快照的实时文字与思考在 Rust 层脱敏（原先实时文字未脱敏，顺带补上）。假网关加 `TRIGGER_THINK`，Codex / Qwen / OpenCode / Claude Code 四家 e2e_channel 逐家核过。

四，**Windows**：光带用 background-clip:text（WebView2 与 WKWebView 都支持，WebKit 带前缀）；减弱动态效果与 Windows 高对比度（forced-colors）下不扫光、
退回各段字色（否则透明字整行消失）；Codex 在 Windows 上命令外面套的 PowerShell 外壳显示时剥掉；路径按 Windows 方言相对化；Windows 上 Claude 后台 hooks
结束先于开始到达时不误判在跑。不学 Claude Code 随机换的俏皮动词（语气要专业）。未验：Mesa Dev 窗口里实机点验（Mac / Windows），交给用户。

### 2026-10-21 · 终端性能：会等待的命令挪出主线程

用户问「Mesa 用的是伪终端，终端性能是不是被这个方式定了上限」。结论：PTY 不是上限——原生终端同样从 PTY 读，本机实测 macOS
单个 PTY 约 49 MB/s，agent 界面每秒只出几 KB 到几十 KB。上限在 PTY 之后：Rust 读线程 → 16ms 合帧 → Tauri 事件（JSON 拼进
一段脚本在网页里执行，要排主线程的队）→ 网页主线程上的 xterm.js 解析与渲染，天花板约在 VS Code 内置终端一档。查出四处差距，
用户让先做第一处：

一，**会等待的命令挪出主线程**。不带 `async` 的 Tauri 命令在主线程上执行；`pty_spawn` 起 Codex 标签要等 app-server 就绪（最长
4 秒）、`pty_kill` 要等子进程退出（最长 2 秒）并可能冻结评审快照，这期间所有标签的输出和按键都停住。改为 `async` +
`spawn_blocking`，同批挪出外部终端三命令（等 osascript / open，首次控制终端应用还会等授权框）、`run_close`（冻结快照）、
`delete_schedule`（Finder 回收站）、`schedule_run_delete`、`adopt_watch_run`。三种拉起之间用 `SPAWN_LOCK` 保持原来的逐个进行；
挪出后命令不再按调用顺序串行，停止后要按同一 Run 重拉的调用方必须 await `pty_kill`。规则写进 AGENTS.md 与 terminal.md。
排查中另见粘贴图片按 JSON 数字数组走 IPC（5MB 截图编出 18.7MB JSON，网页与 Rust 主线程各编解一遍），改为请求体原样传字节、
扩展名放请求头（`saveClipboardImage`），同样后台落盘。

二，**其余三处另行处理**：没有流控（刷屏时 Ctrl+C 要等写入队列消化完，已开单独任务，按 VS Code 的确认机制做）；Mac 默认 DOM
渲染器（清晰度拍板不改，值得做的是查 WebGL 在 WKWebView 里发软的根因）；事件走 JSON + 脚本执行（改 Channel 二进制，刷屏时才有
明显收益，优先级最低）。**不做原生终端视图**（嵌 libghostty 一类）：信任菜单 / 终端菜单 / 实时回复 / 连接错误 / 模型读回 / 回放 /
搜索 / 选中引用都直接读 xterm.js 的屏幕内容，换掉要全部改成从 Rust 读屏，分屏与浮层叠放要重做，三平台各写一套渲染。

### 2026-10-21 · 从手机添加：已配对的手机随时能发，Mesa 收到自动弹窗

用户：「现在必须在 Mesa 打开页面手机才可以传，能否手机直接传，然后 Mesa 打开弹窗」。这推翻了当日上一条「不做 Mesa 开着就自动接收」
（那条写明需另行拍板，这就是拍板）。定下：

一，**常驻等候**：配对过手机且开着「随时接收」（缺省开）时，Mesa 一启动就在固定端口上等，**只认已配对手机的设备地址**，扫码配对路由
关着（配新手机仍要人点开始、出二维码）；不因空闲停；每 20 秒看一次网卡，换了 Wi-Fi 就换绑。主动接收（人点开始）结束或被停止时，
该等候就自动转回常驻等候。Mesa 退出即停——不做 Mesa 关着也能收（那需要独立后台进程，§11.5 daemon 化仍不做）。

二，**收到即弹窗**：不是往某个输入框送的东西（手机直接发来的）一到，Mesa 弹出「从手机添加」的「收到的」列表；窗口不在前面时再发
一条系统通知（跟「长任务 OS 通知」开关，不新增设置项）。从输入框点过「从手机添加」的那段时间照旧直接成附件卡、不弹窗。

三，**能关**：弹窗状态卡里的「Mesa 开着就随时接收」关掉即回到「人点了才收」，没有任何常开监听；手机全移除也一样。
合计上限改按 24 小时窗口算（常驻一开就是几天）。安全口径更新在 safety.md「从手机添加」①⑥。

### 2026-10-21 · 对话正文搜索：全文索引、命中定位、搜索语法

用户：「这个会话搜索这块如何做完善……全部做」。起因是搜「回复超 1500 字」整个搜索失败（小写换算错位崩溃，已单独修）。定下：

一，**全文索引，不再截 96KB**。旧版每条对话只存前 96KB 文字、每次搜索把整表读进内存比对；本机 27 条长对话后半段搜不到。
改为 app.db `session_search_doc`（用户说的 / AI 回复分两列，脱敏后存，单列封顶 4MB 防归档撑库）+ FTS5 trigram 索引。
用 `detail=column`：本机 1855 条对话正文 23MB，索引 27MB（detail=full 要 59MB）；代价是不支持多三元组短语，长词拆成三元组
AND 查询，可能多召回，按原文逐个核对。一两个字的词 trigram 用不上，退回 LIKE（在 SQLite 里扫，不进内存）。
实测召回与暴力扫描逐词一致，候选查询 3–25ms。

二，**索引建不完交后台，结果如实报缺口**。搜索时顺手补 0.8 秒，剩下的交后台线程一次做完（全量约 10 秒），
结果带 `pending`，前端写「还有 N 条对话在建索引，结果会自动补全」并隔 2.5 秒重搜，不再悄悄少结果。

三，**单字不驱动命中**。查询里有两字以上的词时，单个字只参与打分，不单独把对话拉进结果（「回复超 1500 字」从 796 条降到
几十条）；整句只有单字时照常。

四，**命中定位打开时现算，一处不漏**。旧版每次搜索给前 80 条结果逐个解析文件找「第一处任一词」（搜索要 0.5–1.2 秒，
跳过去常常是开头一个无关的「字」）。改为搜索只回摘录（实测 60–230ms），点开结果时 `locate_session_matches`
解析这一条对话，列出全部命中消息（按先后，上限 300），按「整句原样 > 驱动词种数 > 最早」选最该先看的那处；回放上方
「上一处 / 下一处」按各处的 `around` 重新取页。摘录与跳转同一套锚点规则。该命令只读 Mesa 已列出的对话文件。

五，**搜索语法**。`"整句"` / `“整句”` / `「整句」` 必须原样出现；`agent:`（`来自:`）按 agent id 前缀筛；`role:`（`角色:`）
只搜用户说的或 AI 回复——走索引的分列，且标题命中不算；`after:` / `before:`（`从:` / `到:`）按对话更新日期（本地时区，
可写到年/月/日）。认不出的 `x:y` 原样当普通词，不吞字。后端 `parse_query` 与前端 `parseSearchQuery` 双端镜像，
测试用同一组样例钉住；认出的筛选在搜索框下写成人话，让人知道生效了。agent / 日期与列表上方已有的快筛、范围条并存，
语法是给只用键盘的人的捷径，不替代那些控件。

### 2026-10-21 · Claude 接续文件按文件名认会话：直线接续合并成一条，真分叉单列标「分支」

用户问对话搜索里为什么出现同名的两条，是重复还是分叉。实查本机：Claude 桌面版在旧对话上「继续」会新建文件，开头原样复制上游
全部历史（行里 sessionId 仍是上游 id），Mesa 拿文件里第一个 sessionId 当 id，于是新旧两份文件被认成同一条：同标题两行，
在新那行点 **继续** 接的是旧文件（最新进展丢失），整理数据两行联动，用量按同一 id 互相覆盖。本机三组：两组是直线接续
（`0c9e97d4→4bdadf35`、`1d7dfe92→86c0922c→1c8a15f1`），一组是真分叉（`efaf0c1e→8ff62499`，上游分开后又写了 2942 行）。定下：

一，**Claude 会话 id 取文件名**（uuid 形态时；非 uuid 文件名仍取内容 id）。开头复制来的上游 id 只记作接续来源；直接上游取第一条自身行之前
最后出现的别的 id（链式接续不是最早那条）。分叉点 = 第一条自身行的时间，只做字节查找，不解析上游部分。

二，**直线接续合并、真分叉单列**。上游最后一个带时间戳的行早于分叉点 = 直线接续，与 Codex/Grok 链同口径合并成一条，
代表取链尾（「继续」必须接它），标「N 次继续」；上游分开后还在写，或同一点被接续第二次 = 真分叉，两条各自列出，
分出去的那条 `forked_from` 指向上游所在行、标题改用分开后第一句，列表标「分支」，回放头可点回原对话。不合并分叉：
合并会藏掉另一边独有的内容。

三，**用量逐文件只算本文件 id 的行**。被并掉的链成员不进列表但进 `ScanResult.hidden_members`，用量重建照样逐个过；
复制来的历史行不再重复记账。已有用量行靠 seen 标记的时间戳差异自然重抽，不改表版本。删除代表连带成员文件（与 Codex/Grok 同）。
扫描落盘缓存版本升到 2（新增 claude 一栏，接续关系存 parent 列）。

### 2026-10-21 · 从手机添加二期：记住这台手机（扫码配对一次，手机主屏直接发）

用户：「记住这台手机……先做这个，感觉最常用」。一期每次开始接收都要重新扫码。定下：

一，**扫码即配对**。扫码地址 `/p/<本次配对令牌>/` 一打开就向电脑要一个长期设备令牌，手机页跳到 `/d/<设备令牌>/`，提示加到主屏幕；
同一台手机再扫会先认出自己存过的设备地址，不重复配对。名字按浏览器标识起（iPhone / 安卓手机，重名加序号），最多 8 台。

二，**令牌只存哈希、可移除**。配对簿 `<配置根>/phone-devices.json` 只存 SHA-256；弹窗「已配对的手机」可移除，移除即失效。
「人点了才收」不放宽：已配对的手机也只在 Mesa 开始接收时连得上；没在接收时手机页说明原因，排着的东西连上后自动补发
（页面要开着）。不做「Mesa 开着就自动接收」——那会把「人点了才收」变成常开，需另行拍板。

三，**地址要稳**：端口第一次选定后固定（被占就这次临时换并提示）；主机用电脑的 mDNS 名（`xxx.local`），换了 Wi-Fi、IP 变了主屏网页
照样连得上。macOS 默认电脑名（Bonjour 常驻广播）；Windows / Linux 手机能否解析待实测，默认 IP、电脑名作可选项。为此改为在
所有局域网网卡上同端口监听（仍不绑 0.0.0.0），Host 校验认「绑定 IP:端口 / 电脑名:端口」。

四，**有已配对手机时少点一步**：聊天输入框「+ → 从手机添加」直接开始接收、不弹窗，输入框上方那一行写「iPhone 已连上 · 已收 N」，
「展开」可扫码配新手机或管理已配对的。⌘K 入口照旧弹窗。

安全口径更新在 safety.md「从手机添加」；规格见 `docs/design-phone-drop.md` §9。未做真机（手机）与 Mesa Dev 实机界面验收。

### 2026-10-20 · 从手机添加：手机往桌面单向投递，Mesa 开着才收；§11.5「手机同步」收窄

用户要「手机上发消息、传文件，直接显示在 Mesa 上」。§11.5 自 v3.8 起把「手机同步」列为不做（贬值层）。当时否决的是
双向同步与后台常驻，本次需求是单向投递，范围小得多，收窄后放行（用户 2026-10-20「按你推荐 执行吧」）。定下：

一，**定位是采集口，不是手机版 Mesa**。手机只把东西送进来：拍照、照片或文件、写一句话。看会话、批准操作、启动 agent、
看 diff、采纳一律不在手机上做——拍板留在桌面。

二，**单向、Mesa 开着才收**。人在 Mesa 里点「从手机添加」才开始监听；点停止、30 分钟没有收到新东西、Mesa 退出，任一发生
即停。不做后台常驻、双向同步、云中转。

三，**一期只走局域网**。`phone_drop.rs` 在本机起一个只收不出的小服务（`tiny_http`，不手写 HTTP 解析），手机扫码打开网页上传，
手机上不装东西；数据不出本机所在网络，我方零基础设施。网络禁止设备互访（校园网、公司网常见）时，绕法是电脑连手机热点。
飞书机器人等第二条通道，等隔离网络的反馈再定，并与 Backlog「评审请求外推微信 / 飞书 / 邮件」合成一个「消息通道」批次拍板。
安卓系统分享菜单直接投递要装成 PWA、PWA 要 HTTPS，局域网 HTTP 做不到，不列候选。

四，**先暂存，人点了才进项目**。手机来的文件先落 `<配置根>/phone-inbox/`，不直接写项目：项目根多出未跟踪文件会挡工作区合并
（`review_contract` 闸门），放哪也该人点一下。进项目只走已有入口——PDF 走浏览器扩展同一条入库链进 `papers/`（字节去重、
资源登记相位感知），图片进 `notes/assets/`（与沉浸阅读截图共用 `reader::write_notes_asset`），文字进 `notes/clips.md`
（新建时文件头由「终端摘记」改为通用的「摘记」，已有文件不改写）；编程项目不放（同「存进笔记」口径）；其他文件只给「另存为」。
PDF 一期不写积累账（一行要题录，从 PDF 里拿不可靠），之后在文献卡里照常加入积累。

五，**从对话输入框打开时，收到的东西直接变成这个输入框的附件卡或文字，不自动发送**；弹层可以收起，输入框上方留一行
「手机接收中 · 已收 N · 展开 · 停止」。从 ⌘K 打开的进「收到的」列表逐条处理，关弹层即停止；关着弹层还有没处理的，收件箱出
新类别「手机」（`phone:`，通报类，可全部已读）。

安全口径进 safety.md「从手机添加」。规格与真机点验清单见 `docs/design-phone-drop.md`。未做真机（手机）与 Mesa Dev 实机界面验收。

### 2026-10-21 · 英文综述 Windows 全流程核验（用户：「核验一下……各项操作有什么问题」→「全部修」）

在 Windows 11 + Quarto 1.10.19 + TinyTeX 上用真实 run 命令与随包脚本干跑一遍（临时项目，界面没点）。查出四处，全部修，**规则如下**：

一，**`quarto render` 的产物落点（影响全部带渲染的模板）**。没有 `_quarto.yml` 时 Quarto 把稿件所在目录当项目根，`--output-dir` 相对它解析：
旧写法 `--output-dir output` 落进 `manuscript/output/`，且先 docx 后 PDF 时后一次渲染清掉前一次，评审只认根 `output/` → docx 缺。与 `--output` 同用时成品还会落到工作区根。
定下：稿件都在一级目录（`manuscript/`、`submission/`），命令统一 `--output-dir ../output`、**不带 `--output`**（默认文件名本就是稿件同名）；项目根不放 `_quarto.yml`
（`../output` 会越出项目），要配置放 `manuscript/_quarto.yml`。`tests/pipeline-presets.test.ts` 钉住所有模板（含返修轮次变体）。
存量项目的步骤定义存在各自 `.ccode/project.toml`，**不随模板自动更新**：本机两个项目（HER催化综述、Ccode 示例课题）已手工改完并用 TOML 解析验证；
以后再改 run 命令，同样要处理存量 `project.toml`（开步只按项目里存的 `step.run` 写 settings，不回读模板）。

二，**PDF 文本层分号变 U+037E**（2026-10-11 审计已见、当时只定「记录不放行」）。Times New Roman 字形同挂 U+003B / U+037E，xdvipdfmx 的 ToUnicode 选了后者，复制/检索/查重全坏。
定下：`manuscript_font.py` 在 PDF 的 `include-in-header` 写 `\ifdefined\XeTeXgenerateactualtext\XeTeXgenerateactualtext=1\fi`（`\ifdefined` 守卫，换 lualatex 不报错；旧稿重跑补行、重复跑不叠）；
随包 `check_pdf_text.py`（PyMuPDF，不依赖 pdftotext——普通 Windows 没有）渲完抽检 U+037E / U+FFFD / U+FFFF / 私有区，退出码 1 即按渲染缺陷处理。实测同一份稿：无开关 4 处 U+037E，有开关 0。

三，**两份域稿 docx 的中文字体写死 `Songti SC`**（macOS 字体，Windows 的 Word 里悄悄换字体）。定下：`cite_docx.py`（`zotero_docx.py` 复用）读 `manuscript/typeface.md`，
稿在 `submission/` 下也找同级 `manuscript/`；没有这份文件才回落（macOS Songti SC，其余宋体）。域稿与阅读稿字体一致，不再各写各的。

四，**Agent 起的 Python 在 Windows 上按 GBK 输出**：管道里打印 `²` `⁺` 直接 UnicodeEncodeError，Agent 读回的中文也乱码。此前只有 Mesa 自己起的 Python（endnote.rs / research_quality.rs）带编码变量。
定下：`process::agent_python_io_env()`——Windows 且用户没自设时给 **PTY 子进程**（`pty_command`，含 Agent、shell、run 脚本标签）和**无头 Agent 运行**（`ai.rs`）补 `PYTHONIOENCODING=utf-8`。
**不设 `PYTHONUTF8`**：它连 `open()` 默认编码一起改，会让 Agent 写的、读 GBK 数据文件的脚本变样。控制台（ConPTY）里的 Python 本就走 UTF-8，不受影响。

顺带：首次渲 PDF 会现装 `xecjk` 等宏包（实测约 2.5 分钟、无进度），写进 quarto-render 技能与说明书，避免被当成卡死。
**未验证、留给下一轮**：①本机 Codex 配的是 `elevated` 沙箱，而 TinyTeX 装在 `%APPDATA%`（用户目录）——同「Codex 沙箱读不了用户目录里的工具」那条，Codex 渲 PDF 很可能失败（含 tlmgr 现装宏包），
需真实 Codex 跑一次确认，对策方向同 Python（全机安装或 unelevated）；②Mesa 界面里的整条流程、Word 里真点 EndNote Update / Zotero Refresh、Consensus / Undermind 检索工具都没验。

### 2026-10-21 · Codex 计划工具随提示词打开；端到端计划补上启动前追加参数

用户实测 Codex（glm-5.3-flash）两句：「当前会话没有暴露任务清单/计划工具」「提问工具当前不可用」。查明：一，Codex 0.163 默认不发 `update_plan`
（官方 gpt-5.5 也不发，改走 goals），但 Mesa 经 catalog 给的 base_instructions——即 Codex 给未登记模型的默认提示词——仍写「你有 `update_plan` 工具」，
提示词与工具对不上。定下：提示词里提到 update_plan、Codex ≥ 0.163、用户 config.toml 没配 `[tools.update_plan]` 时，`prepare_launch` 加
`-c tools.update_plan.enabled=true`（`agents::codex_plan_tool_args`）；聊天层本就认 update_plan 画计划卡。与 Claude 那条（非 Claude 模型开任务清单工具）
同理：对上 CLI 自己给的说明，不替官方模型改判断。二，`request_user_input` 照发但只在 Plan 模式可用（Default 模式调用即返回不可用），
是 Codex 的设计、开关还在开发中，不动。三，**端到端计划此前漏了 `prepare_launch` 追加的参数**（Codex 的 catalog、--no-daemon），
`e2e_dump_launch_plans` 改为照 pty.rs 接上（并按本机真实 Codex 版本拼），金丝雀因此首次核对到 catalog 提示词；drive.py 的 `codex exec` 去掉 --no-daemon。
金丝雀按流程走了一遍：报「工具清单多了 update_plan、上下文多了 Planning / Windows 小标题、请求多了 text 字段」，旁路端到端照过，记成新基线。

### 2026-10-21 · CLI 金丝雀：Claude Code / Codex 每天装最新版自动核对

起因：同一天两次撞上 Claude Code 新版悄悄改默认行为（对第三方模型藏工具搜索、不发任务清单工具），都是用户先撞见。用户问各家 CLI 一天一版
Mesa 怎么跟，拍板先做 Claude Code 与 Codex 两家。定下：
一，**不追求当天全适配，追求当天知道**：`scripts/cli-canary/canary.py` 把已有的假网关、`chat_channel` 端到端、聊天层抓屏串成一条，
抽五层指纹——主对话请求（工具清单、系统提示词小标题、用户这句前注入的上下文标签、请求字段、`anthropic-beta` 等头）、旁路（会话认出、回合状态序列、
审批形态）、会话文件（记录类型与字段）及 Mesa 解析器读出的工具来回、读屏（审批菜单、实时预览）、Codex 默认提示词可取——和
`scripts/cli-canary/baseline/<平台>/<agent>.json` 比；报告附两版之间更新日志里沾边的条目（Claude 取 GitHub CHANGELOG / 本机缓存，Codex 取 Releases）。
二，**临时 HOME 不拷本机配置**（`E2E_CLEAN_HOME` / `CLEAN_HOME`，只预置 Claude「已走完首次引导」、Codex 的 CODEX_HOME 目录）：用户自己的 MCP / 插件
会改工具清单，拷了就没法跨机器、跨 CI 比；「用户全局配置盖不盖 Mesa 注入」仍归 e2e-model-routing。基线按平台分存（两边画面本就不同）。
三，**CI 每天跑、不挡主线**：`.github/workflows/cli-canary.yml` 北京时间 9:17 在 macOS / Windows 装 `@latest` 跑，报告进运行摘要、明细进 artifact；
红了是 CLI 变了。适配后（或判定无需适配）在同一平台 `--accept` 把新指纹随改动一起提交，基线的 `version` 即「Mesa 已核对到的版本」，
取代散落在 matrix 各处的「x.y 实测」。检查没全过时 `--accept` 拒绝。
四，不替用户锁 CLI 版本（自动更新是用户的选择，锁住收不到修复）；运行时遇到未知会话记录 / 工具名留诊断记录、各家更新日志关键词监看，留作后续。
首跑（Windows，Claude Code 2.1.306 / Codex 0.163.0）两家检查全过并建了 win32 基线；连跑两次除临时目录名外无变化（已归一成 `<工作目录>`），
人为从基线去掉 TaskCreate 后报告准确报出「工具清单多了 TaskCreate」。darwin 基线待在 Mac 上跑一次 `--accept`。

### 2026-10-21 · Claude 被拒绝 / 打断后回合靠会话文件收；Windows 上 Claude 回复不流式是 CLI 自己的画法

用户报两件。一，**终端已结束、聊天层仍「正在回复」**：在审批菜单里拒绝工具（或按 Esc）时 Claude 写一行 user
「[Request interrupted by user for tool use]」和 system/turn_duration 就结束这一轮，**不触发 Stop hook**（用户会话实证：正常一轮有
stop_hook_summary，被拒那轮没有），旁路回合一直开着、又压过会话尾部的推断。定下：会话尾部判成收尾时前端调
`chat_channel_settle_from_transcript`，后端只认这一轮开始之后的打断标记 / turn_duration（`sessions::claude_turn_end_after`），
按 interrupted 收掉；三平台同。（同日补：非 Claude 模型关工具搜索见本条三；Claude 中途弹「Enter to continue · Esc to cancel」的通知——经第三方网关时 auto mode 分类器计费说明——原先被认成面板、聊天层只给按 Esc（=取消），改为 `tui-panel.ts parseTuiNotice` 认出、给「继续」（回车）卡。）二，**Claude 的回复不是流式出来的**：不是模型也不是网关——直连智谱 Anthropic 端点 glm-5.3-flash 流式，
正文 228 个增量、每块 1–12 字、4.7 秒内陆续到（之前另有约 20 秒思考，开不开 thinking 参数都思考）；Windows 上用假网关慢速吐字抓屏，
Claude Code 2.1.305 与 2.1.292 都是转圈计 token、整条消息收完才一次画出（Mac 上 2.1.292 同一假网关是逐行画出，见 live-reply 测试样本）。
（2026-10-26 补源码层证据，2.1.310 Windows 与 darwin-arm64 两个二进制对照：生成中文字显示与否由 `isStreamingTextVisible =
!prefersReducedMotion && !X()` 决定，X 在 darwin 版是 `!!WT_SESSION`，在 Windows 版被编译期折叠成 `return !0`——Windows 上恒不显示，
与终端种类无关，没有环境变量或设置能打开；Mac 上打开「减少动态效果」同样不显示。不必再从终端 / 网关 / 注入方向排查。）
Mesa 对 Claude 只能读屏（hooks 不带正文），所以 Windows 上 Claude 的聊天层没有逐字预览；长思考期间屏上也只有「Thinking」。
同日用户拍板补救：「正在回复」后面显示转圈行里的已生成 token 数（`live-reply.ts claudeOutputTokens`，只认 ↓；有逐字预览时不显示），两平台同。
三，**Claude 说「没有加载文件与命令行类工具」**：上一次判成纯模型问题，这次会话实证到原因——Claude Code 对第三方网关也开工具搜索，
Write / Bash 等照常发、另把十来个少用的工具藏在 ToolSearch 后面；glm-5.3-flash 拿 ToolSearch 去搜 Write / Bash（它只搜延迟列表，
当然搜不到），就断定没工具。定下：非 `claude-*` 模型注入 `ENABLE_TOOL_SEARCH=false`（`agents::claude_model_env`，用户自设不动），
假网关核对 Mesa 的真实启动计划：ToolSearch 与占位工具消失、24 个工具一次发全；代价是每次请求多几千 token 输入。用户问「Mac 上不出现」：同一假网关什么都不注入时 Claude Code 2.1.305 发 ToolSearch、2.1.292 不发——是 CLI 新版的变化（本机 Windows 已自动升级到 2.1.305），Mac 升级后同样会遇到，这次的注入两边都生效。
四，**Claude 说「本会话没有 TodoWrite 类工具」、用 Markdown 列计划**：Claude Code 2.1.306 的任务清单工具（TaskCreate / TaskUpdate / TaskList / TaskGet，
取代旧 TodoWrite）只对自家老模型（≤ opus-4-7 / sonnet-4-6 / haiku-4-5）默认发，其余模型名（含 claude-opus-5 与一切第三方模型）不发，
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` 打开。假网关核对：glm-5.3 不注入 23 个工具、注入后 27 个（多 4 个 Task 工具）。定下：非 `claude-*` 模型注入它
（同 ENABLE_TOOL_SEARCH 口径，用户自设不动）；Claude 新模型是官方有意不发，不动。聊天层计划卡同步认 Task 工具：一轮里 TaskCreate 逐条建
（编号取自结果「Task #N created successfully」）、TaskUpdate 按编号改状态 / deleted 删除，拼回一张清单（`conversation-tools.ts taskPlan`，
照 Claude Code 自己的拼法）；上一轮建的任务本轮只改状态时拼不出标题，不画卡。

### 2026-10-20 · 聊天层 Windows 八家抓屏核对：读屏与 macOS 同形；Grok 多行改写 CR

用户要求看 Windows 上各家在聊天层的显示与交互问题、Mac 是否同样存在。`chat-capture.py` 在 Windows 上走 ConPTY（pywinpty）跑八家
（Cursor 未装），逐帧喂给 Mesa 自己的读屏函数（parseTuiMenu / parseTrustPrompt / extractLiveReply / terminalHasInputBox / detectModelOnScreen）。
结论：读屏实时预览、审批菜单、信任提示、Codex 底栏模型都与 macOS 同形（Claude / Gemini / Kimi / Grok 的 Windows 字形差异另一批已收进 live-reply.ts /
tui-menu.ts）；聊天层的答题键实际按下去七家都放行。**唯一要改的：Windows 上 Grok 把粘贴包里的 LF 丢掉**（多行连成一行，网关收到的也是连着的），
CR 才算换行；八家逐个试 CR，Codex 会把第一行单独发出、CodeBuddy / OpenCode 把字写错位，所以只对 Windows 的 Grok 改写
（`pty_write_submit` 加 `paste_newline`，pty.rs `chat_paste_body`；前端 writeChatMessage 点名），macOS 不动。另记：Gemini 开着全局精确注意力时
hook 同步跑 PowerShell，每个事件约一秒，工具调用的审批菜单约 10 秒才出（Windows 独有，交给 Gemini 那一批）。

### 2026-10-20 · Windows / Mac 两端完善批（用户：盘点后「全部做」）

先盘点两端各自还缺什么（8 月底 Windows 审计的优先级表前 11 项已修，只剩第 6 项一半），用户「全部做」。定下与实测：

一，**流程 run 脚本在 Windows**：人点「运行脚本」本来就走 Git Bash（`script_shell_argv`），盘点时说「点了必错」不准；真正的缺口是
Agent 照简报跑 `render-pdf` 时，命令工具是 PowerShell 的几家（Codex 等）跑不了 bash 写法。步骤 run 条目加 `command_windows`
（PowerShell 写法，编译器经 `cmd /c` 跑并在 cmd 里重定向——日志按原字节落盘、不走 5.1 的 UTF-16；失败用 `cmd /c exit` 收尾，非零退出又
不关交互 shell；本机 TinyTeX 实跑成功 / 失败 / 无 TeX 三种）。TASK.md 只在 Windows、只列简报点名的脚本，给 PowerShell 与 Git Bash
两种写法——macOS 任务书长度不变（`research-usability` 的篇幅上限钉着）。
二，**内置终端 shell 可选**（设置 `terminal_shell`，只列本机找得到的）+ **Windows 跟随 cd**：PowerShell 的 Set-Location 不改进程工作目录，
所以由 shell 每次出提示符写目录记录文件（PowerShell 包 prompt、Git Bash `PROMPT_COMMAND` 跑 `pwd -W`），cmd 读进程 PEB；四种 shell
在 ConPTY 里真起、`cd` 后读回已有测试。前端写 cd 改走 `pty_cd`（cmd 不认单引号、跨盘要 `/d`）。
三，**hooks 原生小程序**：随包的 `mesa_helper` 加 `hook` 模式（只用标准库），Windows 上每次启动注入的 Claude Code / CodeBuddy 找得到它就用它、
同步跑；`e2e_channel` 实跑 Claude（网关 / 官方账号 + 带 `|%^` 的首条消息）与 CodeBuddy 全通过，Stop hook 87–109ms（PowerShell 1241ms）。
没用新 sidecar。同日应统筹会话要求，写全局配置的三家（Gemini / Kimi / Grok）也换上：helper 拷成 `hooks-state/ccode-hook.exe`，命令里程序路径
不加引号、用正斜杠——Gemini 在 PowerShell 里跑 hook 不认双引号开头的命令，这种写法 cmd / PowerShell / bash 三种宿主都认；路径有空格等退回 `.ps1`，
启动时按该用的写法重写（写前备份）。Gemini 实跑（假网关、临时 HOME）hooks 照常记录，整轮 2.8 秒（原先每个事件约 1 秒、屏上挂「Executing Hook」）。
四，**读屏兜底在 ConPTY 下核对**（`chat-capture.py` 加 Windows 分支，`capture-check.ts` 用 Mesa 自己的解析器读逐帧画面）：Claude / Gemini / Kimi /
Grok 的审批菜单与实时预览都认得出，前提是补上 Windows 字形——Claude 正文行首 `●`（Mac 是 `⏺`，原 `CLAUDE_STATUS` 把顶格 `●` 当状态吞掉）、
Grok `>` / `♦` / `○` / 单选 `•`；没有回显也没有行首、屏顶是没缩进的字（启动横幅、排队中的提问）时不再预览（两平台同一条）。
五，**Win11 贴靠布局**：自绘最大化按钮悬停 500ms 替用户按 Win+Z（只在 build ≥ 22000、Mesa 在前台时），系统给前台窗口弹同一个布局菜单。
六，**客户端接力 Windows 事实**（设计稿 §8 第 3 条）：本机 Codex（OpenAI.Codex 26.1013.4894.0）与 Claude（2.42304.2.0）都是 MSIX 包，scheme 注册在
HKCR 下（Codex 没有 shell\open\command，靠应用包激活）；版本改从当前用户应用包仓库的子键名读，不起 PowerShell。打开动作本身仍留给人点。
七，**Cursor CLI 在 Windows 上能装能用**：官方其实有原生安装器（`irm 'https://cursor.com/install?win32=true' | iex`，装到 `%LOCALAPPDATA%\cursor-agent`），
此前「只支持 WSL」的口径作废。`PackagingSpec.install_script_win` 走 PowerShell；启动器 `cursor-agent.cmd` 转手 PowerShell 再起自带 node，
Mesa 照同一挑法直启 `node.exe index.js`。本机已装并核对版本探测；登录与会话目录需要 Cursor 账号，未核。
八，**Codex 无头写盘在 Windows**（定时雷达用）：临时 CODEX_HOME + 假网关实测——没配 `[windows] sandbox` 时 `exec -s workspace-write` 的命令一律
「blocked by policy」；`unelevated` 能跑但 pwsh 7 下命令落在 pwsh 安装目录、相对路径写错地方；`elevated` 要 UAC 初始化，没在测试里起。
能力表按用户配置给提示，不改启动参数（要不要在 Windows 上给 Codex 定时任务放开沙箱是安全取舍，留给用户定——同日已拍板，见下下条）。
九，**其余 Windows 小项**：未压缩 aiff 后端转 wav 再给 WebView2 放；setup / archive 钩子测试三平台同跑（Windows 走 Git Bash）；SmartScreen 写进
README 与说明书；`manuscript_font.py` 两处 Windows 毛病（子进程输出按 GBK 解码崩、fc-list 的 `C:` 盘符让族名全认不出）。
十，**Mac 没有 Homebrew 也能一键装依赖**：Node.js / Python / Quarto 走各家官网 .pkg（查版本索引 → curl → osascript 提权跑 installer，系统密码框，
Mesa 碰不到密码），TeX 由 Quarto 装 TinyTeX。只在 Windows 上编译与单测过解析逻辑，Mac 实机未跑。
十一，**发布**：推翻 v1.3「Intel 包暂缓」——Apple 芯片 runner 交叉编译 `x86_64-apple-darwin`，`verify-release` 加 `darwin-x86_64` 校验；
macOS 签名公证接进 workflow，六个 `APPLE_*` secrets 配齐才启用（缺一个就照旧出未签名包），开通步骤见 docs/release.md。
十二，**子进程不继承 Mesa 的 PWD**（同日另一会话报：`opencode run` 用 `process.env.PWD ?? cwd`，无头 opencode 把文件写进了 src-tauri/src）：
`background_command` 删掉 PWD，PTY 拉起时 PWD 设成工作目录，三平台同口径。
**没做**：应用内更新的国内镜像（当时要先定托管方；同日用户拍板后已接上，见下一条）；CI 里的
「CLI 版本 × 平台」端到端（`e2e_channel` 依赖本机各家 CLI 的首次启动状态，要在 GitHub 上迭代，本地端到端仍是闸门）；
界面点验（清单在 docs/qa/acceptance-2026-10.md）。

### 2026-10-20 · 用户拍板两件：Windows 上 Codex 定时任务确认后开沙箱；应用内更新国内镜像「配齐就启用」

一，**Codex 定时任务的 Windows 沙箱**（上条第八条的取舍）。补测（假网关、git 工作树作工作目录，同定时任务的隔离副本）：
`-c windows.sandbox="unelevated"`（非提权，不要管理员）命令能跑，第一次约 20–30 秒，给工作树里每个文件加一条给 Codex 沙箱身份的
「修改」权限，主仓与 `.git` 不动；但 Codex 0.163 在这种模式下 shell 起在 PowerShell 自己的安装目录（5.1 与 7 都是），相对路径写
被拒、绝对路径正常。用户本机已配的 elevated（提权）命令与相对路径都正常（多一个 CodexSandboxUsers 组的权限；`~/.codex/cap_sid`
记下这次的工作目录）。Codex 没有命令行做 elevated 的初始化（要管理员 UAC），所以 Mesa 能替用户开的只有 unelevated。定下：
用户在定时任务弹层（选了 Codex 时出「了解并开启」）或 **设置 → AI 与 Agent** 看过说明、点确认，设置 `codex_win_sandbox_consent`
（全局一个：权限只动 Mesa 自己建的隔离副本，与哪个任务无关）才生效；生效时定时运行加 `-c windows.sandbox="unelevated"`（只对这次
运行，不改 `config.toml`），任务说明追加「读写文件用绝对路径」一句（`scheduler::codex_win_unelevated_note`）。用户在 Codex 里自己配了
`[windows] sandbox` 时照用户的、不问。没确认 = 现状（提示会被拦、不开）。
二，**更新镜像**：托管 = 公司自有对象存储 + CDN（S3 兼容接口，阿里云 OSS 一类），不用第三方加速域名。应用侧：仓库变量
`UPDATE_MIRROR_BASE` 配了，打包时把 `<镜像>/latest.json` 加到 updater 地址最前、GitHub 第二（Tauri 按顺序试）；没配就只有 GitHub，
源码不写死域名。同步：新 workflow `mirror-release.yml` 在 Release **published** 时触发（草稿阶段不同步），取 `latest.json` 改写下载地址
（`scripts/mirror-latest-json.mjs`，签名原样、缺签名拒绝）、先传包后传清单、读回核对；凭据走 secrets，没配齐跳过并写日志。改写逻辑
对现有已发布的 `latest.json` 干跑过；工作流本身没在真实对象存储上跑过（开通步骤见 docs/release.md）。只对配好后打出的版本生效。

### 2026-10-20 · 没有旁路的家 /clear 后跟到新会话；多 Agent 聊天层核对统筹结论

用户让本会话统筹几个并行核对 Agent CLI 聊天层的会话，补做没人核对的「会话跟随」。Windows 上六家（Gemini / Kimi / Grok / Qwen /
OpenCode / CodeBuddy）在含中文与空格的目录里实跑（假网关、临时家目录），Mesa 解析出的项目路径都与启动目录 same_path 相等、消息都读得出
（Gemini 存的是全小写路径，same_path 在 Windows 不分大小写，照样对上）。**查出三平台共有的缺口**：Gemini / Kimi / Grok 打 `/clear`
都另开新会话文件（三家实测），这三家默认没有旁路报「换了会话」，标签一直盯旧文件，之后的回复聊天层看不到。用户拍板修：
`sessions::claim_session_successor`——已认领的标签，同 agent 同目录出现比当前认领更新、启动前没有、没被任何标签认领过的会话就改认
（取最新）；**同 agent 同目录还有别的标签登记时不猜**（分不清谁开的新对话，宁可不跟也不串）；前端 `linkTick` 在旁路没给会话 id 时
每轮问一次，换过去走 `relinkTo`（「已切到新的会话」）。按会话 id 恢复的标签不登记认领，仍不跟随（已知限制）。
同批分派：Grok 回放丢工具调用（分叉会话修，见上条）、`opencode run` 取 `PWD` 当工作目录（待完善项会话修 process.rs）、Windows 上
cmd 内建 `del` 等不带外壳也算改文件（tool-activity.ts）。

### 2026-10-20 · Grok 回放 / 聊天层带上工具调用：chat_history.jsonl 的 tool_calls 与 tool_result 不再丢

用户问「除了 Codex，其他 Agent CLI 改文件有什么问题、是否只在 Windows」。Windows 上六家真网关实跑同一条「新建→改→删」
（Claude / Qwen / OpenCode / Kimi / Grok 智谱 glm-5.3-flash，Gemini Zeta gemini-4-argon，临时 HOME、无头），按 Mesa 的会话解析
+ tool-activity 渲染核对：五家新建 / 修改走各自的 Write / Edit 类工具、差异正常；删除各家都只有 shell 命令（CLI 没有删除工具，
三平台同）。**Grok 例外**：Mesa 读 Grok 优先用 `chat_history.jsonl`（`parse_grok_history`），只取文字，`assistant.tool_calls`
与 `tool_result` 整个丢掉，回放和聊天层看不到任何工具调用——数据本身完整（Grok 1.0.62：`tool_calls[{id,name,arguments 串}]`，
`tool_result{tool_call_id,content}`），与平台无关。用户拍板修：工具调用解析成 tool_use 块（参数原样、带 call_id），结果并进发起调用的
助手消息并按 call_id 配对；兼容 OpenAI 式 `function` 包一层、参数为对象。`updates.jsonl` 回落解析（`parse_grok`，没有 chat_history 时用）
仍只取文字，未改。同批另两条：Qwen 在 Windows 上用 cmd 内建 `del` 删文件，摘要不算改文件（tool-activity 补 cmd 内建表）；
OpenCode `run` 取目录用 `process.env.PWD ?? cwd`，Mesa 进程带 PWD 时无头运行会跑错目录（另行处理）。

### 2026-10-20 · Codex 模型清单的基础指令换回 Codex 默认原文：模型才会用 apply_patch，聊天层才有差异

用户问「Codex 不显示写入删除的 diff，是读不到还是要完善」，要求先实跑再修。用户今天 5 个 Codex 会话（智谱网关 glm-5.3）里改文件
全是 PowerShell 的 Set-Content / Remove-Item，会话文件与 app-server 都没有改动前后内容；8 月不经 Mesa 清单的会话全走 apply_patch、差异正常。
原因是 Mesa 写的 catalog `base_instructions` = 「You are a coding agent.」，整段替换了 Codex 的系统提示词，模型不知道 apply_patch。
实跑（同网关同模型、隔离 CODEX_HOME，`codex exec`）：一句话版 5 次改文件全走 PowerShell；换 Codex 默认原文后走 apply_patch，
**但 Windows 上只有「整条命令就是一个 bash heredoc」Codex 才接住**（出 FileChange、带差异），PowerShell 的引号串 / here-string / 管道、
heredoc 前后串别的命令都失败，模型先试错几轮。0.163 的 `apply_patch_tool_type` 只认 `freeform`（中转拒收，维持不声明）。定下：
一，catalog 填 Codex 对未登记模型的默认提示词原文（不得换回一句话占位）。**同日追加（用户：做根因第 1 条）**：原文改为
**向本机 Codex 取、按版本缓存**（`<配置根>/catalogs/codex-base-instructions-<版本>.md`，新版本取到后删旧缓存）——Codex 没有导出命令
（`debug models` 只有 GPT 专用条目），做法是一次性 CODEX_HOME 里跑 `codex exec`、渠道密钥变量故意不给：会话首行 session_meta 已带原文，
发请求前报缺变量退出，不联网、实测 0.5–2 秒、每版本一次；取不到才用随包 0.163 原文（`codex_base_instructions.md`，Apache-2.0，
THIRD-PARTY 有条目），本进程内不再重试该版本。Windows 上 codex 退出后约 1.3 秒目录句柄才放，临时目录放后台重试删、下次取前先扫；二，**只在 Windows** 另拼 `codex_windows_patch_note.md`（只用单独一条
bash heredoc 调 apply_patch、不经 PowerShell、报 command not found 就单独重发），实跑 glm-5.3 改文件一次成功，glm-5.3-flash 偶尔仍先
串命令、按提示自行纠正；三，前端 `tool-activity.ts` 认 shell 里的 apply_patch（argv 形式或整条 heredoc，PowerShell 里调的不算——
文件没改），会话回放画成新建 / 编辑 + 差异；四，app-server `fileChange` 的新建 / 删除差异是文件原文，`chat_channel.rs` 补 + / − 再给审批卡。
代价：每次请求输入多约 5 千 token。用 Remove-Item 删文件、用脚本改文件仍只有命令，属正常。实跑时注意：`codex exec` 不关 stdin 会一直等输入；
CODEX_HOME 放在系统临时目录下 Codex 不建 apply_patch 别名，结论会失真。

### 2026-10-20 · 新标签默认随手聊；Windows 上 Codex 在主目录启动先确认；聊天层提交间隔 250ms

用户在 Mesa Dev 里测 Codex 聊天层，报两件事。一，**发出去的话留在终端输入框**：聊天发送是正文、隔 60ms、回车，Codex 把连着到达的字当粘贴，
粘贴后 120ms 内的回车只换行（codex-rs `paste_burst.rs`）；Windows 端到端实测 60ms 复现、150ms 通过，`pty_input::SUBMIT_GAP` 取 250ms（terminal.md 同步）。
二，**Codex 执行任务时 Mesa 直接退出**：新标签默认目录是主目录，用户配置了 Codex Windows 沙箱（`[windows] sandbox = "elevated"`），第一条沙箱命令前
Codex 给工作目录下每一项改访问权限（`~/.codex/cap_sid` 记了 89 个路径，含 Desktop），一路改进 Mesa 源码；tauri dev 把权限变动当源码改动，
杀掉 Mesa 重编译重启，app-server 随任务组一起被收，Codex 目标续跑又触发同一条命令，循环三次（只改权限、不改内容即可复现）。打包版不退出，
但同样会改整个用户文件夹的权限。用户拍板：**新标签没给目录时默认随手聊**（`ensure_scratch_dir`，恢复标签 / 接回会话不动，主目录要人在目录菜单里选）；
**Windows + Codex + 主目录 + 非完全访问启动前弹确认**（`quick-chat.ts codexSandboxCoversHome`），取消时聊天层报具体原因。仓库上 Codex 遗留的
继承权限已用 `icacls /reset /T` 清回（36889 个文件）。开发时测 Codex 不要用包住 Mesa 仓库的目录（主目录、Desktop、仓库本身）。

### 2026-10-20 · 聊天层 Windows 实测反馈：Claude 审批答完即收卡、实时预览滤掉折行提示（两处 Mac 共有）

用户在 Mesa Dev 里按测试提示词逐条点 Claude Code，报三件事，定因后两件是 Mac 共有、Windows 上更显眼，一件与 Mesa 无关：
一，**审批卡先英文后中文**：英文是读屏认出的终端菜单卡；答完后 Claude 不报「已答」，旁路要等那个工具跑完（PostToolUse）才撤，
期间屏上没菜单、注意力仍是「等确认」，冒出中文兜底卡（WebFetch 批准后挂了 14 秒；Windows 上 hooks 后台跑，快命令也多挂约 1 秒）。
定下：**屏上回到这家的输入框、没有菜单 = 已答**（`chat-channel.ts hooksApprovalAnswered`，注意力回 working；旁路报「等批准」时补扫一次屏，
聊天层点了菜单按钮先按已答、下一次扫屏纠正）。只作用于读屏认得出输入框的 hooks 家（Claude Code），CodeBuddy 与能从聊天层答的家不变。
二，**实时预览一直挂着一行英文**：转圈下「⎿  Tip: …」（Claude 2.1.304 的 workflow 提示）长过一行，第二行没有 ⎿、被当成回复；
`live-reply.ts` 加 `wrapSkip`，⎿ 行折下来、比正文缩进深的续行一并跳过。三，**Claude 说「本会话没有写文件 / shell 工具」**：
Claude 自己的会话记录里每次请求都带着 Bash / Read / Write / Edit 等全套工具，Mesa 的「请求批准」档不删工具，Windows 上假网关端到端也照常调用工具；
是 glm-5.3-flash（经智谱网关）只认出 ToolSearch、拿它搜不到内置工具就断定没有，换平台结果一样。不改 Mesa；换模型复测。

### 2026-10-20 · 聊天层 Windows 适配：CLI 绕开 cmd 直启、Claude hooks 在 Windows 后台跑、app-server 随 Mesa 同生共死

用户在 Windows 上要求核对 Mac 上做的聊天层（结构化旁路）是否适配、需要什么完善，并要求**不影响 Mac 端**。把 `chat_channel::e2e`
移植到 Windows（`storage::config_root` 测试接缝 + USERPROFILE / CODEX_HOME + `pty_command` 认 shim），五家真 CLI + 假网关逐家跑。
查出并定下：一，**Agent CLI 的参数不经 cmd 传**——npm 装的 Claude Code / OpenCode 的 .cmd shim 指向原生 exe、CodeBuddy 指向
无扩展名 node 脚本，原先都回落 `cmd /c call`：官方账号的 Claude 带的内联 `--settings`（hooks matcher 含 `|`）让 Claude 直接起不来
（「文件名、目录名或卷标语法不正确」），聊天层随启动带的首条消息多行只剩首行、`%PATH%` 被展开进消息。shim 深化补这两种
（`process::exe_from_cmd_shim` / node shebang），Windows 上官方账号的 hooks 设置另写旁路目录里的 settings.json 传路径。
二，**Windows 上 Claude 的注入 hooks 带 `async: true`**：hook 要起 PowerShell，实测每次 0.9–1.2 秒，同步挂着每个工具调用前后各卡一秒；
后台跑会乱序，另挂 PermissionRequest 拿审批内容，`Tracker::async_hooks` 按身份对账（同步模式规则不动）。CodeBuddy 未核实 async，仍同步。
原生小程序代替 PowerShell（再快一个数量级、可保持同步）要加 Windows 专属 sidecar，未做，列为后续。三，**共用 hook 脚本**只删回车换行
（原先折叠 `\s+` 吃掉审批卡命令 / 差异的缩进）、写日志撞车重试（12 并发实测丢 1 条，丢的若是 Stop 聊天层会一直「在回复」）。
四，**Codex app-server 挂进 Windows 任务组**（`BackgroundCommand::spawn_tied_to_app`，句柄关即全杀），Mesa 崩溃 / 被强杀不留占端口、
占会话写锁的孤儿（实测强杀后 0 残留）；收旁路先杀后删目录。五，审批卡与「已工作」摘要认 PowerShell 外壳（`unwrapPowerShell`）和
常见 cmdlet，别名只在确认是 PowerShell 时认。全部改动按平台门控或对 Mac 输入恒等（bash/zsh 命令、POSIX 路径输出不变）。
未验：Mesa Dev 窗口里逐家点一遍；Windows 上读屏兜底（审批菜单 / 实时预览，Claude / Gemini / Kimi / Grok）在 ConPTY 下的形态。

### 2026-10-20 · Gemini 版本探测不再往用户 ~/.gemini 里留 projects.json.*.tmp

新用户沙盒里发现 `~/.gemini` 十几分钟积了 28 个 `projects.json.<uuid>.tmp`。定因（本机 gemini 0.64 复现 + 读源码
`ProjectRegistry.save`）：`projects.json` 不存在时 CLI 每次启动都异步写 tmp 再改名，`gemini --version` 打完版本就退出，
改名没做成；已有 projects.json 时不写。Mesa 的连接检测（2 分钟缓存过期就重探）、更新检查、启动预检都跑 `--version`，
在没交互跑过 Gemini 的新装机器上每次留两个。定下：一，**无头探测不得在用户的 CLI 目录里留东西**——Gemini 的探测
带 `GEMINI_CLI_HOME` 指到 Mesa 自己的临时目录并预放一份 projects.json（`agents::quiet_cli_probe`，版本探测与启动预检
共用；实测这样零 tmp），交互启动不动。二，已经留在用户 ~/.gemini 里的 tmp 不替用户删（CLI 目录只读口径），矩阵与
CHANGELOG 写明成因，可放心删；交互跑一次 Gemini 后也不再增加。三，问题在上游（退出前没等异步写完），Mesa 侧只做绕开。

### 2026-10-20 · 新用户上手引导：欢迎页 + 侧栏进度行 + 清单浮层 + 连接页引导条 + 「下一步」提示

用户要求做新用户初次使用引导（连接页装 Agent、可能要配代理、新建网关、保存后加连接、新对话、提醒对话改名、建项目），形式交由我定。
定下：一，**形式**：新装第一次打开弹一次欢迎页（七步一览，主按钮直接去做第一个没做的步骤）；之后由侧栏系统段上方的「上手引导」行
（进度环 + 「下一步：…」）承载，点开是贴侧栏向右展开的清单浮层（当前步自动展开，写做法 + 能直接点的按钮）；连接页页头下方有当前这一步
在本页怎么做的引导条（装 Agent / 网关 / 连接 / 第一段对话四步）；每做完一步右下角弹「结果 + 下一步」提示，带那一步的按钮。**不做聚光灯
遮罩式导览**：步骤散在好几页、装 Agent 要等几分钟，遮罩一离开预设路线就失效。二，**完成状态由真实数据现算**（装没装 Agent、网关数、
连接数、非内部对话数、已添加项目数），不存「做到第几步」——可跳着做、在别处做完自动打勾、删掉变回没做；只有「切到终端看看」「认识对话标题」与「用官方
账号跳过网关」没有数据可推，靠确认。持久化只存判定结果 / 欢迎页看过 / 三个确认（localStorage `ccode.onboarding`）。
三，**谁会看到**：首屏数据到齐后判定一次——已有连接的老用户直接收起（不弹、不占侧栏），其余当新用户；判定结果写死，之后不按数据回头改。
帮助菜单与 ⌘K「上手引导」随时可再打开（收起过的恢复）。四，**第一段对话出现那一刻先提示「可以切到终端看」**（同日用户追加：聊天和终端是同一段对话的两种画面，提示里一键切过去；
运行页真切过一次终端——标签栏切换钮或 `/terminal`——即自动确认，经 `store.ackOnboarding` / `surfaceSwitchReq`），**接着是对话改名提醒**：提示讲清自动起名（临时标题 →
「月日|类型|主题」、会用少量 token）和手动改名入口（对话页右键「编辑标题与标签」、项目对话页签铅笔），点「知道了」才算这一步完成。
五，**顺带修路上的坑**：网关库头部（标题、关闭、错误 / 结果提示）改为吸顶——原先提示在长表单顶上，点最底下的「保存网关」看不见；新建保存
后「Agent 配置」滚进视野；改已有网关保存补右下角「已保存」。「＋ 添加连接」打开时，有还没连接在用的网关就默认「选用已有网关」并选中它
（取最后建的），Agent 默认挑已装好、该网关填了它协议槽的那家（`gateway-option.ts addConnectionDefaults`），对上「网关库建好 → 关掉 → 添加连接」
这条路。六，toast 加能力：带动作按钮、常驻（sticky）、同 key 顶替（`toast.ts`），引导的「下一步」只留最新一条，收起引导即撤。
实现：`src/onboarding.ts`（步骤表 / 判定 / 文案，tests/onboarding.test.ts）+ `src/components/OnboardingGuide.tsx`。界面手感未在 Mesa Dev 实机点验。

### 2026-10-20 · Mac 上 Gemini 标签自动档改走 WebGL：半格方块留白在 DOM 渲染器下断成细线加缝

用户截图问 Gemini 终端为什么显示成这样（每个对话框上下各一条灰线、中间隔着缝），选了「Gemini 标签自动用流畅渲染」。定因：gemini 0.64
用半格方块 ▄ / ▀ 给消息框、输入框做上下留白；Mac 自动档走 DOM 渲染器，按字体画这两个字，行高 1.2 下盖不满一行。同一 xterm 内核在
无界面浏览器对比实测：DOM 上下各一道缝，WebGL（自绘方块字符）一整块。定下：一，「终端渲染」自动档在 Mac 上对 Gemini 标签例外走
WebGL（`src/terminal-renderer.ts` 名单，代价是这类标签文字略软），其余 agent 与 shell 照旧清晰档；用户显式选「清晰」「流畅」不被覆盖。
二，同一标签换 agent 重开时按实际 agent 加载或卸下 WebGL（卸下后重新挂 DOM 滚动按行挪位）。三，没选「DOM 下把方块字符拉满整行」——
要改渲染层，工作量和风险大。同次排查：截图里的「light terminal background」警告与框色一深一浅，是 Gemini 运行中先后问到浅色和深色两个
终端底色（启动时 Mesa 终端回答的是当时主题的底色），与渲染器无关，重开标签即可。

### 2026-10-21 · 聊天层阅读体验四项可调：字号 / 字体 / 行内代码强调色 / 滚动条淡出（用户拍板「都做、合适优化、强调色放设置里可调」）

- 四项都是白名单字符串（settings.rs `KNOWN_CHAT_*` ↔ chat-style.ts 逐表镜像，测试钉住），设置 → 外观；预览框用真 `.md-chat` 样式，改了当场变。
- **默认值**：字号 normal / 字体 system / 滚动条 auto 都等于「不写变量」，没调过的人字号字体与改版前一致；强调色默认 warm（用户要求加强调色），off 回灰白。
- 强调色只染行内代码（字色 + 同色 14% 薄底），深浅主题各一套；围栏代码块、终端不动。链接在 `.md-chat` 里加细下划线（不单靠蓝色）。
- 滚动条「淡出」纯 CSS（`:hover` + ChatSurface 滚动期间打的 `data-scrolling`，停 0.9s 摘），轨道 10px、拇指透明描边内缩成细条；只作用于聊天滚动区 `.ccode-chat-scroll`，全局 6px 滚动条不变。
- 不做：聊天层以外（笔记阅读 `.md-body`、终端）不跟随；不提供自定义 hex 颜色与任意字体名（挡位 + 预设，同 chrome_opacity 理由：每一档都能比出可读性）。

### 2026-10-20 · 上下文圆环点开是上下文浮层：分类取 CLI 自己的 /context，横条按分类上色

用户给 Claude 客户端的「Context window」面板截图，问用量显示能不能做成这样，随后「按推荐的来」。定下：一，点圆环弹浮层（悬停仍是一句话）：
已用 / 窗口、分类横条加自动压缩竖线、分类列表、离自动压缩还有多少、「压缩上下文」（斜杠面板 Mesa 组同一个动作）。
二，分类只取 CLI 自己的 `/context`，Mesa 用标签同一套启动参数在后台跑一次（`context_breakdown.rs`）：只有 Claude Code
（`-p "/context" --resume <id> --no-session-persistence`，关 hooks）与 Qwen Code（`-p "/context" --resume <id>`）能无头跑，实测对话文件
一字节不变、不调用模型；CodeBuddy 无头模式把 `/context` 当普通提问发给模型，其余家没有这类命令——只显示总量，Mesa 不自己估分类。
三，配色：起初按推荐守「颜色只表达风险」做三段灰，用户看过后同日改要每类一个颜色——对话 / MCP 工具 / 内置工具 / 系统提示四大类
各一色（dataviz 参考调色板前四槽，深浅主题各一套，按横条相邻顺序在 Mesa 深色浮层底与浅色白底上用校验器验过色盲区分），小类同灰，
颜色跟着分类固定、不按大小排；快满只让标题数字变橙。这是「颜色只表达风险」在数据图上的有意例外。
四，点开才读、同一轮（用量不变）缓存，数字标「估算」。

### 2026-10-20 · 智谱预设按计费方式拆两条：套餐 OpenAI 槽走 /api/coding/paas/v4

用户问对话里启动 Grok 为什么报「Retry failed: 余额不足或无可用资源包，请充值」，同一网关在别的 agent 能用。实测：同一把 key
打 `open.bigmodel.cn/api/paas/v4/chat/completions` 回 `1113 余额不足`，打 `/api/coding/paas/v4` 正常；`/api/anthropic`、`/api/v1`
（Responses）两种计费都通——按量端点不抵扣 Coding Plan 套餐，所以走 OpenAI 槽的 Grok / Qwen / OpenCode / Kimi 挂、Claude / Codex 不挂。
定下：一，原「智谱 GLM」预设拆为「智谱 GLM Coding Plan（套餐）」（OpenAI 槽 coding 端点）与「智谱 GLM（按量付费）」（paas/v4），
Anthropic / Responses 槽两条相同。二，两址 `/models` 都 200，探测和拉目录分不出来，只在地址上提示：网关库与添加连接表单对智谱
（含 `api.z.ai`）`/api/paas/v4` 出黄色提示。三，不自动改用户已存的地址（Mesa 不知道用户买没买套餐）；本机这条网关按用户情况手工改过。

### 2026-10-20 · 聊天层结构化旁路：TUI 照跑，逐家接 CLI 自带的结构化事件；精确注意力五家改为启动时自动带

用户问聊天层（CLI 的解析渲染层）有没有可借鉴的开源项目，要求「只做正确借鉴」出方案，随后「按推荐的来，一次性做完」，并追问
「默认带上每次注入的 hooks 都可以做吗，是不是设置页不要开关了」。方案与实施记录：`docs/design-chat-structured-channels.md`。定下：
一，**运行方式不变**（PTY + TUI、终端是事实来源、两层共用一个进程）；聊天层取数优先级 = CLI 自带结构化旁路 > 会话文件 > 读屏，
旁路起不来照旧启动、功能不减。借 Qwen Dual Output（「终端 + 聊天双界面」本就是它的首要用例）、happy 的 SessionStart 注入与幂等回合、
vibe-kanban 的工具状态与 shell 命令再分类、ACP 的工具 kind / status / diff / plan 模型；**不借**切界面就重启进程、拦截 CLI fetch、
交互对话改走无头或 ACP、免确认时自动选第一项、阻塞式 hook、AGPL 项目实现。
二，**逐家旁路**（chat_channel.rs）：Claude Code / CodeBuddy 用 `--settings` 带 hooks（与用户 hooks 合并）；Qwen 用 Dual Output；
OpenCode 用 TUI 自带服务（每标签随机端口 + 口令）；Codex 用私有 app-server（本机 WebSocket + 能力令牌，TUI `--remote` 连上去，Mesa 作为
第二个客户端；恢复时权限参数改成服务配置）。hook 一律不阻塞、不替用户回答；审批只在用户点按钮后经 CLI 官方通道送回（Qwen / OpenCode /
Codex），其余照旧按菜单原文写按键，卡上补命令原文 / 差异。hook 命令记标签号（PTY 注入 `CCODE_TAB_ID`），按标签认会话、跟随 `/clear`。
三，**设置页开关**：逐家实测后不能全撤——Gemini（系统设置文件须属 root）、Kimi（无指定配置的入口）、Grok（覆盖层不收 hooks）只能写
全局配置，保留开关；其余五家不再给开关，启动时收回以前写进全局配置的 Mesa 条目（写前备份）。用户 `~/.codex/hooks.json` 的收回在开发中
被 Mesa Dev 热重启先于干跑执行，事后核对备份只含 Mesa 的三条。四，消息与工具调用带来源 id（`ChatMessageDto.id` / `BlockDto.callId`），
前端以 id 当身份并按 id 配对调用与结果；没另起增量补丁协议（一条消息常跨多行，按偏移增量解析会切坏）。五，过程里加计划卡、只读命令
并进「查阅」、在跑的一步标「进行中…」。细则：`docs/conventions/terminal.md`「聊天层结构化旁路」、safety.md 同名条、matrix §14。

### 2026-10-19 · 自拼版本段的槽位地址归一：gemini / claude-code 物化时剥掉末尾 `/v1` 一类版本段

用户报告：gemini 绑定（中转 `ent.zetatechs.com`、模型 `gemini-4-argon`）一开口就报 `Model "gemini-4-argon" was not found or is invalid`。
探针实测定因：gemini CLI 0.64 对 `GOOGLE_GEMINI_BASE_URL` **无条件**追加 `/v1beta/models/<模型>:streamGenerateContent`——槽位里填的
OpenAI 风格 `/v1` 地址会拼出 `/v1/v1beta/…`，中转 404，CLI 只报「模型不存在」；同日实测 Claude Code 对 `ANTHROPIC_BASE_URL` 同病
（`/v1` → `POST /v1/v1/messages?beta=true`）。用户把 `/v1` 地址填进这两槽是常态：网关保存把主地址折进全部五个槽，同址网关必然如此。
定下：`gateway_store::materialize` 对 **gemini / claude-code** 绑定剥掉槽位末尾版本段（`models::strip_trailing_version_segment`，
复用 `ends_with_version_segment` 判据），启动注入、`--settings` 覆盖层、设为全局（`~/.gemini/.env` 的 `GOOGLE_GEMINI_BASE_URL`）全走
materialize 单一漏斗；gemini 拉目录候选链（`models::model_list_candidates` 抽成纯函数）同口径先剥再拼 `/v1beta/models` → `/models`，
与 CLI 真实请求对齐。**只收已实证的两家**：codebuddy、qwen / kimi 的 anthropic 协议通道未实证自拼行为，不剥（避免未实证就注）；
openai 系（codex / grok / opencode / qwen / kimi 的 openai 协议）`/v1` 是约定一部分，原样保留。槽位存储不动（slots 是唯一真相，
anthropic / openai 槽合法带 `/v1`），归一只发生在物化出口。端到端复验：根地址 + 真密钥 gemini 0.64 正常回话。细则进
`docs/conventions/profiles.md` §2 归一段；matrix 两个注入行同步；user-guide §9.2 常见坑改口。

### 2026-10-19 · 连接行「在终端使用」换成「新对话」：点哪条连接用哪条，发一句话验证可用

用户：连接页的「在终端使用」统一换成跳到新对话页，这样能快速检查配置的连接是否可用。原入口新开终端标签（有上次目录就直接启动），
在聊天层成为默认面之后既不是人们验证连接的地方、也不落在「新对话」那一页。定下：①入口换成对话图标（`NAV_ICONS.quickChat`），
落点与侧栏「新对话」相同——聊天面、文件夹「随手聊」、发第一句才启动；②**点哪条连接用哪条**（`chatChoiceForProfile`），模型取该连接名单第一个，
不看「上次快速开聊记住的」那套默认，所以输入框里写着的就是点的那条；③**不预先挡不可用的连接**（缺端点 / 缺密钥 / 已停用都照样打开），
问题由输入框和启动提示如实说出，不在入口处替人拒绝；④**已有还没说过话的空白随手聊标签时复用它，但把输入框改成这条连接**
（`PendingTerminal.reseedBlank`，复用 `adoptExisting` 的重新预选）——快速开聊复用空白标签时刻意不改人已换过的选择，连接页点名要连接则必须改，
否则会落在选着别的连接的标签上、检查白做；⑤旧入口的「有上次目录就直接启动」不保留（验证连接不需要进某个项目目录）。
「外部终端」按钮不动。

### 2026-10-19 · 网关库「解绑并删除」

用户提：删网关时被「请先解绑」拦住，要去每个连接里逐条解绑，能否直接提供「解绑并删除」。采纳，但保留 profiles §9 的底线：后端 `delete_gateway` 仍拒绝有绑定的网关，不做后端级联；前端在网关库确认弹窗里列出连接与影响面（定时任务不置空、项目/目标引用清理，文案与连接页解绑共用 `unbind-impact.ts`），确认后逐条 `delete_profile` 再删网关，与手动解绑同一清理口径。非原子，中途失败刷新并如实提示。深浅同日另改：深色应用图标描边由 14% 加亮（深色底板在深紫程序坞上轮廓缩进，浅色因 90% 白描边无此问题，字形大小不是原因）。

### 2026-10-19 · 删连接页「注册到 / 移除 Codex 客户端注册」，渠道补写只走客户端接力

用户问连接页的注册入口还要不要：对话与项目在客户端打开已不依赖它。核对后定下：①项目级打开不涉及 Mesa 连接，Claude 桌面版用自己的账号，
二者本就与注册无关；②Codex 里用 Mesa 连接开的对话仍需要 `config.toml` 有渠道定义块，但由「在 Codex 客户端打开」弹层的「写入并打开」
当场补写（`register_codex_client_provider_named`），不再需要手动步骤；③应用未发版，没有存量注册记录（本机 config.toml 只有 `custom`），
按「未发布不养闲机器」把「注册 / 移除注册」两个菜单项连同 `codex_register_client_provider` / `codex_unregister_client_provider` /
`codex_client_registered_profiles` 三条命令、`patch_codex_config_unregister`、`codex_default_is` 及其测试一并删除；④撤销改走连接页
Codex 组头「撤销上次写入」（补写与「设为全局」共用备份批次，只能回到最近一次写入前，写过几次要撤几次），弹层与文档照此措辞。
会话包导入弹窗里的「注册到 Codex 客户端」勾选是另一条路径，保留。

### 2026-10-19 · 会话瘦身：撞网关 413「Request body too large」时原地去掉较早的截图

用户一条做宣传视频的 Claude 会话卡死，网关报 `status_code=413 Request body too large`。实查会话文件：请求体约 33 MB，其中 65 张
base64 截图占 32.7 MB（每张约 0.5 MB），文字不到 1 MB。**根因**：Claude Code 每次提问把整段历史连图重发，上限按**字节**算（官方 API
单请求 32 MB），token 还只用了约 77.5 万 / 1M 窗口，自动压缩不触发；撞限后 `/compact` 自己也要带同样的请求体，同样 413。
**413 不会写进会话文件**（文件里只有「Request timed out」的 api_error 行），所以检测只能靠估算请求体大小，不能靠错误文字。
用户拍板「检测 413 并一键瘦身续接」，Mesa 此前没有同类功能（最近的「提炼接力」是 AI 蒸馏成新会话，会丢细节、不检测）。规则：
一，**原地瘦身而不是另存副本**——副本是新会话，每行 sessionId 要改（Mesa 取第一行 sessionId，不改会与原会话撞 id），用量页按每条
assistant 行累计，副本还会把整段历史再算一遍；原地改这两个问题都没有。二，**只换较早的、留最近 6 张**（`DEFAULT_KEEP`）：被换的媒体块
（`image` / `document`，base64）换成一行文字占位，没动的行逐字节原样，同一张图在 `toolUseResult.file.base64` 里的界面副本一并去掉；
最近一次压缩边界之前的消息不会再发给模型，不算也不动（边界格式取自公开行为，本机无压缩样本，未实测）。三，**防护**：写前完整备份到
`<配置目录>/ccode/backups/session-slim/`（同会话留最近 3 份）、最近一分钟还有写入就拒绝（与列表「进行中」同口径）、写完前复核源文件
长度与 mtime 没变、tmp + rename 原子替换并保持原 mtime（列表顺序与用量标记不变）、路径必须在 `~/.claude/projects` 内。四，**入口**：会话回放里
估算请求体 ≥ 20 MB 出提示条（≥ 30 MB 为红色）、「⋯」菜单有「瘦身会话…」；弹层给「只瘦身」与「瘦身并在终端继续」；Mesa 终端标签里正开着这条会话时
拒绝（进程内存里还是旧历史）。五，**已在客户端里开着的会话**要在客户端归档再恢复一次才读到新记录——Mesa 管不到别家进程，弹层如实写明。
**真实数据干跑（2026-10-19）**：用户那条 68 MB / 65 图会话的副本，2.2 秒、请求体 34.1 → 5.2 MB，所有行仍是合法 JSON，与此前被 Claude
成功续上的手工瘦身版逐行比对零语义差异。仅支持 Claude Code；其余家的会话格式不同，没有同类问题证据前不做。

### 2026-10-18 · 客户端接力：预检再发深链；对话级只有 Codex / Claude，其余不显示按钮

用户：Mesa 的对话和项目能在 Codex 客户端打开但常出错、配置绕，问九家是否都能在各自客户端无缝打开。逐家查源码后结论是**不能**，
按能力分档：对话级（精确打开某条）仅 Codex（`codex://threads/<id>`）与 Claude 桌面版（`claude://resume?session=<uuid>`，
Claude.app 2.42 源码里是「把 CLI 会话导入桌面版 Code 标签」）；项目级另有 Kimi（`kimi-code://open?root=&new=1`）、OpenCode 桌面版
（`opencode://open-project?directory=`，本机未装待实测），本期未做；Qwen / CodeBuddy 要起本机 Web 服务，Gemini / Cursor / Grok
没有可接的客户端（Antigravity 不读 Gemini CLI 会话、Cursor IDE 与 cursor-agent 存储分离、本机 Grok Bot.app 不是 Grok Build 的客户端），
这几家不显示按钮。依据与来源见 matrix §13。

定下的规则：①**客户端那边的失败 Mesa 看不见**（`open_url` 只要有处理程序就算成功，Model provider not found / 请先登录都是客户端自己弹），
所以判断全在发深链**之前**——`client_open_plan` 只读预检，`client_open_launch` 每次现算不信前端回传的计划，修复只能选预检候选里的连接；
②预检的结论只分 ok / note / warn / fix / block，**读不到的不假装知道**（读不到客户端库就不报「对话不在」，不读客户端登录态）；
③按钮文案如实写层级，项目级写「打开项目」，不冒充能定位对话；没装客户端就不显示；④修复就地完成：Codex 缺 provider 定义块时
弹层里「写入并打开」（沿用 `register_codex_client_provider_named` 的备份/原子写/回滚），连接页「注册到客户端」降为提前写与撤销入口；
⑤Claude 桌面版继续时用它自己的账号，不走 Mesa 里选的网关——预检给一条提示，不拦；⑥对话在 Mesa 终端里运行时警告两边同写；
⑦会话 id 与写进 TOML 的块名在后端校验（id 只放行字母数字连字符、块名只放行 `ccode` / `ccode-…`）；Codex 查客户端注册表取版本号最大的
`state_<N>.sqlite`，**不用 rollout 文件在不在判断**（本机 1395 条活跃对话的原文已压成 .zst）。

实现：`agent_specs.rs` 新增 `ClientSpec` / `ChannelPolicy`（一个 agent 可挂多个客户端）；`client_open.rs`（探测 + 纯函数 `build_plan` + 三条命令）；
前端 `client-open.ts` 纯逻辑 + `ClientOpenDialog.tsx`（`useClientOpen` 钩子 + 确认层），对话页底栏 / 右键菜单与工作台三处入口共用；
删除 `codex-client.ts`（深链拼接移到后端，单测随迁）。**设计稿 §P2 的 VS Code 扩展作第二客户端没做**：它的 `vscode://anthropic.claude-code/open?session=`
落在最前面的 VS Code 窗口里，按该窗口工作目录去 `--resume`，窗口目录与对话项目不同就找不到，Mesa 控制不了落哪个窗口。
待实测（需动用户真实数据）：`claude://resume` 导入一条走第三方网关的会话后桌面版的行为、导入是接管还是另起一份；Windows 上两家 scheme 的注册表探测。
设计稿 `docs/design-client-handoff.md`。

### 2026-10-18 · 快速开聊＝新对话，不弹窗；运行页「+」跟当前标签的目录

用户问快速开聊和运行页有什么区别、该怎么设计（两个入口开的是同一种标签，只差默认值；再点快速开聊会切回聊过的旧对话；
弹层三行和输入框里的选择重复）。用户拍板全按以下做：一，**快速开聊直达空白对话，弹层去掉**——侧栏、⌘K、工作台页头、导航岛同一条路，
选择全在输入框里（Agent · 连接 · 模型 · 思考、权限、文件夹默认随手聊），默认取上次快速开聊发第一句时的选择（不记文件夹和权限），
记住的连接失效就换同家另一条 / 上次启动的 / 装了的第一家，输入框里写着是哪条（取代 2026-09-06「直达只接受记住的那条，失效退回弹层」与
v3.171 ②「每次都先问我」）。二，**再点只复用还没说过话的随手聊标签**，聊过的开新的；每个标签自带 `quickchat:<uuid>` 复用键——
后端按复用键认 Run，共用一个键会让第二个标签接到第一个的 Run 上。三，仍是发第一句才启动（2026-10-17 用户选定不变）；终端那一面写一句
「在聊天里发出第一句时自动运行」，主按钮改「现在运行」（修订 v3.213「空态卡无说明小字」）。四，原弹层下半「继续上次」挪进聊天空态：
文件夹是随手聊时列最近 5 条，点一条接着聊并收掉空白标签（2026-10-17「输入框下面不列旧对话」对随手聊开例外）。五，**运行页「+」＝在当前项目里
再开一个 Agent**：目录跟当前标签走（原先一律主目录），当前标签在主目录或 Mesa 隔离目录（工作副本 / 工作树 / 定时隔离树）时仍开在主目录。
同日追加（用户拍板）：界面名「快速开聊」改为 **「新对话」**——按钮做的就是开一段新对话，和侧栏「对话」页成对，「开聊」偏口语。与项目里的「＋新对话」、
`/new` 同名同义、落点不同；默认文件夹与标签标题仍叫「随手聊」（那是地方，不是动作）。⌘K 保留旧搜索词，内部标识（`quick-chat`、`quickchat:`）不改。

### 2026-10-18 · 「正在回复」按确定的收尾标记熄灭；Codex 底栏模型只从屏上读

用户截图两处（快速开聊用 Codex 说一句「你好」）：一，回答早已显示，聊天层仍「正在回复 20 秒」。会话文件里 Codex 写了 `task_complete`，
本机又开着 Codex 的精确注意力、Stop 钩子也到了，但两处都映射成普通 `done`，前端仍要等 PTY 静下来 8 秒才收尾——内嵌终端里有重绘就一直等。
2026-10-17 只给 Claude 的 `turn_duration` 开了「确定收尾」（`settled`）。定：凡是写了回合级收尾标记的都判 `settled`——Codex `task_complete` /
`turn_aborted`、Kimi `turn.ended`、Cursor `turn_ended`、hooks 的 `Stop` / `AfterAgent`；没有这类标记的四家（Gemini / Qwen / CodeBuddy / Grok）
维持原口径。二，模型芯片显示「[14;5H好」：Codex 底栏「模型 档位 · 目录」原先从输出流里认，而 Codex 差量重绘、只重画变了的格子，
档位前面是输入框回显的光标定位和字。定：整行底栏只从 xterm 画好的可视区读（自下往上第一行），读回的名字须像模型名；拼帧尾巴不从转义序列中间开始。

### 2026-10-18 · 对话里的过程按「轮」收起，一步一行

用户截图对比别家软件：Mesa 聊天层的过程显示「太粗糙」——折叠条「过程 · 思考与 N 次工具调用」点开是斜体英文思考、原样 JSON 参数、
原样工具结果。定下：一，**以轮为单位**——用户一句话之后助手的思考、工具调用、中途说明收在一行「已工作 X 分 Y 秒」下（后跟「改了 N 个文件 ·
运行 N 条命令」、有失败加「N 步没成功」），过程之后的正文是回答、露在外面；默认收起。二，**展开是动作行，不是数据**——「编辑 文件名 目录 +2 −2」
「运行 说明 命令」「查阅 · 读了 3 个文件，搜索 2 次」「思考 · 8 秒」，点一行才出细节（差异 / 命令与输出 / 思考正文）；九家工具名按名字归类、
按常见参数键取对象（tool-activity.ts），认不出的照「调用 工具名」。三，**进行中的一轮不收起、不切回答**（聊天层传 working；最后一个调用没回结果
也算），做完自动收起——否则说到一半的正文会被当成回答、过程被收起，再出一个工具又弹开。四，失败不再拆成独立消息（取代 2026-10-17
「失败 / 权限确认 / 中断不并入」），改在行尾标「失败 / 被拒绝 / 已中断」并进收起摘要，免得一轮被切成几段。聊天层、对话页回放、项目对话预览
同一套；聊天层末尾「正在回复 · 秒数」只在生成中出现，与「已工作」不重复。细则 design-system.md「对话页三栏」条。

### 2026-10-18 · 沉浸阅读补齐九项：查找/目录、高亮批注记进笔记、笔记与 PDF 互跳、AI 起草、阅读会话收窄权限

用户看完沉浸阅读的待完善清单说「全部都做」。此前（v3.96 同日拍板）阅读区「不做扩展性功能，只做场景必需」；这九项是用户点名的
读文献刚需，按场景必需处理。定下：一，**标注不另建存储**——高亮与批注一行一条记进当前笔记的「## 标注」小节
（`- p.3 「摘句」 —— 批注`），PDF 上按摘句重定位画回，不存坐标、不进 localStorage：随笔记走 git、跨机器在、精读 Agent 读得到；
格式在 reader-note.ts ↔ reader.rs 双端镜像，lit-notes 技能与精读步合同把「标注」与「译段」「我的想法」并列原样保留。
二，**查找、标注、跳转一闪共用一套页文本口径**（pdf-search.ts）：页级计数与页内高亮按同一规则组装，第 k 处在两边是同一处。
三，笔记里的页码/图表编号可点跳 PDF（图表找行首图注），PDF 高亮可回到笔记那一行。四，八小节全空时笔记栏给「让 AI 起草」，
直发给右栏阅读会话。五，**阅读会话固定「请求批准」**（本机设完全访问也收窄），Claude Code 额外预放行 `notes/` 下的编辑。
六，阅读区里的状态栏不出 Commit & Push；顶栏题名从题录找真实题名（雷达下载的截断文件名也认）；悬浮译文卡只在 PDF 栏里展开；
笔记栏标题字号收一档。同日追加（用户问「最右边的 agent 栏能否把聊天层切换加上」）：右栏可切「聊天 / 终端」，
与终端页同一份标签 surface，缺省聊天层、选择跨次记住；这修订了 2026-08-18「右栏改为真实终端」——终端画面仍在，
只是不再是唯一形态。焦点在右栏时 Esc 一律归右栏（聊天输入框里误按 Esc 会连会话一起关掉）。用户随后截图两处问题：
简报字躺在 Claude Code 输入行里没发出去、聊天层却一直「正在回复」——根因是直接发送把正文和回车一次写进 PTY，被当成粘贴；
定下「直接发送一律走标签 sendMessage（pty_write_submit）」；用户复测仍「终端没发、聊天层显示已发出」，假网关 PTY 复现出第二个根因：
简报在进程刚拉起、还没进入读键状态时就写了进去——定下「拉起后的第一次发送先等 CLI 画出界面再安静 400ms」。窄栏里状态栏与输入框左下角叠字，改为按宽度收段、截断。
细则 terminal.md「沉浸阅读区」。

### 2026-10-18 · 换模型不写 CLI 全局配置；「等你确认」不再依赖 hooks

用户追问两件没做的事。一，在 Mesa 里切 Claude 的模型 / 思考档会改掉终端里 `claude` 的默认值。逐家实测发现不止 Claude：Codex（选择器，
而且列的是官方模型）、Grok 的 /model，Qwen、Kimi 的 /effort 都会写回各自的全局配置——Mesa 替用户敲的命令等于替用户改了 CLI 配置，
和「CLI 配置目录只读」相冲。定：这几样改成停下 AI、带新启动参数接回原对话（与换权限同一条路，`switch-strategy.ts` 记实测表），
代价是等几秒、接回时重读对话；启动时注不进思考档的组合退回命令并写明会存成默认；Gemini /model set、Grok /effort 不写配置，照旧中途切。
二，终端里等你确认时 Mesa 不提醒。收件箱「待确认」、标签黄点、系统通知早就有，缺的是信号——只认 hooks 精确注意力（逐家手动开）。
第三期已经能读屏认出七家的审批菜单，现在读屏认出的菜单（审批 / 信任 / 切换确认）直接算 confirm，七家不用装 hooks（OpenCode / Cursor 的审批菜单未核实），下游全部
沿用不新造通道；对话页与项目对话页签把「进行中」绿点换成「等你确认」黄点。hooks 保留：更准，且认得出 Mesa 之外终端里的对话。

### 2026-10-18 · 终端层与聊天层同步；聊天两张弹层收小、往下开

用户看了终端层问「需要同步加上什么」「本次是干嘛的」，定下「全部都做」。一，终端启动栏补「思考」「权限」两格，与聊天输入框
写同一份标签级选择——原先聊天里选的「完全访问」终端点运行照样生效，界面上却看不见，这是两层不一致里最危险的一处。
二，「本次」按钮删掉：它和左边那行身份文字说的是同一件事，而且卡里第一句「这次进程不会改，要换先停止」已经不对（模型 / 思考
运行中可切、权限可重开接回、连接可换了接着聊）。现在点身份文字打开「这次启动」卡，五样信息列全，换权限、换连接直接在卡里做，
复用聊天层与连接出错提示的同一套动作。三，⋯ 补「对话操作」，与斜杠面板 Mesa 组同源。四，底栏补上下文用量圆环。
不同步的：确认卡、实时预览、消息操作、排队、@ 引用——终端里 CLI 自己的界面就承担这些。同日用户还嫌聊天的权限菜单与模型菜单
「有点大」「应该在下面弹出」、权限菜单的「了解更多」去掉：两张弹层收到 19rem、行距字号收一档；方向按 `popover-side.ts`
——下面放得下（开聊前输入框居中）就往下开，贴底时只能往上。

### 2026-10-18 · 聊天层第三期：九家逐家抓屏，审批按原文给按钮、实时预览扩到六家

按设计稿用假 API + PTY 逐家跑「慢慢流出 10 行 / 回一个跑命令的工具调用 / 切换命令」三幕（`scripts/e2e-model-routing/chat-capture.py`），
结论见 agent-integration-matrix「聊天层第三期逐家抓屏」与设计稿 §7。定下：一，**工具审批在聊天层按菜单原文给按钮**——七家审批都是
带序号的菜单，方向键 + 回车都能选，但原先的「批准 / 拒绝」按钮写的是 y / n，Claude 2.1.292 按 y 根本没反应；现在这一轮没结束前一直
扫屏认菜单（排除用户刚发的编号清单回显），y / n 只在认不出时兜底。二，**实时预览按每家画面布局读**，加 Codex、Qwen、Gemini、Grok、
Kimi；CodeBuddy 拿掉（它生成中屏上只有转圈，原先挂着等于空转），OpenCode 不做。三，两处真问题当场修：Codex「帮我批准」
`--approve-for-me` 与 Mesa 默认的 `-s workspace-write` 同给时 Codex 拒绝启动，这一档原先根本开不了聊；Kimi 用接口连接时 `/model 别名`
只认它配置文件里的别名，聊天层不再给运行中换模型。四，读回补 Gemini「Model set to」、Codex 底栏模型、Qwen 底栏思考档；
CodeBuddy 中途换不了模型，不再读。五，抓屏脚本的教训：Claude 的连接在计划的 `--settings` 文件里，文件被清理后脚本曾去掉这个参数
继续跑，落回本机 settings.json，三次请求打到了真实网关（模型名不存在，400 返回）；现在文件不在就停下。

### 2026-10-18 · 聊天层第二期：输入框操作与消息操作，接上终端会话的两项

用户：「继续做第二期和第三期；另一个会话在改终端部分，你做聊天层，两边的适配你来做。」第二期按设计稿 §10 落地，
几处与稿子不同的定法：一，**排队没有撤回**——Mesa 不另设队列，发出即写进终端由 CLI 排队，「还没写进终端才能撤」的
情形不存在；排队气泡只标「排队中 · 这一轮结束后处理」，撤回去终端删。顺带修了乐观消息的放回位置：原先插在整页第一条
回复前，长对话里刚发的那句会跳到页顶，改为插在「发送那一刻还没有的第一条回复」前，排队的一律接末尾（`placePendingUsers`）。
二，**从这里分叉 = 简报截到这条回复**：`build_handoff_brief` 加 `until_text`，按正文认（聊天层只载入尾部几页，下标对不上全文），
认不出就报错，不悄悄给全文。三，**标签条 ⋯ 只在聊天层**：终端层已有启动行 ⋯，两处一样的按钮并排没意义。
四，与「Mesa内嵌终端优化」会话的接口：终端选中文字走 `onConversationInsert(tabId, text, {send})`（带 tabId 防击穿 memo），
父级按标签此刻在哪一层分派；`connIssue` 在聊天层是确认卡，优先级排在审批、信任之后、切换确认菜单之前，同家连接各一个
「换到 X，接着这段对话」按钮、最多三条（终端顶栏是下拉，聊天卡片照「等你决定」卡的一贯做法摆按钮）。

### 2026-10-18 · 聊天空态问候的标志去掉底板

用户：方方正正的图标放在问候上面不好看，像摆了个 App 图标；要保留图案。改为字标 `MesaMark`：从图标源
`src-tauri/icons/source/mesa-*.svg` 取 M 与光标两段路径，不要圆角底板、渐变和投影；M 用当前文字色，光标保留品牌琥珀
（深色底带余辉），viewBox 裁到图形本身、底边即基线，与问候同行按基线对齐，读作「M▁ 夜深了」；光标出现时有界闪三下
（沿用 `animate-pulse-brief`，不做无限闪）。「应用图标」设置不再影响这里。

### 2026-10-17 · 科研流程（英文综述）× 定时雷达 × 项目绑定审查修复（用户「全部都修，按推荐」）

用户要审查综述流程、与定时任务的衔接、项目专属 Agent 绑定。审查出 13 项，当日全修。
**雷达采纳链（最重）**：隔离树台账「没有才拷」只播一次 + 采纳整文件覆盖，隔离树与主仓一旦分叉就永久采纳
不了（同项目第二条雷达的采纳、整理为笔记写主仓收件箱、按巡检日补记都会触发；人删的行被写回；几轮未采纳只
能采纳一轮、余下成「幽灵待采纳」）。定：每轮以主仓为真源播种（收件箱/跟进/引文镜像、已见取并集、正典与积累账
镜像为关联推荐的只读种子），采纳＝主仓当前 + 本轮新增按条目追加（已见并集、跟进按待办、引文按键），排除只对
本轮新命中生效；采纳契约硬排除流程正典（`watch_path_denied`，旧 `papers/` 整目录把 included.md 等全放进了可采纳
范围）；PDF 只拷本轮新下且未被排除的（冻结证据记 `pdfsInitial/pdfsAfter`）。真实证据三份干跑通过。
随包 lit-watch 技能去掉写死的个人邮箱（mailto 取本机 git user.email）。**综述流程**：初稿/定稿出 Word 改由字体脚本
把 `reference-doc` 写进 YAML 的 format.docx（run 脚本原先不带 --reference-doc，出来是等线）；「整理为笔记」改写
`notes/excerpts.md`、精读工作区在跑才写工作区，不再替人提前建工作区；`same-ids` 跳过 `decision=excluded`、
`count` 加 `::except=`（handoff.md 不再自证「写了笔记」），精读进度不算排除篇；检索步 RIS 范围与存量来源两处矛盾、
定稿步编号、引用样式「开工先问」与流程线选择器两套时机统一到流程线；三套初稿步标「一起」（要问字体、人审初稿）；
综述初稿读 handoff 写作约束；沉浸阅读截图 `notes/assets/` 进合并豁免与开工接驳。**绑定**：未钉连接的定时任务
回落项目默认（解析塔 L4→L2，那家不能定时写盘或没设默认才回落设置页 AI 专用/最近使用，原因写进运行历史），
界面「自动」改叫「跟随项目默认」并写出实际会用的连接。另：依赖检查 quarto 能跑才算装好（本机 PATH 上是
conda 里缺 deno 的壳）、开工工具检查对 quarto-render 步骤预报；删掉前端已无调用、能绕过双台账写 included.md 的
`add/remove_included_entry`；验证中发现 git 2.55 中文环境把 merge-tree 说明行本地化、冲突文件名单混进「自动合并 x」，
改 `--no-messages` + 首个空行截断。**10-18 装好官方 Quarto 后补两处**：①字体脚本的 Word 主题换字体从没生效——
找字体槽结束位置时找到的是开标签自己，reference.docx 与成稿 Word 一直是 Aptos / 等线（「综述流程测试」的 draft/
review-final.docx 实测如此），改为找闭合标签并抽成 `theme_fonts` 加测试，run 脚本出的 Word 实测为 Times New Roman /
Songti SC；②官方 pkg 在 Apple 芯片上常建不出 `/usr/local/bin/quarto` 链接，`/Applications/quarto/bin`（及 Linux
`/opt/quarto/bin`、Windows `Program Files\Quarto\bin`）进解析候选，开工工具检查对「Mesa 找得到但不在 PATH 上」单独报。
细则：pipeline.md「台账播种与采纳合并」、agent-binding.md「日程未钉连接」、safety.md「整理为笔记」、environment.md「conda 里的 quarto」。

### 2026-10-17 · 命令面板重做：默认列表只放高频入口，其余靠搜索

用户问「命令面板需要优化吗」。走查结论：28 条里一半是主题（十四套 + 自定义 + 色卡），真正常用的新建项目、切项目、
设置分区、反馈 / 诊断都没有；键盘移到可视区外不滚动；拼音输入法确认候选的 Enter 会直接执行命令；切页与侧栏的快捷键提示
写死默认值。定下：一，`PaletteCommand.searchOnly`——设置分区（复用 `SETTINGS_SEARCH_INDEX` 的别名）、单个主题、第 6 个
以后的项目、外链只在搜索时出现，默认列表 = 快速操作 / 最近项目 / 页面 / 外观 / 帮助。二，搜索按得分排序，组按组内最高分排、
组内连续，不打散分组标题；设置分区靠别名命中时行尾标出命中词。三，主题收进「切换主题…」：同日用户嫌列表式「有点丑」，改为与设置页主题卡同长相的
7 列网格（深浅上下对齐、方向键四向移动、当前打勾；跟随系统时只列与系统同深浅的一排、走 `followedTheme`），
不做方向键实时预览（每按一次都会改窗口材质）。四，行首图标、选中只用底色（去掉左侧强调竖条，与右键菜单 /
帮助菜单同口径）、分组标题 l3 不加字距。

### 2026-10-17 · 侧栏课题行加 ⋯ 与置顶

用户拿 Claude 桌面会话菜单（Open in / Pin / Mark as unread / Rename / Fork / Move to group / Archive / Delete）问侧栏
要不要。逐项判定后落地：悬停 ⋯（右键不可发现）、置顶（单列「置顶」段，本机偏好）、「在终端打开」（替代 Open in，
访达已有）；重命名/移除本就有。不做：标为未读、分叉（会话概念）、移到分组（与「工作方式终身一种」冲突）、字母
快捷键（中文菜单不协调）。纯逻辑 project-tree.ts 配单测。

### 2026-10-17 · 帮助菜单四个应用内弹窗重做：反馈可附诊断包、检查更新就地安装、关于带许可页

用户：「帮助里在 Mesa 内部打开的功能——反馈提需求、诊断、检查、关于——优化 UI，看功能哪里还需要完善。」定下：
一，反馈的通道从「端点 > 直发 > mailto 自动降级 + 页脚四五个按钮」改为**用户在表单里选发送方式**（邮件应用 / 网页邮箱 /
邮箱直发，记本机 `ccode.feedback.channel`；没选过时配过直发用直发）；端点配置后不给选择、只走端点。页脚只留「复制全文」+
随方式变的主按钮。二，附件补上**诊断包**（表单内现导出，或诊断弹窗导出后「附到反馈…」带入）；直发与端点是真实附件，
后端按路径白名单自读（规则见 safety.md「诊断包随反馈出站」）；邮件应用 / 网页邮箱带不了附件，落盘后在交接提示里给打开入口——
网页邮箱此前直接丢截图，一并修。交接后由人点「已发出，清空草稿 / 还没发，保留」：Mesa 不知道外部邮件发没发，不替人清。
三，邮箱直发配置改「保存并测试」、结果就地显示（535 排查清单不进 toast）；首次保存失败回滚已写入的授权码，
「清除残留授权码」按钮随之删除。四，检查更新从「toast + 提示框 + 跳设置去装」改为弹窗内完整流程（检查中 / 最新 / 失败带
发布页出口 / 新版带更新说明、下载进度与安装），安装与设置 → 更新共用 `useAppUpdateInstall`；已知新版时菜单行尾标版本。
五，诊断弹窗日志按级别筛、计数、复制、本机时区。六，关于加图标、版本一键复制、更新状态（只读 store、不发请求，点开进检查更新）；
「开源许可与致谢」两处共用 `ThirdPartyNotices`：致谢与数据来源按阅读版式渲染，组件许可解析 gen:notices 的两张表可搜索
（清单格式一变 tests/third-party-notices.test.ts 先红）。实现时再次撞上「全站 `button { font: inherit }`」：弹窗里字号挂容器。

### 2026-10-17 · 连接加「模型分工」，九家别家模型适配二轮

用户：补齐槽位、子 agent 的规则要在连接里看得见、能自定义；其他 CLI 的连接配置一起修到正确，别家模型也能适配。定下：
一，绑定加 `role_models { small, subagent }`，连接表单「模型分工」只对能分开指定的家显示（Claude Code / Grok / OpenCode），
Claude 下附四个别名的实际指向。二，假网关逐家抓线上参数（`E2E_EFFORT=high`）后修：Grok 用户全局把会话标题 / 摘要指到另一家网关的
模型（本机实例），overlay 钉成分工或主模型；Grok 对未声明档位的别家模型无视思考参数、CodeBuddy 自定义端点不发思考字段——两处都改为
不给档位而不是摆个没用的；Claude 对能力库确知不会思考的模型不发 thinking；权限探查补 Grok（本机 `permission_mode = always-approve`）。
三，Gemini 认证方式不对时启动前拦下（见前条）。Qwen 的思考档只有 /effort 与它自己的 settings（本机 `model.reasoningEffort = xhigh`），
启动注入够不到，维持「运行中切换」。

### 2026-10-17 · 各家 CLI 模型配置端到端核对

用户问 Mesa 在各家 CLI 里能否正确配置模型。做法：`agents.rs` 的 ignored 测试 `e2e_dump_launch_plans` 按假网关生成真实启动计划，
`scripts/e2e-model-routing/` 用它拉起本机各家 CLI（HOME 换临时目录、拷入用户真实配置），看假网关收到的请求。结论：Claude Code、
CodeBuddy、Codex、Qwen、Kimi、OpenCode、Grok 的请求都带「这次选的」模型、打到各自协议路径；Cursor 第三方网关按设计拒绝
（只认 cursor.com 钥匙）；修两处——①Claude：用户全局 settings.json 的 HAIKU 槽与子 agent 模型会漏进 Mesa 会话（会话标题、
子 agent 请求带着全局 glm-5.3），改为四槽全填、子 agent / 上下文窗口在用户全局设了时盖掉，修后全部请求带所选模型；
②Gemini：认证方式不是 API Key 时注入全被无视、带地址时报 Invalid auth，系统设置层要 root 走不通，改为启动前只读检查并说明改法。
另：Codex + GLM 的 Responses 槽（open.bigmodel.cn/api/v1）未带钥匙时回 HTTP 200 + 非 OpenAI 格式错误体，是否真支持 Responses 协议待用钥匙实测。

### 2026-10-17 · 内嵌终端两项：选中文字交给对话、连接出问题换连接接着聊

用户澄清要的不是对标 iTerm，而是 Mesa 终端能做、普通终端做不到的事；从十个点子里选了「选中终端文字直接交给对话」和「出错时换个连接
接着聊」。前者：选区浮条 / 右键加「引用」「问 AI」（交父级按当前层分派，由「聊天层」会话负责）和「存进笔记」（项目 notes/clips.md，
不混进文献摘录，编程项目不给）。后者：用假网关回 429（GLM 额度原文）/ 401 / 500 把七家的报错画面实录下来，按形态识别并分类，
终端顶栏与聊天确认卡给「换这条接着聊」，实现为先换连接再停下、按原会话接回（与换权限同一条路）。Qwen 重试期间屏上无任何报错，
认不出，如实写进说明书。两边接口（`onConversationInsert`、`connIssue`、`switchConnection` / `dismissConnIssue`）与聊天层会话当面约定。

### 2026-10-17 · 内嵌终端逐家实测：Shift+Enter、⌘ 行编辑键、信任菜单三处补齐

用户澄清：原以为 Mesa 内嵌终端就是 iTerm，问的是内嵌终端在用 Agent CLI 上要优化什么。内嵌终端是 Mesa 自己的（xterm.js 6，
和 VS Code 内置终端同一内核），与本机装哪个终端无关。按 Mesa 的真实应答口径（假网关 + 应答 DA1 / XTVERSION / kitty 查询 /
DECRQM）把七家 CLI 在 PTY 里实测一遍：协议能力正常（Claude 自己的调试日志确认 kitty 键盘、同步输出都开了；⌥← 七家都按词跳），
找到三处不如 iTerm 的地方并已修：一，Grok、CodeBuddy 按 Shift+Enter 直接发送（两家不推 kitty），改写为 ESC+CR；二，⌘← / ⌘→ / ⌘⌫
只有 Claude 认，改写为 Ctrl+A / E / U 后七家全部生效；三，Kimi、CodeBuddy（及 Gemini）的信任菜单聊天层认不出，扩展识别并只选
范围最窄的「只信任这个文件夹」，Kimi 的代答回车改用 CSI-u。未实测：Gemini（本机走 Google 账号登录）、Cursor（第三方网关拒绝启动）。
测试脚本沿用 `scripts/e2e-model-routing/` 的假网关。

### 2026-10-17 · 外部终端（iTerm / Ghostty）里用 Agent CLI 的三处补强

用户问用 iTerm 时 Mesa 这一块要完善什么。核对发现本机未装 iTerm2，在用的是 Ghostty（`tauri:dev` 就跑在 Ghostty 里，
Mesa 外部终端设置也是 Ghostty），以下三条两种终端都适用。一，外部终端里正在跑的对话，Mesa 里点「继续」会再起一个进程续写
同一段记录，现先确认。二，「复制恢复命令」原写「粘贴到任意终端即可」不实：命令不带密钥、用终端全局配置，改为如实说明并在
Codex 需要密钥时点名。三，iTerm 打开逻辑：认 `~/Applications`，命令写进新建的窗口。另记两件未做、待拍板的：Mesa 里切 Claude 的
模型 / 思考档会写进 Claude 全局默认（`effortLevel` 等），终端里新开的 `claude` 跟着变；外部终端里的对话等确认时 Mesa 不提醒。

### 2026-10-17 · 聊天层第一期落地：权限四档、模型 · 思考单菜单、对话末尾确认卡

用户确认设计稿后开工。权限菜单收成「只讨论 / 请求批准 / 帮我批准 / 完全访问」，注册表 `permission_args` 的 `auto_edit` 档换成
`auto`（各家 AI 自判断模式）；本机设置不再是一档，`cli_default_permission` 增加 `tier` 字段标出对应档。走查同时发现 Codex 的
本机提示不实：Mesa 启动 Codex 一律带 `-s workspace-write`，本机 `danger-full-access` 被盖掉，原先却报「完全访问」——改为只看
`approval_policy`。模型 · 思考合成 `ChatModelMenu`（原 `ChatLaunchPicker` / `ChatModelChip` 删除），顶行 Agent · 配置二级、模型带
能力灰字、思考分段控件。三种顶部横条合成对话末尾的 `ChatDecisionCard`。细则见 design-system「输入框三芯片」。

### 2026-10-17 · 聊天层定位为「九家 CLI 外面的统一客户端」：设计稿待确认

用户拿 ChatGPT 权限菜单（请求批准 / 帮我批准 / 完全访问）说：聊天层就像 Codex、Claude 客户端，可以切模型、思考强度、
访问权限、添加操作，需要完善的设计。设计稿 `docs/design-chat-layer.md`（附视觉稿 `docs/design-chat-layer-mockup.html`），
要点：三原则（一个控件对应一个已核实的 CLI 机制、终端是事实来源、同一件事只放一处）；权限收成四档并接入各家
「帮我批准」模式（Claude auto、Codex --approve-for-me、Qwen auto、Cursor --auto-review、Kimi --yolo…），本机设置不再是一档、
改为在对应档上标注；模型 · 思考开聊前后同一个单栏菜单（思考用分段控件）；三种「等你决定」横条合成对话末尾的确认卡；
「+」加文件 / 引用项目文件，「/」分 Mesa 操作与 CLI 命令两组；消息悬停操作、排队、上下文用量圆环；各家能力矩阵按 ✓/△/✗
标明核实程度，分三期落地。设计期间顺手修了三处缺陷：斜杠表键 `claude` ≠ agent id `claude-code`（Claude 用户只剩 /help）、
完全访问启动时的 Bypass 警告聊天层无按钮（启动后 20 秒识别确认菜单）、菜单下方按键提示行被当成选项。实测另得：
Claude 2.1.292 的默认权限已是 auto，`--permission-mode default` 显示为 manual。

### 2026-10-17 · 聊天层三轮：thinking 误认成模型、长回复预览中断、运行中换权限

用户截图：模型芯片写着「thinking」；长回复显示一半后预览消失；发完消息权限改不了。原因与定下：一，模型读回去掉「X with
LEVEL effort」句式，转圈行「thinking with high effort」同句式，只认「Set model to X」。二，长回复开头滚出可视区后预览读不到锚点
返回空，改为续行按重合接到上一次后面（本机假 API 抓屏实录长回复画面）。三，权限运行中可换，实现为停下再按原会话恢复，确认框
写明会重开、生成中不可点；不做进程内切换（各家机制不一，Claude 的 shift+tab 循环读不准当前档）。四，截图里「加载更早的消息」+ 只剩
一句提问：Claude 每轮写一行几百 KB 的 prompt_snapshot，分页首屏改为至少 6 条消息才停。

### 2026-10-17 · 聊天层二轮：命令行渲染、模型读回、五档权限、实时预览

用户截图：切完模型，聊天里出现 `<command-name>` 标签原文和 ANSI 乱码；要求清单全做、各家权限开关加上且完全访问二次确认、
「看实时输出」时终端比聊天层先显示体验不好。定下：一，Claude 斜杠命令与本地输出在解析层拆成 command / command_output 块，
聊天渲染一行「命令 + 结果」，本地命令输出算回合已结束（不再转圈）。二，模型以屏上读回为真值，切完未读回标「待确认」。
三，权限徽标五档，后三档用各家原生启动参数、只作用本次命令行；完全访问必须二次确认、不进持久化。四，Claude Code / CodeBuddy
生成中从终端画面抽出正在写的段落画进聊天层，会话文件追上即让位，取代「看实时输出」。依据是本机用假 API + PTY 抓 Claude 2.1.292
真实画面（含中途换模型 / 换档的确认菜单）。另记：Claude 的 /model 会写它自己的 settings.json 默认模型，弹层明说，不替用户改回。

### 2026-10-17 · 聊天输入框照 ChatGPT 摆法：右下「模型 · 思考」、左下权限徽标、切换后的确认搬到聊天层

用户拿 ChatGPT 输入框截图问：开聊后想换思考档怎么换；切换档位时终端有时会要你确认。改成三件事。一，Agent · 模型 · 思考档
从左下挪到发送钮左边，开聊前是选择器，开聊后同一位置是「模型 · 思考」芯片，和终端底栏共用一份逻辑
（`runtime-model-effort.ts`），聊天变体底栏不再重复摆。二，权限从选择器弹层里拿出来，做成左下徽标；本机放开权限时徽标直接写
「完全访问」并用提醒色，开聊后只读。三，切换命令写进终端后扫屏 5 秒，认出 CLI 弹的确认 / 选择菜单就在聊天顶部列成按钮
（`tui-menu.ts`），不替用户选；写命令前记一份屏上基线，防止对话记录里的多行提问被误认成菜单。只能在 CLI 选择器里选的
（Codex 模型等）直接露出下方终端。细则见 design-system 开聊前选择那一条。

### 2026-10-17 · 聊天开聊前选择器补「思考」与「权限」

用户问：聊天页设置不了推理强度、思考开关和各家 CLI 的权限程度，该怎么设计。我给了建议，用户选「按建议做」，内容有三条。一，思考强度加在
选择器第四栏，和开工弹层用同一个 combo 判定，只作本次覆盖，调不了就不显示。二，不单独做思考开关，档位里本来就含关闭那一档。
三，权限只做「可以改文件 / 只讨论」两档，沿用 Mesa 的统一口径；不做各家原生权限模式的开关，原因是各家语义不同，「全部自动批准」
也不该一点即开。但会只读探查本机设置，如实提示一句。排查时发现用户本机 Claude 设了 `defaultMode = bypassPermissions`，这正是
前面截图里 TUI 显示「bypass permissions on」的来源，并非 Mesa 打开。细则见 design-system 开聊前选择那一条、profiles.md 思考档优先级。

### 2026-10-17 · 「新建项目」与「添加已有文件夹」分开

用户发现目录菜单里的「新建项目…」弹出的是系统选目录窗：它复用了「添加项目」的入口，而那个入口先选已有文件夹。现在两条路分开。
新建走 `newProjectOpenReq`，打开 AddProjectModal 的新建形态：填项目名（同时作文件夹名），位置默认系统「文档」，可以更改；
选好工作方式后先建文件夹，再走同一套注册（编程项目初始化 git、科研项目扫描资源和挑模板），不另写一份。侧栏「＋」也同步拆成
「新建项目… / 添加已有文件夹…」。同日追加：从聊天或终端标签发起的新建，建好后回到原标签并把目录换成新项目（`tabCwdReq`），跳过建后的模板弹窗，模板留到项目页再挑。

### 2026-10-17 · 聊天空态五轮：目录芯片代替「将在 ~ 开始」，输入框下只留起手提示

用户提了两点：「将在 ~ 开始」应该是选项目或新建项目；输入框下面的噪声可以去掉，留下我认为需要的。改动是：「将在 ~ 开始」换成
目录芯片，写项目名、随手聊或主目录，点开是终端空态卡那张目录菜单，并新增「新建项目…」；开聊后芯片不再显示。输入框下面只留
起手提示；「N 段对话 · 接着上一段」整块删除，连同对话清单逻辑和测试。恢复占位标签的「上次的对话还没接回」保留，因为它是这个
标签自己的状态，不是导航。

### 2026-10-17 · 聊天空态四轮：品牌标志加问候，整组收窄；对话清单就地展开

用户提了两点：「N 段对话」点了不应该跳到别的页面；整体还是空旷。现在点「N 段对话」在原地展开一张小清单，只列有标题的对话。
空旷的问题给了三个方向，用户选「品牌标志 + 问候，整组收窄」：输入框上方放 Mesa 光标图标和一句时段问候，问候、输入框和下方一组
统一收窄到 45rem 居中。v3.214 否决的是居中写引导语、和占位文字重复；问候只是问候，不算重复。规格见 design-system「聊天空态内容」。

### 2026-10-17 · 设置页逐分区细化（用户「全部都做」）

用户贴了十张设置页截图，要看每项功能是否完善。逐分区审出缺陷、布局和缺功能三类问题后，用户拍板全部做。确立的规则：
分区标题升一档；下拉只留三档宽；高控件行标签顶对齐；卡内条件动作固定占位。低频编辑器默认收起，信息性内容进说明卡，
不占设置行。设置分区「统计」改名「用量」，与侧栏一致，id 不改。细则见 design-system「设置页细节口径」。
新增三项能力：
- **主题跟随系统深浅**：`themeFollowSystem` 缺省关。theme 始终写成生效值（同名 twin），窗口外观交还系统，自定义配色不跟随。
- **用量里查不到价格的模型**：`usage_unpriced_models`，订阅额度不列。
- **本机占用补列工作副本与总计，并可就地清理**：`clear_storage_entry` 走白名单、移回收站。

实现时核过三项可清理条目，否决了原「快照 / 备份 / 缓存可以直接删」的说法：备份里有连接页「恢复初始状态」要用的首次写入前
原样；Codex 模型目录被「设为全局默认」写进了 `~/.codex/config.toml`。白名单目前只放会话快照。
另一处纠偏：灵动岛设置并非只在「完全隐藏」启动形态下生效，运行中用快捷键隐藏侧栏同样会用到，所以不做置灰，只改说明。
同日用户看截图追加两处：「本机占用」的「清理」改为每行固定占位，不再只在快照一行出现，大小列因此对齐；「Mesa 内部对话」卡收成
卡头一句加一行「自动清理」。「关于」再收一轮：GitHub 与开源许可改成身份卡右侧链接，致谢与数据来源并进许可浮层，隐私压成页脚
一句。关于页承载的内容一项没少，只是降了层级。

### 2026-10-17 · 聊天空态三轮收敛：输入框居中，不做第二个工作台

用户截图问：二轮的空态（最近对话 5 条加「换到项目里聊」）会不会做成第二个工作台。判断是会。它和工作台的「最近对话」重复，项目跳转
本来归工作台和侧栏，换目录在输入框里也已经有入口。我给了三个方向，用户选了输入框居中。空态现在只回答「这一段对话怎么开始」：
输入框放在中线偏上，下面是一排起手提示，再加一行「这个目录还有 N 段对话 · 接着上一段」。「换到项目里聊」连同它的逻辑一并删除。
规则见 design-system「聊天空态内容」。

### 2026-10-17 · 运行页默认聊天层；聊天空态二轮；模型名单按连接分开

用户提了三点。第一，点到运行页默认显示聊天层：`DEFAULT_SURFACE_MODE` 从终端改为聊天，推翻 09-02 的终端默认；纯 shell、脚本、
登录标签仍显式落终端。恢复占位标签在聊天层直接发送时，会先接回原会话再写入。第二，聊天空态上半屏太空：整组改为垂直居中，
最近对话放宽到 5 条，补「这个标签上次的对话」和「换到项目里聊」两块。第三，模型名单里有一堆不属于这份连接的模型：原因是
手填历史按 Agent 混记，现在改为按 Agent + 连接分开记；新标签从上次启动带来的模型，如果不属于当前连接，也换回这份连接的默认模型。

### 2026-10-17 · 聊天层开聊前选 Agent / 模型；快速开聊改为落聊天空态

用户问：聊天层启动会话前怎么选 Agent 和模型，和「快速开聊」是否冲突。我给了三个方案：输入框里直接选、只加一个跳去终端的入口、
只在快速开聊里选。用户选了第一个。具体做法是在输入框底栏放三栏选择 `ChatLaunchPicker`，和终端启动栏共用同一组写入函数。
快速开聊改为不自动启动，打开后停在聊天层，发出第一句时才启动。这推翻了「快速开聊显式 autoStart」的旧口径。规格见
design-system「聊天空态」条。

### 2026-10-17 · 聊天层显示与同步修三处（用户截图）

一，文本被折成一串空标题：冒号行一律当小标题，且默认只展开第一节。改为只有长回复才分节，并且默认全部展开。二，「正在回复」
永不熄灭：Claude 的状态行一直重绘，PTY 永远不静止。改用 Claude 每轮写入的 `turn_duration` 作为确定的收尾标记（`settled`）。
三，正常开聊也弹出半屏终端：8 秒卡住判定之前从来不触发，上一条修复让它开始触发，却没区分「模型在思考」和「卡在菜单上」。
现在加上 PTY 静止 4 秒的条件，因卡住而自动拉起的终端在会话接上后也会自动收回。另外把「正在写盘」改成「正在生成回复」，
并加了「看实时输出」。细则见 terminal.md「聊天层收尾与卡住判定」、design-system「聊天长回复分节」。

### 2026-10-17 · 聊天层代答启动信任菜单 + 修「8 秒卡住出口」从不触发

用户在主目录用聊天层发第一条消息，Claude Code 先在终端弹出「是否信任这个目录」菜单，聊天层一直停在「已送出 / 等待会话文件」。
原设计的出口是 8 秒无会话文件时拉起终端，但判定要求 `messages.length === 0`，而聊天发送会先乐观显示用户那条消息，所以这个出口
从来不触发。本次两处都修了：一是判定改为只有用户自己刚发的消息就算卡住；二是在会话文件接上之前读终端屏幕，认出信任菜单就在
聊天层给按钮代答。新版菜单默认高亮在 No，所以代答必须按当前高亮算出方向键，不能直接按回车。细则见 terminal.md「启动信任菜单在
聊天层代答」。

### 2026-10-17 · 聊天空态：最近在这个目录 + 试试

用户截图说聊天终端的空白页太单调，问该做什么设计。我给了四个方向，前提是都避开 v3.214 已否决的两种做法，即居中引导语和点阵。
用户选了「接着聊 + 起手提示」：贴在输入框上方，上面是本目录最近三段可恢复的对话，点一行在新标签里恢复；下面是按目录类型给的
三到四个起手提示，点一下只填进输入框，不替用户发送。其余三个方向是只放提示、只放对话、品牌水印加问候，均未选。规格见
design-system「聊天空态内容」。

### 2026-10-17 · 弹窗与表单统一 + 用量页改版

用户要求「其他弹窗和表单也统一优化」及用量页 UI/功能优化。弹窗：53 处旧式本地按钮（rounded-sm px-3 py-1.5 text-sm，
9 种变体）批量换 PageFrame 共享类，新增 `quietActionClass`（弹窗页脚低调动作，32px）；Modal/Sheet 关闭钮由文字「×」
改 Lucide X、页脚去分隔线、新增 `layer="overlay"`（z-60）；6 个自建遮罩对话框（连接远程、人工请求、Zotero 导入、
接续确认、创建 PR、归档工作区）迁入 Modal——此前缺 Esc 关闭/焦点圈闭/焦点归还；表单提交钮在页脚经 form 属性接回。
两处逐字复制的输入框类换 fieldClass。用量页：六个分布页签（新增「模型」，原页底单独折叠表并入）统一为一种行
（DistList：名称+说明 · 占比条 · tokens · 占比 · 费用），去掉表格分隔线；项目表静默 slice(0,20) 改为先露 10 行 +
「显示全部 N 项」；Agent 行下钻对话页（sessionScopeReq kind:agent）；新增「复制表格」（TSV 到剪贴板）；总览卡次要指标
由一句长话拆为 KpiStat 小格；分区小标题 l4→l3（卡面对比度底线）。纯逻辑 usage-dist.ts 配单测。未做实机验收。

### 2026-10-17 · 恢复会话前核验已落盘（修「继续工作」报 No conversation found）

工作台「继续工作」恢复测试项目时，Claude Code 报「No conversation found」并以 1 退出。查 Run 记录，这条 Run 前一天启动后 3 秒就被
停掉，Claude 在第一条消息前不落盘，于是 Run 上记着预分配的 `--session-id`，盘上却没有这段对话，此后每次恢复都失败。
修法放在所有恢复入口共用的 `pty_spawn`：先核验会话文件，确定不存在就在原目录开新会话，并把 Run 的会话换成新 id，
终端提示一句。只判布局已核实的 claude-code 和 codebuddy，其余照常恢复。用户在开发窗口点了一次，新代码在这条真实 Run 上
记下 `run.session_replaced`，新会话正常启动。细则见 terminal.md「恢复前核验会话已落盘」。

### 2026-10-17 · 二次确认框统一改版（全站 126 处）

用户截图「清除 Mesa 痕迹」确认框要求优化。问题：标题/清单/注意整段同字号靠 \n 排版；「保留 / 可找回 / 彻底删除」
三种后果同色；危险按钮是淡粉小块「确认」（用的是状态 pill 配方 bg-err+text-err-text），说不清后果；危险操作默认
焦点在确认，一个回车就执行。不逐处改 126 处文案，组件自动结构化（parseConfirmMessage：标题/对照表/注意条，后果
语气着色；inferConfirmText 从标题取动词作按钮字），新增 PageFrame `dangerActionClass`（实心 err-text + canvas 字），
**危险操作默认焦点改为「取消」**（行为变化：危险确认框按回车不再执行，需点按钮或 Tab 过去）。自建删除弹层（技能、
MCP、对话批量删除内联二段确认）同步换危险钮、技能删除弹层焦点改给取消。口径入 design-system「二次确认框统一口径」。

### 2026-10-17 · 设置页全面优化 + 「应用图标」外观设置

用户要求加一个手动切换深浅应用图标的设置，同时对设置页做一次全面优化。**应用图标**：放在外观分区，三选一，选项是跟随系统、
深色、浅色，只换运行中的程序坞、任务栏和托盘图标（app_icon.rs）。打包图标仍由系统决定，所以文案要如实说明 Finder 和
启动台不受影响。这条推翻了同日「不做运行时换图」的口径，属于用户明确要求。**设置页**：骨架不变，仍是左分类、右单分区。
重排了归属：终端相关行从外观拆出，单独成「终端」分区，外部终端和自定义运行时也并进去，后者原先错放在数据与存储；
「启动行为」改名「通用」，收入系统通知和顶部灵动岛小节；「集成」改名「AI 与 Agent」，收入想法期只读保护；
brew 镜像挪到网络；统计挪到管理组。分区 id 全部不改，深链和记忆都不受影响。组件上统一为三种结构，即 Row、SubHeading
和 Card/CardRow，组的总开关进卡头。还补了这几处：分区说明行、导航图标、ⓘ 悬浮说明、可关闭的吸顶结果横幅（统一计时，
修掉了后一条提示被前一条计时器提前抹掉的问题）、关于页身份卡，以及定价卡的空态。规则见 design-system「设置页分区」
「应用图标」，说明书 §13 已整章重排。

### 2026-10-17 · 应用图标换为「光标 M_」，macOS 按系统外观切深浅

旧图标是通用终端 `>_`，看不出是科研产品。几轮比稿后，用户否决了场景类和装饰类方案（台地日落、光谱、节点网络、
星芒等，理由是「太花哨」），也否决了纯字母方案（「太素」），最终选定：几何 M 加一枚基线上的琥珀色光标。光标保留
「Agent 控制台」的来历，单字母瓷砖的结构对标 Zotero 和 EndNote。用户追加要求深浅两版都保留，按外观切换。macOS 26+
用 Icon Composer 文档做外观特化，预编译成 Assets.car（tauri 拷进包后写 CFBundleIconName），旧系统回落 icns。
Windows 和 Linux 没有系统级的深浅图标机制，统一用墨底版，不做运行时换图。打包时不跑 actool，因为 tauri 子进程的
stdin 是关着的，actool 会报 Bad file descriptor。规格、源文件和重生成命令（`npm run gen:icons`）见
design-system「应用图标」一节。

### 2026-10-17 · 顶栏左侧与灵动岛按侧栏形态分工

用户提：侧栏改了，顶栏的项目/运行中是否该优化，「有用而不是没用的展示和重复入口」，并完善隐藏侧栏的灵动岛。
审查：展开态下顶栏项目名与「N 运行中」都和侧栏重复；「N 运行中」只跳页、看不到谁在等确认；contextLabel.step 从未
被写过（死分支）；岛休眠面的跑完播报鼠标点不到（指针进岛即展开、休眠面被藏）；岛上「项目」挂收件箱角标与顶栏右侧
重复；全隐藏后无处切项目。定稿（规则抽 shell-context.ts 配单测）：展开态顶栏左侧留空、等确认信号落侧栏运行行；
图标态顶栏给项目芯片（不在项目页时）+ 活动芯片；全隐藏项目芯片常驻、活动进岛。活动入口统一 RunActivityButton
（agent 列表、待确认排首、点行直达标签），运行计数单一出处 useRunActivity。岛：活动胶囊与播报在两副面孔各一份、
去掉导航角标及其死样式。浮层 portal 到 body（岛的 transform/backdrop-filter 会劫持 fixed 定位）。说明书 §1.1 补了
此前完全缺失的顶栏左侧与灵动岛说明。未做实机验收。**同日用户拍板修订**：图标态侧栏文件夹改为纯「去项目页」（与其他侧栏图标同语义），切项目只留顶栏项目芯片一处；为此
图标态芯片由「不在项目页才出」改为常驻（否则项目页里无处切项目）。RailProjectSwitch 删除。**灵动岛休眠面改版（同日用户拍板「你来设计」）**：休眠面由「只有一颗恢复侧栏」改为纯状态——当前页标签 + 只读活动
（RunActivityStatus）+ 只读播报；恢复侧栏挪到展开面居首。原则：休眠＝状态、展开＝操作；项目归顶栏芯片不在岛上报。
播报点硬编码 #3fb950/#f85149 换 ok-text/err-text 令牌（浅色主题对比）。测试 nav-capsule.test.ts 改为切出两副面孔断言。

### 2026-10-17 · 侧栏二轮：补功能缺口 + 玻璃态一致性 + 透明度设置

用户要求菜单改完后审查侧栏还缺什么、玻璃态下搜索框相应改、并优化「侧栏 / 顶栏透明度」。审查出并落地：① 运行页
原先只在有 agent 跑时才有入口（平时只能 ⌘3）→ 常驻，在跑时行尾绿点+数，图标态右上角绿点；② 图标态项目树不可见、
课题完全不可达 → 加 RailProjectSwitch 文件夹按钮弹分组课题菜单；③ 项目树外层非 flex 列，课题多时被 aside
overflow-hidden 裁掉且不能滚动 → 父容器与树根都改 flex 列；④ 在别的页时课题行仍铺选中底与系统段「双选中」→ 仅项目页
铺底、其余页只加粗；⑤ 分组折叠记忆；⑥ 「⑂」字符换 Lucide 终端图标；⑦ 对话移回工作入口（它是干活的页，不是系统设置）。
玻璃态：搜索框弃 fieldClass 实心底，改 `.ccode-rail-search` 前景色薄雾（不随透明度档缩放——它是控件不是罩色，0 档
也得看得出是个框），课题 >5 个才出搜索；侧栏加 0.5px 内描边玻璃边缘。透明度：下拉改六格分段按钮（短标签
chromeOpacityShortLabel，完整说法进 title），档位白名单与 Rust KNOWN_CHROME_OPACITIES 不动、默认仍原样（scale=1
逐字节还原不变式保留）。未做实机验收，交用户按清单核对。

### 2026-10-17 · 右键 / ⋯ 菜单统一改版（全站 25 处）

用户截图项目树右键菜单要求完善「这种很多的 UI」。问题在共享组件 ContextMenu：text-sm 偏大、整行贴边无圆角、
恒留一个空状态点位（纯文字菜单凭空缩进）、无图标、危险项与普通项混排、不能键盘操作。定稿：组件对齐顶栏帮助菜单
视觉（p-1 面板/行内圆角/xs/13px 图标列按需出现），新增 `icon`/`hint` 字段，危险项自动沉底分组（纯函数
`normalizeMenuItems` 抽到 `src/context-menu.ts` 配单测），键盘导航；随后逐个菜单补图标并理顺顺序——连接行菜单
按「验证/预览/刷新 → 停用/默认/复制 → 外部写入 → 解绑」重排（原解绑夹在中间、验证沉底），技能行菜单分四组且删除
补 `danger`，文件树删除补 `danger`、两处文件菜单补齐「在访达中显示 / 复制路径」，项目树右键加「在访达中显示」，
`revealFolderLabel` 抽到 path-utils（显式传平台）。**当日补漏**：对话页回放头部 ⋯、列表行右键、「移到卡片…」三处是页内手写浮层（不走 ContextMenu，按组件使用方清点时漏掉）
→ 全改走 ContextMenu（字符图标 ⇗⧉◈⚑ 换 Lucide、AI 动作 hint、删除标 danger；「移到卡片」由屏幕居中改为就地弹在右键
位置、当前卡打勾）；附带修复「复制恢复命令」的「已复制」反馈写在菜单项上、菜单一点即关所以永远看不到 → 改 toast。
清点口径补一条：除 `<ContextMenu` 使用方外，还要搜 `ccode-float-surface py-1` / 本地 `menuItem` 常量这类手写菜单特征。菜单文案去掉 ◈ ⛶ ◫ ✦ 前缀（步骤菜单「◫ 定位目录」→
「在终端定位目录」，AI 动作改 `hint: "AI"`）。口径入 design-system「右键 / ⋯ 菜单统一口径」，说明书 §1.1/§3.1 同步。

### 2026-10-16 · 侧栏工作台化（项目列表上移侧栏，项目页拆内层栏）

用户提：侧栏完全是一个路由、项目模块还有自己的项目侧栏（双层导航）。定稿：侧栏＝品牌区 + 快速入口（工作台 ⌘1 /
快速开聊＋右键历史 / 有 agent 跑才出现的「N 运行中」）+ **项目树**（ProjectTree：「项目」标签行含 ＋ 添加、搜索框、
按工作方式分组的课题列表含「未添加」仓库段、行右键全套管理动作）+ 系统段（对话/连接/技能/MCP/用量/设置）；
快速入口贴品牌区、项目标签在搜索框上面（用户逐条拍板的顺序）。主区回到 **page 驱动**：workbench=概览、
workspaces=选中课题详情——选中仍是 `selectProjectReq` **一次性请求**（项目页消费选分组后清空，与收件箱/对话页/
统计页跳转同一条链），**禁止再拿它当持久选中态渲染**（当日事故根因：曾据此条件渲染 WorkspacesPage，请求一被
消费就弹回工作台、树点击又只改请求不切 page，两向都跳不动）。持久选中镜像用既有 `contextLabel.projectPath`
（项目页唯一写入方）喂树高亮，单一事实源。WorkspacesPage 内层 208px 项目栏整体拆除（收起开关/课题名切换下拉/
栏行右键随之消失），管理动作迁入 ProjectTree 自持（动作后 `loadProjects` + 新增 store `projectsVersion` 代数通知
项目页与树重拉）；「＋」是两项目菜单——「添加项目…」经 `addProjectOpenReq`、「✦ 创建示例课题」经
`demoProjectOpenReq` 一次性请求交项目页（完整注册流程与创建逻辑仍在那），并先
setPage("workspaces") 保证消费方已挂载。RenameProjectModal 拆独立文件（页面是懒加载 chunk，树静态引入会把
整页拖进主包）。navigation.ts 恢复九页全量——侧栏不按它渲染，但隐藏态胶囊/设置页导航项目/快捷键页序都吃它，
删页会静默弄坏三处（当日就删过）。树行状态点只保留绿点（「此刻在跑」，复用 projectRailStatus），待处理黄点
归顶栏收件箱不在树里重复计算。文档同步：user-guide §1.1/§3.1、code-structure、design-system 导航条目。

### 2026-10-16 · 对话注入可配置（自动 / 自定义模板 / 不注入，只管 session 包）

用户提：项目页开新对话自动注入的项目环境说明（课题名/工作方式/目录、顶层文件地图、课题主题、工作环境提示、
规则、人的决定、技能纪律、长期知识、已验收）整段写死——有的用户不需要（嫌长），有的想自定义注入提示词。
两条拍板（AskUserQuestion 当场确认）：①形态＝**模板＋占位符**——自定义文本支持 `{{课题主题}}`、`{{项目规则}}`、
`{{文件地图}}`、`{{长期知识}}`、`{{已验收}}` 等占位符（清单单一出处 `SESSION_TEMPLATE_VARS`），开对话按项目
**当时**数据填入（规则改动自动跟进，不冻结过期）；写纯文本＝完全自定；未知占位符**原样保留**（预览可见，不静默吞）；
②范围＝**只管 session 包**（＋新对话 / 问 AI 直接聊 / 编程车道对话）——开工任务书、「验收后写入」、编程车道
goal 的目标包**不受影响**（验收门/权限合同行不开放自由改写）。三态存 `.ccode/project.toml`
（`session_injection_mode`：auto 缺省 / custom / off，非法值告警按 auto；`session_injection_template` 非空即写盘、
切 mode 不清草稿，空模板 fail-open 自动）。实现：`renderProjectContextPack` 重构为命名分块
（packSections，空块 ""）单一出处——自动包与 `DEFAULT_SESSION_TEMPLATE` 渲染逐字节一致（测试钉住）；
分叉在 `loadProjectContextPack`（off→空串，custom→`renderSessionInjection`）；UI＝项目设置抽屉
「对话注入」面板（ProjectInjectionPanel，三态 SegTabs + 填入默认模板 + 占位符插条 + 展开式实时预览），挂科研
ProjectGroup 抽屉「基本」与共用 ProjectSettingsDrawer「规则与验收」两处。文档同步：user-guide §1.3/§3.3、
code-structure、conventions/pipeline.md「对话注入」。

**同日/次日两轮对抗审查收口（六维工作流 + 限流断头补审，10+3 条确认全处置）**：①占位符判定收敛 `isSessionTemplateKey`
单一出处（渲染与面板同判，`Object.hasOwn` 口径的可移植写法挡 `{{constructor}}` 原型链污染，带空格占位符两端不再口径相反）；
②保存改走 **`project_set_session_injection`**（projects.rs 配置锁内单键读改写）——注入面板与规则面板同卡片并存，
整卡 `write_project_config` 的前端读改写往返会互相覆盖，单键写后注入键的落盘不再伤及/受制于其他键，前端 saveChain
串行化保落盘顺序、touchedRef 防迟到的挂载读档覆盖用户刚改的表单；③预览每次展开重读 + ↻ 手动刷新 + previewSeq
序号守卫（保存触发的重读与手动刷新并发时旧读后到即弃）；④模板 textarea 封顶改内部滚动（overflow-hidden 会把
「填入默认模板」一键写入的 19 行模板尾部锁死在鼠标够不到的地方）；⑤未知占位符之外补「单独成行的 ----」点名——
它与 composeLaunchPrompt 拼接用户消息的分隔符同形，模板里出现会让 AI 分不清说明边界；⑥文案/文档口径补全：
面板导语与 user-guide §3.3 写明受控入口是**一切直接开聊**（＋新对话 / 问 AI / 编程页「进入」 / 定时巡检开聊），
「纯文本=原文」措辞按空行折叠实际行为改准，文件型问 AI 的 `{{项目名}}` 填文件名（存量行为）补例外说明。
主动不修两条：render_config 丢新键行上手写注释（全部 managed 键同一沿袭，整卡注释保真另立项）；argv 注入链路的
长度上限与首行 flag 防护（存量共享通道，自动包同路径，非本功能引入）。测试补齐：tests/project-context-load.test.ts
（invoke 桩钉三态分派五分支，含 goal 免疫）、原型链/带空格/等价边界（段内连续空行 custom 折叠 vs auto 保留，钉住语义）、
projects.rs 单键原子写（只动两键、手写注释保留、坏档拒写）与首尾空白/非字符串容错。

### 2026-10-16 · 热力图色阶重做（cta 单极梯子，替换 oklab 两段式）

用户逐主题走查：仅沉浸黑（浅粉 cta）看着还行，其余发闷；黄色系强调色（自定义主题也要支持）另议。oklab 数值
诊断：①旧两段式「cta→黑压深再落回画布」把近中性画布混进色阶——暖画布上拉色相、塌彩度；②浅色侧竟是 srgb
直混画布，三档浅色挤成同亮度粉彩（ayu-light 三档 L=0.84/0.81/0.79）、顶档猛跳深阶；③neutral 深蓝 cta
（L≈0.53）整套梯子压在暗部（顶档对卡底仅 3.26:1）；④画布偏亮主题（terracotta/dracula）底档距底色
ΔL<0.05 贴死。定案＝**全部只向无彩极点（黑/白）做 oklab 混合**（色相恒定、彩度按比例单调，自定义强调色经
令牌链自动跟随）：深色 = cta→黑 54/69/84 + 顶档纯 cta；terracotta 覆写 66/78/89；neutral 锚点先向白抬
55%（亮 azure）再走同语法；浅色 = 白/黑双极倒转 36%白→68%白→86%本体→58%黑——顶档压深保任意 cta（含黄色，
纯 cta 黄对近白卡底 1.96:1）≥3:1，黄色两侧天然成立（暗侧金烬→纯金；浅侧香槟金→纯金→古铜）。「色阶锚
--color-cta」2026-10-12 拍板不变。断言从「亮度递增+顶档 3:1」升级为完整梯子语法契约（方向单调/步进 ≥0.04/
彩度单调/梯内色相漂 ≤3°/底档距空槽 ≥0.05/顶档 ≥3:1），压位种子加黄强调 × 深浅两画布。已知边界：自定义
暗强调色在暗画布上顶档偏暗（与 CTA 按钮同病）。**同日用户给参考图**（别家产品的深色热力图，单色蓝、空槽若隐
若现、顶档发亮）追加两处手感：深色通用梯子比例 54/69/84 → 50/68/86（凸彩度曲线：底档更收敛、顶档更近纯 cta），
深色空槽从全亮度 inset 改 --heat-0（inset×canvas 70:30，比卡底微亮、若隐若现）；浅色空槽维持 inset 不动
（GitHub 浅色口径，空格应是可见浅灰）。用户同日问「是否该换各主题强调色让热力图更好看」——结论**不换**：
cta 是主题性格本体（按钮/选中/pill 全跟着走），热力图职责是从任意 cta 派生好梯子；若个别主题整体强调色不顺眼，
按重调主题单独立项。

### 2026-10-16 · 活跃度热力图收成单模布局（胶囊全上卡头）

用户拿宽屏截图点名：左侧胶囊栏左边出现大片留白（主区 hug 居中 + 左栏组合的必然结果），整体排版要重排；
常规模式的胶囊行也占掉网格上方一整行。定案＝收成**单模**：①卡头一行 = 标题「活跃度」+「全部/各家」胶囊
（窄窗自然换行）+ 窗口范围行尾右贴；②主区只剩网格 + 统计行——左栏胶囊（≥1020 双列 256px 落地版，及
148/192 单双列、heatFill 底边对齐两代未落码草案）、头部三列栅格 headgrid、右挂统计 wide（≥220 阈值 +
40px 回差）整档撤销，2026-10-12/13 十二轮定稿中的「三档响应布局」一节作废；③「少 → 多」色阶原只活在
超宽右挂里，随右挂撤销移到网格下方统计行行尾**常驻**（原先常规模式看不见色阶，顺带补齐）；④格子边长
上限 16 → 28（10-15 曾计划抬 20 未落码）：胶囊让出的宽度全给格子，1440 限宽页实际最大 ~21–22px，28 只是
放开限宽前的地砖闸；11px 下限、3px 间距、固定正方形、按周列数算死表宽、封顶后主区收内容宽居中、观察器
只盯满宽哨兵等 2026-10-13 口径全部保留。背景：10-15 会话曾按「全部上头 + 各家左栏单列 + 底边对齐」写过
测试与 user-guide 草稿但未落码（测试红灯挂了一晚），本日随单模定稿一并重写收绿；整年网格
buildYearGrid/yearBounds 与 future 标记是时间窗改口后的死码，同批移除。时间窗口径（去年同月
1 日到今天，2026-10-15 改口）不变。设计细则同步 design-system「活跃度热力图」条目。

### 2026-10-16 · 收件箱一键已读（仅信息类）

用户提议收件箱（含工作台）加一键已读。定案：**只对信息通报类开放批量**（白名单 lit/ready/artifacts/
digest/skill，`inbox.ts BULK_READABLE`）——决策与故障类（conflict/confirm/dep/update/profile/help）
不进批量：忽略表的复活语义是「状态变→签名变→条目回」，冲突这类状态不变就不回来，批量收走等于
把待拍板的事藏死。store 加 `dismissInboxBulk`（逐条签名、一次落盘），三个界面挂同一按钮：标题栏
收件箱下拉底部、工作台「待你处理」标题行、项目页待处理 strip 下拉底部；按钮带数量与白名单说明
tooltip。user-guide §1.4 同步（含「哪些不会被收走」）。

### 2026-10-16 · 启动过渡盖到首屏数据就位（BootGate）

用户反馈（冷启动已提速后）：先看到的工作台里最近项目和会话仍有延迟弹出。拍板：**延长启动过渡、
就位后直接满屏**——App 外包 BootGate：五项首屏数据（loadAll/loadSessions/loadProjects/
loadRecentRepos/loadSettings，含主题）allSettled 就位或 **2.5s 硬顶**前，渲染与 index.html **同一个**
`.boot-splash`（同 class 令 html:has 底色选择器继续生效，与 pre-React 占位无缝衔接；零新增 CSS、
不碰 z-index 台账）；就位后应用树才挂载，会话已在 store、工作台首屏即满。更新检查/依赖体检不进闸
（网络与外部命令不拖长过渡）；任一加载失败 toast 后照常放行；硬顶防后端卡死困在过渡。已知语义：
应用树延后挂载 = 各页挂载期副作用（聚焦同步、页签恢复等）整体后移 ≤2.5s，可接受。
**同日追加拍板（两轮收敛）：启动底跟随应用主题**——首试「统一浅色毛玻璃」半透明底被用户实证白屏：
WKWebView 加载期自铺不透明白底层（lib.rs 400ms 二次清底针对的就是它），半透明启动底罩不住；二试
「统一浅色不透明」又被用户指出深色模式下亮瞎。终案：底色跟随主题——App 把 `isLightTheme(settings.theme)`
持久化到 `localStorage.ccodeBootTheme`（settings 未载入不写，防 undefined 误记深色），index.html head 内
同步脚本首帧前读它定 `html[data-boot]`，没存过值回落系统外观（prefers-color-scheme）；深=#11131a /
浅=#eef0f4 两套不透明底。首次启动（无存值）跟系统外观，与 Rust 侧 set_theme 的系统回落口径一致。
**三修（Codex 调研后）：亮窗即毛玻璃（ready-to-show 模式）→ 试后被用户退回**——调研本机 ChatGPT.app
（bundle ID com.openai.codex，Electron + app.asar）：其全程毛玻璃 = ① Electron/Chromium 创建即透明
（无 WKWebView 自铺白底层的怪癖）+ ② 主进程 4 处 `ready-to-show`（窗口隐藏到内容就绪）。②平移试运行
（主窗 visible:false + 前端挂载 800ms 亮窗）被用户实证**无窗静默期读起来像卡死**，退回。**终案**：窗口
保持创建即见（无死区），主题色实心底首帧即现（永不白屏），CSS 底色 400ms 后淡出纯毛玻璃（白底层
的清理时限是 lib.rs 的 400ms 二次清底，压线通过）——观感：点开即有反馈，短暂主题色过渡即入磨砂。
Electron 的「创建即透明」在 WKWebView 无等价物，这是平台差异的边界。

### 2026-10-16 · 冷启动扫描三连修（Codex 批量压缩历史引发）

背景实证：Codex CLI 更新后于 10-15 把全部历史会话批量压缩成 .zst（1743 个文件、归档 2.8GB，ctime 同日；mtime 保留
致「语料早已存在」的误判）——read_head_tail 为取尾窗对每个 zst 整流解码，且尾窗环形缓冲逐字节搬运、debug 构建下
zstd C 库按 -O0 编译，冷启动扫描一夜之间从亚秒涨到 ~90 秒；对话列表/工作台最近对话（list_sessions）与最近项目
（list_repos）都排在同一次 cached_scan 后，全部一起慢。三连修（90s→17.5s→8.2s→**3.2s** 实测）：① zstd 尾窗
逐字节 extend/pop 改批量滑窗（drain 让位 + extend_from_slice，memmove 级）；② Cargo.toml 对 zstd/zstd-safe/
zstd-sys 三个包在 dev profile 单独 opt-level=3（C 解码器不再 -O0）；③ **归档 zst 懒解压**——codex_file_meta 对
archived_sessions 下的 zst 只读头窗即停（read_head_only），元数据全在头部（title/session_meta/created），
updated_at 本就取 mtime，尾窗唯一用途 token_usage 对归档会话宁缺毋滥给 None；活跃会话（sessions/ 目录）仍全量
读保 token 精度。语义钉在 read_head_tail 等价性测试（含 read_head_only 两断言）。**同日四修（秒开）**：新增 `scan_persist.rs`——
五张 meta 缓存表按「键+指纹」整表落 app.db（表 scan_meta_cache），新进程首轮扫描前装回、cached_scan 首轮后落盘，
坏行自愈、失败静默；**schema 演进靠 SCAN_CACHE_VER 版本戳整表作废**（serde 对缺字段是静默取默认值不是报错，
逐行跳过拦不住——对照 usage.rs USAGE_SCHEMA_VERSION 先例，复审坐实后补上）；实测冷扫描 3.2s → **~0.8s**。已知局限：cached_plain 每段整表替换的既有语义使 plain 表只留
最后一段（claude 明文 seek 读亚秒，不为它动共享热路径），落盘大头是 chained（codex/grok）与 kimi。仍遗留：
list_repos 逐仓库 git rev-parse 收口。教训入档：并行会话共享工作树，sessions.rs 曾发生整区域覆盖（懒解压首版被
冲掉后重放）——两会话同文件并发编辑时，后写者基于陈旧快照会静默抹掉对方 hunks，落盘前后必须 grep 验证关键符号仍在。

### 2026-10-15 · 热力图冷启动先出数（含自激环事故修复）

用户拍板「按推荐修、现在修」（背景：dev 频繁重启后打开用量页，热力图卡在骨架好几秒）。定案：
`usage_activity` 的增量 rebuild 加 800ms 预算——稳态（进程内缓存热）几十毫秒完成、行为不变；
冷启动超预算先返回库里现有数据（DTO 新增 `refreshing`，不占 `stale` 的「刷新失败」语义位），
重建转后台、完成后发 `usage-activity-refreshed` 事件，前端在页补拉一次，图先出来几秒内自动变新。
**首版当日翻车并修复（教训入档）**：事件→补拉→仍超预算→再发事件，在活跃大文件重解析的叠加下
自激成环，后端被打满、sessions/projects 请求全部饿死（用户实证：对话与工作台全空；数据无损）。
终版三道闸：① Rust `USAGE_REBUILD_IN_FLIGHT` 单飞——已有后台重建时不叠新任务；② 事件只在
「等待方已超时离开」（channel send 失败）时发，快路径绝不发；③ 前端每个旧数周期最多自动补拉
一次（拿到非 refreshing 数据才复位）。用户引导同步 user-guide 活跃度节、code-structure usage.rs 条目。
**2026-10-16 补课复审修订（用户问「还需完善吗」触发，4 项坐实）**：① 快路径旧快照——查询先于重建、预算内刷完只回填
布尔不重查，隔夜外部会话被静默吞掉且与同屏 agents 矩阵自相矛盾（对 HEAD「先索引后查询」的新鲜度回退）→ Ok 分支
重查一次（等待已付、毫秒级聚合），重查失败回落旧数显性置 stale；② IN_FLIGHT 早退方无通知渠道（重建快于预算时
refreshing 永无终点）→ 新增 USAGE_REBUILD_WAITERS 等待计数，重建完成按计数补发事件；③ 慢+失败象限原被 !failed
压制事件而完全静默 → 失败也发（前端仅一次补拉命中快失败路径把 stale 警示浮出，每周期一闸保证不成环）；④ 函数文档
改回与实现一致的三段式口径。

### 2026-10-15 · 收件箱雷达推送合并为单条

用户拍板（收件箱被定时雷达推的文献刷屏；一条就够，点了「开读」也只是跳到雷达卡）。`lit:` 条目不再按篇展开，
v3.215「按篇标题开读」作废：每个 run 一条「<项目名>有N条新命中 / 去看看」，action 只带 projectRoot，点击经
setProjectFocusReq(focus:"lit") 跳该项目文献雷达卡；**点击不再隐式加积累账、不再自动开 PDF 进沉浸阅读**——
逐篇动作只在雷达卡/「积累 N」抽屉由人发起（与 2026-10-14「加入积累只写账不跳转」同口径；原「开读」点击静默
写 reading-list.md 的隐藏副作用一并消失）。隔离树未采纳 run 的「待评审」单条（review 动作）不变；跑完 OS 通知
本就每 run 一条，不动。忽略语义随 key 改变：`lit:<scheduleId>:<run时间>`，新 run 即新条目（上一 run 忽略过不拦
新推送；旧按篇 key 是内容哈希、永不与新 key 相撞，localStorage 忽略表残留无害）。死代码同批清除：
papersForLitCandidate（含测试）、openLitInboxPaper（含 paperResourceFor import）、WorkspacesPage 收件箱侧
list_watch_entries 扇出（litEntriesByRoot，顺带省每次刷新的逐项目后端调用）、focusEntryId 四文件链（store 类型 →
WorkspacesPage → ProjectSchedulesView → LitWatchCard focusEntryId/startOpen）。细则 pipeline.md「收件箱 lit 类别」。

### 2026-10-15 · Agent 绑定体系（B1–B5 全量落地）

按用途/步骤/任务/日程绑专属 agent 连接+模型，用户拍板分批实施完毕。要点：解析塔
（本次手选 > 实体绑定 step:/tasks/schedule > 用途槽位 reader/discuss > 项目默认 >
记忆 kickoffLast/wsLast/askAi > 全局设置）；槽位存 projects.task_bindings（白名单
reader/discuss + step: 前缀）；目标 tasks 表补 model 列、日程 schedules.json 补 model；
开工弹层「存为本步骤默认」两态（不勾=槽不动）+ kickoffLast 项目级记忆拆键（弹层停写
全局 askAi）；工作区三链 workspaceLaunchChain（手选>步骤绑定>wsLast）单一出处；
**商量类（任务书讨论/问 AI/聊想法/MCP 登录）不吃步骤绑定**（用户拍板：与步骤任务类型
无关，走 discuss 槽>项目默认）；雷达解读 fnKey=watch-explain 进设置页按功能行；步骤名
做槽键→编辑器+后端双端查重。全文 `docs/conventions/agent-binding.md`，设计过程与
三轮验证 `docs/audits/agent-binding-design-2026-10-15.md`。

### 2026-10-16 · 定时雷达执行模型：跨项目并行 + 同项目互斥

用户问「为什么综述流程的定时任务没在跑」（当日实证：9:00 旧实例触发后应用异常退出，
9:08 补跑的 codex 雷达卡 25 分钟被手动取消，claude-code 雷达同秒接上——串行队列把
两条不同项目的雷达捆成一根独木桥）与「为什么不能一起跑」，拍板改并行。定案：
due 任务各自 spawn **跨项目并行**，两道闸门没过的保持 due、下一 tick 重试，界面呈
「排队中」；**同一项目根一次只跑一条**（`project_lock`，锁键 canonical_key——并行写
同一份追加式台账会坏账，2026-10-15 实测并行 lit-watch 把 watch-seen.md 写出重复条目；
后端本就不拦同项目建多条任务，这把锁补上真正的洞）；**tick 同时在跑 ≤ 2**
（`MAX_CONCURRENT_TICK_RUNS`，防启动补跑瞬间拉起 N 个 CLI：token 尖峰 + OpenAlex
已在限流）。手动「立即运行」不占上限额度（显式用户意图），同项目互斥仍生效
（占用时报「这个项目已有雷达在跑」）。基础设施本就齐备：每任务独立 worktree +
per-task flock（跨实例安全）+ 手动跑本就在调度线程外 spawn——串行只是 tick 循环
一个 for 的写法。配套：拉起即发 `scheduler-run-started`（排队→运行就地翻牌），
`ScheduleDto.queued`（= enabled 且 due 且无在跑 Run，纯 Rust is_due 单源，不在 TS
镜像 due 逻辑）支撑排队标记。锁顺序恒为 任务锁→项目锁、sched_lock 恒叶子。
细则 pipeline.md「执行模型」条。

### 2026-10-16 · lit-watch 检索面四项升级（GitHub 文献推送调研后拍板）

用户要求对照 GitHub 文献推送生态优化 lit-watch（对标物：TideDra/zotero-arxiv-daily
库上下文嵌入推荐、chenhengzh/daily_paper LLM 多维评分、openags/paper-search-mcp
free-first 全文、blazickjp/arxiv-mcp-server topic watches、S2 Recommendations API）。
拍板全做四项：**关联推荐通道**（S2 `forlist`，种子=included/积累账 DOI ≥3 篇才启用、
与关键词命中同一套精选、失败隔离）、**OA 直链下载**（OpenAlex `best_oa_location.pdf_url`
优先于盲猜 .pdf 后缀）、**限流卫生**（OpenAlex mailto 礼貌池 + arXiv 3s 间隔 +
Retry-After 重试一次，治两轮实录 429）、**双版本去重**（arXiv 版/期刊版算一篇）。
明确不做：邮件/微信推送（收件箱即推送）、arXiv 分类全量扫（无嵌入排序=噪声消防栓）、
多维评分（保守收录口径不推翻）。同日随下载时间盒（每篇 --max-time 60、合计 ≤5 分钟）
一并落 lit-watch SKILL.md 与任务 prompt；技能种子版本升 10，存量库走内置更新通道。

### 2026-10-16 · 雷达采纳冲突闸门修「排除卡死后续采纳」（+ forlist 端点修正）

用户实证：综述流程测试 09:44 那次采纳排除过 2 篇后，10:34 轮（1 篇新命中）采纳被
「notes/inbox.md 与任务起始版本冲突」永久拦死。根因：采纳闸门旧条件
`current != before || initial != before` 的后半句把**两个方向**一刀切——隔离树领先
主仓（「排除的不写入」+「隔离树只增不改」两条既定口径的必然结果，排除后恒成立）
是合法分叉却被当冲突；主仓领先隔离树（两次运行间有人手改主仓、隔离树没带上）才是
真该拦的。修法：`initial != before` 等式判定拆成方向敏感的**逐行子集判定**
`main_start_lost`（主仓起始内容在隔离树起跑线缺行才拦，顺序无关、空行不算），
`current != before`（第三方改动）保留；整文件写入语义不变。配套回归测试三个方向
钉死（排除遗留放行 / 主仓领先拦 / 整文件写回+回滚不破）。同日：lit-watch §2b 的
S2 `forlist` 端点未认证层实测 405，首轮干跑中 agent 自行降级 `forpaper`（同引擎、
每种子 100 条推荐）验证可用，§2b 改写为 forpaper 逐种子形态（种子 3–8、间隔 3s、
空推荐/404 换下一篇），种子版本 11。

### 2026-10-16 · 定时雷达隔离 worktree 冒充「最近项目」收口（双闸）

用户实证：「测试项目」的定时任务「文献雷达」（schedule id `f4334054…` 一类 UUID）
以任务 UUID 为目录名出现在工作台「最近项目」。事实修正——2026-10-13「定时雷达只
产生自动活动不产生会话」的前提对 codex exec 不成立：无头运行会在 CLI 本地留下真
会话文件（当日三次运行留三条 rollout，cwd 都是隔离树）；且 internal 标记靠运行结
束后从 CLI 输出解析会话 id（`mark_session_internal`），**失败/超时的运行解析不到
id 就漏标**（当日实证：09:00 失败运行的两条 codex 会话 internal=0，10:34 成功运行
那条已标）。漏标会话喂给 `interactiveLast` 闸门当「交互历史」放行。修法双闸：
① `list_repos` 排除 `~/ccode/watch-worktrees` 根（与 workspaces 根同口径——隔离树
是真 git 仓库，rev-parse 必过，不排除必漏）；② `apply_provenance` 读取侧按路径
兜底——`is_watch_worktree_cwd` 命中的会话恒 internal（存量漏标不改库，读取时归位，
用量/会话口径同享）。顺带 `watch_worktrees_root()` 收敛 scheduler 两处字面量。

### 2026-10-16 · 项目设置抽屉三方式统一外壳与分区 idiom（UI 优化轮）

用户指令「科研/编程/工作三个项目的项目设置面板做一轮全面 UI 优化，借鉴 Mesa 原有的
与优秀软件的」。审查发现三个抽屉两套实现：科研（ProjectGroup 内联 aside）无滑入/退场
动画、无 Esc、无对话框语义，编程/工作（ProjectSettingsDrawer）有动画但同样缺 Esc/
焦点圈闭；分区折叠头四种字号字色混用（h3-l3 / fold-l3 / 文献与数据 fold 无 font-medium /
验收记录 micro-l4 / 长期知识 h3-l2 常开），「基本」井里读写行与折叠面板交错，研究流程
三枚同权按钮违反「同一视觉层超 5 个等权控件必须分级」。定案：①外壳收敛为
ProjectSettingsDrawer 导出的 **SettingsDrawerShell**（ccode-sheet-right 滑入/退场 + Esc
关闭 + Tab 焦点圈闭 + role=dialog/aria-modal + 遮罩 mousedown 靶命中关闭 + 关后焦点还原，
与 Modal 侧滑 sheet 同款），科研抽屉弃内联 aside 改用外壳，抽屉头加项目名副题；②**「规则
与验收」（规则/验收记录/对话注入）三种方式同一分区组件 SettingsRulesSection**，科研不再
叠进「基本」，验收账本由分区自取（ProjectGroup 删除本地 acceptLog state/effect）；③折叠头
单一 idiom＝xs·font-medium·l3 + FoldMark + micro/l4 摘要，验收记录、文献与数据、项目长期
知识统一；长期知识默认折叠（摘要给有效条数）、内容入井、表单走 surfaceFieldClass、原生
details 换 FoldMark；④研究流程按钮分级：更换/选择模板=secondary 主按钮、另存为模板=ghost、
「不使用研究流程」=ghost 悬停转红；模板库选择器收进研究流程分区井内；⑤井内节奏统一
space-y-2、井间距 space-y-5（原 mb-2/3/4 混用）；项目路径值提亮 l4→l3。行为不变项：另存为
模板仍关抽屉开内联表单、opt-out 仍走 danger 确认弹层、文献与数据默认折叠与 resFocus 高亮、
模板应用成功连抽屉一起关。守卫同步：content-surfaces 的 data-surface 名单移除 ProjectGroup
（canvas 覆盖层已归外壳所在文件）、project-memory-panel 测试补「先点开折叠头」。
user-guide §3.3 表格同步。

### 2026-10-17 · 工作台第二轮：收件箱冷启动修复 + 上次停在 + 记下目标

用户要求「看工作台 UI 怎么优化、加什么功能」，审查后拍板「按推荐的都执行」。
**修四处**：①**收件箱冷启动恒空**——`store.inboxItems` 与顶栏项目上下文唯一写入方是
WorkspacesPage，而它懒挂载、数据刷新又只认自身 `visible`；默认首页是工作台，于是不点
一次「项目」，工作台「待你处理」与顶栏待处理只剩「更新」。定案：App 首屏后即隐藏挂载
项目页；项目页的 `refresh` / 外部会话尾态 / 跑完跃迁三个效应改认
`inboxLive = visible || page==="workbench"`（停在工作台时收件箱也随运行更新）。
②**逐项目扇出**——轻量三件（list_projects/list_workspaces/run_list）随运行启停重拉；
编程 git 与科研档案卡只在项目集合变化、有运行跑完（done 签名）、回到本页、点重试时拉；
`task_list` 改一次全量再按已添加项目过滤；主卡不再单独重读档案卡；失败按类合成一条
提示（`workbenchLoadFailureMessage`）。③页头副标题删掉（步骤名已在主卡，同一事实只说
一次）。④首轮项目列表回来前画骨架，不闪「从一个项目开始」。
**界面**：三区分图标（正在进行 CircleDot / 待你处理 Inbox / 待你验收 ClipboardCheck）；
「待你验收」并入右栏排在「待你处理」下，计数改中性芯片（黄芯片只留给待处理）；待处理行
补所属项目名（`inboxItemProjectRoot`，正文已含项目名不重复），**非信息类条目按钮常驻**
（冲突/待确认/人工请求等不再靠悬停才现，信息类仍悬停）；紧凑行去掉每行常驻「继续」字，
改悬停箭头。未采纳的分类胶囊：条目正文本就是「名·状态」一句，再加分类即重复。
**新增**：①**上次停在**——主卡显示该项目最近一次人参与对话里你说的最后一句（尾页、
Rust 层已脱敏、跳过工具结果与系统注入，`lastUserInstruction` / `latestProjectSession`），
点开进对话页；紧凑行放在悬停提示里。②**记下一个目标**——主区一行输入，只记不开工，
与项目页「新建目标 → 记下」同一组默认（整个项目当资料、验收后写回、Agent 开工时再选）；
可选项目与项目页目标视图同口径（办公，或科研里「不使用研究流程」且无步骤；编程走车道
不进，`goalCaptureTargets`）。未做：右栏常驻两栏、最近项目缩条、今日小结（与 v3.114
「不做仪表盘」冲突，留待拍板）。user-guide §2 同步。
**同日看图复审（用户截图）追加**：①空闲时区块标题由「继续工作」改「最近在做」——主卡
按钮就叫「继续工作」，标题再说一遍是重复；②工作方式标签改描边、与项目名同行（well 上
bg-strip 看不见，单独一行像错位缩进）；③其余「正在进行」项并进一口井、细线分隔，空闲行
不画灰点（与侧栏「没事不画点」同口径）；④副行去掉「项目现在：」前缀（行首已是项目名，
句子本身不变）；⑤「记下一个目标」默认收成一行文字入口，点开才是输入框（常驻全宽输入框
像全局搜索、抢主卡），默认项目在主卡不可记时取最近交互过的可记项目，占位文案按办公/科研
区分；⑥「查看全部」降为文字链级（原按钮比区块标题还醒目），最近项目/对话行尾悬停箭头去掉。

### 2026-10-17 · 快速开聊 / 运行空态 / 对话页走查收口（用户截图，「按推荐的都执行」）

①**快速开聊**：档位标题改中文常规字、删代号格；连接档补默认模型、目录档全路径折 ~；
「继续上次」品牌点对齐标题。②**运行页空态**：「将在 … 启动」由直接弹系统选目录窗改为目录
菜单（随手聊 / 最近已添加项目 / 主目录 / 选择文件夹…，`welcomeDirChoices`）——新标签默认落
主目录，而想去的通常是随手聊或某个项目；卡片其余（身份只在启动栏、快捷键括号小字）按 v3.213
不动。③**对话页**：列表 meta 行补项目名（`sessionProjectLabel`，单项目范围不写），进行中绿点
不再顶出缩进；回放头部改两行（页签钉在第二行右端，原一行 flex-wrap 把页签挤到左下），agent 与
「查看项目」并进头部第二行、底栏只留外部续聊；**回放把单独成条的思考并进过程组**
（`isProcessOnlyAssistant`，Claude Code 思考单独写一条助手消息，原先「思考过程」「执行记录」
一行一行交替刷屏），标题 processFoldLabel，组内思考直接铺开。
④**运行中插入出两个列表（用户报）**：收缩行「插入」与标签栏 ✦ 共用一个 `insertMenuOpen` 布尔，
任一处点开两处浮层同时渲染（✦ 那份还是无分段/无说明的简版、钉在窗口右上角）。修：状态改
`insertMenuFrom: "bar" | "tab" | null` 按锚点分开；✦ 浮层贴按钮下沿弹出；三处条目收成
`InsertMenuItems` 一个组件；进程活着时收缩行不再摆「插入」（v3.213「运行态插入在当前标签」本意）。
⑤聊天视图「有新消息 ↓」偏左半个身位（sticky 上 left-1/2 无效、-translate-x-1/2 仍生效）修正。
⑥**底栏思考档显示与实际不符（用户截图：Claude Code 屏上 xhigh，底栏 low）**：滑块初值硬写
「第 2 格」，从不读实际档。改为 `currentEffort` 三级真值（屏上认出 > 本次覆盖 > 绑定开场档），
`combo_surface` 补 `launchEffort`，TerminalView 在 PTY 输出里认 Claude Code 三种成句形态
（`detectEffortInOutput`，拼上一帧 160 字尾巴防切句）；都没有时不点亮、标「默认」。细则 profiles.md。同日追加（用户：其他 CLI 也要正确显示）：本机 PTY 实录 Codex/Grok/Kimi/Qwen 启动画面与包内
字符串，认档改为按 CLI 分形态（Codex 底栏 default 即用默认、Grok 边框「(档) ·」、Qwen /effort 回显、
Kimi 底栏 thinking=on）；底栏不能切档的 CLI 加只读「◈ 档名」。

### 2026-10-17 · 连接 / 技能 / MCP 页走查（代码审查，未截图）

①技能预览 SKILL.md 由整份等宽 `<pre>` 改为 Markdown 排版（`marked` + `sanitizeDocumentHtml` + `md-body`，
与产物预览同口径），frontmatter 拆字段小表（name/description 顶部已写不重复），「源码」可切回原文；
②技能「内置技能有新版」对照区原是裸 HTML 按钮与 details（无任何样式），换全站控件与左右对照；
③技能「应用到 Agent」与 MCP 分发格：本机未安装的 CLI 降权并标「未安装」（仍可预先分发），技能
「一键应用」计数与 applyAllAgents 同口径只数已安装；④MCP 列表加载改 LoadingRows、「用于」悬停列出
分发到的 CLI；⑤连接行模型列首个（启动默认）提一档字色并悬停注明。
**同日按用户截图追加**：连接弹窗下拉全换 MenuSelect、「高级设置」改 FoldMark、编辑态「请求策略」空框收成一句、
「同时绑到」灰项写明原因；网关库行按钮分级、「n 条配置」改「n 个连接在用」、协议槽超 3 种收成「前两种 等 N 种」
（gateway-option.ts）；技能 frontmatter 行内数组去括号、组名已含来源时不重复标来源；MCP 分发状态改为全部条目读
（收起行「用于」列标「· N 处异常」），「外部已删除/外部已禁用」徽标直接点重写（原需先关再开），MCP 表单补字段标题。
**操作结果提示统一（用户：「所有这种弹出的文字说明 UI 也优化一下」）**：NoticeBar 加 err 档与 Lucide 图标、纯文本自动
分「结果标题 + 说明行」（notice-text.ts），页面级整段绿/红字横幅全部换 NoticeBar；右下浮动提示同样分层并按字数
延长停留。MCP「用于」列 96→148px（「8 个 CLI · 2 处异常」原折两行）。细则 design-system「操作结果提示统一口径」。用户追问「其他地方也优化了吗」后全量扫：新增行内版 `InlineNotice`，表单 / 面板 / 列表行里 70 余处整段红绿琥珀字
（含多行写法）一并换掉，涉及 45 个文件；评审页结果条、Git 面板提示保留条形只改配色口径。

### 2026-10-17 · 对话页「范围」选择面重排（用户：筛选这块有点乱）

原问题：Agent 段在项目之前；「按项目」组头计数是项目个数（56）而其余行是对话条数；已添加项目
（backend-admin 注册名「后端管理」）用目录名，且与家目录 tongzhouhong、tmp、lit-notes 混排；点 Agent
名只展开、要再点一层「全部项目」才筛；「Mesa 内部 AI」在范围与「更多」快筛各有一个开关。定案：分段
全部/随手聊 → 项目（注册名）→ 其他目录（折叠，家目录写主目录）→ Agent（点名即筛，箭头单独展开细分）→
其他（内部 AI）；段头无计数；「更多」去掉内部 AI；范围条标签用注册名。纯逻辑 `scopeDirRows`。

### 2026-10-17 · Mesa 内部对话的长期处理（用户：越堆越多怎么办；三项均按推荐拍板）

本机实测：Mesa 后台调用（大头是会话自动命名，每个对话两次）留下 1787 条内部对话、约 150 MB，近期约每天 30 条；
另查出用量页 Claude Code 历史只剩 30 天——Claude Code 默认清 30 天前对话，Mesa 重建用量时「文件消失就删行」。
定案三层：①**源头不落盘**——`ai_prompt_impl` 一次性调用对 Claude Code 加 `--no-session-persistence`（json 输出）、
Codex 加 `--ephemeral --json`（2026-10-17 本机 `--help` 与实跑确认不写 rollout），花费从输出解析直接记账
（`record_ephemeral_usage`，session_id=`ephemeral-<run id>`）；Kimi/Grok 无同类开关照旧落盘；定时任务不变。
②**保留期清理**——默认开、保留 30 天（7–365），开机两分钟后起、每天至多一次，设置可关 / 改天数 / 立即清理；
目标限 internal + Mesa 临时目录或雷达隔离目录 + 未保留，永久删除；打开开关即对「CLI 目录只读」铁律的显式授权
（safety.md 第 6 类）。③**用量历史永久保留**——文件消失只撤 seen 标记不删用量行，只有用户亲手删除对话才连用量删；
表版本升级不再整表清空。实施前在真实数据副本上完整跑过一遍清理（见 safety.md）。已经丢掉的 9 月 17 日前
Claude Code 用量无法恢复。

- **md 预览「双击段落跳源码行」+ 编辑态折行（2026-10-14 用户拍板）**：背景——预览是单向渲染（marked 只读 HTML 阅读 + Monaco 源码编辑，⌘E 整页切换），用户唯一高频手写区（lit-notes「译段/我的想法」自留区）的编辑模式是「渲染态读、源码态短改」，痛在定位：reflowBlockText 接成的中文单行长行 + 笔记栏默认 22% 窄栏 + Monaco 无折行，改一个译词要在横向滚动的长行里盲找。三条改造路线经评估矩阵（9 agent：四路摸底/三视角/对抗验证）后拍板：**小改路线现在做**——阅读态双击段落切编辑态并定位到该块源码行；**左右分屏对照缓做**（撞「边看边写走沉浸阅读三栏」（design-system）与「不做扩展性功能」（terminal.md 2026-08-18）两条拍板，且最痛的窄栏物理放不下分屏，要做先解除）；**Typora 式 contenteditable 内核不做**（未发布不养闲机器；单向「先清洗再显示」安全边界不动；保存链/划选/粘贴图片/KaTeX/mermaid 全量重接 15+ 人日）。实现口径：marked 18 token 无行号，行号靠 lexer raw 前缀累积自算（`src/md-block-map.ts`，**lexer 必须无参调用**——带 options 会整体替换 defaults 丢 md-math 扩展，实测 $$ 块退化 paragraph）；标记不烘进 HTML（DOMPurify 白名单剥自造 data-*），双击时惰性配对「.md-body 顶层子节点 ↔ 块 token」（div.md-code / div.md-mermaid 归一 pre；不用常驻 Map——装饰链 replaceWith 会留死键），配对失败回落纯切编辑态；定位走 {line, nonce} 通道（modeTick 先例）防同值不重触发，reveal 等一帧再居中（隐藏态高度未定）。**wordWrap:'on'（md 限定）同批拍板**——近零成本消掉源码态横向滚动，并压缩分屏路线的残余价值。同日用户实测反馈三连：①⌘E 在编辑器内被 Monaco 默认绑定「用所选内容查找」吃掉（findController CtrlCmd+KeyE）——编辑器 DOM capture 拦截修复（仅阅读区宿主，见 terminal.md）；②查找控件固定宽 ≈367px 在窄笔记栏溢出被裁——App.css max-width+换行收缩适配；③**md 编辑能力补齐**——编辑态格式行（B/I/S/`/•/☑/❝/<a>）+ ⌘B/⌘I/⌘⇧X/⌘⇧C 行内标记切换 + 回车续列表（任务清单重置未勾选、空项退出）+ md 缩进 2 空格，纯逻辑 src/md-edit.ts；当晚 13-agent 全量审查（六视角+对抗验证）修掉七处：addCommand 全局键绑定服务的泄漏/跨编辑器串扰/压查找框 Enter 三坑（改编辑器 DOM capture 单监听）、IME 确认候选 Enter 穿透（ime-guard 锁）、评审视图双击丢批注草稿（草稿开着不跳）、只读态格式行收起、行级前缀按完整标记比对换标记不叠层（"- [ ] x" 对 "- " 不算已有，防孤儿复选框）、undo 前后双止点；补组件级测试 tests/md-jump-ui.test.ts（双击→切编辑态→定位行 7/链接不跳）；已知边角：重复链接定义无空行紧跟内容时行号重同步可能假阳性（输入面窄，失败模式是跳错行不崩溃，暂记）；查找按钮悬停提示贴编辑器顶边被裁（monaco hover 浮层在 overflow-guard 内）——按用户拍板「显示不了就去掉」，App.css 对 `.monaco-hover` 整体隐藏（Mesa 编辑器无值得保留的内容悬停）。同步 user-guide §6.1/§6.2、terminal.md md 阅读版式条目。
- **文献双台账：积累账与流程正典拆分（2026-10-13 用户拍板「全按推荐+抽屉同批」）**：当日背景——`papers/included.md` 身兼**流程正典**与雷达「加入精读」落点两职，是污染根源：用户随手加的行在主仓是未提交改动，进不了已开工的步骤、还得靠人记得提交才放行合并；雷达台账（inbox/watch-seen/watch-followup）在模板没忽略它们的老项目里被 git 跟踪，**两种状态都拦合并**——?? 态算未跟踪脏行，采纳一次产生一批 M 态改动更把后续所有合并拦死（2026-09-11 只豁免了 acceptance-log 的 ?? 态，治标）。定案＝积累与正典彻底拆层：①**数据分层**——`papers/reading-list.md`＝积累账（gitignored，「加入积累」唯一落点，按钮由「加入精读」改名；去重域=两表并集，卡内「积累 N」抽屉可列可删）；`papers/included.md`+`included.json`＝流程正典（检索步/人审/开工接驳三入口）；雷达台账（inbox/watch-seen/watch-followup/watch-explains/pending-registrations/acceptance-log）全部 gitignored，永不进任何步骤、永不影响合并。②**开工两动作**——接驳提交（弹层显式同意「要不要把 N 条清单新行/M 篇笔记接驳进基准」，scoped 提交把主仓未提交的 included 存量行＋用户笔记并入基准分支，bootstrap 后、create_workspace 前）＋冻结快照（`freeze_reading_list_intake`：reading-list 非空则复制为工作区 `.ccode/handoff-lit-intake.md`，best-effort）；检索步简报把它与 included 存量、imports、检索候选统一去重当进料口，不回写不清空——agent 读开工定格副本，流程期间继续「加入积累」不影响本轮。③**合并闸门白名单重写**（`review_contract::is_untracked_ledger_file`，merge 闸门/开工脏文件点名/编程改动计数/迁移前置四处共用）：?? 态豁免 reading-list/watch-explains/pending-registrations（reading-list 只豁免 ?? 是防呆——agent 违规提交后变 tracked，后续 M 态仍拦合并并点名）；?? 与 M 双态豁免 `notes/*.md`（index.json 除外，那是流程正典）、inbox/watch-seen/watch-followup/acceptance-log×2。④**PDF 资源登记相位感知**：项目有 active/creating 工作区时 `register_pdf` 不写 project.toml（流程期间档案卡属基准），改记 `.ccode/pending-registrations.json`（按 path 覆盖去重），项目打开与工作区归档时回放。⑤**存量收口**：当日为两个存量项目手工迁移完（等价序列=.gitignore 追加台账 marker 块→`git rm --cached` 台账文件→只 add .gitignore→整索引单独提交；注意**不能**走 git add 台账路径——rm --cached 后它们已被忽略，add 拒收）；迁移命令与界面曾实现（幂等 marker＋前置点名＋回滚），**当晚按「未发布、留着没用就删」用户拍板移除**，重建按上述序列即可；新项目 .gitignore 模板直接带台账面；存量 included.md 旧雷达行不搬，由下轮检索步当存量进料补齐 json。⑥**运行期规则**：平时「加入积累」攒账＋随时开读写笔记；流程中雷达照常推送/采纳/积累（台账 git 不可见，不进任何步骤不拦合并）；后到文献=下一轮的积累。lit-search 技能同步进料口径（handoff-lit-intake.md / reading-list.md 是用户积累候选，统一去重并入，不回写不删改，产出契约不变）。细则落 conventions/pipeline.md「双台账」。
- **步骤工作区重跑撞分支的三分支口径（2026-10-13，修「旧轮工作区永久挂『有冲突』」）**：步骤工作区名固定（lit-search 等）而重跑是常态，旧口径「分支已存在请换任务名」对步骤等于死路；未合并旧轮遇上主仓前进（重跑产物已进主仓）后试合并恒冲突（典型 add/add 于 papers/included.md），卡片永久「有冲突」，且「解决冲突」会把过时清单盖进主仓。定案：`ensure_branch_free` 按占用行分情况——活动行指路（继续它或删除后重开）；已归档且已合并的旧轮让位（删行删分支、记日志）；无行引用的悬空 ccode/* 分支清理后继续创建。冲突卡片在 behind>0 时明说「主仓已前进 N 提交、旧轮被重跑取代可直删工作区」。当日实例：测试项目 lit-search 旧轮（218 篇清单被 6 个后续提交取代）已清。
- **资源管理五页超宽屏居中限宽（2026-10-13 用户拍板）**：连接、技能、MCP、用量、设置五页从 `PageFrame width="fluid"` 统一改 `width="wide"`（1440px 限宽、`mx-auto` 居中）——超宽屏下表格右缘曾拖出上千像素页底空白（热力图 16px 封顶 `.ccode-heat-hug` 收成内容宽后空白留在卡外，尤甚）。这是对 v3.119/v3.182 fluid 口径的收回（用户原话「早些时候的方案我当时否决了，但是发现只有这样了」），第八/九轮「整页 1080 阅读列」否决同步解除。留白刻度（同日补充拍板）：**只需保持热力图完美显示，不需太多**——1440 恰好让格子顶到 16px、统计栏右挂吸掉余量（右挂阈值 ≥220px），再窄热力图降档、再宽统计栏吸不完又出空白。页内响应布局（auto-fill 列数、热力图三档、设置行 40rem 切换、MCP 五列网格）全部保留，只封外壳顶；工作台/项目页保持 fluid。同日稍后修订：16px 封顶后热力图卡片不再收窄（原 hug「收成内容宽、空白留卡外」在限宽居中语境下会比兄弟卡短一截），卡片恒与列宽对齐；晚间再修——封顶后主区（图+右挂统计）在卡内整体居中、余量左右均分，不留单侧右缘。
- **定时雷达定位与评审/采纳收口（2026-10-13 用户拍板）**：雷达文献是项目内的**日常积累/资源储备**，不进科研流程——精读的文献清单与 RIS 在流程开始时即确定，流程开始后不得随意加文献；雷达命中与「留下/排除」只决定**哪些进项目**（收件箱/papers），绝不写 `papers/included.md`、`notes/index.json`、`references.bib`（巡检 prompt 明锁）。精读由人发起：雷达行「加入精读」单篇自读，或从这批积累上发起检索/科研流程后由精读步逐篇读。**精读接续（关键）**：某篇已有笔记（沉浸阅读建的/用户手写/上一轮流程）时，agent 精读必须在原笔记上续写优化，「译段」「我的想法」两节与用户手写内容原样保留、不另起平行笔记（lit-notes 技能 §1a + 精读步 TASK 合同双落）。同日修三类实病症：①评审页改只列**该次运行的新命中**（冻结 after−initial；此前列整个累积收件箱，每次评审都一样、越看越乱）；②「排除」落语义——采纳前按决定把被排除条目从冻结 inbox 文本整段剔除（`drop_excluded_from_snapshot`/`drop_inbox_entries`），此前决定除评审页标徽外零消费、被排除条目照样整份进项目；③已采纳态收口——历史行「已采纳·查看」、评审只读，后端双闸（`adopt_watch_run` 拒已采纳、`watch_run_decide` 拒改已采纳决定），修「每次重开都显示可点的采纳按钮」；决定文件损坏时写入 fail-closed 不静默清空。**同日追加拍板**：④**历史运行记录支持删除**——单条走 `schedule_run_delete`（Run 账行+事件+历史行+冻结证据；worktree 按日程共享保留；已采纳产物不动）；删任务/移项目必级联（`purge_schedule_side_effects` 清该日程全部 Run/快照/watch 任务行，worktree 走回收站可反悔，先拒删有未结束运行的任务）——修「删任务留孤儿」（当日手工清掉 13 条孤儿运行与 3 个 worktree）；⑤**雷达筛选语义修订（用户按推荐拍板）**：设筛选后指标未知（期刊未收录/IF 不可解析）=不匹配，不设筛选全显示，筛选清空列表给「点不限看全部」空态——pipeline.md 2026-08-25「一律放行不误伤」旧口径作废，user-guide 与卡头提示同步。
- **用量页活跃度热力图（2026-10-12 用户拍板）**：GitHub 风格年历落进用量页（侧栏九页闭集内，不新增页面）。拍板要点：①**色阶锚 `--color-cta`**（用户指定——UI 与用量页整体界面同族，折线图同强调族；备选 done 绿被否）；②**着色量纲=四类合计**（input+output+cacheRead+cacheWrite，ccusage/Codex 口径；注意与页内 KPI「总 tokens」的输入+输出口径不同，tooltip 文案披露）；③**streak 展示但降权**（微统计行 + 今天宽限从昨天前推 + 中性文案，不做断签施压）；④**载体 DOM 真表格**——v3.88「手绘 SVG」修订为「手绘不引库」（WKWebView 焦点/月份 colspan/0.5px 线三项都更稳）；⑤**rebuild 并发锁独立先行**（修复 session_usage×手动刷新并发双跑 ON CONFLICT 累加翻倍的存量隐患，四个调用点全走 rebuild_locked）；⑦**视觉十二轮定稿（2026-10-12/13，详见 design-system「活跃度热力图」条目否决谱系）**：色阶=color-mix(in oklab) 两段式同色系派生；格子 13px 下限有界流式（无界拉伸曾被否、后以「下限+封顶」解禁）；**三档响应布局**——常规=胶囊横排+统计在网格下方；≥1020px（ResizeObserver）=头部三列栅格统计+左侧 256px 双列胶囊；16px 格子右边还剩 ≥220px 时统计改挂网格右侧（按栏宽 1–4 列）并在其上加「少→多」五档色阶。**格子固定正方形（2026-10-13 用户拍板）**：宽高同由 `--heat-cell` 决定，边长取 11–16px 里当前宽度放得下的最大整数，**16px 封顶（地砖禁令，最大化窗口也不得抬）**；到顶后主区收成内容宽、卡片保持列宽对齐兄弟卡，主区在卡内居中、余量左右均分（当日下午修订：限宽居中落地后卡片收窄比兄弟卡「少一截」，原「收成内容宽、空白留在卡外」作废；同日晚间再修：余量只留右缘左右不均，用户点名后改主区居中）。表格宽度按周列数算死；窗口任意拉伸不得把格子拉成长方形、不得让列与列宽窄不一；间距由 2.5px 改 3px 整数，避开非整数缩放下的 1px 分差。布局观察页面满宽哨兵，禁止观察 hug 后的主区（`width:max-content` 与 ResizeObserver 互改会抖动；超宽档 40px 回差）。此前「有界流式铺满卡宽 / 网格封顶 1280」收回；月份标签下置；用量页保持 fluid（第八/九轮 1080 阅读列试行后随宽模式落地反转；当日稍后随「资源管理五页居中限宽」拍板改 wide 1440，见上方同日条目）；⑥下钻与 agent 筛选原定二期，**同日用户拍板「第二期做上」提前实装**（usage_day_detail 点格浮层→setOpenSessionReq 直跳会话视图 + sessionScopeReq day 深链；usage_activity_agents day×agent 矩阵+筛选胶囊，胶囊口径下分档/活跃/峰值/连续全部按该 agent 重算、streak 限所选年并注明）。口径铁律：着色/活跃/streak 恒只算非 internal（official 订阅计入——订阅日也是真实使用）；「显示内部活动」开关只追加 tooltip 注记，永不改格子颜色与统计（与「开关只改展示分组」既有硬规则同构）；时间窗=自然年翻页与 range 彻底解耦（dsh v4 实证砍掉每日/每周/累计三态）；分档=非零天四分位（GitHub 官方 GraphQL schema 同构，对 170 倍偏斜免疫）；相邻档 ≥3:1 明确不作为目标（GitHub 自身 ~1.6:1），靠 tooltip 数字+图例 sr-only 档名+forced-colors 渐大圆点补偿；浅色主题最高档覆写 cta×l1（纯 cta 在近白卡底不足 3:1，ayu-light 实测 1.96:1），档差断言钉在 theme-contrast.test.ts。
- **AI 优化另存新技能：多源合成、名字权威、溯源不参与运行（2026-10-11 全方位摸底后拍板）**：◈ 优化弹层扩为去向二选一——原地改（开终端，现状不变）｜另存为新技能（勾选一个或多个源技能 + 写优化方向 → AI 合成出稿 → 人预览/再编辑 → 确认落库，两阶段与「适配到流水线」同管线）。要点：①新技能名是**权威参数**——预览输入框的值写回 frontmatter（AI 稿必带合法名，只当 fallback 会被静默压掉，两轮复审实证后改为 create_user_skill 落库前重写 name 行）；②source=ccode 不开新枚举（下游行为恰好全对：更新不提示、播种不覆盖、删除走备份）；③derivedFrom 溯源只存 skills.json 不进 frontmatter（compose 重写链会剥字段），纯展示（删除影响面/详情面板），悬空静默过滤，绝不做「源变则失效」的运行时判定；④一次请求一份稿——AI 认为该拆多份只能写进正文建议；⑤provides 由 AI 按职责声明、预览显形、provides-only 稿的 create 门槛已修；⑥provides 缓存 120s TTL 有界陈旧（技能页显式失效 + TTL 兜住技能页外的库变更：终端直改/定时草稿/agent 改库文件），防陈旧映射把缺挂载步骤持久化进 project.toml。多选合成是 N→1（人勾源 → 人确认一份库文件），不产生工作结构，不撞自动拆任务红线。
- **个性化技能接管流水线：占位引用 + provides 声明位（2026-10-11 全方位审查后拍板）**：技能名不再焊死在合同正文与前端行为键里。① 模板简报的 51 处按名引用改为 `{skill:锚名}` 占位（锚名闭集=内置技能名），TASK.md 渲染时按步骤挂载名单解析——provides 声明优先、名字精确匹配兜底，换技能后正文指令跟随，不再与「本步骤技能」段打架；空缺锚保留原样、StepSkillsChips 提醒（不拦截）。② SKILL.md frontmatter 新增 `provides:`（可顶替的内置位），前端行为键（文献同步/开读这一篇/Origin/文献雷达卡等）按占位判定，用户技能声明即点亮；「适配到流水线」AI 出稿顺带写 provides。③ 红线保持：选择必须人显式（禁智能路由/隐式推断）、验收真源仍是步骤合同与提货单（换技能不换验收）、无流程科研不得引入项目级技能池。④ 定时域仅文献雷达卡槽位化，inbox 候选/收件箱分类的深层过滤仍按名（后续分期）。
- **综述初稿复盘写进技能（2026-09-28）**：裁图只认块首题注并同栏取图，超过 4 块必须分行。正文数字与笔记不符时按原文改稿并回写笔记。Quarto 安装以 `quarto check` 为准；`--output-dir` 落进 `output/manuscript/` 时归位到 `output/`。材料名 `@` 写成 `\@`，子图引用写 `@fig-2(a–c)`。bib 标题 U+2010 在 Times 下会缺字，渲染前换成 ASCII 连字符。
- **评审沉淀只写下一步还没有的约束（2026-09-28）**：AI 起草对照下一步任务书、本步预期产物正文和审阅意见。已有句子、验收过程、补交上游文件不写。没有新约束时返回空，人留空即可。
- **审阅划选加进意见（2026-09-28）**：稿件阅读态划中文字后点「加进意见」，写下这一处怎么改，追加到同一个意见框。退回修改 / 按意见重写仍读这一框，不另开批注清单。已保存进项目后不再划选批注。Word 和 PDF 预览不能划选加意见。
- **审阅先等文件再显示（2026-09-24）**：有页签的步骤在 diff 到达前显示「正在打开…」，不先画 Git 对照。笔记和稿件改成左侧可搜索列表，不再横排标签。
- **保存后 help-wanted 仍进收件箱（2026-09-24）**：已合并、未归档的工作区也扫描 `.ccode/help-wanted.md`。补全文和授权不进下一步任务书，人从收件箱打开这份清单。
- **文献库同步在精读之后（2026-09-24）**：检索步不再放同步按钮。精读保存后，点同步先按 references.bib 重写 to-fetch.ris 与 endnote-import.ris 再打开。PDF 从同一行「打开 papers」拖到对应条目上。
- **endnote-import.ris 只归检索（2026-09-24）**：精读不把这份文件列为产物，不按 references.bib 整份重写。只追加 bib 里还没有的 DOI，已有记录保持原样。
- **精读交接给大纲（2026-09-24）**：`notes/handoff.md` 只写写作约束。补全文、登录、授权留在 help-wanted。大纲开工先读这份，不把验收摘要整段贴进 TASK.md。
- **精读不再等核心篇名单（2026-09-24）**：有 PDF 的全部精读，没有的按摘要记。图号认文本层图注。脚本和缓存不写项目根。已有课题保存流程后才更新任务书。
- **综述初稿必须交图或降级引用（2026-09-24）**：用图计划的「拼」要有 `figures/figN.png`，裁不到写「见 Fig.n」和 `figures/README.md`。正文含「待绘制」则机器验收不通过。已有课题保存流程后才更新任务书。
- **定时巡检的运行配置按写盘范围标注（2026-09-29）**：Codex 无附注（`-s workspace-write`，只写课题目录）。Grok 写「会批准全部操作」（`--yolo`）。其余能跑的写「按该工具默认权限写文件」。Qwen 仍禁选。文献雷达选 Codex。
- **定时巡检不挂步骤（2026-09-29）**：新建和编辑都不再有「关联步骤」。新命中只进雷达。旧日程保存时清掉 `linkedStep`。步骤圆点和雷达卡片不再写「产物可能过期」。
- **检索第 6 条把 RIS 和题录拆开（2026-09-29）**：原文「把 to-fetch.md 转成 题录同时写入 included.json」是两句粘在一起。现为转成 `papers/to-fetch.ris` 与 `papers/endnote-import.ris`；同一批已纳入、缺全文的题录写入 `included.json`；pending 只留 `included.json`。人工事项「配置学术检索 MCP」写明本机 Consensus 已填密钥时可跳过；Undermind 仍要登录。已有课题不自动改写；「综述流程测试」的档案卡与各工作区副本已改这一句。
- **开工检查不误拦精读（2026-09-24）**：工具合同只比所选技能，产物名单增减不挡开始。技能要读的文件若是本步预期产物，不报上游没有。
- **开工先记下本步要读的文件（2026-09-24）**：点「记下并开始」先提交命中本步输入的未存改动，再开工。不再为这些文件二次确认，也不在开工弹层提醒与本步无关的改动。项目页黄点仍可展开后存进历史。
- **验收账本不计入未存入历史（2026-09-24）**：项目页「N 处改动未存入历史」不数未跟踪的 `.ccode/acceptance-log.jsonl` 和 `.lock`。这是保存时 Mesa 自己写的账本。已跟踪的改动仍提醒。
- **保存后收起审阅意见（2026-09-24）**：已保存进项目后不再显示退回意见框。沉淀的 AI 起草改读主仓里这一步的合并提交。未做 Mesa Dev 实机验收。
- **审阅文件目录可收起（2026-09-24）**：文件页对照长行换行，目录默认收起，顶栏开关。窄窗口仍是抽屉。未做 Mesa Dev 实机验收。
- **审阅各步同一套页签（2026-09-24）**：检索是清单／过程／文件，写作是笔记或稿件／过程／文件，实验是结果／过程／文件。文件页只留 Git 对照，顶部不再列非 Git 产物。验收摘要和复现只在结果页。「过程」只放本步记录（筛选记录、精读进度、章节状态、引用核对、运行清单、清洗清单、help-wanted）。脚本和缓存留在「文件」。
- **审阅意见不随文件刷新回填（2026-09-24）**：`.ccode/review-notes.md` 只在打开这一步时读进意见框。文件列表变化不再重读，删掉的字留空，直到退回时才写回。
- **检索审阅不摊过程文件（2026-09-24）**：纳入清单和待获取留在主面。`artifacts/api-cache`、`.py`、`scripts/`、`.gitignore`、`included.json` 在收集非 Git 产物时跳过，不进顶部清单，也不随保存带回项目。文件留在工作区。右侧「过程」默认折叠。
- **期刊缩写用 ISO 4（2026-09-24）**：每个缩写词后加句点。检索步只查 JabRef 的 ACS 等五张表，不查 UBC。UBC 有而五张表没有的，写入 `src-tauri/resources/journal-abbreviations.csv`。除本课题缺的 9 个外，另补化学与能源常见刊（Nature Electronics、Nature Sustainability、Nature Chemical Engineering、Nature Synthesis、Communications Chemistry、Communications Engineering、npj Flexible Electronics、Science Robotics、Chem Catalysis、Cell Reports Physical Science、Journal of Energy Storage、Materials Today Energy、Materials Today Nano、Small Methods、Advanced Powder Materials、Science Bulletin、Science China Chemistry、Science China Technological Sciences、Battery Energy、Carbon Energy、Next Materials、Energy Storage、Electrochemical Energy Reviews、Energy Material Advances、Energy Advances、Sustainable Energy & Fuels、Green Energy & Environment、Fundamental Research）。Joule、Chem、Matter、InfoMat、SusMat、EcoMat、Next Energy、The Innovation、Research、Engineering 在 UBC 也没有，不编。Frontiers in Batteries and Electrochemistry 公开表都没有，按 Frontiers 同系列写成 Front. Batteries Electrochem.。一词刊名的缩写写全称，同步时 J2 也写。已生成的旧 RIS 下次点同步才重写。
- **同步不打开目录（2026-09-24）**：同步到 Zotero / EndNote 只交题录。自动打开会落到检索工作区的 `papers/`，Finder 分栏把 `~/ccode/workspaces` 整条摊开，也不是课题 PDF 落点。PDF 由「打开 papers」打开课题根。
- **Zotero 与 EndNote 的 RIS 分标签（2026-09-23）**：下一次检索各写一份。Zotero 的 `to-fetch.ris` 期刊全称只写 `T2`、缩写只写 `J2`，不写 `JO` 和 `N1`。EndNote 的 `endnote-import.ris` 页写 `SP`、起始页码写 `M2`、文章类型写 `M3`，不写 `M1`。已生成的旧文件不改写。纳入追加也按目标文件选标签。定稿的 `zotero_rtf.py` 与 `bridge.py` 同样分开。未在 Zotero 或 EndNote 里点过导入。
- **学术检索 MCP 配好且已登录才自动勾上（2026-09-23）**：检索步「配置学术检索 MCP」在 Consensus 与 Undermind 都已添加、Consensus 密钥已存、Undermind 已登录时自己勾上。缺哪一项，步骤卡上写一句现状。登录态只认 CLI 状态和钥匙串账号名，不读令牌，也不把 Mesa 体检的 401 当成已登录。人手取消过的保持取消。未做 Mesa Dev 实机界面验收。
- **付费墙事项就地登录学校账号（2026-09-23）**：检索步「下载付费墙文献全文」展开「待获取」后出现「登录学校账号」，跳到设置 → 网络。收起时不显示。登录仍只在设置里完成。未做 Mesa Dev 实机界面验收。
- **待确认拍完自动勾上（2026-09-23）**：检索步「核对待确认篇目」在 `included.json` 已有篇目、且每篇都是纳入或排除时自己勾上。空清单和空白判定不算拍完。人手取消过的保持取消。步骤卡和检索评审清单同一口径。已有项目不改档案卡。未做 Mesa Dev 实机界面验收。
- **EndNote 导入带上卷期页和作者全名（2026-09-23）**：检索和精读有 DOI 时向 Crossref 取作者全名、期刊、卷、期、页、日期、ISSN、摘要、关键词、期刊缩写，写入 `references.bib` 和 `papers/to-fetch.ris`。OpenAlex 只补 Crossref 没有的摘要和缩写。没有的字段留空。检索写 `papers/endnote-import.ris` 时一次写全。EndNote 2025 的 RefMan RIS 过滤器里：页是 `SP`，起始页码是 `M2`，文章类型是 `M3`，期刊缩写是 `J2`。缩写按 ISSN 查 NLM Catalog，没有再用 Semantic Scholar 的期刊别名。点「同步到 EndNote」只打开这一份，不再重新检索。定稿自动交差仍只转 bib，不联网。未在本机 EndNote 里点过导入。
- **定稿同时交 EndNote 与 Zotero 两份域稿（2026-09-28）**：润色与定稿、学位论文格式与定稿、期刊格式适配都交 `output/endnote.docx`（`ADDIN EN.CITE`，人点一次 Update）和 `output/zotero.docx`（`ADDIN ZOTERO_ITEM CSL_CITATION`，人点一次 Refresh）。不再按「文献库」二选一，也不再交 `output/zotero.rtf`。未匹配键不交 docx。LaTeX 不交。写作源稿仍是 `[@键]` 与 `references.bib`。已有课题的档案卡不自动改写；下一轮开步用新任务书才带上这两份。
- **Zotero 与 EndNote 都能导入、同步、交稿（2026-09-22）**：导入在文献来源（Zotero 读库；EndNote 用导出的 XML/RIS，不读 .enl）。同步在待获取清单（同步到 Zotero / 同步到 EndNote）。交稿口径已由 2026-09-28 改为两份域稿同时交。写作源稿仍是 `[@键]` 与 `references.bib`。
- **文献库把 Zotero 与 EndNote 收成同一种选择（2026-09-22）**：项目设置「文献库」为不使用 / Zotero / EndNote，一篇只接一个，管导入和同步。定稿交稿已由 2026-09-28 改为两份域稿同时交。写作源稿仍是 `[@键]` 与 `references.bib`。
- **英文综述的库同步只留一处（2026-09-22；2026-09-30 改按钮名）**：综述检索不默认写 `papers/zotero-sync.md`，精读按钮是「同步到文献库」，不再叫「导入到 EndNote」。文献来源选了 Zotero 才挂 `zotero-sync`。EndNote 交差只在润色定稿交 `output/endnote.docx`，人点一次 Update，不叠 RIS 导入和同步报告。科研论文和毕业论文的精读导入保持原样。
- **引用样式按 PDF 推荐，EndNote 改动经确认写回（2026-09-22；2026-09-28 改为流程线行内选定）**：不再默认 IEEE。样式改由人在流程线上选具体形式（编号方括号/上标、作者-年两种），「按期刊」可列 `references.bib` 里出现最多的刊名或自己填。`citation_style.py` 的「选定：」写入口已不在流程里，脚本仍随技能分发、老档案兼容。`output/endnote.docx` 仍是域稿，人点 Update 排版，Export Traveling Library 由人把文献抄进自己的库。人改过的 Word 由 `sync_docx.py` 出报告，只有接受的删除和新文献写回 Markdown 与 `references.bib`。细则 `conventions/pipeline.md`。未在本机 EndNote 里点过 Update。
- **目标期刊从初稿步起就落盘、下一步自动沿用（2026-09-28）**：任何步骤在「更换引用样式 → 按期刊」里选定刊名，都写 `submission/target-journal.md`（来源记「沿用已定」或「本次选定」）；打开面板时按「工作区 → 项目根」顺序读回，已定刊名显示成「沿用已定：X」按钮，不再重问。此前只在「润色与定稿」步写、且沿用按钮读的是已无人写入的 `manuscript/citation-style.md`，等于每次都重问。
- **引用样式改了要能看出落没落（2026-09-28）**：点选时记下改前 `manuscript/citation.csl` 属于哪一类（数字制/作者-年，`styleFamilyOf` 判 `citation-format` 与 `citation-number` 布局），人再打开这一排时重读比对；样式文件没变就用行内提示说「可能只重渲了 PDF」，不谎报成功。`citation.csl` 不进 `expectedArtifacts`：从没选过样式的稿子会被机械门卡住。
- **想法卡片接回上次对话（2026-09-29）**：同一张想法卡再点「聊想法」接回归在这张卡上的最近一次会话，没有才新开。「沉淀进任务书」仍只在这一步开工前出现。
- **初稿开工时问正文字体（2026-09-29；2026-09-30 改到工作区）**：综述、论文、学位论文初稿在开工后、第一次渲染前问一次：默认英文 Times New Roman、中文宋体。不做成话题种子，也不放进「跟 AI 商量一下」——那条会话只允许改任务书和项目规则里点名的行，写不了 `manuscript/reference.docx`。`manuscript_font.py` 写入 YAML 的 `mainfont` / `CJKmainfont`，并生成 `manuscript/reference.docx` 与 `manuscript/typeface.md`，两份都是初稿步预期产物。PDF 走 xelatex，Word 必须带 `--reference-doc`。本机没有这套字体就停。定稿沿用 `manuscript/typeface.md`。
- **完结文件在项目卡，全部步骤保存后才出现（2026-09-29）**：流程里有定稿步，且每一步都已保存进项目，项目卡才列出完结文件。后面追加的步骤还没完成时不出现。顺序是最终稿、可改源稿、图、文献来源、核对与修改、精读笔记。工作区里这一轮的文件优先于项目里的旧同名文件。点开到文件页。`output/figures/` 和样式文件不列。
- **域稿带上正文拼图，渲染副本不进产物清单（2026-09-29）**：`cite_docx.py` / `zotero_docx.py` 把 `![说明](../figures/figN.png)` 嵌进域稿，说明里的 `[@键]` 仍是引用域。找不到图或读不出尺寸就不交 docx。`output/figures/` 是 Quarto 为普通 Word/PDF 复制的同一张图，非 Git 产物评审不再列出。
- **审查条目在步骤上点，点完接回对话（2026-09-29）**：润色、定稿、期刊格式、返修、LaTeX 定稿的「逐条决定审查报告」，以及综述润色的「逐条裁决」，在步骤行内逐条点接受、拒绝、修改，也可以全部接受，写回报告。全部点完后点「让 Agent 按决定继续」，才勾上这一行并接回原来的对话。去评审不写入这些决定，稿件在且 Agent 没在出字时就出现。域稿两行收成可选「换样式时打开域稿」，只说明打开哪一份、在 Word 里点 Update 或 Refresh；不挂同步到 Zotero / EndNote / 打开 papers。
- **内嵌终端补齐四项协议（2026-10-10）**：对照 Codex / Grok / Gemini / Qwen / Kimi / OpenCode 的公开终端实现。① Kitty 键盘只应答 flags 5，不宣布松开；子进程推了非空 flags 后功能键与带修饰键走 CSI-u，弹出则恢复。② OSC 8 只开 http(s) 与 mailto；OSC 52 限长后写入系统剪贴板。③ 运行中「修改」改为「本次」浮层，不撑高 xterm。④ Kitty 图形到了才在右下角预览，不把 `TERM_PROGRAM` 改成 Ghostty 或 Kitty。Sixel 只从文字流拿走、不解码。细则 `conventions/terminal.md`。未做 Mesa Dev 实机界面验收。
- **换引用样式时四份成稿一起重做（2026-09-29）**：定稿开工先问沿用初稿编号还是改成目标期刊。换期刊读作者须知，并从 `references.bib` 取该刊最近 2–3 篇综述核对；库里没有或两边不一致就停下来问。选定后重渲 PDF 和普通 Word，并重新生成 `output/endnote.docx` 与 `output/zotero.docx`。初稿仍固定编号，不问格式。
- **引用格式只在定稿步定，初稿固定编号制（2026-09-29）**：三套模板的起草步（综述初稿、论文初稿、学位论文初稿）**不再挂「更换引用样式」**——初稿步没有讨论种子、没有决策项，五个全局设定（综述角度/目标篇幅/读者与文风/去向/综述深度）也不含引用格式，所以「跟 AI 商量一下」这条路本来就不管格式；唯一能定格式的地方是流程线选择器。去掉后初稿按编号制渲（YAML 写 `csl: citation.csl` 并放随包 `ieee.csl`），各起草步简报写明「引用格式在定稿步的『更换引用样式』里再定，这一步不装选择器」。定稿步保持「更换引用样式」（空落点纯脑力事项）。
- **原「确认引用样式」形态已回退（2026-09-28 提出，2026-09-29 撤）**：曾把三套定稿步（综述润色与定稿、科研论文润色与投稿准备、毕业论文格式与定稿）改成「确认引用样式」，带核实面板、`manuscript/citation-confirmed.md` 落盘、绑定 csl 版本，并新增 `decisions_cleared` 完成判定。该口径已整体删除（含 `isCitationConfirmTask`、`citationConfirmDoc`、`citationConfirmChecks`、确认面板与相关测试）——引用样式只有「更换」一种形态，`isCitationStyleTask` 认新旧标题（「更换引用样式」/「填写引用样式」），流程线标签统一走 `humanTaskLabel`。
- **未裁决的 [待核实] 拦住定稿（2026-09-28）**：润色步 agent 按 `[待核实]` 与 citation-check 的「疑似编造/元数据存疑」列全 `manuscript/verification-decisions.md`，**裁决与依据两栏留空、不得代填**（代填等于替人拍板）；人工事项「逐条裁决」走新完成判定 `decisions_cleared`——每条 `- … 裁决：<非空>` 都填、且无「待裁决」才算完成。与 `no_placeholders` 分开的理由：后者认的「待填/待确认/[待补/TODO」在正文里是正常行文，拿它判会把这一步误卡死。新增判定同时改 `types.ts`（两处联合类型）、`normalize_human_completion`、`HUMAN_COMPLETION_LABELS`、`task-md.ts` 与 `HumanTasksList` 的文案。
- **科研论文加大纲，改稿先出审查报告（2026-09-22）**：科研论文在结果分析与初稿之间增加「论文大纲」，产出 `manuscript/outline.md`。其余五套模板不增步骤。分析结果写「## 结论条目」；精读/开题写「## 已批准问题与范围」，实验设计写「## 已批准设计」，后续任务书只执行已批准的句子。初稿与 LaTeX 章节写作另写 `manuscript/section-status.md`（允许集 + 每节状态），不拆成八个写作步骤。润色、学位定稿、LaTeX 定稿、期刊格式、返修的科学改动先写入审查报告，人逐条写成接受、拒绝或修改后才改稿；科学改动与措辞分开。步骤卡显示报告自述的质量状态和待核实/待确认计数。已有项目不改档案卡。同名步骤的交付文件变了，整套追加会被拒绝，避免把大纲插到末尾或悄悄换掉正在用的任务书。新课题应用模板才带上。细则 `conventions/pipeline.md`。未做 Mesa Dev 实机界面验收。
- **Grok 推理强度可多选、开场只注一档（2026-09-23）**：网关思考档勾多档，存成 `low,high,xhigh@high`（`@` 后是开场默认；单词旧值仍是单档）。启动只把默认档写进 `default_reasoning_effort` / `--reasoning-effort`。设为全局把勾选档写成该模型的 `reasoning_efforts` 菜单，会话里切换。斜杠串和拼写错误丢掉。中转目录把模型标成 `supports_reasoning_effort = false` 时改回 true。菜单仍只走设为全局（overlay 放不进 `[model.*]`）。未做 Mesa Dev 实机点选。
- **Grok 设为全局写出推理强度菜单（2026-09-22）**：自定义端点的 `/v1/models` 不带 `reasoning_efforts` 时，Grok 1.0.40 不出 `/effort`。`[models].default_reasoning_effort` 只是默认值。`patch_grok_config` 对每个绑定模型写 `[model.<id>]`：`supports_reasoning_effort = true` 与四档 `reasoning_efforts`（`value`/`label`/`description`，对齐内置 grok-4.6）。字段写成 `{ effort = "..." }` 会被整段丢掉。已有菜单不覆盖。2026-09-23 起显式 false 改回 true。启动注入的 GROK_CONFIG overlay 仍放不进 `[model.*]`，菜单只走设为全局。未做 Mesa Dev 实机点选。
- **Quarto 成稿曾默认编号引用（2026-09-22，同日改为按 PDF 推荐）**：不写 `csl` 时 Quarto 会走芝加哥作者-年。编号样式仍随包为 `ieee.csl`，作者-年为 `author-date.csl`，但不再默认套上。人选定后才写 `manuscript/citation.csl`。源稿仍是 `[@bib键]`。
- **人工精读修改进得了下一步（2026-09-20）**：两道口一起补。① 文件页沉浸阅读入口对称化：PDF 与 `.md` 笔记行（目录树行 + 搜索/筛选平铺行 + 预览工具条）都能 ⺆ 进阅读区，md 走 `reader_for_note` 配对（无配对 PDF 就报错不硬进，仅摘要笔记仍无阅读区——纯笔记模式未立项）；配对回退层从「只扫 project.toml 登记 paper 资源」放宽为也扫 `papers/` 顶层（agent 直下全文没走登记通道也能配）。② 开工确认弹层新增未存进历史软门：未提交改动与本步 inputs 相交 → 列文件 + 就地「存进历史」（只提交命中子集，消息「开工前存档」）+ 二击开工；不相交仍只是主仓提醒行。场景：精读步合并后在阅读区改笔记，未提交就开综述大纲——工作区从基准 HEAD 建树，人工修改静默进不去。死代码 NotesListSection/DataListSection 一并删除。细则 `conventions/step-panel.md`。未做 Mesa Dev 实机界面验收。
- **停工门按步骤从合同派生**（2026-09-19）：六套模板的 TASK.md 都走 `decisionPolicyBlock`。必须停的来自硬暂停决策、先报再问、开工前/执行中必做人工事项、格式适配的样张。可选收尾（如沉浸阅读）不算中途停工。批次提交不是停工。开步首条与「继续」同一句。不靠自动拆任务或自动连发「继续」。已有项目改任务书或下一轮开步才带新口径。细则 `conventions/pipeline.md` / `step-decisions.ts`。
- **精读流程线不再问文献库交付**（2026-09-19）：三个胶囊不是执行钮，和检索步「同步到 Zotero」抢同一件事。Zotero 进库只留待获取那一颗；`libraryExport` 只保留 EndNote，问在项目设置（无精读才问投稿适配）。zotero-sync 只跟 `lit_source`。
- **精读步不再挂「继续精读笔记」人工事项**（2026-09-19）：那是说明书，不是收尾活；占主干、写「验收后」却排在去评审前。入口只留笔记/PDF 上的「⛶ 沉浸阅读」。文献库交付仍问在精读、可选、不挡去评审。已有课题档案卡同步删这一条。
- **技能「副本需同步」必须有按钮（2026-09-20）**：预览头「内置」旁的「副本需同步」是 copy 分发漂移（Cursor/Grok），原先只在行内 ⋯「重新分发副本」，用户找不到更新钮。预览头与列表行都加「同步副本」走 `resync_skill_copies`。内置种子新版仍在页顶「查看差异 → 备份并采用新版」。新内置技能只在启动播种，须重启 Mesa Dev。
- **综述用图从笔记铺到初稿（2026-09-20）**：用户：拼图不能初稿临时想；随后要自动从 PDF 裁图拼板、美观交给 agent。精读记可引用图 → 大纲用图计划 → 初稿挂 `review-figures`（PyMuPDF 按题注裁切 fail-closed，脚本组 panel 写 figures/，裁失败降级为「见 Fig.n」）。不新做裁图 GUI。已有笔记不静默补图号。细则 lit-notes / review-framework / review-figures。
- **精读可选区继续精读（2026-09-20；2026-09-30 改按钮名）**：用户要在文献库按钮底下加「继续精读笔记」。不是人工事项、不挡评审。与「同步到文献库」同一套复选框+右侧按钮。保存进项目后点「去笔记夹」打开文件页 `notes/`（不替你开某一篇 PDF），再点笔记行 ⛶。英文综述大纲、毕业论文开题、科研论文实验设计的 inputs 都含 `notes/`；人改过的笔记靠未存进历史软门进下一步。细则 `conventions/step-panel.md`。
- **文件类评审对齐检索/精读页签**（2026-09-20）：用户发现综述大纲仍是 Git 双栏，随后否决「对照改动」抽屉（过时）。检索/精读/大纲同一套基础检查旁页签：清单或笔记/稿件／过程／文件；默认内容页，Git 只在「文件」。`help-wanted.md` 进过程组。同日补齐：`survey/` `submission/` `rebuttal/` 进稿件主面，渲染 PDF 不抢源稿；六套模板含返修每步分档 + files 档产物能进主面有单测守。
- **评审壳增加 files 档**（2026-09-19）：用户发现精读评审套了实验验收壳。分流改为 screening / files / acceptance / default。精读与写作看分组文件后保存进项目；实验/清洗/EDA 才有验收摘要和接受/退回。六套模板按产物判定，不按步骤名各做一页。
- **精读笔记禁止摘要灌装交差**（2026-09-18）：叙述用中文，术语可留英文原词，禁止整段粘贴英文摘要；未读完不生成占位文件（否则界面标已读）；机器验收只管 index 覆盖，不要求每篇都有 `notePath`。TASK 简报不得写「每篇产出笔记」当完成标准。技能与三套精读模板同步。已有项目下一轮开步才带新简报。细则 `conventions/pipeline.md` / lit-notes 技能。
- **机构访问通道=人登录一次、系统复用会话（2026-09-16）**：付费墙全文获取不做「AI 拿学校账号自动登录」（MFA 过不去、SSO 密钥敏感、脚本式批量下载会被出版商风控连坐全校）。用户在设置 → 网络「机构访问」配 EZproxy/OpenAthens 前缀 + 在独立登录窗自己完成 SSO（含 MFA），后端 `inst_access.rs` 读登录窗 Cookie 落 0600 `inst-session.json`；`fetch_paper_fulltext` 阶梯 = 开放直链 → DOI 合法开放副本（Unpaywall/OpenAlex）→ 机构通道（前缀改写 + 会话逐跳注入 + 落地页 citation_pdf_url 提取）。入口三处（to-fetch 清单/雷达来源行/watch-followup 待办），只由人逐篇触发，无头不携带会话。同日夜修订：窗口点 PDF 不得主框架导航（Wiley/ACS epdf 是图片阅读器，WKWebView 内联 PDF 也像跳进一张图）——拦住走下载漏斗；开窗 about:blank 刷浅底防黑屏。细则 `conventions/pipeline.md`「机构访问通道」/ `safety.md` 会话罐。未做 Mesa Dev 实机界面验收。
- **启动注入切聊天要立刻「进行中」（2026-09-14）**：带首条指令的新会话启动同时拉起聊天 `pendingReply`。从终端切到聊天，会话文件还没落盘也要显示正在回复、发送钮变进行中；TUI 开屏不算这一轮已经说完。纯逻辑 `tab-working.ts` `onPtyWorkingSilence`。
- **Codex Shift+Enter 换行（2026-09-15）**：内嵌 xterm 对 Shift+Enter 仍发 `\r`，Codex composer 当成发送。键盘层改写为 kitty CSI-u `\x1b[13;2u`。细则 `conventions/terminal.md`。
- **Codex 网关不要关 `features.apps`（2026-09-15）**：0.154 上 `-c features.apps=false` 会把用户 HTTP MCP（Consensus / Undermind）收成 `mcp__<名>` 占位，调用即 `unsupported call`（密钥已注入、端点可达也一样）。网关只关内置插件 `plugins.codex-app-tools@openai-bundled.enabled=false`，仍注 `web_search=disabled` / `service_tier=auto`。禁止 `enable_mcp_apps`。远程 MCP 不要默认写长 `startup_timeout_sec`（恢复会话会等满超时才画 TUI）。细则 `conventions/safety.md`。
- **MCP 密钥栏由 Mesa 注入（2026-09-15）**：引用 `$VAR`/`${VAR}` 的 MCP 在表单给出密钥栏，值存 `<config>/ccode/mcp-keys.json`（0600），清单与各 CLI 配置仍只留引用。体检 `expand_host_value` 与 Agent 启动（PTY / 无头）注入该表；系统环境是回落。Consensus 把密钥误填进 `${ak_…}` 变量名时，保存自动改回 `Bearer ${CONSENSUS_API_KEY}` 并收进密钥表。细则 `conventions/safety.md`。
- **检索步学术 MCP 只留入口（2026-09-15）**：可选事项「配置学术检索 MCP」不写就地小字（候选库怎么并进本步、认证状态）。只留 Consensus / Undermind 预设入口和「去终端登录」。悬停 title 仍说密钥/OAuth。不配也能用 OpenAlex/Semantic Scholar。MCP 仍是 Agent 用户级分发。细则 `conventions/pipeline.md`。
- **检索步学术 MCP 就地给做法（2026-09-14）**：可选事项「配置学术检索 MCP」不再只剩勾选。认证做法：Consensus 在 MCP 页填 API 密钥（不必设系统环境变量）；Undermind 登录在 CLI 里，Mesa 体检 401 也正常，须先「去终端登录」（空会话、不注入检索）——点「开始」会直接干活。预设入口打开 MCP 页表单。流程线小字已撤，见上条。
- **商量过写在按钮文案上（2026-09-14）**：流程线「跟 AI 商量一下」在能接回本步上次认领会话时改「继续讨论」（同款线框，不用强调色），点下去 resume 那条会话（不注入开场、不另开一轮）；接不回仍是「跟 AI 商量一下」。TASK.md 有正文时只用强调色字、不加框。细则 `conventions/step-panel.md` / `pipeline.md`。
- **创建设定屏交付字段分级（2026-09-14）**：选完模板后的设定屏只填项目全局设定。稿件载体问在会换正式稿的步骤（期刊格式适配 / 返修），不在综述/论文写作步问——那些步仍出 Markdown。文献库交付问在精读（无精读才在投稿适配）；Origin、Blender 问在用得上的那一步且不挡主动作（结果分析 / 实验设计或研究方法；综述不问 Blender）。答案仍是项目级 `科研工具/*`。文献从哪来仍只在检索步。流程编辑器仍可改。细则 `conventions/pipeline.md` / `step-panel.md`。
- **「跟 AI 商量一下」直接进终端（2026-09-12）**：检索等步骤点入口后自动启动，用项目 Agents 页的默认 Agent 和绑定，不是上次终端连接。没设项目默认才停在启动栏。不再带开右栏 TASK.md 预览。看任务书用流程线「预览/编辑 TASK.md」。撤回 v3.77「开聊自动带开草稿预览」在这条入口上的行为。细则 `conventions/pipeline.md`。未做 Mesa Dev 实机界面验收。
- **项目内新会话走 Agents 名册（2026-09-12）**：＋新对话、跟 AI 商量、聊想法、问 AI（带了项目默认时）解析 `projectAgentLaunch`：有项目默认 Agent 且这家有连接则直接启动该绑定（绑定已删回落该家第一条）。未设项目默认才回落问 AI 勾过的「设为默认」，再否则弹层选。⌘/Ctrl 点仍强制重选。编程进入工作树同一口径。不沿用 `ccode.lastLaunch`。未做 Mesa Dev 实机界面验收。
- **文献来源单一触点收回流程线（2026-09-12）**：添加项目不再问「文献主来源」。文献从哪来只在检索步「确定文献来源」写 `lit_source`（search / zotero / folder）；选 Zotero 才给检索/精读步补 `zotero-sync`。稿件载体、Origin、Blender、文献库交付仍是项目工具合同；问在用得上的那一步或「编辑研究流程」，不在创建设定屏。旧 `科研工具/literature` 写回时剥掉。EndNote 导出走 folder（放入 `papers/imports/`）。细则 `conventions/pipeline.md`。未做 Mesa Dev 实机界面验收。
- **普通目标副本两步清理（2026-09-11）**：工作副本与历史冻结版本分两次、各需确认；清理后保留任务与接受账本，禁止从已删副本续跑，只能从当前项目重新开始。中途失败保留恢复单与「继续清理」。不得删除仍被其他项目或运行引用的目录；中断后待删目录被外部修改或替换则拒绝继续删除。归档确认须写明归档不等于清理、副本仍占磁盘；待验收可归档（主列表不再提醒），未完成接受或未完成清理不得归档/恢复。细则见 `conventions/review-freeze.md`。未做 Mesa Dev 实机界面验收。
- **普通目标卡摘要与详情分层（2026-09-11）**：卡面标题限两行原文，副行合并状态、Agent 与数量型写回摘要；已采纳文件和声明输出范围分别计数。点「详情」展开为任务卡：要求 / 成果 / 历程分栏，底栏归档与释放副本；同一段原文只出现一次。已完成目标的返修降为辅助操作，待验收/继续/开始的优先级不变。只改展示，不生成 AI 标题、不覆盖存储目标、不改变传给 Agent 的指令或接受契约。细则见 `conventions/design-system.md`。
- **普通目标验收弹层稳定性（2026-09-11）**：首次清单、保护路径和工作环境合并呈现，外框受视口约束、正文独立滚动。打开期间固定所审版本；目标列表轮询不得因 Run 对象重建而重载评审、替换勾选或切换预览。关闭重开读取当前版本，采纳仍携带原 `expectSeq` 并由后端判定版本漂移；读取失败不伪装空成果。细则见 `conventions/review-freeze.md`。
- **可靠性收口：原版本接收与中断恢复（2026-09-11）**：普通目标接受前持久化原版本、选择、前后哈希、备份及人工决定，文件/账本/目标状态/摘要逐阶段恢复；已完成文件阶段不因后续用户编辑而重写。恢复原文件先标 rolling_back，重启后不能误继续接受。列表从原 Run 的恢复单找回入口，未完成不得归档/返修。科研非 Git 产物改为评审时冻结的完整哈希副本，合并要求 Git SHA + 产物 token；合并前保存父提交与接收计划，中断只定位原合并，不猜最新版本。归档必须确认 ignored 产物已安全保留。详细边界见 review-freeze.md / pipeline.md；此条替代历史「实时扫描带回」与「只提示重复采纳」实现口径，不扩展编排功能。

- **设置分类常驻（2026-09-11）**：设置页恢复左侧分类/右侧内容，常用与管理所有分类常驻；取消横向描边芯片和高级总折叠，选中分区只显示静态标题。布局按设置区实际宽度响应，窄窗口导航上移而不隐藏分类；存储与诊断按当前分区加载，旧折叠存储不删除但不再消费。收件箱分区跳转、可更新提示、各设置保存及安装/诊断操作保持原语义。细则见 `conventions/design-system.md`。
- **科研工具与步骤交接（2026-09-11）**：保留六套模板，以 settings 中显式工具偏好扩展现有步骤合同，不建独立编排/自动路由。来源与库交付分离；Origin 仅 Windows、EndNote 仅文件桥/人工插件、Blender 仅可追溯示意并保留后台重建。Zotero 采用只读在线内存快照，增量导入独立候选并登记引用资源；已有 citekey 不自动重写。模板追加同时核对同名交付，旧模板/技能升级先看差异并人工确认。复现输出/脚本合同统一；上游科研验收可引用但不自动放行新的执行，文件合并与科学批准继续分离。具体安全与验收边界见 conventions/pipeline.md、conventions/safety.md。


- **全局内容卡按所在画布派生（2026-09-11）**：统一范围从项目扩到工作台/连接/技能/MCP/定时/用量/设置及展开子卡。`.ccode-well` 共用「工作面基色 65% + raised 35%」不透明混色；`PageFrame data-surface` 区分 canvas 与 workspace（rail2），独立 canvas 抽屉/覆盖层重置继承。CSS 放 components 层，不压住 hover/选中工具类。按钮、输入框、语义色、浮层外壳及代码/diff/PDF/xterm 不纳入刷底；不把透明列表强行卡片化。覆盖此前仅项目页的固定 rail2 配方，细则 `conventions/design-system.md`。
- **普通目标区聚焦当前动作（2026-09-11）**：无流程科研与办公共用紧凑目标清单，页头不重复卡片标题，待验收优先；单一状态不重复分组，只有第一项可执行动作高亮。历程按需展开、已归档默认收起，归档确认与恢复、重试复用隔离副本、冻结验收契约均不变。科研流程步骤和编程工作树不进入本改动面；视觉细则见 `conventions/design-system.md`。
- **项目卡片底色统一派生（2026-09-11）**：项目实际画布为 `rail2`，内容卡一律共用 `.ccode-well` 的 `rail2 65% + raised 35%` 不透明混色；科研步骤/流程带/工作区与编程工作树、普通目标、资源面不再各取 inset/strip。深浅与自定义主题同一配方，连线遮罩同色，嵌套不累积透明度；按钮、状态与选中态不纳入统一刷底。细则 `conventions/design-system.md`，替代 v3.247 的深浅分配色口径。
- **普通目标有效环境与成果上下文绑定（2026-09-11）**：context.json 不只是提示词摘要；保存实际传入文本、隔离文件清单、项目规则参考、知识摘要与点名技能库/Agent 副本完整摘要，读取关键材料失败或点名技能未同步拒绝开工。返修上下文独立存储，结果快照带 contextId，不能用下一轮上下文解释上一版成果。明确未封存 CLI 全部有效指令和外部工具状态，不宣称 Agent 实际用了某技能。
- **科研验收按版本而不是工作区名字（2026-09-11）**：科研/自由目标共用来源解析与面板，人工接受绑定 Project + 结果版本 + 来源指纹 + 证据文件；复现记录绑定同一来源并记录独立结果指纹。来源/结果变化后不得沿用；归档回落项目根只表示当前版本，不冒充历史复现。Git 接受与科学接受仍分开。
- **人工项目知识可修订与失效（2026-09-11）**：仍存 memory.md，不做向量库或自动记忆；结构化块有来源、文件指纹、状态、替代关系及依据。项目设置可人工新增/修订/作废/停用旧自由文本；版本检查+文件锁+历史备份，旧内容不丢。有效知识最新优先，来源漂移或超过校验预算只提示待确认，不当作当前结论注入。
- **有界大文件与显式可审状态（2026-09-11）**：输入复制前预检，保持 512 MB/20,000 文件隔离上限；普通结果默认单文件 64 MB/总 512 MB，人确认后允许本 Run 单文件 1 GB/每版总 4 GB。冻结、备份、写回按流处理；新 Run 冻结失败不降级为实时采纳，旧 Run 兼容单列。收尾重新核对部分成果，无内容变化不增版本；readiness 由事实派生进评审 DTO，不拿退出码或执行次数冒充结果状态/版本。
- **办公成果审阅不冒充格式验证（2026-09-11）**：幻灯建议同次输出同名 PDF；评审只配对同一结果集合中的 PDF，不从别处猜旧预览。可打开原文件或定位；配套 PDF 是独立文件，Mesa 不自动证明 PPT/PDF 一致。文本预览截断必须提示，切换文件不能残留上一份正文/错误。

- **项目 Agents 保留两列（2026-09-11）**：按紧凑名册样式收敛信息层级，但沿用原两列与窄屏单列；默认入口常驻、连接名与模型分行、管理连接是跳转而非本页配置表单。只改展示，不改默认 Agent / profile 解析、目标归属或分配入口。视觉细则见 `conventions/design-system.md`。
- **项目可以另选连接里的模型（2026-09-22）**：Agents 下拉列出该连接名单上的每一个模型，不再只显示第一个。点选写入项目 `defaultModels`（agent → 模型 id），启动（开聊、开工、跟 AI 商量、进入工作树、目标开始）在该模型仍属于这条连接时使用它；不在名单里则回落第一个。不改连接页的名单顺序，也不改 Mesa 启动栏或 CLI 全局配置。加减模型仍去连接页。
- **编程工作树展示分层（2026-09-11）**：工作树是开工入口，本地分支是折叠管理区；已检出分支不重复树状态。主仓降为两行与轻入口，改动/拉/推进菜单，基准标记只认真实检出；原安全确认不变。功能树进入用文字次按钮，Agent 活动与 Git 事实分开，基准多/少提交与远程同步各自写清；无上游不推断从未推送。再开一条只在对应树菜单，仍由人确认创建。细则 `conventions/coding-git.md` / `conventions/design-system.md`。
- **文献雷达日期与缺失态（2026-09-11）**：巡检新产出仍用 `watch-run` 注释；消费层只读兼容旧版明确的巡检日期标题，按最近批次归属并校验日历日期，不猜发表日/文件时间。补识别日期不更换旧条目忽略 ID；趋势明确标名，缺日期不显示成零命中，部分缺失须说明漏计。细则 `conventions/pipeline.md`。
- **结果版本与执行身份分离（2026-09-10）**：普通目标每版冻结副本不可变，当前清单只作入口；旧版本不随回合刷新删除。返修继承原始基线与未采纳成果；先前已接受内容由账本完整哈希授权为下一版的前态，外部漂移仍拒绝。采纳必须绑定所审 seq，项目锁覆盖检查、原子文件替换与接受记录。普通目标幂等键含结果版本、路径集合与意见，不能用 Run 次数吞掉后续接受事实。细则 `conventions/review-freeze.md`，替代 9 月 9 日初版的共享 payload/按 Run 去重口径。
- **接受事实不由进程退出重写（2026-09-10）**：完成目标只能由人显式返修重新开启；CLI 正常退出、失败或停止均不得覆盖已完成状态。显式返修可复用活 Run，但必须记录意见并把目标重新置为进行中。
- **Git 接受与补账分阶段（2026-09-10）**：新合并必须绑定已审提交并按该 SHA 合并；界面自己的提交只在返回提交哈希与当前完整 HEAD 匹配时重新绑定，静默刷新不得换已审版本。补账只重放原凭证的版本、路径与时间，不按最新 HEAD/diff 推断，不顺带合并新工作；凭证损坏或缺失需人工处理。账本未完成不归档；已合并后可单独补账、归档。未跟踪的验收账本与锁不阻塞下一次合并，已跟踪改动与其它 `.ccode` 文件仍按用户工作保护；编程接受版本取实际基准工作树 HEAD，不动项目根检出。
- **项目位置按稳定身份解析（2026-09-10）**：目标启动/采纳及 Run 查询按 ProjectId 解析注册表当前位置，历史路径与 CLI 源文件不改写。真正搬家时事务内关联旧目标/Run 的缺失 ID；原目录仍存在的同 ID 副本拒绝自动接管，不自动改任一项目身份；多位置冲突不任取一项。Git 工作树指针修复仍遵守显式漂移处理，不以更新项目路径代替 Git 修复。

- **继续会话回收过期 Run 锁（2026-09-10）**：交互 `pty_spawn` 在没有活 PTY 时回收内存/文件锁，并把 `starting`/`running` 的僵尸 Run 拉回可启动；有活 PTY 仍拒绝。前端同一 Run 启动未完成时不连点。无头路径不走这条。

- **项目继续会话预填项目绑定（2026-09-10）**：项目 Agents 页给这家绑的配置（含 Codex 官方账号）必须出现在启动栏，不能被「这条对话上次走网关」的兼容池悄悄换回旧连接。渠道和上次不同时预填绑定、不自动启动，提示确认后点运行。侧栏全局对话页没绑项目配置时仍按原 Run / 渠道挑。

- **项目页继续会话不要误报「进程已退出」（2026-09-10）**：项目对话「继续」会复用旧 Run 并自动启动。开发态 StrictMode 会把自动启动跑两遍，第二次抢同一把 Run 锁，界面同时出现「进程已退出」和「此运行已在启动或执行中」。自动启动改为卸载可取消；启动失败不再标成进程退出；同一 resume 标签没在跑时再点继续会重试。项目绑定配置（优先用项目里选的连接）仍走这条链路，不是根因。

- **会话包与目标包拆开（2026-09-10，用户拍板）**：项目页＋新对话 / 问 AI 与「新建目标」不再共用同一份开工说明。会话包 = 项目身份、顶层目录、规则、长期知识、已验收事实 +「这是对话不是副本，按用户这次说的做」；不注入当前目标、尚未完成、技能名单、写回时跳过、「产出经人验收后才进项目」。目标包维持原说明（材料、技能点名、尚未完成、验收写回）。勾「验收后写入」仍走目标包。编程：进入已有工作树用会话包，从基准新建工作树用目标包。实现 `ContextPackKind`（`src/project-context.ts`）。闲聊用对话、成稿用目标（v3.241）补上注入层。

- **项目内「对话」页签（2026-09-10）**：排在科研/工作/编程任务前面；打开项目默认仍进任务页。只列当前项目会话，默认铺开列表、点一条才回放。任务页不再放右侧对话栏。规则和验收记录收进项目设置抽屉。侧栏「对话」仍是全局历史。覆盖此前「项目对话不成第四个页签」。
- **内核契约 + 科研流程保留（2026-09-10，用户「全部执行」拍板）**：规格 `docs/audits/workspace-kernel-design-2026-09-09.md`。抽出 `review_contract.rs`（账本 `commit_fact`、Git `reviewed_sha` 与合并后 HEAD 分列、派生 Result Readiness）。科研半自动化流程对象全部保留；合并 = 文件准入记账（`pipeline_merge`），科学结论仍单独点。编程合进基准写 `coding_merge`；定时采纳写 `watch_adopt`。tasks/runs 读取按 `project_id` 三分支；搬家更新工作区/车道位置缓存。不新建 ChangeSet 表、不改导航、不自动拆任务。

- **归档案面与验收账本可见（2026-09-09，审计整改优化，已落地）**：普通目标 `task_list` 默认不返回已归档行（`include_archived` 才带上）；目标页「已归档」折叠可恢复（`task_unarchive` 清 `archived_at`，幂等）。验收账本 `.ccode/acceptance-log.jsonl` 经 `read_acceptance_log` 在目标页只读展示最近若干条。勾选「沉淀进项目长期知识」写入失败与账本同口径 fail-closed（文件与账本已写下则提示再点一次采纳补记；`memory.md` 按 run_id 幂等不重复行）。不改科研/编程回流，也不做 §4.6 读取侧全量迁移。未做 Mesa Dev 实机界面验收。

- **Grok 继续链合并（2026-09-10）**：Grok compact/继续会 fork 新目录并写 `parent_session_id`，`generated_title` 常与父会话相同。扫描时与 Codex `forked_from` 走同一套并查集，列表只留最新代表，`chain_count` 显示「N 次继续」；删除代表时成员文件一并进回收站。

- **全站界面按工作面收敛，不换皮（2026-09-09，第一波已落地）**：对照 Linear 与十五张截图评审，病在空间分配和主次，不在配色。不重做导航、不加主题、不把青绿写成产品默认（自定义主题的强调色归用户）。规则：① 项目任务井 container 窄于 56rem 时右侧对话改抽屉，开关 `ccode.projectSessionsOpen`；② 空态只回答下一步（无目标 EmptyState；终端去掉点阵，一个「运行」；标签不用 `~`）。工作台「正在进行」只在有活进程时使用。对话回放跨消息合并纯工具调用为「执行记录」。编程工作树行保留进入/改动/拉取/推送符号，其余进 ⋯。浮层禁用原生 select（`MenuSelect`）。项目页深色阶梯学 Linear：应用栏最深，项目栏与内容同底 rail2，目标/工作树/步骤/预览 inset 浮起一档，不套井。第二波（自定义浅色降饱和）与第三波（资源页精修）未做。

- **会话聊完自动起名（2026-09-09，2026-09-10 收紧主题，已落地）**：展示标题格式 `MMDD|类型|主题`；日期用会话创建日、上海时区，不用更新时间或当天。类型闭集：功能/设计/修复/优化/发布/探索/文档/研究。主题 8–28 字、至少 4 个汉字，写成对象+动作，须能区分同类工作。开头只根据第一条真正的用户问题写临时标题；Agent 退出后再用用户原话（首条意图 / 中途纠正 / 最后定题）校正，不送助手回复。写入 `session_meta.custom_title`，`title_source=auto`，不写回 CLI 源文件。人手改过的标题（`title_source=user`）不覆盖；问候-only / 无创建日 / 内部无头会话保持原标题。已占用的「类型|主题」不得重复（提示模型改写，仍撞车则加 `·2`）。打开对话页时对过短/空泛/缺标题/撞车的自动标题按新规则重起名。配置复用「会话摘要」profile。外部 CLI 自行发起的对话不自动起名。未做 Mesa Dev 实机界面验收。2026-10-11 起设置页「集成 → 会话自动命名」可关（`auto_title_sessions` 默认开）：关 = early/final 起名与补名重起全停，已有标题保留。

- **普通目标评审冻结（2026-09-09，已落地）**：普通目标（free_research/office_doc）采纳从「采纳瞬间现读目录」改为「开工写基线哈希 + 收尾冻结变更内容 + 采纳三向判定」。开工 `write_baseline` 记隔离目录与项目根双侧 sha256（写失败 = 开工失败，Run 记 failed）；Run 收尾冻结变化文件内容进 `task-runs/<task>/review/<run>/payload/`（快照拒绝改写，失败/停止的 Run 也冻结）；评审与预览只读冻结副本，采纳时逐文件判定「项目现读 == 基线才允许写」并再校 payload 哈希——人审的版本与写入的版本逐字节绑定，任务期间项目被改则点名拒绝。删除永不自动写回；单文件 >64 MB 进清单不可自动采纳；旧 Run 无快照退回旧路径并前端明示「未冻结」。复用 watch_review 同构机制而非另起引擎；mtime 降为候选发现、不作归属依据。「completed 才能审」的入口解绑留后续批次。规格 `docs/conventions/review-freeze.md`；同日修复复用上一版目录时启动失败误删旧成果（`cleanup_failed_prepare` 只清本次新建目录）。未做 Mesa Dev 实机界面验收。

- **验收接受记录长期化（2026-09-09，已落地）**：普通目标采纳写文件成功后先写 append-only 账本 `.ccode/acceptance-log.jsonl`（目标/Run/路径/意见/是否冻结/时间，按 run_id 去重，重试幂等）；账本落盘失败 = 采纳返回可见错误引导重试，不静默成功。`project-status.json` 降为账本的「最近摘要」投影，摘要写失败记 logbuf + 事件。删除目标只清工作数据（Run/事件/隔离目录/评审证据），不再连带删接受摘要；账本随项目 `.ccode/` 存续。归档案面与账本只读展示见同日后续决策「归档案面与验收账本可见」。未做 Mesa Dev 实机界面验收。

- **Agent 写入主仓政策统一为口径 C（2026-09-09，用户拍板，已落地）**：**派生产物过评审、原始资料直写**。科研 TASK.md 与六套模板、quarto-render/data-clean/figure-forge 技能种子改为：清洗数据/实验结果/渲染成品等派生产物写**本工作区**产物目录与 `output/`（不进 git），评审合并时经 `copy_untracked_deliverables` 带回主仓；文献 PDF 与人工导入属原始资料仍直写项目根 `papers/`；清单/manifest 记录产物的项目根相对路径，不记工作区绝对路径。salvage 从「已存在静默跳过」升级为同名冲突点名交人对比。编程合并 `merge_at` 补 protected_paths 检查，与科研验收合并同一口径（分支触碰保护路径即拒绝并点名）。「＋新对话」直改项目根与定时 sentinel 维持原状（用户显式动作/显式哨兵，不在 Agent 派生写入政策内）。下一步工作区从合并后的 main 重建，上一步产物在项目根按相对路径可读。未做 Mesa Dev 实机界面验收。

- **验收入口与进程退出状态解绑（2026-09-09，已落地）**：有冻结证据的 Run，审核与采纳不再要求 `completed`——失败/停止的 Run 冻结到可审成果时，目标同样提升为 `pending_review`（`review_status_for`，无可审成果保持 failed/stopped），评审弹层对非正常完成显示「部分成果已冻结」横幅。未冻结的旧 Run 维持 completed 门槛。「接受」仍是人拍板目标完成的唯一途径；Run 状态机未新增字段，Result Readiness 目前由「快照是否存在 + 是否有可审变更」表达。未做 Mesa Dev 实机界面验收。

- **回合结束即冻结 + 实机性能修正（2026-09-09，实机走查驱动，已落地）**：实机确认交互式 CLI（Codex 等）交付一轮后停在提示符不退出，「等进程死亡才待验收」永远不触发。改为：终端侦测到回合结束（attention → 已回复）调 `task_freeze_turn`——冻结当前成果（`freeze_or_refresh`：同 Run 可再冻结、seq 递增、payload.new 暂存构建成功才换入）、有可审成果即把目标从 running 提升 pending_review、并发 `goal-review-ready` 事件（App.tsx 发 OS 通知，复用长任务通知开关）；`close_at` 不再覆盖 pending_review；采纳新增 `expectSeq` 绑定，看过之后又有新版本则拒绝并要求重看。性能：基线与冻结判定从全量 sha256 改为 stat 快路径（size+mtime，git 同源口径），小文件（≤8MB）保留内容哈希兜底「保存未改」，大文件 stat-only——47 个 PDF 的项目开工 14 秒的退化不得回退。

- **Run 可以没有 Goal（2026-09-09，已落地，审计 §4.7 前半）**：随手聊（scratch）、沉浸阅读（reader）、办公文件闲聊（office_doc 自动会话）不再经 `ensure_task_at` 强制登记 tasks 行，`runs.task_id` 直接落 NULL（读取侧原本就容忍 NULL）。自动登记只保留给有归属语义的对象（科研步骤/编程车道/定时巡检，`run_needs_task`）；声明目标始终显式带 task_id。§4.7 后半「TaskCard 与工作目标共享任务身份」是 UI 命名层的产品决策，待拍板。未做 Mesa Dev 实机界面验收。

- **有效上下文快照（2026-09-09，已落地，审计 §4.8）**：普通目标与「验收后写入」开聊在 `task_prepare_run` 时把前端**实际拼装**的下发文本（Context Pack + 目标行）经 `contextText` 传入并冻结为 `review/<run>/context.json`（全文 + sha256，写入拒绝改写，读取校验哈希，写失败 = 开工失败）。评审弹层「本次工作环境」折叠区可核对这版成果基于什么材料。快照记的是实际下发的文本而非后端重建，避免双轨漂移；科研流水线以工作区 TASK.md 落盘为等价凭证，不重复冻结。经审核的知识沉淀见同日第二波 `memory.md` 最小闭环。未做 Mesa Dev 实机界面验收。

- **普通目标启动链收口（2026-09-09，审计 §4.10）**：新增 `src/goal-run.ts` 作为普通目标/「验收后写入」的单一启动链——`prepareGoalRun`（拼上下文 → 开工冻结，`packGoal`/`goalLine` 可覆盖）+ `goalRunTerminalFields`（终端请求公共字段）；ProjectUserTasksView 与 AskAiModal 双入口复用，页面只补 model/预览等自有字段。科研开步本有 pipeline-start.ts 单一出处；编程/定时入口保持各自实现，不强行合并不同形态的流程。

- **项目级技能与执行版本记录（2026-09-09，审计 §4.9 前半，已落地）**：`SkillDto.contentDigest` = 库目录清单哈希（与漂移检测同一口径，list 现算）；项目档案卡新增 `skills = [...]` 选用名单（空不写行，解析去重去空白、坏值进 warnings）；规则面板新增「项目技能」勾选区。选用技能进上下文包「项目技能」段（名称 + 版本前 8 位 + 读取/产出契约；库里没有如实标「未安装」），并随 §4.8 的 context.json 快照冻结——「本次用的是技能的哪个版本」由此可查。步骤级挂载（有流程科研）起初与本字段互补不合并；**2026-09-10 起有研究步骤的科研不再使用技能池**（见下条）。§4.9 后半（定时采纳从文献白名单扩展为技能声明的通用结果契约、科研复现验收脱离 workspace_id）未做。未做 Mesa Dev 实机界面验收。

- **有研究流程不用项目技能池（2026-09-10）**：流程已定，项目内技能合同只有步骤挂载。`projectUsesSkillPool`：科研且 `steps.length > 0` → 规则面板不展示技能池，上下文包不注入 `config.skills`。档案卡名单不自动删除（去掉流程后池子按原名单回来）。无流程科研 / 办公 / 编程仍用池 + 目标点名。技能分发仍在技能页，开步不代查。

- **有研究流程不展示「保持原样」（2026-09-10）**：`projectShowsProtectedPaths`：科研且有步骤、或编程 → 规则面板不展示；TASK.md 不再写验收写回段；上下文包不注入 `protected_paths`。档案卡不自动删除。合并 / 定时采纳后端仍认。无流程科研 / 办公仍是目标验收写回的合同。

- **主仓未存入历史就地保存（2026-09-10）**：科研步骤卡点「N 处改动未存入历史」展开文件名单，「存进历史」走现有 `git_commit`（不推送）；「打开改动」才去运行页改动面板。冲突/合并中禁用一键保存。不自动提交。纯逻辑 `src/main-history-save.ts`。

- **稳定 ProjectId（2026-09-09，审计 §4.6 首期，已落地）**：项目身份 = 档案卡顶层 `id`（uuid），**跟随文件夹**（移动/备份/换机都在）；`projects.path` 降为当前位置。注册时分配（无则补写档案卡 `id` 行）；同一 id 出现在新路径 = 目录被移动，注册行改写路径、保留 created_at 与项目默认配置，不建新行；`write_config_at` 保证配置写出的卡片必带 id（目录不存在的纯拼装调用跳过）；列表读到档案卡 id 时回填注册表旧行（纯 DB 写，list 不做文件副作用）。**引用迁移留后续**：tasks/runs/workspaces/coding_lanes/session_meta 仍按路径关联——审计明确「逐步迁移，不重写全部存储」；移动目录后这些历史关联仍指旧路径（会话归属/目标列表按路径查询），身份已认回、关联迁移是下一期。未做 Mesa Dev 实机界面验收。

- **审计收口第二波（2026-09-09，用户拍板「按推荐执行」，已落地）**：① TaskCard 与工作目标解绑命名——用户可见文案统一为「话题」（对话分组），数据不动。② 目标删除即归档——`task_delete` 改置 `archived_at`（Run/事件/隔离目录/评审证据/账本全保留），列表过滤归档项；恢复入口见同日后续决策「归档案面与验收账本可见」。③ Memory Proposal 最小闭环——`.ccode/memory.md` 只进人确认的内容（验收弹层勾选「沉淀进项目长期知识」才把意见写入，带时间与出处目标），上下文包注入「项目长期知识」段（1500 字截断），Agent 自称的结论不进。④ §4.9 后半——定时巡检采纳从固定四类台账扩展为「四类基线 + 技能 frontmatter 声明的产出契约」（`watch_adopt_patterns_for`，目录模式展开限 200 个文本文件/2MB，契约外路径采纳即拒，旧快照兼容）。⑤ §4.6 二期地基——tasks/runs 双写 `project_id` 并按路径回填旧行（`backfill_project_ids`）；读取侧仍按路径，引用全量迁移留下一期。注意：runs 的 task_id 旧回填同步收窄为有归属语义的 kind（§4.7 的 NULL 设计不被回填抵消）。未做 Mesa Dev 实机界面验收。

- **系统审计收口（2026-09-08）**：Vite 显式 TS 配置，生产 CSP 与清洗双层防护；profiles/settings、schedules 和 global-config 读改写分别用 OS 文件锁，私有临时文件创建即 0600、失败不先删原件，拆层迁移 pending 日志可重放并最后提交；损坏配置保留拒写。终端输入独立有界串行队列、诊断输出异步批量有界落盘，运行恢复不得丢失 discuss 权限。无头取消、Windows 挂起加入 Job 后启动和原生退出回收形成同一生命周期，外部应用启动器例外。日志出站统一脱敏、网络响应按实际解压量限额。保留两套 worktree、混合存储和页面保活，不因审计推倒重构；实机验证限制列入 `docs/audit-remediation.md`。

- **网关与绑定入口一致（2026-09-08）**：设为全局对 Mesa 管理字段做完整替换（模型槽变短、思考档清空、空名单都要删旧值）。绑定更新只改绑定字段，不回写共享网关 URL/Header/密钥；跨窗口保存用内容指纹拒绝覆盖。导入按绑定身份规则还原多条模型配置，不按 Agent+网关静默合并。体检按槽+模型+地址/密钥指纹消费，思考档与采样分开发、分字段记录；迟到回包对不上当前指纹则丢弃。获取目录合并策略不覆盖未保存值。未做九家联网验收与 Mesa Dev 窗口点选。

- **网关库先测后存（2026-09-11）**：填完地址和密钥即可测试、获取模型，测的是当前表单，不必先保存。草稿探测与拉目录不写密钥、不把未保存地址记进 lastProbe；地址与已存槽一致且未提交新密钥时仍落体检。通过后再由人点保存。编辑区默认收起协议槽/Header/Agent 配置/模型策略，同址只填 Base URL。已有网关更新目录走 `fetch_gateway_catalog`（列表行 / 添加连接选用已有 / 连接行 ⋯），现拉并写入网关，不改绑定勾选。`/models` 无 OpenRouter 风格能力字段时据实提示去公共能力库，计数与是否已有 gateway id 无关。未做 Mesa Dev 窗口点选。

- **默认与应用分口（2026-09-09）**：保存网关、添加 Agent 配置、Mesa 启动默认、项目默认、写入 CLI 全局默认、注册到客户端语义分开。写入 CLI 全局前给出脱敏字段预览（增删改、此入口带不上的策略、已开进程需新开）。未做 Mesa Dev 窗口点选。

- **科研决定、复现执行与验收记录对应（2026-09-08）**：开工门禁认决定状态（批准／仅准备／待补／不批准），旧纯文本不自动批准；批准绑定当时报告指纹，指纹变了要重确认。带约定的 Python 复现入口由后端实际执行，输出在 `~/ccode/reproductions/`，界面只读本次运行的输出清单。科研验收决定与 Git 合并分开记录。桌面窗口端到端与真人小项目仍未验收。UI 与数据契约见 pipeline.md「科研摘要前端闭环」。

- **检索步评审主面是纳入表（2026-09-17）**：文献检索/筛选不套实验验收骨架，也不把 `included.json` 的 Git diff 当第一眼。人先看纳入/待确认/待获取与待拍板，再记下筛选决定；JSON/脚本归过程组。Git 拦截直接写原因。合并不等于接受清单。细则见 pipeline.md 科研摘要前端闭环。
- **检索评审待确认优先（2026-09-18）**：表默认先出 pending；筛选决定贴在「要你决定」之下；`included.md`/`included.json` 不与纳入表并列摊 diff。
- **评审按步骤类型拼区块（2026-09-18）**：一张 `WorkspaceReviewView`，闭集档案 screening / acceptance / default（`step-review.ts`）。禁止每步一张独立评审页。
- **科研保存链白话（2026-09-18）**：评审按钮与时间线用「保存进项目」，不在单页单点换词；编程「合进基准」不动。文案单一出处 `review-save-copy.ts`。

- **科研流程减负（2026-09-08）**：共用底线只在步骤合同生成一次，原报告开头提供验收摘要；人看带证据/代价的决策摘要后选择，不凭空填批准。决策问题文本是已有草稿键，减重不重命名。格式适配与 G5 终审分工，复用仍有效检查；默认计算模板交付实际运行过的项目复现入口，文献保持来源/论断复核。两个小试跑分别用真实公开全文与合成数据，故障检查不被宣传为真人/多 Agent 验证；现有预览足以承载当前摘要，暂不新建复杂面板，结论与界限见 research-workflow-pilot.md。

- **研究开工合同失败即停（2026-09-08）**：任务书写入失败不能继续自动启动 Agent；保留工作区和原始错误供恢复，修复/核对合同后才能继续。不要把早期后端兼容 best-effort 作为绕过人工决定与质量约束的理由。

- **科研质量不是文件完成（2026-09-07）**：保留六套模板及阶段数，在模板/技能中落实 G1 问题、G2 设计权限、G3 数据实现、G4 证据结论、G5 投稿归档；报告区分待审/有条件接受/证据通过/阻塞，人决定核心问题、口径、结论和授权。未知允许阻塞，不能靠占位或默认继续掩盖。空选项 decisions 是需人填写依据，编辑器/后端必须保留且不推荐代答；复用 hard_pause 而非建科研专用状态机。通用 same-ids 只检查计划/交付集合，用于产物待审，非合并禁令/科学保证；评审「可信度」更名「基础检查」。已有项目和本机技能不静默覆盖。详细契约、迁移与适用范围见 pipeline.md「科研质量契约」。

- **后台生命周期与定时证据（2026-09-07）**：普通捕获命令共享 stdout/stderr 有界捕获和总 deadline，父退出不等于输出完成；Unix 捕获命令独立进程组、退出/超时同步收尾有界，PTY 后置登记失败回收进程。无头凭证及 Run 登记 fail-closed。定时工作目录继续复用，不再作为历史产物真源：`watch_review.rs` 冻结四类可采纳台账，UI 默认展示冻结文本，采纳先核对两份起始基线/保护路径，再备份替换，失败尝试回滚。日程执行与 Run 存活采用 OS 文件锁保护同版本多实例；配置 JSON 事务、Windows 脱离子进程与跨文件崩溃恢复仍是独立未完成边界，禁止以此批修改宣称全部解决。

- **项目规则按流程/工作方式分（2026-09-07）**：有研究流程用该模板自己的纪律（`projectRules`），不把六套模板的空全局设定写进每一份 TASK.md。没填的「问题：（选项）」不是规则。无流程科研/办公/编程只用工作方式默认条，不套综述纪律。

- **文档内容信任与版本保存（2026-09-07）**：本地文档和 Agent 产物不因文件位置而成为可信 HTML；各预览在图片字符串重写后统一经 DOMPurify 文档白名单，再交给 DOM/受控图片水合/KaTeX。保留正常表格、图片、脚注、公式和任务复选框，不执行脚本、事件、页面嵌入或文档样式。文本读取返回可写完整内容的 SHA-256 版本，保存必须携带基线版本；外部变化、截断、编码不支持时拒绝覆盖，保存期间继续编辑保持 dirty。根外 symlink 沿用只读预览，`../` 绕根拒绝。细则见 safety.md 与 terminal.md；不将乐观检查描述为跨进程强锁。

- **设置页首次进入不切主题读色（2026-09-07）**：主题色卡预览色从 `App.css` 源文本抽 rail/canvas/cta/l1（`src/theme-swatch.ts`），禁止临时改 `documentElement.dataset.theme` 再 `getComputedStyle`。字体状态跟外观分区一起拉；定价、hooks 清单、连接列表、应用版本等到对应分区才请求。

- **确认框与自动路径诚实性（2026-09-06）**：应用内确认框默认焦点在确认钮；Enter 激活当前焦点按钮，焦点在「取消」时不得确认。Custom Runtime 不是隔离工作树任务：只有 `pipeline_step` / `coding_lane` / `watch` 的写盘才要求离开主仓。快速开聊直达必须是记住的那条配置本身。网关目录按槽刷新，一个槽的获取不得把其它槽模型一律标成历史失效。交互写入（含 PDF/笔记问 AI）失败必须可见。

- **统计页花费洞察（2026-08-30）**：用量页在概览卡下回答「花得快不快 / 钱花在哪几次 / 缓存省了多少」。环比与命中率纯逻辑在 `src/stats-insight.ts`（本周=近 7 天、上周=前 7 天、无上周数据不出徽章；所选范围盖不住上周时也不出）。后端 `usage_trend` / `top_sessions` 走现有定价链；官方账号与 internal 活动不进花费折线和最贵榜；会话自定义标题出站前过 `redact_sensitive_text`。折线与最贵榜均跟随页顶范围。

- **界面注意力收口（2026-08-30）**：每屏一个主 CTA、全局待办单入口（顶栏圆点，文献雷达留在项目页）、项目身份行只留名称+课题（全局设定芯片进抽屉）、运行页默认只留会话画布（文件树/成果面板按需滑出并记忆）、连接页空组默认折叠且「+ 添加连接」只留页头、选用已有网关从目录勾选模型不得整表预填。步骤面板 R1–R7 不动：「开始」仍是唯一实心主路径，TASK.md 预览降为 ghost。规格见 `docs/conventions/design-system.md`。

- **网关库体验批次（2026-08-30）**：网关库补齐按槽测速摘要、求交三态（绑了该网关的 Agent 通道并集）、顺序拉取模型目录、配置漂移子集比对（只对 Ccode 写入的键）、用量按网关归因（session_meta.profile_id ⋈ binding.gateway_id，未关联/官方订阅/已删网关三桶如实呈现）、导出 v2。不引入本地代理。规格见 `docs/conventions/profiles.md`。

- **网关 + 绑定拆层（2026-08-30，已落地）**：配置模型层从「一条 Profile 粘住 Agent+端点+密钥+模型+策略」拆成网关（密钥+协议分槽+逐模型策略+Header）与绑定（某 Agent 选用的网关与模型名单）。产品承诺是按 Agent×启动模型×网关槽×体检诚实呈现，不走本地代理、不解析 TUI `/model`。托盘只写「设为全局」、不改注入默认。规格见 `docs/conventions/profiles.md`。

- **Windows 安装渠道补 winget + .cmd shim 深化（2026-08-27）**：Windows 无 Node.js 的机器上 codex 等曾无任何可用安装渠道（brew 仅 macOS、官方脚本渠道不支持 Windows），表现为「无法安装」。决策：① PackagingSpec 新增 `winget` 包 ID 字段（已实机核实并登记五家官方包：Anthropic.ClaudeCode / OpenAI.Codex / SST.opencode / MoonshotAI.KimiCodeCLI / xAI.GrokBuild，均 portable 免管理员〔2026-10-31 更正：Codex / Grok 的依赖 VC++ 运行库要管理员确认；无开发者模式时 winget 不建 Links 链接、改写 PATH，见 environment.md「winget 的三个坑」〕；gemini/qwen/codebuddy 无官方包、cursor 官方脚本拒装 Windows，这四家维持 npm/脚本渠道）；安装候选顺序 brew > npm > winget（仅 Windows）> uv > 官方脚本；winget 安装走 `winget install --id <id> -e --source winget --accept-* --disable-interactivity`，更新同 ID `winget upgrade`，检测口径为二进制路径含 `WinGet`（Links shim 与 canonicalize 后 Packages 实体同判），最新版查 `winget show` 本地化输出（找「版本:/Version:」标签行取 x.y.z，解析失败回落普通「更新」按钮不虚构）；winget 的 Links/WindowsApps 两目录进 `binary_candidate_dirs`（装完不用重启即可检测到）。② Windows 上 npm 系 CLI 是 .cmd 批处理 shim，ConPTY/CreateProcess 不能直接执行：`process::pty_command` 统一把 shim 深化为 node 直启（cmd-shim 两代文本格式解析 %~dp0/%dp0% 入口；npm.cmd 自身是安装器变量化脚本，走固定布局 node_modules/npm/bin/npm-cli.js special case），解析失败才回落 `cmd /c call`——参数不过 cmd 解析，含引号/%/& 的 prompt 不被吞；`background_command` 同口径深化（--version 探测也走它）。③ 两个实机新坑一并修复并记入 AGENTS.md 环境档案：候选目录同名 shell 脚本抢在 .cmd 前命中（os error 193，find_in_dirs 改扩展名优先）；ConPTY 里 npm 发 DSR 光标查询（ESC[6n）读 stdin 等回答、无人应答永久挂起（run_streaming_pty reader 代答）。updater 安装更新与终端 agent 拉起共用此入口。

- **运行页显示层切换符号化（2026-08-22）**：聊天/终端切换属于高频但窄空间操作，使用 28×28px 符号按钮并保留 tooltip/aria-label；不改变每个标签独立保存的 surface mode 与 PTY/会话联动。

- **终端聊天头部宽度（2026-08-22）**：聊天标题与低频操作不占满终端主区，使用较窄阅读宽度并避免无意义的 `flex-1` 横向拉伸；操作可用性与会话状态机不变。

- **表单原生控件主题化（2026-08-22）**：连接表单中的复选框必须使用主题 CTA accent；紧凑表单里的短动作按钮需设置固定最小宽度与 `white-space: nowrap`，防止窄视口文字折行。

- **连接弹层尺寸与按钮层级（2026-08-22）**：添加连接仅作为表单弹层，不使用接近整页的宽度；默认最大宽度约 500px。测试、获取模型、添加属于次级动作，保存是唯一主 CTA，均复用共享按钮令牌，避免旧 `bg-btn` 造成主题色不一致。

- **命令面板尺寸约束（2026-08-22）**：命令面板是快速选择器而非页面容器，宽度按视口响应式收敛，最大约 520px、内容区约 400px 高；搜索焦点不叠加额外黑色边框，命令标题保持左对齐。命令过滤与执行语义不变。

- **连接配置与命令面板的信息层级（2026-08-22）**：连接表单按配置决策顺序分段展示，预设不再与身份字段混成无标题控件；命令面板按快速操作、页面、外观分组，并保留原有过滤与执行顺序。该决策只改变 UI 信息架构，不改变 ProfileStore 保存、密钥处理、模型探测或页面命令路由。

- **工作台与运行外壳视觉收敛（2026-08-22）**：工作台只保留当前工作主卡、待处理和活动流，删除重复的底部运行入口；最近项目仅作为恢复线索，不冒充当前项目上下文。聊天头部、消息区和 composer 统一限宽、降低附属信息密度；运行页工作树固定 224px、标签/成果面板/状态栏采用紧凑高度。该决策只改变表现层，PTY 生命周期、会话同步、技能/MCP 插入与文件/改动状态机不变。

- **运行页上下文与显示层（2026-08-22）**：项目/工作区导航与文件树浏览分离；浏览根不改变终端 cwd，运行中切换项目改为新标签打开；聊天/终端显示层按标签隔离；布局相关入口统一收进「布局」菜单。

- **模型请求策略的安全边界（2026-08-27）**：Profile 可以保存 `temperature`、`top_p`、`max_output_tokens`、`reasoning_effort` 与「Header 名→环境变量名」引用，作为跨 Agent 的可迁移声明；保存时做格式/范围校验，并按 Agent 能力表提示支持、未知或不支持。当前启动器只负责环境变量/命令行注入，不伪造 HTTP 请求体，也不把 Header 密文写入 Profile。后续若实现真实请求注入，必须新增按 Agent + 协议逐字段适配，并保留启动计划预览与验证提示。

- **模型配置能力保持与 fail-closed（2026-09-05）**：Claude Code 启动用 `--settings` 覆盖本次连接的非敏感模型选择，不再写 `CLAUDE_CODE_SUBAGENT_MODEL`，以保留 Task 参数/frontmatter/主模型继承链；CodeBuddy 2.137.x 的 effort 走 `--effort`；Grok 1.0.x 的模型和思考档走 `-m`/`--reasoning-effort`。Anthropic 槽拒绝完整 `/messages` 地址；Grok 的非 `chat_completions` `api_backend` 若未在 `[model.<id>]` 或网关目录中确认，启动和无头调用均拒绝，不静默回退。Codex 启动按选中模型覆盖上下文与 95% 自动压缩阈值；模型能力查询必须带网关 ID。

| 版本 | 决策 |
|---|---|
| v0.1 | 技术栈 Tauri + React；MVP = 配置中心 + 启动 + 历史浏览；数据源 = 解析本地会话文件；双模式切换；内嵌终端；六 agent 全进 MVP；AI 主导编码 |
| v0.2 | 命名 **Ccode**；项目列表 = 从各 agent 历史自动聚合 + 分类（§6.5）；终端 ↔ 结构化对话联动（§6.6）；token/费用统计保持 P3；三平台同步分发，CI 矩阵 P1 接入 |
| v0.3 | 密钥存储弃用系统钥匙串，改 0600 `keys.json`（macOS 钥匙串 ACL 与未签名开发构建冲突导致密钥丢失）；借鉴 CC Switch 落地：原子写入（tmp+rename）、内置端点预设（只收官方/公开端点）、profile 导入导出（不含密钥）；Claude 多模型经 `ANTHROPIC_DEFAULT_*_MODEL` 别名槽注册进 `/model` 选择器（最多 5 槽） |
| v0.4 | 借鉴 Wave Terminal 细化会话设计（§6.5）：pin 即保留（快照拷贝到自家目录，对抗 CLI 自动清除/格式迁移）；整理数据（pinned/tags/custom_title）存 app.db 不碰源文件；分类 = 项目聚合 + tags + 状态三维度；全局搜索作为差异化做透。明确不借鉴：序列化终端缓冲区快照（与解析路线重复）、AI 会话内存存储（不可靠） |
| v0.5 | 参考实现扩展为三个（+ VS Code，长期有效）；新增 §6.9 工作区设计：工作树（懒加载+只读预览）+ 运行中总览面板 + 终端页三带布局；多模型切换按各 CLI 机制实现（claude 别名槽 / codex model_catalog_json / qwen modelProviders / kimi [models.*] / opencode provider.models / gemini 手输）；会话删除为用户显式指令的只读原则例外 |
| v0.6 | 全站暖黑主题（Conductor 风，令牌集中 `src/App.css` @theme，禁蓝色系，用户否决浅色+渐变方案（浅色否决已于 v3.44 作废））；安装/更新命令必须 PTY 执行（管道块缓冲坑）；brew 走 TUNA 镜像；**全量采纳 Conductor 工作区编排**（§6.10）：任务工作区 = git worktree + 分支，分 A/B/C 三阶段实施（W1/W2/W3）；明确不做云工作区/多人协作/应用内 GitHub 登录；重大改变沉淀规则到 AGENTS.md + 本节（用户指令） |
| v0.7 | P3 设计定稿（§6.11）：侧栏扩为五页（+统计）；OpenCode 直读 SQLite（WAL 只读 + 防御式）；用量按天聚合入 app.db、内置定价表可覆盖、中转不明价只显 token；注意力标记 v1 走零侵入启发式（会话尾态+输出速率），Claude Code hooks 精确化留 v2 单独评估（需写用户配置）；功能增改必须同步 `docs/user-guide.md` |
| v0.8 | 跨模块闭环 A-E 实施（§6.12）：会话一键恢复（pty_spawn resumeSessionId）、进行中标记 + 反向跳转、工作区记住配置、工作区→会话筛选、profile 上次使用；**主题二次定稿为沉浸冷黑**（四层浮起结构，保留绿 CTA，暖棕色系被用户否决）；配置页按用户详版规格重构（折叠分组 + 五列网格 + 筛选搜索）；图标按钮点击区 ≥28px |
| v0.9 | 新增技能管理模块（§6.13）：SSOT 技能库 + 六 CLI 分发（Auto symlink/copy），四路导入（本地/ZIP/GitHub 仓库/应用目录发现），ZIP 导出，卸载备份；采纳 Agent Skills 开放标准（SKILL.md 防御式解析）；更新检测与在线编辑留 v2；git 推送改走 SSH:443 通道 + repo deploy key（HTTPS 网络不稳） |
| v1.0 | P3/P4 完成后迭代：费用统一官方价口径（27 项定价、供应商前缀剥离、部分估算标 ≥）+ $/¥ 一键换算；**工作树逻辑统一**（当前项目锚点=tab cwd、最近项目真进入、操作边界=树当前根、运行中默认折叠、搜索范围明示）；文件操作加重要路径删除保护（系统目录/关键用户目录/CLI 配置/.git）；预览按扩展名语法高亮；安全原则重申：删除保护只覆盖 UI 操作，agent 权限依赖各 CLI 自身机制 |
| v1.1 | 设置页 + 主题系统：七套深色主题（实测色板融合，各带独立强调色，[data-theme] CSS 变量运行时切换；删除暖夜/墨绿/深紫）；「活跃」「可合并」pill 用 cta-pill 同步强调色，其余状态保持语义色（干净优先）；**AI headless 层**（ai.rs，复用 launch_plan 注入，六 CLI print 模式，profile 按 last_used_at 解析）；profile 用量按模型近似归属（悬浮卡展示）；侧栏可折叠为图标栏；符号语言统一（◈=AI、⚑=pin，禁彩色 emoji）；WKWebView 不支持 window.prompt——输入一律内联 |
| v1.2 | 终端会话回路补全：shell 回落提示语义化（「会话已保存，可一键恢复」）；收缩状态行加「⟳恢复」（resumeSessionId 直接续聊）与「⤴对话」（跳会话页打开回放做整理）；确立「进程一次性、会话永久」的展示语义；终端字形回调清瘦（400/600、行高 1.2、零字距，向 Ghostty 锐利度靠） |
| v1.3 | v0.1.0 发版：性能一轮（终端页 memo 化、SessionLink 轮询文件签名门控、页签保持挂载消切换迟滞、工作树收缩 xterm 重 fit）；终端字体打包 JetBrains Mono woff2 + 设置页字体/调色板可配；**安全**：删除保护 canonicalize 双校验（堵符号链接绕过）、codex 默认沙箱（交互 workspace-write / AI 无头 read-only）；应用图标全套（emerald-mint）；**CI 发布流水线**：tag/手动 dispatch → 三平台 cargo test → tauri build → Release 草稿（workflow 配 contents:write；CI 测试禁墙钟时序断言、unix 语义门控、路径断言 Path 比较）；**macOS 签名公证暂缓**（用户拍板，未签名包首开需右键打开；后续办 Apple Developer 会员后在 CI 配 6 个 APPLE_* secrets 即可补） |
| v1.4 | 设置页「AI 专用配置」：◈ 三功能（提交信息/摘要/PR）profile 解析顺序改为 显式 id > 设置专用 > 最近使用（settings.ai_profile_id，空串清空回自动；专用被删明确报错不静默回落）；动因：自动落大模型导致生成慢，小任务应走快模型。**工作区起点改为本地基准分支**（create/base_ref/git_info 三处，原从 origin/<base> 拉导致用户未推送提交不进工作区；工作区语义 = 本地项目现状） |
| v1.5 | CLI 二进制解析加 GUI 短 PATH 兜底：`agents::resolve_binary` 统一入口（先 which 继承 PATH，miss 查平台候选目录——macOS `/opt/homebrew/bin`·`/usr/local/bin`·`~/.npm-global/bin` 等，Linux `~/.local/bin`，Windows `%LOCALAPPDATA%\Programs`·`%APPDATA%\npm`）；detect/终端启动/AI 无头/更新安装（含 brew/npm 工具检测与 PTY spawn）/gh PR 全部改走它 |
| v1.6 | 优化一批：list_repos 60s 进程内缓存（create 后失效）；**前端分包**（页面 React.lazy + visited 保挂载语义、Monaco/xterm vendor chunk，首屏 4.7MB→224KB，monaco 3.9MB 固有体积按需加载）；终端 Cmd+F 搜索（SearchAddon，按活跃标签隔离）；会话导出 Markdown（~/Downloads/ccode-exports/）；诊断日志面板（logbuf 环形 500 条 + 前端 onerror/unhandledrejection 上报 + 设置页分区）；**Tauri updater**（plugin-updater + minisign 密钥，私钥 ~/.tauri/ccode-updater.key 不进 git，CI 配 TAURI_SIGNING_* secrets，设置页「更新」分区手动/自动检查） |
| v1.7 | 评审闭环与预览/用色规范：评审面板（任务 diff + 逐文件彩色 diff + 冲突区——并入主分支、两侧内容预览、逐文件/一键选边、◈ AI 选侧建议 `ai_conflict_advice`，AI 只建议不执行）；合并拆分「合并（保留工作区，落 `merged_at` 列显示已合并 pill）/ 合并并归档」，`ws-archived` 广播让滞留终端自动 cd 回主仓库；合并健康检查前置主仓库状态（main_dirty/main_off_base）；**预览编辑器 = 稳定文档**（禁「预览跟随」——同名文件跨仓库静默切换曾致误改主仓库，教训入 AGENTS.md），主仓库文件保存警示色 + 二次确认，外部改写自动刷新；真实 cwd 跟踪（`pty_get_cwd`：macOS lsof / Linux /proc）；专注模式重构（标签与 ⋯ 动作菜单 portal 到 App 侧栏插槽，navCollapsed 入 store）；用色规范：强调色只给可操作状态、纯状态 pill 灰底 + 语义色小圆点、结果横幅灰底 + ✓/✗ 文字；会话 ⇗ 外部恢复 / ⧉ 复制恢复命令不带 profile env（密钥不进剪贴板/外部 shell）；kimi 检测补 `~/.kimi-code/bin` 候选目录 |
| v1.8 | 外部拉起与更新渠道修正：⇗ 外部恢复命令改用**二进制绝对路径** + shell `-l -i` 交互登录（非交互 `zsh -l -c` 不加载 `.zshrc`，官方安装器目录如 `~/.kimi-code/bin` 只写在交互 rc——Ghostty failed to launch 的根因）；**候选目录用户目录优先于系统目录**（`~/.local/bin` > `/opt/homebrew/bin`，与用户交互终端 PATH 解析一致，防止检测到同名旧副本）；**npm 更新用与目标二进制同目录的 npm（`updater::npm_for`）**（同机多份 node/npm 装错 prefix）；brew 安装的 opencode 走 `brew upgrade`（自更新 TUI 交互无法行输入应答）；kimi-k3 定价按官方 ¥20/¥100 修正（缓存命中一折口径与 cost_of 0.1 系数一致） |
| v1.9 | 工作台界面收敛：配置/工作区/技能/统计/设置统一页面框架、标题与主操作层级；终端展开态固定“agent → profile → 模型 → 目录 → 启动”主流程，辅助动作独立，启动后收缩和标签常驻语义不变；会话树响应式压缩、列表明确当前/搜索/总量，运行态改语义色点；统计默认归并 `ccode-ai-*`、临时目录与 `<synthetic>` 内部记录，提供本机记忆的“显示内部活动”。**会话敏感信息边界**：已保存密钥与常见密钥前缀必须在 Rust 层统一脱敏后，才允许进入列表 DTO、结构化回放、AI 摘要响应或 Markdown 导出；六 CLI 会话源文件仍保持只读。 |
| v2.0 | 工作区创作闭环收敛：新增终端全宽任务审阅覆盖层，工作区「评审」（无冲突）与终端「改动 → 审阅」共用；按文件树定位并连续懒加载双栏 diff，在同屏完成 AI 提交信息、提交与本地合并。默认「提交并合并」保留工作区且不推送，次级动作保留「仅提交 / 合并并归档」；操作前后都复用 `workspace_health`，提交后重新检查再合并。终端标签/PTY 在覆盖层下保持挂载；原改动面板「提交 / 提交并推送」及工作区「合并 / PR / 归档 / 会话」不删。有冲突时复用工作区既有逐文件选边与 AI 建议，不建立冲突处理分叉。 |
| v2.1 | 文件树与预览同步规则调整：切换项目、工作区、终端标签 cwd 或手动树根时清空旧预览，不自动映射新根下的同相对路径文件；若预览有未保存改动则确认，取消同时阻止树根切换。保留当前根内稳定文档与外部改写刷新语义，兼顾切换反馈和跨工作区误编辑防护。 |
| v2.2 | 工作区合并状态与冲突闭环：保留工作区合并后，`merged_at && ahead == 0` 时行内合并按钮显示禁用的「已合并」，新提交令 `ahead > 0` 后恢复普通合并动作。冲突入口使用「开始解决冲突」而非暴露“把 main 并入工作区”；底层仍在隔离工作树内同步和选边，默认完成动作串联 `workspace_finish_merge → workspace_health → merge_workspace(archive=false)`，把 Git 必需的解决提交隐藏为内部步骤；保留「仅保存解决结果」。若解决提交成功而最终合并失败，明确报告部分成功并刷新为普通可恢复状态，禁止自动重建 merge commit。 |
| v2.3 | 改动面板提交摩擦收敛：保留手写提交信息与独立 ◈ 生成入口；消息为空时，按钮变为「快速提交 / 快速提交并推送」，前端根据单文件状态（添加/更新/删除/重命名）或多文件数量同步生成中性默认信息后直接调用 `git_commit`，不额外启动 AI。Git 阶段失败回填默认信息供重试；成功 toast 展示实际提交标题。终端与会话页复用同一 `GitPanel`，行为一致。 |
| v2.4 | 开发预览与正式应用隔离：新增 `npm run tauri:dev`，合并 `tauri.dev.conf.json` 后以 **Ccode Dev** / `com.ccode.dev.hmr` /「Ccode Dev - 热更新」启动 Vite HMR 窗口。正式版、打包调试版和热更新开发版不再依赖同一个应用名定位；自动化验收禁止模糊匹配 `Ccode`，必须使用开发窗口标题或产物绝对路径。 |
| v2.5 | P0 数据安全闭环：归档改为无损语义——merge 中、脏工作树、agent/run 脚本运行中均拒绝，脏工作区提供「提交并归档」，非删除流程禁用 `worktree remove --force`；最终本地 merge 失败自动 `merge --abort` 保持主仓干净。commit/push、merge/archive、push/PR 改为结构化分阶段结果，后阶段失败只重试该阶段。全局 CLI 配置升级为 agent 级事务批次：完整备份清单、全部临时文件预写与同步、失败整批回滚；恢复前备份当前状态且不消耗原恢复点。 |
| v2.6 | 冲突审阅视觉闭环：工作区「解决冲突」与普通「评审」统一进入终端全宽覆盖层，删除原工作区行内冲突面板及跨页面回跳状态。新增只读 `workspace_conflict_content`，从 Git index stage 2/3 读取任务分支/基准分支原始内容并生成全文件双栏 diff；冲突文件连续浏览、右栏定位、逐文件/全部选边、◈ AI 建议、完成解决并合并均在同屏完成。底层继续只在隔离 worktree 执行 `workspace_sync_base → workspace_resolve_file → workspace_finish_merge`，不改主仓库冲突处理边界。 |
| v2.7 | 评审工作台视觉重构：保持 v2.6 的 Git 与冲突状态机不变，将完成动作固定到顶部，第二工具行承载分支统计、提交信息、批量选边和 AI 建议；右侧收敛为可搜索文件树与进度。主区继续多文件连续双栏审阅，新增文件标题吸顶、长段未修改内容折叠、滚动与右树选中同步。冲突选边改为每个文件标题下的紧凑双侧控件，AI 理由单行呈现并要求用户显式执行。 |
| v2.8 | 冲突基准一致性：工作区「解决冲突」在工作树干净时自动执行 `workspace_sync_base`，同步完成前不展示普通 merge-base diff，避免把累计任务 diff 误认成当前 main。`UnmergedDto.stale_base` 比较 `MERGE_HEAD` 与当前基准分支 tip；基准在冲突处理中前进时，冲突内容读取、选边和完成提交全部拒绝，UI 隐藏旧对照并要求用户确认后执行 `merge --abort → merge <latest-base>`。回归测试覆盖旧 main 冲突生成后 main 再推进、重启冲突后 stage 3 等于最新 main。 |
| v2.9 | P1/P2 可靠性闭环：工作区创建引入 `creating` 状态、SQLite 原子端口预留与 worktree/分支/DB 补偿回滚，空分支要求 `ahead>0` 才可合并，并提供 DB↔Git 状态漂移诊断与显式非破坏修复；Profile 增加本地解析、CLI 预检、最小 API 三层验证，全局写入后自动复检；普通仓库提交支持安全 pathspec 勾选，工作区仍全量提交；技能同名导入结构化冲突、覆盖备份/另存为与 GitHub revision 更新检测。终端重启仅恢复白名单元数据占位，不恢复 PTY 或敏感运行态；usage 内部活动改为后端启动前登记的精确 provenance，事件和项目/模型 DTO 显式携带 `source/internal`，彻底移除 `/tmp`、目录名和模型名启发式。 |
| v3.0 | 统计长会话与本地日期修复：usage 索引从“整文件读入 + 超过 10 MB 跳过”改为普通 JSONL / zstd 逐行流式解析，活跃的超长 Codex/Kimi 会话不再导致今日统计为空；事件日期和今日/近 7 天/近 30 天截止日统一按本机时区计算。索引 schema 升级为 v3，首次加载自动清空旧日桶并从只读会话源重建。 |
| v3.1 | 对话与改动信息架构收敛：终端右栏统一称“对话”，只轮询最近 50 条，增加会话头部、精确完整回放和仅近底部跟随滚动；无固定 ID 的 CLI 改为启动前 claim、同项目并发排他分配，所有运行态与跳转使用 agent+sessionId 复合键。会话页长回放改为有界尾窗 + 向前分页，标题拒绝占位值并回落首条真实用户消息；内部 AI 会话按后端 provenance 归并，归档开关统一左栏计数。Git 改动文件支持安全展开单文件 diff；会话页仅只读展示“当前项目改动”，明确不是历史快照，提交/推送回到终端处理。 |
| v3.2 | 终端信息密度与首开稳定性：最近项目由后端按仓库最大会话 updated_at 聚合排序，前端启动预取并缓存上次成功结果，终端最多显示 4 个且排除当前项目，无缓存时用固定骨架避免异步弹出造成布局跳动。紧凑单文件 diff 取消整行绿/红背景，只保留语义色文字、细边和 hunk 轻底色。右侧对话/预览/改动采用可拖拽且记忆宽度的分栏，并提供“隐藏工作树但保留终端”的宽屏展开/还原；不新增与任务审阅冲突的普通内容全屏路由。 |
| v3.3 | 全站信息层级收敛：管理列表行只保留识别、状态与主路径，低频操作统一进「⋯」；工作区 PR/归档收口到唯一全宽评审内确认，进行中的 merge 冲突保留直接「解决冲突」入口但不新增第二套界面。终端/App 布局固定 `h-full/min-h-0` 与局部滚动边界，避免窗口缩放、拖动或长内容后出现底部黑屏/空白。 |
| v3.4 | **定位转向（2026-08 定稿，§11）**：从「通用 Agent 控制台」演进为 **AI 科研工作台**（底层六 CLI 统一控制台 + 表面科研流水线；AI 干活、Ccode 管活、人拍板）。理由：harness（启动/配置/监控外壳）随 CLI 厂商自带工具成熟而贬值，验收层（人工评审才合并）反而升值；科研流水线是控制台能力的深水用法，能把工作区/评审/技能/统计串成完整链路。同步定稿三条纪律（科研语义进模板不进逻辑 / 验收层是护城河 / 跨厂商中立 API+官方账号双轨）、量化目标（开步 ≤3 次点击、产物传递 0 次手动复制路径）与五个核心机制（project.toml 档案卡 / Pipeline 模板 / 一键开步 / 接力包 / artifacts.yaml 提货单），新阶段 P0–P5 见 §11.4 |
| v3.5 | 否决 AI 自动拆任务 / Agent 编排引擎：等于自造 meta-agent，复杂度与责任边界失控，与「人负责拍板」定位冲突；流水线步骤由模板预设 + 人工开步驱动 |
| v3.6 | 否决 MCP 协议接入 / 自建协议：Ccode 无 tool-call 循环，接入 MCP 属概念错位；**MCP 配置分发 ≠ 接入**，分发仅列 backlog 调研项 |
| v3.7 | 否决智能路由引擎（按任务自动选 agent/模型）：只做使用数据展示（统计页），不替用户做路由决策，避免黑盒归因与厂商中立性争议 |
| v3.8 | 否决 Docker/VM 沙箱、daemon 化、手机同步：均属贬值层，投入大、与桌面控制台形态不符，安全边界依赖各 CLI 自身机制（codex 沙箱等）即可 |
| v3.9 | 否决 Zotero 式文献库 / 数据表格查看器：别人的战场；文献与数据只做流水线产物（笔记/bib/提货单），不做专业管理工具；此决策仍有效：内核 `zotero_import` 只读 sqlite 快照写项目，个人库写入仅可由可选技能在用户明确意图和授权下执行 |
| v3.10 | 否决 AI 全自动写论文绕过评审：触碰「验收层是护城河」底线——每步成果必须人工评审才合并进入下一步 |
| v3.11 | 否决 keyring 回退：macOS 钥匙串对未签名开发构建因 cdhash 失配丢条目（v0.3 已定论），0600 `keys.json` 不动摇 |
| v3.12 | 否决「无缝继续」表述：跨 Agent 交接在技术上不存在真正的上下文无缝迁移，一律称「接力」（结构化简报 + 显式接力链，AI 摘要仅可选增强） |
| v3.13 | 适配器注册表（§11.4 P1d）：「添加新 agent」澄清为新增 CLI 厂商（第七八个终端工具），要求降低接入成本——agents.rs / skills.rs / updater.rs / profiles / 官方账号字段等 per-agent 硬编码 match 收敛为中央声明式 AgentSpec 注册表（一个 CLI 一张规格），各模块从注册表读规格；**边界：会话解析器与 usage 提取器不可纯数据化**（各家格式本质不同），保持每 CLI 一个解析器文件，注册表只做分发入口。效果：加新 CLI = 一张规格表（纯数据）+ 一个解析器文件 + 测试。P1d 先行或与 P1a 背靠背（官方账号字段正是规格表字段，先注册表后填数据避免改两遍），250 个既有测试兜底重构安全；P5 的「适配层标准路径文档」随之撤销 |
| v3.14 | P2a PDF 内嵌预览落地：**直接上 pdf.js**（跳过 WKWebView spike——原生渲染拿不到选区文本且三平台行为不齐，选段问 AI 是硬需求）；pdfjs-dist 精确 pin，渲染器随 PdfPreview 组件动态 import 拆独立 chunk，worker 走 `?url` 资产；canvas + textLayer 只渲染当前页 ±1。新增 `read_pdf_bytes` command：**四类白名单**（注册项目登记资源 / 注册项目根 / 工作区·仓库根 / 终端标签 cwd hint）之外拒绝，canonicalize 防符号链接绕过，单文件 100 MB 上限；**传输走 base64 字符串而非 raw bytes**——macOS/iOS 的 Raw 响应会退化为逐字节 JSON 数字数组（tauri protocol.rs 实测），大 PDF 下不可用。选段问 AI = pty_write 逐字注入活跃标签输入框，不自动回车 |
| v3.15 | P3 接力 v1 落地（§11.3 机制四，handoff.rs）：`build_handoff_brief` 复用有界尾窗组装结构化简报（任务信息 / 最近 5 条用户要点 + 最后助手回复 / 当前 git 状态 / 接力说明），全文脱敏 + 64KB 上限后原子写 `cwd/.ccode/handoff-<时间>.md`（自定义路径限项目根内，父目录取最近已存在祖先 canonicalize 校验）；v1 不调 AI，AI 摘要保持可选增强。接力链两阶段：发起时按 agent+cwd 登记 `handoff_links` 小表（目标会话尚不存在），列表扫描到「登记后有活动的最新同目录会话」时固化进 `session_meta.handoff_from_*` 并**消费登记**（同目录后续新会话不再误标）；前端「◈ 接力到…」入口 = 终端专注栏 ⋯ 与对话页回放头部 ⋯，目标清单由注册表 prompt_inject + resolve_binary 合成（kimi/opencode 标注需手动并复制简报路径），接力会话在对话页显示「⇄ 接自 <Agent>」 |
| v3.16 | RX2a 笔记阅读模式：md 文件预览默认「阅读版式」——marked 渲染（pin 版本，静态 import 随 FilePreviewEditor 懒加载 chunk，不进主包）；渲染源为 read_file_preview 根约束内的本地可信文件，**不引 sanitize 重库**。排版样式集中 App.css `.md-body`（全主题令牌），v1 代码块不做语法高亮。「阅读/编辑」切换时 Monaco 保持挂载仅隐藏（脏内容/undo 不丢）；「⛶ 沉浸阅读」为 `fixed inset-0 z-30` 全宽覆盖层（与评审覆盖层同形态，终端/PTY 保持挂载，Esc 退出）；外部写盘自动刷新沿用既有 watcher 链路，编辑中（dirty）不覆盖语义不变 |
| v3.17 | P1a 官方账号 + P1d 适配器注册表落地：profile 双类型（API/官方账号，第一批 Claude/Codex/Gemini），连接走终端内 CLI 登录命令、断开引导 CLI 自己的 logout（auth 文件只读）；拉起不注入 API env 且 `env_remove` 同协议残留密钥变量；状态行检测 CLI 配置文件残留 API 密钥并黄色提示「N 项配置冲突」。per-agent 硬编码 match 收敛为 `agent_specs.rs` 中央声明式 AgentSpec 注册表（一个 CLI 一张规格：detect/launch_plan/resume/env、技能分发、安装更新、协议与密钥 env 名、官方账号 login/auth/env_remove）；**边界守住**：会话解析器与 usage 提取器不数据化，注册表只做分发入口 |
| v3.18 | P1b 流水线骨架 + RX1 落地：`.ccode/project.toml` 档案卡（资源清单 + 流水线定义，跟 git 走）与项目注册；工作区页按项目分组 + 步骤胶囊概览（状态从绑定工作区派生，无双状态机；分段进度条收敛为「研究流程 d/t」文字计数）；一键开步 = ensure_git_repo → `commit_project_bootstrap`（只提交 `.ccode`/`.gitignore` 两个自有路径，literal pathspec）→ 建工作区 → TASK.md → 终端预填；**TASK.md 自动加入 `.git/info/exclude`**（脚手架非产物，防全量提交带进分支污染主项目根）；资源面板只登记路径 + 自动发现候选；首启引导做轻量版（空流水线走模板选择器），演示数据完整版留 backlog。RX1：`PipelineEditor` 全宽编辑器为步骤编辑唯一入口（撤销步骤 ⋯ 内联编辑与 + 步骤表单），步骤资源绑定 `resources?: string[]`（空/缺省 = 全部资源，renderTaskMd 只在非空时过滤） |
| v3.19 | P2b 整理为笔记 + RX2b/RX3a 落地：`pdf_owner_project` 归属反查只在后端（登记资源 canonical 精确命中 → 项目根最长前缀，前端不做路径猜测）；写入只走 `append_workspace_inbox`（固定 `notes/inbox.md`、≤64KB、读-改-原子写、canonicalize 双校验防 symlink 逃逸）；无活跃工作区复用一键开步链路。RX2b：跨页「文件树切根」走 store 一次性 `enterCwdReq`；步骤产物面板打开时 `list_dir` 拉取一次（不进轮询；已完成读项目根 main，其余读工作树）。RX3a：会话步骤化——`session_meta` 附流水线步骤名（工作区名命中档案卡 steps[].workspaceName），对话页 badge/搜索/项目内分组统一走该映射 |
| v3.20 | P3 数据 + 接力落地：提货单 `artifacts.yaml` v1 务实版（手动登记 + 流式 md5/大小，已 git 跟踪文件拒绝登记，重复登记更新；大产物不进 git、清单随分支提交，下一步 TASK.md 自动带「上一步产物」段）；图片评审 `ImagePairView` 双栏看图（评审与改动面板共用，>20MB 回落提示）；长任务 OS 通知（注意力状态跃迁 + 窗口未聚焦 + 同标签 30s 去抖，设置页可关）；接力 v1 见 v3.15。RX3b：技能新建/编辑（create_skill/update_skill_content，重名拒绝、覆盖前备份、辅助文件保留）+「◈ 优化」开终端让 Agent 直改库文件；步骤可挂 `skills = [...]`，TASK.md 落「本步骤推荐技能」段（技能本体不进简报） |
| v3.21 | P4 论文 + RX4a + P5 打磨落地：科研论文/毕业论文模板自带 `quarto render` 脚本（开步写入项目 `.ccode/settings.toml`，run 菜单出现 render-draft/render-final；RX4a 追加 export-docx 同 md 导出 docx）；docx 走 mammoth 阅读版式（只读，>50MB 不渲染）；提货单登记的根外产物按精确路径纳入 PDF 白名单（P4 白名单扩展）；bib 联动以模板简报引用 references.bib 的务实形式落地。**逐 hunk 验收 v1 边界 = 仅未提交改动**：hunks 一律取未暂存 diff（工作树 vs 暂存区），丢弃 = `git apply -R`、暂存 = `git apply --cached`（补丁再经 `patch_targets_single_file` 校验只指向该文件）；勾选提交遇部分暂存走临时索引提交（`commit_selected_with_index`，提交后按路径 `git reset -q HEAD --` 同步真实索引）；已提交的累计 diff 禁止逐 hunk；新文件整文件算一块。**订阅口径**：官方账号用量显示「订阅」不计费（usage schema v6）；任务成本按工作区归因（schema v5）；跨标签聚合视图 `run-overview.ts` 纯逻辑按「要你管」排序 |
| v3.22 | 界面白话双层 + 精简收敛：主文案一律白话（保存到历史 / 多出 N 个保存点 / 改动说明 / 相对主分支），git 技术信息降二级（小字 mono、悬浮 title、详情 popover），**不加任何模式开关**；纯逻辑集中 `git-status-groups.ts`。管理列表只保留识别信息、状态与一到两个高频动作，低频项进「⋯」；工作区 PR/归档收口到统一全宽评审内确认执行（唯一例外：进行中的 merge 冲突保留行内「解决冲突」入口，仍进同一覆盖层）。Monaco 预览关闭 unicode 高亮（WKWebView locale 不命中致全角标点被黄框套住，中文笔记纯噪音） |
| v3.23 | 接入第七个 agent **CodeBuddy Code**（v2.132.0 实机验证，matrix §7）：注入只认 `CODEBUDDY_API_KEY/BASE_URL/MODEL`（ANTHROPIC_* 无效），协议 Anthropic 兼容；prompt_inject=位置参数、`-p` 无头、`-r <id>` 恢复、`--session-id` 固定会话名（pty 复用既有固定 ID 链路）。会话 `~/.codebuddy/projects/<slug>/<uuid>.jsonl`（slug 规则同 Claude；行 schema 与 Claude 不同构故独立解析器，时间戳为毫秒 epoch；usage 字段未实证，提取器尽力而为待真账号补全）。官方账号 TUI `/login`（浏览器 OAuth），env 优先压账号（实测 401）故拉起必须 env_remove；设为全局写 `~/.codebuddy/settings.json` env 块。落地形态验证 v3.13 注册表设计：新 CLI = 一张 AgentSpec（纯数据）+ 独立会话/usage 解析器 + 测试，agents/pty/updater/skills 零改动 |
| v3.24 | 接入第八个 agent **Cursor CLI**（2026.08.04-aaa8809 实机验证，matrix §8）：二进制用 `cursor-agent`（不用太通用的 `agent`）；**首个 env+flag 混合注入**——key/端点走 env（`CURSOR_API_KEY`/`CURSOR_API_ENDPOINT`），模型只能走 `--model` flag（bracket 参数化原样透传），注册表新增 `SpecialLaunch::CursorFlags` 变体（api/official 两路径同形，official 不注入 key 但保留模型 flag）。端点是 **Cursor 专有协议**（非 OpenAI/Anthropic 兼容）：不设供应商预设（presets.ts 注释说明），profile 三层验证的第三层标记「不支持云端验证」只给本地两层（不硬套 ApiKind）。会话 `~/.cursor/projects/<编码cwd>/agent-transcripts/<uuid>/<uuid>.jsonl`（目录名=文件名=session id；`agent ls` 是 Ink TUI 非 TTY 会崩，发现只能文件扫描；type 枚举已知但完整字段样本未验证——独立防御式解析器，未知 type 跳过，文本/时间戳/会话 id 按候选字段名提取）。`~/.cursor` 与 IDE 共享：**会话删除不走目录级白名单**，由 `cursor_deletable` 精确限定 `projects/*/agent-transcripts/**/*.jsonl`（同根 auth.json/IDE 文件拒绝）；凭证默认 macOS 钥匙串（`AGENT_CLI_CREDENTIAL_STORE=file` 才落 auth.json），检测说明标注双通道；技能 `~/.cursor/skills-cursor` 未验证 CLI 是否真读，**强制 copy 分发**（`allow_symlink_for`）；无 brew/npm 包，安装走官方脚本、更新走非交互自更新 `cursor-agent update`；Windows 路径未验证（注释标注）。usage 提取器按字段名候选尽力而为，待真账号样本补全 |
| v3.25 | 全站界面确立“科研工作台优先”的信息架构：侧栏保留全部页面但按 **工作（工作区/终端/对话）→ 能力（配置/技能）→ 管理（统计/设置）** 分层，首次启动默认进入工作区；不把配置中心继续当首页。视觉借鉴高密度桌面工作台的对象列表、上下文栏和三栏结构，但不照搬 Git 客户端导航；工作区流水线、Agent 执行与人工评审仍是产品主轴。常规页统一使用 `PageFrame/PageHeader/PageToolbar`，标题栏只放当前上下文与唯一主动作，筛选进入独立工具栏；终端、对话和技能预览保留各自分栏与挂载语义。全站继续使用七套沉浸深色主题、零阴影、hairline 分隔与单一 CTA，不新增浅色或彩色图标（浅色否决已于 v3.44 作废）。 |
| v3.26 | 工作台布局进一步按对象规模收敛：工作区页从“所有项目纵向堆叠”改为 **左侧项目导航 + 右侧当前项目流水线/任务详情**，项目状态点直接表达活跃与待处理数量；技能页取消“一个 Agent 一列”的横向矩阵，主列表固定为技能/来源/应用计数/操作，选中后在右侧详情以自动换行网格管理 Agent 分发和阅读 SKILL.md，新增 Agent 不再改变主表列数。终端模块的文件树、标签、启动栏及右侧面板 UI 字号统一提高一级，xterm 新用户默认字号由 13 调为 14（仍尊重设置页 11–18 的用户选择）。 |
| v3.27 | 工作区、终端、对话三类高频工作页确立两级控件尺寸：标题栏与终端启动表单统一 32px，任务行、步骤胶囊、回放头部和图标操作统一 28px；可点击状态项同样保证 28px 点击区。主次操作只通过 CTA 填充、边框和文字色区分，不再通过同一操作组内的高度差制造层级。终端工作区外层与 xterm 画布共用主题 canvas 背景，避免空终端出现突兀色块。 |
| v3.28 | 全站页面建立统一留白节拍：常规页标题区、工具栏和主体内边距统一提升一级；工作区项目头、流水线步骤带和任务行增加适度垂直空间，低对象数量时保留连续主题画布，不用额外卡片或说明填空。 |
| v3.29 | 工作区项目详情建立单一职责入口：流水线步骤条改为等分列，每个步骤上方进度线与下方胶囊一一对应，窄窗口整体横向滚动而不换行。流程仅保留「开始 / 恢复 / 解决冲突」这类推进步骤的动作；未创建步骤只显示「开始」，不再重复显示同义的「待开始」，已归档步骤显示「已归档 + 恢复」。终端与普通评审统一由下方工作区任务行执行，产物查看与目录定位收进步骤「⋯」。编辑流水线、模板替换等项目级操作统一进入项目头「⋯」，不在流程末尾重复。已合并且无新提交的任务行只保留左侧「已合并」状态，不再显示语义冲突的「评审」；新提交后评审入口恢复。底层终端、评审覆盖层、产物读取与 Git 状态机均不变。 |
| v3.30 | 终端工作台参照 Codex/Review 的稳定三段结构：左侧只负责上下文（项目、工作区、文件树），中间只负责 Agent 终端执行，右侧成果工作台固定为「对话 / 文件 / 改动」三模式并默认可见。启动栏删除重复的「对话」按钮，右侧工作台增加统一标题、当前目录上下文和唯一入口；「文件」包含文本/PDF/docx 预览编辑，「改动」包含 Git 状态、提交和任务审阅入口。保留右侧拖拽宽度、宽屏隐藏工作树、PTY/会话挂载和全宽评审覆盖层，不改变底层进程与 Git 语义。 |
| v3.31 | 端口运行时监控（portwatch.rs，工作区页尾部默认折叠区）：列出本机 LISTEN 端口并标注归属——cwd 最长前缀命中工作区 worktree / 注册项目优先（项目嵌套归内层，组件级前缀比较防 myrepo2 误命中 myrepo），回落**活跃**工作区 CCODE_PORT 段（仅 active，与端口 env 下发口径一致），其余「系统/其他」；归属数据源（app.db 工作区/项目表）读取失败降级为空标注，不阻断端口列表本身。「终止」v1 只发 SIGTERM（进程不退由用户稍候重试，不自动升级 KILL），kill 前重新列举确认该 pid 仍在监听，防 pid 复用误杀；unix 走 lsof（resolve_binary → /usr/sbin 等固定候选，GUI 短 PATH 兜底），cwd 批量取 `lsof -a -p <pids> -d cwd -Fn`；Windows 走 netstat -ano + tasklist（无 cwd 轻量接口，cwd 归属不可用、段归属仍可用）。前端展开才拉取 + 手动刷新，不轮询 |
| v3.32 | Claude Code hooks 精确注意力标记落地（v0.7 留 v2 的评估项，ruflo 实证 hooks→状态文件链路可行）：设置页开关显式开启后才写 `~/.claude/settings.json` 的 hooks 段（UserPromptSubmit/Stop/Notification 三事件，命令把事件 JSON 加 unix 秒前缀追加到 `<config>/ccode/hooks-state/claude-hooks.jsonl`），写入遵守备份+原子写、只动 hooks 键、用户已有 hooks 合并不覆盖、移除只删含状态日志路径的条目、配置损坏拒绝写。`session_tail_state` 对 claude-code 优先读事件日志按 session_id 取最新事件（UserPromptSubmit→working / Stop→done / Notification→confirm），缺失或超 10 分钟无更新回落尾部推断；消费侧（终端注意力点/运行中聚合/OS 通知）零改动。备份文件命名用纳秒后缀防同秒开关覆盖 |
| v3.33 | 走查去层级冗余：终端右栏页签行与对话头部**合并为一行**（撤销 v3.30 的「统一标题 + 当前目录」行——标题/agent/会话 ID/状态/完整回放收进页签行右侧小字，文件/改动上下文由各自内容头部承担），终端三带头部同为 h-9 对齐；左栏「打开的标签」「最近项目」改一行式折叠（默认收起，三区标题统一 10px 灰字、点击区 ≥28px），项目区+文件树为常驻主体——评估过「打开的标签并入项目区」方案后否决：聚合视图是跨项目「要你管」排序，项目区只覆盖当前项目，合并会丢跨项目总览且增加项目区噪音（工作区注意力点项目区已有）。对话页分类筛选展开后 agent 节点直接平铺项目，去掉 agent 层二次折叠（计数/右键删除不变）。默认主题 hairline 自 #2d3448 调柔至 #282e42（用户反馈“亮线生硬”；其余六主题 hairline-vs-inset 对比度实测在同一档，不动）；对话页列表栏标题对齐 PageHeader 的 16px semibold 档 |
| v3.34 | 对话页分类筛选改**左右主从栏**（撤销 v3.33 的「agent 平铺项目」——全平铺导致项目一多就要长滚动找目标）：展开后左栏固定列出 全部对话/Ccode 内部 AI/各 agent 及计数（一眼看全，无需滚动），点 agent 即筛选并在右栏列出其项目（顶部「全部项目」回到 agent 整体），再点项目精确筛选，两击到位、无嵌套折叠；两栏各自 max-h 滚动互不挤压。评估过 pill 行筛选方案后否决：8 个 agent × N 项目的胶囊行换行不可控，照样吃纵向空间且项目计数无法同屏。右栏聚焦 agent 独立 state（显式点选优先，失效回落当前筛选/列表第一家）；项目行右键批量删除、计数口径与归档开关联动不变；agent 行由 div 改 button，键盘 Tab 可达 |
| v3.35 | 界面线条语言批次（用户反馈"看着像一个个格子区域"）：确立**去格子化**规则——内联内容容器（工具栏/分区/面板/卡片式列表）一律去 1px 描边，靠底色明暗差 + 统一圆角 + hairline 分隔线分层；边框只保留给浮层（弹窗/浮出菜单）与控件（按钮/输入框）；PageToolbar、设置页 Section、端口区、流水线 strip、资源/产物/模板面板、PipelineEditor 步骤卡、历史时间线列表、终端搜索条等全站收敛。七主题浮起梯度校准（ayu/mocha/neutral/dracula/shadcn 的 strip=inset 塌陷全部拉开，默认主题 strip→inset→raised 步进匀开）；新增 `--color-editor-bg/fg/line` 令牌（各主题独立取值），Monaco 编辑器经 MutationObserver 监听 data-theme 实时换肤（原焊死默认主题色）。共享控件收敛进 PageFrame.tsx（rowActionClass/ghostActionClass/fieldClass/searchFieldClass/hoverRevealClass + SegTabs 组件，约 100 处散落复制替换），删除配置页专属别名令牌 pg/grp/hl2/pl1/pl2/okb/warnb。对话页分类筛选修正主从交互（修 v3.34 的"点 agent 即筛选"）：左栏点 agent 只聚焦右栏、不再立即筛选并关闭回放，右栏才落筛选，选中自动收起 |
| v3.36 | 改动面板改**主从分栏**（用户给外部 Git GUI 参考图：左 diff 右文件列表）：点文件行从「行内展开」改为左栏 diff 主区 + 右栏 176px 紧凑文件列（状态徽标 + 文件名，勾选框保留，选中行浅填充，再点当前行或 × 收起回全宽列表）；diff 主区承接原展开区全部能力（逐 hunk 丢弃/暂存、部分暂存提示、图片双栏、截断标记），取消行内展开的 max-h 高度帽（分栏后由主区自滚动）。WKWebView 不显示 title 悬浮——diff 入口改 hover 才现的可见「diff」小字提示。随后用户拍板两处视觉校准：紧凑 diff 增删行**整行铺语义深底**（bg-ok/bg-err，推翻 v3.2 的禁铺色约定，参考图即整行铺色更清晰）；**全局字体去"发白发飘"**——body 去掉 `-webkit-font-smoothing: antialiased` 恢复次像素渲染（macOS 深色下 antialiased 把笔画削薄），diff 正文 11px→12px 档（终端工作台内实际 13px） |
| v3.37 | 线框二次收敛（用户 Dracula 主题截图走查"还是像格子"）：**六套非默认主题 hairline/field 全部调柔**（v3.33 只调过默认主题；实测 Dracula hairline 与底色亮度差 ≈40 远硬于默认主题 ≈12，六主题统一压到默认档位）；终端左栏「打开的标签/最近项目/项目」区标题与工作区 rail 底部横线**去线改留白分层**（错位横线是最强的格子感来源）；搜索框去描边化（searchFieldClass 改 inset 底色 + 聚焦加深，不再画框）。对话页分类筛选**改回单列纵向手风琴**（用户反馈左右主从栏"一横一竖难受"，取代 v3.34/v3.35）：点 agent 只展开/收起项目子列表（左侧缩进线表达层级），「全部项目」/单项目行落筛选并自动收起，点 agent 不再动筛选/关回放的语义保持。同批**侧栏向 Codex 看齐**：品牌区去渐变去下线、工作区 rail/终端工作树/对话列表栏的头部横线全拆，侧栏只留全高竖分界 + 底部管理区一根横线，分区间一律留白 |
| v3.38 | 侧栏按页面自动收展（用户提出「移到顶端」，评估后否决全局顶栏：垂直空间全页征税、与 macOS 标题栏叠罗汉、专注模式插槽与运行徽标需重设计；多列宽度压力其实只在终端/对话页）：进入终端/对话页自动收成 56px 图标栏，离开恢复 localStorage 手动偏好；手动折叠/展开置 `navManual`（session 级）停止自动跟随；`setNavCollapsedAuto` 不写 localStorage，防自动行为污染手动偏好。同批**全站线条细化**（用户反馈"线条再细一点"）：App.css 统一把 border/border-t/b/l/r 与 divide-x/y 覆写为 0.5px（Retina 出真发丝线，1x 屏浏览器兜底 1 物理像素；focus-visible outline 保持 1px 不动）；侧栏底部管理区横线改 5% 白隐约细线（用户否决全拆），常规页 PageHeader 底线同批拆除（标题栏靠留白分层） |
| v3.39 | **首页注意力收件箱**（第一性原理讨论后用户拍板做第①条）：工作区首页顶部新增「待你处理」区——聚合工作区冲突/可合并（health 页内已有）+ 终端标签待确认/已完成，排序 冲突 > 待确认 > 可合并 > 已完成，为空整块不渲染（零噪音）；每条 = 状态点 + 一句话 + 直达按钮（复用 openReview / resolve-conflict intent）。数据管道：TerminalPage 的 run-overview inputs 镜像进 store（`terminalRunInputs`，不新增轮询），跳转走一次性 `focusTabReq`（终端页可见时消费 → activateTab；已关闭标签静默忽略） |
| v3.40 | 键盘流与唤回闭环（第一性原理建议③④⑤落地）：**⌘K 命令面板**（`CommandPalette.tsx` 浮层 + `command-palette.ts` 过滤纯逻辑，命令 = 七页跳转 / 七主题切换 / 侧栏显隐；↑↓+Enter+Esc）；**⌘1–⌘7 页切**（顺序同侧栏分层）；**⌘\\ 执行态隐藏侧栏**（store `chromeHidden`，session 级不持久化；⌘K 与 xterm 无冲突——清屏是模拟器键位本应用未实现，⌘F 已被终端搜索占用）。**通知唤回闭环**：注册 `ccode.attention` 通知动作类型（「去处理」按钮），`onAction` → 聚焦窗口 + 回首页收件箱；macOS 横幅样式不显按钮（系统设置决定），正文点击走系统默认激活，收件箱双通道接住。主题清单抽 `src/themes.ts` 单一出处（设置页/命令面板共用） |
| v3.41 | **快捷键自定义**（设置页「快捷键」分区）：命令面板/隐藏侧栏两个绑定支持点击录制新组合键（`hotkeys.ts` 组合串纯逻辑："mod+shift+key"，mod=⌘/Ctrl，空串=禁用，冲突拒绝），⌘1–⌘7 页切整组开关；三个字段入 settings.rs（hotkeyPalette/hotkeyHideChrome/hotkeyPageSwitch，patch 语义 Some 覆盖含空串）。**通知直达**（补 v3.40 的半步）：通知 extra 携带 tabId/cwd/kind，onAction 分级路由——已完成且 cwd 命中任务工作区（`list_workspaces` 精确比对）→ 直达评审覆盖层；待确认/其余 → 聚焦对应终端标签；无 extra → 首页收件箱。**收件箱后端直查**：外部 live 会话（无终端标签可跳）经 `session_tail_state` 直查（live 且非内部、上限 10 条），待确认条目进收件箱，点击走 `openSessionReq` 打开对话页回放——终端页未挂载不再是收件箱盲区 |
| v3.42 | **科研操作流去摩擦批**（第一性原理走查后用户拍板全做，六件）：①产物微循环——步骤产物面板升级**核验清单**（✓/— + mtime + 10 分钟「刚更新」+ 手动刷新不轮询），md/PDF 选段浮动条加「↵ 直接发送」（pty_write 一次拼接 \r）；②**沉淀为技能**——选段「✦ 沉淀为技能」→ `ai_distill_skill`（脱敏+8KB+JSON 容错）→ 技能页新建弹窗预填（`skillDraftReq` 一次性请求）；③结构归位——收件箱上提**横跨两栏**（全局事项不嵌单项目详情栏），终端左栏两段化（删「打开的标签」区，「最近项目」收进搜索行 ⌄ 浮层）；④启动栏模型改 **combo-box**（可输可选，`ccode.modelHistory.<agent>` 历史上限 10，「新增模型」概念消失）；⑤对话筛选 chip 行并入「分类筛选」行尾（当前口径 + × 同行）；⑥**评审合并成功一键开下一步**——开步链路抽 `src/pipeline-start.ts` 单一出处（renderTaskMd/startPipelineStep/buildWorkspaceTerminalRequest），合并成功横幅挂「▶ 开始下一步」（下一步 = 当前步按 workspaceName 命中后第一个无同名工作区的步骤；合并并归档成功即关覆盖层不出入口） |
| v3.43 | **16 条走查批**（用户逐条反馈）：①侧栏自动收展删除（收展全手动）；②统计归入「能力」组、底部只留设置，组标题 11px；③侧栏品牌/图标尺寸随宽度优化；④胶囊/菜单重复入口去重（终端/评审只留任务行，产物只留胶囊按钮）；⑤端口区分本应用/系统其他两段 + 外部进程终止二次确认；⑥ok 绿改深色兼容哑光绿 #4cc38a；⑦「已合并」改行内小字状态；⑧状态点全局统一 size-2；⑨左栏 « 收起态删除；⑩修 chromeHidden 下专注渲染失败（portal 机制随专注收敛整体删除）；⑪专注内容遮罩去模糊；⑫专注收敛为「专注终端/专注内容」双模式 + Esc 退出；⑬筛选选中不再自动收起面板；⑭profile ⋯ 菜单「复制到其他 agent…」（后端 `copy_profile_to_agent` 密钥不出站，同协议族校验，双份口径前端禁用/后端强制）；⑮GitHub 导入技能自动分类（默认仓库名）+ 来源列可点跳原地址（plugin-opener）；⑯修快捷键录制（WKWebView 点击 button 不给焦点 → 改 window capture 监听 + `captureDecision` 纯逻辑） |
| v3.44 | **五件走查批**：①流水线 strip 收敛（删列间 → 箭头、待开始列也渲染灰点状态补齐五列结构、⚠ 提示改 strip 右上角浮贴不独占行）；②修专注内容"终端黑了"（遮罩 bg-black/50→25 且不遮顶部标签条）；③对话筛选：浏览筛选不收起、**选中具体会话才自动收起**；④技能列表加「分类」列、技能列只显名称（描述收进详情面板）；⑤**主题系统扩容**：七套深色文本对比度按阅读上调一档 + **新增七套对应浅色**（方向翻转配方：rail 略暗于 canvas、面板向白浮起、cta 加深保对比；Catppuccin 浅色直接用官方 Latte、shadcn 用官方浅色骨架；白色半透明 hover/缩进线/滚动条在浅色下统一翻转为黑色半透明；Monaco editor-* 令牌与 xterm bg/fg 表同步补齐；主题清单 themes.ts/settings.rs KNOWN_THEMES/XTERM_BG_FG 三处同步）。「浅色模式否决」就此作废 |
| v3.45 | **流水线胶囊状态分层 + 产物入口搬家**（用户明确规格）：胶囊只突出当前步骤，全部状态文字（已完成/进行中/待开始）从胶囊撤下——已完成/已合并 = ✓ + 步骤名；当前步骤（进行中/待评审/阻塞/已归档待恢复）= cta 描边高亮 + 第二行按状态展开动作（待评审无动作显示「到下方任务行操作」小字）；未开始 = 编号 + 名称降对比，「开始」hover/focus 才现；步骤 ⋯ 收胶囊右上角 hover 才现；进度段不动。产物核验清单从胶囊移到**任务行行内手风琴**（抽共享组件 `ArtifactChecklist.tsx`，步骤按 workspaceName 反查 project.toml；已合并行保留入口读项目根/main，其余读工作树；打开拉取一次 + 手动 ⟳ 刷新语义不变；展开态按工作区 id 记忆、切项目清空）。开步/评审/合并逻辑零改动 |
| v3.46 | **流水线大圆步进器**（取代 v3.45 胶囊分层与进度段）：名称带与步进器带两个同列网格；虚线为**真实 flex 块节律**（`StepperCell`：5px 块 + 5px 间隙全是真实元素，块数按列宽 ResizeObserver 现算，与圆心同轴、跨列连续，永无渐变相位残段/双块）；**大圆 24px 纯色实心（内无字符）= 状态色 + 唯一主推进点击**（done=ok、进行中/checking=cta pulse、待评审=cta-pill、阻塞=warn、pending=实心灰；点击按状态 startStep / 恢复归档 / 跳终端——进行中/待评审/阻塞圆均跳终端 / done 开主仓 shell 终端，状态与目录/agent/profile 收进悬浮 title）；**圆前/圆后小方块 = 节律中的普通虚线块 + 28px 透明热区**，视觉混在虚线里、hover/focus 提亮才现——圆前 = 打开流水线编辑器并定位该步骤卡片（聚焦简报框），圆后 = strip 下方就地展开 ArtifactChecklist 产物手风琴（root 口径同任务行：done 读项目根、其余读工作树、无工作区禁用）；解决冲突/评审/合并仍归下方任务行，步进器不再放第二行动作 |
| v3.47 | 走查零碎批 + 按功能 AI 配置：技能页三修（来源列显示 owner/repo[/subdir] 具体地址并可点跳原地址；详情面板只钉名称行、其余随内容滚动——修"上半部分被挡住"；SKILL.md「◈ 翻译为中文」复用 ai_prompt 一次性调用、译文随会话缓存不写库）；课题主题从悬浮提示改为项目头常驻小字（悬浮只放补充信息的规则确立）；配置页模型列全量展示（`·` 连排）；工作区项目栏右键菜单（重命名/复制路径/移除注册）+ rail 底部占位删除（添加入口收进栏头 + 钮）；**内置 AI 按功能独立配 profile**（`settings.aiProfiles` map：commit/summarize/pr/distill/conflict/translate 六键，解析顺序 显式 > 功能专属 > 全局专用 > 最近使用，专属失效回落）——动因：翻译等轻任务落到大模型太慢；**步进器完成色独立为 `--color-done`**（14 主题各配低饱和绿，与 ok 状态绿解耦，用户反馈亮绿突兀） |
| v3.48 | **长时工作色彩校准**（用户反馈沉浸黑实为墨蓝、不适合长时间编码/阅读）：默认主题去蓝化——基底从深蓝黑改暖中性炭黑（rail #0a0b0e/canvas #101218），文字从冷白灰蓝改暖纸白（l1 #e9e6e2/l2 #bdbab4），folder/tabline/editor 面同步去蓝；shadcn 深色同步减蓝；midnight-light canvas 调暖（#f4f4f1）；xterm midnight bg/fg 跟随。原则：不纯黑、低蓝光、文字不刺眼 |
| v3.49 | **macOS 对话框与关窗链路收口**：wry 0.55 的 WKWebView 未实现原生 JS `confirm/alert/prompt` 委托，确认、提示与输入一律使用应用内组件，禁再引入原生 JS 对话框；全局 promise 版 `ConfirmDialog.tsx` 宿主挂 App 根部，覆盖普通页面与全屏评审层。终端 `onCloseRequested` 仍只对存活 Agent 统一确认，但 Tauri 前端封装会调用 `window.destroy()`，确认后还会调用 `window.close()`，因此主窗口 capability 必须同时保留 `core:window:allow-destroy` 与 `core:window:allow-close`，否则进入终端页挂载监听后无法退出 |
| v3.50 | **Release 触发去重**：SSH:443 的 tag push 是否自动触发 Actions 以 GitHub 实际 run 为准，不再假定 deploy key 一定不触发；推 tag 后先检查对应 SHA/tag 的 push run，存在则复用，30 秒内不存在才手动 workflow_dispatch。两个入口不得并行打包同一 tag，避免 tauri-action 竞争创建或上传同一个 Release |
| v3.51 | **Windows 闪窗修复 + 一键诊断包**：正式版无父控制台时，终端页 Git 状态轮询会让每个 `git.exe` 创建 `conhost.exe`，开发版因继承控制台而无法复现；所有非交互后台命令统一经 `process.rs` 加 `CREATE_NO_WINDOW`，外部终端保持可见。设置页诊断升级为 ZIP 支持包：系统/WebView2/GPU/WebGL、语言/输入法、功能开关、应用日志和有界进程生命周期；不采集环境变量，参数与日志 Rust 层脱敏，系统级只额外观察 CTF/TextInputHost。后台命令包装与 250ms 扫描由 `cfg(windows)` 隔离，macOS/Linux 继续使用标准 `Command` 且无监控线程。 |
| v3.52 | **诊断包驱动的收尾修复**（Windows 现场包 `ccode-diagnostics-2026-08-09` 离线分析结论）：① git 仓库探测风暴——改动面板 8s×挂载标签轮询使非仓库 cwd 每轮真 spawn git（实测 85 秒 73 次同目录 `rev-parse`），`git_info::probe_is_work_tree` 增加 30s 负缓存（只缓存否定结果，init 后主动失效）；② `list_repos` home 排除被 `canonicalize` 的 `\\?\` 前缀绕过，home 改同口径规范化后再比；③ WebGL 探针「renderer 不明保守回退」收窄为仅 Windows，避免 WKWebView 屏蔽 debug renderer 信息时误伤 macOS WebGL 渲染。spawn-hook/扫描辅助函数全部 `cfg(windows)` 门控，非 Windows 构建零警告。 |
| v3.53 | **技能一键应用更新**（§6.13 收尾）：`apply_skill_update` 按安装时记录的 repo/ref/subdir 重下 zipball，`import_zip_impl` 新增 `only` 过滤保证只覆盖同名技能（同仓库其他技能不新增不覆盖），复用覆盖+备份路径并刷新 revision 基线；下载循环与版本回写抽为 `download_github_zipball`/`record_github_revision` 供导入与更新共用。上游改名/移动时明确报错引导手动重新导入。前端在详情面板「GitHub 可更新」旁与行 ⋯ 菜单各加一处一键入口，确认走 confirmDialog。 |
| v3.54 | **步进器信息可达性 + 原生控件主题同步**：① 大圆悬浮信息从原生 title 改应用内 tooltip（`useHoverTip`/`HoverTip`：fixed 定位、横向钳制、滚动/缩放/点击即关，事件挂包裹 span 禁用态可用）——原生 title 在 WKWebView 不渲染或残留串到相邻控件；圆与小方块统一，禁回退原生 title。② 大圆右上角注意力角标（待确认=warn/已完成=done，confirm 优先），只读消费 `terminalRunInputs` 镜像不新增轮询。③ 切主题同步原生窗口外观（`applyTheme` → `setTheme`），修复深色主题下原生 `<select>` 弹出系统浅色列表；capabilities 加 `core:window:allow-set-theme`。 |
| v3.55 | **官方账号检测不再把 API Key 模式算成「已连接」**：codex `auth.json` 顶层 `OPENAI_API_KEY` 从凭证字段表移除，改由 `OfficialAccountSpec.api_key_fields` 单独识别——官方 `--api-key` 与第三方中转（cc-switch 等）写出的文件形状相同，无法区分，状态行如实显示「API Key 配置，不是官方账号登录」（`AuthProbe::ApiKeyMode`，优先级在损坏之下、未识别之上）。同批：**脉冲动画有界化**——新增 `animate-pulse-brief`（App.css，3 周期≈6s 后静止，状态复归重播），步进器进行中圆与项目区工作区状态点从无限 `animate-pulse` 换用；骨架屏等加载态保持无限脉冲不变。 |
| v3.56 | **MCP server 统一清单与分发**（matrix §10 调研落地，§6.15）：新增第八页 MCP（⌘6，能力组技能与统计之间）——统一清单 + 按 agent 开关直写八家用户级配置（读-改-写一个键/段 + 备份 + 原子写 + 读回校验）；codex 走 TOML、四家 JSONC 容错读、密钥引用转各家间接引用字段不落明文；不用各家 CLI 的 mcp 命令分发（语义不一且 codex add 有 OAuth 弹窗副作用）；server 名取交集禁下划线。同批：自定义定价改表格编辑（pricing.json 格式与后端校验不变，存量 `_rate` 保留）；技能分类存量批量回填（`backfill_skill_categories`，GitHub 来源无分类补仓库名）；技能页未分类组固定沉底。 |
| v3.57 | **提炼接力（◈ AI 蒸馏简报续作）**：补 resume（全量上下文带回，长会话污染）与 v3.15 快速简报（仅尾窗摘录）之间的空档——`build_session_digest` 读全会话文本（DTO 层已脱敏，`cap_text_middle` 24KB）经无头 AI（新功能键 `digest`，进设置页按功能 AI 配置）蒸馏成结构化简报（任务目标/关键决策/已完改动/状态待办/下一步/环境约束），AI 输出再过 `redact_and_cap` 落盘 `.ccode/handoff-<时间>.md`；失败行内报错可重试，不免 AI 静默降级。消费三路径：内部同 Agent 新会话（DigestPicker 目标列表来源 agent 置顶，不走 resume）/ 内部跨 Agent（复用接力链登记）/ 外部（`digest_command_line` 按注册表 prompt_inject 拼「新会话 + 读简报首条指令」——**非 resume**，⧉ 复制命令 / ⇗ 外部终端；kimi/opencode 无注入参数复制指令文本手动发送）。入口：对话页回放头部「恢复 ▾」与行内 ⋯、终端标签 ⋯ 与状态条 ⋯。 |
| v3.58 | **页切快捷键逐页可自定义**（取代 v3.41 的整组开关单控）：页切清单抽 `hotkeys.ts` `PAGE_HOTKEY_DEFS` 单一出处（id/名称/默认 mod+1..8，App.tsx 全局监听与设置页录制 UI 同源）；settings.json 新增 `hotkeyPages` map（键 = 页面 id，缺省回落默认，整图覆盖同 ai_profiles 口径），整组总开关 `hotkeyPageSwitch` 保留。`captureDecision` 冲突判定从单一冲突方改为多冲突方数组（八页切 + 面板 + 侧栏互判）。 |
| v3.59 | **收件箱顶部悬浮化 + 按项目摊开 + 侧栏徽标 + done 态文案纠偏**（用户三连反馈："N 条事项把工作区页顶下去"、"没看到收件箱在哪"、"只是回合结束就提示已完成"）：① 收件箱改**顶部悬浮 pill**（absolute 覆盖不占布局，pill 带总数 + 分类摘要「2 冲突 · 1 待确认」，点按向下展开明细浮层，遮罩/Esc 收起，为空不渲染）；② 导航行「待处理」扩到收件箱全口径（`run-overview.ts attributeToProject` 纯逻辑：分隔符归一 + 段边界防 /repo/a2 误中 /repo/a，嵌套根取最长）；③ 条目数镜像进 store（`inboxCount`，WorkspacesPage 唯一写入方），侧栏「工作区」图标挂 warn 色计数徽标（复用终端运行数徽标模式，任意页面可见、有事才出现）；④ **注意力 done 态用户面文案从「已完成」改「已回复」**（收件箱/标签悬浮/通知正文/步进器角标/设置页）——尾部推断只能看到「回合结束等你输入」，看不到任务完成，文案必须如实。三层分工：徽标报数 → 悬浮收件箱列事 → 导航行给分布。走查续批（用户五连反馈）：⑤ 步进器大圆「已回复」绿点角标移除（每回合结束都亮，噪音大于信号），只留待确认黄点；⑥ 侧栏徽标三轮后**全删**（数字胶囊突兀 → 圆点与项目行状态点撞语义 → 裸数字仍嫌吵；用户拍板三平台一个不留，计数只留悬浮 title 与标题栏胶囊/页内 strip），nav 保留 overflow-x-hidden 兜底；⑦ MCP 页 PageFrame standard→wide 对齐技能页；⑧ 收件箱悬浮 pill 遮挡内容被否决 → **文档流单行 strip（32px）+ 展开明细悬浮下拉**（不推布局不遮挡）；⑨ **macOS 收件箱收进自绘标题栏**（用户要 Ghostty 式：`titleBarStyle: Overlay` + `hiddenTitle`，App.tsx 渲染 40px 拖拽区 + 窗口标题 + 标题后收件箱胶囊/下拉；条目改可序列化 `InboxItem` 镜像进 store，`runInboxAction` 统一派发；capabilities 加 `core:window:allow-title`；⌘\ 执行态随 chrome 一起隐藏）。Windows/Linux 保留原生标题栏 + 页内 strip（Overlay 仅 macOS 生效，功能不裁剪、仅 chrome 集成随平台能力）。 |
| v3.62 | **任务卡层：对话的文件夹 + 定稿简报的收集夹**（核心哲学：对话是日志、简报是记忆，卡片是两者的容器）——卡片挂在项目 `.ccode/project.toml` 旁（projects.rs task_cards，写操作过 `ensure_task_project_root` 门槛，list 对非项目返回空表），可挂流水线步骤；**无独立状态机**（卡片自身没有任何状态，进度仍从绑定工作区/会话派生），不碰工作区与评审流程。会话归置存 `session_meta.task_id`（`assign_session_task`，删卡自动清归置，SessionMetaDto 回填 taskName/taskId）。**简报与 TASK.md 的分工**：步骤简报是合同（做什么、交付什么，写死在模板/档案卡），定稿简报是进度与思想快照（做到哪、为什么这么决策）；TASK.md 不预存——开步时三来源现拼（步骤简报 + 项目资源/提货单 + 卡片最新定稿简报全文，`startPipelineStep` 加可选 `briefPath`，读取走 `read_file_preview` 根约束、best-effort 不阻断开步）。**提炼简报升级八段**（原六段 + 思路与理由 + 已否决方向，用户消息原文锚定防 AI 自由发挥），且 DigestPicker 变两段（定稿页 → 发送页）：AI 初稿进可编辑文本框，**人工定稿后才落盘钉卡**（`save_task_brief` → `.ccode/brief-<时间>.md`；定稿简报是项目文档，不走 handoff-*.md 的 gitignore 规则；发送一律用定稿路径 `digestJob.finalized`，AI 初稿留盘不再用；「暂不发送」= 仅定稿落盘钉卡）。工作区页步进器下方新增卡片区（`TaskCardsSection`，按步骤分桶、失效步骤并入「未挂步骤」桶）：「开工」= 开步链路注入最新定稿简报，「继续」= pendingTerminal 预填「阅读简报并继续任务」（kimi/opencode 无注入由 promptDropped 既有处理兜底）。对话页项目筛选下**从按步骤分组升级为按卡分组**（「未归置」恒最前，同原「无工作区会话排最前」口径），meta 行「▤ 卡片名」chip 经一次性 `selectProjectReq` 跳工作区页，⋯「移到卡片…」仅项目筛选下出现。**评审「沉淀到下一步」**：合并成功横幅旁次级入口，评审结论 → 下一步步骤首张卡片（无则以步骤名 `create_task_card`）→ `save_task_brief` 钉入，供下次开工/继续注入。前端纯逻辑集中 `src/task-cards.ts`（分桶/排序/分组/简报时间解析，tests 同步），store 按项目根缓存 `taskCards`、删卡/归置顺带刷新会话列表。 |
| v3.63 | **评审可信度证据 + 上游漂移提醒 + 沉淀触点统一**：① 评审覆盖层顶部新增「可信度」行——`check_citation_health`（新模块 citation.rs，纯 Rust 无 AI）扫工作树 .md 的 Quarto/Pandoc 引用键（`[@key]`/`[@k1; @k2]`/`[-@key]`，保守口径：项必须以 `[-]@key` 起头，带前缀的 `[cf. @k]` 不收）对照 references.bib（根目录优先、其次 `manuscript/`），同行附「产物 X/Y 已产出」摘要（复用 ArtifactChecklist 的 list_dir 定位机制，不另造请求）；路径白名单同 pdf.rs（注册项目根 + 工作区工作树/主仓，canonicalize 后判定）；无 bib/全文无引用/无预期产物时不渲染，进评审一次性读取不轮询，失败静默降级。② **上游漂移提醒（启发式非硬状态）**：`stale_upstream_for` 纯逻辑——步骤 k 的任一上游步骤（序号更小，按 project.toml steps[].workspace_name 绑定工作区）晚于本步「最后推进时间」（已合并取 merged_at、未合并取 created_at；均为 now_iso 定宽 UTC 串，字典序即时间序）发生合并 → WorkspaceDto 附 `staleUpstream`（最晚合并的上游步骤名，仅 list_workspaces 计算）；本步再次合并后 merged_at 推进、自然恢复新鲜，无需额外状态位。前端三处同文案警告色提醒（步进器悬浮卡/任务行状态详情/评审覆盖层顶部），只提醒不阻断。③ **定稿触点统一为「AI 起草 → 人定稿 → 落盘钉卡」**：评审「沉淀到下一步」编辑区加「◈ AI 起草」（`ai_distill_review`，上下文 = 本步提交清单 + diff numstat + TASK.md 全文，**功能键复用 `digest`** 不新增设置项，设置页该行标签改「提炼接力 / 评审沉淀」），输出过 `redact_sensitive_text` 返回、落盘仍走 save_task_brief 的 redact_and_cap 兜底；失败行内报错可重试，不静默降级。沉淀编辑区说明行与 DigestPicker 定稿页措辞统一（「AI 初稿，改完定稿后才会落盘」）。 |
| v3.64 | **开工确认弹层（「开工」改两步：点开工 → 确认弹层 → 确认开工）**：统一承载三诉求——① TASK.md 全文预览（所见即所得：弹层预览与实际落盘共用 `pipeline-start.ts` 的 `renderTaskMd`/新抽取的 `gatherTaskMdExtras`+`readTaskBriefs`，禁复制拼装逻辑；只读 mono 预览）；② 多卡简报融入——本步骤含简报的卡片逐个勾选（纯逻辑 `briefSourcesForStep`/`defaultCheckedSources`/`checkedBriefRefs` 进 task-cards.ts），`renderTaskMd` 的 `finalBrief` 参数改 `briefs: TaskBriefInput[]`（单份直排、多份按卡片名分小节），`startPipelineStep` 的 `briefPath` 改 `briefs: TaskBriefRef[]`；勾选 ≥2 张出现「◈ 融合所选简报」→ 新 command `ai_fuse_briefs`（逐份 canonicalize 根校验 + 每份 8KB/总量 24KB cap，**功能键复用 `digest`**，prompt 要求保留各来源关键决策/思路理由/已否决方向、冲突显式呈现不擅自裁决、末尾注明融合来源）→ 弹层内定稿态（与 DigestPicker/评审沉淀同一措辞）→ `save_task_brief` 钉目标卡（默认出处卡，可换卡或新建）→ TASK.md 改用融合简报；③ 主仓改动协同——弹层顶部与卡片区标题行各一条警告色提醒「主仓 N 个未提交改动」（复用 `git_status`，进项目详情读一次 + 弹层打开刷新，不轮询；非 git 不渲染；**只提醒不阻断**，想法期实验性改动留主仓合法），卡片区提醒点击经 `PendingTerminal.rightTab: "git"` 一次性交接直达终端页改动面板。入口口径：弹层只挂步进器大圆与卡片「开工」两处；评审「开始下一步」保留直开（连续流，简报已沉淀到下一步卡）；「继续」不经弹层。 |
| v3.65 | **项目移除加中间档「清除 Ccode 痕迹（保留文件夹）」**（用户原话：只保留没建项目时的文件夹，其余都删掉）——新 command `purge_project_traces`（projects.rs，结构仿 delete_project_dir_impl）：canonicalize + `guard_project_dir` 防护复用 → `delete_workspaces_for_repo` 清全部工作区（worktree/分支彻底删，同删除项目目录口径）→ `.ccode/` 走 `trash::delete` 系统回收站（可反悔）→ `remove_project_at` 摘注册（未注册容忍）；三者皆无报「没有 Ccode 痕迹」。**不自动 git rm/提交**（自动提交用户仓库违反既有纪律）：.ccode 若被跟踪过，删除显在改动面板由用户自行提交，后端摘要与前端确认框均提示。前端：项目导航右键菜单在「移除注册」与「删除项目目录…」之间加红色项，确认框写清三档命运（文件夹与用户文件保留 / .ccode 入回收站 / 工作区与注册彻底删）；至此三档 = 移除注册（只摘登记）/ 清除痕迹（回未建项目状态）/ 删除目录（连文件夹入回收站）。 |
| v3.66 | **开工确认弹层实测修复批（四件）**：① 勾选区来源范围 bug——`briefSourcesForStep` 原只按 `card.step === stepName` 精确匹配，未挂步骤卡（step=null）与步骤改名后失效的卡永远落选，且来源为空时整个区域不渲染；修复：范围 = 本步骤卡 + 未挂步骤/失效步骤卡（与 bucketCardsByStep 的「未挂步骤」桶同口径），空来源也渲染引导语「还没有定稿简报——对话页 ◈ 提炼接力定稿后会自动钉到卡片」。② 步骤级只读预览：任务卡桶头部「预览 TASK.md」（无卡无工作区也可预览），走 `buildTaskMdPreview`（gatherTaskMdExtras + readTaskBriefs + renderTaskMd 同一出处）。③ **想法期只读保护（软硬两道 + 可切换）**：软 = 聊想法预填指令带「只讨论不动文件」约束；硬 = `AgentSpec.readonly_args` 注册表 + `agents::readonly_launch_args`（codex 剔除 `-s workspace-write` 再追加 `-s read-only`，重复 -s 生效顺序未文档化不赌）→ `PendingTerminal.readonly` → pty_spawn 注入（仅全新会话）。支持矩阵（2026-08-12 本机 --help 实测，录入 matrix 跨 agent 共性结论 §6）：claude/codebuddy `--permission-mode plan`、codex `-s read-only`、gemini `--approval-mode plan`、kimi/cursor `--plan` 为硬保护，qwen 0.21.1 与 opencode 只有软约束。**用户拍板不焊死**：settings.json `discussReadonly`（默认开）由卡片区标题行就地开关（设置页不加行），卡片 ⋯「聊想法（允许改文件）」为单次豁免（开关关时不渲染）。④ **TASK.md 从拼接升级为融合**：弹层预览区改可编辑（状态机 `taskMdEditorReduce`，dirty 后重拼不覆盖人编辑/融合稿，可「恢复默认拼装」），「◈ 融合为连贯 TASK.md」→ `ai_fuse_task_md`（模板简报为主干、卡片思想融入对应段落、去重复与过程性描述、已否决方向保留为约束、冲突显式列出、提货单段由 Rust 按 renderTaskMd 同款格式渲染并要求 AI 逐字照抄到结尾；功能键复用 digest，脱敏不落盘）→ 确认开工落盘 = 编辑区最终内容（`startPipelineStep.taskMdOverride`，写盘仍 write_workspace_task_md 单一路径）。 |
| v3.67 | **文献检索第二层（人肉中转）+ 步骤技能区前置到预览界面**：① lit-search 技能扩写（include_str! 内嵌种子，只影响新播种不覆盖用户副本）——「外部 AI 检索站导出导入」节（Elicit/Undermind/X-MOL/Scholar 网页端导出 RIS/BibTeX/CSV → `papers/imports/`（来源-日期命名）→ Agent 解析去重合并进 screening.md 与 references.bib，DOI 优先标题模糊兜底，保留来源标注，原档备查不删）+「带 key 的 API 检索」节（WoS `$WOS_API_KEY`、Consensus `$CONSENSUS_API_KEY`、Scholar 走 OpenAlex/S2 替代或 SerpAPI `$SERPAPI_KEY`，curl 示例 key 全走环境变量）。② **MCP 预设不造机制**：MCP 页无预设/模板机制，不为三个条目新建预设系统——推荐配置（Consensus hosted MCP `https://mcp.consensus.app/mcp`（实测 401 鉴权在，HTTP 传输，以官方文档为准）+ Playwright `npx @playwright/mcp@latest`（官方仓库核实））写进 lit-search 技能「推荐 MCP」节，用户去 MCP 页走既有粘贴导入（含安全清单确认）；Semantic Scholar 无权威社区 MCP 不加，用官方 REST API 替代。③ **步骤技能区进预览界面**：`StepSkillsChips` 共享组件——步骤级「预览 TASK.md」弹层只读（chip 点击展开一句话描述），开工确认弹层可编辑（× 移除 + ＋ 下拉添加）；增删经新 command `update_step_skills(project_root, step_name, skills)`（项目门槛 + 步骤存在校验 + 读-改-原子写 project.toml，不走整份 write_project_config 往返）**写回步骤定义**（影响以后所有开工），成功后重读档案卡同步弹层与父级 cfg，TASK.md 预览即时联动。 |

| v3.68 | **人工事项（人机分工清单）+ agent 人工请求 + 收件箱分类胶囊**：① 步骤获一等属性 `[[steps.human_tasks]]`（title/guidance/target/timing=before·during·after），引擎不识语义（科研语义只进模板），编辑唯一入口 PipelineEditor，五套内置模板补齐声明（guidance 只告知渠道选项不替用户选择）。**状态派生无状态机**：done = 手动勾选（app.db `human_task_checks`，行在=人勾了）|| 落点检测（`human_target_hit`：目录递归限量/「目录/通配」末段通配/精确文件；检测根 = 项目根 + 绑定工作区工作树），**手动优先**——勾了系统不再追问，取消删行回到检测口径。提交交付 = `import_human_deliverable`（复制进落点 + best-effort 登记提货单 produced_by=人工交付，登记失败不否决复制），入口 = 卡片 checklist 行「提交产物」/ 拖拽文件到行。三触点告知全部只提醒不阻断：开工弹层人工事项区（before 档未完成警告色提示仍要开始也可以）、卡片行 badge「N 件事等你做」+ 展开 checklist（共享 `HumanTasksList`）、评审可信度行「收尾事项 N 件待做」（仅 after 档）。② **agent 动态人工请求**：约定文件 `.ccode/help-wanted.md`（工作树/主仓），每条必带兜底句「若未回复则按 ×× 继续」，**统一非阻断**（否决阻断式请求——agent 写完按兜底继续，偏差靠评审兜底）；`list_help_requests` 扫活跃工作区 + 主仓 → 收件箱「人工请求」类（可 ✕ dismiss，localStorage 签名口径，内容变自动复现；新来源 edge-trigger + 30s 去抖 OS 通知，复用「长任务 OS 通知」开关不新增设置项）；TASK.md 在步骤有人工事项时自动带该约定说明。③ **收件箱分类胶囊**：单一「待你处理 N」拆为按类别胶囊（点胶囊展开该类条目），类别推导/分组纯逻辑 `src/inbox.ts`（key 前缀即类别，未知前缀回落待确认防静默丢失）。④ **待拍板问题零新存储**：简报 `## 待拍板` 小节在卡片展开态渲染成列表（`extractOpenQuestions`），点了带问题去聊想法（沿用只读保护）；讨论在终端、结论靠提炼定稿钉卡，卡片只做索引。演示课题第一步预置两条人工事项（补充已知文献 before / 下载付费墙文献 after）。**否决项**：卡片不内置产物清单（ArtifactChecklist 已有，不重复造）；不内嵌浏览器/不做文献库（v3.9 口径延续）；人工事项不给独立状态机。 |


| v3.69 | **人工事项迁到步骤级 + 讨论种子 + 当前步骤条**（v3.68 上线后用户走查修正「乱」）：① **人工事项是步骤级不是卡片级**——卡片是想法容器，一步多卡时步骤级清单在每张卡重复渲染属挂错层；卡片展开与卡片行 badge 中的人工事项全部移除，步骤级唯一展示位 = 步骤 ⋯「人工事项（N 件待做）」展开的 strip 下手风琴（与产物核验同位单开，共享 `HumanTasksList`）；开工弹层与评审收尾提醒两触点保留不动。卡片回归纯净：展开只剩待拍板 + 简报。② **讨论种子（`discussion_seeds`）**——「卡片里聊什么不该靠用户凭空想」：模板按步骤预置开工前建议想清楚的拍板点（与人工事项分工 = 种子「要商量的」/ 人工事项「要动手做的」），卡片区步骤桶内「开工前聊聊：」chips 点击即聊（以问题为名自动建卡、同名续聊、只读保护照走），手动「＋ 添加想法」保留为种子覆盖不到的口子；纯执行步骤不给种子；种子不进 TASK.md（给人的入口，不是给 agent 的合同）。③ **当前步骤条**（步进器下方一行）=「现在该干嘛」的单一答案：第一个未完成步骤的白话状态 + 「等你做 N 件」（点击展开人工事项）+ 唯一主按钮（待开始=开始 / 待评审=去评审 / 阻塞=去处理冲突 / 进行中=去终端；评审类直达评审覆盖层不绕终端）；全部完成则不渲染，保持安静。演示课题第一步预置 3 条种子 + 既有 2 条人工事项。 |

| v3.70 | **大圆 = 步骤聚焦（删终端入口）+ 顺序引导情境化**（用户走查拍板：圆的跳终端/开步语义删除，界面信息按步骤收敛）：① 点大圆 = 卡片区只看该步骤（种子 + 卡片 + 人工事项清单一屏内），选中圆中性高亮环，未选过默认聚焦当前步骤，「显示全部步骤」还原；推进动作归位——开步=当前步骤条/卡片行「开始」，跳终端=当前步骤条「去终端」/任务行，恢复已归档=任务行；步骤 ⋯「人工事项」从 strip 下手风琴改为同效聚焦入口。② 当前步骤条情境化（顺序引导 A 案）：待开始按本步骤是否有定稿简报分「建议先点下方种子聊聊」/「想法已就位，可以开始」；应用模板成功给一次性引导带（可关，组件态不持久化）指向第 1 步种子。③ 术语：界面与用户手册「流水线」→「研究流程」（科研视角），代码标识符与开发文档沿用 pipeline——映射说明见 conventions/pipeline.md 文头；课题主题两入口（注册弹窗/模板区）合一：模板区回显同一字段，消除"第三样东西"错觉。 |

| v3.71 | **步骤内协同流程线（StepFlow）**：用户直指「元素堆一块、没有可视化流程」——聚焦视图顶部新增有序节点链：讨论种子 → before 人工事项 → agent 执行 → during 人工事项（并行段）→ after 人工事项 → 评审合并；当前节点 = 第一个未完成（高亮 + 就地操作区：种子 chips/提交产物/开始/去终端/去评审），回答「谁先谁后、轮到谁、在哪操作」。纯逻辑 `src/step-flow.ts`（buildStepFlow；runStatus 四态由 ProjectGroup 从 deriveStepStatus 映射，blocked 并入 review）；人工事项状态/勾选/交付/拖拽逻辑抽 `useHumanTasks`（HumanTasksList 导出）供平铺清单（开工弹层）与流程线共用。时机语义按用户拍板排序：聊想法 → 补已知文献（before）→ agent 检索 → 补付费文献（after）。 |

| v3.72 | **任务书草稿：拆除「讨论→合同」中间层**（用户第一性原理追问：想法既然服务于 TASK.md，就该直接在 agent 里聊、直接改它）：每步骤一份 `.ccode/drafts/<workspace_name>.md`（项目根、随 .ccode 进 git；路径单一出处 `draft_rel_path`）。聊任务书 = 非只读启动 + 指令约束只许写草稿文件（种子点击同口径，仍建卡归档）；开工弹层草稿优先于模板拼装（编辑区初始 = 草稿，「恢复默认拼装」可回）；评审「沉淀到下一步」从钉卡改为 `append_step_draft` 追加进下一步草稿。简报/钉卡/◈ 提炼机制保留（长会话接力场景仍成立）但撤出主路径；卡片退位为纯对话归档夹。流程线 discuss 节点改名「任务书」（完成口径 = 草稿已起草 || 有定稿简报，兼容旧项目），节点内嵌「跟 Agent 聊任务书」+「预览/编辑草稿」+ 种子；agent 节点内嵌「预览 TASK.md」。 |

| v3.73 | **工作区页信息架构重组：删「当前步骤条」**（用户拍板：当前步骤被步骤条/流程线/桶头三层重复表达，「等你做 N 件」「显示全部步骤」点击无感）：① 步骤条整段删除，功能不丢——状态短语并入**聚焦头部**（步骤名 + describeStep 白话状态 + 右侧「总览全部步骤」），主推进入口并入流程线节点：开始/恢复工作区（归档时替代开始）在 agent 节点、去评审/去处理冲突（带 resolve-conflict 意图）在评审节点、去终端看看在 agent 节点进行中态。② 「等你做」从计数按钮改为**流程线 human 节点橙点**（口径仍是 `actionableHumanTasks`：after 档 agent 完成前不计；ProjectGroup 算好标题列表经 props 传入），点橙点 scrollIntoView 定位 + 1.5s 高亮。③ 「总览全部步骤」真切换：总览态桶强制展开，无卡无种子桶占位「该步骤还没开始」；聚焦态桶头去重（步骤名/预览 TASK.md 不重复，**预览 TASK.md 全页唯一入口 = agent 节点**）。④ 工作区列表跟随聚焦步骤过滤（归属 = `steps[].workspaceName` === 工作区名；ProjectGroup children 改 render prop 回传 focusStepName/steps/showAll/onToggleShowAll），标题「{步骤名} · 工作区（N）」+「全部/按步骤」切换，空态区分「该步骤还没有」与「项目还没有」。大圆步进器 strip 一行未动（硬约束）。 |

| v3.74 | **资源提醒时机 + papers/imports/ 人肉中转入口**（用户拍板：资源发现不做全局 banner，只在两个决策点出现；闭源检索站导出靠人搬）：① **开工确认弹层资源提醒**：打开弹层时 `discover_resources` 只读扫描一次，有未登记候选才在简报勾选区下方出小节（默认不勾选不打扰），「登记选中」= resources 数组整体写回 project.toml（与资源面板同一口径），成功后小节消失。② **人工交付导入后的登记追问**：交付落在项目根时提示「要登记为项目资源吗 [登记]」（工作区落点不追问——临时目录登记没意义），关掉不纠缠。③ **「导入检索结果」两入口**：StepFlow 落点在 `papers/` 的人工节点旁 + 资源面板「发现资源」旁；`import_human_deliverable` 最小扩展（`step`/`title` 转可选 + 新增 `target_override`）：无步骤语境 = 纯导入落主仓 `papers/imports/`、不登记提货单；lit-search 协议 = agent 开工时自动解析、去重、合并进筛选清单；文件命名「来源-日期」只在 title 里提示，不强制。 |

| v3.64 | **内置技能种子机制落地**（backlog 项提前，用户拍板）：14 个内置技能（原 9 个本机技能补强 + 新内化 5 个：rebuttal-crafter 返修回复 / stats-check 统计审查 / figure-forge 投稿级出图 / slides-deck 汇报幻灯片 / proposal-writer 开题基金），内容经 16 个外部技能仓库调研后按 Ccode 工作流中文重写（MIT/Apache 源可借鉴并致谢，无许可/CC BY-NC 源只借机制不取内容）；补强点 = bib-check 可选外部元数据核验（Crossref/arXiv）、data-eda 统计结论先过 stats-check、lit-search 多库检索清单。机制见 §6.13：include_str! 内嵌 + 版本 marker 幂等播种、不覆盖用户同名技能、不复活用户已删技能。五套流水线模板按步骤挂载技能（简报同步「（按 X 技能）」口径）；技能页来源列新增「内置」标签 |

| v3.75 | **定时雷达（每日/每周自动巡检）+ lit-watch 技能升级**：① **lit-watch 多源精选化**（对照 xuezheng627/daily-literature-digest 等外部技能后补强）：检索从「arXiv API + WebSearch 兜底」升级为 arXiv/OpenAlex/Crossref 三路官方 API 确定性检索（web 仅订阅行显式声明才用、标低置信）；DOI 优先跨源去重合并；新增精选档——新命中按「标题命中 > 摘要命中 > 主题相关」排序取 Top 3–5 标「推荐」，条目相关性三档（推荐/相关/待确认）；无摘要/付费墙进 `papers/watch-followup.md` 跟进队列；订阅行备注 `+bib` 时推荐条目生成 BibTeX 追加 references.bib（替代 Zotero 的原生口径）；watchlist 来源列支持 `arxiv,openalex` 多选与窗口备注。**不抄的**：Gmail 推送（走收件箱+OS 通知）、静态 HTML 文献库（Ccode 自身即工作台）、config.json 替代 watchlist.md。② **调度器 `scheduler.rs`**：app 级 `schedules.json`（config_dir/ccode/，原子写 + 进程内锁），任务 = 项目根 + 技能 + profile（可空走自动回落）+ 每日/每周+时分（本地时区，不引 cron 表达式）；60s tick 判定 due（「最近应跑时刻 > last_run」），**启动补跑天然覆盖睡眠漏跑、多次漏跑 coalesce 只补一次**；执行复用 ai.rs 无头链路（`run_agent_task`：resolve_binary + 拉起瞬间 get_key 注入 + launch_plan + background_command），唯二差异 = cwd 用按任务生成的隔离 worktree（项目根只用于归属，token 仍归因给项目）与 `headless_task_args`（codex 用 `-s workspace-write`，只读跑不了巡检）；10 分钟超时、历史留 20 条、简报/错误出站前 redact_sensitive_text；跑完发 `scheduler-run-done` 事件 → App.tsx 全局监听弹 OS 通知（复用 notificationsEnabled 开关不新增设置项）。③ UI = 工作区页项目分组「◔ 定时任务」区块（ScheduleSection）：列表/启停/立即跑/历史/删除 + 新建弹层；**不做独立「任务中心」页**（任务必绑项目，全局页是过早抽象）。风险遗留：各家 CLI 无头模式的写权限/工具放行行为未经全量实测（matrix 无记录），qwen 无头参数为位置参数兜底——首批用户验证后按 matrix 校准。 |

| v3.76 | **内置技能更新检测 + 一键更新**（播种器「永不覆盖」的配套出口：种子后续增强时老用户库内旧副本永远拿不到更新，本批治本）：`check_builtin_skill_updates` 库内 SKILL.md 与 include_str! 种子**逐字节比对**，只提示 skills.json 里 source == "builtin" 的项（同名用户自建不算；用户在内置技能上的自改照样提示，更不换由人拍板），库目录缺失/读失败跳过（缺失归播种器管）；`apply_builtin_skill_update` 校验名在内置表 → 原文件备份为同目录 `SKILL.md.bak-<yyyymmdd>`（同日重名追加 -2/-3）→ 种子内容原子写入（复用 profiles::atomic_write）→ skills.json 描述按新文件重解析。UI = 技能页顶部提示条（PageHeader 下方，bg-inset）：列出待更新技能名 + 逐个「更新」按钮，成功移出提示条并刷新列表、失败行内报错；检测 best-effort 失败静默。 |

| v3.77 | **任务书沉淀统一走草稿：砍掉「提炼定稿 → 钉卡 → 开工勾选/融合」中间层**（v3.72 主路径切换的收尾，中间层残留整体拆除）：① 后端删 `save_task_brief`/`attach_brief_to_card`/`ai_fuse_briefs`/`ai_fuse_task_md` 四命令，TaskCardDto 去 briefs 字段；旧 project.toml 的 `briefs = [...]` 解析忽略、写回丢弃，旧 `.ccode/brief-*.md` 文件留盘不删。② 结论单一出口 = 步骤草稿 `.ccode/drafts/<步骤>.md`：种子/自定义话题/挂步骤卡片的「聊想法」全部走草稿口径（非只读、指令约束只许动草稿这一个文件）；未挂步骤卡片维持只读纯聊归档（「想法期只读保护」开关只服务这一路）。③ **开聊自动带开草稿预览**：种子/话题/「聊任务书」进终端时自动在右侧打开草稿预览（FilePreviewEditor 目录监听外部变化自动重载，agent 写入实时可见；想法期无工作树，讨论与草稿都在项目根）。④ 待拍板问题数据源从简报换草稿：`extractOpenQuestions` 从草稿文本提取「## 待拍板」，卡片展开按需读草稿，讨论指令要求 agent 把未定问题记进该小节；discuss 完成口径收为纯草稿（hasDraft）。⑤ 开工确认弹层：删简报勾选区与「◈ 融合所选简报」「◈ 融合为连贯 TASK.md」两按钮，编辑区保持草稿优先；无草稿且存在旧简报时显示一行提示 +「并入草稿」（`list_legacy_briefs` + `append_step_draft`，一次性兜底不恢复勾选区）；技能区加归处标记——SkillDto 新增 `mentionsMcp`，含「推荐 MCP」的技能显示标记并可跳 MCP 页。⑥ **DigestPicker 单页化**：AI 初稿就绪后同页「初稿编辑框 + 发送目标列表」，不再强制两段定稿；点目标直接发送（零改动用 AI 初稿 handoff-*.md；有改动先 `finalize_digest_brief` 写回——校验 `.ccode/` 内 + `handoff-` 前缀 + `redact_and_cap` + atomic_write——再发）；「暂不发送」= 有改动才落盘 + 关闭；不再有「钉入任务卡」；三条发送路径（内部新会话/⧉ 复制外部命令/⇗ 外部终端）与收件箱「待发送」胶囊不变。⑦ 卡片回归纯归档（claim 认领 + 按卡分组 + 开工入口，不再有简报 meta/简报列表），示例课题播种改播示范草稿。 |

| v3.78 | **五套内置流水线模板内容重设计 + 模板接壤 + 「从模板追加」**：① **模板内容重设计**（src/pipeline-presets.ts）：准绳 =「讨论种子 → 草稿 → TASK.md → 执行」全链相辅相成——种子逐条对准 TASK.md/执行中的真实拍板点（删空洞种子、补缺口种子；纯执行步骤不给种子，沿用 v3.69 口径）；简报坚持输入/决策/交付写死，expectedArtifacts 精确化；技能挂载按当时已注册的内置技能核对（research-paper 首步 +lit-notes、结果分析/毕业论文实验步 +stats-check、毕业论文初稿/定稿 +quarto-render、data-eda 步 +stats-check；submission-rebuttal 摘除不存在的假技能 pre-submission-reviewer，投稿前自查口径内联进简报）；MCP 归处——lit-search 链路步骤新增 before 人工事项「（可选）配置学术检索 MCP」（MCP 页预设导入 Consensus/Undermind，key 走环境变量引用；不配也能跑：OpenAlex/Semantic Scholar 免 key 兜底），付费墙文献全程有人工事项接应（落点 `papers/*.pdf`）。② **模板接壤**：五套 = 同一条科研流水线的相邻段，产物路径固定对齐——综述末步产 `manuscript/review-final.md`、科研论文末步产 `manuscript/paper-final.md`，投稿与返修首步输入精确指向两者 + `references.bib`；综述的 `notes/`+`references.bib` 可被科研论文/毕业论文首步复用，数据处理的 `analysis/` 可接科研论文实验段；每套模板首步简报带双口径输入说明（接自上游随仓库合并自带 / 独立启动先放入对应目录或资源面板绑定上游项目目录），投稿与返修首步另有 before 人工事项「放入成稿与 references.bib」（落点 `manuscript/`）。③ **「＋ 从模板追加」**（PipelineEditor 工具区「+ 添加步骤」旁）：区别于「使用模板 = 整体替换 steps」，把选定模板（内置五套 + 用户另存）的步骤追加到当前项目 steps 末尾——步骤链/提货单/资源机制对新步骤天然生效；后端新 command `append_pipeline_steps`（projects.rs：`ensure_task_project_root` 写门槛；读-改-原子写；name 或非空 workspace_name 重名跳过——撞已有步骤或撞本批次刚追加的都跳过，避免覆盖已有工作区绑定；全跳过不落盘、空批次拒绝；返回 `{appended, skipped}` 供行内提示「已追加 N 步；跳过 N 步（同名）」）；追加直接写盘不经编辑器未保存草稿（dirty 先弹确认），成功后前端重读 `read_project_config` 刷新步骤卡与脏检查基准（`onConfigReload` 回推父组件）。典型用法：科研论文写完 → 追加「投稿与返修」三步 → 同一项目续走。 |
| v3.79 | **技能挂载产物冲突检测**：技能内容是 markdown 指导文件，内容级「职责重叠」无法自动判定，但产物路径相撞可检测——14 个内置技能 SKILL.md frontmatter 新增 `outputs` 声明（YAML 行内/多行列表均容忍，目录带尾斜杠、文件写全路径，只声明会写的主要产物；老用户库内旧副本经既有 check_builtin_skill_updates 逐字节比对检出、走一键更新）；`parse_skill_md` 扩展解析 outputs 进 `SkillDto.outputs`（list 时现算不入库，compose_skill_md 不写——自建技能不参与）；前端纯逻辑 `src/skill-conflicts.ts`（skillOutputConflicts：两两比对，路径相同或互为目录前缀即相交，同一对技能多处相交只报一次）；StepSkillsChips 加可选 `skillLib` prop，有冲突时 chips 下方逐行 ⚠ 提示「确认步骤简报里写明了分工」——只提醒不拦截，只读/可编辑两态都显示（KickoffConfirmDialog/TaskCardsSection 两处调用方传入）。 |
| v3.80 | **接入第九个 agent Grok Build**（xAI 官方终端编码 agent，xai-org/grok-build 源码调研 2026-08，标注「待实机验证」处未经实机核对，matrix §9）：纯 env 注入三件套（`XAI_API_KEY` / `GROK_CLI_CHAT_PROXY_BASE_URL`（CLI chat 代理端点覆盖，作第三方端点注入通道**待实机验证**）/ `GROK_DEFAULT_MODEL`），归 OpenAI 兼容族（官方端点 https://api.x.ai/v1，presets 设官方预设行；`[model.*]` 的 `api_backend` 另支持 responses/messages）。官方账号 `grok login`（OAuth，凭证 `~/.grok/auth.json`，拉起 env_remove 两个 XAI key 变量；TOML 配置无冲突探测，detection_note 写明）。会话 `~/.grok/sessions/<url编码cwd>/<uuidv7>/`：`updates.jsonl` 为权威日志（ACP session/update 通知流，防御式解析跳过未知类型），`summary.json` 供 meta（info.cwd 比解码目录名可靠）；`session_search.sqlite` 只是 FTS 索引，扫描只收文件名恰为 `updates.jsonl` 的。usage 从 updates 内 `_meta.usage`（`params._meta` 与 `params.update._meta` 两层兼容探测）。聊想法只读 = `--permission-mode dontAsk --sandbox read-only`（`--permission-mode plan` 门控链路未确认不用）。headless `-p`（不读 stdin，prompt 走参数），scheduler 任务追加 `--yolo`（headless 默认权限行为未确认，防请求被 Cancelled 静默失败，照 codex `-s workspace-write` 先例）。**两个首版不做**：「设为全局默认」显式不支持（config.toml 是 `[model.<name>]` 段结构且默认模型指针机制未确认，学 cursor 落到显式报错）；MCP 只读清单不分发（`[mcp_servers.*]` TOML 段与 model/hooks 同文件属高危混合状态文件，且 grok 自带 `grok mcp add` 做读改写，不硬造 TOML 原子写管线；前端 `MCP_DISTRIBUTE_UNSUPPORTED` 显示「只读」）。技能 `~/.grok/skills` 强制 copy（未实机验证，仿 cursor，`allow_symlink_for` 改集合判断）。安装走官方脚本（`~/.grok/bin` 进 resolve_binary 三平台候选）/ npm `@xai-official/grok`，更新自更新 `grok update` 优先。matrix 重编号：MCP 调研节 §9→§10（Grok 占 §9），代码与文档全部引用同步 |
| v3.81 | **浅色主题 diff 铺底修复 + 改动面板文件类型徽标**：① diff 增删行从复用 `bg-ok/bg-err`（深底浅字 pill 口径）拆出专用令牌 `--color-diff-add-bg/fg`、`--color-diff-del-bg/fg`（App.css @theme；深色主题值不变），`[data-theme$="-light"]` 统一覆写为 GitHub 式浅底深字（add #d9f2e2/#177245、del #fbe3e6/#b02a42）——ok/err 深底整行铺在浅底上会显黑（用户反馈）。改动面板 `diffLineClass` 与审阅视图 `DiffSide` 同换新令牌（审阅行 fg 从 text-add/del 并入，深色下略有加深，口径统一）；状态字母 pill 等小块用法不动。② 改动面板文件名前加**文件类型小徽标**（`src/file-icons.ts` 纯逻辑：扩展名 → 短标签 + 固定识别色不随主题，未收录类型留空槽位对齐；GitPanel 全宽行与紧凑行均接入，tests/file-icons.test.ts） |
| v3.82 | **改动面板改跟左栏文件树的根**（用户拍板：原「跟随聚焦终端标签 cwd」口径下，工作区页点了项目但终端标签停在别处（典型：停在已归档工作区的死路径）时面板错位显示「不是 git 仓库」，心智负担大）：FileTree 新增 `onRootNavigated` 回调（nav 与 cwd 同步两个 setRoot 出口都上报，与 onRootChange 守卫配对只在真切换后触发）；TerminalPage 记 `treeRoot`，GitPanel 改吃 `treeRoot ?? activeCwd`；activeCwd 变化时 TerminalPage 主动清空 treeRoot 兜底（专注终端等树未挂载场景无人上报）。对话页签与文件预览口径不动。配套：git_status_sync 对不存在的目录先报「目录不存在（可能已被归档或删除）」（与误判「不是仓库」区分，含 Rust 测试） |
| v3.83 | **标签条变更芯片（Codex 式）+ 隐藏 GitPanel 实例保轮询**：用户诉求「不用点进改动页再保存」——标签条右侧（可合并 pill 前）新增变更芯片：`⑂ 分支 +N -M`（仅 isRepo 且有未提交改动时出现），点数字打开「改动」页签，「✓ 保存」全量快速提交（defaultCommitMessage 本地生成说明；工作区视图 paths=null，与面板留空「快速保存到历史」同口径；行内 保存中/已保存/失败 2.5s 复位）。GitPanel `onTotals` 从 `{add,del}` 扩展为 `GitSummary`（+isRepo/branch/inWorkspace/files），TerminalPage 侧按内容签名比较免空转重渲染。**关键配套**：右栏关闭/专注终端时改动面板随右栏整体卸载、8s 轮询停止，芯片会无数据——故在 TerminalPage 挂 display:none 的隐藏 GitPanel 实例持续轮询（与右栏内实例按 `(!rightOpen || focusMode)` 互斥），页签 +N 徽标顺带也变成常驻准确 |
| v3.84 | **删流程线「等你做」行内标签**（用户拍板）：human 节点旁的醒目色「等你做」标签与整条 props 链（ProjectGroup `focusHumanPending` → TaskCardsSection → StepFlow `humanPending`）连同 `actionableHumanTasks` 纯逻辑与测试一并移除。人工事项告知触点收敛为两处（开工确认弹层 / 评审可信度行「收尾事项 N 件待做」）；流程线 human 节点只保留勾选框、落点操作与「← 当前」高亮，步骤 ⋯「人工事项（N 件待做）」计数口径（`pendingHumanTasks`）不动。 |
| v3.85 | **浅色补完 + 去线条化（全站优化第 1 批）**：① **终端 ANSI 调色板深浅成对**——v3.44 上了七套浅色主题，但四套 ANSI 预设全是深色向的，`buildXtermTheme` 把它们直接铺在近白底上：`white #e5e5e5` 对比度 ≈1.05:1、`brightWhite #ffffff` 全隐形、`yellow #e5e510` ≈1.4:1，加上写死的 `cursor #aeafad`（≈1.9:1）与 `selectionBackground #264f78`（深底压深字，选中即不可读）——即用户报的「浅色模式下终端字体显示不清楚」。代码原注释让用户「去设置页另选调色板」，但根本没有浅色调色板可选。新增四套 twin（light-plus / solarized-light / one-light / latte，取各家官方浅色板，仅对近白底上 <1.5:1 的槽位加深并注明），`cursor`/`selectionBackground` 从写死改为入表；`resolvePaletteId(paletteId, isLightTheme(themeId))` 按主题亮暗解析、不符自动换 twin，设置页只列匹配当前亮暗的四套并在自动切换时给一行说明。**三处同步点**：`PALETTE_LIST` ↔ `settings.rs KNOWN_PALETTES`（原白名单只认四套深色，漏改会让新调色板被静默丢弃）↔ `XTERM_BG_FG`；主题亮暗判定收敛为 `themes.ts isLightTheme()` 单一出处。顺带修掉 `mocha-light` 主题 App chrome 早已用官方 Latte、终端却仍是 Mocha 深色的不一致。② **浅色语义色令牌补齐**——`[data-theme$="-light"]` 原先只覆写 hover 与 diff 四色，`--color-ok/err/warn`（`#10331f`/`#381e24`/`#37300f`）保持深底口径，导致全站 69 处 `bg-ok/bg-err/bg-warn` 在浅色下是白页上的深色块（与 v3.81 已为 diff 行做过的浅底深字修正自相矛盾）；补 ok/err/warn/add/del 八个令牌为浅底深字，组件零改动。**确立 `--color-*` 只作 pill 底色、`--color-*-text` 供 pill 文字与一切实心圆点/圆形使用的硬分工**，并据此修掉三处误用底色档铺实心形状（步进器 blocked 大圆、大圆注意力角标、任务卡主仓改动点——浅色下是浅黄铺在近白 canvas 上，等于消失；且同为实心圆的 done 本就用 `-text` 档，原先自相矛盾）。`.ccode-float-surface` 的白色内高光在白底不可见，浅色改为极淡内暗边 + `0 0 0 0.5px` 外描线（零偏移零模糊，不违反零阴影）。③ **去线条化**（用户反馈「工作区界面有点线条化」）——v3.35/v3.37 拆掉描边与横线后变成一堆等高细条，反而更像线；确立三条规则：同屏最多 2 条横向带（工作区页只留大圆步进器带）、页面级对象列表用卡片 + 卡间留白（禁 `divide-y`）而块内密集行用 `space-y` + hover 高亮、块间用 ≥16px 留白且禁画分隔横线。落地：工作区列表 `divide-y` 细行改 `bg-strip` 卡片（卡内状态 pill 顺势升到 `bg-raised`——用 inset 做卡会让 pill 无处可去，浅色主题 inset/raised 已接近纯白），项目身份行与端口折叠区标题的横线拆除，任务卡/想法卡/定时任务三处行分隔线改留白。④ 新增**跨页视觉三原则**（同权重元素 ≤5 必分级 / 一屏容器边界 ≤4 / 每屏一个「现在该干嘛」的答案），后续每批 UI 改动自查。⑤ **实机截图走查补两处**（用户给浅色主题截图）：**开关渲染成白底黑疙瘩**——`Toggle` 滑块用 `bg-l1`、轨道用 `bg-inset`，浅色主题下 l1 是近黑 `#171a26`、inset 是近白，滑块与轨道明暗全反；改走专用令牌 `--color-switch-off`/`--color-switch-knob`（深色值保持原样、外观不变，浅色为白滑块 + 可见灰轨道）。**七套浅色浮起阶梯塌陷**——`canvas→strip→inset→raised` 实测亮度差只有 1–4（ayu/shadcn 最差到 0.9），已直接违反本文档「strip/inset/raised 三级梯度七套主题必须可分辨」，表现为整页发平、③ 新做的卡片与页面底糊在一起；浅色「浮起 = 更亮」在 raised = 白处到顶，只能靠压深 canvas 换空间，故按「从白往下每档降约 4.5 亮度」统一重排七套（保各主题色相；midnight 家族随 v3.48 去蓝一并转暖；mocha-light 不再照搬 Latte 官方 base/mantle/crust——那套是「越深越低」，方向相反）。同批把梯度步进、浮起次序、选中/线条深度、语义色浅底深字 + WCAG AA、开关明暗写成可执行断言 `tests/theme-contrast.test.ts`（直接解析 App.css），把原先只存在于文档里的口径变成会失败的测试。 |
| v3.86 | **工作区与项目管理（全站优化第 2 批）**：① **项目详情页固定三段**——身份段 / 流程段 / 工作段，段间只用留白。核心是新增**「当前步骤卡」**：v3.73 删掉「当前步骤条」后，「现在该干嘛」被摊薄到聚焦头（白话状态）、大圆步进器（状态色）、流程线（动作）三条独立细带上，信息都在但没有一处给出单一答案——这正是「详情页不够清楚」与「线条化」的共同来源。现在聚焦头与 `StepFlow` 并进同一张 `bg-inset` 卡（`StepFlow` 加 `bare` 去掉自带底色由外层承载，卡内再浮一层改 `bg-raised`）；**大圆步进器规格一行未动**（用户明确要求保留）。身份段项目名提到 16px semibold，课题主题为空时给可点占位。② **步骤字段激进精简 + 高级折叠**——一个步骤 10 个可编辑字段、一屏放不下一张卡；常驻收到 4 项（步骤名 / 简报 / 预期产物 / 推荐技能，即决定 TASK.md 全部内容的合同本体），其余分「人机分工」（人工事项 · 决策项 · 讨论种子，按 v3.69「要商量的 / 要动手做的」同源归组）与「高级」（工作区名 · run 脚本 · 资源绑定）两折叠区；**字段一个不删**，折叠区标题带「已填 N 项」且已填默认展开。推荐技能补进编辑器（复用 `StepSkillsChips` 可编辑态）。**顺带修一处静默数据丢失**：`toStep` 漏传 `humanTasks[].optional`，编辑器一保存就把内置模板标「不做也能跑」的事项升级为必办，同批补「可选」勾选框。③ **项目级配置收进「项目设置」右侧抽屉**（不是页面、不进侧栏、不占路由）：基本 / 研究流程 / 文献与数据 / 定时巡检四组，资源面板与 ScheduleSection 整体搬入——详情页少两条常驻带，项目 `⋯` 从八项收到四项（编辑研究流程 · 项目设置… · 历史 · 移除项目注册；清除痕迹与删除目录仍只在项目栏右键菜单，不做第二套删除入口）。**模板库实例随之住进抽屉**，所有打开模板库的入口必须连抽屉一起开。④ **全局「快速开聊」**（用户拍板）：侧栏「工作」组首位 + ⌘K 命令 → 弹层只问 agent/配置/目录 → 开标签并自动启动（新增 `PendingTerminal.autoStart`，无可用配置降级为只预填）。回答「进软件想随便聊聊」——原先所有入口都是项目/流程优先。明确不建项目/工作区、不写 `.ccode`、不注册、不落 TASK.md；默认落脚 `~/ccode/scratch`（新 command `ensure_scratch_dir` 只 create_dir_all，**不 git init**）。转正走终端标签 ⋯「转为项目…」= 仅 `register_project`，会话历史跟 cwd 走自动归属，无需迁移。⑤ **走查续批**：步骤卡折叠区默认值纠偏——原按「已填就展开」处理，但模板步骤个个都带 `workspace_name`（保存时自动派生的机械字段）与 `human_tasks`（模板内容），两档在每张卡上全是展开的，等于没折叠；改为**一律默认收起**，标题从含糊的「已填 N 项」换成真明细（如「人工事项 2 · 决策项 3」，空则「未设置」），「自定义工作区名」只在与派生值不同时才计入。**步骤 ⋯ 菜单 6 → 1~3 项**：删「人工事项」（`onSelect` 就是 `focusByIndex`，与点大圆完全同效，且「N 件待做」是 v3.84 已删的「等你做」计数的最后残留）、「复制工作区名」（近零频次）、「删除步骤」（结构性编辑归编辑器，破坏性动作不该紧挨大圆悬停即出）；「产物核验 / 定位目录」改为无工作区时**不渲染**而非禁用（原 6 项里常年 2 项是灰的）。菜单至此只剩非破坏性动作，并顺带清掉只为那条计数存在的 `list_human_task_states` 调用与 `humanStates` 状态（清单本体在 `useHumanTasks` 里自取自刷）。 |
| v3.87 | **「输入准备」独立成块：文献来源从四处收敛到一处**（用户实测提出：人工事项落点写 `papers/` 但 Zotero 导入不往那儿写，担心流程走不通）。查证结论先立此存照：`zotero_import` 是**只读适配器**——`references.bib` 写项目根、PDF **按绝对路径登记为资源且不复制**，这是 §11.3 机制一「资料只记位置不复制」的既定设计；人工事项落点检测根是「项目根 + 绑定的活跃工作树」，两个都查，所以 `papers/` 放项目文件夹是认的，**但 Zotero 路径本就不经过 `papers/`**，那条事项因此不会自动打勾。**流程不断**（TASK.md「项目资源」段带绝对路径、PDF 预览白名单含登记资源、`lit_source` 让检索步降级为盘点+查漏），是体验裂缝：模板 guidance 写着「到『文献与数据』导入即可」，暗示会自动完成，与行为矛盾——已改成明说「Zotero 导入不会进 papers/，导完手动勾一下」。**根因是同一个问题被问了四遍**（设置抽屉的文献来源开关、Zotero 导入按钮、决策项、人工事项）且互不通气。收敛方案：新增步骤级模板声明 `steps[].asks_lit_source`（引擎只透传；**评估过按 `skills` 含 `lit-search` 推断后否决**——隐式魔法，用户删个技能功能就没了），为真时流程线「定方向」出现「输入 · 文献从哪来」三选一 + **选中即就地出现导入按钮**；抽屉里只留只读回显与跳转指引，导入动作保留为二级入口。**与决策项刻意分块**（用户拍板「不是同一类」）：决策项答案写草稿、纯记录、答的是「这一步怎么做」；输入准备答案写 `config.lit_source`、带动作、答的是「输入从哪来」。`setLitSource` 由两档特判（「已是 zotero 就不降级」）改为三值显式。配套：`PipelineEditor` 的 `StepDraft` 透传新字段（漏传即为 `humanTasks[].optional` 同类静默丢失，已加 Rust 往返测试守住），「高级」折叠区给出开关。**同批走查续修三处（用户实测）**：①「刚喊完单一触点就自造第二处」——初版在流程线又摆了一套导入按钮，撤回为「去『文献与数据』导入 →」链接，**导入动作全局只此一处**，分工定为「输入准备管从哪来、文献与数据管有什么+进料」；② 冗余人工事项「补充你已知的关键文献」整条删除（与输入准备完全重合，且 `papers/` 落点对 Zotero 路径永不成立，是个打不上的勾；仅影响新建项目，存量 project.toml 需用户自行删）；③ 修 v3.85 引入的回归——新项目「已自动扫描到 N 个资源」反馈随「文献与数据」面板搬进抽屉后变成「在关着的抽屉里展开」，用户看不见，改为直接显示在详情页的新项目提示条上并带「查看 / 补充」直达。**编辑器补「改了会不会上流程线」说明**（用户第二问的落地）：展开「人机分工」写明三项都会成为流程线节点/定方向内容，展开「高级」写明均为幕后生效并提示改工作区名会让该步失去绑定。**Q1 正面修复（A 案，用户拍板）**：新增 `lit_library_hit`——`lit_source` 为 zotero/folder 时，登记资源中存在 PDF 类条目即视为 `papers/` 系落点满足，与落点文件检测、手动勾选三者取或；`search` 模式一字不变，非 `papers/` 落点不放宽，只有 bib/csv 不算全文到位。此前只删掉了矛盾最刺眼的那条事项（治标），剩余 4 条付费墙类事项无法删（真人工活）故必须正面修。同批修掉自己的漏删：示例课题 `demo_project_config` 里还有第二份「补充你已知的关键文献」且为必办，连同守它的断言一并更正。 |
| v3.88 | **全站优化收尾（批次 3/4/5/6 + 配置页缺口）**：① **模型切换可靠性**（真 bug 面）——抽 `src/model-switch.ts` 单一出处（能力表原本只活在配置页表单里），修四个成因：换 profile 静默清掉手填模型（`modelOnProfileSwitch`：手填值不在新表里则保留并提示「仍按原样注入」）、`models` 为空时后端完全不注入而界面无提示（`pty.rs` 的静默陷阱）、各 CLI 多模型能力差异只写在文档里（`launchModelNote` 挪到启动栏下拉）、手填模型零校验（失焦软提示不拦截——中转模型名千奇百怪）；保存配置后若该 agent 有标签在跑追加「要重开标签才生效」横幅。② **profile 的「启用/停用」按注入语义落地**——**不加 `enabled` 布尔**（会与「配置只在启动那一刻注入」打架，且和「设为全局」形成两套激活概念），改为 `settings.defaultProfiles`（每 agent 默认，启动栏预选顺序 默认 > 上次 > 首个）+ `settings.hiddenProfiles`（隐藏项沉到启动栏下拉「更多」optgroup 且预选跳过，不删数据不改行为）+ 行内「⌨ 在终端使用」（配置页原本没有任何通往终端的路）。③ **统计趋势线**：`UsageStatsDto.daily` 按天聚合（数据本就按天存），手绘 SVG 不引图表库。④ **终端标签条 13 类 → 5 类**：布局三开关（分屏/工作台/专注）合成分段控件，git 芯片/✓保存/可合并 pill 下移中带底部状态条（结果不是入口，v3.83 行为语义一字未改），`⋯` 改常驻并合并原先分散的两套菜单。⑤ **对话页筛选**：抽 `src/session-filter.ts`——一行 chip 快筛（保留/进行中/今天/近7天/内部/归档，这些维度早在 DTO 里却一个都没进 UI）+ 搜索给结构化建议落成可叠加 scope chip（同类取或、异类取与），取代手风琴三次钻取；补对话↔工作区双向链接（新增 `sessionScopeReq` 一次性请求）。⑥ **收件箱通用忽略**：`filterDismissed` 把 `help:` 独有的屏蔽推广到七类，签名变化即复现。⑦ **顶栏升为全局上下文栏**：左项目·步骤（`contextLabel` 镜像）+ 中 ⌘K 搜索 + 右运行数/收件箱；不冲突 v3.38（那条否决新增垂直占用，此处是利用 Overlay 模式已恒占且不可省的 40px）。⑧ 配置页缺口：gemini/cursor 的空预设下拉改为说明文案（`NO_PRESET_REASON`），grok 补 OpenAI 兼容端点预设。**走查后补齐**：顶栏中间的 ⌘K 假输入框**撤除**（用户否决「顶栏摆输入框不好看」，命令面板入口不设第二处）；对话行操作分级（⚑ 保留提行内、已保留时状态标记自身可点取消，⋯ 由 11 项平铺改「整理/继续/危险」三组，外部恢复两项并为「在外部继续 · 打开终端 / 复制命令」）；技能详情「哪些步骤在用」反查（纯前端扫已注册项目 `steps[].skills`，删技能前知道影响谁）；`mcp_distribution_status` 只读命令把后端早有的 `entry_modified_externally` 透到界面上（三态点：已写入/被外部改过/未开启——此前只在删除时用来拦假状态，用户不知道 agent 侧手改会被覆盖）；设置页「数据与存储」（`app_storage_usage` 递归求大小，符号链接不跟随、2 万条目预算上限）与「想法期只读保护」补行。**明确暂缓**：技能+MCP pill 合一（要重构两套菜单，收益低于风险）、收件箱生产者搬进 store（130 行、8 个数据依赖，回归风险高于收益，现耦合可用是因 WorkspacesPage 恒挂载）、工作树 `.*`/`⟳` 改 hover（`⟳` 常用，藏起来是负优化）。 |
| v3.90 | **「草稿」概念并入 TASK.md（用户拍板）+ 无注入 CLI 指令自动复制**：① **预览/编辑入口合一**——界面上不再有「草稿」：流程线「预览 TASK.md」（只读弹层）与「预览/编辑草稿」合并为「预览/编辑 TASK.md」（StepFlow 内弹层），没编辑过显示模板默认拼装（只读展示不落盘、纯看不留痕）、可直接改，保存才落地；开工弹层/沉淀到下一步/融合进任务书/删除项目确认等文案同步去「草稿」。存储不变（`.ccode/drafts/<名>.md` 与 read/write/append_task_draft 均不动——开工前内容总要有存盘处，草稿只是实现细节）。② **「跟 AI 商量一下」播种**——开聊前若文件为空或仅含「已定方向」（`isDecisionsOnly`），先把当前模板拼装（`buildTaskMdPreview`，与开工落盘同一出处）整份写入作为起点，指令从「从零起草」改为「通读 → 逐个问拿不准的点 → 按回答直接改这份文件」。动机：从零起草的草稿开工时整体替代模板拼装，会把简报/预期产物/提货单全丢掉；播种后「替代」语义变安全。已有正文不覆盖；决策答案不丢（拼装「已定方向」段本就解析自该文件）。**已知代价（接受）**：播种后内容是拼装那一刻的快照，之后提货单/简报再变不回灌——已编辑 = 人已介入定稿，要最新拼装走开工弹层「恢复默认拼装」。播种失败不开聊、行内报错。实现：`StepFlow` 加 `onSeedDraft`/`onLoadTaskMd` 两回调（由 TaskCardsSection 实现——它有 `cfg` 与拼装出处）。**走查修复**：快照不回灌把「文献来源」段也冻住了（选 Zotero/PDF 库后 TASK.md 不跟着变）——该段是改变检索步骤性质的硬前提，抽 `task-md-sections.ts` 纯函数（`litSourceSectionLines`/`upsertLitSourceSection`，renderTaskMd 同一出处），切换 `lit_source` 时就地同步进各步骤已有正文的内容文件。③ **确定 TASK.md 的两条路径同形对仗（用户拍板）**——方式一（决策项点卡片）与方式二（跟 AI 聊）原本各说各话像两个不相关功能；现在两行同形：都是默认折叠的一行（▸ 展开露动作），行首箭头列对齐，行尾固定位分别是「全部用推荐值」/「预览/编辑 TASK.md」；节点引导句统摄「点卡片或跟 AI 聊，都进 TASK.md」；无决策项的步骤不标方式二（方式一不存在时单标只会让人找方式一），聊天入口维持单按钮。④ **promptDropped 路径补复制**——无启动注入参数的 CLI（kimi/opencode）启动后指令文本留在 disabled 输入框里**不可选中**，「请手动发送」实际无从下手；改为自动写剪贴板（与 HandoffPicker/DigestPicker 接力流同口径）+ 指令行加「⧉」一键复制兜底（仅运行中且指令非空时出现），提示文案改为「指令已复制，请在终端里粘贴发送」。 |
| v3.91 | **步骤认领：商量会话也能被「本步骤的对话」捞到**（用户实测：点「跟 AI 商量一下」进入的对话 live 可见，但点「本步骤的对话」跳对话页带步骤 chip 后筛空）。根因：步骤归属（`stepName`）唯一依据是会话目录落进该步骤 worktree（`sessions.rs` 扫描时按 workspace→步骤名现算）；「跟 AI 商量一下」在项目根开终端只改 TASK.md 不建工作区，这类会话 `stepName` 恒为 None，步骤过滤一律筛掉。修法与 `card_claims` 同构：新增 `step_claims` 表（`agent,cwd` 主键覆盖登记）+ `claim_next_session_for_step` command——`PendingTerminal.stepName` 透传到终端标签，`TerminalView.launch` 在 spawn 前以最终 agent/cwd 登记（发起时不登记：启动栏还可改 agent/目录，spawn 时的实时值才作数，resume 不登记）；`apply_step_claims` 在 `list_sessions` 消费：取该 agent+cwd 下登记后活动、`step_name` 尚空的最新会话回填步骤名、固化进 `session_meta.step_name` 持久列并删登记（有 worktree 归属的不抢占、登记前旧会话不误归；worktree 命中优先于持久列）。**初版教训**：曾按「无持久列、消费即删」实现，结果归属只活在消费那一轮——对话页 8s 轮询的下一轮 `stepName` 又丢回 None，实测依旧筛空；持久列（与归卡同口径）才是正解。**限定**：只覆盖登记后新发起（含 reuseKey 切回已有进行中标签再登录记）的会话；修复前已存在且不再更新的旧商量会话不回补——用户重新发起即归位。 |
| v3.95 | **文献雷达应用层消费（定时任务「产出回流」三件套落地，用户拍板口径）**：§11.4 Backlog 细目「定时任务与研究流程的结合」第 1–3 条（产出进收件箱 / 关联步骤 / 复用 staleUpstream 口径）就此落地；第 4 条落点收敛与「跑进工作区」当时未做（v3.224 隔离树、v3.225 播种与采纳进主仓已补齐）。① **应用层解析巡检产物**——新模块 `lit_watch.rs` 把 lit-watch 产物解析为 DTO：`notes/inbox.md` 条目（标题/来源/作者/摘要首句/命中关键词/相关性三档/期刊/中文一句话，日期取 `<!-- watch-run: YYYY-MM-DD -->` 批次标记，上限 500 条）、`papers/watch-followup.md` 付费墙待办、`papers/watchlist.md` 订阅清单、`papers/included.md` 精读清单；命令 `list_watch_entries` / `list_watch_subscriptions` / `save_watch_subscriptions`（整表写回、保留注释行）/ `list_included_entries` / `add_included_entry`（规范化标题去重）/ `remove_included_entry` / `download_paper_pdf`（reqwest 仅 http/https、60MB 上限流式中止、`%PDF-` 魔数校验、文件名 sanitize、落 papers/ 重名 -2/-3、自动登记 project.toml `[[resources]]` type="paper"）；所有操作门槛 = 已注册项目根 + canonicalize 防逃逸 + 读-改-原子写。② **雷达卡片**——新组件 `LitWatchCard.tsx`（「◔ 文献雷达」，挂项目详情工作段 TaskCardsSection 之后）：SegTabs「新命中｜精读清单」（默认新命中）、近 8 周手绘 SVG 迷你趋势、按日分组（今天/昨天/更早，组内 推荐>相关>待确认）、条目双行（相关性 pill：推荐=cta-pill、其余灰底语义点；有中文一句话则显示）；动作「→ 精读」常驻 + hover 才现「◈ 解读 / ↓ 全文 / ⋯（打开来源/忽略/复制标题）」；◈解读走 ai_prompt 不传功能键、输出三行（做了什么/为什么重要/和本课题的关系，课题取 cfg.topic）、缓存+失败重试；↓全文非直链（如出版商页）禁用提示手动下载；followups 折叠区「待人工下载 N」。精读清单行 = 标题 + 作者年份 + 已读/未读状态点（notes/ 有匹配笔记文件即已读，规范化标题互相包含判定，**派生不建状态机**）+ 主按钮「开读」（有已下载 PDF 走 previewReq 跳终端页预览，没有则变「↓ 全文」先下载）+ ⋯（获取全文/移出清单）。订阅弹层 w-[36rem] 表格化编辑（关键词/来源多选 chips/备注/＋加一行/编辑源文件）；空态整卡一句话「还没有追踪关键词，添加第一条」。纯逻辑 `src/lit-watch.ts`（groupEntriesByDay/weeklyBuckets/pdfUrlFor/includedLineFor/isRead/paperResourceFor/staleLitHint/litInboxCandidates 等，tests/lit-watch.test.ts 12 例）。③ **收件箱「文献」类别**——`inbox.ts` key 前缀 `lit:`，胶囊排在「待确认」之后：定时任务最近一次成功 run 有 newEntries>0 且 24h 内 → 条目「文献雷达 · <项目名>：N 条新命中」，点击跳项目详情；dismiss 走既有签名机制。④ **scheduler 关联步骤与新命中计数**——`Schedule.linkedStep`（可空；update 时空串归 None 清除；ScheduleSection 新建弹层加可选「关联步骤」下拉、任务行内回显「→ 步骤名」）+ `RunRecord.newEntries`（跑 lit-watch 前后数 inbox.md `## ` 标题数取差，超时/失败不记）；雷达卡片在关联步骤有满足条件的新命中时显示警告色小字「雷达有新命中，『X』步的产物可能过期」（staleLitHint：linkedStep 非空 && newEntries>0 && 巡检时间晚于该步骤工作区 mergedAt/createdAt；复用 staleUpstream 口径，只提醒不阻断）。⑤ **技能双因子精选与批次标记**——lit-watch SKILL.md 升级（播种走既有字节比对更新提示机制）：精选排序改 相关度 × 期刊档次 双因子（内置主流高刊名单，名单外不降级只作加分；期刊档次只影响排序不影响收录），条目格式新增「期刊」「中文一句话」两行（中文一句话每条必写），批次标记约定 `<!-- watch-run: YYYY-MM-DD -->`。⑥ **用户拍板口径**——组织单位 = 项目级落盘 + 全局收件箱聚合，不建独立文献库页；信息源三路 API 够用、精选要高相关×高刊；条目默认中文一句话扫读、单篇点「◈ 解读」才调 AI；主路径「先攒后读」（→ 精读清单为主按钮） |
| v3.96 | **沉浸阅读区落地（Backlog「深度阅读器」就此落地，批次 B1/B2/B3，用户拍板口径）**：**形态**——终端页内全屏覆盖层 `ReaderOverlay`（fixed inset-0 z-40 页面模态档），三栏「笔记｜PDF｜Agent 终端」，**不要底部终端**（用户拍板）；Esc 退出（Esc 级联阅读区最优先，专注模式 Esc 让路），底下终端/PTY/右栏全程保持挂载；分隔条拖拽记宽度（localStorage `ccode.readerSplitL/R`），左右栏可收起；v1 单窗全屏，结构上预留 v2 独立弹窗能力（未做）。**入口三处**——终端页 PDF 预览工具条「⛶ 沉浸阅读」、文献雷达精读清单「开读」（从 previewReq 跳内嵌预览改为发 readerReq 进阅读区）、文件树 PDF 右键「沉浸阅读」；统一走 store 一次性请求 `readerReq: { pdfPath, projectRoot }`。① **笔记栏**——后端 `ensure_paper_note` 建档 `notes/<slug>.md`（七固定小节：研究问题/方法/主要结果/局限/可引用点/译段/我的想法，已存在不覆盖；结构对齐 lit-notes 技能口径）；嵌入 FilePreviewEditor（阅读/编辑双态、watcher 外部重载）；md 阅读版式图片与相对链接后处理（相对/绝对图片经 `read_image_bytes` 转 data URL、**http 图片不加载**（隐私，用户拍板）、相对链接笔记栏原地打开 +「← 回笔记」）；编辑态粘贴图片落 notes/assets/ 并在光标处插图（非项目内文件回落临时图路径文本）。② **PDF 栏**——`PdfContinuousView` 连续滚动虚拟化（可视窗口 ±2 页懒渲染 canvas+textLayer）、缩放/适配宽度；选段浮动条四钮「译 / ◈ 问 AI / ＋生词 / ⋯（↵ 直接发送）」；「▦ 圈选」页内拖框 → canvas 裁 PNG，两个去向：「◈ 发给 agent」走 `save_clipboard_image` 临时图落盘、路径+预填 prompt 注入终端输入行**不自动发送**，「＋ 插入笔记」走 `save_reader_capture` 落 notes/assets/ 并 `append_note_image` 追加到笔记「我的想法」小节；⌘/Ctrl+点击段落对照翻译（textLayer 行分组 + 段界判定；结果进点击位置旁的选区同款浮卡）；进度记忆（停 2s 记页码、再进自动回滚 + 提示）与护眼反色（按文件记忆，CSS filter 只反 canvas 层不动数据）；术语淡高亮（textLayer 文本节点整词匹配包 `span.ccode-gloss`，点状下划线 + 悬停释义，cleanup 还原、不破坏 textLayer 文档流）。③ **Agent 终端栏**——右栏 = 阅读会话标签的 xterm 终端画面（TerminalPage `useLayoutEffect` 把该标签容器宿主节点（`data-terminal-host=<tabId>`）搬进覆盖层槽位、关闭搬回原位，Monaco 宿主移动同款先例，PTY/xterm/scrollback 不重建不丢；容器既有 ResizeObserver 尺寸变化自动 fit；打开时该标签提到活跃）；**进入阅读区自动起会话**（reuseKey `reader:<projectRoot>` 找回同项目阅读标签、退出再进接着聊、无可用配置给引导卡跳配置页）；无独立对话视图/输入框——「◈ 问 AI」/圈选截图注入写该标签 PTY，文字出现在终端输入行正好可见；焦点在终端里时 Esc 归终端（打断生成/vim）、不关阅读区，退出用「← 返回」。④ **后端 `reader.rs`**——`ensure_paper_note` / `read_image_bytes`（白名单判定复用 pdf.rs `read_whitelisted_sync` 内核，png/jpg/jpeg/gif/webp/svg，20MB）/ `save_reader_capture`（PNG 魔数校验 + 同秒重名 -2/-3 递增）/ `append_note_image` / `list_glossary` / `append_glossary`（术语小写去重、重复 = 更新释义）/ `remove_glossary_entry` / `append_note_translation`（「## 译段」小节）；全部 gated_root 注册项目根门槛 + canonicalize 防逃逸 + 原子写。⑤ **共用内核与纯逻辑**——TerminalPage `injectToActiveAgent` 抽为 `injectToTab(tabId, data, send)` 共用内核（右栏选段与阅读区注入同一条链路，行为口径不变）；纯逻辑 `src/reader.ts`（分栏钳制与像素换算/圈选命中与 canvas 映射/截图注入格式/glossary 表格契约（与 Rust 双端镜像，改动需同步）/段落边界提取/术语匹配/进度与护眼存储键，tests/reader.test.ts）。**顺带修复**：pdf.js TextLayer 重渲染前未清空导致重复文本片（PdfPreview.tsx 的 PdfPageView 渲染前先 replaceChildren）。**拍板口径**：舒适功能做划词即译/术语高亮/段落对照/护眼与进度，不做长难句拆解；OCR 不引本地引擎——扫描件走圈选截图发视觉 agent；整页中文覆盖层留 v2。2026-08-18 用户拍板：不做扩展性功能，只做场景必需；快捷 chips（图导游/总结这页/帮我改笔记）与「✦ 工具」页签（译历史/生词本表格/大纲，ReaderToolsPanel 已删）砍掉待需求，右栏从结构化对话视图改为真实终端画面 |
| v3.97 | **LaTeX 支持落地（批次 E 先行，用户拍板口径）**：**路线拍板**——① 确立「只做场景必需、不做扩展性功能，用户需要时再加」原则（批次 B 已据此裁改，见 v3.96 末）；② 场景 4 不做独立产品能力，后续由按需挂载的 `origin-plot` 技能承接；③ 批次顺序调整：E（LaTeX）先行，C（实验数据分析）/D（表征分析）转待办；④ LaTeX 范围 = 全要（.tex 工作流 + 公式/表格转换）+ 内置骨架与导入兜底 + tectonic 优先；**不做应用内 LaTeX 安装器**（检测与安装引导放脚本输出与可选人工事项）。① **KaTeX 公式渲染**——新依赖 `katex@0.18.4`（pin）；`src/md-math.ts`：marked 扩展按 Pandoc 口径切分 `$...$`/`$$...$$`（`$` 边界规则、`\$` 转义、代码块不渲染、货币 `$5` 不误判），先渲染成 `.md-math` 占位、HTML 上屏后 `renderMathInto` 动态 import katex + CSS（懒加载独立 chunk，主包为零——构建产物实测验证），渲染失败回落原始源码；受益面 = FilePreviewEditor 阅读版式 + StepFlow 的 TASK.md 预览 + ArtifactChecklist 内联预览（tests/md-math.test.ts 25 例）。② **第六套内置模板「LaTeX 论文」**（pipeline-presets.ts，4 步）：搭建骨架（文档类决策项 elsarticle/IEEEtran/achemso/ctexart/学位论文通用架 + natbib/biblatex 决策项；期刊模板 zip 走可选人工事项解压到 `manuscript/template/` 由 agent 读说明适配，无内置解析器）→ 章节写作（挂 review-writing，`\cite{bib键}` 沿用 references.bib）→ 编译与排错（读 `.log` 对症改不绕路；装环境是可选人工事项）→ 定稿导出（`manuscript/main.pdf` 进 expectedArtifacts）；run 脚本 `render-pdf` 各步共用同一常量：tectonic 优先 → latexmk 回落 → 都没有打印安装引导 + exit 1（开步时经既有 ws_settings 机制写入 `.ccode/settings.toml`）。③ **.tex 高亮**——monaco-editor 0.56 ESM 实际不带 latex 语言（VS Code 的来自扩展），自带紧凑 Monarch 定义注册（`src/editor-languages.ts`），`.tex/.sty/.cls/.bib` 命中（tests/editor-languages.test.ts 4 例）。④ **resolve_binary macOS 候选 +`/Library/TeX/texbin`**（MacTeX/TeXLive 的 latexmk/pdflatex；agent_specs.rs `binary_candidate_dirs` 一行 + agents.rs 既有测试补断言）；Linux 不加（`/usr/bin` 已覆盖，TeXLive 版本化路径固定候选覆盖不了，宁缺） |
| v3.98 | **精读笔记产物直连沉浸阅读区**（用户需求：notes/<序号-短标题>.md 结合对应 PDF 全屏阅读、笔记直编、agent 可改同一文件）：`readerReq`/阅读区 state 加可选 `notePath`——非空时 ReaderOverlay 跳过 `ensure_paper_note` 建档、笔记栏直接编辑这份 md（避免按 PDF slug 再建第二份模板笔记，与 lit-notes 序号前缀口径并存打架）；配对内核 `pair_pdf_at`（reader.rs）：笔记 stem × project.toml `type="paper"` 资源 stem 做 `normalize_title` 互相包含（lit_watch.rs 提 pub(crate) 复用，与前端 lit-watch.ts `paperResourceFor` 同口径），多命中取最长、无命中入口就地提示（**不做手动选择器**，需要再加）。两个 command：`pdf_for_note`（根已知，返回 Option）与 `reader_for_note`（根未知反查归属：注册项目根 canonical 前缀直含 → 工作区 worktree 包含映射主仓副本，主仓未合并明确报错）。md 入口三处：产物核验清单 md 预览弹层「⛶ 沉浸阅读」、终端页文件树 md 右键、终端页 md 预览工具条 ⛶（read 态经 FilePreviewEditor 新 prop `onOpenReader` 接管，缺省保持自带单栏沉浸层）。左栏编辑/外部重载、右栏阅读会话（reuseKey `reader:<projectRoot>`、cwd=项目根）全部复用既有机制零改动。**模板调整（用户拍板）**——英文综述模板「文献精读与笔记」步：删掉「继续补投付费全文」人工事项（付费全文的补投入口保留在检索步「下载付费墙文献全文」），收尾新增可选人工事项「继续精读笔记（沉浸阅读区）」（timing=after）——引导验收后回阅读区补读/修正笔记；因阅读区改的是主仓笔记、下一步工作区只含已提交内容，guidance 明确「改完到改动面板提交」，开工确认弹层既有「主仓未提交改动」提醒兜底，保证后续步骤读到的是用户精读改过的版本 |
| v3.99 | **hooks 精确注意力桥接推广到七家 + AgentSpec 能力表结构化 + 生效配置自省**（借鉴 deepseek harness 的三项对齐，本批未发版）：① **hooks 桥接推广**——claude_hooks.rs 泛化为 hooks.rs：BRIDGE_SPECS 每 agent 一张桥接规格（claude/qwen/codebuddy/gemini/kimi/grok/codex），**复用各家原生 hooks 格式与事件名、不自创协议**；统一引擎沿用 v3.32 防护口径（写前备份留 10 份 + 原子写 + 只动 hooks 键/段 + marker 合并/移除 + 配置损坏拒写；grok 为整文件形态特例——`~/.grok/hooks/ccode.json` 整份归 Ccode，外来文件拒覆盖）；日志解析兼容 snake_case/camelCase 双信封、事件名去下划线小写归一、grok Stop 只认 reason=end_turn、会话归属双键匹配（session_id==文件主名 或 transcript_path==完整路径）；10 分钟 TTL 回落尾部推断与消费侧零改动。settings 字段 `claude_hooks_attention` 迁移为 `hooks_attention: map<agent,bool>`（旧字段仅保留反序列化兼容）；设置页「集成」区改按 `hooks_attention_support()` 清单渲染（九家全列、不支持置灰带原因）。各家事件映射调研录 matrix §12。**cursor/opencode 不接入的原因**：cursor 无「等待确认」等价事件且逐事件触发机制未实机验证（未登录）；opencode 无 shell hooks 形态（仅进程内 JS 插件，事件名 v2 重构中不稳定）。**codex 信任审核不自动 bypass 的取舍**：非托管 hook 必须在 Codex TUI /hooks 面板人工信任后才执行（按 hook 定义 hash 记信任，改命令失效需重审）——安全优先不做绕过，UI 备注「首次生效需在 Codex /hooks 面板信任该 hook」引导；codebuddy 启动快照 hooks 配置，备注「已运行的会话需重启后生效」。② **能力表 fail-loud**——AgentSpec 新增 set_global/mcp_write/skill_dist 三个能力字段（不支持必须带用户可见原因，后端报错与前端置灰同源）：global_config.rs 进 match 前查表拒绝、mcp.rs 的 grok 只读硬编码改查表、skills.rs 的 allow_symlink_for 改查表；新 command `agent_capabilities()`，MCP 页删硬编码 Set 改读表（置灰 + HoverTip 原因）、配置页「设为全局」菜单项按表置灰；行为零变化。③ **生效配置自省**（config_dump.rs，只读）——`dump_effective_config` / `export_effective_config`（落盘 `~/Downloads/ccode-exports/ccode-effective-config-<时间戳>.json`）：快照含 generatedAt/appVersion/appSettings（with_defaults 完整 DTO）/profiles（仅 keyHint 尾号、剔除 extra_env，绝无密钥）/hooksAttention/capabilities（复用 agent_capabilities）/workspaceSettings（传 root 时 ws_settings 三层合并终值 + 每键来源层标注），整份出站前过 `sessions::redact_sensitive_text`；设置页「诊断」区新增「生效配置快照」卡片（诊断包卡片下方，同款一键导出交互） |

| v3.100 | **恢复标签失效目录与会话刷新竞态收口**：重启恢复标签只保存元数据，不自动迁移 cwd；恢复前验证目录，失效时保留 agent/profile/model/sessionId，并提供「选择新目录 / 回到主目录 / 重新检查」，用户显式修复后再恢复，文件树同步使用可恢复的人话错误。`loadSessions(force?)` 统一协调窗口聚焦、页面轮询、跳转和 mutation 刷新：普通刷新复用在途请求，变更使用强制刷新，请求代次只允许最新结果写入 Zustand，旧请求返回当前列表。
| v3.101 | **Codex 风格界面设计基线**：以当前 `tauri dev` 热更新窗口为唯一视觉基线，新增 `docs/conventions/codex-style-ui.md`，明确外壳、导航、页面模块、按钮层级、状态、弹层、空/加载/错误态、跨平台规则与逐项验收清单；不改变现有项目隔离、任务书、评审合并、Agent 能力和密钥安全语义。后续 UI 优化按该文档分批实现并在热更新窗口核验。

| v3.102 | **外部终端安全临时复现**：外部恢复/提炼接力不再依赖 Agent 全局配置；前端只传明确选中的 profile/model 等非敏感元数据，缺少或失效的 profile 必须 fail-closed，不静默取第一套配置；后端读取本地密钥并复用 AgentSpec 启动计划生成一次性 wrapper。wrapper 启动后自删、失败立即清理、超时兜底删除；Ghostty 运行中实例通过原生 AppleScript 新窗口设置工作目录并启动 `/bin/sh`，再由 `initial input` 执行带 shell 引号的 wrapper 路径，规避 `Application Support` 等带空格路径在 `command` 字段中的解析失败；不依赖辅助功能模拟粘贴。复制命令仍保持无密钥的全局配置模式。终端能力差距与九家 Agent 审计记录在 `docs/audits/terminal-agent-audit-2026-08-21.md`。
| v3.103 | **Codex 风格外壳第一批落地**：新增「工作台」默认入口；侧栏改为工作（工作台/项目/运行/对话）→资源（连接/技能/MCP）→管理（用量/设置）；顶栏统一承载项目上下文、运行中数量、收件箱和唯一命令面板入口；页面快捷键扩为 `⌘1–⌘9`。新增 `WorkbenchPage` 只消费现有 store 镜像与最近仓库/会话，不改项目、终端、会话的核心状态机；工作台「快速开聊」与侧栏、命令面板共用真实 QuickChatModal；开发配置显式绑定 Vite 热更新地址，避免验收误载旧 dist。
| v3.104 | **Codex 风格界面第二批**：工作台使用紧凑卡片间距与嵌入式空态，保持「添加项目/快速开聊」两个明确入口；侧栏展开宽度调整为 208px，收起态导航统一使用 portal tooltip 并补齐 `aria-label`；顶栏收件箱增加总数摘要、分类浮层改为轻量卡片行；项目工作区卡片常驻「继续」，普通评审、脚本和其他低频动作收进 `⋯`，仅合并冲突保留行内直达。
| v3.105 | **侧栏宽度微调**：根据热更新窗口走查，将 Codex 风格侧栏展开宽度从 208px 收紧为 192px，收起态继续保持 56px；仅调整外壳占用，不改变导航层级、交互语义或页面内容布局。
| v3.106 | **Codex 风格界面第三批（运行页）**：运行上下文栏默认只显示 Agent、连接、模型、目录与启动动作；首条指令、技能、MCP 收进 `⋯` 的「高级启动选项」分组，仍复用原有 PTY 注入、技能使用和 MCP 管理逻辑，不改变启动参数或权限语义。
| v3.107 | **运行时快捷入口调整**：根据用户走查，技能与 MCP 恢复为运行页启动栏展开态和收缩状态行的常驻入口；高级启动选项仅承载首条指令，不改变 PTY 注入、技能使用或 MCP 管理语义。 |
| v3.108 | **Codex 风格界面第四批（连接页）**：用户面统一使用「连接」术语；连接页组头补充连接数量与「添加连接」入口，连接行由满屏分隔线改为卡片间留白与 hover 层级，编辑/终端使用统一 28px 行按钮，导入/导出/验证/复制/全局写入等低频动作继续收进 `⋯`。只改界面层，不改变 profile 数据模型、密钥安全、验证、全局写入或终端注入语义。 |
| v3.109 | **Codex 风格界面第五批（对话双栏与详情操作）**：对话回放头部常驻「继续 / 提炼简报 / 导出 / ⋯」，底部只读操作区提供「继续这个对话 / 在外部继续 / 查看项目」；当前项目改动仍为只读磁盘状态，不新增历史改动快照或任务书写入语义。 |
| v3.110 | **Codex 风格界面第六批（技能与 MCP 管理页）**：技能列表改为分类内卡间留白、轻量 hover 操作栏并统一「创建技能」文案；MCP 页面统一用户术语为「MCP」，列表改为卡间留白，添加/编辑/收编文案同步。只改界面层，不改变技能分发、MCP 分发、健康检查或能力表语义。 |
| v3.111 | **Codex 风格界面第七批（用量与设置）**：用量页新增突出「总 tokens」主指标，项目排行名称可跳转项目页；设置页改为左侧分区导航 + 右侧单区内容，选中分区始终展开，保留折叠记忆仅作默认值。统计计算、设置存储和诊断能力不变。 |
| v3.112 | **对话与用量页走查修正**：对话页移除底部重复的应用内「继续这个对话」，只保留头部「继续」主入口；「查看项目」仅对命中已注册项目的会话显示。用量明细表固定费用列宽，金额过长省略显示并保留悬浮完整值，不改变统计口径。 |
| v3.113 | **Codex 风格界面第八批（导航图标系统）**：侧栏与工作台相关入口统一使用 Lucide 描边图标（16px、统一线宽），移除混用 Unicode 符号；选中态收敛为浅色背景 + 强调色图标 + 强文字，取消额外左侧色条；快速开聊和项目上下文按钮沿用同一图标系统。只改视觉表达与无障碍名称，不改变路由、快捷键或业务语义。 |
| v3.114 | **工作台主焦点与活动流重构**：工作台从同权重卡片仪表盘改为「继续当前工作」主卡 +「待你处理」注意力区 + 最近项目/最近对话活动流；主卡突出当前项目、步骤、路径与运行状态，列表使用留白和 hover 背景表达层级，保留添加项目、快速开聊、继续工作、收件箱与运行跳转行为。 |
| v3.115 | **Codex/Linear 视觉批次 1–8 收口**：共享框架新增流程卡片内轻量操作、紧凑主动作与紧凑输入令牌；项目页仅调整身份段、项目 rail 与外围留白，研究流程带几何/状态/点击语义冻结；运行与对话页减少重复横线和边界；连接、技能、MCP、用量、设置统一为块间留白与低频操作按需显现；警示与目录入口改为单色符号/Lucide，浮层回归 `.ccode-float-surface`。不改变 PTY、会话归属、技能/MCP 分发、用量口径、密钥与 worktree/评审语义。 |
| v3.116 | **项目页大窗口流式布局**：`PageFrame` 新增显式 `fluid` 宽度档位，项目页详情和收件箱 strip 使用主区剩余宽度；项目 rail 保持固定宽度，流程带内部几何、步骤顺序、状态和点击语义冻结。其他阅读型管理页继续使用各自最大宽度，避免超宽窗口造成信息过度稀释。 |
| v3.117 | **工作台大窗口流式布局**：工作台切换到 `PageFrame width="fluid"`，继续沿用「继续当前工作 / 待你处理 / 最近项目 / 最近对话」结构，最大化时仅扩展分栏容器，不放大卡片、按钮或字号，也不改变跳转和运行语义。 |
| v3.121 | **项目流程页信息收敛**：项目头部只显示需要用户介入的阻塞数量；聚焦步骤隐藏与流程节点重复的普通状态短语；流程线移除人工事项/Agent 的通用时机与落点 hint，详细操作保留在按钮 tooltip 和「怎么做 / 落点」展开区；长 guidance 采用一句摘要 + 可展开详情；讨论、想法和人工事项分组改用短标签。流程节点顺序、状态派生、开工/评审/交付动作与 TASK.md 语义不变。 |
| v3.118 | **设置页中宽布局**：设置页 `PageFrame` 外壳从 820px 调整为约 1080px，解决分区导航与右侧内容拥挤、与其他页面宽度断层的问题；设置行的说明文本、表单控件和定价表仍按局部可读宽度约束，不改变设置存储与生效语义。 |
| v3.119 | **资源与用量页流式布局**：连接、技能、MCP、用量统一使用 `PageFrame width="fluid"`；列表/表格使用主区剩余宽度，技能详情栏继续保留自身上限，费用列等固定字段不被拉伸。只调整页面容器，不改变 profile、技能/MCP 分发、健康检查或用量统计语义。 |
| v3.120 | **用量/项目与设置页走查修正**：用量真实项目排行名称增加明确的 `↗` 跳转提示并复用 `selectProjectReq` 聚焦项目，内部聚合行不显示误导性跳转；项目流程线的已选来源/决策项按钮统一使用主题感知的 pill 令牌，评审状态大圆改用强调色文字档，避免浅色主题黑色控件与深色主题深红块；技能表描述列设上限让来源列自然贴近；设置页快捷键按侧栏顺序拆分为页面/全局两组，数据与存储「定位」改为系统文件管理器定位并显示失败原因。统计、项目流程、技能分发、设置存储语义不变。 |
| v3.251 | **侧栏桌面磨砂**：窗口透明，macOS 用 `underWindowBackground`（需 `macOSPrivateApi`，不上 Mac App Store），Windows 11 用整窗 Mica 并跟随 Mesa 深浅主题。标题栏、侧栏和四周 8px 缝只留主题色罩（展开 42%、图标态 28%、选中行 88%）；主画布、终端、阅读层保持实心。Linux 与系统「减少透明度」回落实心 rail。页头与顶部胶囊的网页内玻璃不改。细则 `conventions/design-system.md`。
| v3.121 | **三态侧栏与顶部导航胶囊**：全局侧栏固定为展开、图标、完全隐藏三态；品牌按钮只在展开↔图标之间切换，完全隐藏由 `⌘\\`、命令面板或顶部胶囊恢复入口控制。`navCollapsed` 继续持久化普通状态，`chromeHidden` 仅当前窗口有效并保存进入隐藏前的普通状态用于恢复。完全隐藏保留 40px 系统上下文栏，仅隐藏项目/运行上下文；顶部胶囊固定悬浮在其下方，复用九页导航与快速开聊入口，按热区唤出、延迟隐藏、失焦立即收起，层级高于沉浸阅读区但低于命令面板/确认框。新增 `startupNavMode`（缺省兼容旧 `navCollapsed`）与 `navCapsuleHideDelayMs`（500/1000/2000/5000，默认 1000）设置；前者仅影响下次启动，后者即时生效。 |
| v3.132 | **顶部导航胶囊显示偏好**：新增 `navCapsuleDisplayMode`（`both`/`icons`/`labels`，默认 `both`）与 `navCapsuleVisibleItems`（缺省=全部入口）设置。入口只支持显示/隐藏，不改变固定的工作→资源→管理顺序；恢复侧栏始终保留，当前页面即使被配置隐藏也临时保留，切换页面后按配置收起。设置修改即时作用于当前窗口。 |
| v3.122 | **科研模板 P0 语义收口**：步骤新增可选 `inputs` 字段，保存为 `project.toml` 并在开工生成的 `TASK.md` 中以「本步骤输入」列出；从第二步起，输入必须能由上游 `expected_artifacts` 或项目资源覆盖，第一步保留外部/跨项目输入自由度，旧档案卡缺省兼容。人工事项新增 `completion` 判定（`exists` / `manual` / `all` / `no_placeholders`），其中 `manual` 不因文件存在自动完成，`all` 支持 `papers/to-fetch.md` 零条目完成，`no_placeholders` 检查常见待填标记。产物核验与人工落点支持末段 `*` 通配，旧目录条目继续兼容。投稿模板结构化分为首投两步与按 `submissionRound` 隔离的返修单步；返修读 `reviews/round-N.md` 和上一轮修订稿，产物带 `rN` 后缀。追加模板时只因步骤名重复跳过，工作区名冲突自动加 `-2`、`-3` 后缀并返回改名明细，避免静默丢步骤。 |
| v3.123 | **科研模板 P1 可靠性收口**：人工事项完成判定由前端按落点类型过滤，并在保存时归一不可兼容旧值；步骤输入依赖编辑器提供前序产物与项目资源建议。投稿/返修追加统一走 `append_pipeline_steps_with_submission`，把分支、返修轮次、步骤追加与 `pipeline_opt_out` 清理放进同一次 project.toml 读-改-原子写，即使步骤名全部重复也不丢分支元数据。 |
| v3.124 | **科研模板 P1 全量收口**：模板三处入口统一走 `apply_pipeline_template` 原子事务，按问题名合并项目级设定并保留已有答案；步骤输入增加可选项与 `any_of_inputs` 二选一组，TASK.md 明确必需/可选/任一；人工事项增加 `expected_count`/`manifest_path`，空落点默认人工确认，`all` 无总数不再误判，文本占位检查拒绝二进制；科研论文拆分检索筛选与精读/研究空白，毕业论文拆分实验执行与结果分析，结果依赖问题改为看到结果后按需询问；新增 `research-writing` 技能，Quarto/LaTeX 正式渲染物纳入预期产物。 |
| v3.125 | **科研模板契约增强**：步骤新增 `acceptance_criteria` 与 `required_skills`；TASK.md 输出内容级验收条件、人工事项完成口径和技能权限；提货单按当前步骤结构化输入过滤；输入/产物通配统一为真正的 `*` 匹配，空文件不算完成。Quarto 与 LaTeX 可再生产物统一写入 `output/`，新项目默认忽略该目录。 |
| v3.131 | **科研模板技能证据链补齐**：文献精读步骤把 `papers/to-fetch.md` 作为回写产物；所有实际执行 `bib-check`/`stats-check` 的步骤在 `expected_artifacts` 登记报告，跨步骤/返修轮次使用专属文件名避免覆盖；`bib-check` 的调用方可为投稿格式、LaTeX 与返修指定报告落点。返修模板的直接改稿授权收口到 TASK.md 明示，技能默认仍不改正文。 |
| v3.126 | **聊天主区沉浸式收敛**：聊天/终端切换改为终端标签栏内的轻量 inline action，移除独立切换行；聊天内容和 composer 使用居中最大宽度，聊天模式隐藏终端底部状态栏，终端模式保持原状态栏与操作。Agent、模型、目录、同步状态和 Skill/MCP 数量显示在聊天上下文栏，composer 直接复用当前 Agent 的技能/MCP 清单并通过同一 PTY 发送提示；不新增持久化显示开关，不改变 PTY、会话同步或分叉语义。 |
| v3.127 | **项目页项目列表可收起**：项目页左侧项目导航 rail 增加局部收起/展开入口，默认展开，收起后保留窄栏恢复按钮并记忆用户选择；不与全局侧栏联动、不随窗口尺寸自动切换，`selectedGroupKey`、项目上下文和右侧详情保持不变。只改变项目页导航可见性，不改变项目分组、工作区列表或项目操作语义。 |
| v3.128 | **运行页上下文与显示层收口**：项目/工作区导航与文件树浏览分离；浏览根不改变终端 cwd，Agent 运行中切换项目改为新标签打开；聊天/终端显示层按标签隔离；布局、分屏、成果面板和专注终端统一进入「布局」菜单。 |
| v3.129 | **项目 rail 图标语义收口**：主项目使用文件夹图标；研究流程工作区使用两位步骤序号；未绑定流程的手动工作区使用 Git 分支图标，移除抽象斜线符号，不改变导航与工作区语义。 |
| v3.128 | **项目页收缩态去除空竖栏**：项目列表 rail 收缩后变为零宽，不再保留空白窄栏或整条竖分隔线；「显示项目列表」恢复按钮移到项目页标题左侧，随页面标题保持可见。展开态仍恢复 230px rail，收缩记忆、当前项目选择和详情上下文不变。 |
| v3.130 | **聊天输入与快捷键误触收口**：Codex 会话解析过滤写入会话文件的 `AGENTS.md`/导入历史上下文，避免规则文本冒充首条用户消息；聊天 composer 的技能/MCP 入口改为只插入可编辑提示、不自动发送，与终端入口一致；会话回复等待状态使用 ref 与最新文件刷新同步，避免 Agent 已回答后仍显示处理中；全局命令面板和页面快捷键在输入控件、可编辑元素及 IME 组合输入期间不拦截，避免编辑时意外弹出。 |
| v3.132 | **聊天回复可靠性修复**：聊天发送后保留本地用户消息，旧会话快照不得覆盖；只有读取到发送之后的新 assistant 消息才结束加载状态。等待回复期间增加约 700ms 的短兜底刷新，降低单次 session watcher 事件丢失导致回复不显示的风险；真实会话文件仍是最终消息来源，不改变 PTY 或解析口径。 |
| v3.133 | **聊天发送写入一致性**：聊天发送以 TerminalView 当前 PTY 引用为唯一目标，通过后端 `pty_write_submit` 在同一把 PTY 锁内先按 bracketed-paste 规则写文本、再写提交键，避免异步状态镜像、拆分 IPC 或多行粘贴导致消息停留在输入行而未提交；普通 CLI 使用回车，Kimi 使用 CSI-u 提交序列。 |
| v3.133 | **科研模板契约闭环**：所有声明 Quarto `run` 的步骤同时挂载 `quarto-render`；LaTeX 章节写作/定稿对可选的 `notes/` 与 `references.bib` 明确缺失处理；模板回归检查固定 `lit-search` 四项检索产物并禁止返修产物丢失 `rN` 轮次后缀。 |
| v3.134 | **文献雷达与历史语义收口**：雷达解析与 scheduler 新增计数统一只认有效文献块，巡检摘要不再伪装成命中；收件箱文献动作精确聚焦雷达，雷达立即跑只选择 lit-watch；定时通知携带项目/任务上下文并按任务名显示；定时任务支持编辑；任务分支提交与项目主线历史在界面上明确区分；DOI 来源可直接打开，精读清单已读判定收紧。 |
| v3.135 | **运行页顶部标签与专注状态收口**：终端标签采用 Ghostty 式连续标签栏，当前标签独立圆角高亮，非当前标签使用细分隔线，标签区可收缩/滚动且「＋」固定在右侧；布局/聊天终端图标独立保留。恢复标签默认使用紧凑状态行，移除恢复态上方多余启动配置与模型提示留白；专注操作菜单仅在专注态显示退出项，快速开聊退出后不残留「退出专注终端」。聊天输入区移除底部说明文字。 |
| v3.136 | **终端菜单职责收敛**：布局菜单移除重复的聊天/终端项；启动栏 `⋯` 收敛为打开 Shell/高级启动选项/转为项目；顶部标签 `⋯` 保留查找、修改启动配置及跨标签会话动作，查找不再重复出现；专注退出项只在专注状态显示。 |
| v3.137 | **启动栏窄窗口防覆盖**：配置组由固定宽度改为响应式可收缩控件，技能/MCP/运行/更多动作保持独立布局；恢复任务与更多按钮不共享挤压空间，窄窗口通过收缩/换行/截断处理，不允许视觉覆盖。 |
| v3.138 | **启动栏层级间距**：TerminalView 启动栏与顶部终端标签之间增加固定上内边距，恢复态动作行不再贴住标签下边框；Agent/连接/模型选择器采用窄幅响应式宽度，避免窗口变宽时模型栏异常放大。 |
| v3.139 | **启动配置条内容宽度**：Codex/连接/模型容器按内容收缩，避免 flex 增长造成整行空白和视觉覆盖；仅在窄窗口时压缩/换行，恢复态动作行保持额外上间距。 |
| v3.140 | **启动栏右侧动作组**：技能、MCP、运行/恢复和更多按钮统一靠右，模型异常提示独占下一行，避免配置控件与动作按钮互相挤压。 |
| v3.141 | **外部技能流水线适配五件套（用户需求：GitHub 下载的科研 skill 即装即配研究流程）**：核心判断——挂载本就按名字即插即用（TASK.md 只引用技能名、本体不进简报），缺口在「外部技能不声明接口、Ccode 不校验」。① **TASK.md 路径兜底**（成本最低收益最广先做）：「本步骤技能」段固定尾行「技能正文读取/产出路径与本文件不一致时以本文件为准」（pipeline-start.ts），未适配技能也被拉回约定落点。② **frontmatter 契约扩展 + 推断兜底**：`parse_skill_md` 改返回 SkillFrontmatter 结构（name/description/outputs/inputs 四字段，行内/多行列表写法同容忍）；`SkillDto` 加 `inputs` 与 `interface_inferred`；外部技能两侧都未声明时 `infer_interface_from_body` 从正文推断（逐行路径 token + 行内动词分类、双侧动词不猜、URL/中文 token 剔除、每侧上限 8 条，宁缺毋滥）——推断只进 DTO 打标不回写。`compose_skill_md` 支持写 inputs/outputs，`update_content_impl` 普通编辑保留库中已声明接口（顺带修了自建技能编辑静默丢 outputs 的旧缺口）。③ **跨步骤链路校验**：skill-conflicts.ts 新增 `skillChainWarnings`（inputs 对调用方汇总的 supply 找供给、outputs 对 expectedArtifacts 对账，支持 `*` 通配与目录/文件互含，推断接口照检但文案标「供参考」）；StepSkillsChips 加 `chainSupply`/`expectedArtifacts` 可选 props，开工确认弹层与流水线编辑器两处接入——断链从运行时发现提前到配置时。④ **◈ 适配到流水线**：`adapt_skill_to_pipeline`（FN_DISTILL 功能键，`build_adapt_prompt` 内嵌规范路径表单一出处，输出剥代码围栏 + redact_and_cap）出稿 → 弹层预览/再编辑 → `write_skill_md` 确认落盘（name 强制沿用库中条目、description/inputs/outputs 取稿件解析值、备份/回滚复用 update_content_impl）——机械适配自动化、语义适配 AI 辅助、人拍板。⑤ **反向挂载**：技能页 ⋯ 菜单与预览面板「哪些步骤在用」区各加「挂载到步骤」入口（list_projects → read_project_config → update_step_skills，已挂载置灰）。全部只提醒/确认制，无静默改写。 |
| v3.142 | **profile「停用」语义收紧 +「设为全局」生效追踪**（用户对照 cc-switch「启用」后的取舍：注入主线不变，「在 Ccode 配置、去外部终端用」给可区分标记）：① **隐藏 → 软停用**——`hiddenProfiles`（字段名不改存储）从纯展示偏好升级为「不被自动路径挑中」：恢复会话 `pickResumeProfile` 加 hiddenIds 参数（wishedId 是「上次使用」记忆而非当下显式选择，指向停用项同样跳过；全停用时回落含停用项池，不拦死）；AI 无头调用 `resolve_profile_from` 加 hidden 集合、只作用于「最近使用」回落槽（显式/功能专属/AI 专用槽是用户显式绑定，照常尊重），scheduler 同源；UI 文案「隐藏此连接/已隐藏/更多（已隐藏）」→「停用此连接/已停用/已停用（可手选）」。② **「全局生效」追踪**——settings 新增 `active_global_profiles`（agent→profile id，record_active_global/clear_active_global 维护，不走 update_settings patch）：`apply_profile_global` 写成功即记录（其后的验证失败不影响——文件已真实写入），`restore_global_backup` 成功后清除（恢复后全局内容不再是任何 profile 的快照），`clear_profile_refs` 删除 profile 时同步清引用；配置页名称行加绿色「全局生效」徽标，title 注明「上次由 Ccode 写入、外部手改配置文件后可能失真」——只代表上次写入，不声称绝对生效态（cc-switch 式回填保真不做，复杂度不值）。仍**不加 enabled 布尔**（v3.88 口径不变）：注入模式没有全局激活态，「全局生效」是写文件动作的记录而非状态开关。 |
| v3.143 | **codex「设为全局」复检误报修复 + 外部终端密钥指引**（v3.142 走查实测发现）：codex 自定义 provider **只从 env_key 环境变量取密钥，auth.json 不喂自定义 provider**（0.149.1 隔离 CODEX_HOME 实测四变体：env_key=CODEX_API_KEY 或 OPENAI_API_KEY 都 fail；覆盖内建 `[model_providers.openai]` 直接 config.load 失败——openai 是保留名；仅内建 openai provider 会读 auth.json）。后果：Ccode 写出的 `model_provider="ccode"` + env_key=CODEX_API_KEY 配置，外部终端必须 `export CODEX_API_KEY` 才可用（密钥不落 config.toml 是有意为之，auth.json 的 OPENAI_API_KEY 只在用户切回内建 provider 时生效）；而 `validate_after_global_write` 以 injected=false 跑 `codex doctor` 不注入密钥 → 必报「active model provider auth env var is missing」误报未通过。修复：`cli_check` codex 分支有密钥即注入 CODEX_API_KEY（复检验证「文件+密钥」自洽，与 GUI 进程是否 export 无关）；写入成功弹层对 codex 追加外部终端 export 指引。 |
| v3.144 | **opencode 全局配置缺 limit.output 修复**（v3.142 走查实测发现）：opencode 1.18 起 config schema **强制要求 `provider.*.models.*.limit.output`**，缺了 `opencode debug config` 直接「Configuration is invalid」退出 1（XDG_CONFIG_HOME 隔离实测：旧形状复现报错、新形状 exit 0）。`model_registry` 的 ModelCaps 加 `output: Option<i64>`（覆盖文件支持 `"output"` 键，内置表不逐模型收——宁缺毋滥同 context 口径），新增 `model_output_limit` 兜底 8192（models.dev 多数 chat 模型常见值，opencode 拿它当 max output tokens，宁小勿大）；`opencode_provider_json` 的 limit 从只写 context 改为 context+output 双写。启动注入与全局写入共用该函数，两条路一起修好。 |
| v3.145 | **codex 全局写入改走 `requires_openai_auth`（取代 v3.143 的复检注入与 export 指引）**：用户追问「cc-switch 为什么可以直接配置」后的实测发现——codex 自定义 provider 有 `requires_openai_auth = true` 开关：开了即改用 OpenAI 认证（auth.json 的 OPENAI_API_KEY / ChatGPT 登录），不再查 env_key 环境变量（0.149.1 本地抓包实证：无任何环境变量时对自定义 base_url 发出 `Authorization: Bearer <auth.json 密钥>`；doctor auth.credentials 转 ok；用户真实 config.toml 模拟新形状零 fail）。cc-switch 官方账号代理路由（cc-switch-official provider）用的正是同一开关。`patch_codex_config` 改为写 `requires_openai_auth = true`、不再写 env_key，旧写入遗留的 env_key 行顺带清除（ccode provider 表归 Ccode 管，留着误导）；v3.143 加的「复检注入 CODEX_API_KEY」与「成功弹层 export 指引」随之回滚——auth.json 落盘后复检方与外部终端都零 export 可用。启动注入路径（agents.rs 的 -c 内联 provider + env 注钥）不受影响、保持原样。 |
| v3.146 | **「设为全局」进度弹层 + 永久原始快照（恢复初始状态）**：两条同一来源的用户走查反馈——① 确认后写文件 + doctor 复检要几秒到十几秒、零反馈像没反应：顶部横幅被用户否为「不明显」，改为确认后立即弹出 `GlobalApplyDialog` 进度/结果弹层（进行中禁关防误触，完成后同层显示文件清单 + CLI 复检摘要，未通过一键换三层验证详情层；替代原 alertDialog 链）；② 用户连点多次「设为全局」后点「恢复备份」回不到 codex 原模型——常规批次备份每 tag 只留 5 份、清单只留 5 份，连续写入/恢复会把「Ccode 首次动手前」的状态轮换掉。修复：transact 的 apply 路径首次写入时用 `backup_actions` 已读到的写入前内容落 `backups/<agent>/original/` **永久快照**（不参与轮换，prune 不碰子目录；快照失败只记日志不清主流程，半份清掉下次重试），新增 `has_original_backup`/`restore_original_backup` 命令与「恢复初始状态」菜单项（快照里不存在的文件 = 当时 Ccode 新建，恢复即删除；当前状态先存常规批次可反悔；恢复后清「全局生效」标记同 restore 口径）。 |
| v3.147 | **逐 agent 全局写入审计（对照 cc-switch + 隔离 HOME 抓包实证）**：claude/qwen/opencode/kimi/codebuddy 五家 ✅（各自抓包确认 base_url/密钥/模型三要素真实生效，既有字段保留；kimi 的 `default_model` root 落点用同版本 toml_edit 0.22 复刻验证无错位）；**gemini ❌ 唯一硬错误**——只写 `.env` 不够：gemini ≥0.46 在 base URL 存在时把 env 认证推断为 `gateway`，`validateAuthMethod` 不认 → headless 直接 auth 报错起不来，必须加写 `~/.gemini/settings.json` 的 `security.auth.selectedType="gemini-api-key"`（cc-switch `write_packycode_settings` 同口径）。修复：`patch_gemini_settings`（JSONC 容错读复用 `mcp::strip_jsonc`、其余字段保留、损坏拒写）+ `target_specs` 加条目（备份/恢复/原始快照随之覆盖）。实证：隔离 HOME 下 gemini 0.46.0 headless 请求发往 .env 写入的 base_url、URL 模型段 = GEMINI_MODEL（注意 .env 加载有目录信任门槛，真实家目录无此问题）。已知可选改进（非错误，留 backlog）：claude 对未知模型补 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（cc-switch 有）；qwen/kimi 用户文件含 JSONC 注释时严格解析拒写（fail-loud 安全方向）；kimi 模型别名清洗可能撞名（`a.b`/`a/b` 同成 `a_b`）。 |
| v3.148 | **cc-switch 互操作诊断（非 Ccode bug，文档口径）**：用户报「Ccode 设为全局后 cc-switch 改不了 codex」。实证链：① live config 对 codex 有效、无锁无只读标志、严格 TOML 解析通过；② cc-switch DB（~/.cc-switch/cc-switch.db）里 NewAPI provider 的存档 config **已被污染成 Ccode 写入的快照**（含 `model_provider = "ccode"` + `[model_providers.ccode]` 表）——元凶是 cc-switch 的「双向同步回写保护」：切换时把当前 live 配置回填进切走的 provider 记录，Ccode 写入占据 live 期间在 cc-switch 里操作即被吸收，此后「启用 NewAPI」= 把 Ccode 配置原样写回；③ 文件 mtime 顺序（config 先于 auth）证明最后一次写入是 Ccode 的 apply，用户在 cc-switch 试完后又在 Ccode 重设了一次，覆盖了试验结果。Ccode 侧无可修（无法阻止他方快照 live，也不应阻止）；口径入用户手册：同一 agent 的全局写入固定一侧做，被污染的对侧记录在该工具里编辑修正。 |
| v3.149 | **codex catalog 能力字段补齐（对照 cc-switch 模板逐字段比对）**：cc-switch 的 catalog 模板（resources/codex_native_responses_template.json）比 Ccode 多若干字段，逐个评估后补三个真实影响行为的：`effective_context_window_percent: 95`（自动压缩阈值，缺了容易先撞上下文上限才压缩）、`input_modalities`（按能力注册表 `model_supports_vision` 如实声明，只认确知多模态系列）、`supports_search_tool: false`（web_search 是官方 hosted tool，中继不支持，不摆死工具）。刻意不跟的：`apply_patch_tool_type: freeform` 保留（cc-switch 不带是出于它们代理转换场景，Ccode 直连中继无碍）、`support_verbosity: true` 保留。其余 config.toml 声明（MCP/desktop/trust 等）Ccode 是补丁式合并、本就保留用户既有内容——与 cc-switch 整文件替换的口径差异，非能力缺失。实证：带新字段的 catalog 喂 codex 0.149.1，`exec` 正常发请求且不再报 metadata 回落警告。 |
| v3.150 | **模型能力声明全 agent 补齐**（用户场景：第三方模型接入任意 CLI 不应因声明不全丧失能力）：matrix 第 7 条核实有能力声明通道的只有 kimi/codex/opencode/claude 四家，其余五家无此机制（非遗漏）。本期补齐：① claude 写 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（注册表 >200K 才写，不需要时清旧值——claude 对未知模型按 200K 假设）；② kimi capabilities 从「仅 thinking」扩到按模型组合 `tool_use,thinking,image_in`（注册表 `model_supports_vision` 新增，`model_capability` 同源），注入通道（KIMI_MODEL_CAPABILITIES，仅兼容协议）与全局写盘通道（[models.*]）同步改；③ opencode 视觉模型补 `modalities.input` 加 image（实测 1.18.18：缺省条目工具调用本就全开——请求带 10 个工具、stream=true、max_tokens=8192 即 limit.output，无缺失；modalities 形状 debug config 校验通过）。边界口径入 matrix：streaming/function calling/结构化输出是协议层能力（声明补不了）；hosted tools（web search/code interpreter 等）是第一方服务端能力，中继无对应物，如实不声明。 |
| v3.151 | **模型能力分层数据源**（用户拍板：静态注册表对新模型/网关改名模型是卡点）：查询链从「覆盖文件 > 内置表」扩为**用户覆盖 > 网关实测缓存 > 公共能力库 > 内置表 > 关键词兜底**。① 网关实测：`fetch_models` 原先只取 id 丢弃元数据，现顺带解析 OpenRouter 风格 /models 响应的 `context_length`/`architecture.input_modalities`/`top_provider.max_completion_tokens`/`supported_parameters`（reasoning）落 `model-capabilities-relay.json`（合并最新赢、纯 id 列表 no-op、原子写）——网关自己最清楚它卖的模型，含改名模型；② 公共库：配置页 ⋯ 菜单「下载模型能力库」，`download_model_db` 先 models.dev 后 OpenRouter 回落（本机实测 models.dev 直连 60s 超时、OpenRouter 3s 可达），统一解析进 `model-capabilities-db.json`（与覆盖文件同形状，`parse_caps_map` 单一出处），进程内 RwLock 缓存、下载后失效重载；`model_db_status` 报数量与下载时间。ModelCaps 加 `vision: Option<bool>`，`model_supports_vision` 改为「外部源声明优先、确知清单兜底」的并集口径。③ 不做实测探测（发测试请求探能力）：费 token、探不出上下文窗口、不可靠。 |
| v3.152 | **能力查询链改逐字段（修「网关部分字段遮挡公共库」）**：用户追问「网关缓存不完整会不会继续查公共库」暴露真问题——v3.151 的链是整条命中即返回，且 `supported_parameters` 缺席时 thinking 被错记显式 false（「不知道」≠「不会」），网关半份数据会挡住公共库的正确答案。修复：ModelCaps 全字段 Option 化（None = 这层不知道），`chain_field` 逐字段沿链向下找（context 用网关实测、thinking 用公共库可共存），显式 false 只在数据源如实给出时生效；`supported_parameters` 缺席 → thinking=None。附带修了测试隔离缺陷：三个文件型加载器在 `cfg!(test)` 下不读本机真实缓存（本机已下载能力库后，断言内置表值的旧测试会随机器状态漂移）。 |
| v3.153 | **运行页标签栏收口（用户拍板）**：聊天/终端两个并排按钮合并为单击切换（图标显示当前层，再点切到另一层，按标签隔离与 PTY 共享语义不变）。布局菜单去掉文件树显隐（左侧 `PanelLeftOpen` 已是唯一入口）。成果面板升为标签栏右侧常驻按钮（`PanelRightOpen` / 打开后 `PanelRightClose`，写入 `ccode.terminal.rightOpen`），与左侧文件树对仗；专注终端下隐藏该按钮。布局菜单只留分屏对照与专注终端。 |
| v3.154 | **对话页范围增加「按项目」**（用户拍板）：范围选择面在 Agent 手风琴下方增加跨 Agent 的项目分组（`groupSessionsByProjectPath`，比较键 `pathKey`，按最近更新排序）。点项目落 `projectPath` 筛选（不限 Agent），点完回到会话列表；Agent 行展开该 Agent 下项目的既有口径不变。 |
| v3.155 | **对话页范围 Agent 手风琴可收起**：展开态只认 `expandedAgent` 显式开关，不再用当前筛选 agent 做回落（选中后点同一行无法折叠）。Agent 行只展开/收起项目；筛这家改点其下「全部项目」。 |
| v3.156 | **对话页范围排除无头 AI 临时目录**：`ccode-ai-<uuid>` 是 `ai.rs` 为 ◈ 无头调用建的临时 cwd，用完即删。provenance 原 7 天清理后会话文件仍在，被当成普通项目铺满「按项目」。现：① 对话列表把该目录名归入内部 AI（`isCcodeAiTempCwd` / `is_ccode_ai_temp_cwd`，与 UUID 命名同步）；② 内部 provenance 不再 prune；③ 用量统计仍只认 provenance 表，不按路径改写 `usage_daily`。 |
| v3.157 | **运行页文件树搜索隐藏配置 + 折叠钮与双击进入分离**：`search_files` 不再跳过全部 `.` 目录（`.kimi-code` / `.claude` 配置搜不到）；噪声目录仍跳过，隐藏目录在「显示隐藏文件 / 查询以 `.` 开头 / 目录名命中」时进入，点结果自动打开隐藏显示。折叠 chevron 只 toggle，双击进入仍在行上其它区域。 |
| v3.158 | **文件树按后缀搜索**：`pdf` / `.pdf` / `*.pdf` 按扩展名匹配；`doc` 覆盖 `.doc`/`.docx`（ppt/xls/jpg/htm/md 同组）。后缀命中单独成桶优先于文件名包含，避免 50 条上限被名字里带 pdf 的笔记挤掉。 |
| v3.159 | **运行页空白标签默认主仓库 + 表格预览**：无任务标签的默认 cwd 回升到工作区 `repoPath` / 最近注册项目，不继承 lastLaunch 工作树。`.xlsx`/`.xls`/`.ods` 走 calamine 第一张表只读预览（白名单同 PDF/docx）。 |
| v3.160 | **md 阅读本地 png/gif**：渲染前把 img src 改成 data-md-src，避免 WebView 相对路径 404 裂图；本地图走 `read_image_bytes`（加魔数校验）。文件预览允许 https 图；聊天仍不加载外链图。 |
| v3.161 | **md 本地图占位 + 文件树图片预览**：rewrite 把待加载 img 换成 `md-img-pending` span（无 src 的 img 在 WKWebView 仍会画问号）；水合覆盖绝对路径与 marked 百分号编码的中文文件名。文件树点 png/jpg/gif/webp/svg 走 `ImagePreview`（`read_image_bytes` 同一通道），不再落入文本预览的「二进制不支持」。 |
| v3.163 | **运行页空白标签改回家目录**：用户拍板：没必要一直显示当前项目主仓，点进项目再展示其目录。第一次进运行 / 关最后标签 /「＋」空标签默认 `~`，不预填主仓、不继承 lastLaunch 工作树。点项目走既有「真进入」。恢复的任务标签仍用记下的 cwd。 |
| v3.164 | **Excel 宽表预览**：不再 32 列截断 + 每格 `max-w-56` 挤扁。抽指定工作表最多 200×256，列字母/行号冻结可横滑；点格子在顶栏看全文（WKWebView 无 title）。多表底栏切换。只读，不当编辑器。 |
| v3.165 | **md 内嵌图卡在「图片加载中」**：`dangerouslySetInnerHTML` 被父级重绘盖回占位后，水合 effect 因 html 未变不重跑。改为每次 layout 扫剩余 `data-md-src`，本地图读盘结果缓存 32 张。 |
| v3.162 | **会话导出/导入（session-transfer）**：把本机八家 agent（不含 opencode）的会话打成 `.ccode-sessions.zip`（manifest v1 + 原文文件），在另一台 Ccode 导入后列表/回放/注意力/外部恢复可用；跨机路径由向导选定 B 机目录，导入时 JSON 行级改写已知 cwd 键并按各家布局重建落位。manifest 同时记 `projectPath`（列表侧主仓，向导推荐目录）与 `cwd`（会话文件真实工作目录，改写与「本机是否还在」用它）。工作区会话二者不同：改写旧路径取文件 cwd，不以归并后的主仓为准。Mac→Win 落盘目录名经 `fs_safe_component` 去掉非法字符。Codex 内联 `ccode-*` provider 可按 rollout 原名注册到客户端（一批多名指向用户选的一个绑定）。安全是只读原则第五个写例外（zip-slip/白名单/同 id 跳过/原子写）。**已知边界（不藏）**：同 id 只跳过不覆盖；嵌套 tool-call 文件路径不改写；cursor cwd 字段名本机无 jsonl 样本，按扫描器候选名单存在才改；grok 超长路径 slug 的 hash 算法未开源（写 `.cwd` + `info.cwd`，Ccode 列表不依赖目录名）；codex 多网关联名会话全部指向所选绑定；A 机自定义密钥若不符常见前缀，B 机脱敏遮不住（与导出警告一致）。opencode / hooks-state / 云端同步不做。 |
| v3.171 | **科研模板全量收口（用户确认方案）**：① gitignored 产物写项目根——TASK.md 给出项目根与产物目录绝对路径；`papers/` 与 PDF 人工导入强制主仓；合并成功后把工作区未跟踪的 `papers/`、产物目录、`output/` 拷到主仓（已有不覆盖）。② 毕业论文拆成与综述同名的「文献检索与筛选 → 文献精读与笔记 → 开题报告与综述」再接原方法/实验链（8 步）；开题挂 `review-framework`。③ 投稿 `any_of` 含 `thesis-final.md`，返修 r1 优先 `submission/formatted.md`，格式适配渲染 `output/formatted.pdf`。④ 科研论文承认计算实验、有上游笔记则查漏补缺不覆盖；实验设计/findings 审阅改为非可选；清单改名避免与投稿 `checklist.md` 对撞。⑤ LaTeX 改为排版后端（有成稿转写）。⑥ 图主交付 SVG/PNG 进 `figures/`。存量 project.toml 不迁移。 |
| v3.166 | **对话页正文搜索**：搜索框从元数据（标题/标签/步骤/摘要）扩到会话 user/assistant 文本。查询按空白分词（短英文丢掉、汉字单字保留），OR 打分：标题最重、正文按是否命中 + 词频封顶，全部词都中有加分，完整短语再加分；同分按 `updated_at`。正文不进 React，只回脱敏摘录。抽出文本缓存在 `app.db` 的 `session_search_text`（mtime/size 变了才重抽，单次刷新 1.2s 预算），源文件只读；thinking / 工具参数不进索引。已知边界：超长会话只抽前约 8MB JSONL / 96KB 文本。 |
| v3.167 | **搜索命中打开即定位**：命中正文时记下 jsonl 字节偏移（zstd 为解压流偏移）或 OpenCode `time_created`。`get_session_conversation_page` 增加 `around`，打开该对话加载命中附近一窗而不是总是尾部；前端按时间戳/摘录/关键词对准那条消息滚进视野并高亮。压缩会话不能再向前翻页（与原先 zstd 尾窗相同）。定位最多对排序后前 80 条正文命中做二次扫描。 |
| v3.171 | **快速开聊三处收口（用户拍板）**：① 随手聊历史只认 `~/ccode/scratch`（`isScratchCwd`），未注册的编码仓库不再涌进。② 侧栏记住过 agent 即直达终端；勾「每次都先问我」才每次开弹层（旧 `ccode.quickChatSkip=0` 迁成 always-ask）。⌘K / 工作台页头仍开弹层。③ 弹层下半改「继续上次」：最近一条独立按钮，其余列表跟在后面，与「开聊」主路径分开。 |
| v3.170 | **快速开聊随手聊历史同步显示**：弹层打开时不再 `list_sessions` + `list_projects` round-trip（历史区后到把弹层撑高，表现为「顿一下」）。改用启动已进 store 的 `sessions` + `projectPaths` 现算 `pickQuickChatHistory`；`live` 用终端页 `liveSessions` 补标，正在跑的随手聊仍排除。侧栏右键浮层去掉「读取中…」。默认目录即时显示 `~/ccode/scratch`（点开聊才 `ensure_scratch_dir`）；弹层回车提交。 |
| v3.169 | **工作台主卡跟真实运行对齐（用户拍板）**：主卡回答「现在最值得做什么」，数据源不再是「上次选中的项目名 + 全应用运行计数」。① 有 `running` 或待确认的终端标签时，按 cwd 归到已添加项目根（含工作树）或最近仓库，名称用注册名；「N 个运行中」与底栏状态只计这张卡所属目录，点「继续工作」走 `focusTabReq` 激活该标签。② 没有存活工作时才回落项目页上次选中项 / 时间序里最近的已添加项目 / 最近仓库；已添加项读档案卡，副标题为流水线第一个未合并步骤（全完成回末步）。③ 待你处理空着不占右栏，主卡拉满；最近项目不再把已添加项抬到时间序之前；最近对话丢掉无标题条目。纯逻辑 `src/workbench-hero.ts`。 |
| v3.168 | **聊天 ⇄ 终端交接与窥视（不复制 TUI 解析器）**：聊天仍是同一 PTY 的结构化层。新增 `src/chat-handoff.ts` 交接表（chat_ok / peek / must_switch）：普通发送与带参直切命令留在聊天；picker / 审批 / 登录与信任目录默认底栏真实分栏并 fit（约 32% 高度；裁全高 xterm 底部会看到 Codex inline 的空行）；Kimi 首条注入失败仍整层切终端并复制指令。等待文案改为已送出/正在写盘/正在用工具；工具块进会话文件即渲染，assistant 正文才结束等待。聊天尾窗可向前翻页（zstd 无更早页）。头部复用状态栏的模型/思考档；文件拖入聊天输入框（盖住终端的坐标不写 PTY）。斜杠表补 opencode `/models`、codebuddy `/login`。Kimi CSI-u 序列收到 `terminal-input.ts`。聊天 Enter 组词未上屏不发送（WKWebView 上 compositionend 后 isComposing 已假，见 `ime-guard.ts`）。 |
| 2026-09-05 | **科研外部工具三线正式融入**：`origin-plot`、`zotero-sync`、`endnote-bridge` 注册为内置技能，种子版本升至 4；仅 `zotero-sync` 默认挂到英文综述、科研论文、毕业论文的文献检索步骤且为可选技能。Origin 仍是 Windows + Origin 2021+ 的可选外部驱动，图型与期刊规格仍由 `figure-forge` 决定；EndNote 仍只做 XML/RIS 格式桥接，禁止 CWYW 无人值守自动化；内核 `zotero_import` 读取 `zotero.sqlite` 快照、只写项目文件，不写回 Zotero；Zotero 写库只能由技能在用户明确意图和实机授权下执行。`lit_source=zotero` 以库为进料口、技能只补检索缺口；`lit_source=search` 中 Zotero 只是可选导出目标；`lit_source=folder` 不触碰 Zotero。检索步骤不写 `references.bib`、不默认 `autoexport.add`，并始终留下 `papers/zotero-sync.md`；通道不可用时回落 RIS/BibTeX 文件流程，不阻塞科研检索。 |
| 2026-09-02 | **依赖体检 + 一键安装（git/node，三平台）**（用户给的参考流程：首启检测不阻断 → 用到再提示 → 一键装 → 自动复检；两处修正经对齐：git 提到首启检测——worktree 是核心机制，node 不进首启——它只是 npm 渠道依赖）：① **后端 `dep_check.rs`**——`check_dependencies`（git 三态 ok/missing/`clt_stub` + node + 渠道 brew/winget/xcode/none；启动时前端拉一次进 store，不持久化）+ `install_dependency("git"|"node")`：macOS brew 优先（TUNA 镜像自动带）、无 brew 时 git 触发 `xcode-select --install` 系统弹窗**不等待**（弹窗异步、无法流式观测的妥协）由「重新检测」收口；Windows 走 winget `Git.Git`/`OpenJS.NodeJS.LTS`（复用 updater 的 winget_args 模板）；Linux 只给发行版命令指引不一键装（碎片化）。复用 updater.rs 的 `run_streaming_pty` 管线（提 pub(crate)，行为零变化），装完 invalidate 缓存 + 复检写 versionAfter。② **macOS CLT stub 判定**——`/usr/bin/git` 未装 CLT 时是 stub：which 命中但一跑就弹系统窗、还会被版本探测 5s 超时杀掉；必须先 `xcode-select -p` 判定，stub 场景禁跑 `git --version`。③ **缺 git 常驻提醒走收件箱 `dep:` 类别**（不造顶部横幅——v3.146 用户已否「顶部横幅不明显」；dismiss 走既有签名机制，装好自动消失）；设置页「诊断」区加「依赖体检」Row（状态三行 + 重新检测 + 一键安装，照字体安装的 listen+invoke 模式，共享 `useDepInstall` hook）；改动面板与一键开步的「找不到 git」报错经 `isGitMissingError` 升级为带「一键安装 Git」按钮；node 只在连接页 npm 渠道装 CLI 缺它时提示（`installToolHelp` 升级带按钮）。④ **候选目录补齐**——Windows 加 `Program Files\Git\cmd` 三件套（winget 装完 GUI 短 PATH 也能复检命中）；macOS/Linux 加 volta/mise 固定 shim 目录；nvm/fnm 动态版本目录不做（find_in_dirs 不支持 glob，过度工程）。**不做**：首启向导页（体检是 backlog 首启引导完整版的素材但不绑定）、brew/winget 本体一键装（brew 安装要 sudo 交互）。Windows 全流程与 macOS CLT 路径未实机走查，CI 编译 + 单测保底。 |
| v3.172 | **Windows 全链路断点收口**（审查 `docs/audits/windows-audit-2026-08-31.md`，不改 macOS/Linux 行为；原分支编号 v3.153，合并时因主线已占用顺延）：① 外部终端改为 `powershell.exe -NoExit -File` + CREATE_NEW_CONSOLE，禁止 `cmd /C start` 被 `Command::args` 加壳；wrapper 目录/文件 icacls 收紧。② codex `-c` catalog 路径反斜杠改正斜杠（TOML `\U` 非法转义）。③ `ensure_task_project_root` 返回剥 verbatim 的 canonical 根，reader/lit_watch/citation 走 `path_within`。④ MCP 体检超时 `kill_process_tree` + `join_with_timeout` 读 stderr；分发 `.cmd` 深化为 `node + js`。⑤ setup/archive 与 run 脚本走 Git Bash；render-pdf 安装提示补 winget。⑥ git 统一 `-c core.quotepath=false`。⑦ OpenCode 会话探 `%LOCALAPPDATA%\opencode`。⑧ Cursor Windows 安装 fail-loud 指 WSL。⑨ gemini pin 把 `project_path` 写入 session_meta。⑩ 复制命令改 PowerShell 方言。其余：相对路径 MCP 命令按 `Path::is_absolute` 拒写、技能目录跟随 `*_HOME`、会话删除进回收站、grok transcript 走 `same_path`。 |
| v3.173 | **Windows PDF 预览白屏**（用户实测「无法预览、闪屏白屏」；原分支编号 v3.154）：三处叠加。① pdf.js v6 默认 `getContext("2d", { alpha:false })`，Chromium/WebView2 在全局 `color-scheme:dark` 下把不透明 canvas 合成白块；页宿主再叠加 pdf_viewer.css `.textLayer { color-scheme:only light; inset:0 }` 会给盖住 canvas 的 stacking context 铺 Canvas 白底。修复：渲染前先以 `alpha:true` 绑定 2d 上下文（后续 getContext 忽略新属性）、页宿主 `color-scheme: only light`、textLayer 透明底。② `ResizeObserver` 每次回调都 `setRenderKey` 并把 `key` 绑上 renderKey——Windows 经典滚动条出现使 `clientWidth` 跳 ~17px → 拆掉 canvas 重挂 → 滚动条消失 → 振荡闪白。修复：`nextFitScale` 亚像素门槛、`scrollbar-gutter: stable`、页视图 key 只用页码。③ Windows 关掉 ImageDecoder（WebView2 会把部分 JPEG/JBIG2 解成空白位图），macOS 保持默认。口径入 `docs/conventions/terminal.md`。 |
| v3.174 | **Windows「在外部继续」卡顿回退**（原分支编号 v3.155）：v3.172 把可见窗口改成 `start powershell.exe -NoExit -File`，PowerShell 5.1 当 conhost 会包一层 native I/O，Claude/Codex/Gemini 等 TUI 全部变得像 grok 一样慢；启动前还同步 icacls，Defender 下再卡数秒。改回 `start "" /D <cwd> cmd.exe /K powershell.exe -File <wrapper>`（raw_arg 直投、外层 CREATE_NO_WINDOW 不变）：窗口秒开、TUI 控制台是 cmd，powershell 只负责读 wrapper 注入密钥；%APPDATA%\ccode 默认 ACL 已够，热路径不再跑 icacls。禁止再把 powershell `-NoExit` 当成可见宿主。 |
| v3.175 | **Windows 外部终端可选 cmd / PowerShell**（原分支编号 v3.156）：设置页两项可切换。`cmd`（默认）走 `start cmd.exe /K <binary> <args>`，密钥在父进程环境块经 start 继承，命令行过长才写无密钥 UTF-16 `.cmd`；`powershell` 仍走 `-NoExit -File` wrapper。用户可对照哪条更快。 |
| v3.176 | **Codex 官方账号必须盖过磁盘默认渠道**（用户：启动栏选官方账号仍走网关计费）。根因：`~/.codex/config.toml` 的 `model_provider` 指向自定义网关时，官方启动只 `env_remove` 密钥、不改渠道，`-c` 未覆盖则磁盘默认赢。修复：`apply_official_inject` 对本进程注入 `-c model_provider="openai"`（内置 ChatGPT 渠道，读 auth.json/钥匙串；不写 `[model_providers.*]`、不改用户文件）。登录改 `codex login --device-auth`（0.152.1 核实）：内嵌 PTY 里浏览器 OAuth 常写不出 auth.json；设备码印在终端，与 cc-switch「添加官方账号」同路，由 CLI 自己完成，不抄其 in-app OAuth/多账号库。未选模型时磁盘 `model` 仍生效（网关专用名在 ChatGPT 上可能不可用）。外部终端仍走磁盘默认；官方「设为全局」仍是恢复初始快照。**出网是第三层**（用户拍板：设置页「出网代理」+ 连接 extra_env 可覆盖）：官方直连 OpenAI 时国内网络常 WebSocket→HTTPS 被 RST（os error 54）；设置 `outbound_proxy` 只注入官方启动与组头登录（HTTPS_PROXY/HTTP_PROXY/ALL_PROXY/NO_PROXY），网关启动不走、不建本地反代理、官方失败不回落到中转。extra_env 同名键最后覆盖。不解析 TUI 告警。 |
| v3.177 | **运行页聊天/标签栏收口（用户拍板）**：① 聊天头部「窥视终端」改称「拉起终端」，布局菜单不再重复该开关。② 去掉「专注终端」——它就是收起左边工作树；快速开聊 `pt.clean` 改为 `persistTreeOpen(false)`，删除 `focusMode`。③ 布局菜单删除；分屏对照、查找终端输出升为标签栏 lucide 图标（`Columns2` / `Search`，与聊天/终端、成果面板同一套描边）。④ 标签栏查找右侧的 `⋯` 整颗去掉（停止走启动栏、恢复走空态、接力/对话页走对话页）。⑤ 聊天输入区「插入 ⌄」换成 `Plus` 图标。 |
| v3.178 | **只读文献不必挂研究流程**（用户拍板：只想用 Ccode 读文献写笔记，不另做第二产品）：沉浸阅读/写笔记仍要求已添加项目（写沙箱，不是模板门槛）。`pdf_owner_project` 未命中时询问是否把所在文件夹（PDF 在当前终端目录内则用该目录）添加为项目并默认 `pipeline_opt_out`；家目录/盘符根拒绝。无研究流程时「整理为笔记」写项目根 `notes/inbox.md`（`notesInboxTarget`）。模板选择层与空步骤横幅标明只读文献走「不使用研究流程」。不新增「文献精读」迷你模板。 |
| v3.179 | **项目工作方式三档 + 工作台并行「正在进行」**（用户拍板：终身一张主界面，仓库内容不排他）。添加项目在命名后选 **科研 / 编程 / 办公**，写入 `project.toml` `work_mode`（缺省/旧项目 = 科研）。科研维持现页（主题 + 模板）；编程是 git 原语工作树台 + 分支台（目录 `~/ccode/worktrees/<仓>/<分支>`，不占科研工作区库；状态自动归类未开始/正在开发/需同步/等待合并/可清理；创建/进入/删除工作树，fetch/推送/拉取，合并进基准，冲突去终端改动面板）；办公是文档库（类型筛选 + 最近打开，TASK.md 同款就地预览，问 AI 进终端聊天层）。工作台主区改为正在进行列表：第一条大卡、其余紧凑行，按确认 > 运行 > 需同步/等待合并排序，方式标记在行上；编程工作树路径计入项目归属。不做转换、不做任意 git 命令框。 |
| v3.181 | **四张项目页密度对齐（用户拍板修正）**。无流程科研主区 = 文献 / 笔记 / 雷达，空态降档；流程科研不加第五容器，只排序工作区 + 会话折叠。编程/办公吃完整骨架（冲突行置顶、继续上次单卡、端口折叠）。身份段只加方式 pill，不造仪表盘。复用标签补投 prompt。资源清单与会话区抽共享件。 |
| v3.182 | **MCP 页与设置页随窗口变宽**（用户：这两页窗口拉大不适应）。外壳从 `PageFrame width="settings"`（约 1080px 居中）改为 `fluid`，与连接/技能/用量同一档。MCP 五列网格把多出来的宽度分给名称和配置，启用开关留在末列（2026-08-25 限宽是因为当时没有这张网格）。设置行标签列封顶约 20rem，控件跟在标签右侧，主题色卡/快捷键卡/定价表占满主区。不放大按钮和字号。 |
| v3.183 | **项目页三处补口**（用户：建议做的直接补）。无流程文献行「已读」= `list_paper_notes` 配对笔记，「精读」= `included.md` 且无笔记，点「笔记」打开对应 md（再可进沉浸阅读）；办公文档 `officeDocMatchesQuery` 搜文件名/相对路径，无命中「没有匹配」；编程工作树「查看改动」`pendingTerminal.rightTab=git`（冲突行已有「去解决」，不重复）。 |
| v3.180 | **工作方式三档走查收口**。重复添加预读 `project.toml` 并锁定已选定方式（提交时再读一遍，防预填未返回就写回科研）。路径归属一律 `pathWithin`（办公进行中、工作台运行归属）。编程 merge/push 走 `git_long` + `-c commit.gpgsign=false`；`branch -d` 失败不得静默 `-D`。办公问 AI `reuseKey` 到文件；csv 文本预览、`.doc`/rtf/幻灯走系统打开，`file_ext` 小写化。改动面板 `merging` + 冲突分组 + 「取消合并」；冲突引导文案用「终端」。工作台紧凑行保留色点/运行数，回落 hero 带 `workMode`。编程页刷新、overview 按树/分支并行 git。编程 gitignore 不含 `*.pdf`；CLT stub 禁跑 git init；空仓库浏览提示已写初始提交。 |
| v3.184 | **工作台最近项目区分已添加 / 未添加**（用户：和项目列表对不上、外部 Codex 仓库混进来）。数据源仍是 `list_repos`（各 Agent 会话扫 git 仓库，含 Ccode 外的 Codex），不是 `list_projects`。行上已添加用注册名，未添加标「未添加」；点击分流不变（已添加进项目页，未添加进运行页真进入）。纯逻辑 `workbenchRecentRows`。 |
| v3.185 | **工作台跳转 Codex 客户端**（用户：会话能跳客户端，项目也可以）。深链 `codex://threads/new?path=<绝对路径>`（ChatGPT.app 0.152 解析 path 查询参数，在该目录新开对话）。主卡只有「继续工作」是主按钮，「在 Codex 打开」收进底栏微字；最近项目行「Codex」与未添加/时间同一套微字、排在左边。仅 macOS/Windows。URL 单一出处 `src/codex-client.ts`（会话 `codex://threads/<id>` 同源）。 |
| v3.185 | **办公「系统打开」走后端**（用户：Excel 点系统打开报 `opener.open_path not allowed`）。`opener:default` 不含 `allow-open-path`（放行会让 WebView 打开任意可执行文件）。新增 `fs_tree::open_in_system`：项目根 canonicalize + `path_within` + 办公扩展名白名单后 `tauri_plugin_opener::open_path`。 |
| v3.188 | **Codex 中转启动盖掉 ChatGPT hosted 能力**（用户：Ccode 配的 Codex 打 DeepSeek 报 `service_tier=priority` 与 `web_search_20250305`）。catalog 已 `supports_search_tool: false` 仍挡不住请求——工具来自磁盘/ChatGPT 登录默认开。网关启动追加 `-c web_search="disabled"`、`-c service_tier="auto"`（只盖本进程），catalog 加空 `service_tiers`。官方账号启动不注。不写 config.toml。 |
| v3.186 | **问 AI 先选配置 + 官方账号不跟 DeepSeek**。项目区问 AI 弹层选 Agent/配置/模型，可设默认；默认终端面 + 右栏预览（PDF 撑开，同 previewReq）。官方账号启动丢掉中转模型名（`official_model_allowed` 双端镜像），Codex 不再 `-m deepseek` 撞上 `service_tier=priority`。 |
| v3.187 | **无流程项目页列表对齐**。文献/笔记/数据/雷达/会话同一骨架（默认展开先 10 条、搜索、strip）。只读文献身份段不放课题主题占位（有流程仍要）。纯逻辑 `lit-list.ts`。 |
| v3.189 | **办公页双栏与空态 CTA**（用户截图走查）。左文档右对话+定时，不造身份仪表盘、不用彩色 emoji、不把定时任务拆成两个空计数。少文件（<4）收掉「继续上次」卡、列表标最近编辑；子路径只在有目录时显示。文件行用类型色块图标，「进行中」胶囊加点微光。空对话给针对当前文件的建议 +「发起新对话」。纯逻辑 `officeShowContinueCard` / `officeDirLabel` / `officePromptSuggestions`。 |
| v3.190 | **编程页双栏收口**（用户截图走查）。左工作树右会话侧栏（全高竖分界、可收起、零阴影），不造身份仪表盘、不用彩色 emoji、不调 AI 生成标题。按钮分级：创建工作树主色，进入次级，查看改动 ghost，拉取/推送组合，fetch/合并/删除进 ⋯。git 事实 `codingFactChips` 只亮非默认态。会话标题 `tidySessionTitle` 去 URL/中断/resume/未命名噪声，中断改警告胶囊；悬停保留/重命名/删除。否决：侧栏投影、↑0↓0 占位、会话改称「对话」、侧栏「+ 新对话」（快速开聊已是全局入口）。 |
| v3.192 | **项目页按文件夹分级可折叠**（用户截图：Finder 式套夹）。`buildFolderTree`：路径分段建树，本层文件与子文件夹并列；文献剥 `papers/`、笔记剥 `notes/`、数据剥 `data/`。组头 FoldMark + 计数，搜索或筛类型时展开。笔记改走 `list_office_docs` 才能扫到 `notes/` 子夹。 |
| v3.191 | **无头 AI 不自动跟官方 OAuth**（用户：雷达解读甩 Codex `token_revoked` 整段日志；快速开聊选手选官方也是同一条 401）。`chatgpt.com` 401 / `token_revoked` 是 ChatGPT 登录态本身失效，不是官方/API 凭证串台——手选官方仍走 `-c model_provider="openai"` + env_remove API 密钥。`resolve_profile_from` 最近使用回落跳过官方账号（有 API 配置才跳；显式/功能专属/AI 专用仍尊重官方）；`summarize_headless_error` 把 CLI stderr 收成一句中文，雷达解读不再展示 4000 字日志。 |
| v3.192 | **雷达解读快筛化 + 落盘**（用户：进行中白板、三行口号太浅、下次应直接出来）。prompt 五节学术快筛（标题+摘要，禁编造）；结果 `.ccode/watch-explains.json` 按规范化标题去重，list 出口带回，点解读不重跑（面板「重跑」才再调）。加载态「解读进行中…」，不用与 inset 底板同色的骨架条。 |
| v3.193 | **无头 AI 不进本项目会话**（用户：雷达解读和雷达发起的巡检出现在项目会话里）。`filterProjectSessions` / `sessionLooksInternal` 排除 internal、`ccode-ai` 来源、临时 cwd、以及解读/巡检 prompt 标题。新的无头调用按 session id 写入 `session_meta.internal`（`--session-id` 能锁的先锁；Codex 从 stderr `session id:` 回填）。禁止把项目路径登记进 `usage_provenance.internal`——那会把该 Agent 在此项目的交互会话一并藏掉。定时巡检 token 仍按项目归因。 |
| v3.194 | **本项目会话再排除问 AI / 阅读注入**（用户截图：列表仍是「看这份文件」「【阅读上下文】」）。`sessionExcludedFromProjectList` 在 internal 之外再按标题拿掉问 AI、沉浸阅读简报、`.ccode/handoff-` 接力。这些仍是项目对话，对话页照列，不进内部 AI。 |
| v3.196 | **项目页 md 预览走本地图片通道**（用户：办公弹层预览裂成问号）。`OfficePreviewModal` 漏了 `rewriteMdImageHtml` + `hydrateMdImages`，WebView 把相对路径当网站地址拉。与运行页 `FilePreviewEditor` 同口径：占位 span → `read_image_bytes`。 |
| v3.194 | **办公页截图走查**（文件名叠日期/「进行中」、对话标题「看这份文件：/」、右侧栏不能收、文件夹全展开）。文档行 `truncate` + 日期/动作叠槽；`tidySessionTitle` 绝对路径改文件名；右侧对话+定时改编程页同款可收侧栏；文件夹展开集 persist（默认收起，搜索仍展开）。 |
| v3.196 | **无流程科研会话侧栏**（用户：不使用研究流程的科研页也做成可隐藏侧栏）。`liteResearch` 主区改左文献/笔记/数据/雷达、右 `ProjectSessionsSection variant=sidebar`，收起口径同编程/办公。有流程的科研页会话仍在主区下方。 |
| v3.195 | **项目页左侧按工作方式分组**（用户截图：五种类型混排）。rail 按科研 → 编程 → 办公分段，未添加仓库沉底；组内 last_opened；组头微字留白，行上不再写类型。默认选中仍是最近打开项。纯逻辑 `groupByWorkMode`。 |
| v3.198 | **项目区会话「继续」进终端**（用户：点行去对话页，要另有入口直接进 Agent）。`ProjectSessionsSection` 行上常驻「继续」，走 `resumeSessionInTerminal`（含 provider、reuseKey；已在跑则 `focusTab`）。点标题仍 `openSessionReq` 回放。失效且未保留禁用。 |
| v3.197 | **工作台最近项目并入已添加清单**（用户：新建「AI应用教程」不出现）。`workbenchRecentRows` 改为已添加项目 ∪ `list_repos` 会话扫仓库：办公/无 git/还没开过 Agent 会话的新项目也列出；按 lastOpenedAt / 会话 lastActive 降序。最近项目与最近对话默认最多 10 条。 |
| v3.199 | **工作台最近项目去掉常驻 Codex 字**（用户截图：每行「Codex」噪声太大）。跳客户端改悬停外开图标（`SquareArrowOutUpRight`），与「未添加 / 时间」分层；主卡底栏「在 Codex 打开」不动。 |
| v3.200 | **课题主题挪到选模板层顶部**（用户：添加项目不该问课题主题，那是科研流程才要的）。`AddProjectModal` 去掉主题输入；`TemplatePickModal` 第一屏顶部可选填，随 `apply_pipeline_template` 写入；稍后/不用流程若已填也落盘。 |
| v3.200 | **会话收起主区铺满**（用户截图：收起后文献卡右侧仍留空）。收起 aside `w-0 overflow-visible`，展开钮 `-translate-x-full` 叠右上；编程/办公/无流程科研同口径。 |
| v3.201 | **无流程科研去掉身份行 ⋯**（用户截图：右上角三点）。`liteResearch` 不渲染项目菜单；rail 右键仍可重命名/移除。 |
| v3.202 | **能力声明分「确知」与「不知道」两档（写进别人家配置的值不再用估值顶替）**：审计发现 `model_registry` 的兜底层（`fallback_context_size` 128K/256K/1M、关键词推断 thinking、硬编码视觉清单）会把**猜测**当**声明**写进 codex catalog / kimi env / opencode limit / claude env，而兜底层本身是已知会错的一层。后果分两类：① **把真窗口压低**（最严重）——codex `-c model_context_window=131072` 是硬覆盖，codex 自带 registry 认得 272K/1M 的模型会被按 128K 提前压缩，比不写更坏；catalog 的 `context_window` 同理。② **把未知说成确定**——`input_modalities: ["text"]` 替用户断言「这是纯文本模型」，中继上的视觉模型在 CLI 里丢掉图像输入。修复：新增 `model_*_declared_for` 三个**声明层**访问器（只认查询链里的显式值，兜底层不算），并按目标格式的必填性分流——**可省略的就省略**（codex catalog 的 `context_window`/`max_context_window`/`input_modalities`：实证 cc-switch 的 `CODEX_CATALOG_PARSER_REQUIRED_FIELDS` 只列 `supports_reasoning_summaries`，可选字段「缺省=解析器默认」语义要保住；codex `-c` 两键；kimi `KIMI_MODEL_MAX_CONTEXT_SIZE`：实证 2.1.0 二进制走 `parsePositiveInt(raw) ?? DEFAULT_MAX_CONTEXT_SIZE`，不设不报错）；**必填的写保守值但注明是下限**（kimi `config.toml` 的 `max_context_size`：二进制无值时硬抛 `must define a positive max_context_size`；opencode 的 `limit.context`/`limit.output`：条件必填，`limit` 键存在则二者强制）。`model_supports_vision_for` 的硬编码清单收进 `BUILTIN_CAPS`（新增 `capsv`），使「不在表里」真正等于「不知道」。附带修两处语义漂移：① `combo::apply_to_profile` 原来用 `surface.thinking`（bool）决定是否**删除**用户已存的 `reasoning_effort`，未知模型被当成不思考、配置被无声抹掉——改用声明层，只有确知 `false` 才删，未知一律保留；② 代码里「kimi 0.31+ 必填」「codex schema 强制要求 limit.output」等注释是**无实证的版本边界与措辞**（全仓的必填说法源头都是代码注释，文档/CHANGELOG/测试只是复述），已按二进制实证改写，并记下真正的复现缺口（无 `docs/probes/`，probe 输出与 catalog fixture 未归档）。 |
| v3.202 | **编程页 Git / GitHub 环**（规格 `docs/conventions/coding-git.md`）。根因：心智模型与 Desktop 绑的是「一个文件夹的当前检出」，Ccode 用共享 `.git` 的多工作副本。主路径 = 从基准 `worktree add -b` 拉新分支（CTA「从 <base> 开工」与 `fromBase` fail-loud 同船，同名 `branch_exists` 确认后改 Local）；次路径挂已有本地 / `origin/foo`。overview 下发 origin（hostKind 仅精确 `github.com` / `ssh.github.com`）+ remoteBranches + `upstreamBehind`；芯片拆相对基准 vs 相对上游。写操作回 `CodingOpDto`（`git_failed` catch-all），合并不折进该类型。Desktop 只走 `github <absPath>` CLI（macOS 无 CLI 才 `open -a … --cli-open=`；不用已删协议、不用 Windows exe+路径）。开 PR：工作树卡常驻 + GitPanel toast（门控 = `coding_overview.worktrees[].path`，不是 `project.path`）；`gh pr view --web` 否则 `create --web`，未登录 compare URL。v1 不切主仓检出：基准无处检出则给基准建树。不做任意 git 命令框、不做应用内 OAuth。 |
| v3.203 | **添加项目后打开该项目**（用户：加完应跳到新项目页）。注册回调先把该项写入 `projects` 再 `setSelectedGroupKey`；此前先选中再 refresh，分组表还没有这项会被 effect 重置成原来的第一项（与 `onCreateDemo` 同一口径）。 |
| v3.203 | **收起/展开同一位置**（用户：展开钮要在上面，和编程页一样，从哪收从哪开）。收起 aside 只留顶上展开钮（`sticky self-start`，不占 20rem）；钮不进文献/文档筛选行。 |
| v3.204 | **会话栏三页对齐 + 收起铺满**（用户：无流程科研会话偏下；收起后按钮下面仍空）。liteResearch 身份进左栏、会话从项目名顶对齐（同编程/办公）。收起不渲染 aside，展开钮在项目名行右上，主区 100% 宽。 |
| v3.205 | **沉浸阅读 PDF 手势缩放**（用户：顶栏 −/＋ 点着麻烦；随后卡顿/黑屏；再随后鼠标抖、不跟手，双指松手顿一下再抖）。手势只做整页 CSS `transform:scale` + sizer（不经 React），指针锚点同步 scroll；停稳才 bake，同一帧清 transform；旧 canvas 拉伸到新页盒，离屏画完再换。画布像素 `pdfCanvasOutputScale` 夹 4096²。 |
| v3.206 | **Mac 全屏取消红绿灯让位**（用户截图：全屏三个按钮收起，标题栏左边空一块）。`isFullscreen` 为真时顶栏与阅读区顶栏不用 `pl-[78px]`。纯逻辑 `macOverlayPadClass`。 |
| v3.207 | **项目会话「继续」改悬停符号**（用户：不必一直显示「继续」，用符号和后面两个并排）。行上空闲只留标题+日期；悬停 ▶ 与 ⚑ / ✎ 并排，走 `resumeSessionInTerminal`。点标题仍回放。失效且未保留禁用。 |
| v3.208 | **运行页项目区覆盖并行的已添加项目**（用户：多项目同时进行时左侧要能看见别的项目文件夹）。`buildProjectRailSections`：科研活跃工作区 ∪ 活标签（running/confirm）归属的已添加项目（编程工作树经 coding_overview 路径）∪ 当前 cwd。不铺编程树/办公文档；文件树仍一棵。 |
| v3.209 | **办公继续上次去白板 + 文件「进行中」收口**（用户截图：白卡片突兀；七月的 gif 也标进行中）。继续上次不再 `bg-raised`，与文档 strip 同底。文件行进行中只认 `officeFileReuseKey` 对上的活标签（running/confirm）；七日内打开预览 / 项目根 cwd 不再标。工作台项目卡仍用 `isOfficeInProgress`（仓级）。 |
| v3.209 | **文件树单击只原地开合**（用户：点一次展开、再点进去；箭头连点无效）。行上拿掉双击进入；箭头不再 `detail>1` 吞第二次点击。钻取改悬停「进入」。 |
| v3.210 | **kimi capabilities 改为补集写入（实证纠错）**。二进制实证（`~/.kimi-code/bin/kimi` 2.1.0）推翻了旧注释：`capabilities` 是**完备声明**（`capabilities.some(===)` 判成员，不在表里==不支持），而 `["tool_use"]` 缺省属于 `CUSTOM_REGISTRY_DEFAULT_CAPABILITIES`（自定义注册项），**不是** env 通道——env 未设时走 `DEFAULT_CAPABILITIES = ["image_in","thinking"]`（**不含 tool_use**）。旧实现「think/vision 都假就整键省略」在 env 通道会把 tool_use 交给缺省（丢工具），而「thinking 真」时写 `tool_use,thinking` 又会摘掉缺省本有的 image_in。现改为：`thinking != Some(false)` 保留、`vision != Some(false)` 保留，恒含 `tool_use`——只可能加、不可能减，确知为假才摘。config.toml 通道不同：`capabilities` 为 schema 可选、缺失时由 `capabilitiesForModel` 按模型自身布尔线索推导（`resolveCapabilities` 的 `["tool_use"]` 仅属注册项路径），边界猜不出，故改为仅写 `== Some(true)`、未确知整键省略。两者都停用估值层（关键词推断/保守默认）参与声明。同步修 `apply_to_profile` 删除语义：剥 `reasoning_effort` 需 `model_thinking_declared_for == Some(false)`，未知不再当不思考剥掉用户配置。补 combo.rs 测试 4 例。 |
| v3.210 | **项目页内容井跟画布走**（用户截图：文档容器浅色下是一块白）。`.ccode-well` = `color-mix(canvas 62%, strip)`，办公文档/笔记/文献/雷达/工作树/定时任务卡从 `bg-strip` 换过来。浅色 strip 近白、混画布才同色相。 |
| v3.211 | **文献「已读」去语义绿**（用户：绿胶囊不协调，深浅都要舒服）。`ResourceListSection` 已读从 `bg-ok text-ok-text` 改为 `bg-inset text-l3`；精读仍描边。ok 绿留给结果/成功，不铺状态微标。 |
| 2026-09-04 | **自定义主题（一个槽）**：用户只选左栏/画布/强调，`custom-theme.ts` 派生其余令牌写到 `:root` inline 变量。id `custom` / `custom-light` 由画布亮度现算，不进十四套清单、不进 App.css。状态色/hover/开关仍走 `[data-theme$="-light"]`。settings.rs 白名单加这两 id + `customTheme` 三色校验。切回预设必须清 inline 变量。另存色卡 `customThemes`（最多 12，名字+三色）；`theme` 仍是 custom/custom-light，选中卡用 `customThemeCardId`。改取色器清空卡 id（回到正在调的自定义），不覆盖已存卡。 |
| 2026-09-04 | **应用自更新提示收口**：原先启动 `check()` 命中后只在设置页「更新」分区标绿点，默认分区是外观、失败还写成「未发现新版本」，用户几乎看不见。改：① 收件箱 `update:` 类别（顶栏胶囊 / 工作台待你处理 / 项目页 strip），点「去安装」走既有 `settingsSectionReq`；项目页未挂载时 `visibleInboxItems` 现算合并，不造横幅、侧栏不挂徽标（v3.59/v3.146）。② 检查三态（checking/none/error/dev）+ 失败中文摘要，开发模式不打 GitHub。③ 下载进度；http(s) 出网代理可带给 updater。④ 发版 `vX.Y.Z` 必须与 package.json / tauri.conf.json / Cargo.toml version 一致（CI package job 拦），updater 只认这个版本不认决策号。纯逻辑 `src/app-update.ts`。 |
| v3.211 | **Excel 预览走查**（用户截图：弹层裁掉「输出」列、文件名出现两次、合并表头变成空格）。办公弹层表格加宽（约 96vw/1280）、网格自己滚动；xlsx 读 `merged_regions` 做 rowspan/colspan；格子去掉 `max-w-48` 改横滑看全列。只读，不当编辑器。 |
| v3.212 | **项目侧栏「＋ 新对话」三页对齐**（用户：办公有，无流程科研/编程没有）。`ProjectSessionsSection.onNewChat`；`beginProjectChat` + `projectChatReuseKey`。办公沿用 `office:…:project`。覆盖 v3.190 对编程侧栏「+ 新对话」的否决。 |
| v3.213 | **终端未启动空态去重**（用户截图：中间小卡浮在白纸上，Codex / 配置 / 模型说了三遍）。卡上删掉 agent+配置身份行，改「将在 {目录} 启动/恢复」（点击选文件夹，家目录折 `~`）；底栏无 PTY 时只留状态点 + 目录胶囊，模型芯片/git 等进程起来再出现。卡片从玻璃拟态+大投影改 `.ccode-well` + 极浅勾边，补齐 v3.92 点阵网格（此前约定有、代码没有）。启动栏模型段加宽到 18rem。技能未启动写入首条指令仍藏在高级选项，本批不动。纯逻辑 `src/terminal-welcome.ts`。 |
| v3.214 | **聊天空态去重**（用户截图：中央「从一个问题开始」+ 头上「等待会话文件」；随后否点阵铺满「很丑」）。未发过也没在跑时不把同步通道默认 `waiting` 显示成丢了文件；答案在输入框（占位「问一个问题…」），目录短句收进 composer 底栏。**聊天画布不加点阵**（点阵只留终端未启动卡周围）。＋新建/历史会话建立后才出现。`chatHeaderStatus` 在 `chat-handoff.ts`。 |
| v3.215 | **科研英雄路径收口（对外入口不变）**：示例课题改为 15 分钟精读环（检索步 `seed_complete`、开读进三栏），步骤与内置英文综述模板同一份 JSON；开步确认后 `autoStart`；合并后按 `expected_artifacts` 自动提货；雷达收件箱按篇标题开读；接力 prompt 改科研小节，「去下一步」把简报写入草稿。编程/办公入口不收。 |
| 2026-09-07 | **「开读这一篇」不得漏到普通模板**（用户：全部模板流程线都出现该按钮）。根因是 v3.215 按「项目有 PDF 资源」给所有步骤挂 `onReadPaper`。改为 `demoReadPaperResource`：仅示例课题（`seedComplete`）+ 当前精读步（`lit-notes`）+ 已有 PDF。普通模板只显示「开始」。 |
| 2026-09-07 | **对话页 Codex「加载更早对话」卡死**：JSONL 按 192KB 切窗，Codex 工具行常超过窗口；旧逻辑在超长行尾把 cursor 设回本窗终点，再点同一窗。改为整行跳过 + 空窗连跳（上限约 4.5MB/次）。zstd 压缩会话仍无更早页。 |
| 2026-09-07 | **保护路径填写口收口**（用户：看到根本不会填）。规则栏不再写「哪些数据不能动」；保护栏标题改「不要覆盖的文件夹」，说明一行一个文件夹名（`数据/raw`），无芯片时提示对着文件页抄名字。 |
| 2026-09-07 | **保护路径语义与勾选**（用户：不要覆盖是审核合并还是留副本？对着文件名填不方便）。含义定死：验收写回时勾上的文件夹保持项目原样，独立副本改动不写回；不是另存一份，也不是审核后再合并。UI 改为顶层+下一层文件夹勾选，不再手填路径。 |
| 2026-09-07 | **保护勾选排版**（用户截图：子文件夹整树摊开、同名项重复；随后：文件不能勾）。只列项目根下一层，文件夹和文件都能勾；勾文件夹覆盖其内全部。说明压成一句，列表限高滚动。 |
| 2026-09-07 | **项目对话列表收口**（用户：全部列出来；行上只留继续和归档符号，其余进可选项；归档之前只有删除）。`filterProjectSessions` 默认不截断、排除已归档。行悬停 ▶ 继续 + 归档，保留/重命名/删除进 ⋯。归档从本列表拿掉，不删文件。 |
| 2026-09-07 | **编程页符号与领先落后**（用户：符号要专业；分支领先落后用状态条）。去掉 ⇡⇣↑↓∅*。相对基准 ahead/behind 用双向状态条（`codingDivergenceBar`）；其余事实 Lucide 芯片；进入改 Terminal。 |
| v3.216 | **项目页内容井再抬半档**（用户：降一层后跟画布分不清）。`.ccode-well` 从 `color-mix(canvas 62%, strip)` 改为 `canvas 40%`：仍在 canvas→strip 之间、色相跟画布，浅色能看成一层，不到纯 strip 白纸。 |
| v3.217 | **对话搜索点进即定位（修 v3.167）**：搜索本身已有摘录；点开会话却常停在末尾。根因两处——① kimi 等把一条 assistant 拆成 `step.begin` + 多条 `content.part`，定位按单行 `parse_session_lines` 拿不到正文，`around` 为空就加载尾窗；改为整段 parse 再用命中原文去 jsonl 找字节偏移。② 摘录把换行收成空格，前端按原文 `includes` 对不上；改为空白折叠，同一秒多条用摘录区分。回放展开超长正文并标出关键词。 |
| v3.218 | **自定义定时任务 = 巡检技能 + 挂日程**（用户：除文献雷达外技能下拉不能用；复杂技能要跟 Agent 写完再落盘）。种类 = 文献雷达 / 已有「巡检」技能 / 新建。新建：意图+日程 → 跟 AI 写 `.ccode/drafts/watch-*.md` → 确认才入库并分发、再 `create_schedule`。`Schedule.skill` 用目录名。非 lit-watch 跑前检查已分发。不在任务记录里存 prompt。 |
| v3.219 | **定时任务入口按工作方式露面**（用户：无流程科研页没有；编程要不要放）。无流程科研挂主区雷达下（该页无 ⋯，抽屉进不去）；有流程仍在项目设置抽屉。编程右侧会话栏下与办公同款。 |
| v3.220 | **档案卡文件头勿删注释**（用户：GitHub Desktop 丢弃未跟踪 `.ccode/` 后网页设计掉回科研）。`work_mode` 只在 `project.toml`，缺省 research。写入时补两行文件头（缺则补、已有不重复），Git 客户端 diff 先看到勿删说明。不把工作方式再抄一份进 app.db。 |
| v3.221 | **多 Agent 工作台对象模型定稿**（规格 `docs/conventions/agent-workbench.md`）。产品合同：人指挥的工作台，不是 CLI 聚合器，也不是自动拆工的 OS。一等对象 Project → Task → Run；终端标签是 Run 的视图。并行只来自人声明或模板（编程「再开一条」/Lane），禁止自动拆任务与智能路由（v3.5/v3.7 维持）。科研/编程两套 worktree 库不合并。Agent 是 Runtime，CLI 是第一种实现（LocalCli / Headless / Custom；Cloud 等稳定官方 API 再加规格，不预研不自建）。分期：0 表面优化（工作台列出多次 Run、编程再开一条与最短 TASK.md、标签/收件箱先任务名、能力表只读/无头）→ 1 Run 表 → 2 编程 Lane → 3 RuntimeKind+Custom。定时任务默认进入隔离 worktree，非 Git 项目失败；仅显式 sentinel 可写主仓（约定 §7）。不为 OS 叙事重做八页信息架构。 |
| v3.222 | **第 1 期「正在进行」不含无头**（用户：定时雷达/阅读问 AI/无头没有保留价值，会变成信息噪声）。机器层仍可给无头 Run 编号（对账、失败归因、继续标 `internal` 不进本项目会话）；人看见的工作台「正在进行」只列交互活（开步、工作树、普通终端、阅读区**仍开着的**标签）。无头成功只更新雷达/收件箱，失败一条「巡检没跑完」，不冒充可恢复对话。规格改 `docs/conventions/agent-workbench.md` §4。 |
| v3.223 | **未来三期路线收口**：①先做 Run 身份（`runs` 表，交互 spawn 必有 id，无头 internal，收件箱逐步改用 `action.run`）；②再把编程车道升格为 Task（`coding_lanes` 主题分组，仍由人声明）；③最后抽出可替换 Runtime（Custom 最小闭环，相对路径拒写；Cloud 仅预留，不预研）。已有表面优化是当前基线，不另列为一期。 |
| v3.223 | **Codex 三条渠道分开**（用户：Ccode 里 401 Missing bearer，同一会话在 Codex 客户端能继续）。根因是自动恢复把磁盘 `custom` / 未登录官方接到 `-c model_provider="openai"` 且清掉密钥。`pickResumeProfile`：`ccode*`→网关，`openai`→官方（未登录改网关），其他名字→只挑网关；启动栏未登录官方不预选，硬启动先说明；对话页标渠道。不把客户端渠道伪装成官方。 |
| v3.224 | **第 0–3 期收口**：工作台「正在进行」含还开着的阅读/任务标签（含自定义运行时），仍排除登录、无头、空闲未命名 shell；交互 Run 补 project_root/task_ref，无头一次性 prompt = discuss；编程行展示车道名与空闲/Agent，⋯ 点选自定义运行时并登记 `runtime=custom` 的 Run。定时隔离树已落地：默认使用 `~/ccode/watch-worktrees/<repo>/<schedule-id>`，仅显式 sentinel 可写主仓。 |
| v3.225 | **工作台约定对账收口**（对照 `agent-workbench.md`）。定时隔离接上回流：建树播种 `watchlist`/`inbox` 等，收件箱「去评审」打开隔离树只读 diff，人点「采纳进主仓」才拷产出；超时与真失败分列。关标签后工作台「继续」按可恢复 `runId` 找回，收件箱待确认无 `runId` 时仍带活标签不丢条。启动入口 `PendingTerminal.permission`（`discuss`/`write_tree`），旧 `readonly` 仅回落。旧 `wt:` 升格为 `lane:`。Cloud / sentinel UI / Runtime trait 仍不做。 |
| v3.226 | **项目任务/文件/Agents 三视图与自由任务闭环**：已注册项目在现有项目页增加「科研任务 / 工作任务 / 编程任务 + 文件 + Agents」三视图；默认页签按项目记忆，文件视图只读展示真实目录并保留跳终端/预览/系统定位入口，Agents 视图保存项目级默认 Agent id（不保存密钥/profile）。新增独立「定时巡检」侧栏页汇总计划与历史；原科研流程、办公/编程页面、对话/运行入口保持不变。自由科研与工作任务复用 app.db 的 Task/Run，写入任务先复制到 Ccode 独立目录，完成后用户采纳输出才回写项目根。
| v3.227 | **项目 Agent 配置细化**：绑定名称从共享 Gateway 名称中独立为 Binding.name；同一 Agent 可在同一网关下保存不同模型选择；项目 `app.db` 按 Agent 保存默认 profile id。Agents 视图列出该项目可用的全部 profile，任务/科研开工/项目文件问 AI 优先使用项目默认 Agent + profile，仍允许单次覆盖；旧绑定无 name 时回退网关名。 |
| v3.228 | **任务创建与工作项目表面去重**：新建自由科研/工作任务默认使用整个项目作为输入，写入任务默认把独立副本中的新增/修改文件作为输出；输入/输出路径降为「调整范围」下的高级选项，采纳不自动同步删除。工作项目任务页本身已包含文档文件夹和项目对话，因此不再显示重复的「文件」页签；科研/编程项目保留独立文件视图。 |
| v3.229 | **项目三视图收口**：任务页回到「事情进行到哪」——办公/无流程科研以自由任务列表为主面（名称+目标即开始，进行中可继续），不再叠在文档库上；有流程科研/编程主面不变。文件页恢复三种工作方式都有：科研/编程就地预览真实目录，办公文件页沿用文档库。Agents 页收成默认 Agent + 该 Agent 默认配置（点选即存）。待审核列出新增/修改文件，勾选后才回写；未勾选不覆盖。 |
| v3.230 | **三视图再收口**：无流程科研任务页回到文献/笔记/雷达，不再在下面叠文件、也不再提供「新建任务」。「新建任务」只留在工作项目，含义是让 Agent 在副本里改文件、人勾选后写回；看文件走文件页。科研/编程文件页改为左目录右预览（源码走 FilePreviewEditor，与运行页右栏同一套），点文件不跳走、不改用系统打开。 |
| v3.231 | **文件页三态合一**：科研/工作/编程的「文件」都是左目录右预览；预览区滚动时左侧列表固定；侧边预览可一键切成窗口预览。文件类型徽标统一为 `fileTypeIcon` 短标签，不再用办公页那套按种类换 Lucide 图标。 |
| v3.232 | **人声明任务，不是对话包装**（用户：若任务系统不改变 Agent 的工作方式，只是把对话重新包装，就没有产品价值）。无流程科研/办公的「新建任务」= 人把一件复杂事拆成步骤：显式选资料（不带入 / 勾选路径 / 整个项目）、选 Agent、写入进独立副本后审核回流。禁止静默默认整个项目（废止 v3.228 的默认整仓复制）。列表只显示 `user:` 声明步骤，会话自动登记的路径名 Task 不进列表。＋新对话仍在项目根直接聊。禁止自动拆任务 / 智能路由（v3.5 / v3.7 维持）。有流程科研与编程入口不变。 |
| v3.233 | **项目 Agents 名册**（随 v3.232：任务按步骤选 Agent 之后，两下拉的「项目默认」页对不上控制层）。Agents 页改为这个项目的名册：每家自己的默认配置、谁是＋新对话默认、各 Agent 正在负责哪些声明步骤。不自动分派、不进连接/密钥。有流程科研仍在开步弹层选 Agent，编程仍在工作树里选。 |
| v3.234 | **项目页顶栏是当前项目身份**：去掉「项目」页名 + 「添加项目」胶囊；名称、工作方式、课题主题、校验、路径和 ⋯ 提到页顶，文件/Agents 页也看得到。添加项目只留左侧列表 +。 |
| v3.235 | **Agent Workspace 第一期**：产品是项目工作环境（Context Pack + 目标 + 验收），不是编排器。新建目标一句话、默认整仓隔离、验收后写回；＋新对话默认直接改、可选验收后写入。不自动建分类空目录。编程 Git 环不动，只注入 Pack。Run 不进用户手册。 |
| v3.236 | **同一目标出下一版 + 文件关联**：验收不满意写意见，沿用上一版隔离目录再跑（不新建目标）。列表标第 N 版。文件页给待验收文件打标。Context Pack 带上已验收目标名和修改意见。 |
| v3.237 | **项目环境补齐**：项目规则可编辑（`settings` + `rules_owned`，未改过仍补工作方式默认条）；保护路径 `protected_paths` 验收写回拒绝覆盖；目标可先记下再开始；列表按尚未开始/进行中/待验收/已完成分组，时间线是「生成 → 意见 → 第 N 版 → 已接受」。验收层只列事实（产出、改动文件、Agent、版次、上一版意见）。Context Pack 带已验收产出路径、未完成目标和保护路径。不自动建空目录、不加人设 Agent、不改编程 Git 环。 |
| v3.238 | **三种工作方式的验收分开**：科研目标按文献/笔记/数据/论文分组验收产物；工作目标按文档/表格/幻灯分组验收文档；编程仍走工作树改动面板、合进基准、PR，不套目标验收弹层。文案、文件页打标、工作台待验收行、＋新对话「验收后写入」随工作方式变化。 |
| v3.239 | **四期收口**：三种任务页第一眼分开（科研目标+雷达，工作文档目标，编程从基准开工）；规则默认收起；保护路径只建议数据/合同类目录。验收接受写入 `.ccode/project-status.json`，任务页头部「项目现在：…」，Context Pack 带工作环境、已验收产出与意见。验收条目可就地预览。编程 Git 环不动。 |
| v3.240 | **对话 / 巡检 / Agents 对齐工作环境**：对话页按项目看历史（chip 称目标，不进后台巡检）。定时巡检只在项目内创建，侧栏页只汇总；不进正在进行。项目 Agents 是名册（＋新对话默认 + 正在负责的目标），点目标回任务页，不自动分派。 |
| v3.241 | **目标和开聊分开**：空项目写清「成稿用新建目标、问一句用＋新对话」。新建目标弹层先一句话，资料/Agent 默认收起。验收后「项目现在」更显眼。产品策略：模型越强越不跟 CLI 比聊天，管环境和验收。 |
| v3.242 | **Agents 绑定可见、编程页收字**：项目 Agents 点配置名换该项目绑定（一条也有下拉，可去连接页添加）；默认家常显「默认」。没有目标时整页一句空状态，不逐家重复「还没有目标交给这家」。编程工作树 ⋯ 可事后分组（未分组也能再分组）；开工表单不再先填名称/主题；行内动作与 git 事实改图标/符号，悬停看说明；分支列表默认收起。 |
| v3.243 | **无流程科研任务页收成模块**：目标 + 文献雷达（折叠头+图标工具）。对话收起后重开按钮进「目标」标题行，与办公页对齐。数据/图像不在任务页预留空块，文件浏览仍在「文件」。以后要盯的工作再加同款折叠模块。 |
| v3.244 | **文件页与规则面板收字**：文件页顶栏改类型图标（空类型不占位）+ 搜索 + 刷新，去掉重复「项目文件」标题。规则面板去掉说明句，「保持原样」默认收起，数据/合同类目录排前。 |
| v3.245 | **密度铺完**：文件/办公行悬停改图标；办公筛选与文件页同一套图标。雷达条目动作改图标，徽章保留。项目对话未命名显示「对话」，超过 8 条收进「更早」。有进行中/待验收/没做完的目标时雷达默认收起，「项目现在」加大。 |
| v3.246 | **工作台只对齐两处**：最近对话与项目侧栏同一套标题清洗，未命名不列。正在进行副行优先「某目标待验收/进行中」，没有才回落到步骤名。不搬文件筛选、雷达书签、规则面板。 |
| v3.247 | **一句话贯穿 + 对话/运行/验收收字**：收件箱与工作台正在进行用同一句「项目现在」（名字+状态）。全局对话页与项目侧栏同一套标题清洗，未命名显示「对话」，列表全部展开不收「更早」；标题留首句、不砍成首词，Grok `<user_query>` 在解析时剥掉不进回放。运行页改动面板收字；终端底部状态栏仍用英文（Commit & Push）。验收弹层分三段：勾选写进项目、写意见再出一版、接受后记住路径。 |
| v3.239 | **雷达新命中收成精读清单密度**（用户截图：每条下面铺英文摘要太乱；随后：不一定要一行一条，必要信息要留）。默认两行：标题截断 + 中文一句话/期刊/日期；点开才看英文摘要。禁止摘要墙，也不把标题挤回单行。 |
| v3.243 | **会话导出后直接出「打开」**（用户：会话的导出直接显示打开按钮）。Markdown / 会话包导出成功后，回放头与批量栏出「打开」，`revealItemInDir` 在文件管理器定位该文件；不再铺截断路径。 |
| v3.247 | **深色内容井抬到 inset**（用户截图：编程项目页深色有点暗）。`.ccode-well` 深色改 `inset`，浅色仍混 40% 画布；工作树卡不再贴死画布。 |
| v3.248 | **展示名改为 Mesa**（用户：可以换名；随后定为 Mesa）。只改窗口标题、安装包 productName、界面/手册里的产品名、`TERM_PROGRAM`、Codex provider 显示名。不改 bundle ID `com.ccode.dev`、项目 `.ccode/`、`~/ccode/`、Codex provider 键 `ccode`/`ccode-<短id>`、仓库 `hongtongzhou-design/ccode`。旧自动提交前缀 `Ccode:` 与档案卡「Ccode 项目档案卡」仍识别。 |
| v3.249 | **Codex「设为全局」不再写 auth.json**（用户：Ccode 配完再撤销，cc-switch 配 Codex 报 401 Incorrect API key，请求打到 api.openai.com）。根因是 v3.145 把中转密钥写入 `auth.json` 的 `OPENAI_API_KEY` 单槽；撤销只滚回 `config.toml` 的渠道选择，密钥槽仍是中转 key，Codex 默认走内置 `openai` → 官方拒。改为密钥只写 provider 块、**不碰 auth.json**。 |
| v3.250 | **Codex 客户端续聊渠道定义**（用户：ChatGPT 无法加载 config.toml，Model provider `ccode-…` not found）。ChatGPT 自带 Codex 的 `ModelProviderInfo` 认 `experimental_bearer_token`，不认写在 provider 上的 `http_headers`（那是 MCP 字段）；写了客户端整段渠道加载失败。设为全局/注册改为 `experimental_bearer_token` + `requires_openai_auth = false`，并清掉旧 `http_headers`。 |
| v3.251 | **配置模块顺带收口**：catalog 补 `supports_reasoning_summaries`（≥0.144.5 缺则整份目录被拒，设为全局会写进 ChatGPT 读的 `model_catalog_json`）；「移除注册」若该块正是 `model_provider` 默认则拒绝（只删块会留下指向空渠道）；带 `http_headers` 的旧块不当成已注册，菜单才能再点「注册」迁走。 |
| v3.252 | **对话搜索含已归档**（用户：搜不到已归档会话）。搜索时放宽归档排除，命中沉底挂「已归档」组头；左侧分类计数仍不含归档，不必先开快筛。 |
| v3.252 | **Codex「设为全局」保留但挡路**（用户拍板）。检测到 cc-switch catalog / `custom` 渠道时连接页二次确认，默认焦点在取消；托盘不写盘，通知去连接页。不挡注册到客户端。Mesa 内仍只注入。 |
| v3.253 | **设为全局挡路扩到所有 Agent**（用户：其他 agent 也同样设置）。本机有 `~/.cc-switch` 时 Claude/Gemini/Qwen/OpenCode/CodeBuddy/Kimi/Grok 同样二次确认、托盘不写。Codex 仍叠加 live custom/catalog 检测。cursor 不支持设为全局，不挡。 |
| v3.250 | **侧栏 Mesa 字标**（用户截图：标题有点小、位置不对）。字标改 `.ccode-brand-mark` 20px/600、略收字距，不走按钮 `text-*`（会被 `font: inherit` 吞掉）。水平与「工作」组头对齐（`px-3.5`），贴底靠近导航，去掉 `tracking-wide`。 |
| v3.254 | **MCP 预设支持 stdio + 安装引导**：remote 填 url/headers；stdio 填 command/args，`{home}` 打开表单时展开为家目录绝对路径（三平台统一走家目录，不用官方 Windows 示例的 `C:\`）。需要本机软件的 server 用 setup 步骤引导，Mesa 不代装。从预设新建点「添加并启用」即写入 MCP 可写的 Agent，新开对话可用（Grok 只读除外）。Blender 官方 MCP 走这条：`uv --directory ~/blender_mcp/mcp run --with mcp<2 blender-mcp`（官方依赖 `mcp>=1.2.0` 会装到 v2，`FastMCP`/`MCPServer` 改名后秒退），先装 Blender 5.1 与官方插件。打开弹层只读探测本机（Blender 版本 / 插件文件 / uv / `~/blender_mcp` / TCP 9876），已就绪打勾，查不到不假装完成。 |
| v3.257 | **聚合读取加有界防线**（审计 N2 收口；云同步/网络盘无响应时项目列表、引用检查、PDF 预览整个挂死）。根因是 `list_projects_in` 回填 id 与 `project_roots_and_resources` 聚合白名单都**逐个同步**读每个注册项目的 `.ccode/project.toml`，而 iCloud「桌面与文档」未落地态、网络盘断连时 `open()` 在内核里阻塞（`O_NONBLOCK` 也堵）——2026-09-13 只修了测试侧（`cfg!(test)` 空返回），产品侧一直没修。`storage.rs` 加有界读取：阻塞在 syscall 内无中断点，只能放线程 + 调用方按预算放弃；超时路径记入 `stuck_reads`，后续调用直接 `StillStuck` 不再新起线程（否则 2s 轮询 × 坏路径数＝线程无界增长）；批量读**共享总预算**（N 个坏路径仍是 2s，不是 N×2s）；线程读完置标志，下次读取自动移出记账表——**恢复无需用户操作**，故日志只说到「文件系统恢复后自动重新可读」。超时只让该项目资源缺席并记 warn（重复观察不记，免得刷爆日志）。未采用「注册时禁止云同步目录」：枚举式启发列不全云服务，且挡掉合法用法。 |
| v3.256 | **能力写入记账 + 黄金样本**（模块审计收口，非用户报障）。新增 `capability_manifest.rs`：全表登记「哪个 agent × 哪个目标键 × requiredness/completeness/harm × 依据强度」，未知时动作由属性推出而非逐行写死，配五条检查（新增 CLI 必须显式记账、免除须带理由、完备声明不得用保守下限、必填不得 Omit、kimi env 必须取并集）。新增 `capability_golden.rs` + `tests/golden/capability_writes.json`：按**用户可见的最终文本**（启动 env 表、写盘的 toml/json）锁住跨层结论——此前单测逐写入点各断各的，kimi `KIMI_MODEL_CAPABILITIES` 那条错的注释（缺省集被当成 `["tool_use"]`，实为 `["image_in","thinking"]` 且**不含 tool_use**，非思考模型整个不写＝静默剥夺工具能力）正是因为没人对照过「注册链说了什么」与「CLI 收到什么」才活下来。 |
| v3.256 | **旧密钥认领加歧义闸门**（模块审计收口）。`repair_legacy_key_links` 的判据是密钥尾 4 位，但拆分迁移没把旧 `base_url` 留在 binding 上，端点身份无从比对——文档注释却声称检测「换过端点」。改为承认这个上限并消除歧义：尾号在多个网关间撞车时不认领（留作孤立密钥），因为错误认领会把 A 的密钥装给 B，表现为请求持续 401 而 UI 显示已配置。 |
| 2026-09-18 | **评审沉淀不得顶掉 TASK.md 模板**（用户：精读步任务书只剩「上一步评审沉淀」一段）。根因是 v3.72 `append_step_draft` 在下一步无文件时只写标题头+沉淀段，开工弹层把非 `isDecisionsOnly` 的草稿当全文。闸门改为 `isTaskMdStub`（空/仅标题/仅已定方向/仅评审沉淀），`resolveTaskMdSource` 走模板拼装并把沉淀接到后面；预览/播种同一口径。精读步模板简报未改。 |
| 2026-09-18 | **精读开工不把 papers/ 已接到的 PDF 再标未登记**（用户：13 个未登记文件是不是我一篇篇下的付费文献）。检索步 Agent 把开放获取全文直写 `papers/`（作者年份-短标题.pdf），不写档案卡；付费墙「获取全文」才登记。弹层「上一步接到 papers/ · N 篇」已计数。未登记列表改排除本步骤声明输入（`isDeclaredStepInput`）。 |
| 2026-09-18 | **长跑时转圈/已跑完/人工请求跳转**（用户：精读还在跑，标签不转、聊天无运行态、步骤却「已跑完 / 去评审」；人工请求只有知道了）。Codex `agent_message` 中途不当 done；PTY 还在出字时会话尾部 done 不得停转圈；活进程优先于 git ahead，步骤保持进行中。「去终端回答」取代「知道了」。 |
| 2026-10-09 | **文献检索标准档不做发现空转**（用户：测试项目检索太慢；期刊缩写和两套 RIS 保留）。实测 565 篇候选里，Semantic Scholar 独有 158 篇只纳入 8，Crossref 独有 16 篇只纳入 2，近义式重复取回。三套检索简报与 lit-search 改为：OpenAlex 一条主式，Consensus/Undermind 各一轮；Semantic Scholar、Crossref 标题检索、非预印本来源的 arXiv 不做发现，429 不重试；标准档不做引文扩展；PDF 直链连续 3 次 403 即停；缩写与两套 RIS 只补纳入和待确认。已有课题任务书不静默改写。 |
| 2026-10-10 | **终端/聊天批改动的全面核查与修正**（用户委托逐条核对 + 九家开源 CLI 终端要求调研，15 个核查 agent 对抗复核、9 条 P1 全部坐实后修复）。修正项：① Kitty 键盘编码按规范重写——无修饰功能键保持传统序列（只改写 Esc），带修饰方向/Home/End 用 `CSI 1;mod` 字母形（57417-57426 是小键盘编号，gemini-cli 无此映射、方向键全打乱码）；弹栈认 `CSI < n u`、push 省略 flags 按 0、进程退出即解除 armed。② 回放链路重设计——不在卸载时存（应用退出不触发，整条失效），存点改进程退出 + 页面隐藏 + 关窗守卫放行前；备用屏 TUI 改拍备用屏可视行；启动后 `prune_terminal_replays` 清孤儿。③ OSC 9;4 进度序列不是通知（kimi 每秒发「4;3」刷屏）；OSC 777 三段式拆标题；claude 的通知通道是 BEL（挂 `onBell`）；通知并入断帧 pending 管线并过设置开关/前台门/限频。④ 路径链接用 xterm `outColumns` 换算单元格列号（中文宽字符错位）、支持 `:行:列`、句尾标点不吞。⑤ chat 折叠识别代码围栏；确认条按钮清理死代码。⑥ Unicode11 显式激活（原只注册未生效）；粘贴包 bracketed paste 标记；claude/cursor 的 Shift+Enter（`\x1b\r` / CSI-u）；codex 0.162 重探 OSC 10/11 → 白名单跟进；opencode 注入 `OPENTUI_NOTIFICATION_PROTOCOL=osc777`；XTVERSION 应答带 xterm.js 自述 + XTGETTCAP 答 Ms（OpenCode 超链接/剪贴板由此启用）；阅读卡 overflow 裁切修复；聊天文件胶囊未命中改动回落文件预览。调研结论与借鉴清单另见当日会话记录。仍未做 Mesa Dev 实机界面验收。 |
| 2026-10-10 | **终端借鉴二批：Hyper/Tabby/VS Code 可直接落地的机制全量落地**（用户拍板「P1/P2 现在可以做的全做」）。① 相对路径链接：带 `/` 候选（`~/`、`./`、`../`、行号或扩展名）点击时经新增 `terminal_link_target`（cwd 拼 + `~` 展开 + canonicalize 存在性）终审后打开，误报词点了一下给提示。② 粘贴防线 `paste-guard.ts`：收尾回车一律剪（防粘贴即执行）、shell 多行先确认、agent/备用屏不拦；Cmd+V 的 paste 事件 capture 整接（图/文本/文件三分发），Finder/资源管理器复制的文件粘贴成引号路径（`read_clipboard_files`：mac NSPasteboard / win CF_HDROP，linux 暂空回落）。③ 查找升级：正则/全词/大小写开关 + 命中计数 + 250ms 防抖增量高亮。④ WebGL 丢失预算恢复（聚焦/可见时重试 ≤3 次，不再永久退 DOM）。⑤ OSC 9;4 进度直通标签条徽章（百分比/「…」，退出即清）。⑥ 崩溃收口：agent 非零退出先写红色横幅再存回放（死因随画面持久）。⑦ Windows 声明 `windowsPty: conpty`；resize/容器变化 rAF 合帧；「本次」浮层带配置指纹（网关 id · 密钥尾号 · 附加变量名）。明确不做：xterm 写入背压（需 Rust 侧流控才成立，xterm 内部队列已吸收突发）；命令角标/sticky scroll（依赖 shell 集成注入，属产品决策，zsh 默认不发 OSC 133）。 |
| 2026-10-11 | **二轮核实（18 个核查 agent 对抗复核，12 条 P0/P1 全坐实后修复）**。要害：① 候选正则零宽匹配在行首边界字符（缩进/引号/分号/全角标点）上死循环冻结整窗（P0）——零宽保护提到循环体第一行 + 回归锚；② `translateToString` 的 outColumns 参数在 xterm 6.0.0 编译产物中不存在（src 有、lib 无），路径链接曾整体失效——改逐格自算列号映射；③ Windows `OpenClipboard(0)` 类型错（本地 cfg 分支不编译、CI 才炸）——null_mut；④ 手动「停止」误报崩溃横幅——负数退出码是 kill 哨兵，横幅只认 code>0；⑤ WebGL 恢复无健康守卫（每次聚焦重建上下文）；⑥ armed 下 Ctrl/⌘+V 双发（CSI-u + 粘贴文本）——键位豁免 + 粘贴同内容 80ms 去重；⑦ 帧尾完整短 OSC 9 被当半截扣住（kimi 8 字符进度帧卡死终点）——半截判定锚定帧尾；⑧ 通知/进度对后台标签失效（可见性门控拦了数据流）——Rust `gated_emit` 带外发 `pty-signal-<id>` 只喂通知/进度；⑨ 中文弯引号/开括号/全角冒号缺席边界集（吞前文、丢行号）；⑩ GitPanel status 未加载时抢先回落预览；⑪ revealLine 依赖缺 ready（首开丢行号）；⑫ OSC 777 非 notify 子命令、畸形 9;4 漏成通知。另修：粘贴只剪换行不剪缩进、崩溃横幅写入回调后再快照、搜索开关切换清防抖、浮层网关显名、进度 state 2 显 !、关窗无 agent 也等 120ms 落盘、App.css 不再强制死滑块常驻。 |
| 2026-10-11 | **实机自动化验收（我操作真实 Mesa Dev 窗口逐项过检）**。**活体验证通过**：应用带全批改动干净启动（多次）；协议应答管线端到端（shell 里 `printf '\x1b[c'`→`^[[?1;2c`、`\x1b[?u`→`\x1b[?5u`、`\x1b[>q`→`^[[P>\|Mesa (xterm.js 6.0.0)^\` 三应答被 readline 回显）；OSC 9;4 进度徽章（printf 出 42% 显示、state 0 清除）；多行粘贴防线（确认框弹出、行数正确、确认后写入不执行）；路径链接点击 → 右侧预览（文件在 /tmp、cwd 在 ~，root=dirname 修复同验）；查找（三开关 + 命中计数 1/3）。**挖出两个存量/新问题并修**：① 前端 `getCurrentWindow().onCloseRequested` 在红绿灯关窗时整条不执行（三根探针实证，连既有的 agent 关窗确认守卫也是死代码）——关窗存盘下沉到 Rust `on_window_event`（`[flush]` 探针证实拦截/放行链路活着），前端接 `mesa:flush-before-close` 事件分发存盘；② 关窗时序链路在卡死/极端场景下仍不可全信——补 **30 秒周期回放快照**（任何死亡方式最多丢最后 30 秒画面）。自动化验收方法学记录：透明 webview（背景清除）+ 合成事件 + 用户同时使用机器的组合会让截屏拍到窗后内容、键入落到用户窗口，深测因此收手，剩余 E 组（回放/通知/崩溃横幅）留给人工过检。临时探针（debug_log 命令、三处 eprintln）已全部移除。 |
| 2026-10-11 | **三轮多维审查（并发/性能/安全/内存/跨平台/UX/状态机/契约 八镜头 ×12 agent，双镜头复核）**。P1 两条：① 后台标签 BEL 通知断链——pty-signal 转发了含 BEL 的帧但前端信号流不认裸 BEL，claude 后台等待确认永远不通知；signal 监听补 `text.includes("\x07")` 判定（完整 OSC 连同终结符已被消费，残留 BEL 必为裸响铃）。② `consumeTerminalQueries` 逐字符拼接在 256KB-1MB 帧上 20-65ms 超帧预算（实测），饱和主线程——加五标记特征快速路径（**五个不能少四个**：`\x1b[c` 是 Kimi 的 DA1 哨兵）+ ESC 段拼接 + pending 4KB 上限 + ST 断在 ESC 上的边角，1MB 带色帧 6.9ms、输出与旧实现逐字节一致。P2/P3 修 15 项：TerminalView memo 击穿（onForkChat/onOpenPath/onProgress 改稳定回调+值判重，kimi 1Hz 进度不再全页重渲）、回放脱敏补 xai-/gho_/glpat-/gsk_/sk-ant/裸 JWT 前缀、滑块 `:not(.invisible)` 让位、链接起点改 lookbehind（行首单个边界字符后的路径可命中）、`9;4;1;` 空进度段按不定、搜索零命中显「无结果」、粘贴去重窗 250ms + 失败不静默、通知正文带 Agent 来源、开关钮 28px 下限、贴图/浮层走 ccode-float-surface、阅读卡走 ccode-well、聊天折叠钮换 FoldMark、崩溃横幅文案不再指向不存在的按钮、根级文件 root 兜底、注释/文档口径清理。已知不修（记录）：后台退出尾部输出随 backlog 丢弃、kkp 无栈深、ST 终结 OSC 后台断流、双实例 prune 互删、Windows %VAR% 展开（存量）。 |
| 2026-09-18 | **精读笔记禁止摘要灌装交差**（用户：精读应是读后消化，不是英文摘要模板；随后：中文不是绝对，术语可留英文）。根因是 TASK 写「每篇产出笔记」+ 机器验收要求 index 全量且 `notePath` 非空，Agent 用脚本把 OpenAlex 摘要填进八段。技能改为读完再写、叙述中文/术语可留英文、未读 pending 且 `notePath` 可空；三套精读简报同步；`records` 不再要求 `notePath`。已有项目不静默改 TASK.md。细则 `conventions/pipeline.md` / lit-notes 技能。 |
| 2026-09-19 | **评审壳 files 档**（用户：精读评审不是检索那套，后续步骤和其他模板一起改）。非检索步骤不再一律 acceptance。精读/大纲/写作/排版走文件分组；实验执行、分析、清洗、EDA 才验收。 |
| 2026-09-27 | **修复：GLM 连接在 Claude Code 里 401「令牌已过期或验证不正确」**（用户：Mesa 里配的 GLM 报 401；测试连接和拉模型都正常）。`claude_settings_override` 只把 `ANTHROPIC_BASE_URL` 提升进 `--settings` 的 env 块、**不带 token**（原设计「认证密钥仍只存在子进程环境中」），而磁盘 `~/.claude/settings.json` 的 `env` 块优先级高于子进程环境变量——于是 base_url 换成了智谱、token 还是旧家，形成「新端点 + 旧令牌」组合。探针不经过 settings 层，所以测试连接绿着但 CLI 401。修法：token 与 base_url 同层配对写进覆盖层（与 `global_config::patch_claude_settings` 的成对写法一致），并改走 **0600 临时文件 + `--settings <路径>`**，密钥不进 argv；`sweep_stale_external_wrappers` 一并回收 `claude-settings-*`；`launch_plan` / `launch_plan_with_prompt` 改返回 `Result` 以传导写盘失败。另加 API 模式的只读提醒（`api_launch_conflict_notes` → 启动预览 notes，**只提示不阻断**），覆盖官方账号防线轮不到的键。 |
| 2026-09-27 | **修复：Shift+标点按第一下没反应，要按两下**（用户：输入框里 Shift+符号第一下不出字）。全局键盘探针实测（`main.tsx` 临时 `[kbd]` 钩子）：WKWebView 上 Shift+`/` 报的是 **keyCode 229 而非 191**（`key="?" code="Slash" which=229`），`defaultPrevented=false`，且每次都有 `input` 事件与正确的 `data="?"`。229 让 xterm 走 `_compositionHelper.keydown` → `_handleAnyTextareaChanges` 的 `setTimeout(…, 0)`，而该定时器读 textarea 时 `input` 还没写长（`t.length > e.length` 不成立）→ xterm 不发 → 第一下丢字。修法：229 与 keyCode 0 同走当场补发（`printableKeyFallback` 认 0 与 229 两个值），由既有的 `swallowPrintableChar` 哨兵吞掉 xterm 可能补发的那一次；另修一处结构性问题——原补发分支在 `ptyIdRef.current` 为空时仍设哨兵并 `return false`，等于 xterm 与 PTY 都没收到、按键凭空消失，现改为无 id 时原样放行。**同日曾误撤 229 补发**（把「一个字母出两个」的成因误判为「补发多余」），实测证明该分支是这一记的唯一兜底，遂恢复。 |
| 2026-09-29 | **检索清单挂影响因子，已纳入可移出**（用户：检索步没有影响因子，待确认不在步骤卡，已纳入无法拿掉）。标签复用期刊指标表现查（刊名优先，ISSN 兜底），不写入 included.json。步骤卡与审阅同一份清单：待确认纳入/排除，已纳入移出（改 excluded，同步纳入行、待获取和两份 RIS，编号不重排；PDF、笔记、bib 不删），已排除可恢复为待确认。 |
| 2026-09-29 | **大纲和初稿不另挂审阅**（用户：和去评审重复，硬伤条数也不写）。看稿、写意见、退回、保存只在「去评审」。流程线上不另加勾选，也不在按钮旁列硬伤计数。 |
| 2026-09-28 | **定稿同时交 EndNote 与 Zotero 两份域稿**（用户：润色与定稿怎么没有这两份 Word）。原先按项目设置「文献库」二选一，默认不交；Zotero 交的是 `output/zotero.rtf`。现 `polish` / `research-paper-polish` / `thesis-final` / `journal-format` 默认交 `output/endnote.docx` 与 `output/zotero.docx`。已有课题档案卡不自动改写。 |
| 2026-09-28 | **修复：中文输入法下 Shift+1 不出感叹号、Shift+3 第二下变成两个井号**。只认物理键 Slash 时，Shift+1（`code=Digit1`、`key=Process`、keyCode 229）补不出 `!`。Shift+3 第一下由 xterm 写出 `#`，第二下组词收尾再写一遍。改为按美式键盘物理键表补 Shift 档（Digit1→`!`、Digit3→`#`、Slash→`?` 等），只在 keyCode 0/229 补，并 `return false`。回声守卫按次数吞（400ms），连按两次得到两个符号。汉字 `code` 不在表内，不补。 |
| 2026-09-28 | **修复：中文输入法下 Shift+问号第一下没反应**。只按 `e.key` 是否为 ASCII 标点补发时，中文输入法开着的 Shift+/ 上报 `key="Process"`、`isComposing=true`、`code="Slash"`、keyCode 229，补发被跳过，xterm 的 229 分支又发不出。`printableKeyFallback` 对 Shift + 物理键 Slash + keyCode 0/229 直接补 `?`，不看 isComposing。汉字上屏仍不补。 |
| 2026-09-28 | **修复：中文输入法上屏一个字出现两个**（用户：Claude Code 里中文输入法打一个字出两个，英文正常）。229 补发本为 Shift+标点（WKWebView 上报 229 且 xterm 来不及发）。中文确认候选同样是 keyCode 229，且 `e.key` 就是那个汉字，不是 `"Process"`——宿主先写一次，xterm 组词结束再写一次。`printableKeyFallback` 的 229 只补 ASCII 标点；汉字与全角标点不补，组词中 `isComposing` 也不补。keyCode 0 仍当场补发。 |
| 2026-09-27 | **修复：终端里输入一个字母出现两个**（用户：打一个字母出两个）。根因是旧的 defer 补发分支用「等一拍看 `textarea.value.length` 是否增长」判断 xterm 有没有发过，而 xterm 的三个发送分支（`_handleAnyTextareaChanges` 的增长/等长替换/删除、`_finalizeComposition`）里**只有「增长」会被这个长度判据捕获**，等长替换分支下宿主补发一次、xterm 再发一次。修法是去掉那个延迟哨兵式补发，改为 229 也走当场补发 + `swallowPrintableChar` 哨兵（见上一条）；顺带消掉那个无句柄、清理时不取消的 `setTimeout`（卸载后仍可能 `pty_write` 到已 kill 的 PTY）。 |
不是查找坏了：全屏 TUI 跑在备用屏，`buffer.hasScrollback === false` → `ydisp`/`ybase` 恒 0，`@xterm/addon-search` 的扫描上界 `baseY + rows` 塌缩成当前一屏，跳页分支 `row >= viewportY + rows \|\| row < viewportY` 恒假——**没有别的页可去**。普通 shell 里翻页一直正常。修法只做交代：检测到备屏时查找条下方出一行说明。状态由 `buffer.onBufferChange` 驱动（只在类型翻转时 setState，备屏开启会连发数次事件），打开查找条时按 `buffer.active.type` 补一次初始值。真要在 TUI 里搜历史需宿主机侧另存 PTY 原始输出（要剥转义序列、高亮落不到 TUI 画面上），未做。 |
| 2026-09-24 | **终端 Shift+标点与 ⌘V 图片**。xterm 只在 keyCode≥48 时发送单个字符；WKWebView 上 Shift+标点可能是 0 或输入法占位 229，第一次进不了 PTY。keyCode 0 当场补发；229 等这一拍，隐藏输入框没多字再补。Mac 的 ⌘V 先读剪贴板，有图走落盘路径，无图当文本。Ctrl+V 仍是 `\x16`。 |
| 2026-09-24 | **运行中启动栏不占高度，查找盖在画面上**（设计 PR4 / PR6）。进程起来后顶部高度为 0。身份只在底栏。「修改」是浮层。「插入」在当前标签上。查找条绝对定位，打开和关闭不改变终端行数，也不通知进程。 |
| 2026-09-24 | **内嵌终端第一帧按收起后的格子启动**（设计 `docs/design-embedded-terminal.md` PR1）。带首条指令且能注入的新会话，在 `openpty` 之前收起高级选项再量格子。退回修改不收栏。量不到格子不起进程。有 `runId` 先只读 `pty_id_for_run`，已在跑则不收栏、不改行列（`SpawnResult.adopted`）。`attach` 与防抖 `onResize` 在进程活着之后不再 `pty_resize`。查找和运行中「修改」仍可改变画面高度，但不通知进程。 |
| 2026-09-24 | **审阅退回不再先按 80 列重放**（用户：交回审阅意见、回到原来的会话终端，往上滑同一段出现两份，一份窄一份宽）。「退回修改」会 resume 原会话。PTY 固定 24×80 拉起，Claude 在第一帧按 80 列把整段对话写进滚动记录；前端随后 fit 再 `pty_resize`，同一段按实际宽度再写一份。修法：启动前 `fittedPtySize` 量当前 xterm 格子，经 `pty_spawn` / `shell_spawn` / `pty_spawn_custom` 的 cols/rows 传给 `spawn_tracked`；没量到仍 24×80。已经留在滚动记录里的旧副本清不掉。 |
| 2026-09-22 | **DOM 终端滚动按行挪位**（用户：鼠标滚轮滑动也卡）。合帧只合并同一帧里的多枚触控板事件，鼠标一格通常只有一枚 wheel，xterm 仍 `refresh(0, rows-1)` 把整屏行 `replaceChildren`。`terminal-row-reuse.ts` 包住 DOM 渲染器的 `renderRows`：视口平移不到一整屏且留在屏幕上的行文字与缓冲区一致时，挪已有行节点，只重画新进入的行；对不上、超过一屏、局部重画则维持原范围。`smoothScrollDuration` 仍为 0。WebGL 无逐行 DOM，不走这条。 |
| 2026-09-21 | **终端清晰度与触控板滚动分头修**（用户：ccode 里 grok 终端文字不如 Ghostty 清晰；触控板上下滑卡顿）。两条独立根因：① 清晰度——当时设置是 renderer=webgl + 字体 Menlo，而 Ghostty 空配置是 JetBrains Mono 13px（`ghostty +show-face --string=Mesa` 实测）；macOS 上 WebGL 走 GPU 字形图集，图集按整数设备像素取整单元格（DPR 2 即 0.5px 步进），同一字体同一字号实测字宽 7.8 被压成 7.5（−3.8%），笔画发虚。② 卡顿——xterm 真正滚动的节点是 `.xterm-scrollable-element`（`term.element`/`.xterm-viewport` 实测命中 0），`attachCustomWheelEventHandler` 拿到事件时位置已经写过，一帧内多次位置写入 + 多次 onScroll/滚动条更新。修法：字体链收敛到单一出处 `src/terminal-font.ts`（选中族名 + App.css `--font-mono` computed 值，`terminalFontStack` 单一生成），修掉 TerminalPage 手拼链缺 `ui-monospace`、重复 `'SF Mono'` 的漂移——macOS 公开族名 `SF Mono` **不存在**（`SFNSMono.ttf` 的 family 是私有名 `.SF NS Mono`），只有 CSS 关键字 `ui-monospace` 拿得到（advance=narrow=8.036）；下拉清单同源，`SF Mono` 标「需自行安装」、JetBrains Mono 标「与 Ghostty 默认同款」。滚动合帧 `src/terminal-wheel-scroll.ts`：在 `term.element` 的 capture 阶段 `preventDefault+stopPropagation` 截住，累计到 rAF 再用合成 `WheelEvent` 派回原始深层 target（DOM 渲染器每次重绘会重建 `.xterm-rows` 子节点，不许缓存目标），备用屏／鼠标上报模式／修饰键／横向滚动一律放行。实测 420 个事件（24px/个、3972 行可滚）：DOM 位置写入 240→143、WebGL 240→142（约 −40%），滚动距离 240→235 行（<3%），帧 p95 两者 9–10ms 无长帧，**渲染次数不变**——故设置页/说明书文案不许写成「清晰与流畅兼得」。测试 `tests/terminal-font.test.ts`（与 App.css 逐字比对）+ `tests/terminal-wheel-scroll.test.ts`（假 DOM 时序）。 |
| 2026-09-20 | **文件类评审对齐检索页签**（用户：综述审阅还是 Git 双栏；随后：对照改动已经过时，看前两步）。精读/大纲/写作与检索同一套 笔记或稿件／过程／文件；默认内容页。 |
| 2026-09-19 | **撤精读步「继续精读笔记」人工事项**（用户：那条和文献库交付是否合理）。说明书不是收尾活；沉浸阅读入口在文件上。 |
| 2026-09-19 | **精读不问文献库交付**（用户：三个按钮怎么执行，前面不是已有同步到 Zotero）。Zotero 进库只留待获取执行钮；EndNote 交差改项目设置。 |
| 2026-09-19 | **步进器大圆去掉待确认黄点**（用户：没必要）。v3.59 已拿掉「已回复」绿点，待确认角标一并删除。待确认仍在运行页标签、聊天审批条、收件箱。 |
| 2026-09-19 | **brew bottle 加速改南大 ghcr 代理 + 更新超时改闲置判定**（用户：配置页更新 Qwen Code / OpenCode 卡住）。诊断实锤：brew 4+ 的 bottle 是 ghcr.io OCI 件，国内平铺镜像（TUNA `HOMEBREW_BOTTLE_DOMAIN` 等）已全部停供（403/404），qwen 46MB bottle 靠 ghcr 直连 73KB/s 爬 9 分钟、opencode（tap 走 GitHub Release）爬 13 分钟，均贴着 900s 硬超时的边。修法：① `brew_env_pairs` 弃 BOTTLE_DOMAIN，注入 `HOMEBREW_ARTIFACT_DOMAIN=https://ghcr.nju.edu.cn`（OCI 语义改写 ghcr 域名，bottle 实测 6.7MB/s；非 ghcr URL 代理 404 后 brew 交错回落原地址，tap/cask 无回归；API 元数据仍走 TUNA）；② `run_streaming_pty` 超时拆双档——`pty_deadline_kind` 纯函数：600s 无任何输出判挂死即杀、1800s 硬上限，慢下载时 curl 进度条持续出字（PTY 实测）不误伤；闲置优先于硬上限，报错文案分开。设置页/连接页镜像文案同步为「元数据 TUNA、包体南大 ghcr 代理」。 |
| 2026-09-19 | **出网代理扩展到下载侧**（用户：电脑和 Mesa 都配了代理，为什么更新下载不走代理）。两个原因叠加：CLI 子进程（curl/brew/npm）不读 macOS 系统代理只认环境变量，GUI 拉起的 Mesa 环境里没有；而 Mesa 自己的 outbound_proxy 此前按决策只注入官方账号启动与组头登录。现 `download_proxy_env`（settings.rs，同源 outbound_proxy）注入 `run_streaming_pty`（agent 安装/更新、依赖安装、字体）与更新检查（npm_latest/brew_latest）：大小写成对写（curl 的 http_proxy 只认小写）；国内镜像主机（TUNA/南大 ghcr，镜像开启时）并入 NO_PROXY 直连——镜像走代理绕道境外反而慢；用户环境已带任一代理变量时不覆盖（终端 export 后拉起 Mesa 的场景）；网关启动仍不走（原决策不变）。设置页提示与 user-guide 同步。 |
| 2026-09-19 | **终端渲染器可切（settings terminal_renderer）**（用户：内嵌终端滚动不如原生终端流畅）。根因：macOS 默认走 xterm DOM 渲染器（2026-09 前为清晰度弃 WebGL 的拍板），DOM 渲染器滚动时逐行建/拆 DOM 节点，滚动流畅度天然吃亏。修法：不动默认（平台分流保持 auto = Windows WebGL（软件渲染探针不变）/ macOS DOM），新增设置页「终端渲染」三档 auto/webgl/dom（VS Code gpuAcceleration 同款思路）——Mac 用户可切「流畅（WebGL）」换取滚动顺滑，文字锐度自行取舍；选 webgl 仍过 isSoftwareWebGL 探针 + onContextLoss 回退；只对新开终端生效；闭集读时过滤（KNOWN_RENDERERS）。canvas 渲染器 addon 只声明支持 xterm 5（截至 0.8.0-beta.48），不引入。conventions/terminal.md 渲染器条目重写。 |
| 2026-09-19 | **用量页「订阅余量」卡（智谱 Coding Plan 先行，含重置卡）**。接口规格 = 四个开源实现交叉实证（cc-switch / OmniRoute / CodingPlanQuota / quotio-desktop）：额度 `GET {base}/api/monitor/usage/quota/limit`（limits[] 按 unit 锚定 5h/周，禁按重置时间排序——cc-switch #3036；CREDIT_LIMIT 积分制套餐同收）+ 重置卡 `GET|POST {base}/api/biz/customer-package-reset/{list,use}`（仅 OmniRoute 有实现；信封 fail-closed、双桶截断不当 0 张、code 1001=密钥失效）；Bearer 鉴权；团队版从网关 headerEnv 隐式识别。产品口径：出卡零配置（槽 URL 含 bigmodel.cn / api.z.ai + 有密钥即出）；无命中不渲染；2 分钟缓存（对齐页面可见期自动轮询，不可见即停）+ 瞬时失败回落上次成功值；**用卡是消费性写操作**——显式按钮 + 确认弹窗（focusCancel）+ 服务端挑最早过期可用卡，绝不自动；「去控制台」深链兜底（bigmodel.cn/coding-plan/personal/usage，用户提供）。明确不做：月余量空位（智谱无数据源，窗口名 monthly 留闭集位）、后台轮询/OS 通知、出网代理注入。Claude/Codex OAuth 余量后续挂同一 DTO 另立批次。模块 `subscription_quota.rs` + 前端 `plan-quota.ts`（时间显式传 now）。同日扩展（用户：其他家也要做、一张卡可切换）：接入 **Kimi For Coding**（api.kimi.com/coding/v1/usages，多模型 5h 窗取 utilization 最紧、usage=周窗、used=limit-remaining）与 **MiniMax**（/v1/api/openplatform/coding_plan/remains，general 条目剩余百分比反转、周桶仅 status==1）；多家时卡头 SegTabs 按网关切换（同供应商多网关追加网关名），重置卡行按 `reset_cards_supported` 仅智谱渲染；火山方舟未接（控制面 OpenAPI 需 IAM AK/SK 签名，与网关单密钥模型不符，待网关加 AK/SK 字段后单批做）。 |
| 2026-09-19 | **模型能力声明补口（对照 cc-switch 审计）**。三件事：① 覆盖层 `model-capabilities.json` 补写入通道——网关库「模型策略」行新增「能力声明」编辑（表单只收 context/思考/视觉，留空=未声明、显式 false 硬挡下层；output 不进表单——其用户旋钮是策略字段 max output，能力层 output 只喂 opencode `limit.output`（schema 必填、有 8192 兜底），与策略并排两个输出框属重复；`set/clear/list_model_capability_override` 原子写，output/api_backend 往返保留），注册链四层全 miss 的中转新模型不再只能低报（claude 提前 compact / codex catalog 窗口低报 / grok 回落 256000）；② Claude `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 与 `MAX_CONTEXT_TOKENS` 同值成对注入/清除（只抬上限不抬压缩窗口会把 auto-compact 触发点留在旧档）；③ Codex catalog 不写 `apply_patch_tool_type`（freeform=custom 工具被原生 /responses 与 Anthropic 网关拒/丢，cc-switch 非代理档实证；编辑走 `shell_type: "shell_command"`）。明确不做：`[1m]` 模型名后缀通道与代理层运行时整形（不走本地代理主线不变）；`input_modalities` 仍按注册链如实声明（宁缺毋滥），查不到由覆盖层补口。细则 conventions/profiles.md §6.1–6.3。 |
| 2026-09-19 | **未登记提醒改全流水线口径**（用户：综述大纲步开工弹层报「发现 65 个未登记文件」）。根因：检索步按技能把开放获取 PDF 直写 `papers/` 不登记（2026-09-18 拍板），而 9-18 的排除逻辑只看**本步骤**声明输入——`papers/*.pdf` 只在精读步声明为可选输入，综述大纲步自己的 inputs 是 `notes/`+`included.md`，65 个 PDF 整批重新冒出来。修法：`isFlowDeclaredPath`（kickoff-inputs.ts）——任一步骤声明过的输入（inputs/optionalInputs/anyOfInputs）或预期产物（expectedArtifacts）都不算陌生发现，弹层过滤从单步换全流水线；真正的陌生文件（人工数据集、根下散落 PDF）仍提醒。测试 kickoff-launch.test.ts 补全流水线用例。 |
| 2026-09-19 | **转圈冻结修复：收尾被推迟必须重试 + armed 静默硬上限**（用户：综述大纲生成结束了标签转圈还在转）。诊断：会话文件 17:24 已落最终助手正文、尾部分类=done、PTY 空闲静默（claude TUI 实测无空闲动画）——转圈不灭的机制是死锁：收尾刷新落在 `ptyLive` 8s 窗内（claude 写完 away_summary 还在渲染）→ applyTailAttention 按 9-18 设计推迟熄灭；此后会话文件再无新写入 → 5s 轮询被签名门（sig 未变）拦住不再重跑 → 「已收尾但被推迟」永远没有第二次判定。修法两层：① `scheduleSettleRetry`（TerminalPage）——收尾判定因 ptyLive 被推迟时，`PTY_LIVE_MS+1s` 后强制 fetchConversation(true) 重判一次（持续出字则自续重试直到 PTY 静默）；② `PTY_ARMED_SILENCE_CAP_MS=120s`（tab-working.ts）——armed 回合完全无声超上限熄灭转圈但**保留 armed**（PTY 再出字立即复亮，不重演 2026-09-15「再也点不亮」）；真实思考/执行期间 TUI 动画仍在出字，完全无声≠思考间隙。tab-working.test.ts 补上限用例。 |
| 2026-09-19 | **底部状态栏统一开关**（用户：会话框底部与终端各见一条状态栏，觉得复杂；设置里只有聊天页能关）。原「聊天页显示状态栏」（status_bar_in_chat，关 = invisible 占位保终端几何）升级为「底部状态栏」（status_bar，默认开）：终端层与聊天层同进退，关 = 两层都不渲染——两层一致故切层时终端行列数天然稳定，SIGWINCH/codex transcript 重放问题不因开关产生，invisible 条件占位与「干净标签不占位」的特殊分支整体退役；旧 status_bar_in_chat=false 读时迁移为关（with_defaults：status_bar 显式值 > 旧字段 > 默认 true）。关闭的代价（就地切模型/思考档、git 保存推送、时长/token 随栏消失）写进设置行 hint；阅读区右栏槽位对缺失状态栏节点空安全。conventions/terminal.md 与 design-system.md 对应条目同步。 |
| 2026-09-21 | **订阅余量卡双窗同构**（用户：周额度与 5 小时展示逻辑不一致、倒计时冗长、重置卡挤一行）。5 小时 / 本周同一套「指标名 + 百分比 + 绝对值 + 粗条 + 倒计时」，最紧的窗口排第一；倒计时卡面只写「还有 N 小时」，时刻悬停；已用超过总量时卡面封顶显示；重置卡两块 raised 并排，危急窗按钮强调色、0% 不禁用。正常档仍不着色。 |
| 2026-09-20 | **用量页「网关余额」卡（New API 预付钱包，ZetaTechs 先行）**。与订阅余量并列、形态不同（金额剩余 vs Coding Plan 窗口百分比）。用户入口 = `https://ent.zetatechs.com/wallet`（站 HTML title / Umami 均为 QuantumNous New API）。查询顺序：① 系统访问令牌（keys.json `{id}#wallet`，cc-switch PAT，网关库选填；带 New-Api-User 等兼容头，all-api-hub 口径）`GET {origin}/api/user/self` → ② 推理 sk- 碰同一接口（401 不当成密钥失效）→ ③ `GET {origin}/api/usage/token` → ④ billing `subscription`+`usage`。`source` 区分钱包/密钥额度。不限额度且无钱包数字时改口去网关库填令牌。公开 `GET {origin}/api/status` 取币种（zetatechs 实测 CNY、quota_per_unit=500000）。产品口径：出卡零配置（槽主机 `zetatechs.com` 后缀命中 + 有密钥即出；加站点 = `WALLET_HOSTS` 加一条）；无命中不渲染；2 分钟缓存 + 页面可见期轮询；瞬时失败回落上次成功值；「去钱包」=`{origin}/wallet`；查询不注出网代理。明确不做：usage script、探测全部网关、把商业中转写进连接页预设、为查钱包再要一把仪表盘 PAT。模块 `gateway_balance.rs` + 前端 `gateway-balance.ts`。 |
| 2026-10-11 | **会话自动命名加设置开关**（用户：功能没法关）。`auto_title_sessions`（默认开，settings.json，with_defaults/merge 常规口径）：关 = 聊完起名（early/final）与打开对话页补名（`ai_retitle_all_sessions`）全停——补名命令虽是批量，唯一触发点是打开对话页的自动补跑、无手动入口，不随开关停就是「关不掉」。闸门在两个 Tauri 命令入口（`settings::auto_title_sessions_enabled`，最终防线）；前端 `scheduleAutoTitle`/SessionsPage 补名 effect 同步跳过，省掉「后端返回 None → 前端 8s 重试两次」的白跑。已有标题保留；手改标题（`title_source=user`）本就不被覆盖。设置页「集成」分区加行（AI 专用配置上方），搜索索引补「自动命名/起名/标题」别名。评审补强：补名批循环逐轮复查闸门（中途关掉即停在当前会话，不再有新标题落盘）、关停语义有测试钉住（`retitle_all_sessions_impl` 闸门收进参数，关闭态全零返回）；「会话摘要」功能槽在设置页改标「会话摘要 / 起名」，开关 hint/说明书写明起名配置来源（默认跟 AI 专用配置，「会话摘要 / 起名」行可单独换）。 |
| 2026-10-12 | **雷达空态入口只认有任务的卡**（用户截图：定时任务页没建任务时摆着「添加」，点了却是加关键词）。产品依据：订阅在没有定时任务时毫无效果——「立即跑」只认有雷达巡检的卡（radarSchedules 门控），新命中只来自巡检运行，先订关键词是订了个永远不跑的空转。改为：没订阅且没雷达巡检 → 整块空态行不渲染，定时任务页只留「＋ 定时巡检」一条主路；没订阅但有雷达巡检 → 「文献雷达 · 还没订阅读」+ 按钮改标「订阅关键词」（不再裸写「添加」，有任务语境下它就是给任务喂关键词）。建任务 → 卡上出空态行 → 订关键词，顺序自然成立。design-system.md 空态规格与 user-guide §5.1 / tutorial §9.1 同步；lit-watch-ui.test.ts 钉住两种空态。同日补桥：新建/删除任务不发 scheduler-run-done（那只管跑完），ScheduleSection 加 onSchedulesChanged（八处调用点：启停、行内改配置成败两分支、删除、创建 onCreated/onDraftStarted、草稿确认落盘、编辑保存）→ ProjectSchedulesView 持 schedulesVersion 传 LitWatchCard 触发重拉——建完首个雷达任务空态行就地出现、删掉唯一任务就地隐掉，不用切页。复审完善（同日，5 透镜 23 条确认全收口）：①门控对 schedules 判空与 subs 对称（list_schedules 静默吞错时不再把有任务的卡判没）；②反向死态——有订阅没雷达任务出警示行「已订阅 N 个关键词，但没有雷达巡检任务」+去建巡检；③删最后一条雷达任务且有关键词时确认层说清「不再巡检」；④创建弹层没订阅给首跑提示；⑤**编辑弹层清空运行配置发 null 被后端 Option<Option> 当「不改」（清不掉的静默失效），改发空串**，types.ts 契约注释更正；⑥schedulesForProject 从自带 normPath 改走 path-utils samePath（verbatim/大小写漂移不再丢任务）；⑦pendingRow 补进空态早返回分支（主渲染死三元清除）；⑧SchedulerRunDonePayload 补 artifacts 字段；⑨孤儿 litWatchSchedules 删除；⑩code-structure 挂载点描述更正（唯一挂载点 ProjectSchedulesView）。已知保留：provides 点亮 vs 后端名字判定的不对称（注释+guide 写明，计数/采纳只认内置 lit-watch）；skillProvides 120s TTL 滞后为既有接受项。新增 tests/schedule-section-ui.test.ts（桥七点、空串清除、确认文案、创建提示）与 lit-watch-ui provides 接线钉。 |
| 2026-10-12 | **开源发布合规批（公司身份对外，五路审计 + 4 项红旗复核后逐条执行）**。①协议 MIT → Apache-2.0：LICENSE 换标准全文（落款 hongtongzhou-design 不变）、新增 NOTICE，package.json / Cargo.toml / README 徽章 / CONTRIBUTING（加 DCO 签署要求）/ 关于页 hint 同步；理由 = 显式专利授权 + §6 商标不随代码授权（为 Mesa 品牌留路），单人开发期为换证零成本窗口。②商业中转预设移出开源默认：`src/presets.ts` 删「ZetaTechs 中转」条目（含「未备案境外模型下架」运营措辞），恢复 2026-09-20「明确不做」口径，tests/presets.test.ts 改钉反向断言；网关余额功能与 `WALLET_HOSTS` 不动（用户自配网关的功能性支持）。③借鉴署名收口：`docs/licenses/THIRD-PARTY.md` 重构——补 KaTeX 字体（OFL-1.1，dist 内 59 文件 12 字族，此前误记 katex 整体 MIT）、zhipu/kimi/minimax 图标署名（逐字节源自 cc-switch icons/extracted，真实上游 lobe-icons MIT © lobehub）、Rust 侧特殊许可条目（MPL-2.0 五件套随包需附文本、CDLA-Permissive webpki-roots、ring Apache+ISC、SQLite/liblzma 公共领域、libzstd 择 BSD-3、bzip2 专有宽松、notify CC0）、dompurify 明示择 Apache-2.0、运行期数据来源（JabRef 缩写表 CC0 / NLM MedlineTA / ShowJCR / Crossref / OpenAlex）、设计参考致谢（cc-switch MIT / waveterm Apache-2.0 / vscode MIT，学机制不抄代码；代码层唯一例外即上述三图标）。④随包清单自动化：`scripts/gen-third-party-notices.mjs`（npm 锁文件生产依赖 187 项 + cargo metadata --locked 635 项，maxBuffer 放大防 ENOBUFS）生成 `src-tauri/resources/third-party-notices.md`，`npm run gen:notices` 手动、tauri beforeBuildCommand 自动；进 bundle.resources（OFL「随包携带声明」的文件出口）+ `about.rs` include_str! 嵌二进制（`read_third_party_notices` 命令）。⑤关于页体系化：设置「关于」从两行扩为版本（含 build_info 平台/架构/渠道——Intel 自构建版可辨认）/版权（Mesa-ccode 双身份白话）/开源许可浮层（NoticesOverlay，懒加载）/致谢/数据来源/隐私（密钥 0600、更新检查向 GitHub 发请求）/问题反馈/商标声明；macOS 菜单栏 About 面板（lib.rs setup，cfg 门控；编辑子菜单显式带齐，set_menu 整替默认菜单后缺它文本框复制粘贴失灵）；settings-search 补别名、user-guide 补 §13.9。⑥开源卫生：教程 8 处绝对路径图片改相对（GitHub 裂图）、docs/audits 两处路径中性化、OpenAlex 礼貌池邮箱换 hong.tongzhou@zetatechs.com（用户指定）、gateway_balance 注释去「本机三个」习惯暴露、删 public/vite.svg+tauri.svg 模板残留与 index.html favicon 引用、git rm .tmp-adversarial-repro 四个 .mts 残留、.gitignore 防御性补 keys.json/.env/.tmp-*/。遗留待办（人工/GitHub 侧）：social preview、topics、DCO App 安装、figure-composer 上游许可核实、公司 org 转移时 updater endpoint/README/发版命令三处同步。 |
| 2026-10-12 | **顶栏帮助菜单 + 应用内反馈通道**（用户明确要求提需求不跳 GitHub）。帮助按钮在命令面板左侧（?），三组入口：使用（教程/说明书 ↗ 外链、快捷键跳设置）、支持（反馈与提需求、报告安全问题 ↗、诊断跳设置）、应用（检查更新/关于跳设置）；下拉结构与关闭范式复用收件箱（Esc/遮罩/再点），应用内目标沿 settingsSectionReq 同一条路。「反馈与提需求」= 应用内表单（FeedbackModal，帮助菜单与设置→关于双入口）：类型四档（功能需求/缺陷/疑问/其他）+ 标题 + 详情（类型化引导 placeholder）+ 选填联系方式 + 环境行（getVersion + build_info，默认附、界面可见、可关）。通道双轨：**公司端点为主**（feedback.rs `FEEDBACK_ENDPOINT` 常量，POST JSON 15s 超时，端点上线改一行即切，DTO camelCase 与前端 feedbackPayload 同构）；未配置回落 **mailto**（表单在 Mesa 填好、一键调邮件应用全预填）；「复制全文」兜底（正文结构两通道一致）。隐私口径：只在用户点发送时出网、只寄表单字段与环境行、无自动采集（关于页隐私行注明）；报告安全问题保留 GitHub 私密报告外链（漏洞披露需要保密通道，与需求收集不同）。 |
| 2026-10-12 | **版权落款改公司主体**（用户提供注册名）：`hongtongzhou-design` → `泽塔前沿科技（杭州）有限公司`，七处同步（LICENSE 附录/NOTICE/Cargo authors/tauri.conf publisher/设置→关于版权行/macOS About 面板/gen 脚本随包清单头，清单已再生成）。语言口径：版权声明对语言无要求，中文注册名是唯一精确主体名；公司未注册官方英文名前不写英文转译（自造英文名指向模糊），将来有官方英文名或出海时改中英并列。仓库链接与 updater endpoint 仍指个人 repo 不变（转 org 时按三处同步口径换）。 |
| 2026-10-16 | **文件页收口（体检后用户拍板「全做」）**。修三 bug：①「刷新」只重载根目录、展开的子目录缓存永不失效（收起再展开也不重拉）——刷新改根+已展开目录全部重读；②预览开着时 ↑/↓ 在 window 捕获层抢键，Monaco/输入框里按方向键直接跳文件（连带丢编辑）——`inTypingContext`（project-files.ts 唯一判据）放行打字焦点与组合键，口径=会话列表「仅非打字焦点」；③切文件/关预览静默丢未保存编辑——`ProjectFilePreview` 透传 `onDirtyChange`，宿主 `confirmLoseDirty` 在换文件/↑↓/关预览/深链替换/关窗口前确认（终端页脏点与终端树切根确认同款保护）。功能补齐：文件监听自动刷新（终端树同套 watch_dir/fs-changed，500ms 防抖，根+已展开就地重载+office 清单重拉，失败退手动刷新）；搜索/筛选平铺态预览头「定位」退回树视图并展开父链（复用 ancestorDirsToReveal，点击平铺行仍只开预览——保住在结果列表里 ↑/↓ 步进）；「最近」视图（FileKindFilters 末尾胶囊，数据=officeDocs 后端已按修改时间降序，recent 是视图不参与类型收窄，fileMatchesProjectFilter 恒真）；右键管理最小集（文件夹：在此打开新终端/新建文件夹（fs_create_dir，行内输入同终端树形态）；都有：复制路径（navigator.clipboard，先例 CodingProjectView）、删除（确认→fs_delete_path 走系统回收站，后端保护路径/根目录护栏；删中当前预览即关）。结构修正：窗口预览不再与侧栏预览同屏双挂载（原两份 Monaco 实例各持各的脏态、互不知情）——`preview && !windowed` 单实例，关窗回侧栏前过脏确认（重挂重读盘）。小修：Esc 关就地预览（焦点在预览内/搜索框/窗口态归各自处理者）、搜索框 Esc 清词+placeholder 与终端树统一、目录 2000 项与办公清单 400 条截断点名提示。不做（拍板记录在案）：文件页挂积累/正典台账徽标（与雷达抽屉重复，同一事实说两次）；git 字母装饰整套搬入（科研产物大头 gitignored，git 视角归终端树/改动面板）。user-guide §6.1、code-structure（ProjectFilesView/project-files.ts 条目）同步；tests/project-files.test.ts 钉 recent 语义与打字上下文。 |
| 2026-10-17 | **项目页走查（用户逐页截图「直接执行」）**。规则：①**科研台账整份读写走专用通道**——`read_research_ledger`/`save_research_ledger`（fs_tree.rs，16 MB 上限、白名单 papers/included.json·included.md·to-fetch.md·to-fetch.ris·endnote-import.ris·screening.md、notes/index.json、references.bib，带版本防覆盖、与预览保存同锁）；待确认清单、检索评审清单、待获取清单禁止回落 256 KB 预览通道（实证：199 篇带摘要的 included.json 298 KB，被截断后 `readFirst` 当「不存在」，界面误报「还没有 included.json」，8 篇待确认整块不可见、纳入/排除也存不回）。②**「确定文献来源」完成口径 = 选了非默认来源 或 这一步已开工**：默认检索不落值，旧口径只认非 search，AI 交付后「当前」竖线仍钉在来源行，真正该做的去评审不是当前。③**流程线删除线只给打勾的人工事项**：AI 干活/来源等节点完成态只用空心圆+降级色（划掉读作「取消/跳过」）。④**核对待确认篇目有待确认时不标「可选」**，行尾换黄字「待确认 N 篇」（模板口径本就是「没有待确认可跳过」）。⑤**精读步「AI 干活」行下给进度**（notes/index.json：reviewed 才算写完，全文/仅摘要分计，进行中 20 秒重读+窗口回前台重读；`src/notes-progress.ts`）——精读分批跑几十分钟，流程线原先看不出读到哪。⑥项目对话页：CLI 在跑的标绿点，步骤工作区里的对话标步骤名（编程标工作树名）。⑦文献雷达：巡检全停用时卡头标「已暂停」；筛选后小字由重复的「共 N 篇」改「筛掉 N 篇 / 另有 N 篇未显示」。⑧文件页行悬停图标改为行内排在行尾、顶替修改时间（`--color-hover` 半透明，旧浮层压在时间上透字）；类型徽标定宽槽，文件名对齐同一列。⑨目标详情历程每版/每条意见带时间。⑩对话注入面板去掉口语「都随便」。未做 Mesa Dev 实机界面验收（交用户按清单核对）。 |
| 2026-10-17 | **项目页走查二批（用户：「两个建议都做」+「综述项目雷达怎么没了」）**。①**步进器圆下加状态小字**（修订 v3.46「状态文字只进悬浮」）：第三条同列网格，进行中/等你确认/等你查看/待评审/有冲突/已完成/已归档，待开始与检查中不写、全不写时不占行；文案色单一出处 `src/stepper-status.ts`。②**精读步挂可选人工事项「抽查 3 篇笔记」**（综述/科研论文/毕业论文三套模板；after+optional+manual，不挡评审、不触发收尾软门），行下就地列三篇候选（全文/仅摘要各一+尾部补，确定性），点开在运行页预览；测试项目档案卡已同步加上（干跑副本验证 TOML 结构后落盘），综述流程测试精读步已完成未加。③**雷达「没了」根因是数据丢失**：订阅弹层「编辑源文件」把弹层 `initial` 整表写回，从巡检行打开时 initial 恒为空——一点就把关键词清光（综述流程测试 `.ccode/watch/<id>/watchlist.md` 10-17 14:59 被写成只剩注释）；关键词清空后雷达卡又整块收成一行「还没订阅读」，攒下的命中全被藏掉。修：新增 `ensure_watch_subscriptions_file`（不存在才建，存在不动）取代写回；关键词为空但有命中时整卡照常显示并加黄字提示行；用户的两条关键词（镁硫电池、球磨法）按当日巡检隔离树里的副本恢复。 |
| 2026-10-17 | **「N 处改动未存入历史」不再催 Mesa 自己的档案（用户截图：只列 project.toml）**。该提醒本义是「你改的文件下一步 AI 看不到」，但 `.ccode/`（台账除外）与 `.gitignore` 是 Mesa 自有档案，开工前已由 `commit_project_bootstrap` 自动提交——提醒它们等于让人提交一份自己没碰过的文件；且主仓脏会挡评审合并（ready_to_merge 要求 !main_dirty），设置页改规则、选文献来源都会写档案卡，人得先去提交面板处理。改：项目页提醒与开工弹层改用 `userWorkDirtyFiles`（剔档案路径）；评审打开时主仓脏先调 `commit_project_bootstrap`（同提交信息「Mesa: 项目档案卡与 gitignore 自动提交」，每次打开每主仓一次），剩下的才交提交面板（面板仍用 `userDirtyFiles`）。不改成「写档案卡即提交」：一次设置点击一个提交是历史噪声。本次触发源是二批给测试项目档案卡加「抽查 3 篇笔记」时直接改了被 git 跟踪的 project.toml。 |
| 2026-10-19 | **Windows 去原生标题栏（用户：比 Mac 多一行框，三个系统按钮应放命令面板右边）**。`lib.rs` setup 里 `#[cfg(windows)] set_decorations(false)`（不进 tauri.conf：`titleBarStyle` 只在 macOS 生效，且 dev 配置覆盖会整体替换 windows 数组）；前端标题栏 Windows 也走 `data-tauri-drag-region`，自绘 `WindowControls` 紧贴命令面板/待处理右侧（不放进会淡出的右组）；`ReaderOverlay` 顶栏盖住标题栏，同样挂一份；capability 补 `allow-minimize` / `allow-toggle-maximize`。代价：失去 Win11 最大化按钮的贴靠布局悬浮菜单（Win+方向键仍可用）。**Windows 字体发虚排查定论**（同日用户两轮并排对比，不再重复试）：透明窗口（Mica）下 WebView2 根层一律灰度抗锯齿；铺不透明 body、`--enable-lcd-text` / `--disable-font-subpixel-positioning`（WebView2 经环境变量追加，渲染进程不收）、`-webkit-text-stroke` 加粗均无效。曾用「页面容器 `will-change: opacity` 独立合成为不透明层 + 主区禁 `backdrop-filter`」拿到 ClearType，**用户实看彩边像马赛克，当日撤回**；且 `PrintWindow` 无损抓 Claude 客户端证实其正文同样是灰度抗锯齿——它看着清楚靠白字压近黑底的高对比，不靠渲染方式。**Windows 保持灰度渲染，清晰度只从文字对比度/字重上补**（同日已落：Windows 下深浅 14 套主题 l3/l4 再加深一档，细则 design-system「文字梯队」），不要再走 ClearType 合成层路线（另有层叠上下文压住页内弹层、`transform` 会成为 fixed 定位基准等副作用）。截图对比用 `PrintWindow` 抓窗口自身 PNG，别用 webp（有损压缩抹淡彩边、导致误判）；Windows 注册表缩放与实际不一致，以渲染进程 `--device-scale-factor` 为准（本机 1.5）。 |
| 2026-10-19 | **依赖一键安装 Windows 实测三处修复 + 选择器死循环**。①Windows 的 TeX：winget 源里没有 Tectonic（`winget search tectonic` 无结果，原 `TectonicTypesetting.Tectonic` 一装即「找不到程序包」），改 `quarto install tinytex --no-prompt --update-path`（Quarto 官方推荐、渲染时自动补宏包；须先装 Quarto），Windows 候选目录补 `%APPDATA%`/`%ProgramData%` `TinyTeXinwindows|win32`；macOS 仍 brew tectonic 不变。②Python：Windows 未装 Python 时 PATH 上的 python 是应用商店占位程序（AppInstallerPythonRedirector，跑起来无输出、错误码退出），找 Python 改为「PATH 与候选目录的全部同名程序逐个试跑 `import sys`」（`agents::resolve_binary_all`；macOS CLT 未装时跳过 `/usr/bin/python3` 不试跑，免弹系统窗）。**同日用户拍板「一键补齐」（Windows + Mac）**：缺 Python 时 DTO 带 `prereq: "python"`，按钮照给，先代装 Python（Windows `winget install Python.Python.3.13 --scope user --custom PrependPath=1`，不弹 UAC、排在应用商店占位前；macOS `brew install python`；无渠道给 python.org 出口），再一条 pip 把 PyMuPDF + Pillow 一起装（两行按钮前后端都互斥）；PEP 668 重试改带 `--user --break-system-packages`（旧的只加 `--user` 必然再失败）；Windows 候选目录补 `%LOCALAPPDATA%\Programs\Python\Python3xx` / `%ProgramFiles%\Python3xx`（新版本优先），装完不重启就能找到；PyMuPDF 探测优先 `import pymupdf`、旧版退 `fitz`，版本取末行（新版 `fitz` 导入先打弃用警告，曾被当成版本号）；设置页两行加白话用途（综述拼图：从 PDF 里裁图 / 把图排成一版）。本机实测：点一次装好 Python 3.13 + PyMuPDF 1.28.2 + Pillow 13.0.0，约 2 分钟。 **同日追加「用到时再装」的 Git / Node.js 收口**：①共用 `GitInstallOffer`（dep-install.tsx）——错误为「找不到 git 可执行文件」时就地一键安装，用在改动面板、科研步骤「历史」浮层、开步失败的项目页报错条（装好后前两者自动重读，开工提示再点一次）；Mac 无 brew 走 xcode 时只提示「已打开系统安装窗口」不报装好。②连接页缺 Node.js：记住要装的 Agent，Node 装好后清报错并自动接着弹该 Agent 的安装确认。③winget 装 Node.js 钉 `--scope machine`（其用户范围包是绿色解压版、没有 npm.cmd，winget 偏好用户范围时会被选中）；winget 系统级安装前先提示 UAC 要点「是」。④安装类子进程 PATH 前插程序所在目录（刚装的 Node 不在已运行 Mesa 的 PATH 上，npm postinstall 里的 `node` 会找不到）。⑤安装命令报错但程序已就位（winget「已安装/无可用升级」）按装好处理。⑥Windows 候选目录补 `%LOCALAPPDATA%\Programs\Git\cmd`。**未实测**：本机已装 Git / Node.js，拆掉会断开发环境，全新安装需在干净 Windows 与 Mac 上点验。 **同日 Windows 排查修复 python3**：`endnote.rs` / `research_quality.rs` / `zotero.rs` 原先先找 `python3`，Windows 上必中应用商店占位（python.org 只装 python.exe），EndNote 导出、Zotero 导出、复现检查装了 Python 照样失败（cargo test 4 项实证）；三处改走 `dep_check::usable_python()`（PATH 未刷新也靠候选目录找到）。技能 blender-research / endnote-bridge / zotero-sync / review-figures 标题下注明「Windows 上改用 python」，review-figures 的 `python` 统一为 `python3`（Mac 常无 `python`）；正文字体指令（manuscript-font.ts）同注。 **同日 Windows 全量排查修复（用户「全部修」，四组并行）**：①自绘标题栏回归——z-30 全屏页（流水线编辑器 / 历史 / 沉浸编辑）右上按钮压在窗口按钮下、z≥40 遮罩挡住窗口按钮，Windows 上一律从标题栏下沿起铺（沉浸阅读 `ccode-covers-titlebar` 豁免）；②WebView2 刷新 / 打印 / 查找 / Alt+←→ / 鼠标侧键与正式版默认右键收口（windows-shell.ts）；③内嵌终端 PowerShell `-ExecutionPolicy Bypass`，复制命令写 .exe/.cmd 绝对路径；④精确注意力 hooks 改 `.ps1 -File`，启动自动迁移旧写法；⑤人工事项勾选、交接摘要、产物清单的 `\?\` 前缀；⑥终端开在工作树里时拒绝归档 / 删除（Windows 删不掉会删一半）；⑦写配置有限重试、git longpaths、删除保护补 Windows 目录（AppData 整体保护但放行 %TEMP% 子路径）；⑧编码：卸载按退出码判、诊断 PowerShell 切 UTF-8、Python 子进程 UTF-8、clip.exe UTF-16；⑨MCP 的 npx.cmd 解析、外部 cmd 拉起引号与 `%`、配置 BOM；⑩端口监控 /T /F + IPv6、更新超时杀进程树、winget show 参数与超时、更新渠道识别、EndNote 启动不等待；⑪终端中文标点重复、Ctrl+C 复制后清选区、写 shell 用 `\r`、Win10 无 Mica 回实心底、收件箱重复、Finder/⌘ 文案、字体安装按钮；⑫「用系统应用打开」补 opener 打开路径权限（全平台）、`CLAUDE_CONFIG_DIR` 下技能目录（全平台）。验证：cargo test 1473 / npm test 1738 全过、生产构建通过；**界面点验未做**（实施时 Windows 锁屏）。规则沉淀见 conventions/environment.md「Windows 硬化规则」。PTY 命令失败且零输出时回报退出码。③安装日志刷屏：`
` 改为拼接后再展开（`strip_ansi_keep_cr` + `collapse_cr`；`CSI G` 回第 1 列视同 `
`），前端 `stream-text.ts` 同口径，依赖安装 / CLI 更新 / 字体安装三处日志共用。④zustand 5 选择器 `?? []` 每次新数组，`hiddenProfiles` 为 null 时项目页三组件一挂载就 Maximum update depth exceeded、应用起不来（跨平台潜伏 bug）：改共用 `selectHiddenProfiles` 回落模块常量，`tests/store-selector-lint` 钉住选择器里不写新建对象的缺省值。 |
| 2026-10-18 | **编程页分支地图（用户截图：要清楚体现复杂的分支关系和状态、保持美观；领先落后进度条不美观）**。规则：①领先/落后只相对基准算 → 工作树与本地分支合成一棵以基准为根的树（`arrangeBranchMap`），节点形状表位置（基准环+芯 / 已检出实心 / 未检出空心）、颜色表活动（空闲 / Agent 在跑 / 冲突），圆角肘线挂主干；②**撤掉双向进度条**（取代 2026-09-07 `codingDivergenceBar`），改写「比 <基准> 领先 N · 落后 M 个提交」（GitHub 中文口径），只有落后数着 warn 色；③其余 git 事实语义色只给图标、正文中性、不铺胶囊底（整行琥珀色让什么都不突出）；④「本地分支」区并入地图：已检出分支只出现一次，未检出收末尾折叠头（≤3 默认展开），「合并进 <基准>」随工作树卡 ⋯；⑤身份段不再重复「基准 X」，孤立的「为 X 建工作树」与「主仓不在基准」芯片收进地图根行。细则 design-system.md / coding-git.md §4。 |
| 2026-10-18 | **工作副本家目录可自定义（用户：Windows 缓存越用越多撑满 C 盘；「只做工作副本根目录」）**。设置 → 数据与存储 →「工作副本位置」选目录 `B`，此后新建的编程工作树 / 科研工作副本 / 定时隔离树落 `B/ccode/{worktrees,workspaces,watch-worktrees}`。**保留 `ccode` 这一层**：`runs.rs` / `run-model.ts` 靠路径片段 `/ccode/workspaces/` 等推断任务类型，不能因挪位置失灵。**只管新建、不自动搬**：已有树的路径在库里，原地照常用（git 工作树带内部路径引用，悄悄搬会坏）；换位置后旧位置仍在「本机占用」里单列「旧位置」让人看见 C 盘还剩什么，走项目页归档/删除释放。**红线**：①所有「在哪新建」走 `ccode_home::current()`，所有「是不是 Mesa 自己的路径」类判定（会话归并编程树、watch 会话兜底标 internal、recent_repos 排除、卸载、定时任务删除时清隔离树）走 `all_roots()/all_sub()`（当前根 + 曾用根 + 默认根），漏一处就会让旧位置的树被当成普通项目或清不掉；②自定义位置不可用（盘没挂上）时**不悄悄回落 C 盘**，建目录处报错，免得两处各放一半；③只经 `set_workspace_root` 写（校验：绝对路径、非盘根、不落进 `~/ccode` 或配置目录、可写探测），`update_settings` 的 merge 不搬运这两个字段；④`workspace_root_history` 记曾用基目录（封顶 8），换位置/恢复默认时旧值入名单、新值出名单。**不动**：Mesa 数据（`%APPDATA%\ccode`，app.db/密钥/锁都在里面，56 处直读平台配置目录，改整体位置风险大）、`scratch`（快速开聊历史按 `~/ccode/scratch` 列）、`reproductions`（复现输出受「须在受管目录内」校验）、`%LOCALAPPDATA%\ccode\task-runs`（普通目标副本，有自己的清理入口）、各家 CLI 自己的会话目录。 |
| 2026-10-17 | **开工确认弹层重排 + 上游未保存提醒（用户截图「开工卡片的 UI 优化一下」）**。截图暴露三类问题：①**流程**——检索步待评审时开精读，「已有材料」只列项目里的旧清单（included.md 6 篇、included.json 还没有），新清单 191 篇还在检索工作区，弹层不点破，人会读着旧清单开工；②**同一事实说两遍**——「所选 Agent 的技能与工具」整块只说 lit-notes 已启用，下面「技能」又列一遍；③**版式**——标签各占一行、间距各异，「已有材料」芯片因全站 `button { font: inherit }` 吞掉 text-micro 比「本步产物」大一号，弹层容器的 title 悬浮「工作区 lit-notes」压在任务书正文上。改：上游未保存软门（`unsavedUpstreamSteps`，必读输入与前面进行中/待评审/有冲突步骤的预期产物重叠即报，置顶 + 去评审/去处理冲突，与收尾软门共用二击「仍要开工」，不阻断，守 R6）；技能预检就绪时收成一行小字；标签列版式 读入→产出→执行→思考档→技能→权限→任务书（「已有材料/本步产物」改名「读入/产出」并按先读后写排序）；工作区名移到标题行。用临时 harness + 17575 Vite + headless Chrome 截真组件核过两态（上游未保存 / 技能缺口）。全站按钮字号被吞的问题未在本批处理（另起任务）。 |
| 2026-10-17 | **项目设置抽屉收口 + 对话注入补完（用户截图：「项目设置这块 UI，对话注入功能是否完善」）**。注入功能核对：四个直接开聊入口（＋新对话 / 问 AI 走 beginAskAi，编程页「进入」enterTree，巡检开聊 ScheduleSection→beginAskAi）都按三态取包，目标包不受影响——口径成立。补三处缺口：①**选了自定义却等于没选**——切到自定义时模板为空就直接填默认版式并保存（空模板 fail-open 回自动的规则不变，只在人清空时出现）；「填入默认模板」改为「恢复默认模板」，覆盖非默认内容前确认；②**预览不是所见即所得**——预览原先读盘上已保存的配置，改模板要先失焦保存才看得到；`loadProjectContextPack` 加 `sessionOverride`（只管 session 包），预览按面板当前档位/草稿 400ms 防抖重渲；③保存合并的「最后一次入队」原是每次渲染重置的普通 let，跨渲染两次保存会都落盘、可能旧盖新——改 ref。界面：占位符 11 个大按钮改成「插入」后一排小标签（显示名字、悬停说明）；↻ 移到预览标题行；说明句缩成一行小字。验收记录由三行一条（技能名 lit-watch、版本短号、与类型重复的系统备注「定时巡检采纳」）改一条一行「对象 · 发生了什么 · N 个文件 + 时间」（`acceptanceEntryRow`：lit-watch→文献雷达、版本与文件清单进悬浮、系统备注不重复）。字号：基本 / 研究流程 / 文献与数据 / 注入 / 验收各容器定 text-xs（全站 button 吞 text-* 的问题另起任务）；「文献与数据」折叠标记去掉方框与其余分区统一。临时 harness 截真组件核过自动/自定义两态。 |
| 2026-10-17 | **对话注入「自定义」改分段编辑（用户：编辑方式不好用，贴了满是 `{{占位符}}` 与空行的模板原文）**。原形态是一整块模板文本框：增删一段要记占位符名字、数空行，看不出每段会带进去什么，排顺序只能剪切粘贴。改为有序清单（`SessionTemplateEditor` + 纯逻辑 `session-template-blocks.ts`）：独占一段的内容占位符（文件地图/课题主题/工作环境/项目规则/人的决定/技能纪律/长期知识/已验收）一行一个，显示本项目此刻的内容摘要（`sessionTemplateValues` 与渲染同一出处，空段明说「开对话时省略」），悬停 ↑↓×，去掉的在下方「加回」、按标准顺序插回原位；其余段是可直接改字的文字块，聚焦时可插入行内名字（项目名/工作方式/项目目录）。**存储格式不变**（盘上仍是同一份模板文本，后端/渲染/旧档案零改动），拆了拼回与原文等价（测试钉住默认模板往返一致、夹在文字里的占位符/重复段/未知名字按文字保留不丢字）。逐字控制版式仍可「编辑源文本」切回原文框。结构变化即存，文字失焦存。 |
| 2026-10-17 | **对话注入「自定义」定为「勾选 + 补充一段话」（用户三轮：原文模板、可排序段落清单都「不方便」，三选一拍板，取代上一条的分段清单）**。日常要的只是「这段带不带」和「再交代几句」，排顺序、记占位符名字都是负担。形态：9 枚开关标签（项目基本信息 + 八个内容段，悬停看本项目此刻内容，勾着为空标「（空）」）+「我的补充」文本框（放说明末尾）；顺序固定为标准顺序；标签即存、补充失焦存。存储格式仍不变（同一份模板文本：基本信息段 → 勾中内容段 → 补充），`parseSimpleTemplate` 认不出的手工版式（顺序调过、文字夹在中间）明说「用勾选改不了」并给「编辑源文本 / 改用勾选（只丢顺序不丢字）」。调顺序、逐字控制只走「编辑源文本」。分段清单编辑器同批删除，不留第二套。 |
| 2026-10-19 | **聊天层播放本机音频（用户：读音能不能在聊天里直接播；「这是不是聊天层的优势，终端不能放」）**。回复里提到本机音频（mp3/wav/m4a/aac/aiff/flac/ogg，相对 / 绝对 / `~/` 都认，网址不认）就在正文下给播放条；音频不再出「打开文件」小标签。**口径**：①字节只经 `read_audio_bytes`（与图片同一套 `read_whitelisted_sync` 白名单、20MB、文件头校验，扩展名对内容不对的拒绝），前端拼 Blob 交 `<audio>`；②CSP 生产与开发同加 `media-src 'self' blob:`，**不放 data: / https:**——会话内容按不可信处理，远程音频与 data URL 都不开；③`![x](a.aiff)` 这种把音频写成图片的不进读图通道，留文字；④Mac 上 `say -o` 的 AIFC 经真实 WKWebView 实测可放；Windows 的 WebView2 放不了 aiff，播放条如实提示，不另转码。AI 只用 `say` 直接朗读时没有文件，聊天层无从播放（说明书写明请 AI 存成文件）。 |
| 2026-10-19 | **Codex 终端启动 warning 收口（用户：终端显示 3 个 warning）**。本机 0.163 PTY 实录 F2 逐条：①`disable_response_storage` 是用户 `~/.codex/config.toml` 里的旧键（cc-switch 模板写入，Mesa 不写）；②`service_tier auto not advertised`——Mesa 的 `-c service_tier="auto"`（v3.188 防 priority 进中转）；③`Running without the shared background server`——Mesa 用 -c 注入就只能内嵌运行。0.163 起 CLI 自己丢掉没声明的档位（实测：配置 priority 时网关收不到 service_tier），②改为只给旧版 / 查不到版本时塞；③交互式启动显式加 `--no-daemon`（`resume`/`fork` 也认，`exec` 不认，所以只加在 `prepare_launch` 不进 `launch_plan`）。版本门槛 = 实测过的 0.163，旧版不认 `--no-daemon`，带了起不来。①不替用户改 CLI 配置（只读口径），说明来源由用户决定删不删。MCP 两条（Consensus 密钥、Undermind 登录）是用户环境，不在此列。 |
| 2026-10-20 | **用户文档术语统一（用户：按术语审查建议优化教程与说明书）**。说明书 §14.1 改为「常用词对照」，作为 tutorial.md / user-guide.md 共用的术语表：同一概念只用一个词（项目＝通用、课题＝科研叙述、项目文件夹＝讲路径；工作副本＝AI 处理成果的独立空间，工作树只用于编程；审核成果→保存到项目，「合并」只用于 Git 机制；运行＝一次执行过程、对话＝交流内容、历史会话＝已保存记录；Agent / 模型 / 网关 / 连接分开说）。**界面原文不在文档里单方面改名**：去评审、保存进项目、逐条裁决、主仓、任务书等仍以粗体原样写出，首次出现用括号白话解释；要改按钮名须先改界面再同步两份文档。「任务书」保留（高校常用词，界面 26 处在用），文档不另造「任务说明」。**同日界面改名三处**（用户「你觉得需要改吗」→ 同意推荐）：开工确认弹层勾选项「开工接驳」→「一并带上未保存的清单与笔记」，评审横幅「沉淀到下一步」→「带到下一步」，想法卡「◈ 沉淀进任务书」→「◈ 写入任务书」；内部代码名、接驳提交的 git 提交信息与 TASK.md 里「评审沉淀」小节标题（step-decisions 解析标记）不改。叙述性口语与内部黑话（课题是家、成稿走副本、密钥不出门、拍板、随口问一句、总账、闭环、留痕等）退出用户文档。 |
| 2026-10-21 | **回放往上翻自动加载更早的（用户：对话列表看对话、聊天层都要一直点「加载更早」）**。两处一起改：后端一页从至少 6 条提到 40 条（工具调用也算条数，6 条往往不到一轮），凑不够时窗口 192KB 起逐次翻倍、单步封顶 1.5MB、单次请求最多扫约 7.5MB；前端对话页、项目「对话」、聊天层共用 `useAutoLoadOlder`，滚到离顶 360px 内或在顶部向上滚轮即拉下一页，不满一屏自动补页，只认用户滚动、不在挂载时按 scrollTop 判断（首屏先在顶部渲染，会被误判成翻到顶一路拉完）。同日用户反馈「按钮还在，滑的时候闪」：顶部按钮去掉；前插后的位置恢复从 rAF 挪到 layout effect（绘制前），不再先画一帧跳位。随后用户要「无缝衔接」：加载提示行也去掉、顶部不留占位，预取提前到离顶一屏半（下限 360px），滑到顶之前更早的内容已经接上。再反馈「一瞬间的顿挫感」：滑动途中前插要同步改 scrollTop，WebKit 里打断惯性外加整列重排；改为预取提前到三屏、拉回来先攒着，手停（140ms 无滚动事件）才接上去，离顶不到半屏才不等。再反馈「已工作」收起行在加载更多时时长、命令数会变：分页按字节切，开头常是半轮（提问在更早一页），所以还有更早一页时先不显示开头的半轮（`firstCompleteTurnIndex`），加载到它的提问再一起出来；分页本身不改。项目「对话」原先前插后不保阅读位置，同批补上；聊天层的位置补偿改成只在原首条往后挪时生效（等旧页途中最新窗刷新会把补偿用错）。 |
| 2026-10-22 | **学校账号「已登录」改为人标记（用户：登录过后应该显示已登录）**。默认通道在系统浏览器里登录，Mesa 读不到那边的会话，原先只有内嵌窗会话或前缀才显示「已登录」，走浏览器的人永远看到「登录学校账号」。付费墙行「登录学校账号」改为直接调起浏览器（与设置页同一地址口径 `instLoginOpenUrl`），之后出「登录好了」；点了记本机时间，付费墙行与设置页同步显示「已登录」+「重新登录」，7 天后按钮回来。标记只管显示，不让无头取全文当机构通道可用。前缀/换入口改从旁边「校外访问」进设置页。同批：待确认清单逐篇拍板的行原地留着改显结果（抽走会让下面的篇目上窜、连点点错篇），清单区强调色收到一处。 |
| 2026-10-22 | **待确认清完后清单照留 + 浏览器保存的 PDF 过窗也收（用户：勾上后仍能移出要提醒；PDF 是在浏览器里点保存、收不到）**。「核对待确认篇目」自动勾上后不再把文献清单收走，说明改为提醒移出的后果。下载收货：实测 ACS 全文在 Edge 阅读器里打开、几分钟后点保存，文件名 cs2c00851.pdf，过了 90 秒窗只剩「下载晚了」横幅。改为登记 30 分钟有效期内认确凿凭据（文件名 DOI / MDPI 编号 / 长标题、PDF 开头 XMP 里的完整 DOI），只凭「只开了一篇」的兜底仍限 90 秒；监听目录加 Chromium 另存为目录 `savefile.default_directory`。本机项目里 6 份已下全文和这篇 ACS 开头都带 DOI（Nature、Springer、Wiley、ACS；Elsevier 未实测）。同日追加两处：①拖进清单 / 清单「已存」也按 PDF 里的 DOI 认（ACS 的 /Title 是插图名）；②Elsevier 实测（main.pdf）元数据在文件**末尾**、DOI 带转义括号，DOI 读取改为开头 256KB + 结尾 512KB 并认括号；同一实测暴露收货监听真 bug——Edge 另存为先建空文件、4.5 秒后才写完，首个事件读到空文件返回后，后续写入事件全落进 5 秒去重被丢，窗内的下载也收不到；没写完时撤掉去重记录。③同日第三轮（用户：MXene 也没收，能不能监听浏览器的下载）：该篇点官网 17 秒后落进下载夹、窗内只此一篇，却连登记都没被消费——监听线程没在处理事件（日志在内存里，原因没能坐实）。补三层：读 Chromium 系 History 库的下载记录（另存到任何文件夹都收；只在有登记时、副本只读即删，口径进 safety.md）、单文件 panic 隔离、监听心跳停 60 秒即重起。同轮发现 ACS 全文把参考文献 DOI 明文放在链接注释里，DOI 只认元数据字段后的本篇 DOI，否则会把引用了清单别篇的论文认错；9 份实测全文都只认出本篇。改后在 Mesa Dev 实测：复制 MXene 全文进下载夹，12 秒内按 DOI 收进 papers/ 并改成标题名、登记消费。浏览器下载记录这条尚未经真实下载验收。 |
| 2026-10-22 | **评审页逐个勾掉非 Git 产物（用户拍板「可以，加上」）**。起因：Agent 把 included.json 备份、JabRef 缩写表放进 artifacts/，原先只能整批带回项目。新状态 `skipped`：改这次冻结的 review.json（保存进项目按它走、不进验收记录），并按 SHA-256 记进工作区勾掉记录，刷新评审照样勾掉，文件变了自动回到带回。归档守卫对人勾掉且仍是那一版的放行——这是对「有未接收产物不得归档」的唯一放宽，前提是人明确不要。用户追加「流程必要的不能取消」：这一步的预期产物与 papers/ 文献资料锁定带回（界面标「流程要用」，勾掉命令、重冻、合并核对三处后端同拦，按当前档案现算）。同批评审页压缩：统计行单行、意见框默认收起、新增文件不铺绿、产物说明进 ⓘ。 |
| 2026-10-22 | **档案卡自动提交每次失败（用户：刚开工就提示档案卡存档失败）**。`commit_bootstrap_at` 的 `git add` 带验收台账的 `:(exclude)`，而新模板 .gitignore 已忽略这些台账：exclude 点名一个存在且被忽略的文件时，git 整条报「paths are ignored」退出 1。开工前与打开评审时两处调用都失败——开工弹「档案卡自动提交失败」，评审页因 `.ccode/drafts/*.md` 一直没提交而挂着「主文件夹里还有没保存的改动」（该项目主仓唯一的脏文件就是它）。改为先 `git check-ignore`，只对没被忽略的台账写 exclude；老项目没忽略的照旧挡住。已在该项目上干跑新命令通过。 |
| 2026-10-26 | **会话自动起名收口（用户：看起名逻辑要不要优化，五条全修，开工类用项目名 / 步骤名 / TASK.md 标题当背景）**。实库 1623 段对话查出：重开旧对话时前端两个标志是标签级的，一读到历史就触发 early + final 两次，early 按首条覆盖原有好标题；final 在第一条回复出现时就触发，材料与 early 相同、白多一次；后端先问 AI、写入时才发现是手改标题，前端把 None 当失败再重试两次（手改 / 旧标题 514 段，重开一次最多白调 6 次）；去重参照取整库最老 40 条；流水线开工语起出 47 条「按简报做到完成标准」「任务书定稿·4」。定案：①`session_meta.title_basis` 记材料指纹（原话摘取 + 背景，sha256 前 16 位），同样材料不再问；指纹之前的合格老标题只补记指纹（Adopt），有背景的开工类老标题重起一回（干跑 18 段）；②读对话前先判手改与「临时标题只给无标题新对话」，返回 None = 不用起、前端不重试，Err = 问了 AI 没合格标题才重试；③步骤 / 工作区会话附背景（项目名：注册名 → `~/ccode/workspaces/<项目>`（worktrees 同构）目录 → 末级目录名；步骤名；TASK.md 一级标题与「课题主题」首行），提示词说明开工语太泛时按背景写，普通对话不附背景、项目说明照旧不进起名；④去重参照改为字词相近的优先、最近的补满（`pick_reference_titles`）；⑤中途校正改按用户第 3、第 8 句（`autoTitleMilestone`）+ 退出收尾。补名批同时修了「保留原标题的没进占用表」。真实库上跑过一段：「1009\|功能\|简报任务执行到完成标准·2」→「1009\|研究\|HER硼化物文献检索筛选与MCP工具盘点」，再跑与 early 均跳过 |
| 2026-10-26 | **文件类型图标改线条（用户截图问「这些图标有什么更好的展示」，看过四种对比图后拍板 A）**。原彩色字块（PDF / W / M↓ / RIS 铺 15% 底）每行一块底色抢过文件名，且与文件夹的 Lucide 线条图标不是一套，字母、符号（{} <> ▨ ⚙）、通用图标三种写法混排。定案：`file-icons.ts` 改出图形种类 `FileGlyph` + 固定识别色，`FileTypeMark.tsx` 新增 `FileTypeGlyph` 映射到 Lucide 文件线条图标，项目文件树、改动面板、资源列表、评审 / 收尾 / 任务卡文件行、输入框附件卡与文件选择窗占位全部换用，不再铺底块；行内槽从 28px 收到 14px，与文件夹图标同宽对齐。补音频 / 视频 / 压缩包三类。浅色主题细线条对米白多数不到 3:1（React 青 1.5:1），`.ccode-file-glyph` 用 `color-mix(in oklab, 色 75%, black)` 同色相压暗，最淡一档到 3.2:1；深色主题原色不动。被否：只留彩色字不铺底（字母与符号混排仍乱）、统一灰线条（PDF 与 Word 只差一个小 T，满屏论文时难找） |
| 2026-10-26 | **项目文件页四项（用户问文件页还要加什么，四条全做）**。①类型筛选写字（全部 / 文档 / PDF / 图片 + 数量），不再图标与「PDF」字混排——换线条类型图标后「文档」钮与 PDF 行同形；②`list_dir` 加可选 `withCounts`，文件夹带 `childCount`（同一套隐藏规则，数到 1000 封顶；默认不数，终端文件树等旧调用不受影响），文件页收起的文件夹行尾写数量 / 空 / 999+；③PDF 行阅读状态复用资源列表口径 `litReadState`（有笔记 > 在纳入文献清单 > 在积累清单），新抽 `pdfLitState` 与 `LIT_STATE_LABELS`，三份事实随文件变化 1.5 秒防抖重读；④多选只选文件：⌘（Win / Linux Ctrl）点加减、Shift 点按当前可见顺序连选，正在预览的那份当已点（Finder 口径），右键「选择」作不知快捷键的入口；批量条 问 AI（一段新对话、首份开预览、开场白逐份列路径）/ 加入积累（题名走 `reader_paper_title` 同一查法，找不到用文件名，后端两表去重）/ 移动到…（只问一次）/ 删除（一次确认、逐份进回收站，失败逐个点名）；Esc 先收菜单再取消选择、换筛选与搜索清选择。被否：文件名换「作者 年份 · 标题」（对不上题录时显示乱）、加排序（与「最近」视图重复） |
| 2026-10-26 | **工作台四项（用户截图问「工作台呢」，四条全做）**。①主卡空闲时底栏只剩「在客户端打开」却画分隔线占一整行：挪到「继续工作」左边，底栏只在有运行状态时出；同日用户嫌写字描边钮太大、抢主按钮，收成外开图标 `RowAction`（悬停应用内提示写「在 … 打开」）；②副行原是 `firstOpenStepName` 裸步骤名，与「上次停在」（常是在商量后面一步的任务书）并排读成矛盾：新增 `openStepProgress` / `stepProgressLabel` 写「进行到：X（第 i / n 步）」，全做完「n 步都已完成」，`lastSaidStepTag` 在那段对话的 stepName 与当前步骤不同时标「上次停在 · 步骤」（stepName 来自步骤工作区或「跟 AI 商量一下」认领，实库 34 段有）；③最近对话标题走侧栏 `sidebarChatTitle` 去前缀、完整标题放悬停，`isScratchCwd` 的写「随手聊」；④紧凑行行尾补该项目最后一次对话活动时间（与「上次停在」同一条会话），悬停换「继续 →」——原 `hoverRevealClass` 透明占位会把时间挤离右缘，改为 hidden / group-hover:flex 互换。被否：用量摘要（用量页已有）、最近产物（文件页「最近」已有） |
| 2026-10-26 | **侧栏「项目 N」标签挪到随手聊下面（用户问侧栏可优化点，第一档四条之一）**。原先「项目 N」标签行钉在滚动区外最上面，置顶的对话、其他打开的、随手聊都排在它下面，读成「这些都是项目」，计数又对不上。改为树内顺序：置顶 → 其他打开的 → 随手聊 →「项目 N」（计数只数课题、放大镜与 ＋ 仍在这一行）→ 课题；标签行随树滚动，搜索另有「搜对话」与 ⌘3。细则 design-system「侧栏三层」①。 |
| 2026-10-26 | **侧栏对话标题去掉开头重复的课题名（第一档四条之二）**。流程步骤的对话起名时附项目背景，常写成「测试项目综述大纲任务书问答敲定」，挂在「测试项目」下面前四个字重复、后半截被挤出侧栏。`sidebarChatTitle(full, folderName)` 在课题下去掉开头的课题名（≥2 字、剩 ≥4 字才去，连带分隔符），只改显示、不改存的标题；置顶一节不去。 |
| 2026-10-26 | **侧栏不列空对话 + 随手聊一键归档旧的（第一档四条之三）**。用户截图里随手聊被「未命名对话」「123321」这类试手对话占满。①没起名也没说过话（`tidySessionTitle().unnamed`）的不进课题 / 随手聊列表，对话页照列、开着的照挂、置顶不受影响；②随手聊节头补 ⋯（原只留白）：「在对话页看全部随手聊」+「归档 7 天没动的（N 段）」——连空对话一起，置顶 / 开着 / 外面在跑 / 不知道时间的不动，先确认再逐条 `set_session_meta archived`，可在对话页「已归档」找回。不自动归档：要人点。 |
| 2026-10-26 | **置顶对话行尾写所属课题（第一档四条之四）**。置顶一节跨课题，原先只能悬停才知道一段属于哪个课题。行尾补 micro l4 小字（课题名 / 随手聊，不在任何文件夹里的不写），限宽截断不挤标题，悬停 / 聚焦时让位给 ⋯，悬停提示也加上；课题下的行不写（上面就是课题名）。 |
| 2026-10-27 | **收着的课题压紧（用户：「收起的项目文件夹太高」）**。课题节头本身就是 h-7，高出来的是每节上面固定的 pt-3：一排收着的课题每个占 40px。改为只在自己或上一节展开时留 pt-3，收着的之间只隔 1px（行距同对话行）；`quotaOf` 的固定高度同步改算。 |
| 2026-10-27 | **侧栏对话多选（用户：「侧栏加上多选」）**。⌘（Windows Ctrl）点加减、⇧ 点从起点整段换上、⇧↑↓ 同理，带修饰键只选不开，普通点清掉选择并照旧打开，Esc 清掉。选中行铺淡强调色（`.ccode-rail-picked`，与「正看着」的中性提亮分开）；树底「已选 N 段」条放置顶 / 归档 / ×，选中行右键同一份。批量动作只做置顶与归档（都可撤回）；不做批量删除（删除留在对话页「批量管理」，有回收站与确认链）、不做批量关掉。设置页「固定快捷键」补一行。 |
| 2026-10-27 | **侧栏多选的提示用悬浮气泡（用户：「多选有提示吗」「我需要的提示是那种悬浮气泡」）**。出了四版设计稿（`docs/design-rail-multiselect-tip-mockup.html`），用户选 B + D：一段段归档 / 置顶做到第 2 次时贴下一段提醒能多选，第一次选上一段时教怎么接着选，各只出一次。否决首次悬停即弹（A）、动画大气泡（C），以及先做的菜单「多选」项 / 行悬停文字（不是用户要的形式）。细则 design-system.md 搜「怎么让人发现多选」。 |
| 2026-10-27 | **提醒气泡推广到 ⌃Tab 切回与 ⌘W 关掉，加全局频次上限（用户：「先做 1 和 2，照多选气泡的做法，加上全局频次上限」）**。盘点只靠快捷键 / 双击 / 拖动的功能后，按「能看出在绕远路」筛出四处：来回点两段（⌃Tab）、用鼠标关对话（⌘W）、点「编辑」进 Markdown 编辑（双击段落）、开聊前用菜单换权限（⇧Tab）；先做前两处，后两处待定。不加的：选中文字后自己冒出的按钮（已看得见）、拖宽 / 拖序 / 缩放（指针本身在提示，也看不出绕远路）、拖文件进聊天（「+」不慢）。全局上限：一次打开 Mesa 最多主动出一条，followUp 不占。细则 design-system.md 搜「一次性提醒气泡的通用规矩」。 |
| 2026-10-27 | **侧栏「搜对话」改名「对话管理」（用户：「搜对话这个改个名字吧，就不改弹窗了」）**。这一页不只是搜：筛选、归档、导出、导入、批量管理都在那里，「搜对话」只说了一半。只改入口名（侧栏、悬停、快捷键设置、命令面板 / 灵动岛的入口、上手引导、对话切换器末行），行为不变：点进去照旧光标落在搜索框、图标仍是放大镜；岛上休眠面报页名仍是「对话」。侧栏「项目」行的搜索弹层不并进来（用户定）。 |
| 2026-10-27 | **「对话管理」图标统一（用户：「换成别的图标，命令面板里的那个就行，统一」）**。侧栏入口与对话切换器末行原写死放大镜（`Search`），命令面板与灵动岛用 `NAV_ICONS.sessions`（MessagesSquare）——同一个入口两套图标。统一改用 `NAV_ICONS.sessions`，入口图标只从 navigation-icons 取、不在调用点写死；放大镜只留给真正的搜索框。已知：随手聊节头也是 MessagesSquare。 |
| 2026-10-27 | **随手聊节头换圆气泡（用户：「别和对话管理撞」）**。「对话管理」统一用 MessagesSquare 后，随手聊节头也是它，两处挨着。改用 MessageCircle：输入框项目按钮里的随手聊本来就是它，和「新对话」MessageCirclePlus 同一家；随手聊在各处同一个图标。 |
| 2026-10-29 | **Mesa 里启动的 Codex 关掉它自己的更新提示，CLI 更新统一走连接页（用户报打包版里点 Codex 的更新报 `os error 2`，拍板「只加在启动参数上、不改配置文件，先核实开关存在」）**。原因是 v0.1.0 打包版子进程 PATH 短，Codex 的更新动作 `brew upgrade --cask codex` 找不到 brew（main 上 PATH 已修，见 10-27 两条）；但它本身就不该在 Mesa 里跑：在对话中途更新、跑完 Codex 退出。定案：交互式启动加 `-c check_for_update_on_startup=false`，所有版本、官方与网关都加；聊天层旁路下这个键留给远程 TUI（只给 app-server 关不掉）。本机 0.143 / 0.165 PTY 实测（含 `--remote` 新开与恢复）。被否：写 `config.toml`（CLI 配置只读）。细则 profiles.md 搜「关掉它自己的更新提示」。 |
| 2026-10-29 | **其余 Agent 只关会弹进对话的更新（用户问「其他 agent 的更新呢」，看过九家盘点后拍板「只关会打断对话或弹提示的，后台静默更新的保持原样」）**。盘点（本机安装包源码 / 二进制）：Claude Code、CodeBuddy、Kimi、Grok、Cursor 都在后台自己更新、不打断对话，各有环境变量或隐藏参数能关；Gemini 只有设置文件开关；Qwen 启动 3 秒后查更新，brew 装的在对话里冒「brew upgrade」提示、npm 装的后台更新后要求退出重启。定案只关 Qwen：交互启动注入 `QWEN_CODE_SKIP_UPDATE_CHECK_ONCE=true`（0.26.1 PTY 实测有效；内部开关名，升级适配时核对）。被否：全关（只在 Mesa 里用 CLI 的人从此收不到更新，Mesa 又不主动提醒）。细则 profiles.md 搜「只关会弹进对话的更新」。 |

### 从 AGENTS.md 迁入的拍板记录（2026-09-06 ~ 09-08，2026-09-22 归档）

- **项目页视图（2026-09-06；2026-09-10 加「对话」页）**：项目页顶栏是当前项目身份（名称、工作方式、课题主题、路径），添加项目在左侧列表 +。已注册项目页签顺序为「对话 → 科研任务 / 工作任务 / 编程任务 → 定时任务 → 文件 → Agents」。**对话**只看当前项目的记录（默认铺开列表，点一条才回放；展开后列表不显示 Agent 标签，关闭在右上角，方向键换会话；思考/工具调用默认折成一条过程；可继续/归档、＋新对话），不是侧栏那份全局历史；打开项目默认仍进任务页。＋新对话注入**会话包**（项目是谁、顶层有什么、规则、跟这次说的做），不把目标说明、技能名单、「尚未完成」或「验收后才进项目」塞进对话；勾「验收后写入」才改走目标包。任务页是该工作方式的主面（有流程科研=步骤/工作区，无流程科研=目标，办公=人声明任务，编程=工作树），**不再放右侧对话栏**。文献雷达和定时任务在「定时任务」页签。规则和验收记录收进顶栏 ⋯「项目设置」抽屉。文献/笔记/数据/图像只在「文件」页，任务页不预留空块。文件页：点文件才弹出右侧预览；预览有上下切换，窗口预览时方向键也换文件；顶栏类型图标（空类型不占位）+ 搜索 + 刷新；行悬停图标（问 AI / 沉浸阅读 / 显示，不挤文件名）——沉浸阅读给 PDF 与 `.md` 笔记（md 走 `reader_for_note` 配对 PDF，无配对就报错不硬进），目录树行与搜索/筛选平铺行都有，预览工具条同入口；可切窗口预览。规则面板无说明句。**有研究步骤的科研不展示技能和「写回时跳过」**（技能以步骤挂载为准；写回时跳过是目标验收不覆盖的路径）。无流程科研 / 办公才用技能 + 目标点名，以及写回时跳过；编程用技能、不展示写回时跳过。办公文档筛选与文件页同一套图标。本项目对话未命名显示「对话」。有进行中/待验收目标时雷达默认收起。Agents 页是这个项目的 Agent 名册（点配置名换该项目绑定，下拉列出这条连接的每一个模型，点一个只记在本项目；＋新对话 / 跟 AI 商量 / 聊想法 / 开工用这份绑定和模型，未另选则用名单第一个；本项目继续该家会话也用这份绑定、正在负责哪些目标），点目标回任务页；不是连接页的模型配置表单。加减模型仍去连接页。项目内新会话不沿用上次终端连接。继续会话启动栏必须显示该绑定，不能因 Codex 渠道兼容池静默换回上次的网关；渠道不同时预填绑定、不自动启动，确认后点运行。没有目标时不逐家重复空状态。不自动分派，密钥仍在连接页。编程工作树 ⋯ 可事后分组。侧栏「对话」仍是跨项目全局历史；定时任务在项目「定时任务」页签创建，后台不进正在进行、不进本项目对话。**侧栏没有定时任务页**（2026-09-13 用户移除）：侧栏九页 = 工作台/项目/运行/对话/连接/技能/MCP/用量/设置，页切快捷键、启动页选项、导航胶囊、settings.rs KNOWN_PAGES 都按这九页对齐；全局 page id `schedules` 只作旧持久化值的重定向（App.tsx 转到项目定时任务页签），不得再把定时任务加回侧栏或九页清单。
- **绑定与网关命名（2026-09-06）**：Gateway.name 是共享端点/网关名称，Binding.name 是单个 Agent 配置名称，必须分开存储；旧 Binding 缺 name 时展示回退 Gateway.name。修改 profile 名称只更新 Binding.name，不得改共享 Gateway.name 或其他 Binding。相同 Agent + 网关允许不同模型选择，完全相同的模型/协议/附加环境变量仍拒绝重复。
- **模型越强，产品越管环境和验收（2026-09-07）**：不跟 Codex/Claude 比「我也能执行」。闲聊用＋新对话（项目根直接改）；成稿用新建目标（隔离 + 人验收 + 项目记住）。Agent 弱时科研步骤仍可当护栏；Agent 强时把引导撤掉。禁止靠更强编排/自动拆任务来对抗更强模型。
- **有流程科研的决定、复现与验收（2026-09-08）**：硬暂停认决定状态，不认非空文字。状态闭集为批准指定范围／仅允许准备／待补证据／不批准，与说明分开写；旧纯文本不自动批准，不用关键词猜授权。批准绑定当时报告指纹，指纹变了要重确认。复现只认脚本约定（`MESA_REPRODUCE` 或 `reproduce` 子命令），输出必须独立于输入项目，落 `~/ccode/reproductions/`，界面只读本次运行输出。科研验收决定（接受／有条件接受／退回）写 `.ccode/research-acceptance.json`，不替代也不禁止 Git 合并。运行结束、计算检查、人工验收三层状态不得合成一个绿灯。不得把报告里的「通过」自动当成质量通过。
- **目标与验收（2026-09-06；2026-09-10 会话包/目标包拆开）**：无流程科研和工作的「新建目标」写一句话即可，可先记下再开始；默认把整个项目复制进隔离副本，人验收后写回。可选用指定资料或不带入。＋新对话默认直接改项目根；开聊可选「验收后写入」。列表只显示 `user:` 声明目标，按尚未开始 / 进行中 / 待验收 / 已完成分组，时间线是生成→意见→下一版→已接受。验收不满意写意见，同一目标沿用上一版隔离目录再跑。文件页待验收文件打标。**目标** Context Pack 带工作环境、项目规则、保护路径、已验收产出与意见、未完成目标；**会话**只带身份、目录、规则和「按这次说的做」，不把目标当对话任务。验收接受写入 `.ccode/project-status.json`。任务页头部「项目现在」。项目规则可编辑（未改过补工作方式默认条）。**「写回时跳过」和技能只给无流程目标 / 办公**（勾上的路径验收写回不覆盖；技能 = 名单 + 点名）；编程用技能、不展示写回时跳过。有研究流程的科研只用步骤挂载，不设技能名单，也不展示写回时跳过。科研目标验收按文献/笔记/数据/论文分组并可预览；工作目标按文档/表格/幻灯分组并可预览；编程验收仍是工作树改动面板、合进基准、PR，不套目标验收弹层。有流程科研走步骤/工作区。禁止自动拆任务、智能路由、创建时空目录、人设 Agent 槽。普通目标副本清理分两步、各需确认（先工作副本，再历史冻结）；清理后任务与接受记录保留，不能从已删副本续跑。不得删除仍被其他项目或运行引用的目录；中断后待删目录被外部改过则拒绝继续删除。归档不等于清理副本；待验收可归档，未完成接受或未完成清理不得归档，清理未完成也不得恢复。
- **确认框与自动路径（2026-09-06）**：`confirmDialog` 默认焦点在确认钮，Enter 激活当前焦点按钮（焦点在取消则取消）。「设为全局」本机有 cc-switch 时挡路（Codex 另认 live custom/catalog），焦点在取消（`focusCancel`）。快速开聊直达只接受记住的那条 profile，失效退回弹层。Custom Runtime 不是隔离工作树任务；写盘必须离开主仓只约束 pipeline/coding/watch。网关目录按槽刷新。交互 `pty_write`（含选段问 AI）失败必须可见。

## 11. 演进线（2026-08 定稿）

定位从「通用 Agent 控制台」演进为 **AI 科研工作台**：底层仍是十个 Agent CLI（Claude Code / Codex / Gemini / Qwen / OpenCode / Kimi / CodeBuddy / Cursor / Grok Build / Antigravity）的统一控制台，表面是科研流水线（读文献 → 整数据 → 做图 → 写论文）。一句话：**AI 负责干活，Mesa 负责管活，人负责拍板。**

### 11.1 三条纪律

1. **科研语义进模板和数据，不进逻辑**：流水线步骤、任务简报、技能包都是可编辑预设；引擎保持通用，不认识「文献」「论文」这些概念。
2. **验收层是护城河**：每一步成果必须人工评审才合并进入下一步（沿用 §6.10 评审流与全宽评审覆盖层）。
3. **跨厂商中立是生存线**：十个 CLI 平等支持；API 与官方账号双轨并行（§11.4 P1a）。

### 11.2 量化目标

- 任何一步从「想做」到「Agent 在跑」≤ 3 次点击。
- 步骤间产物传递 0 次手动复制路径。

### 11.3 五个核心机制

1. **项目档案卡 `.ccode/project.toml`**：资源清单 + 流水线定义，跟着 git 走；资料只记位置不复制。
2. **流水线 Pipeline**：内置可编辑模板（默认英文综述路径：文献检索与筛选 → 文献精读与笔记 → 综述大纲 → 综述初稿 → 润色与定稿），每步预设工作区名/任务简报/技能/run 脚本/预期产物。
3. **一键开步**：点「开始」= 建工作区 + 启 Agent + 注入简报 + 落成 TASK.md，一次点击；是既有工作区创建与终端启动能力的组合调用，不破坏手动启动栏主流程。
4. **接力包**：跨 Agent 交接——从当前会话生成结构化简报（目标/结论/进展/git 状态）落成文件，新 Agent 带简报启动，记录接力链；明示是**接力不是记忆转移**（v1 结构化模板，AI 摘要可选增强）。
5. **提货单 `artifacts.yaml`**：大产物（数据/图/PDF）不进 git，清单进 git（名称/路径/hash/来源），随合并传给下一步。

### 11.4 阶段表（新 P0–P5）

| 阶段 | 内容 |
|---|---|
| **P0** | 收尾当前批次：全量文档同步 → 走查 → `[skip ci]` 提交 → 可选发版 |
| **P1a ✅** | 官方账号：profile 双类型（API / 官方账号）；终端内跑 CLI 登录命令连接；只读检测 auth 文件显示已连接 + 冲突配置黄色警告；拉起不注入 API env 且 `env_remove` 残留密钥变量；统计页官方账号显示「订阅」不计费；第一批 Claude / Codex / Gemini（随 P1d 注册表落地，v3.17） |
| **P1b ✅** | 流水线骨架（v3.18）：project.toml 读写 + 项目注册；工作区页按项目分组 + 步骤胶囊概览（状态从工作区派生，无双状态机；进度条收敛为「研究流程 d/t」文字；后演进为大圆步进器，v3.46）；一键开步（含 bootstrap 自动提交、TASK.md 进 `.git/info/exclude`）；资源面板登记 + 自动发现；非 git 目录引导 init（默认 .gitignore 含 `*.pdf`）；首启引导为轻量版（模板选择器），演示数据完整版留 backlog；工作区类型驱动默认值（数据类跳端口）未做，留 backlog |
| **P1c ✅** | 供应商预设补齐：claude-code 补 DeepSeek/智谱 Anthropic 兼容端点、codex/qwen/kimi/opencode 补 DeepSeek/智谱等；此后加供应商 = `src/presets.ts` 预设表加一行 |
| **P1d ✅** | 适配器注册表（v3.17）：per-agent 硬编码 match 收敛为 `agent_specs.rs` 中央声明式 AgentSpec 注册表（一个 CLI 一张规格）；会话解析器与 usage 提取器保持每 CLI 一个解析器文件，注册表只做分发入口；加新 CLI = 一张规格表 + 一个解析器文件 + 测试 |
| **P2 ✅** | 文献：PDF 预览（P2a 直接 pdf.js，WKWebView spike 跳过，`read_pdf_bytes` 白名单，v3.14）；选段问 AI（pty_write 注入活跃标签输入框不自动回车）；整理为笔记（P2b，`pdf_owner_project` + `append_workspace_inbox`，v3.19）；文献技能包（lit-search/lit-notes/review-framework/review-writing） |
| **P3 ✅** | 数据 + 接力（v3.15/v3.20）：数据处理模板 + 技能包（data-clean/data-eda）；提货单 artifacts.yaml v1（手动登记 + md5/大小，下一步 TASK.md 自动带提货单段）；图片评审双栏看图；长任务 OS 通知；接力包 + 接力链对话页可回溯 |
| **P4 ✅** | 论文（v3.21）：manuscript 模板（科研论文/毕业论文）+ quarto render 脚本（RX4a 追加 export-docx）+ quarto-render 技能；提货单登记的根外 PDF 产物纳入预览白名单；bib 联动以模板简报引用 references.bib 务实落地 |
| **P5 部分 ✅** | 通用层打磨（v3.21/v3.22）：逐 hunk 验收 ✅（v1 边界=仅未提交）、跨标签聚合视图 ✅、成本按工作区归因 ✅（任务成本）、订阅口径 ✅、历史时间线视图 ✅（first-parent 主线 + 白话翻译）；批量验收、云端会话双源调研留 backlog |

**Backlog（记录不动手）**：SSH 远程执行（数据集在实验室服务器时启动）、~~MCP 配置分发调研~~（✅ 已落地：MCP 页统一清单 + 分发，见 §6.15 / matrix §10）、团队协作 2.0、PDF 批注系统（永远不做）、深度阅读器（✅ 已落地为沉浸阅读区，v3.96）、批量验收、云端会话双源调研、首启引导完整版（示例课题带演示数据 + 示例 PDF）、工作区类型驱动默认值（数据类跳端口）。

#### 历史设计记录：定时任务与研究流程的结合（已落地部分闭环，2026-08-18）

**先定一条边界：不给每个步骤配定时任务。** 研究步骤绝大多数是一次性的（检索一次、精读一次、写一次），逐步挂调度属过早抽象，与 v3.75「不做独立任务中心页——任务必绑项目，全局页是过早抽象」同源（方向相反的同一类错误）。定时任务的正确形态是**跨步骤的后台哨兵**。

真正的缺口是**产出与流程脱节**：`lit-watch` 把新文献写进 `notes/inbox.md`，流程里没有任何地方消费它，用户得自己想起来去看。结合点应是「产出回流」而非「配置下沉」，且尽量复用既有机制：

1. **产出进收件箱**：定时任务发现新条目 → 进「待你处理」（`inbox.ts` 已有分类体系），而不是新造一套提醒。（✅ v3.95）
2. **关联步骤**：定时任务增加可选的「关联步骤」字段（如 lit-watch → 文献检索与筛选），产出挂到那一步，而不是浮在项目层。（✅ v3.95）
3. **复用上游漂移语义**：已完成的步骤收到新输入，与 `staleUpstream`（「上游 X 有更新，产物可能过期」）是同一个概念——不新造第二套「有新发现」提醒，直接沿用该口径与文案。（✅ v3.95）
4. **落点收敛**：定时任务的技能简报统一写死「只允许新建/追加 `notes/inbox.md`、`papers/watch-*.md`，其余文件一律不动」（lit-watch 已基本如此，推广为通用约定）。语义进模板不进引擎，符合纪律一。

**同时记录三条已确认的风险**（`ai.rs:60-90`、v3.75 风险遗留）：

- **写权限边界九家不齐**：仅 codex 有沙箱（`-s workspace-write`）；grok 用 `--yolo`（全放行、无沙箱，且注释自陈「默认权限模式未确认」）；claude-code/gemini/kimi/codebuddy/cursor/opencode 不带权限参数、依赖各自默认；**qwen 是纯位置参数兜底，能否无头跑都未验证**。定时任务是唯一在用户不在场时写项目文件的路径，却验证最少。
- **绕过验收层（历史）**：v3.75 曾把 `cwd` 设为项目根。v3.224 起默认定时隔离 worktree；v3.225 补播种与「采纳进主仓」。不得再把「cwd = 项目根」当成当前实现。
- **超时状态不可分**：10 分钟超时记为 `error`，用户分不清「真失败」与「没跑完」（订阅行多时 lit-watch 跑三路 API + 去重可能偏紧）。超时应单列状态。

**历史优先级建议（2026-08-18）**：先做能力标注、落点收敛，再做产出回流与工作区评审。上述能力目前均已进入实现；非 Git 项目 fail-loud。剩余验证属于实机/运行观测，不改变当前运行规则；不得把本历史风险段当作当前实现缺口。


### 11.5 明确不做（附理由，否决记录见 §10 v3.5–v3.12）

- AI 自动拆任务 / Agent 编排引擎（造 meta-agent）
- MCP 协议接入 / 自建协议（Ccode 无 tool-call 循环，概念错位；MCP 配置分发 ≠ 接入）
- 智能路由引擎（只做使用数据展示）
- Docker/VM 沙箱、手机同步（双向、常驻）、云中转（可选本机定时核心已于 2026-11-13 放行；完整 daemon、多端交互仍另期；手机往桌面单向投递、Mesa 开着才收已于 2026-10-20 放行，
  见 §10 当日条目「从手机添加」）
- Zotero 式文献库 / 数据表格查看器（别人的战场；Zotero 仅作为内核只读进料口，用户明确授权时可由 `zotero-sync` 技能写入，Ccode 不接管个人库）
- AI 全自动写论文绕过评审（底线）
- keyring 回退（cdhash 坑，v0.3 已定论）
- 会话「无缝继续」表述（技术不存在，一律称接力）
- 把科研 `workspaces` 与编程 `coding.rs` 并成一个库（隔离语义统一、表不合并；v3.202 / v3.221）
- 为「操作系统」叙事重做侧栏与八页信息架构（v3.221：对象模型升级，表面仍是工作台）

### 11.6 Run / Task / Runtime 当前硬规则

- 产品对象关系固定为 `Project → Task → Run`。Task 表达人的意图，Run 表达一次执行；重试或恢复不得复制 Task。
- `runId` 是工作台、收件箱、对话页和评审请求的唯一跨界关联键；`tabId` 只是终端视图指针，`reuseKey` 只用于入口幂等找回。
- `WorkspaceReviewRequest.runId` 若存在必须原样传入评审；`worktreePath` 只决定 diff 所在目录，评审不得从 cwd 猜 Run。缺少 runId 时可以打开未归因评审，但必须明确显示未绑定。
- 启动顺序固定为：创建 Run → 校验隔离路径 → 启动 Runtime。任一步失败都不得启动后续进程，并保留可诊断的失败原因。
- `Custom` 直接启动用户登记的命令；进程 cwd 必须在该次 Run 的工作目录内。Custom 不是隔离工作树任务，项目根和 scratch 可以启动。没有会话恢复能力，结束后再次运行创建新 Run。
- 定时任务默认使用隔离 worktree，不自动合并；成功产物经只读评审，人点「采纳进主仓」才拷回项目根。当前没有主仓 sentinel 配置入口，不能把“定时成功”理解为已写入主仓。
- 自研云端 Agent / 预研未存在的 Cloud API（v3.221：有稳定官方 API 再加 Adapter）

### 11.7 主要风险

- **PDF 预览已落地（v3.14）**：WKWebView spike 跳过，直接 pdf.js + `read_pdf_bytes` 白名单；docx（RX4a）复用同一白名单通道，后续新增二进制预览类型沿用同一模式。
- **官方账号 env 净化需按 matrix 逐家核实**：各 CLI 账号登录与 API env 的优先级关系不同，以 `docs/agent-integration-matrix.md` 源码级结论为准，勿凭印象。
- **quarto/latex 可用性**：经 `agents::resolve_binary` 兜底解析，缺失时明示引导安装，不静默失败。
- **一键开步触碰旧约定**（终端手动启动主流程、工作区创建语义）：以新约定为准——开步是预设参数的组合调用，手动启动栏主流程不变。

### 11.8 新增约定

- 流水线开步 = 预设参数的组合调用（建工作区 + 启 Agent + 注入简报 + 落成 TASK.md），全部复用既有能力；手动启动栏「Agent → profile → 模型 → 目录 → 启动」主流程不变。
- 官方账号的 CLI auth 文件只读检测「已连接」；断开引导用户用 CLI 自己的 logout，Ccode 不删 auth 文件。
- 官方账号拉起不注入 API env，且必须 `env_remove` 同协议残留 API 密钥变量（防静默覆盖账号登录）。**Codex 官方账号还必须** `-c model_provider="openai"`：磁盘 `config.toml` 的默认渠道会盖过 ChatGPT 登录，只盖本进程、不改用户文件。
- **出网代理只给官方账号**：设置 `outbound_proxy` 注入 HTTPS_PROXY 等，范围 = 官方启动 + 组头登录；网关启动不走；连接 extra_env 同名键覆盖。不建本地反代理，官方连不上不回落中转。
- API 连接默认必须有 Ccode 密钥；只有用户明确勾选「本地端点无密钥」时才清理继承环境并允许无 key 启动。连接创建后 Agent 不可直接改，跨 Agent 使用复制；会话成功关联后记录 profile provenance。
- 「接力」是唯一的跨 Agent 交接表述，禁用「无缝继续」。
- 科研语义只进模板/数据/技能包，不进引擎逻辑。
- **多 Agent 工作台（v3.221 / v3.222 / v3.224 / v3.225）**：一等对象是 Project → Task → Run，不是终端标签；并行只来自人声明或模板；Agent 是 Runtime，CLI 是第一种实现。工作台「正在进行」只列交互活（含还开着的阅读标签），无头不进主卡；关标签后按 `runId` 找回。定时隔离产物经评审才进主仓。细则 `docs/conventions/agent-workbench.md`。
- **侧栏桌面磨砂（v3.251）**：只磨标题栏、全局侧栏和四周缝；主画布不透明。macOS 依赖 `macOSPrivateApi`（GitHub Release 分发，不上 Mac App Store）。Windows 用 Mica，跟随 Mesa 主题深浅。Linux 与系统「减少透明度」保持实心。细则 `docs/conventions/design-system.md`。
- **浮层退场动效（v3.258，apple-motion 批）**：弹层关闭不再瞬时卸载——纯 dismiss（Esc/遮罩/点外）先播 150ms 逆向退场再卸载（挂载延续由 `src/exit-animation.ts` 统一负责，reduced-motion 跳过）；commit（选中命令/菜单项）不播退场立即执行；滚动关闭右键菜单即时（位置脱锚）。居中对话框 pop、侧滑抽屉 slide 按形态分口径（`--ccode-motion-spring` 弹簧缓动，linear() 旧引擎回退）；菜单展开锚定触发器一侧（`ccode-anchor-topleft/top`）。细则 `docs/conventions/design-system.md`「动效口径」。
- **macOS 菜单栏命令覆盖 + ⌘, 设置（v3.259，HIG 批）**：app 菜单挂设置…（⌘,）与命令面板（⌘K），窗口/帮助子菜单补齐（HIG：每个命令可从菜单栏到达、设置归 app 菜单）。菜单事件经 Rust `on_menu_event` → `"menu:action"` 事件 → 前端 App.tsx 监听（IS_MAC 门控）；帮助两项直接 opener 开 GitHub。⌘, webview 兜底服务 Windows/Linux（Ctrl+,），输入框内也生效。仅 macOS 有菜单（cfg 门控），Windows 无菜单栏惯例不改。

## 12. 当前待办与批次状态（滚动维护）

> 2026-09-22 自 AGENTS.md「路线图」整节迁入（原文未改）。演进线定稿见 §11；新条目追加在本节。

- **发布前检查项（2026-10-13 立，做一轮发布准备时逐条过）**：①**文献台账迁移**——双台账口径落地时应用未发布、无外部老用户，
  迁移命令与界面按「留着没用就删」移除；发布后若存在双台账口径之前创建的老用户项目，按
  `docs/conventions/pipeline.md`「双台账·存量收口」的 git 序列重建迁移功能（注意坑：`rm --cached` 后台账已被忽略，
  不能对台账路径 `git add`）。②同理核查其它「未发布期删掉的机器」有没有随发布重新需要的（当时拍板都记在 §10 对应条目）。
  **2026-10-26 用户确认：GitHub 上的 v0.1.0（当时名 Ccode）只是测试版，没有外部老用户**——①②都不用重建，
  Ccode → Mesa 改名升级路径（Windows 按产品名分装两份、Mac 沿用 `Ccode.app` 包名）也不用处理，只影响用户自己的测试机。
  **2026-10-27**：首发版本号仍定 0.1.0，测试版 Release 与 tag 删掉后重发（§10 同日条）。
  **2026-11-01**：v0.1.0 一直是给内测用户的草稿、没发布；首个正式发布定为 **0.1.1**，不删 0.1.0 重发——更新检查只认已发布的 Release、且要版本号更高，内测装的 0.1.0 才能收到更新提示（§10 同日条）。
  **2026-10-30 起每次发版**：按 `docs/agent-integration-matrix.md` 逐家看一遍官方配置文档 / 更新日志里和配置、认证、模型有关的变化
  （金丝雀只能发现行为变了，发现不了官方新出的更好写法），结论记 matrix 对应节（每节表末一行「发版复核（日期）」：核到哪版、会坏的怎么修了、可改进未做的、无影响的；2026-11-01 首轮），要改的按 profiles.md §12 开头九条改（设计稿 `docs/design-connection-agent-forms.md` §5 ④）。
  **2026-10-28 起每次发版**：先 `npm run gen:model-db` 刷新随包模型能力库快照（`src-tauri/data/model-db-snapshot.json`，连不上 models.dev 时设 `HTTPS_PROXY`），随版本提交。
- **终局方向剩余各期（2026-11-08 立，设计稿 `docs/design-autonomy-roadmap.md` §11）**：第 1–4 期已落地（全文代下、一键建定时任务、授权范围、越界请求）。
  ①**第 5 期 SSH 远程执行：等服务器**——要一台能 SSH 登录的实验室服务器做真机测试才开工（用户 11-08：「需要服务器的先放在项目待办里吧 先不做了」）；
  动手时先把 agent-workbench.md §6.1 的 `AgentRuntime` 接口落成代码，再加 `RuntimeKind::Ssh`（远端工作副本、会话与用量拉回、密钥经 stdin 不上命令行）。
  ②第 6 期常驻后端（多日工作量，要先出 §10 决策草案改 §11.5「daemon 化」）、第 7 期对外 MCP 入口（排在第 6 期之后）、第 8 期官方云端 Runtime（等稳定接口）未开工。
  ③已落地各期的遗留：浏览器一级代下待用户在 Mesa Dev 真机走一遍（装浏览器桥、扩展 0.1.3「重新加载」、待获取清单「让 Mesa 代下这批」）；
  一次性调用（`ai_prompt_impl`）另外七家仍无权限参数，要逐家实测 `-p` 下只读参数后再加；目标无头运行仍全权限（授权只接了定时任务）。
- **普通目标待拍板（2026-10-22 立，见 §10 同日「新建目标补齐」）**：①「先出方案」目标（旧称只讨论目标，2026-10-26 改名）没有验收环，CLI 退出即「已完成」，是否需要人点「完成」；②「验收后写入」开聊建的目标都叫「项目对话（验收后写入）」，
  在目标列表里会出现多条同名，是否改用首句提问做名字或单独分组。
- **阅读区进侧栏树（侧栏挂对话第二期遗留，§10 2026-10-24）**：阅读区仍是运行页内的覆盖层，没进树。


- 通用控制台阶段 P0–W3 ✅（六 agent 适配器、双模式配置、多标签终端、会话可视化、统计页、IDE 形态、任务工作区与评审流）
  ——2026-08 起演进为「AI 科研工作台」。
- **P1 四条并行线 ✅**：P1a 官方账号（profile 双类型、终端内 CLI 登录、只读检测 auth 文件 + 冲突配置黄色警告、拉起不注入
  API env 且 env_remove 残留密钥变量、统计页「订阅」不计费）；P1b 流水线骨架（`.ccode/project.toml` 档案卡 + 项目注册、
  工作区页按项目分组 + 流水线步进器概览（v3.46 起大圆步进器：状态从工作区派生、大圆状态色表达进度、校验提示收进 ⚠ 浮层）、一键开步（bootstrap
  自动提交 + TASK.md exclude）、资源面板与自动发现、非 git 目录引导 init；首启引导完整版与工作区类型驱动默认值留 backlog）；
  P1c 供应商预设补齐（各 agent 补 DeepSeek/智谱等端点；加供应商 = `src/presets.ts` 加一行）；P1d 适配器注册表
  （`agent_specs.rs` 中央声明式注册表，一个 CLI 一张规格；解析器与 usage 提取器保持每 CLI 一个文件，注册表只做分发入口）
- **P2 文献 ✅**：PDF 预览 + 选段问 AI（P2a）、整理为笔记（P2b）、文献技能包（lit-search/lit-notes/review-framework/
  review-writing，notes/*.md + references.bib 规范）
- **P3 数据 + 接力 ✅**：数据处理模板 + 技能包（data-clean/data-eda）、提货单 artifacts.yaml v1（手动登记 + md5/大小，下一步
  TASK.md 自动带提货单段）、图片评审（ImagePairView 双栏看图）、长任务 OS 通知（notify.ts）、接力包 + 接力链可回溯
  （handoff.rs，对话页「⇄ 接自」badge）
- **P4 论文 ✅**：科研论文/毕业论文 manuscript 模板 + quarto render 脚本（render-draft/render-final，RX4a 追加 export-docx）、
  quarto-render 技能、提货单登记的 PDF 产物纳入预览白名单（根外产物按精确路径放行）；bib 联动以模板简报引用 references.bib 落地
- **RX 体验批 ✅**：RX1 流水线编辑器 + 步骤资源绑定；RX2a md 阅读版式/沉浸、RX2b 步骤胶囊对照（◫ 切根 + 产物面板）；RX3a
  对话步骤化（步骤名 badge/分组/搜索）、RX3b 技能新建/编辑/◈ 优化 + 步骤挂载技能；RX4a docx 预览 + export-docx；笔记对话式
  批改（选段「◈ 讨论/改写此段」）；界面白话双层 + 工作区页/列表精简
- **P5 通用层打磨（部分 ✅）**：逐 hunk 验收 ✅、跨标签聚合视图 ✅、成本按工作区归因 ✅、历史时间线视图 ✅（first-parent
  主线 + 白话翻译：✓ 保存进项目/⚙ 自动保存/◔ 保存）、**hooks 精确注意力标记 ✅**（设置页按 agent 显式开关，
  hooks.rs 七家桥接；v3.32 Claude 首发，v3.99 推广到七家，见架构 v3.32/v3.99）、**内置技能种子 ✅**（当前 21 个内置技能，include_str! 播种、不覆盖不复活，
  六套流水线模板按步骤挂载）、**定时雷达 ✅**（v3.75：scheduler.rs 每日/每周无头巡检 + lit-watch 多源精选升级，
  约定见 conventions/pipeline.md「定时雷达」）、**模板重设计与接壤 ✅**（v3.78：六套模板内容重设计（种子对准拍板点/技能挂载核对/
  学术 MCP 人工事项）+ 产物路径接壤（投稿与返修接综述/科研论文成稿）+ 编辑器「＋ 从模板追加」）；批量验收、云端会话双源调研留 backlog
- **Backlog（记录不动手）**：SSH 远程执行、团队协作 2.0、PDF 批注系统（永远不做）、深度阅读器（✅ 已落地为
  沉浸阅读区，v3.96）、批量验收、云端会话双源调研、首启引导完整版（示例课题最小版已落地：工作区空态「✦ 创建示例课题（演示）」→
  `create_demo_project`，演示 PDF/引文/综述流水线齐备；完整版引导的更丰富演示数据留 backlog）、工作区类型驱动默认值（数据类跳端口）
  - **对标云端电脑型 Agent（2026-10-17 讨论；2026-11-08 方向已拍板并写成设计稿 `docs/design-autonomy-roadmap.md`，分期与逐期待拍板项以设计稿 §11 为准，下文为原始记录）**：差距在「人不在场也能跑 / 随处拍板 / 浏览器操作 / 开箱环境」；
    优势（本地数据、跨厂商中立、验收层、本机工具链）不丢。方向＝云作 Runtime，不自建 VM、不自研 Agent 循环、不做通用
    Manus 竞品。顺序：①SSH 远程执行 Runtime（即上条，数据不出单位）②官方云端 Runtime（Claude Code 云端会话 / Codex
    cloud，有稳定接口才加 Adapter，产物照走评审冻结，与 §11.6 一致）③浏览器 MCP 主攻全文 PDF 下载 ④评审请求外推
    微信/飞书/邮件、采纳仍回桌面 ⑤科研环境模板（uv/conda、quarto 一键装）。**后台常驻与④触碰 §11.5「daemon 化、
    手机同步」否决，动手前须用户重新拍板**；先出 §10 决策草案 + 远程 Runtime 规格再实现。2026-10-20 放行的「从手机添加」
    只是手机→桌面单向投递（局域网、Mesa 开着才收），不算④；④与将来的飞书等投递通道合成一个「消息通道」批次再拍板
  - **从手机添加（一期 2026-10-20、二期「记住这台手机」2026-10-21 已实现，待真机点验）**：清单见 `docs/design-phone-drop.md`
    §6 / §9；后续候选（换网络自动跟上、PDF 顺手加入积累、终端层入口、手机上选项目、断点续传）等使用反馈
  - **项目内协作（2026-11-03 已拍板，§10 同日条）**：`docs/design-project-coordination.md`。一期「看一眼」三件套（`mesa_helper peek`，只读）；
    二期项目内传话；三期拆分方案（只起草，人批准一次；同日去掉协调对话，改为工作台无头调用一次，设计稿 §11）；四期模板 / 任务包声明的可机械分片自动展开。并行规则已改写为三层。
    **一期已落地**（真实库干跑 + Codex 实跑过）；**二期传话已落地**（发件箱在发话方工作目录，设计稿 §7）；**三期拆分方案已落地**（方案卡批准一次开齐、写了「等」的只记下，设计稿 §8 / §11）；**四期按数据分几路已落地**（精读，开工勾选，设计稿 §10）；未验：Mesa Dev 窗口里两段工作并开时的
    任务书预览与实际送达、Claude Code / Kimi 调用、Windows
  - **任务包：用户自定义专属科研任务（2026-11-03 已拍板，§10 同日两条，第一至四期已落地）**：`docs/design-task-packs.md`。
    包 = 声明 + 文字 + 可选脚本，不含跑在 Mesa 里的代码；部分解禁「科研包暂缓」（本机自建与 zip 分享放开，公开分发仍暂缓）。
    一期另存为我的任务 + 参数；二期跟 AI 写 + 机器校验；三期包内核验与触发；四期导入导出（预览后确认、导入的首次加进项目再确认）、
    内置另存为我的版本与「内置有更新」、旧「我的模板」拆掉。**未验**：Mesa Dev 窗口里实点导出 → 导入 → 使用、内置有更新的勾选合并；
    参数类型 number / bool / path / file、包带 MCP 推荐、「记下目标」选我的任务当模板仍未做
  - **少占注意力：结构化人工请求、决策账本、事件规则（2026-11-02 已拍板并落地，§10 同日条）**：`docs/design-attention-dispatch.md`。
    一期结构化人工请求 + 卡片点选即答 + 七类必问 + 「已定 / 不做」进项目知识（c0fbfb39，送达句写问答原文 306df82f）；二期本机事件规则
    （目录 / 雷达 / 手机，新建默认只记录、Run 记依据、不自动采纳，0ef7eba9）；三期积压闸门并回 + 确定性卡住检测（52a0499d）。
    已验：Rust / 前端单测与构建全绿；Codex 无头干跑两轮（按新格式写问题、真解析器读成卡片并写回已答 / 已送；送达后先记已定口径再删条目）；
    卡片组件在预览页实点过。**未验**：Mesa Dev 窗口里实点（收件箱「去回答」→ 卡片 → 交给 Agent 继续；新建事件规则、只记录行、可能卡住提示）；
    Claude Code / Kimi 照新格式写问题（只能在 Mesa 里跑）；每条规则的花费上限没做（运行记录没有逐次花费，见设计稿 §5.1）

- **核验 / 研究记录 / 研究档案（2026-11-02 落地，`docs/design-research-moat.md`）**：三期、流程补齐与第二轮遗留（P2 小项、数据报告渲染、
  GB/T 7714、CLI 分级进能力表、研究记录存任务书与可选附原文、研究档案自动提议）均已提交。真跑：真实项目「综述流程测试」副本上写记录、三个导出、
  研究档案总表；Codex 无头真跑跨厂商复核三遍，按结果修过两次复核指令。2026-11-02 复核改按模型族判「另一家」并可改选；Claude Code、Kimi 经用户允许后走 Mesa 自己的无头启动（`ai.rs` 默认不跑的 `cross_review_real_run`，密钥只在进程内注入子进程）真跑：两家都写出复核记录、认出编造摘录；据结果把复核改成「摘录本身 / 原文别处」两层判断（新增「摘录不当」），后端只许五个脚本文件出现「通过」。仍遗留：①界面实点验收（评审页核验清单与「请 X 复核」、研究记录面板与「附原文」勾选、
  设置「研究档案」与「建议记下」、连接页分级悬停、反馈「附上使用计数」）；②Run 关闭自动写记录只在单元测试与副本函数级干跑里验过，未在应用里跑完整一步；
  ③已有项目的流程存在各自 project.toml，模板更新需人在编辑器里「从模板追加」或重选；④有意未动：学位论文检索步三张选择卡（预印本选择牵动开放获取规则）、
  数据处理重复的「数据敏感级别」项目设置；⑤阶段 0 试点（发布、签名公证、找 8–10 位用户）仍待人推进。
- **五套流程对照英文综述补齐（2026-11-02）**：论文 / 学位论文全量精读与 handoff、results.json + 图登记 + 数字追溯、禁「待绘制」、定稿收尾复核；
  LaTeX 不手写 bib、定稿逐条裁决与声明、文本层抽检；投稿自审走流程线 R 编号决定、返修 [待确认] 逐条裁决；数据处理清洗规则 / [待验证] 逐条裁决、
  结论条目认可、报告数字与统计核验；学位论文声明模板。`verificationListClause` / `verificationDecisionTask` 加参数，综述输出逐字不变。

**当前待办**：

- **用量页热力图下钻与 Agent 筛选的界面验收**：2026-10-12 实装（`usage_day_detail` / `usage_activity_agents`）时浮层与胶囊没在 Mesa Dev 验收过。
- **架构审计基线（2026-09-09）**：`docs/audits/architecture-audit-2026-09-09.md` 记录了
  「执行/结果/验收/项目状态未分离」十大问题清单。**P0 全部落地**：§4.3 复用目录误删修复、
  §4.2 评审冻结（开工基线 + 收尾冻结 + 采纳三向判定，`docs/conventions/review-freeze.md`）、
  §4.5 接受记录长期化（`.ccode/acceptance-log.jsonl` 账本）、§4.1 写入政策统一为口径 C
  （派生产物写工作区、评审合并带回主仓、冲突点名；文献 PDF/人工导入直写项目根；编程合并补
  protected_paths 检查，见 pipeline.md「合并带回」）。P1 已推进：§4.4 验收入口与进程退出状态解绑
  （冻结证据存在即可审可采纳，失败/停止 Run 有可审成果时目标提升待验收）；§4.7 前半
  「Run 可以没有 Goal」（scratch/reader/办公闲聊不再强制登记 Task，task_id 可空）；
  §4.8 普通目标侧有效上下文快照（`context.json` 冻结实际下发文本，评审可核对）；
  §4.10 普通目标启动链收口进 `src/goal-run.ts`（页面只补自有终端字段）；
  §4.9 前半（`SkillDto.contentDigest` + 档案卡 `skills` 名单 + 规则面板「项目技能」勾选，
  版本随快照记录）；§4.6 首期稳定 ProjectId（档案卡顶层 `id` 跟随文件夹，移动后重新添加即认回，
  路径降为当前位置；tasks/runs/会话等按路径的关联迁移留下一期）。
  内核契约（2026-09-10 拍板并落地）：`review_contract.rs` + 四条回流写同一账本；
  科研流程保留。Result Readiness 为派生枚举不改 Run 状态列；session_meta 本波只双写。
  第二波已落地（2026-09-09）：TaskCard 改名「话题」、目标删除即归档（archived_at，数据全保留）、
  Memory Proposal 最小闭环（.ccode/memory.md 只进人确认内容、进上下文包）、定时巡检采纳契约
  扩展（四类基线 + 技能声明产出）、tasks/runs 双写 project_id + 回填。
  同日优化：目标页「已归档」可恢复 + 验收账本只读展示；`task_list` 默认不含归档行；
  沉淀知识失败与账本同口径 fail-closed（按 run_id 幂等）。
- P0 收尾当前批次：批次 A（文献雷达应用层，v3.95）、批次 B（沉浸阅读区，v3.96）与批次 E（LaTeX 支持，v3.97）
  均已落地；后续只保留文档/回归走查与发布动作，不把历史批次重复列为功能未完成。
  批次顺序为用户拍板：E 先行，批次 C（实验数据分析）/D（表征分析）转待办；场景 4（agent 辅助做图）不做独立产品能力，改由按需挂载的 origin-plot 技能承接、
  已移出独立路线（「只做场景必需、不做扩展性功能」原则，见架构 v3.97）
- **科研工具交付合同（2026-09-11；2026-09-12 收口来源）**：六套模板不另扩编排；库交付、Origin 数值图、Blender 示意和稿件载体由人选择，统一补进现有步骤技能/产物/人工事项。**文献从哪来只在检索步 `lit_source`**，不在创建弹层或 `科研工具/literature` 再问一遍；选 Zotero 才挂 `zotero-sync`。设定屏只填全局设定。稿件载体问在会换正式稿的步骤；Zotero 进库只走检索步待获取「同步到 Zotero」，精读流程线不问文献库交付；EndNote 交差在项目设置（无精读才问投稿适配）；Origin/Blender 问在用得上的那一步且不挡主动作。综述大纲不问 Blender。种子 v5 加 `blender-research` 及随包脚本；已有技能只经差异预览确认升级。模板同名但交付不同不可跳过。Zotero 只读在线内存快照、增量独立候选、来源+资源一起保存；外部 PDF 仅精确登记只读路径可配对阅读。复现合同与面板统一；上游验收引用不自动批准本步。细则见 `docs/conventions/pipeline.md` 末节。
- **科研外部工具三线（2026-09-05 已融入）**：`origin-plot` / `zotero-sync` / `endnote-bridge` 已注册为内置技能并随种子版本 4 播种；仅 `zotero-sync` 默认挂到英文综述、科研论文、毕业论文的文献检索步骤。Origin 仍只作 Windows + Origin 2021+ 的可选外部工具驱动。EndNote：XML/RIS 导入桥 + 定稿 `[@键]` → `output/endnote.docx`（真正的 `ADDIN EN.CITE`，不点插件）；不默认进模板。Zotero 通道需按实机版本/授权探测，失败时回落 RIS/BibTeX 文件流程，不阻塞检索。
  Origin 只做 Windows 实机（Mac 虚拟机方案否决）、EndNote 只走格式桥接（CWYW 无人值守否决）、Zotero 写库只走技能或 UI 显式动作且必须有用户意图（2026-09-16 放宽：to-fetch 清单「同步到 Zotero」按钮即用户意图——zotero.rs zotero_attach_fulltexts 直连本地 API 按 DOI 挂 linked_file 附件，引用 papers/ 绝对路径不复制；Zotero 须运行中并允许本机通信，首次写入授权）；场景 4 以 origin-plot 技能形态重新纳入。
- **定时任务与研究流程结合（核心路径已落地，细目见架构 §11.4 历史记录）**：边界已定——不给每步配定时任务，
  结合点是「产出回流」而非「配置下沉」。产出回流三件套已上线（v3.95：lit_watch.rs 解析巡检产物 + LitWatchCard
  雷达卡片 + 收件箱 lit: 文献胶囊 / Schedule.linkedStep 关联步骤 + RunRecord.newEntries / staleLitHint 复用
  staleUpstream 口径只提醒不阻断）。
  当前规则：默认定时任务进入隔离 worktree，无法创建或校验失败则 fail-closed；启动前登记 Run，启动失败也保留 failed Run 记录；超时与真失败分列。成功产物经只读评审，人点「采纳进主仓」才拷回项目根，不自动合并。当前没有主仓 sentinel 配置入口，不能把定时成功理解为已写入主仓。不同 Agent 的无头权限差异仍以能力表和实机验证为准。关标签后交互 Run 按 `runId` 从工作台「继续」或收件箱找回。
- macOS 签名公证：**workflow 已接好**（2026-10-20），六个 APPLE_* secrets 配齐自动启用；剩开通 Apple Developer 账号与配 secrets（docs/release.md）
- Windows 代码签名（未做：要证书；SmartScreen 的点法已写进 README 与说明书）
- 应用内更新的国内镜像：**流程已接好**（2026-10-20 拍板：公司对象存储 + CDN，Release 发布时同步）；剩建桶、绑域名、配变量与 secrets（docs/release.md）
