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
- CodeBuddy Code：目录名压缩路径映射 + 会话行 `cwd` 字段
- Cursor CLI：读 `workspace-paths` / 会话元数据工作目录
- Grok Build：优先读会话目录内 `summary.json` 的 `info.cwd`（回落 `.cwd` 与编码目录名）
- Antigravity CLI：只读查 `conversation_summaries.db`（按数据根限定 `app_data_dir`），依次回落 `conversation_metadata.json`、`cache/last_conversations.json`、`history.jsonl`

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
- **布局**（2026-10-24 改版，旧三带 `[上下文|聊天/终端|成果工作台]` 中左列已撤）：主区就是聊天/终端两层（先显示哪层由「设置 → 聊天」里的「工作界面」`openSurface` 决定；默认聊天），右栏一次只开一块——**文件**（顶上文件树标签 + 预览标签，可树/预览左右并排）或**改动**（Git 面板），对话头的文件夹图标 / ± 切换；文件树不再占左列，对话更宽。聊天与终端共享同一 TerminalView、PTY、xterm 和会话文件（原生纯协议模式下按需切换接回，Codex / OpenCode 无头服务按需零重启挂 TUI）；兼容/双客户端聊天可拉起同一会话的终端：底栏真实分栏并 fit（v3.168 / v3.177 界面名「拉起终端」；不能裁全高 xterm 底部，Codex inline 底下是空行）。右侧工作台负责文件预览编辑、Git 改动等伴生面板，避免重复渲染实时对话；任务审阅仍从改动页进入既有全宽覆盖层。右侧宽度可拖拽并记忆，宽屏动作不杀终端。App 主区与各栏均以 `h-full/min-h-0` 约束，外层裁切溢出，滚动只落在文件树、聊天消息、diff 等具体内容区；避免页面级滚动或无约束 flex 子项在窗口缩放、拖动或长内容后留下黑屏/空白。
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

**页面结构**：侧栏由四页扩为五页——配置 / 工作区 / 终端 / 会话 / **统计**。（P3 时点口径；现为九页：专家团 · 对话管理 · 项目 · 连接 · 技能 · MCP · 用量 · 设置（设置以悬浮大窗打开），⌘1–⌘8，运行页不是侧栏页。）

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
- 库位置：`<config>/ccode/skills/<name>/`；元数据存 `skills.json`（name、description、source、apps 按 agent 的布尔映射——动态键，遍历 `AGENT_SPECS` 十家，不再是固定六个）
- **应用到 agent** = 把库里的技能分发到各 CLI 的技能目录：
  - claude-code → `~/.claude/skills/`；codex → `~/.codex/skills/`；gemini → `~/.gemini/skills/`；qwen → `~/.qwen/skills/`；opencode → `~/.config/opencode/skills/`；kimi → `~/.kimi-code/skills/`；codebuddy → `~/.codebuddy/skills/`；cursor → `~/.cursor/skills/`（强制 copy）；grok → `~/.grok/skills/`（强制 copy）；agy → `~/.gemini/config/skills/`
  - 分发方式 Auto（symlink 优先，失败回退 copy；Windows 无权限时自动 copy；cursor/grok 固定 copy）
  - 嵌套技能目录（`skills/doc/docx/`）拍平为单段目录名；判定单位 = 含 SKILL.md 的目录，找到不下钻，跳过 `.` 开头目录
- 卸载自动备份（`<config>/ccode/skill-backups/`，保留 5 份）

**导入（四路）**
1. **本地目录**：选一个目录，递归扫描含 SKILL.md 的子目录批量入库
2. **ZIP 文件**：扫描 ZIP 内含 SKILL.md 的条目；安全三件套（解压预算 ≤128MB/10000 条、路径穿越校验、symlink 物化为副本）
3. **GitHub 仓库**：`owner/repo[/subdir]`，下载 `archive/refs/heads/<branch>.zip`（main→master 回退）后按 ZIP 流程；预设 anthropics/skills 等常用源
4. **从应用目录发现**：扫描十家 CLI 技能目录 + `~/.agents/skills/` 里未纳管的技能，一键收编入库

同名导入返回结构化 `added/updated/skipped/conflicts`；用户可选择跳过、备份后覆盖或另存为。覆盖先备份旧库，ZIP 先完整解压到 staging，元数据保存失败回滚库目录。GitHub 来源额外持久化 repo/ref/subdir/revision，`check_skill_updates` 提示 revision 变化；`apply_skill_update` 一键应用更新——按记录的 repo/ref/subdir 重下 zipball，`import_zip_impl` 加 `only` 过滤只覆盖同名技能（其余不新增不覆盖，走同一覆盖+备份路径），成功后刷新 revision 基线；上游改名/移动时明确报错并引导手动重新导入（仍走冲突确认）。

**内置技能种子（v3.124）**：内置技能（当前 26 个，以 `BUILTIN_SKILLS` 为准）内容单一出处在 `src-tauri/resources/skills/<name>/SKILL.md`，经 `include_str!` 编进二进制（dev 与打包行为一致，不配 bundle resources）；启动时 `seed_builtin_skills` 幂等播种——只补库里没有的同名项，**永不覆盖用户已有/改过的技能**；库目录下 `.builtin-seed-version` marker 记录已播种版本，集合有新增时 `BUILTIN_SEED_VERSION` +1 触发补播，用户删掉的内置技能不会被复活。元数据 `source = "builtin"`，更新检测只对 github 来源生效、天然不碰内置技能。新增 `research-writing` 专用于实证科研论文 IMRaD 写作，避免把综述写作规范误套到实证论文。

**导出**：单个/多个技能打包为 ZIP（系统保存对话框）。

**页面**：技能行（名称 + description + 按 agent 的应用开关徽标，十家）+ 操作（查看 SKILL.md、重新应用、导出、删除）；顶部 导入/导出 按钮。查看用只读预览复用现有组件。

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

MCP 页（⌘6，第六个页面入口；曾按旧页序称「第八页」）：Mesa 自有统一清单（`<config>/ccode/mcp-servers.json`，`mcp.rs`），按开关分发到十家 CLI 的**用户级** MCP 配置（codex/grok 走 TOML 保格式读写，agy 写 `~/.gemini/config/mcp_config.json`，见 matrix §10.1）。规格与调研结论的单一出处是 `docs/agent-integration-matrix.md` §10（分发通道总表 / schema 映射 / 密钥插值 / 共性红线），改映射前先读它。

要点：

- **统一模型**：name（各家交集 `[A-Za-z0-9-]`，下划线禁——gemini policy 引擎按下划线切分）+ kind（stdio/remote）+ command/args/cwd/env + url/headers；env 与 header 的值允许 `$VAR`/`${VAR}` 引用形式。引用变量可在 MCP 表单密钥栏填写，存 `mcp-keys.json`，启动与体检时注入。
- **映射层**：codex 走 TOML `[mcp_servers.<name>]`（toml_edit 保格式；引用转 `env_vars`/`env_http_headers`/`bearer_token_env_var`，内联 bearer 会被 codex 显式拒绝）；opencode 顶层键是 `mcp` 且 command 为数组、env 叫 `environment`、引用语法 `{env:VAR}`；gemini/qwen 的 remote 写 `httpUrl`（url=SSE 已 legacy）；kimi 无插值（header 的 Bearer 引用转 `bearerTokenEnvVar`，env 引用直接拒写报错）；claude/codex/gemini/qwen 的目标文件是混合状态文件，只读-改-写一个键/段。
- **分发纪律**：只写用户级（项目级在 claude/qwen/cursor/codebuddy 有审批闸）；写前备份 + 原子写 + 读回校验；JSONC 容错读（注释/尾逗号 stripper 自实现）；claude 的 managed-mcp.json 存在即拒写；cursor 配置与 IDE 共享（UI 明示）。
- **不用 CLI 自带 mcp 命令分发**：各家语义不一（gemini 默认 project scope、codebuddy 默认 local、codex add 命中 OAuth server 会弹浏览器登录、kimi/cursor/agy 没有可脚本化命令），直写文件十家统一且可批量。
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

> 以下为通用控制台阶段的原始规划（当时首批六家，后扩至十家）；标记为完成的是对应历史阶段的验收范围，不代表后续 Run/Runtime 收口已全部完成。2026-08 起的新阶段见 §11 演进线。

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
| 各 CLI 会话格式是内部格式，随版本漂移（调研已确认十家都漂移） | 防御式解析；每行带 version 时记录；解析失败降级为「原始视图」而不是报错 |
| Codex 中转必须讲 Responses API，很多 Anthropic 系中转不支持 | UI 上对该 profile 类型给出协议提示；不强推 Codex + 任意中转的组合 |
| Gemini 会话默认 30 天自动清除 | 列表页容忍会话消失；重要会话提供「导出快照」 |
| 新旧 Kimi 命令同名、格式完全不同 | detect 时按版本号 + 数据目录区分，UI 显示为两个 agent 条目或标注版本 |
| 全局模式写坏用户配置 | 多文件事务批次 + 失败整批回滚 + 恢复前再备份当前状态 + UI 明示影响范围 |
| 三平台差异（路径大小写、ConPTY、keyring 后端、会话目录） | `dirs`/`keyring`/`portable-pty` 均已封装；P0 在 macOS 开发但禁写平台特定代码，P1 起 CI 三平台构建验证 |
| Windows 上 Gemini/Qwen/Kimi 依赖 Node 或 Git Bash 环境 | detect 结果里给出缺失依赖提示，不静默失败 |

## 10. 决策记录

### 2026-12-27 · 主对话里把模板接顺

用户按真实科研的走法核对「一个对话里引入模板库」，列出六处不顺，拍板都改：聊开后找不到模板、中途套模板引导会丢、接续建议只适合综述、写完接不上投稿、手上已有材料的人、只想做一件事的人。
定下：① 任何入口套完模板，引导都接在主对话末尾（`conventions/pipeline.md`「套完模板的引导只有一处」）。② 输入框 `/模板` 随时能打开设定，主题从聊过的话里带，找不准就留空。③ 放宽「AI 只指路不代套」：用户明说要写综述、论文、投稿返修时，AI 可以递一张模板卡，点了只打开设定，仍由人保存。④ 用户追加要一个看整体进度的面板：不另开新面板，把右栏「概览」的阶段进展换成整条流程逐步列出，对话顶栏加「4 / 8」直接打开；步骤状态与主对话接续建议共用 `flow-resume.ts`，工作区记录清掉后以验收记录为准。⑤ 出稿件的流程最后一步存好后，采纳邀请卡改问要不要接投稿或返修，学位论文只给返修，数据报告不问；是不是最后一步按项目现在的步骤判断，接上后问话自己收起。⑥ 模板库对已有流程的项目默认接在后面，整套替换是次选。⑦ 手上已有材料的人在设定卡选「手上已有什么」，从用得上它的那一步起邀请；步骤仍全部加入，前面几步算「手上已有」、不催也不算没做。选择只记成一行项目设定（「科研论文从哪步做起：…」），人看得见、AI 每步都带着，不给步骤另加状态字段；缺的前序文件由那一步先从手上的材料整理并写明来源，整理不出就请人补。⑧ 起步卡加一组「只做一件事」，点了只把开场白填进输入框，不发送、不加步骤、不建目标；开场白只写要什么、能不能动文件、结果放哪，做法归技能。
不做：把整个模板库页面搬进对话；AI 主动推荐模板。

### 2026-12-27 · 科研技能只写模型不知道的和默认会做错的

用户让审查 12-25 的精简有没有伤到成文质量，并从作者、编辑、审稿人角度优化；中途又指出「模型能力越来越强，过于冗余的提示词效果反而不好」，问科研流程的提示词该怎么设计。
逐条核对四次精简：检索、引文核对、渲染、拼图没有丢要求；精读、框架、综述写作丢了几条（回原文引言核对空白、偏倚、数字记错要连带改旧数、段内先早后晚），已补回。论文写作技能一直只有合规约束，没有「什么算好」。
定下：① 查毛病放在定稿第一轮单独通读，不混进写作要求。② 论文大纲先定一句中心结论、它回答的空白和最强的另一种解释。③ 加一条提示词前先问模型不看会不会做错，细则见 `conventions/pipeline.md`「技能里加一条之前先问」。
否决：给论文写作技能配一份各节写法教程（写成后撤掉：引言结构、时态、报告规范清单都是模型本来就会的）。
当天用同一份材料对比（每版两份，匿名打乱后由另外的 AI 评；写稿审稿用 Sonnet）：
- **综述写一节**（7 篇真实文献，两位评审，满分 50）：精简前 40.0、精简后 41.8、补回后 42.0。精简没有伤到质量；补回的几条看不出明显好处，也没有坏处。
- **审论文稿**：两篇虚构稿，一篇埋 19 处、一篇埋 17 处毛病。各版本查出的一样多（19/19；16 到 16.5/17），不给技能的也一样。差别在报告好不好用：带技能的混进了缺流程文件、缺作者声明这类话，「严重」一档放得太宽。
据此再改：论文写作技能里那张「审稿人会问」清单撤掉（`references/self-review.md` 删除），只留先看数据再看说法的读法和报告怎么写；严重问题只放会动摇结论的，要决定的事按「改字 / 核数据 / 补实验」分类。较难那篇上，好用程度从 27.8 升到 31.0（满分 40），查出的一样多；不给技能是 34.3，差在报告要按固定格式写才能在流程线上逐条点。
界限：每版只有两份，差一两分不算数；论文写作技能的写初稿部分、综述清单里「审稿人会问」那几条没有单独测；技能里的红线、停点和文件格式不在对比范围内。

### 2026-12-25 · 后台任务面板只留本机长作业

撤 SSH 时用户追问同面板另外几项是干什么的，核对发现三个按钮点了都没有下一步：「清理暂存」只删启动时登记过的文件，启动界面却没有登记的地方，清单永远 0 项；「CLI 路径自检」只显示英文状态；「隔离体检」与顶部自动提示重复。拍板全部撤掉，连同三个命令、暂存登记与清理实现一起删（旧库里的 `managed_scratch_registry` 空表不动，旧 `spec.json` 里的登记字段读取时忽略）。随之补齐自动提示：原来只在科研项目出现、从右栏启动后顶部不刷新、跑完还留着；改为启动 / 停止后马上重读、按作业状态重判、编程与日常工作项目同样显示。提示只提醒，不拦截。

### 2026-12-25 · 撤掉 SSH 节点入口，远程使用先验证再做

用户问 SSH 现在是干什么的，核对后发现「导入 SSH 节点」只能登记和体检，远端托管没有开放，对用户没有下一步；用户原本要的是在宿舍用自己的电脑控制实验室那台 Mesa，两者不是一回事。拍板：① 撤掉入口、五个 `ssh_node_*` 命令、静态配置解析与远端代理；历史占位记录的收尾照旧。② `allowed_ssh_nodes` 只保留「这个项目是受限的」这层意思，不因撤功能放松外发限制。③ 「电脑控制电脑」暂不做：远程桌面已能用到完整界面，文档里也没有别的用户提过的记录；先试用一到两周，记下每次远程是为了做什么，再决定要不要做手机与电脑共用的远程对话。

### 2026-12-25 · 来回返工与反复打磨：以人改过的稿子为准

用户要求测「检索、精读、大纲、定稿任意两步之间来回返工、反复打磨」。用一份走完定稿的真实综述测了三条：补读一篇新全文后逐步跟到定稿；从定稿退回检索补两篇再往下跟；人改一句、删一句、加一句后要求压缩一节。
定下：① 人改过的字优先于 AI 的打磨和跟进，写作技能先看差异再动笔，只改说到的地方。同一句压缩指令，旧技能压掉了人刚加的句子，新技能三处全保住。② 定稿跟进以现有定稿为底，裁决、决定、声明照留，新条目接着编号；成品连同两份引用域稿一起重出。③ 稿件步的改动记录不写进正文。④ 返修步先问再改：科学改动列完就停，决定后才改稿渲染；审查报告问过的、上游裁决过的，不进第二张清单。⑤ 初稿改动按句并进定稿由脚本做，不靠提示词：同一起点跑三遍，措辞一次比一次严，定稿自己改过的 58 句每遍仍丢 18–22 句，人否掉的说法回来 7–8 句；改用脚本后只换掉 10 句（都在「两边都改过」的清单里，被新补到的全文替换），旧说法 0 句。脚本只并一边改过的句子，两边都改的列清单让 AI 逐处写，改完再查一遍旧说法。
否决：跟进时从初稿整份重来再把人的改动合并回去（合并靠猜，漏一处用户看不出来）；只加重提示词里的措辞（实测无效）。

### 2026-12-25 · 用户换上自己的技能，接缝由 Mesa 补

用户要求测「把某一步换成自己的技能，整条流程还接不接得上」。静态走查六套模板：内置技能一移除，笔记小节名、大纲表头、索引字段和检查脚本就没人教了，后面的步骤读不到；有几处界面还按内置技能名判断，换了就消失。
定下：① 用户的技能不必懂 Mesa；位子被顶替或空着时，任务书多一节，只写会被按字面读的格式和要跑的自带脚本，内置照旧时不出现。② 顶替由人在步骤上点一下，记在 skills.json，不改 SKILL.md。③ 技能库目录以 `MESA_SKILLS` 注入，脚本按它找。④ 界面判断按技能位或产物，不按内置技能名。
否决：要求用户先跑「适配到流水线」改写技能才能用（改写会动原作者的做法，外部更新又会冲掉）；按技能内容自动猜它顶替哪一位（猜错了人看不出来）。

### 2026-12-25 · 大综述与跨月使用：规模不写死，过程要落盘

用户指出 Mesa 是长期科研管理工作台、大综述也很关键，并追问前一轮精简会不会影响它。用 143 篇纳入、40 篇待确认的真实题录压测，查出三类问题，逐类定下：
① 会影响：标准档「只看前 200 条」对万字以上综述筛不够，改成跟着计划纳入数走。其余精简逐条核过，硬要求都在正文、参考文件或脚本里。
② 一处坏了不能拖垮整库：一条引文的 TeX 公式曾让 143 条引用核验和两份引用域 Word 全部失败，改成只点名那一条；联网核验按批查，一百多条从撞超时降到半分钟。
③ 过程要能断点续、隔月续：检索候选和逐条判定由随包脚本存进 `papers/candidates.json`，限流或换会话接着判，更新检索只取上次以后的。缺摘要的只为补字段查一次 Semantic Scholar，它仍不当发现库。
④ 写作按节取材料，不通读全部笔记：上百篇笔记读到后面会忘掉前面的条件。代价是没挂进大纲的篇不会再被看到，所以脚本点名「读过全文、没有一节用到」的。
⑤ 更新检索不限于定稿前：隔 60 天回到精读、大纲、初稿或已保存的定稿都给入口，雷达积累由人在补料单上决定带不带。⑥ 仅摘要、只当背景引的在裁决清单里合成一条，撑数字或机制的仍逐篇。
否决：把标准档改回全部取回（会重新堆出几百篇待确认）；让 Agent 继续自写取数脚本；补检轮自动带上全部积累（与「积累不进已开工步骤」冲突）；拿 Crossref 题名检索顶替主检索（只在主检索被暂停时用来找起点综述）。

### 2026-12-25 · 任务书只写交付与边界，做法归技能

模型变强后，把每个动作都写进任务书反而让重点被埋住：同一课题检索，九千字的旧任务书筛了 994 条、留下 774 篇待确认；九百字的新任务书筛 120 条，纳入篇数相当，用时用量约一半。
定下：① 任务书只写交什么、怎么算完成、哪些线不能破，写法与命令归技能，机器检查用人话列。② 精简以质量为先（用户原话「在保证完整质量的基础上实行精简，甚至要超出原来的质量」）：硬要求逐条核对去向，缺的补进技能；走完真实课题对比新旧产出，变差的补回。③ 标准档检索先看前 200 条、待确认上限 40 篇，全取回留给严格检索档。取代 2026-11-02「任务书一句不删」。
同日推到其余五套：④ 三套模板的检索步共用一份简报（`litSearchBrief`），论文与学位论文不再默认交 `zotero-sync.md`。⑤ 要先看到数据才答得了的不在开工前问：数据处理的敏感字段、学位论文的检索年限 / 语言 / 预印本都改成看过再问。⑥ G1–G5 只是规范内部叫法，任务书和界面写人话。⑦ 一个决定只批一次，写在哪份产物里就认哪份；跑实验前的授权另算。⑧ 大纲点名的篇有全文就当场精读，「先速读、点名再精读」的省法不变，只去掉退回上一步的来回。⑨ 只有会改变「谁进分析、数值是多少」的清洗规则才问人。⑦–⑨ 来自真实课题走查。
否决：按模型强弱维护长短两套任务书（要双份维护，也说不清该用哪套）。

### 2026-12-25 · 科研模板放进对话后的衔接：先补断点，再减说明

用户让我从头走一遍「模板在对话里」的流程，并要求卡片少说明文字。实测断在四处：模板库开的项目进主对话只剩空输入框；「一起讨论」塞进两千多字开场白、引导卡随之消失；开工弹层把「选哪个文档类」这类选择题也问成「能不能写」；上一步保存后同时出「接下来」和「回头重做」两张卡。
定下：① 模板库开项目仍立即套步骤，主对话接着补设定（`research-onboarding` phase = settings）再邀请第一步；「稍后」「一起讨论」记 parked，空对话里可找回，开工才算办完。② 开场白只写模型想不到的约定，480 字以内；系统约定进 MCP 工具说明，跨 CLI 通用。对照实测（各跑一次）：两千字版没发启动卡，三百字版发了。③ 带选项的决策直接点选即算批准；库里有的技能随「确认开始」启用。④ 接续点看已保存的步骤，指向下一步（`savedStages`）。⑤ 一张卡一件事、一个主按钮，说明进悬停。
否决：主对话直接执行步骤（隔离与审阅会失效）；模板库开项目前先弹设定表单（多一屏，且与主对话设定卡重复）。

### 2026-12-25 · 终端模式补齐：状态、回退、后台任务与聊天同等对待

用户问「选终端模式还缺什么」，要求全部补上。定：① 状态一律取 CLI 自己说的，不要求用户打开会改全局配置的「精确注意力标记」：Gemini、Windows 上的 Grok 读窗口标题，Antigravity CLI、Kimi 在 Windows 上重新接通 OSC 7501——10-25 写下的「Windows 不接」结论下早了，当时只看了 Grok，而且把「应答送不进去」当成了「报告出不来」。② 终端里直接打字发送也留回退快照，靠时间对回提问；认错一轮的后果是多退或少退一轮文件，所以对不上（超过 5 秒）就不给退。③ 放到后台的任务，会话文件里没有结局就写「状态未知」，不猜「已完成」。④ 分叉跟工作界面走；旧对话默认仍先看记录（不为了看一眼就起进程花钱），想直接进终端的给开关。⑤ 按键记录只在 ConPTY 宣告支持后才用，为没测过的 Windows 10 留安全退路。

没做成的：Cursor CLI 既没有事件也没有带状态的标题可核实（本机没登录），终端模式下仍看不出它在等确认；Windows 10 没有机器可测。

### 2026-12-24 · 连接弹层每家一块，由后端规格给、测试锁死

「〈Agent〉怎么用这些模型」有哪几项、怎么说明、在哪条路上生效，收进 `connection_form.rs` 一处，前端照着画。原先前端手写一张表，和注入、写盘各写各的，说明写了「能指定」而没有真正写出去，没人发现得了。现在互锁测试把每家每一项的「设了」和「没设」各算一遍启动计划和写盘计划，变没变必须和规格一致。

取舍：Grok、Kimi 其实能指定子 Agent 模型，但只认全局配置文件，写进去后 Mesa 里别的连接派出的子任务也会发到这条连接的网关，启动时盖不掉，违反「每个会话只走自己的连接」，所以不给入口。Gemini 的后台小任务没有官方设置键，只能改它的内部别名，换版本就失效，也不做。规格见 `docs/conventions/profiles.md`「连接表单规格」，实测见 matrix §18。

### 2026-12-24 · 金丝雀只为 Mesa 用得着的变化报红

最近 60 次运行只有 3 次全绿：各家几乎每天改提示词、给会话文件多记一个字段，指纹逐字比就天天红，七家的基线落后了十几个版本没人看，真问题（Claude Code 2.1.323 改了上下文窗口的默认值）反而漏掉。现在按「Mesa 用不用得着」分两类：提示词文字、多出来的工具与字段、少掉而 Mesa 代码从没提过的，只写进报告并照常前移核对版本；其余才算红。前移时原指纹逐字保留，装好的旧版 Mesa 按指纹逐字比，不受影响。Cursor 原先一项检查都没有也照样前移，改为核对命令行参数与 ACP 握手；一项检查都没跑的不再前移。

### 2026-12-24 · 非 Claude 模型一律替 Claude Code 声明上下文窗口

原先只在「确知且不是 200K」时声明，依据是 Claude Code 对不认识的模型按 200K 算。2.1.323 起它改按 1M 算，于是正好 200K 的模型和查不到窗口的模型都会没压缩就撞上网关上限。现在一律声明，查不到的写 200K：这违反「估值不写进别人家配置」的硬规则，作为唯一例外保留，因为这里不写的后果是 CLI 自己高估，比偏小更坏。新版 Mesa 才开始写的键不算「外部改过」（`global_config::mesa_later_keys`），老用户重新「设为全局」一次才会写进文件。

### 2026-12-24 · 会话选项照 CLI 给的列，MCP 只看状态和重连

模型、思考档、权限档之外的会话选项不逐家写死：ACP 读 `configOptions`，Claude Code 读 `initialize` 回包，认识的写中文，不认识的照 CLI 原文显示，CLI 新加选项不用等 Mesa 更新。MCP 只接「看连接状态」和「重连」；各家也有「在对话里关掉某个服务」的接口，没有接——Qwen Code、Grok Build 会把它写进自己的全局配置，别的对话也跟着少一个服务，开关仍统一在 MCP 页。

### 2026-12-24 · CLI 的「目标」要一直看得见，停止时一并暂停

Codex 和 Qwen Code 的目标会让它们自己一轮接一轮跑，界面因此常驻一条目标条，写明用量，随时能暂停。Codex 实测：中断只停当前这一轮，目标仍是「进行中」，下次一说话又会接着跑，与用户点「停止」的意思相反，所以停止时先把目标暂停。

### 2026-12-24 · 「回退到此步」可以连对话一起退

五家给了退回接口（Claude Code、Codex、Grok Build、Qwen Code、CodeBuddy），接在同一个弹窗里，默认不勾：退对话不能撤销，恢复文件有备份。顺序固定为先对话、后文件，对话没退成就什么都不动。OpenCode 1.x 不接：它退对话时会自己改文件，绕过 Mesa 的逐个勾选、过期检查和回退前备份。会话文件里撤掉的几轮在读取时剔除（`sessions/body.rs`），不改 CLI 的文件；Claude Code 与 CodeBuddy 退回后不落盘，发下一句前由 Mesa 先遮住，那个进程一退就不遮——它自己接回时也不认得这次退回，画面必须和模型看到的一致。Codex 0.180 起退回与分叉都换新文件、旧历史只存引用，读取时逐段接上；删对话前先查有没有别的对话还在引用它。

### 2026-12-24 · 对照 Claude 与 Codex 客户端补设置，外观先行

用户要求对照两家客户端的设置项（含外观），把「建议加」与「可加可不加」的都做。外观定下：① 跟随系统时深浅各选一套，自己存的配色也能选；`theme` 仍是生效值，下游不用知道有没有在跟随。② 「提高对比度」从当前主题的令牌现算，不新增主题块。③ 「动态效果」在运行时改写媒体条件，不给几十条规则各加一份选择器。④ 配色用一行文字分享。明确不做的：审批与沙箱细项、后续消息排队、下一句建议、空闲时自动更新、分支前缀与合并方式、界面字体、代码高亮主题、差异标记样式、指针与图标主题——Mesa 已有等价做法，或选项多而用处小。

其余四组定下：⑤ 发送键可换，「立即发送」始终比发送键多一个修饰键，两者不会撞。⑥ 听写词典在识别之后改写——离线模型（SenseVoice / Whisper）与系统听写都不收热词；中文同音字不猜，只认用户写下的错写。⑦ 一轮做完默认不通知（每回合都发生），由用户选；不加声音开关，沿用 2026-10-29 的定法。⑧ 登录时启动自己写系统启动项，不引插件：只有一条记录，且要拦住开发版登记构建目录里的程序；状态以系统为准，不进设置文件。⑨ 保持唤醒默认仍开，加「只在插电时」；长跑监工是独立进程，随心跳读同一份设置。

同日用户要求「默认显示的过程」照别家客户端分详细程度，定为四档：⑩ 简洁 / 常规（默认）/ 显示思考 / 详尽。「简洁」是唯一管到进行中的一档：不列步骤，由底部状态行说正在做什么；其余只定做完后留多少。十家共用这四档，不按家另设；为此补读 Grok Build、CodeBuddy Code、Gemini CLI 会话文件里的思考，否则做完就没了。换档入口放对话标题 ⋯，不占输入框和状态栏。

### 2026-12-24 · 各家原生通道多给的状态收进快照的 `extras`

后台任务、重试、压缩过程这类「标准协议之外、各家自己发」的东西，统一在 `chat_channel/extras.rs` 转成一种形状，快照只多一个 `extras` 字段，前端不认识各家的方法名。后台任务以通道报的为准，盖过从对话内容推断的状态：起后台任务的工具一返回就算「成功」，只看对话会把还在跑的写成「已完成」。会主动通知的（Claude Code、Grok Build、CodeBuddy）听通知；不通知的（Qwen Code、Codex）每轮结束后问一次，还有在跑的就每 3 秒接着问，都结束了停。没有接口的家不画停止按钮。快照结构同时从 `chat_channel.rs` 拆到 `chat_channel/dto.rs`。

### 2026-12-24 · 提问与 MCP 弹问一律走提问表单

用户要求把各家 CLI 已有、Mesa 没接上的原生体验补齐（「能完善的都做」）。逐家用假网关实测后定下：凡是「请用户选一项 / 填点东西」的请求，不管从哪家、哪个协议来，都收进同一张提问表单（`chat_channel/ask.rs`），不再压成「允许 / 拒绝」——选项都是「允许这一次」时，点允许等于替人选了第一项。必填没答、格式不对时卡片保留；停止这一轮时一律按「不答」回，不让那头的工具干等。认不出的请求明确回「不支持」。Codex 询问能不能用 MCP 工具虽然走同一个请求，按审批画。接口与回包形状见 `agent-integration-matrix.md` §14。

### 2026-12-24 · 上下文卡接各家原生明细，可设自动压缩阈值

用户拿 Claude 客户端的用量卡问 Mesa 能不能接上 CLI 的这些原生功能，拍板「按每一家可以做到的做到尽可能全面」。装得上的九家逐个用假网关实测后定下：① Claude Code、Qwen、Grok、CodeBuddy 的对话开着时直接向 CLI 要分类与明细，不耗额度、不起进程；其余家只给总量，照旧估算。② 自动压缩阈值九家可设，Cursor 没装没测不提供。能随启动带上的只记在 Mesa、不写 CLI 配置；Gemini、Grok、Kimi 官方账号只认自己的配置文件，用户选了并确认才写，这是「CLI 目录只读」的又一处用户显式例外（`conventions/safety.md` 1c）。③ 各家都是启动时读阈值，正在跑的对话要重开才生效，界面直接给「现在重开」。细则与没采用的做法见 `conventions/product-decisions.md`「上下文卡接各家原生明细」，各家接口见 `agent-integration-matrix.md` §16。

### 2026-12-24 · 输入框宠物操作收成三种，摆放记住

用户问宠物与摆件的交互怎么更好，看过五条建议后拍板一起改。问题在于同一个动作有两种含义（点摆件：在右角时换花样、拖远后叫它跑回来），真正的互动藏在 6px 间距的拖拽里；换摆件要逐件轮换；双击误触会改掉全局形象；摆放重启就丢。定下：点宠物逗它、点摆件递给它、右键换东西；单击 / 双击 / 三连击仲裁整套删除；摆件、装备、位置存 localStorage 并在几个输入框间同步（`composer-pet-desk.ts`）；用量刻度尺亮起时只有被拖离右角的宠物才淡退。菜单抽成 `ComposerPetMenu.tsx`。细则与同次否决见 `conventions/product-decisions.md`「输入框宠物操作收成三种」。

### 2026-12-23 · Agent 指令可同步到各家自己的全局指令，默认关

用户问 Codex App 的全局自定义指令会不会和 Mesa 的冲突、各家能不能同步，拍板加开关。定下：① 先把这家自己的全局指令显示出来，重复或相反直接看得到。② 逐家开关、默认关，只写文件里带标记的一段，关掉逐字节还原；这是「CLI 目录只读」的又一处用户显式例外（`conventions/safety.md` 1b）。③ 同步后 Mesa 不再附带共用与专属两段，但每次都读盘核对这条连接实际会读的文件，对不上就照旧附带，宁可重复不可漏发。④ 别处改过那段时不覆盖，由用户选留哪份。⑤ 按连接追加的内容没有对应的全局位置，仍由 Mesa 附带；与「只按系统级发送」互斥；Cursor 没有可写文件，不支持。各家文件位置与实测见 `agent-integration-matrix.md`。

### 2026-12-23 · Agent 指令页默认只留两个输入框和一个「保存」

用户看过当天收成一栏的版本后仍觉得复杂：三个开关、两个下拉、版本备注和预览全摊在一屏。定下：① 先写所有 Agent 共用的，再选一家补充，多数人写完就走。② 三项少用的设置收进「更多设置」，改过的写在折叠标题上；预览与按场景核对合成一处，与历史版本都默认收起，能力不减。③ 会被拦下的提示不进折叠。④ 一次「保存」存完所有改过的 Agent 与连接，版本备注只在「另存为新版本」时填。规则见 `conventions/design-system.md`。

### 2026-12-23 · 主对话去重复：待审只在「待处理」计数，保存后旧回执收成一行

用户走科研流程时指出顶栏「待处理」与「清单」像是重复、主对话卡片堆得乱。定下：① 两个入口都留，「待处理」管所有项目里要你拍板的事（含待审成果），「清单」的数字只算本项目待确认与缺全文的文献，同一件事不两边计数。② 同一工作区保存成功后，之前已了结的回执收进「已保存」卡的「之前 N 条」，只改显示不删记录；等你回答与状态未知的不收。③ 空态下所有卡片与输入框同宽，卡片只留外框。

### 2026-12-22 · 项目连续性第二轮：不等试用结果，七项一次做完

原方案要等第一轮试用后再决定后续七项，用户拍板改为一次开发完、最后整体验收。做法上定下：① 影响清单加「图与数据」，只报有记录的，没有记录就写没有记录。② 局部补做是跟进链里的一种授权，落到具体段落，越界只标出来。③ 保存时记下生效规则，规则变了只列出旧规则成果。④ 用途由作者签字时一次选定，不逐条填表、不由 AI 标。⑤ 回主对话的小结离开 4 小时以上才出，读不全不出。⑥ 引用到原文的跳转要稿件、行号、引用键同时对上，找到原句不等于支撑结论。⑦ 模板库与成员设置写实际生效的 AI 与来源。共同边界不变：不判断科学结论、不自动停任务、不自动改稿、不新增常驻面板、不给旧数据补「已通过」。「扩展到编程、数据和办公」没有具体内容，这次不做。细则见 `docs/conventions/pipeline.md`。

### 2026-12-22 · 模板库统一叫「模板」并精简，新建项目不露内部文件名

用户看过走查结论后点名改三处。① 页面早已改名「模板库」，页内与各入口还在说「专家团 / 团档案 / 我的团 / 我的任务包」，同一份东西四种叫法。现在统一为 **模板**：分「研究流程」「岗位协作」「我的任务」三栏，按钮是「用这个模板开项目」「用到已有项目」，项目类型里的「专家团」改叫「科研项目」。旧词只留作命令面板与设置搜索的别名；代码标识与项目数据不改名。② 卡片与右栏重复的统计、选中态的三重强调、每张卡的「未实测」一并撤掉，规格见 `docs/conventions/codex-style-ui.md`。③ 新建 / 添加项目弹窗只说会发生什么（新建文件夹、新增一份项目设置、已有文件不动），不写 `.ccode/project.toml`、「身份卡」「登记」。

### 2026-12-22 · 走查后的四处收口：签字栏以步骤为主线、并排一步到位、连接页只标异常

用户看过全部页面的走查结论后同意继续改，新对话首屏明确保持现状（概览卡不动）。定：① 右栏「任务与清单」最上面是**研究步骤**，其余区块往下排；指纹、写入根、哨兵、台账这类内部词不上界面，需要追查的版本标识放悬停。② 点「并排」必须当场看到两段对话并排：窄窗下桌上只有这两段就直接用多栏视图；桌上还有别人而放不下、或桌已满时，只并排这两段、不改成员名单（`planSplitPair`）。「宽度只在自动模式下决定栏数」不变，用户自己切的列表 / 多栏仍优先。③ 连接行撤掉 12 月随四态就绪加上的常驻胶囊，回到 10-31「只说要人处理的例外」；四态胶囊只留在上手向导。④ 用量页花费图例按 Agent 合并官方订阅与 API 两行，拆分写在悬停里。

### 2026-12-22 · 科研裁决对应到版本，上游改判提示复核但不自动停任务（项目连续性第一轮）

交接摘要只在没有正式保存时写范围、且不写判定，换模型接手后退回过的步骤看起来像已验收；跟进链只比较文件内容，作者只改裁决、文件不变时没有任何提示。定下两条规则：① 裁决先对应版本再写给下游——正式版被退回、新一轮候选被退回、归属待核对三种分开写，只保存未裁决用来源字段标出，**不新增判定值**（否则现有界面会当成退回）；② 开工快照同时记上游裁决，进行中、检查交付时、下一项开工前比较，沿用「继续旧目标 / 按新版重开」，不自动停任务、不改稿，同一次改判选过继续后不再提示，旧快照写明无法比较。**不做**规则版本关系与逐项影响追踪。细则见 `conventions/pipeline.md`。

### 2026-12-21 · 侧栏探出改为贴边完整侧栏悬停预览，撤除顶部灵动岛与割裂选项目芯片（用户拍板）

用户反馈图标态下探出面板与图标栏/圆角画布之间存在空隙，且完全隐藏侧栏时顶栏左上的「选项目」芯片与居中灵动岛里的「最近对话」切换器相互割裂，并确认采用 Claude 客户端式统一交互：① `RailPeek` 改为从窗口最左沿（`left=0`、`top=0`、`bottom=0`、无空隙）无缝滑出**完整侧栏**（复用主入口 `新对话 / 新项目 / 专家团 / 对话管理` + 完整 `ProjectTree` + 底部设置与用量操作坞，右缘 1px 发丝线与柔和层级投影）；② 顶栏左上侧栏图标（`PanelLeft`）在展开 / 图标 / 完全隐藏三态下均常驻，图标态与完全隐藏态悬停该图标（或图标栏项目与对话区 / 隐藏态左边缘 / `⌘0`）即无缝预览完整侧栏，点击直接固定展开；③ 彻底撤除顶部灵动岛（`TopNavCapsule.tsx`）、岛内对话切换器（`ChatSwitcher.tsx`）、岛上跑完播报（`run-announce.ts`）、顶栏项目芯片（`TitlebarProjectChip` / `useProjectSwitch` / `ProjectSwitchPanel`）以及前后端 `nav_capsule_*` 设置项与样式（旧 `settings.json` 含历史字段由 Rust `#[serde(default)]` 无损忽略），运行活动摘要统一由顶栏 `RunActivityButton` 承担。

### 2026-12-18 · 侧栏项目行统一整行只开合，团项目展开首行常驻「主对话」入口（用户拍板）

此前侧栏项目行把左侧文件夹图标/空白处做成开合、项目名做成调用 `openProjectMain`，导致用户想展开查看项目历史对话时点中项目名就会直接触发 `create_blank` 新开一段空白主对话，尤其对普通对话文件夹极易误触。经用户确认采用方案一：① `ProjectTree.tsx` 中所有已添加项目行（`row.project`）整行点击统一只做展开/收起（与「随手聊」、悬停折叠箭头及同类桌面客户端保持一致），新建普通对话统一走行尾 `＋`；② 团项目（`projectKind !== "chat"`，即科研流程/编程/日常工作）在展开后的子列表首行常驻显性「主对话」入口（`data-rail-main-entry`，点击走 `onSelect` → `openProjectMain`），当主对话标签已打开或已置顶在 `pinnedRows` 中时自动复用现行不重复渲染；③ 普通对话文件夹（`kind === "chat"`）展开后不加「主对话」行，按需经 `⋯ → 请专家团进来…` 或专家团页接入；专家团页「用这个团开项目 / 请进已有项目」与顶栏「协作」入口保持不变。

### 2026-12-18 · 输入框栖息宠物补齐三项克制纯像素创意（任务情绪反应 + 极低频自主小动作 + 连敲火星与深夜暖灯）

在保持零对话气泡与纯像素锐利轮廓的前提下，用户拍板落地三项克制创意（不引入养成数值或常驻弹窗）：① **任务结果纯像素情绪**：`ChatComposer` 递增 `sendBeat` 驱动发出消息瞬间短暂抬头探望（680ms `peek`），`running: true → false` 正常收尾轻蹦并闪 1.35s 像素 `✓`（`PetOutcomeBadge`），`ChatSurface` 透传失败/限流/连接故障标识与本地发送报错统一驱动 2.2s `oops` 飞机耳与像素 `!`；② **极低频自主小动作**：清醒空闲 2–3 分钟（`nextAutonomousDelayMs`）在未开启减弱动态时偶发执行 1.15s 原地伸懒腰或沿框顶 28–56px 慢走观望再归位（`pickAutonomousAction`），任何打字、运行、拖拽、右键菜单、退让态或打盹均立即让位；③ **连敲火星、深夜暖灯与长闲置睡眠**：装备小键盘时 `nextKeyBurstState` 在间隔 ≤190ms 连敲满 6 下后每 3 下偶发蹦出 420ms 极细像素火星，深夜 23:00–05:59 活跃写稿或跑任务且未手动切摆件时 `resolveAutoHabitatProp` 自动由星月切为带微弱暖晕的小台灯陪读；同时将自动打盹改为常规 10 分钟长时间未工作、深夜 2 分钟闲置（`resolvePetIdleSleepMs`），并在窗口 `focus` / `visibilitychange`、切回对话页或切换会话时立刻唤醒招手并重算计时；同步将纯像素 SVG 图元外抽至 `ComposerPetArt.tsx` 守住单文件行数上限。

### 2026-12-18 · 输入框栖息宠物撤除常态对话气泡，收敛为纯像素动作 + 右键精简菜单（用户拍板）

用户希望输入框栖息宠物保持简洁克制、不每次互动都弹出遮挡对话的气泡窗口（参考 Claude 像素宠物风格），拍板采用方案一：① 移除 `ComposerPet.tsx` 中的常态对话气泡卡片（`.ccode-pet-bubble`）以及 `composer-pet.ts` 中仅服务于气泡的文案导出（`composerPetLine`、`habitatPropLine`、`PropDropOutcome.line`）和无用 `effortHigh` 透传属性；② 单击回弹、双击换装、三连击极光发光、拖拽散步及五件摆件递送均保留纯像素动作反馈，平时零弹窗；③ 将「换装 / 换摆件 / 收键盘 / 收台灯 / 回右角 / 隐藏宠物」收纳为右键宠物呼出的精简 `role="menu"` 浮层（`.ccode-pet-menu`，点击菜单项、点击外部、按 `Esc` 或退让时立即关闭）。

### 2026-12-18 · 侧栏左下角菜单「技能」与「MCP」收拢为单一「工具库」入口（用户拍板）

因技能页与 MCP 页已共用 `ToolLibraryHeaderBar` 顶栏在「技能」与「MCP 服务」间一键互切，侧栏左下角「设置 / 设置与工具」弹出菜单（`RAIL_TOOL_ITEMS`）不再并列重复列出两行，统一收拢为单一 **「工具库」** 入口（`matchPages: ["skills", "mcp"]`）：在任一子页停留时菜单均高亮「工具库」，再次从左下角点击时自动回到本会话上次停留的子页签（默认进入「技能」），同时完整保留 `⌘5 / ⌘6`（`Ctrl+5 / Ctrl+6`）页面快捷键、顶部隐藏态灵动岛、命令面板检索与各深链直达 `skills / mcp` 不变。

### 2026-12-16 · 科研重复日常入口成批退场、统一跳转归宿与历史只读兼容（T19 / A42、A43）

在科研主对话重设计 R5（T19a–T19d，验收 A42、A43，并对齐下一阶段 `Mesa-Next` §02/§06 归宿）中完成七类重复日常入口退场与核销：① **全前端跳转收敛与缺失目标保护（T19a）**：新增纯逻辑规划器 `project-route-plan.ts` 与运行时派发器 `project-route.ts`（`navigateToProjectDestination`），将收件箱、通知、对话管理、技能页、用量页、商量对话开工、审阅合并后续动作及新建科研项目等 34 处日常跳转统一收敛至 `terminal` 主对话与右栏模块（`overview / checklist / files`），编程与日常目标项目完整保留各自专项工作面；旧深链指向不存在或已移走的项目目录时经 `path_exists` 校验拦截并提示重新定位，严禁静默新建同名空目录或空主对话，步骤已删除时回退至主对话概览并给出说明；② **日常流程步进器与科研文件页签退场，保留高级流程编辑可达（T19b）**：`projectSurfaceTabsForMode("research")` 下线日常 `files` 页签（旧 `filePreviewReq` 自动转入主对话右栏预览，`ProjectFilesView.tsx` 保留供编程/办公项目及后续 `R07` 复用），科研项目管理面默认经 `ResearchAdvancedFlowGate` 呈现主对话直达卡并将步骤增删重排、模板切换与交付合同收纳为「高级流程编辑」（主对话顶栏「更多（⋯）→ 高级流程与项目设置」与「项目设置 → 打开高级流程编辑…」一键展开）；③ **成员与专家团对齐任务偏好及研究模板与协作预设（T19c）**：项目内「成员 / 科研步骤成员」统一更新为「任务偏好 / 任务级偏好」，严守 `step:<步骤名>` 绑定槽、权限档位、额外专家上限与自动协作每日 3 单上限不变，专家团页定位对齐为「研究模板与协作预设」（兼容后续 `R22` 专家团库）；④ **桌面独立助手面板与旧研讨发起弹层退场，保留历史只读与手机桥接（T19d）**：移除 `ConsultStartDialog.tsx` 及后端死命令 `consult_create / consult_cost_stats`，遗留 `openConsult` 经 `independent-review-seed.ts` 转接拉起 T16 `IndependentReviewModal`，既有 `.ccode/consults` 历史继续在「协作 → 历史研讨记录」与对话页只读回看并支持带回任务书；桌面 `openAssistant` / `toggleProjectAssistant` 经 `main-chat-prefill.ts` 转入主对话草稿，`ProjectAssistantHost` 完整保留飞书、手机工作台、桌宠与派活回音后台桥接，仅在 `openAssistantHistory` 时以只读历史与诊断模式渲染旧问答（零独立付费调用）。

### 2026-12-16 · 右栏可扩展项目概览、主对话定时草案原地确认与睡眠漏跑不自动补跑

在科研主对话重设计 R4（T18，验收 A40、A41，并对齐后续 R28 扩展）中落定项目概览与定时处理的四项边界：① **右栏可扩展「项目概览」面板**：右栏标签体系新增 `overview` 模块（`ProjectOverviewPane.tsx` + `project-overview.ts`，由标题区项目名旁「概览」与右栏「＋ → 概览」复用同一右栏打开），按开放分区描述符排列目标、阶段进展、T05 `useResearchChecklist` 同源资料计数、已确认最近决定（仅限 `project_memory` 有效未过期条目与 `acceptance-log` 正式验收记录，排除模型推测）、T17a 需重核成果、带时区与 AI/联网/预算风险标签的定时任务以及人工事项，全局 Token 用量与活跃度热力图不进入项目概览；从概览打开文件、处理人工事项或采纳定时巡检结果均在当前工作空间原地完成并支持关闭回原处，处理完成后向主对话写入 T11 原生 Mesa 状态回执，后台刷新不抢主对话输入框焦点且不覆盖编辑草稿；② **主对话定时草案原地编辑与幂等单次创建**：`MainChatActionCards` 中的 `schedule_draft` 受控卡片及用户显式周期跟进消息（仅匹配 `role === "user"` 纯文本）统一在主对话原地渲染 `ScheduleDraftCard`，取消 0 次建单，确认经 `coalesceMainChatActionExecution` 与幂等键合并严格只建 1 项并展示时区与下次运行；③ **最小差异修改保护既有授权**：原地修改定时任务通过 `buildMinimalScheduleUpdatePatch` 仅提交用户实际改动的字段，未触碰的 `grant`、连接、模型、跟进策略与筛选条件原样保留；④ **睡眠或关机漏跑只报告不自动补跑收费任务**：`scheduler.rs` 检测到 `missed_asleep` / `missed_closed` 时不再自动拉起无头收费模型补跑，而是记入待确认漏跑报告并由 `schedule_missed_resolve` 交用户显式选择补跑一次或忽略。

### 2026-12-16 · 按选定范围建立补料跟进链、逐项授权越权拒绝与开工输入快照冻结

在科研主对话重设计 R4（T17b，验收 A39）中落定补料影响清单跟进执行与输入冻结的四条硬规则：① **复用 `step_loop` 按勾选范围幂等建链**：不另建任务引擎，`ReworkDraft` 新增可选 `anchor_saved_at`（衔接已采纳正式版本的首跳就绪判定，同时保持既有 `chainNext / chainWhere / reworkPath` 语义），新增 `src-tauri/src/research_followup.rs` 与前端 `src/research-followup.ts` / `FollowupChainStatusPanel.tsx` 承接 `MainChatImpactCard` 勾选结果，仅为用户勾选的项建立跟进链并对同一 `sourceVersionId` + 勾选集合幂等防重；② **逐项授权白名单与越权拒绝**：授权严格按项生效——只批准「补读」与「检查大纲」时，`chain` 绝不含初稿步，Rust 层 `research_followup_validate_action`、`research_followup_start_step` 与 `research_followup_complete_check_step` 对未批准步骤、`manuscript/*` 全文改写及任何外发/分享/投稿操作一律返回越权拒绝，且「检查大纲」（`outline_check_only`）仅允许产出 `outline-check.md` 检查结果（工作区内若篡改 `outline.md` 原文或 `manuscript/*` 正文同样拦截结案）；③ **每项开工冻结输入快照，运行期上游再变不静默替换**：每项开工时经 `step_loop::claim_chain_at` 认领并将当时实际消费的上游输入（清单、笔记索引、引文库、大纲与 Git HEAD / 验收版本）冻结为 `.ccode/local/followup-snapshots/<reworkId>/<workspace>/attempt-<n>/` 与工作区 `.ccode/local/frozen-inputs/` 快照；执行中项目根上游再更新时，原冻结快照字节保持 100% 不变，主对话面板展示差异并由用户显式二选一「继续旧目标」（`keep_frozen`）或「按新版重开」（`restart_with_latest`，保留旧快照历史并新建 `attempt-(n+1)`）；④ **禁自动保存候选与顺序验收门禁**：各步候选完成后绝不自动调用合并保存，必须等前一项产生新的正式审阅验收记录后才解锁下一项已确认范围开工。

### 2026-12-16 · 补料采纳前后正式数隔离、文献版本差异优先级与只读下游影响清单

在科研主对话重设计 R4（T17a，验收 A37、A38，并为后续 R27「成果过期」预留通用接口命名）中落定补料版本对比与下游影响推算的五条硬规则：① **采纳前后正式数隔离（A37）**：项目根存在已采纳正式清单 `papers/included.json` 后，活跃补料副本未正式采纳前，`ResearchChecklistSnapshot`（顶栏「清单」与右栏「任务与清单」同源）、主对话 `MainChatImpactCard` 与 `main_chat_project_context` 的正式篇数一律保持项目根正式版本（如 104 篇），候选差异另行单列（如「候选比正式多 15 篇，待审」），采纳登记成功后才切换为新正式版本（如 119 篇）；② **历史基线提取与无猜测「无法判断是否最新」**：后端 `src-tauri/src/research_impact.rs`（`research_version_diff` / `research_downstream_impact`，`async fn + spawn_blocking`）复用 `.ccode/acceptance-log.jsonl` 中的 `pipeline_merge` 提交号经 `git_exec::run_timed`（自动注入 `GIT_OPTIONAL_LOCKS=0` 只读）读取上一版 `papers/included.json`；缺少验收记录、Git 仓库或提交对象时明确返回 `freshness = "unknown"`（「无法判断是否最新」）与具体原因，绝不猜测；③ **记录比对优先级与双端共读夹具（§08 / A38）**：严格按「稳定记录标识 `id` → 归一裸 `DOI` → 引用键 `bibKey`」匹配，分为新增、补齐（原本仅摘要、现结合台账与 `match_papers_pdfs_readonly` 确认已有全文，属资料状态变化不计入新增）、删除与未变（未变文献提示复用既有笔记）；标识冲突（如 DOI 相同但引用键不同）及无一致标识而仅标题或 PDF 文件名相同的疑似同篇线索一律列入 `ambiguous`（「需你确认」），禁止自动合并；前端 `src/research-impact.ts` 与 `src/step-loop.ts`（`notesFollowupIds / notesDroppedIds / catchUpProbes`）对齐同一核心并共读 `tests/fixtures/research-impact-f2.json`；④ **只读下游影响定位与科学结论边界（A38）**：采纳后按项目步骤声明输入与实际产物分「精读笔记 / 大纲 / 稿件」三组定位新增待读、补齐待复核原笔记、被删记录残留笔记与 `references.bib` 行号及在大纲与稿件中的具体引用行号（支持点开跳转，文件缺失/改名或记录无引用键证据不足时显式说明，新笔记对文字结论仅标「建议人工复核」不宣称机械判定科学影响），全程零修改任何笔记、大纲、稿件或 CLI 会话文件且出站文本经 `redact_sensitive_text` 脱敏；⑤ **跟进范围默认勾选边界**：建议跟进项默认仅勾选「精读新增」与「补读并复核」（「检查大纲」「检查初稿引用」默认不勾），T17a 仅在前端记录用户勾选范围供 T17b 建立跟进链消费，不伪装成已开工。

### 2026-12-16 · 独立会审绑定目标任务书、结构化意见冲突核对与单次 CAS 写回

在科研主对话重设计 R4（T16b，验收 A36）中落定会审结论回写任务书与旧研讨历史跳转的四条硬规则：① **目标任务书与基线版本绑定**：`IndependentReviewRecordDto` 新增可选 `targetStep` 与 `baselineRevision`（发起会审时在 `project_config_lock` 内读取目标步骤草稿版本并确保基线落入本地历史快照；支持显式选择「不针对任务书」，旧记录缺字段反序列化默认按「不针对任务书」兼容，建议不提供写回、仅提供「放进主对话输入框」且不自动发送）；② **仅从计入的首轮正式意见提取结构化修改**：首轮盲审提示词约定末尾 `mesa-task-edits` JSON 代码块（`section / op / before / after / reason`），新增 `src-tauri/src/review_writeback.rs` 复用 `task_drafts::validate_task_edit_fields` 同口径校验，且严格仅解析台账 `status == "submitted"` 的正式意见（迟到 `late`、重复忽略、缺席 `absent` 回复一律不解析，重算结果保持 `<reviewId>-<slot>-edit-<k>` 稳定 ID，解析不出结构化块的意见回退为仅可放进输入框的文字建议，有限意见场景继续强制剥离「达成共识」）；③ **Rust 权威预览判定、冲突改写重判与单次 CAS 原子写回**：勾选带 `edit` 的建议点「预览写回」（`ReviewWritebackModal.tsx`）时，后端对照当前草稿逐条判定 `applicable / conflict / already_adopted`（冲突覆盖目标小节不存在、`before` 原文已不在或不唯一、多条改同一处、套用后覆盖前序建议等具体原因，并在 `baselineRevision != currentRevision` 时提示「任务书在会审后已被更新」及展示基线快照差异或缺失原因，全量出站经 `redact_sensitive_text` 脱敏）；冲突项禁止直接应用，须由用户改写后重新判定通过或放弃；确认写回（`independent_review_apply_writeback`）仅提交用户最终确认的条目，在锁内按预览 `expectedRevision` 做一次 CAS 演练与原子写入——预览后草稿又被修改或任一条存在冲突均整体拒绝、零部分写入；写回成功后记一条 `source = "review"` 快照（附 `reviewId` 与 `suggestionIds`，支持 `undo_task_draft` 一键撤销并同步回退已采纳标记）、在会审记录写入 `adoptedSuggestions`（再次预览显示「已采纳」不可重复写入），且绝不改动模型自写的 `.ccode/local/task-proposals/<slug>.json`；④ **旧研讨历史次级入口**：「协作」菜单次级新增「历史研讨记录」（`LegacyConsultHistoryModal`），复用 `consult_list` 列出本项目旧研讨并经 `showConsult` 打开原 `ConsultView`（记录可读、「带回商量」照旧可用，旧入口待 T19 统一退场）。

### 2026-12-16 · 独立会审本体、首轮盲审台账（`first_valid_wins`）与跨会话单通道统一送达

在科研主对话重设计 R4（T16a，验收 A35）中落定独立会审与跨会话统一送达的五条硬规则：① **「协作」菜单收敛与项目隔离**：新增 `CollabMenuButton.tsx` 与 `IndependentReviewModal.tsx`，顶栏协作入口收敛为「加入已有对话、邀请新模型、独立会审」三个主动作（原有编队预设与常用桌保留于次级入口，旧研讨 `consult.rs` / `ConsultView.tsx` 数据与入口原样不动），默认锚定当前主对话，`filterProjectCandidateTabs` 严格只列本项目对话、不预勾其他项目且不强制编程角色；② **独立 `reviewId`、只读硬锁与 `.ccode/local/` 脱敏持久化**：新增 `src-tauri/src/desk_broker/review.rs` 与 `review_barrier.rs`，每场会审签发独立 `rev-*` 标识（不再拿 `deskId` 充当盲审轮次 ID），问题、共享材料相对路径、成员、20 轮上限与预算、意见台账及结构化结果全部经 `redact_sensitive_text` 脱敏持久化至项目根 `.ccode/local/independent-reviews.json`（关窗重开可查）；所有 `reviewer` 席位创建与运行期 `desk_adjudicate_tier_change` 均硬锁 `discuss` 只读，任何升为可写的请求直接拒绝；③ **首轮盲审后端屏障（含拦截主持转发）**：`stage == "round1_blind"`（用户点击授权进入质疑或汇总前）期间，Rust 在 HTTP `/read`、`/send` 及手动转发校验 `independent_review_check_forward` 中硬拦截任何跨栏读取首轮评审意见，并禁止主持在首轮结束前将一位评审的意见转发或二次夹带投递给另一位评审；④ **意见计数口径定为 `first_valid_wins`（保留首条正式提交）与「有限意见」禁声称共识**：前端废除 `Boolean(lastReply && !busy)` 推断，改按真实回合完工与中断事件驱动 Rust 台账（前后端共读 `tests/fixtures/independent-review-cases.json`）——同评审同轮重复回信保留首条正式意见并递增 `duplicateIgnoredCount`（只计一次），用户推进阶段后才到的回复标 `late`（迟到，不进本轮结论），中断/超时/失败标 `absent`（缺席，丢弃半截残留文字）；结果卡（共识、分歧、文件位置证据、供 T16b 写回任务书的稳定 ID 建议修改）在有效 `submitted` 少于总评审数时强制标 `isLimitedOpinion = true`（「有限意见」）并列出缺席者、清空 `consensus` 且机械剥离任何「达成共识」字样；⑤ **跨会话单通道统一送达与失败不改道**：新增 `src-tauri/src/unified_delivery.rs`（`messageId + 发送方 + 接收方 + 通道` 与 `pending_approval / delivered / undelivered / withdrawn` 四态），双方同属活跃协作桌成员时唯一走 `desk`、否则同项目唯一走 `project_mail`，按 `messageId` 前后端幂等去重防双发；投递失败时明确标 `undelivered` 并在顶部 `UndeliveredMessagesBanner` 显示「未送达」及脱敏原因，绝不自动改走另一通道重发，同时兼容 `.ccode/outbox.jsonl`、`mail-state.json` 与消息撤回。

### 2026-12-16 · 科研主对话带着项目进展接续、Rust 权威勾选项拼装与接续成功才切主指向

在科研主对话重设计 R3 收尾（T14b，验收 A31）中落定主对话换模型接续与交接隔离的四条硬规则：① **8 类权威枚举与默认勾选边界**：新增 `src-tauri/src/main_chat_handoff.rs`（`main_chat_handoff_items`）与前端 `src/main-chat-handoff.ts` / `MainChatHandoffPanel.tsx`，仅在已登记科研项目 `project-main:` 主对话选定接力目标时原地展开「带着项目进展接续」勾选面板，按「1. 已确认的项目目标与限定条件、2. 当前任务与正式版本（T13 + 核验记录 + 上游验收）、3. 可引用资料（项目登记资料与已保存成果逐份独立）、4. 未解决问题（待处理人工事项、人工请求、单列标明非有效结论的「待重新确认」知识）、5. 禁止范围（「不做」类知识、保护路径与项目规则）、6. 相关会话链接、7. 上段对话摘要（`relay_brief` 整体可取消条目）、8. 未确认推测（待决提议与模型推断）」返回稳定确定性 ID 与 Rust 脱敏摘要；默认勾选第 1–7 类，第 8 类默认不勾选并标「不会写进长期知识」（绝不写入 `.ccode/memory.md`）；② **前端只传勾选 ID、Rust 重新读取拼装且未勾选项零泄露**：`relay_prepare` 新增可选参数 `project_handoff: Option<ProjectHandoffRequest>`（不传时行为与既有接力逐字一致，非科研项目与普通聊天不出预览面板、不传该字段）；前端确认时仅上传 `includeIds`，绝不上传正文，由 Rust 按 ID 重新读取本地事实（已确认决定保留完整原文与确认来源/版本号）并脱敏落盘 `.ccode/handoff-*.md`，对取消勾选的第 3 类资料同步从对话轮次记录、工具变更文件与 Git 状态中清洗剔除，确保未勾选条目在交接简报与接力抬头中零出现；③ **只有接续成功才切主指向，失败完整回退且历史可回看**：新模型拉起失败或用户取消时，标签完整恢复原会话身份（`agentId / profileId / model / sessionId / sessionFile / runId / linkState`），`relay_links.child_session` 保持空值，已落盘简报保留供重试，`decideProjectMainAction` 自动跳过未落盘的 `failed` 空壳 Run 继续命中原主会话；接续成功后新 `project-main:` Run 绑定新 `sessionId` 成为唯一最新主会话（旧会话不被误认），时间线顶部 `ChatRelayCard` 直接提供「查看原对话」打开前序旧会话；④ **大文件减负**：自 `TerminalView.tsx` 无损外抽公共状态与动作接口至 `src/terminal-view-types.ts`（`TerminalView.tsx` 由 9641 行降至约 9417 行，止血上限由 9650 下调至 9430）。

### 2026-12-16 · 科研主对话零污染受控工具集、Rust 权威操作卡校验与并发派活防重

在科研主对话重设计 R3（T14a）中落定主对话承接项目诊断与动作提议的五条硬边界：① **零污染挂接与说明包回落（A31）**：已登记科研项目 `project-main:` 主对话在 `pty_spawn` 时按 CLI 零污染挂接 `mesa_helper assistant-mcp --mode main-chat`（Claude Code 走临时 0600 `--mcp-config` 并在通道关闭时立即清理；Codex 走 `-c mcp_servers.mesa.*`；OpenCode 走进程内 `OPENCODE_CONFIG_CONTENT` 合入 `mcp.mesa`；Kimi / Antigravity 官方 / Gemini / Qwen ≥0.28.4 / CodeBuddy / Grok / Cursor 原生 ACP 走 `session/new|load|resume` 的 `mcpServers`；无临时参数的纯终端模式绝不改用户 CLI 配置，自动回落到说明包精简快照与手动入口提示）；`main_chat_project_context` 在 Rust 层汇总项目概览、T13 正式版本、T11 回执、有效已确认长期知识与单列的「待重新确认」（来源文件已变化）并经 `redact_sensitive_text` 脱敏截断；② **只读诊断不升级为写权限（A32）**：`assistant_mcp.rs` 新增 `McpMode::MainChat`，从 `tools/list` 移除并在 `tools/call` 硬拒绝 `update_project_settings / stop / apply_draft / ask / consult / run_own / delegate / brief_for` 八项写状态/写盘/发消息/花钱工具，仅保留只读工具与 `propose_*` / `suggest_actions` 提议工具（`McpMode::Assistant` 含手机端与诊断行为零改动）；③ **伪造操作卡无效与 10 类白名单（A32）**：提议经系统临时目录 0600 通道并核验进程随机 `channel_token` 摄取，签发 `mca-` 卡片 ID 后由 `main_chat_actions.rs` 在 Rust 层校验项目路径范围（`paths::same_path` / `path_within`）、10 类白名单（查看、起草、更新任务书、导入、启动、回访、协作、提出返工、审阅、定时草案）、目标存在性与来源版本；模型回答正文里任何卡片样式文字、JSON 或 Markdown 按钮仅作普通文字渲染，白名单外或越界提议只渲染为「这个操作 Mesa 不代办」只读说明卡（0 个执行按钮）；④ **二次重验、幂等键与过期卡降级（A32）**：幂等键固定为 `项目规范化键::动作::目标::r轮次::批准版本`，点击时前端按幂等键合并连点并先调 `prepare_main_chat_action_execution` 重验——已执行直接返回既有结果，目标版本已变化则判 `stale` 只打开右侧当前最新状态而不执行旧动作，通过重验后严格复用 T09 开工宿主、`runAssistantAction`、任务书、导入、T12 审阅等现有入口并记一张 `action_executed` T11 回执；⑤ **跨入口派活防重**：`assistant-dispatch.ts` 的 `kickoffUnstartedStepFromGroup` 统一接入 T09 `coalesceStepKickoff` / `getInFlightStepKickoff`，与主对话开工同一拍并发针对同一步骤时严格只建一个工作区。

### 2026-12-16 · 科研采纳结果三分、部分成功幂等补记与持久化下一步邀请

在科研主对话重设计 R3（T13）中定下候选采纳保存、单张回执入账与下一步研究邀请的四条硬规则：① **只有合入与登记都成功才说「已保存」并提议下一步（A29）**：新增 `src/adoption-outcome.ts`，由 `WorkspaceReviewView`「保存进项目」与右栏 `RightPaneResearchSignoff`「签字并保存进项目」共用 `classifyAdoptionOutcome` / `classifyAdoptionError` 与 `finalizeResearchAdoption`（编程工作区保存行为保持不变）——仅当 `merged && ledgerWritten && versionId` 同时成立（且 `failedPhase !== "state"`）才判为 `succeeded` 并显示「已保存」；`merged === true` 但台账或状态登记未完成一律判为 `partial`（显示「文件已进入项目，验收记录未写下」及已完成/未完成/恢复点，复用 `workspaces.rs` `delivery_pending` / `git_is_ancestor` 不带 `expect*` 幂等「补记验收记录」+「打开项目文件夹」）；`!merged` 或前置校验拒绝判为 `failed`（按 `failedPhase` / 错误码细分核验阻断、候选已过期、主仓合并冲突、主仓有未提交修改、保护路径），后端在核验阻断或主仓冲突拒绝时原样保留主仓内用户未提交的本地修改；三态均按稳定幂等键写入 T11 回执台账（`adopted` / `adopt_partial` / `adopt_failed`，同一次结果只记 1 张，且已存在显式采纳回执时跟进器不再重复补发旧 `completed` 卡）；`partial` 与 `failed` 绝不显示「已保存」、不出下一步邀请、0 次开工；② **S11 下一步邀请卡与仅摘要引用边界（A30）**：仅 `succeeded` 且按项目流程顺序（`resolveNextWorkflowStep`，不硬编码步骤名，末步不出邀请）存在未采纳后续步骤时在主对话挂载 `MainChatAdoptionInviteCard`，展示正式版本（含 T12 `v<n>` + 短哈希 + 保存时间）、本步成果计数（检索步复用 T05 `to_fetch_progress_readonly` + `papers/included.json` 同源纳入/全文/仅摘要篇数，其他步只列可核对产物不编造）及仅摘要边界（「以下 N 篇只有摘要，只能引用摘要层面的结论」+ 可折叠题名列表）；③ **项目根持久化、重开计数重验与一次性处理（A30）**：在 `main_chat_receipts.rs` 同锁扩展 `.ccode/local/adoption-invites.json`（`record_adoption_invite / get_active_adoption_invite / resolve_adoption_invite`），关窗重开后卡片与保存快照保持一致；重开时重读项目根当前计数，不一致时显式提示「保存后清单有变化」而绝不悄悄篡改原快照数字；点击「讨论下一步任务书」（经 T08a `seedTaskDraftIfEmpty` 原地播种并将正式版本接入 `appendUpstreamAcceptance` 的 `resultVersion` 与 `research_quality::upstream_acceptances_at`）、「确认开工」（经 T09/T10 `useStepKickoff` + `KickoffHost` S07 不绕过任何门槛）或「稍后」（仅收起）任一动作即持久化标记已处理，重开不再弹出；④ **大文件只减不增**：外抽 `AdoptionOutcomeBanners.tsx` 与合入后跟进加载函数，`WorkspaceReviewView.tsx` 由 4242 行降至 4195 行（止血上限下调至 4250），`RightPaneResearchSignoff.tsx` 由 1196 行降至 1147 行。

### 2026-12-16 · 统一审阅对象锁、项目根结构化行级批注与发回核对防重

在科研主对话重设计 R3 收尾（T12）中统一科研步骤审阅、行级批注与返工交接的四条硬约束：① **单一审阅锁且绝不静默切换（A26）**：抽出 `src/review-lock.ts`，让 `WorkspaceReviewView` 与右栏 `RightPaneResearchSignoff` 共用同一冻结 `SignoffTargetLock`（固化 `projectRoot / stepName / dataWsId / dataWsPath / runId / candidateId / headCommit / deliveryToken / deliverableHashes / versionNumber`），顶栏展示「正在审阅 · <步骤名> v<n>」（`v` 号取自该工作区审阅记录台账按候选推进的单调版本序号）；切对话标签、调换栏位或在审阅内切文件均不改锁；后台经只读命令 `probe_candidate_live` + `workspace_health` 探测实时状态（不触发 `workspace_review_deliverables` 写新快照或淘汰旧 token），一旦发现工作树新提交、非 Git 成果哈希变化或候选不一致，只展示「审阅对象已变化（原因） · 需重新核验」横幅并提供「载入新版本」「重新核验」，用户显式点击前绝不切换当前所审视图；② **结构化行级批注落盘项目根与无猜测重定位（A26）**：新增 `src-tauri/src/review_records.rs`，在 `project_config_lock` 内经 `ensure_no_symlink_along` 与 `atomic_write` 将批注存于**项目根** `.ccode/local/review-records/<工作区 slug>.json`（工作副本是 AI 可写区，绝不放批注真源；slug 复用 `projects::draft_step_slug` 并与前端 `reviewWorkspaceSlug` 共读 `tests/fixtures/review-workspace-slugs.json` 对账）；条目记录写批注时刻的文件 SHA-256 版本哈希、带前后上下文的定位片段、三类来源（正文划选 / 核验清单 / 侧聊显式「加入本次审阅」）与四态状态，纯函数 `relocateAnnotation` 在目标文件变更后按完整上下文 → 核心片段唯一命中 → 上下文唯一消歧重算行号，0 命中或多处歧义一律标 `needs_relocate`（「需重新定位」）；旧 `review-notes.ts` 保留为「总体意见」，退回时经 `formatCombinedReviewNotesMd` 与行级批注一并拼入工作副本 `.ccode/review-notes.md`；③ **发回前核对、草稿隔离与在途防重（A28）**：科研步骤点「退回修改」先出 `ReviewSendBackPanel` 核对目标会话（默认原执行会话，改选新开会话时复用 `relay_prepare` 按 `(源会话, 目标 Agent, 候选)` 单次缓存生成最小交接简报）、待发批注与当前 `v<n>`，`original` 与 `fresh` 附言草稿独立落槽切换不串，按 `候选 + 意见集合哈希 + 目标` 计算发送键经 `coalesceReviewSendBack` 合并连点并持久化防重，发送后条目标 `sent` 保留历史不删，投递复用既有 `.ccode/review-notes.md` + `buildWorkspaceTerminalRequest` 通道；④ **过期候选禁采纳与大文件减负（A27）**：前后端双重拦截核验后工作树新提交、非 Git 成果变化与候选 id 不一致，重新核验成功后经 `bindCandidateToLock` 更新为新候选 id 再放行 `merge_workspace`；同时自 `WorkspaceReviewView.tsx` 1:1 外抽 `WorkspaceReviewSubpanes.tsx`（`WorkspaceReviewView.tsx` 由 4901 行降至 4242 行，止血上限由 5050 下调至 4300），编程等非科研工作区评审行为零改动。

### 2026-12-16 · 科研主对话纯本地跟进回执、断线凭据对账与 Rust 脱敏状态增量

在科研主对话重设计 R3（T11）中确立主对话后台跟进、状态回执与模型增量同步的五条硬边界：① **回执是 Mesa 原生界面状态而非会话消息**：新增 `src-tauri/src/main_chat_receipts.rs`，在 `project_config_lock` 内按「项目 + 任务（工作区/Run）+ 事件种类 + 来源版本」幂等去重读写 `.ccode/local/main-chat-receipts.json`（保留最近 200 条 + 512 键去重环，防符号链接逃逸），前端 `MainChatReceiptCards` 在主对话时间线上方渲染带 `Mesa` 标识、发生时间、来源链接与动作（去回答/去审阅/解决冲突/核对）的卡片，绝不写入任何 CLI `.jsonl` 会话文件、绝不混入气泡流冒充模型回答；② **单纯跟进零模型调用与有界复核**：`main-chat-followup.ts` 仅从本地运行记录、标签运行态、`help-wanted.md` 与工作区健康度纯函数派生阶段事件（进度变化只刷任务块头部，仅需决定或阶段结束时入账并联动刷新 T03 清单），有本机事件 250ms 去抖即时刷新，缺事件时仅在当前可见未收起且存在活跃后台任务时每 15 秒有限复核，任务结束或隐藏即停表；③ **断线凭据对账与只读核对**：无存活进程时对未收尾 `local_cli` Run 核验 `pty_id_for_run`——有明确退出码或停止/失败原因的标「已停止 / 失败」并展示依据，进程已消失且缺退出凭据（含上次异常退出兜底无退出码）的如实标「状态未知 · 可核对」，点「核对」仅调只读查询重验工作区健康度、会话尾部与运行记录，严禁当成成功或自动补跑/重开会话；④ **状态增量 Rust 脱敏生成与时间线折叠**：仅在已登记科研项目主对话发送非斜杠消息前调用 `main_chat_state_delta` 在后端锁内生成经 `sessions::redact_sensitive_text` 脱敏并按 4KB 截断的 `〔Mesa 状态〕…` 抬头（前端 `useChatComposerRecipient.prepareMainSendText` 只做原样前置拼接，不自拼回执文本），同时标记 `notified_at` 保证每条回执最多附带一次；`ConversationView`、`chat-relay.ts userSaid` 与 `mesa-session-parse strip_mesa_launch_pack` 同口径拆出该抬头，在时间线折叠为小标记且不污染会话标题与历史召回；⑤ **大文件减负**：自 `ChatSurface.tsx` 无损外抽 `NativePlanReadyCard.tsx`（ChatSurface 由 2998 行降至 2746 行，止血上限下调至 2800）。

### 2026-12-16 · 科研主对话同一时间线就地任务块、输入框收件人路由与四态回访防双写

在科研主对话重设计 R3 首项（T10）中定下就地执行、跨会话收件人路由与历史回访的三条硬规则：① **「在这里做」与「新对话执行」同源隔离执行、仅分展示**：正式步骤一律走同一套 `KickoffConfirmDialog` → `startPipelineStep`（`background: true` 在独立工作区运行真实执行会话，绝不偷改主对话 CLI 工作目录或权限），S07 按步骤类型纯函数标出推荐项（批量检索/精读、长计算、独立评审推荐「新对话执行」，其余推荐「在这里做」）；「在这里做」在主对话时间线插入纯前端内存持有的 `InlineTaskBlock`（绝不写入主对话 CLI 会话文件），通过 `session_file_sig` 门控限频只读拉取 `get_session_conversation_page` / `get_session_conversation_rest` 并复用 `ConversationView`（默认展示最近 4 条可展开全部，收起态停止正文拉取仅更新头部真实派生状态，禁编百分比）；② **输入框收件人显式路由与状态变化重确认**：纯状态机 `composer-recipient.ts` 默认绑定主对话，点「补充要求」后显式挂出可移除的「发给 · <步骤名>」标记并派生独立 `draftKey` 实现两边草稿物理隔离；发送走 `sendToWorkspace` 单次后台投递且未勾「持续和这个任务聊」时下一微拍自动回主对话；一旦检测到任务已结束、项目已切换或主对话权限已变化，保留输入框文字并将标记置为「需重新确认」，用户确认前严禁发出或静默落回当前焦点模型；③ **四态回访继续与严禁第二写者**：任务块与右栏清单「正在进行」共用 `decideTaskRevisit` 纯判定——同一工作区执行仍活跃（存活非 shell 标签、`session.live` 或未关闭 `RunDto`）时只展开现有任务块、零新建请求；已关闭且记录完整时接回原会话；已归档或会话文件不可恢复（含换绑 Agent）时先展示含时间的一句话依据，用户点「带交接单另开」确认并经二次并发重验无活跃写者后，才调用 `relay_prepare` / `build_handoff_brief` 生成 `.ccode/handoff-*.md` 脱敏交接简报启动新会话。

### 2026-12-16 · 主对话正式开工共用宿主、按项目步骤防重与缺任务书工作区就地恢复

在科研主对话重设计 R2 收尾（T09）中落地从主对话与右栏发起正式开工的四条硬约束：① **单一开工宿主与全门槛同源**：自 `ProjectGroup.tsx` 外抽 `use-step-kickoff.ts` 与 `KickoffHost.tsx`，主对话 S04「直接开始」、右栏任务书「开工」与项目页步骤卡统一经过 `KickoffHost` → `KickoffConfirmDialog` → `startPipelineStep`（主对话无预热 `workspace_health` 时由宿主在开弹层前主动探测活跃工作区健康以同源计算 `unsavedUpstreamSteps`），「新对话执行」「继续原任务」「在原工作区补写任务书并继续」均不绕过决策硬拦/软暂停、上游未保存门与研究工具预检；② **按「项目 + 步骤」在途防重**：模块级在途表以 `pathKey(projectPath, isWindows) + "::" + (workspaceName || stepName)` 为键合并并发请求，同 tick 双击确认共用同一 Promise，只调一次 `create_workspace`；③ **缺 `TASK.md` 工作区就地恢复与失败可定位**：开工前探测同名未合入 `active` 工作区——若工作树根下无 `TASK.md`（`read_workspace_task_md` 为空），切为「在原工作区补写任务书并继续」并经 `startPipelineStep({ existingWorkspace })` 跳过 `create_workspace` 直接补写 `TASK.md` 后启动，写盘失败绝不拉起 Agent/标签且报错携带 `worktreePath`、界面提供「打开工作区目录」（`reveal_in_folder`）与「重试补写」；④ **后台开标签留在主对话与纯界面状态卡**：主对话/右栏开工派发 `PendingTerminal` 带 `background: true`（`TerminalPage` 已在聊天页时保持当前主对话 activeId 不切走），主对话时间线上方展示可收起的 Mesa 状态卡（标明工作区路径与「进入对话」切换按钮，仅存前端内存、绝不写入 CLI `.jsonl` 会话文件或伪装成模型输出）并自动刷新研究清单。

### 2026-12-16 · 任务书模型提议旁路裁决、改动历史快照与执行中/下轮草稿隔离

在科研主对话重设计 R2（T08b）中定下任务书持续维护的四条硬规则：① **人话直写与模型推断分流**：讨论任务书时，用户明确说出的结论仍由模型写入草稿「已定方向 / 待拍板」；模型自己的推断、额外边界或跨步骤规则变更严禁直写 `TASK.md`，统一写入 `.ccode/local/task-proposals/<工作区名>.json`（主对话与独立商量标签开场白同口径），采用/忽略/撤回状态旁路落 `<工作区名>.state.json`（不改模型原文件），由后端在 `project_config_lock` 内带 `expected_revision` CAS 套用或逆操作（`before` 不匹配零写入）；② **同锁历史快照与连续撤销**：新建独立模块 `src-tauri/src/task_drafts.rs`，每次经 Mesa 写任务书（播种、手动保存、冲突覆盖、采用、撤回、撤销）均在同一把锁内向 `.ccode/local/task-history/<工作区名>/` 存快照（每步封顶 50 份，超出仅裁剪自身目录最旧快照），右栏读取发现磁盘版本偏离末尾快照时自动补记 `external` 并仅轻微高亮最近一次差异，撤销携带当前 revision 走 CAS 且通过 `restored_from_seq` 锚点支持连续回退；③ **执行中版本与下轮草稿物理隔离**：焦点步骤有未合入活跃工作区且根下存在 `TASK.md` 时，右栏区分只读的「执行中的版本」（经校验已登记工作树与固定文件名的 `read_workspace_task_md` 读取）与可编辑的「下轮草稿」，修改草稿绝不触碰活跃工作区 `TASK.md`。

### 2026-12-15 · 科研主对话重设计定案

用户拍板以项目主对话作为科研工作的唯一日常入口，按 R0–R5 分批交付。项目助手桌面独立入口逐步退休，但保留 AI 提议、用户一次确认的执行边界。后台会审只读并受轮次与花费上限约束，研讨并入独立会审。专家团界面改为研究模板与协作预设，绑定槽保持不变。完整规格与 Claude 代码核对调整见 `docs/design-research-main-chat.md`。

### 2026-12-15 · 项目入口收口

侧栏、顶栏、启动恢复与专家团统一走项目主对话。旧项目群和侧栏负责人入口退休，项目档案经项目行菜单进入。签字台锚定项目根，核验与采纳共用提交及交付清单。双模型对抗会审模板直接拉起协作桌，设一位主控与两位盲审专家。

### 2026-12-15 · M4 长跑托管、边算边写与 SSH 远程执行联合定案

经三方三轮对抗评审并对照 `main@1e333851` 源码逐项核实后定案：① **长跑托管与脱离 Mesa 存活口径**：`HostJob` 作为既有 `runs` 账本的一种执行形态（`task_kind = "host_job"`，`execution_kind` 与 `execution_target` 正交，不建平行页面），由独立轻量监工（`--mesa-hostjob <attempt_id>`，Windows 跑版本化 `ccode/hostjob-shim/<ver>/`）托起真实计算并自持防休眠；资源锁物理隔离于 `ccode/hostjobs/locks/`（永不入 `run-leases/` 清扫），监工与负载靠原生高精度启动时间 + `nonce` + 开机时间核对身份，GUI 永不按库内 PID 直接强杀；`runs::reconcile_stale_runs_detail` 统一排除 `host_job`；退出弹窗明示后台计算将继续运行且不放高危停算按钮。② **零 Token 声明式看守与禁自动补跑口径**：彻底不做任意 `status_probe_cmd`，全部使用 Rust 内置声明式只读探针（新增子进程恒为 0）写入 `probe.jsonl`；弹性间隔仅用于监工内零 Token 规则检查，不挂 `scheduler.rs`，睡眠/重启后凡涉及花 Token 唤醒 AI 一律禁止自动补跑。③ **不可变执行代次、边算边写三级诚实隔离与人工精确清理**：每次执行独占创建 `attempts/<seq>-<uuid>/` 跑冻结脚本副本；跨代复用依 `CheckpointReceipt` + 原生 `clonefile()` / `--reflink=always` + `ArtifactRef` / `attempt_artifact_refs`；无 OS 沙箱带 Shell CLI 诚实降级不冒充硬隔离；仅正向登记的 `ManagedScratch` 经人批 `CleanupPlan` 后精确直删并留不可覆盖 `CleanupReceipt`。④ **SSH 远程执行克制边界**：静态解析 `~/.ssh/config`（≤2 层 `ProxyJump`、拒 `Match exec`/`ProxyCommand`/`Include` 等命令执行字段）并锁定摘要，配 10 秒 POSIX 只读体检与钉死 SHA-256 的 Python 3 标准库远端代理 + 独立远端监工；结果先过 R10 外发检查、拉回 `ccode/remote-inbox/<run_id>/` 后最高标 `node_reported`，经本机独立复核才进唯一签字台。永久不做跨屏鼠标接管（推荐 Deskflow）与常驻剪贴板同步。

### 2026-12-14 · M2a 合并门方案 ② 窄版安全试合与唯一工作空间收口

按三方对抗共同签字蓝图（Antigravity + Codex + Claude），在保持「绝不丢失、覆盖、暂存或偷提交用户主文件夹未提交改动」底线下落地窄版安全试合（`workspaces/trial_merge.rs`）：主仓有未提交修改时，必须同时通过九条硬前置（零暂存、`--no-renames`/`--raw` 排除符号链接/子模块/模式变更、路径前缀+大小写无关无交集、新增路径不撞磁盘 gitignored 已有文件、实测 `HEAD` 与 `git merge-tree --write-tree` 树差异并纳入冻结派生产物写回路径、主对话无可写轮、锁内 `capture_git` 拍帧与字节级复查、失败路径禁用盲目 `git merge --abort`）才执行合并，任一条不满足立刻退回现行干净门。同步更新 `docs/conventions/product-decisions.md` 口径 C 说明。

### 2026-12-11 · 聊天层滚动管家、热区隔离与活跃回合实时工具统一设计

复盘聊天层切会话定位、生成中向上翻页手感、长对话虚拟窗口与活跃回合展示后，用户拍板分三阶段做根治性收口：① **单一滚动状态机与逻辑阅读锚点**：新增 `chat-scroll-controller.ts` 收口原分散在多处 `ref`/效应里的贴底锁、程序滚动护栏与「有新消息」胶囊，将「向上滑意图（wheel/pointer/key）」与「距底距离」拆清并加 rAF 回验防底部滞回区间把用户拽回；`reading-anchor.ts` 补齐逻辑消息键锚点（切回会话、隐藏恢复或虚拟窗重建不靠易失 DOM 节点），`TerminalView` 显式透传 `convChangeKind` 彻底避免历史补齐误报新消息；② **滚动装饰与 60fps 流式热区彻底隔离**：刻度轨（`ChatOutlineRailHost`）、底部双层 150ms 渐隐 / 回底按钮（`ChatScrollChrome`）与 60fps 正文/思考双通道吐字 + 1s 耗时计时（`ChatLiveTail`）全数移出 `ChatSurface` 渲染主路径，并补齐 Markdown/图片尺寸缓存与 `virtual-window.ts` 精准依赖、富内容估高、按列宽分桶高度复用和防提前撞顶；③ **活跃回合实时工具与过程行彻底合一（用户拍板）**：`LiveTurnTimeline` 去掉外层圆角卡片框与旋转小圈，直接复用 `ConversationView` 的极简平铺过程行、`DiffView` / `OutputView` 与全屏唯一 `M▁` 五态光标领衔，消除工具落盘瞬间的「搬家换皮」；同时通过共享 `expandedCallIds` 跨落盘继承用户手动展开的工具详情，且用户本轮点开过工具详情时，回合结束保留该轮展开不强收（未点开过的仍自动收成「已工作 X 秒」）。细则见 `docs/conventions/terminal.md`。

### 2026-12-11 · 七套深色主题纯中性去蓝并改为「左浅右深」布局

用户并排对照 Mesa 与 Antigravity / Claude / Codex 桌面端后指出 Mesa 深色整体发蓝发闷，且左侧栏比主聊天区更黑与主流桌面端相反，拍板方案 B 及柔和耐看校准：① **彻底去蓝偏色并校准整体明度**：默认「极简灰蓝」（`neutral`）与「沉浸黑」（`midnight`）全套表面与四级文字归零色偏（`R=G=B`：`neutral` 主画布 `#181818` 对齐 Codex/Claude 柔和深灰、侧栏 `#1c1c1c` 兼顾 macOS 聚焦毛玻璃不发灰，仅钢蓝强调点缀；`midnight` 主画布 `#101010` + 侧栏 `#161616`），「暮紫」「哥特」「灰蓝正红」同步收轻蓝紫底偏色；② **七套深色统一改为左浅右深**：由 `rail < canvas` 改为 `canvas < rail2 < rail < raised < rail-sel`（同步 `theme-swatch.ts`、`TerminalView.tsx` `XTERM_BG_FG`、`custom-theme.ts` 派生规则与 `index.html` 启动深底），浅色主题仍保留左暗右亮；③ `tests/theme-contrast.test.ts` 新增左浅右深与 `neutral`/`midnight` 零色偏硬断言防回潮。

### 2026-12-10 · 科研做图可核查合规闭环（证据包、通用课题组风格卡、声明自动汇总与防重复初筛）

用户提出外部审稿人与编辑对科研图的四项核心核查（数据从哪来、做过哪些处理、像素是否被 AI 生成或改动、AI 用在哪些环节），拍板在 Mesa 现有做图技能与研究记录导出的基础上一次性补齐四块能力、不另起炉灶：① **图级证据包与期刊源数据表**：`figure-forge/scripts/fig_evidence.py` 扩展 `figures/manifest.json`（原始输入 SHA-256、处理参数、人工科学决策、逐面板像素来源分类与照片整体操作日志、软件版本、生成时刻 `output_hashes`），并提供按「一图一文件、每面板一页」导出期刊 Source Data `.xlsx`（无 `openpyxl` 时走纯标准库 OOXML）及 `--origin-pack`（Mac 友好 Origin 三行表头 CSV + 风格参数包，不重投入 Origin 私有 `.opju` 解析）；同步在 `fig_check.py` 补齐数据图「人手改过不覆盖」保护、原始输入指纹比对与面板合规校验，并在 `figure-forge/SKILL.md` 写硬科学判断必问与数据/稿件命名冲突必报；② **通用课题组风格卡**：升级 `style_profile.py` 并共享打包进 `figure-forge`，支持从已有 SVG / PDF / PNG 论文图提取数据图边框、刻度朝向、字体字号、线宽、配色与面板字母风格，同时产出 `theme` + `data_plot` 与即载 `.mplstyle`，并用 `--update` 支持人手调优成品图反哺更新风格卡；③ **桌面端导出打通**：新增 `src-tauri/src/figure_evidence.rs` 接入 `research_export.rs`，使项目设置里的 **AI 使用声明草稿 / 复现包 / 研究过程报告** 自动汇总逐图合规表、中英方法段、代码与源数据可用性声明，并将 Source Data 工作簿与风格卡一并打进复现包；④ **投稿前防手滑图像查重**：新增 `figure-forge/scripts/fig_integrity.py`（写 `.ccode/checks/fig-integrity.jsonl` 并纳入 `SCRIPT_CHECK_FILES`），查稿件重复引用、逐字节重复、8 向感知哈希缩放/翻转复用与子块裁切复用，定位明确为防误用初筛、不替代 Proofig / ImageTwin 专业图像取证模型。

### 2026-12-10 · 国自然与 Blender 内置技能并入一轮真实标书经验，只留可泛化方法

一轮青年基金 C 类标书由两个 AI 并行起草，经文献核验、逐章审稿，并用 Blender 与 SVG 脚本从零生成整套作图素材。用户拍板把其中的写作审校规则与作图管线并入随包技能，但只写可泛化的方法与代码（规则见 product-decisions §一「内置科研技能只沉淀可泛化方法」）。落地：`nsfc-grant-writer` 增小同行审校漏洞清单（低能边自吸收、能量校准、Miller 晶面命名、对照组实测匹配、百分点口径、样品数对位、空气敏感样品、自制试剂验收、模型溶液配制、创新点写法）、他稿逐条交叉核验（Crossref 核 DOI、摘要或全文核转述、重算时效）、无预实验写法、AI 声明与代填红线、函评材料禁令与分工模式；`blender-research` 不往已近千行的 `apparatus_kit.py` / `scene_illus.py` 里塞，另起 6 个脚本组成成套素材批量管线（宿主侧原子几何、按元素合并的原子渲染、介尺度与测量装置工具、素材包模板、逐件子进程出图与白底预览、SVG 图标），并补透明底 transmission、倒角件烘焙中心旋转、透明 PNG 黑底审图、同一 bmesh 循环建上千个球的平方级耗时四条避坑；用户追加要求把本次实操自己踩的坑与设计思路一并写入，故另补素材设计思路、分类审图清单（离子半径、悬空光束不配阴影、阴影贴边放大留白）与卡顿时先看调用栈的排障法。为与函评材料禁令自洽，技能里原先注明来自函评包统计的常态区间保留数值、去掉出处，改称经验参考（用户确认保留此写法，不恢复出处）。课题专属的结构、装置尺寸与配图编号一律不进技能。

### 2026-12-10 · 长对话左侧刻度轨改为「圆点 + 页胶囊」并按页翻

同日定稿的「7 根短线 + 上下 ⋮」实用中暴露三点：短线与圆点是两套记号；窗口跟着当前轮居中，中段连续滚动时亮杠钉在第 4 根、看不出在走；当前与悬停都靠加长表示。用户拿参考图拍板改为一轮一颗 5px 圆点（颜色管位置、大小管悬停），从最新一轮往回每 15 轮切一页、只展开当前页，其余每页一根定长竖胶囊（每侧封顶 4 根），白点在页内逐颗走、出页才整页翻；页外标记仍独立亮在胶囊内侧。被否：按折叠轮数伸缩的雾面软块（整条轨每轮都在伸缩、像第二根滚动条）、定长「⋮ + 滚动余量」（不加标记时同样看不出光标在走）。规格见 `conventions/design-system.md`。

### 2026-12-10 · 长对话左侧刻度轨定稿「极疏短线（7 根大留白 + 上下微点）」与问答书签强调色直达

原左缘提问刻度轨在 60+ 轮长对话下会挤满 64 根 6px 密杠，实测折叠软块在 1:1 全屏距离仍显厚重后，用户最终定稿「方向 2 · 极疏短线」：≤ 10 轮展开为一轮一根 8px×2px 短线（当前 13px×2.5px，12px 行距）；> 10 轮仅在当前阅读位置前后保留 7 根短线，上下更多轮次用 3 颗 4px 圆点省略符（`⋮`）收起（彻底取消灰块），悬停微点浮出极简按天归组的清单卡（同日不拆段）；同时在主聊天、项目群与负责人私聊接入一键问答书签（单键 `mesa.chat.outline-marks.v1` 按会话/标签持久化并支持 `tab → session` 迁移，不碰 CLI 原文件），已标记轮次与普通/当前短线保持同尺寸仅换主题强调色，且窗口外所有标记轮次均独立亮在对应侧微点内侧，一点直达。

### 2026-12-09 · 前端类型改由 ts-rs 生成；Rust 拆子包先试点、复测后再定

用户要求对全仓审计（`docs/audits/whole-repo-optimization-audit-2026-12-09.md` §8）里待拍板的四项给出推荐并交执行，其中两项定为：前端 DTO 用 `ts-rs` 生成、命令名由脚本从已注册命令表生成，并由契约测试守住两边一致，不引入 tauri-specta；Rust 按不依赖 Tauri 的纯逻辑拆 workspace 子包，先以 `mesa-session-parse` 试点。试点实测主包 `cargo test --lib --no-run` 从 7.22 秒变为 10.16 秒，反而变慢，拆下一批前先复测。细则见 `docs/conventions/product-decisions.md` §三同名条。

### 2026-12-09 · 统一派活单公共内核（`agent_dispatch.rs`）全量收口（`desk` / `tell` / `rework`）与协作桌第二、三批闭环

复盘 Mesa 现有跨 Agent 通信路径在密钥拒收、工作账本、`--scope`/`--verify` 核查、中途提问、异常退出恢复与预算护栏上的分叉后，分三批一次收口：① **统一派活单内核 `src-tauri/src/agent_dispatch.rs` 收敛三通道**：协作桌 `desk_broker`、同项目留话 `project_mail::tell`（从原先仅打码照发收紧为含密钥直接硬拒收）与项目群委派单 `delegation::rework`（移除重复密钥检测、补齐可选 `--scope` / `--verify` 契约透传与自动/人工批准双入口写 `runs` 账本）统一走 `agent_dispatch` 校验与 `runs` 建档（`task_kind = "agent_dispatch"`，`internal = true`），且只读 Git 子进程统一走 `agents::resolve_binary("git")` + `-c core.quotepath=false` + `PLATFORM_GIT_CONFIG` 消除中文路径八进制转义；② **子栏中途提问、在途落盘恢复与额度/花费双护栏**：新增 `desk_broker/questions.rs`（`desk ask` / `desk answer` + 栏头用户直接拍板回复，每任务封顶 3 次提问防死循环，超时自动转晚到异步补投）、`desk_broker/persistence.rs`（在途派活单 `0600` 落盘 `<config_root>/desk-deliveries.json`，`shutdown()` 退出转入 `interrupted` 保留，重启后顶条出合并确认条由用户点重派或忽略）以及基于内存缓存套餐余量（`cached_quota_exhaustion_reason`）与会话缓存计价（`sessions_cost_usd_cached`）的目标额度耗尽 429 预检与单桌花费上限（不限 / \$2 / \$5 / \$10）；③ **科研跨厂商盲核编队、只读 `agy` 隔离兜底与按需收桌纪要**：攻关编队自动优先挑选不同厂商连接防同模型自审，新增「科研写稿与盲核 3 栏」（主笔 + 异构盲审 `bib-check`/`stats-check` + 独立分支 `quarto render` 编译复现），只读槽位落到 `agy` 时默认勾独立工作树防非原生模式软只读动主仓，收桌或顶条菜单可生成可编辑的决策与核验纪要，仅在用户点保存时脱敏写入 `.ccode/local/desk-notes/`；同时在 `agent-workbench.md`、`product-decisions.md` 与 `design-collab-desk.md` 正式划清后台无头委派与可见协作桌的唤醒边界。

### 2026-12-09 · Antigravity 官方号经 `agy acp` 物理只读通道纳入进程级只读五家（`INSPECT_AGENTS`）

2026-12-09 在 `agy 1.5.27` 隔离目录实机验证：`agy -p` 非交互模式仍无法限制写盘（`ai::inspect_readonly_args("agy")` 维持 `None` 防误用），而官方 `agy acp` 在 `default` 模式（不传 `--dangerously-skip-permissions`、不切 `plan` 免在 `brain/` 写 `implementation_plan.md`）下，读/搜工具免审批直接执行、任何写文件（`edit`）或执行命令（`execute`）均发 `session/request_permission`，宿主硬回 `deny`/`cancelled` 后零文件写入且 `~/.gemini/antigravity-cli/acp-auth-state.json` 原封不动。据此新增 `src-tauri/src/agy_readonly.rs` 在 `ai::ai_inspect_readonly` 中接管 `agy`，并同步扩展前后端 6 处只读名单（`consult` / `ask_aside` / `project-assistant` / `reviewer`），让 Antigravity 官方账号合规进入研讨、只读审稿人、项目群专家与侧边提问（后台静默起名/翻译仍维持跳过 `agy` 的既有红线）。

### 2026-12-09 · 性能三项实测结论：保留 Monaco 闲时预加载，修复切窗 4 处重绘与静置 Git/端口空跑

针对前期性能盘点里 3 项未实测项完成真实环境量化验证并据此落锤：① **保留 `IDLE_PRELOADS`（Monaco / PDF 预加载）**：在真实无头 Chrome（无虚拟时间量化）加载生产产物实测 `monaco` + `FilePreviewEditor` 合计耗时 103.4 ms（+14.4 MB 堆），`PdfContinuousView` 10.8 ms，`longTasksMs = []`（零 >50ms 主线程长任务），不构成开机卡顿源，按数据否决砍预加载；② **修复切回窗口 4 处状态去重缺口**：`src/store.ts` 切窗并发拉取的 `loadAll`（`agents` 未去重）、`loadSettings`（无条件 `set` + 重刷主题变量）、`loadProjects` 与 `loadRecentRepos`（每次翻转 `recentReposLoading` 两次并重写 `localStorage`）补齐值比对与零通知快路径；③ **消除静置空跑子进程**：实测 Mesa Dev 静置 20 秒出现 82.4% CPU 尖峰与 6 并发 `git` 子进程，根因是右侧改动面板收起时仍传工作台整体 `visible` 导致每 8 秒全量跑 `git_status` + `workspace_diff`，以及单聊静置时每 10 秒跑 `list_listening_ports`（`lsof`）。经 `gitPanelPollIntervalMs` / `backgroundTasksPollIntervalMs` 按面板展开态与运行态门控，彻底静置时零定期子进程，展开面板或有运行任务/文件监听事件时即时响应。

### 2026-12-09 · 多 Agent 协作升级为「多栏协作桌」（真多输入框 + Agent 自主跨栏指挥，取代单框拉人）

用户在实看单框「拉入本对话」后拍板改向：多 Agent 协作不应把其他成员缩水成单框里无输入框的只读影子，也不能只靠人手动点击转发；正确形态是「多栏协作桌」——运行页支持 2～4 栏并排的完整独立真对话（每栏各有完整输入框、模型/权限/独立分支与官方 CLI 能力，含官方 Antigravity CLI），同时在 Rust 侧通过本机回环鉴权代理（`desk_broker.rs`）与 `mesa_helper desk list|read|send` 打通默认异步邮局（立即返回 + `--batch` 齐活合并回信，保留 `--wait` 且超时自动转异步不丢结果），让指挥栏（默认第 1 栏，顶条可自由切换指挥权或全员互发）能直接给同伴栏讨论或派活、在对方跑完后自动拿到本轮真实最终回复与基于派发基线的增量改动摘要并自动闭环纠偏。硬护栏：默认「派活先点放行」可切「自动指挥」、目标栏忙碌/待批防撞车与离桌清孤儿指令、硬轮次上限（默认 20 次，支持 20 / 50 / 不限）与一键总暂停、施工栏独立分支隔离与安全清理、全量脱敏与不改写原会话文件。同步撤除单框「拉入本对话」（保留已外抽的 `ChatTimeline.tsx`），并明确与「专家团 / 项目群」的分工边界：专家团群聊专管长期科研与项目流程，多栏协作桌专做即时多 AI 现场攻关（仅内置轻量攻关编队与常用桌本地记忆，不混入科研长流程或在专家团页抢入口）；细则见 `docs/design-collab-desk.md` 与 `docs/conventions/product-decisions.md` §一。

### 2026-12-09 · 多 Agent 协作改以聊天层多人对话为底座（专家团退为预设）

用户在审 v3 六专题设计时指出：理想做法是把多个自选对话放进同一个聊天层，只跟统筹说话，直接看到它们之间的往来，而不依赖专家团。拍板方向：多 Agent 协作的底座改为聊天层多人对话（星形、统筹不常驻、说话只读动手出单、扇出先显示且每句每位最多一轮、成员用各自会话与自己的登录），专家团退为其上的预设，不另起并列系统。改写 2026-12-06「普通项目极简单聊」、2026-12-03「研讨只从『请几位研讨…』进」与「不加新的消息样子」三处口径；守 2026-12-01「不设常驻协调 Agent」。零件复用 `mesa_helper tell` / `peek said`（含来回上限）、研讨与实名冒泡，缺的是聊天层多人时间线与「拉几个对话进来」的选人方式。未定：AI 统筹决定问谁，还是用户直接 @ 成员、统筹可选，由设计稿给两案再定。设计稿定稿前，建在项目群派活单上的通用多 Agent 编排与专家团接力迁后台两项暂停。细则 `docs/conventions/product-decisions.md` §一同名条。

### 2026-12-08 · 专家团完整闭环（二期实名冒泡与受控单跳 + 三期岗位并行「项目专家团」）

承接第一步改造，用户拍板一次性完成二期与三期，使 Mesa 形成「**普通项目极简单聊 / 科研专家团按阶段接力 / 项目专家团按岗位并行**」三档清晰定位：① **物理禁说明书 + 统筹真冒泡**：`assistant_mcp.rs` 增加 `--no-guide` 物理门控（项目群非软件用法提问不再暴露 `search_guide`/`read_guide`），`handle_ask` 同时支持步骤负责人与项目专家并在即时直连回复时写入 `proposals.memberVoices`（最多 3 条、过脱敏），前端 `MemberVoicesBlock` 直接以对方头像、真实模型与原话冒泡展示并附 **进工位 / 直接开工**；② **受控单跳同事接棒**：借鉴 `.reference/ekko-studio` 路由边界规则，`group_ask_member` 增加 `allow_handoff` / `peer_names`，`group-ask.ts` 的 `detectSingleHandoffTarget` 跳过代码与邮箱、按最长名匹配且严格封顶 1 跳 1 人（第 1 跳硬置 `allow_handoff=false`，前端标注 `应「X」点名补充`），成员气泡补齐原地 **直接开工**；③ **岗位并行「项目专家团」**：零新增数据库表，完全复用 `.ccode/experts/<id>.md`、`expert:<id>` 绑定与 `specialist_tasks.jsonl` 台账，在 `expert-teams.ts` 新增 **软件研发专家团**（`coding`：架构师[只读] · 全栈开发[动手] · 代码审查[只读] · 测试把关[动手]，各动手专家走 `coding_create_worktree` + `openCodingLane(background: true)` 独立 Git 分支并行施工，台账以 `branch:<wt>` 跟踪工作树）与 **项目策划与交付团**（`office`：资料调研 · 方案与文稿 · 数据与图表 · 质量把关，隔离目录无头并行并进待验收写回）；后端 `experts.rs` 补齐 `specialist_task_list` / `specialist_task_dispatch` 与编码/办公内置动手专家目录，前端抽 `RoleTeamWidgets.tsx`（`useRoleTeamState` + `RoleRosterBar` + `SpecialistActivityStrip`）嵌入 `CodingTeamView` 与 `GoalsTeamView`，`ExpertTeamsPage`、`ProjectTeamPicker` 与 `ProjectAgentsView` 全链路打通。

### 2026-12-08 · 项目群第一步改造：去客服化轻统筹 + 全局设定直写/知识合卡 + 群内直接开工 + 交接实况回主流

对照 `.reference/orca`、`.reference/ekko-studio`、`.reference/paseo` 源码与本机 `Grok Bot`、`T3 Code` 调研复盘项目群「用起来怪、像单人客服加批公文」的根因后，用户拍板启动第一步改造：① **统筹大脑去客服化**：重写 `project_assistant.rs` 提示词（有流程步骤的项目群定位为「项目统筹」，仅在用户明确问软件用法时才查说明书，Tier 2 回落同步加 `looks_like_mesa_usage_question` 门控防乱注说明书；`ai.rs` `MESA_ASSISTANT_MCP_TOOLS` 补齐 `update_project_settings`/`ask`/`delegate`/`consult` 等全量协作工具）；② **全局设定直写 + 知识合单卡**：`assistant_mcp.rs` 新增 `update_project_settings`（过密钥扫描、直接更新 `.ccode/project.toml` 的 `settings` 并把 `previousSettings` 写进 `proposals.settingsApplied`），前端新增 `GroupCoordinatorCards.tsx` 以 `AppliedSettingsCard` 展示明细 + 一键撤销，并以 `RememberBundleCard` 将单轮多条长期规矩合并成一张可勾选、一键全部记下且支持按 ID 撤销的紧凑卡片；③ **群里直接开工**：`assistant-dispatch.ts` 新增 `kickoffUnstartedStepFromGroup`（复用成员连接解析塔、决策门禁、`owner_inbox_claim` 与 `startPipelineStep`，支持 `background: true` 留在群里后台跑），接通派活单 `dispatchToStep`、群内 `@负责人`「交给他做」、开场卡「直接开始第 1 步」与实况条「直接开工」四处入口；④ **干活与交接回主流**：`ProjectAssistantPanel` 增加 `embeddedStreamBottom` 槽，由 `ProjectGroupView` 挂载 `GroupLiveActivityStrip` 在群聊底部实时展示正在干活、等你拍板、已交差待审阅交棒（标明下一棒）与待开工步骤。

### 2026-12-08 · 负责人私聊改任务书改为「聊完自动落稿 + 一键撤销」

用户反馈在负责人私聊里跟专家商量修改任务书时，希望「聊完就改好」而无需每次手动点确认卡，也不必另开普通对话。落地口径：① 保留只读工具边界不给私聊模型通用写盘权限，仍通过受控 `propose_draft_plan`（及 CLI 回落 `[[DRAFT_PLAN:...]]`）输出结构化方案与决定；② 前端 `OwnerDmView` 收到 `draftPlan` 后立即调用 `autoApplyOwnerDraftPlan`（先 `read_task_draft` 取最新内容与 `revision`，再经 `applyPlanToTaskDraft` 合并写入 `write_task_draft` 并记下最新 `revision`），同时在时间线落一张默认展开改动明细的「已自动更新任务书草稿」卡，提供 **看草稿** 与基于旧草稿快照的一键 **撤销**；若写入遇并发 revision 冲突或失败则平滑退回原手动确认卡；③ 同步在 `direct_agent.rs` 与 `project_group.rs` 提示词中明确该自动落稿语义，要求仅在用户明确要求修改/定案时触发且 `additions` 必须合并保留既有有效要点避免丢失前序共识。

### 2026-12-08 · 项目群与负责人私聊向主聊天层全量对齐（一屏式模型面板 + 右栏可拖可铺满 + 输入工具与宠物 + 长对话刻度与 ⌘F）

用户审视项目群界面后拍板将主聊天层四类高频能力系统性复用进项目群、负责人私聊与团队对话页（分四批逐批验收提交）：① **一屏式模型面板**：`ChatSlotModelMenu.tsx` 升级为与 `ChatModelMenu` 方案 1 + 做法 A 同源的一屏式面板（左栏直连网关 + 共享自定义排序的 Agent 图标轨、右上 ★ 收藏 | 🔍 全库直打搜索、多配置轻胶囊与余量/余额、底舱复用 `EffortSlider` / `AutoEffortCrystal` + 一键「恢复默认」，直写项目槽位绑定不变）；② **右栏可拖可铺满**：`OverviewAside` 与 `OwnerStationPane` 接入左边缘拖拽调宽 + 双击复原 + 本地记忆，并补齐顶条「铺满 / 还原」钮与点开文件预览时自动舒展；③ **输入框工具与栖息宠物**：复用到项目群与负责人私聊的「＋」菜单（本地文件/图片、随手抓一屏、引用项目文件、常用提示词）、语音输入、草稿暂存箱、看图标注台与框沿栖息宠物（保留 `@负责人 / @专家` 与「交给他做」）；④ **长对话浏览细节**：接入 `ChatOutlineButton` 左缘极细提问刻度轨与 `⌘F` 站内搜索快捷键。

### 2026-12-08 · 项目群 / 负责人私聊 / 团队全高视图改为贴边铺满，取消外圈灰边与大圆角框

用户核对项目群截图发现整块被包在带细边的大圆角框里且四周露出一圈项目页浅灰底，拍板按主聊天页一致的满铺贴边风格改造：`PageFrame` 新增 `bleed`（去掉外层 `px-6` / `pt-*`），`ProjectIdentityHeader` 与 `ProjectSurfaceTabs` 同步适配贴边态（移除 `pb-2 pt-0.5` 并保留回退页头边距），`WorkspacesPage` 对项目群及编程/目标团队全高页启用 `bleed`，同时移除 `ProjectGroupView`、`OwnerDmView`、`CodingTeamView` 与 `GoalsTeamView` 最外层的 `rounded-xl border border-hairline`，让顶栏下方步进条、中间聊天流与右侧概况/工位栏直接贴满四边；「文件 / 定时任务 / 成员」等卡片页签继续沿用原项目页留白。

### 2026-12-08 · 聊天列宽屏 / 全屏自适应舒展（按当前对话区宽 52 → 68 字）

用户反馈全屏下聊天区只占整屏约三分之一显得偏窄，并对照大屏客户端占比拍板采用「常规窗口保持紧凑、宽屏 / 全屏自动舒展」方案：`src/App.css` 将 `.ccode-chat-column` 由固定 `字号 × 52 + 1rem`（Mac 默认 768px）改为 `clamp(字号 × 52 + 1rem, 48cqi, 字号 × 68 + 1rem)`（宽屏封顶约 1000px、68 汉字，2560px 全屏占比约 40%–43%），并在主聊天（`ChatSurface`）、项目群（`ProjectAssistantPanel`）、负责人私聊（`OwnerDmView`）、研讨（`ConsultView`，同步放宽外包 `max-w-5xl` → `max-w-7xl` 避免上下错宽）与对话回放（`SessionsPage`）五处挂 `.ccode-chat-host`（`container-type: inline-size`）按各自对话区实际宽度独立测量，确保小窗、开侧栏与分屏零回退。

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

> **早期决策记录（2026-08 至 2026-10）已分卷归档**：见 [architecture-decisions-2026-08-to-10.md](archive/architecture-decisions-2026-08-to-10.md)；按关键词追溯早期拍板与取舍历史时请一并检索该归档卷。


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
- **终局方向剩余各期（2026-11-08 立，设计稿 `docs/design-autonomy-roadmap.md` §11）**：第 2–4 期已落地（一键建定时任务、授权范围、越界请求；第 1 期程序化全文代下与浏览器扩展桥已于 2026-11-09 HER 实测后整条撤除，维持开放获取脚本直下 + 付费墙人工点官网）。
  ①**第 5 期 SSH 远程执行：等服务器**（2026-12-25 起撤掉入口与远端代理，只留账本里的执行目标字段，见 §10 同日条）——要一台能 SSH 登录的实验室服务器做真机测试才开工（用户 11-08：「需要服务器的先放在项目待办里吧 先不做了」）；
  动手时先把 agent-workbench.md §6.1 的 `AgentRuntime` 接口落成代码，再加 `RuntimeKind::Ssh`（远端工作副本、会话与用量拉回、密钥经 stdin 不上命令行）。
  ②第 6 期常驻后端（多日工作量，要先出 §10 决策草案改 §11.5「daemon 化」）、第 7 期对外 MCP 入口（排在第 6 期之后）、第 8 期官方云端 Runtime（等稳定接口）未开工。
  ③已落地各期的遗留：一次性调用（`ai_prompt_impl`）按量 API 与直连网关已走进程内 `direct_llm` / `direct_agent`，CLI 回落分支其余家 `-p` 只读参数仍按能力表逐家实测；目标无头运行仍全权限（授权只接了定时任务）。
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
  主线 + 白话翻译：✓ 保存进项目/⚙ 自动保存/◔ 保存）、**hooks 精确注意力标记 ✅**（设置页对全局配置四家给显式开关、其余启动自动带上，
  hooks.rs 八家桥接含 agy；v3.32 Claude 首发，v3.99 推广到七家，2026-11-14 加入 agy）、**内置技能种子 ✅**（当前 26 个内置技能，include_str! 播种、不覆盖不复活，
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
  - **从手机添加（一期 2026-10-20、二期「记住这台手机」2026-10-21 已实现，待真机点验）**：清单见 `docs/archive/design/design-phone-drop.md`
    §6 / §9；后续候选（换网络自动跟上、PDF 顺手加入积累、终端层入口、手机上选项目、断点续传）等使用反馈
  - **项目内协作（2026-11-03 已拍板，§10 同日条）**：`docs/archive/design/design-project-coordination.md`。一期「看一眼」三件套（`mesa_helper peek`，只读）；
    二期项目内传话；三期拆分方案（只起草，人批准一次；同日去掉协调对话，改为工作台无头调用一次，设计稿 §11）；四期模板 / 任务包声明的可机械分片自动展开。并行规则已改写为三层。
    **一期已落地**（真实库干跑 + Codex 实跑过）；**二期传话已落地**（发件箱在发话方工作目录，设计稿 §7）；**三期拆分方案已落地**（方案卡批准一次开齐、写了「等」的只记下，设计稿 §8 / §11）；**四期按数据分几路已落地**（精读，开工勾选，设计稿 §10）；未验：Mesa Dev 窗口里两段工作并开时的
    任务书预览与实际送达、Claude Code / Kimi 调用、Windows
  - **任务包：用户自定义专属科研任务（2026-11-03 已拍板，§10 同日两条，第一至四期已落地）**：`docs/archive/design/design-task-packs.md`。
    包 = 声明 + 文字 + 可选脚本，不含跑在 Mesa 里的代码；部分解禁「科研包暂缓」（本机自建与 zip 分享放开，公开分发仍暂缓）。
    一期另存为我的任务 + 参数；二期跟 AI 写 + 机器校验；三期包内核验与触发；四期导入导出（预览后确认、导入的首次加进项目再确认）、
    内置另存为我的版本与「内置有更新」、旧「我的模板」拆掉。**未验**：Mesa Dev 窗口里实点导出 → 导入 → 使用、内置有更新的勾选合并；
    参数类型 number / bool / path / file、包带 MCP 推荐、「记下目标」选我的任务当模板仍未做
  - **少占注意力：结构化人工请求、决策账本、事件规则（2026-11-02 已拍板并落地，§10 同日条）**：`docs/archive/design/design-attention-dispatch.md`。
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

- **当前待办（2026-12-09 数据库实测收口）**：
  - **本地 `app.db` 连接池暂不立项（已实测）**：2026-12-09 在真实 55.59 MB `app.db` 副本上实测连续 200 次 `open + SELECT + close` 总耗时 **73.13 ms（0.37 ms/次）**、50 次 WAL 写事务耗时 **1.91 ms（`synchronous=NORMAL` 为 0.45 ms）**；配合已落地的 `storage::ensure_db_schema_once`（进程内跳过重复建表与加列）及 5 处 `app.db` 入口统一走 `storage::config_root()`（提交 `d87b2bfb`），日志中 `database is locked` 命中 0 次。当前短连接性能已无瓶颈，暂不引入全局连接池以避开嵌套写锁死锁与 Windows 删库占用风险。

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
