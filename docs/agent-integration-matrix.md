# 十个 CLI Agent 适配参考（调研蒸馏版）

> 供实现 AgentAdapter 时查阅。来源：2026-07-30 对官方文档与源码的调研（多数核到源码行号）。
> 2026-08-05 补充核实各供应商 Anthropic/OpenAI 兼容端点（见 §1 附注），来源均为官方文档页面。
> 2026-08-06 新增 §7 CodeBuddy Code（v2.132.0 实机验证，含真实会话样本与 product.json 核实）。
> 2026-08 新增 §9 Grok Build（xai-org/grok-build 源码调研；标注「待实机验证」处未经实机核对）。
> 2026-08-20 新增 §12 精确注意力 hooks 桥接调研（实现 = `src-tauri/src/hooks.rs` 的 `BRIDGE_SPECS`，八家含 agy 已接入；cursor/opencode 未接入结论同记）。
> 2026-10-21 起有每日金丝雀（`scripts/cli-canary/`，10-22 扩到九家，11-14 加入 agy）：Mesa 已核对到的版本与指纹见 `scripts/cli-canary/baseline/<平台>/<agent>.json` 的 `version`，比本表各处「x.y 实测」更新。
> 2026-11-14 新增 §9b Antigravity CLI（本机 v1.5.8 实测 + 假网关 / 金丝雀核实，完整设计见 `docs/archive/design/design-agy-integration.md`）。
> 标记「易漂移」的均为各 CLI 内部格式，解析必须防御式（跳过未知类型、容忍缺字段、容忍末行截断）。

## 1. Claude Code

| 项 | 值 |
|---|---|
| 二进制 / 检测 | `claude`；`claude --version`；`claude auth status`（JSON，exit 0=已登录，适合预检） |
| 注入 env | `ANTHROPIC_BASE_URL`（中转端点；**CLI 自己拼 `/v1/messages`，base 不得带版本段**——2026-10-19 探针实测带 `/v1` 会请求 `/v1/v1/messages?beta=true`，Mesa 物化 Profile 时剥掉槽位末尾版本段）、`ANTHROPIC_AUTH_TOKEN`（Bearer，网关场景首选）、`ANTHROPIC_API_KEY`（X-Api-Key；交互模式首次使用会弹一次性确认）、`ANTHROPIC_MODEL`；带密钥启动另注 `ENABLE_CLAUDEAI_MCP_SERVERS=0`（2026-11-09，2.1.311 实测：带密钥时 claude.ai 连接器本就不加载，但登录过 claude.ai 的机器会往 stderr 直接写「⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY …」夹进 TUI 画面；设 0 走「已关闭」分支不写；用户 settings 里设过不动） |
| 全局配置 | `~/.claude/settings.json`：`{"env": {...}, "model": "..."}`。**注意：settings 的 env 块会覆盖 shell env**；也可用 `--settings <file-or-json>` 注入不落地。`--settings` 里把键写成空串等于没设：磁盘 env 留着中转端点 / 令牌时，覆盖层写空串后请求不再去中转、回到账号登录（2.1.308 隔离 HOME 实测；CodeBuddy 2.177.0 的 `CODEBUDDY_*` 同理）。macOS 登录凭证在钥匙串，`claude auth status --json` 给 `loggedIn` / `authMethod`（只读）。顶层 `model` 不在 env 里：`--settings` 写 `"model": ""` 回到 CLI 默认（实测 claude-opus-5-5），写 `null` 不顶用。**优先级（官方 model-config 文档）**：模型 = `/model` > `--model` > `ANTHROPIC_MODEL` > settings `model` > `ANTHROPIC_DEFAULT_MODEL`；思考档 = `CLAUDE_CODE_EFFORT_LEVEL` > 会话内 `/effort` > `--effort` > settings（`modelSettings` / 顶层 `effortLevel`，只收 low/medium/high/xhigh，`max` 不收）——所以「设为全局」写顶层 `model` / `effortLevel`，env 那两项会把用户在外面的选择每次改回来。`ANTHROPIC_DEFAULT_*_SUPPORTED_CAPABILITIES` 只对 Bedrock / Vertex / Foundry 生效，经 `ANTHROPIC_BASE_URL` 走网关不起作用（同页「Customize pinned model display and capabilities」），不写 |
| 会话存储 | `~/.claude/projects/<sanitize(cwd)>/<session-uuid>.jsonl`；目录名 = 路径中所有非字母数字字符替换为 `-`。根目录随 `CLAUDE_CONFIG_DIR` 搬家，Mesa 扫描 / 删除 / 导入都认（2026-11-01，`sessions::SessionRoots`） |
| 会话格式 | JSONL。envelope：`uuid/parentUuid/timestamp/sessionId/cwd/gitBranch/version/isSidechain/type`；`type=user/assistant`，assistant 的 `message` 是原始 API 响应（content blocks + usage）；另有 `ai-title`（会话标题）、`summary`、`file-history-snapshot` 等类型，未知 type 必须跳过。**多行粘贴包装**（2026-10-19 实测，2.1.29x）：Mesa 聊天层发多行提问等于一次终端粘贴，Claude 把它记成 `"\n\n<pasted_content id=\"79fb\">\n…\n</pasted_content id=\"79fb\">"`（user 行 content 为字符串，收尾标签也带 id）；单行提问不包。回放与标题只要里面的话（`sessions.rs unwrap_pasted_content`，仅用户消息）。**易漂移** |
| 关键启动参数 | `--model`、`-p`（非交互）、`-c/-r`（续会话）、`--session-id`（固定会话 ID=文件名）、`--settings`。**`-p` 的默认权限档（2.1.302 起）**：第三方网关上不带 `--permission-mode` 就是 `default`，无人批准时写文件、Bash 改文件、WebFetch 全被拒（2.1.308 假网关实测）；`acceptEdits` 只放行项目内改文件，curl / WebFetch 仍拒；`auto` 对外操作要模型判安全，经中转判不出；`bypassPermissions` 全部放行。Mesa 定时任务用 `bypassPermissions`（`ai::headless_task_args`，同 grok `--yolo`） |
| 接续文件（2026-10-21 本机实证，entrypoint `claude-desktop-3p`） | 桌面版在旧对话上「继续」会新建 `<新id>.jsonl`：开头逐行复制上游全部历史（行里 `sessionId` 仍是上游 id），之后的新行才用新 id；链式接续时复制的是整条链（行里依次出现各上游 id）。**会话 id 只能取文件名**，开头第一个 `sessionId` 不是本文件的。上游文件之后可能被补写不带 `timestamp` 的 `custom-title` / `agent-name` 行，mtime 不能判断上游是否还在聊，要看最后一个带时间戳的行。复制来的 assistant 行带着原 `usage`，记账只算本文件 id 的行 |
| 坑 | 非官方 base URL 会禁用 Remote Control 与部分 MCP 行为；CLI 自己会给配置文件做时间戳备份（我们不是唯一写者）；`CLAUDE_CONFIG_DIR` 可整体搬迁配置目录（完全隔离方案，但会话也随之隔离）；`/model` 选择器默认只显示内置别名，Ccode 用 `ANTHROPIC_DEFAULT_{SONNET,OPUS,HAIKU,FABLE}_MODEL`(+`_NAME`) 注册前 4 个模型、第 5 个走 `ANTHROPIC_CUSTOM_MODEL_OPTION`，更多模型需 `/model <id>` 手输；`_NAME` 是选择器显示名（Ccode 填「配置名 · 模型」）。运行中切换（2026-08-17 v2.1.212 strings 实证，终端状态栏用）：`/model <name>` 带参直切（session 级）、`/effort <low\|medium\|high\|xhigh\|max>` 带参直切。**子 agent 模型**（2.1.226 二进制实证）：Ccode 不写 `CLAUDE_CODE_SUBAGENT_MODEL`，保留 Task/frontmatter/继承链；`--settings` 用于把本次连接的 base_url / 密钥 / 模型选择一并提升到配置层，屏蔽全局 env 的覆盖。**凭据必须与 base_url 同层配对**（2026-09-27 修）：只提 base_url 不提 token 时，磁盘 `settings.json` 的 `env` 块里残留的旧 `ANTHROPIC_AUTH_TOKEN` 会胜出，形成「新版端点 + 旧版令牌」组合，网关报 401；令牌写 0600 临时文件后以路径传入，不进 argv。**长上下文声明**（2026-09-01 起启动注入与设为全局同键同条件）：claude 对不认识的第三方模型按 200K 上下文假设，`CLAUDE_CODE_MAX_CONTEXT_TOKENS` 在注册链确知 >200K 时注入，防长会话提前 compact。**`-p`/SDK 查询打良性模型警告**（2026-10-03，2.1.285 实证）：对任何非官方模型 id（网关模型如 `glm-5.3`）在发请求前往 stderr 打一行 `[claude-code:unrecognized_model] {"model":"…","query_source":"sdk"}`（warn 级遥测 `tengu_api_unrecognized_model`，打完请求照发、任务正常完成——假端点 + 真实网关双重验证；交互 TUI 不打；`ANTHROPIC_DEFAULT_*` 别名注册绕不过，别名解析成自定义 id 后照打）。Ccode 在 ai.rs `strip_known_cli_noise` 捕获层整行过滤，防它混进任务摘要冒充错误正文 |
| 官方额度渠道（2026-12-01，2.1.326 本机实测） | `claude auth status --json`（本地读、不续期）：`loggedIn` / `authMethod`（订阅登录为 `claude.ai`，环境变量里的令牌顶上来是 `oauth_token`）/ `email` / `subscriptionType` / `planTier` / `loginExpiresAt`。`claude -p /usage --output-format json`（配 `--no-session-persistence --tools "" --setting-sources "" --settings '{"disableAllHooks":true}' --strict-mcp-config`）是本地命令：`local_command:"usage"`、0 轮、0 token，令牌过期时先续期；`result` 文字逐行 `Current session: N% used · resets Dec 1 at 2pm (Asia/Taipei)`、`Current week (all models): …`，Max / Team 另有 `Current week (Sonnet only)` 与按模型的 `Current week (<名>)`（二进制里的格式化函数：`Math.floor(utilization)`，重置时刻 `toLocaleString("en-US",{month:"short",day:"numeric",hour:"numeric",minute 非整点才有})`，跨年才带年份，括号里是本机时区）。statusline 输入 JSON 里的 `rate_limits` 只在交互会话里有，不用。Mesa 只走这两条，不读钥匙串令牌、不调 `api/oauth/usage`（`official_cli.rs`） |
| 复核（2026-12-24） | 核到 2.1.358。**会坏已修**：2.1.323 起不认识的模型 ID 按 1M 上下文算（原 200K；2.1.358 假网关实测 `modelUsage.contextWindow`：不声明 1000000、`CLAUDE_CODE_MAX_CONTEXT_TOKENS=200000` 后 200000，`CLAUDE_CODE_DISABLE_1M_CONTEXT=1` 也回到 200K），11-16 那轮漏看，Mesa 改为非 Claude 模型一律声明 |
| 发版复核（2026-12-03） | 核到 2.1.335（Windows 本机金丝雀检查全过）。`--permission-mode` 新增 `manual` 别名（与 `default` 等价）：读取侧（`src/chat-handoff.ts` / `cli_permission.rs`）均已同时识别 `default` 与 `manual`；原生热切 `claude_native::set_permission` 保持主发 `default`、仅在 Claude 明确拒答 `default` 时前向回落重试 `manual`（传输超时不重复等待） |
| 发版复核（2026-11-23，v0.2.3） | 核到 2.1.330（2.1.328–2.1.330）。无会坏，金丝雀检查全过；指纹两处变化待 `--accept`：请求里不再带 `TaskCreate` / `TaskGet` / `TaskList` / `TaskUpdate`（`conversation-tools.ts` 只在出现时拼任务清单，不依赖）、`stop_hook_summary` 多 `failedHookErrorIndexes`。留意：2.1.330 起名字含 sonnet / haiku 而 Claude 不认识的网关模型改用精简系统提示词，`CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0` 恢复完整版（Mesa 未注入，I）；2.1.329 删掉 `max_tokens` 超限自动重试、2.1.330 又撤回，净无变化。利好：`--continue` / `--resume` 遇末条消息缺时间戳不再开出空会话、`CLAUDE_STREAM_IDLE_TIMEOUT_MS` 对网关生效、第三方网关上 `anyOf` 开头的 MCP 工具不再丢 |
| 发版复核（2026-11-18，v0.2.2） | 核到 2.1.327。无会坏。利好：`claude -p` 在代理后取模型设置卡住时 10 秒后照常继续、`HTTPS_PROXY` 写成裸 `host:port` 且无终端（Mesa 无头调用正是这样）时不再拒绝启动；修了 `--disallowedTools` 带括号的规则（Mesa 不用括号） |
| 发版复核（2026-11-18，v0.2.1） | 核到 2.1.326。无会坏。2.1.326 起 `--allowedTools` / `--disallowedTools` / `--tools` 里不像完整规则的条目启动时告警：Mesa 只读查看与授权传的都是完整工具名（`Read Grep Glob`、`Bash`、`Edit` …）或 `WebFetch(domain:…)`，不触发。无影响：后台会话丢网关时改为发请求前停下、损坏的 settings 文件改为告警点名 |
| 发版复核（2026-11-16） | 核到 2.1.325。无会坏。**利好**：2.1.325 修了不少第三方网关上每轮都报上下文超长、不自动压缩；`CLAUDE_CODE_MAX_CONTEXT_TOKENS` 也作用于 Claude 不认识的 `claude-` 开头模型名（如网关的 `claude-sonnet-latest`），Mesa 对确知窗口不是 200K 的模型照旧注入（`agents.rs claude_window_env`），这类名字现在也生效。无影响：2.1.325 沙箱内 Bash 默认改走权限流程——授权范围已显式写 `sandbox.autoAllowBashIfSandboxed: true` 并 `--allowedTools Bash`（`grant.rs`）；`-p` 没有账号缓存时先等账号数据（只影响官方登录首跑）；只读 git 在非项目仓库先问（项目助手只读查看在项目目录内）。可改进未做（I）：2.1.323 `CLAUDE_CODE_RESUME_HINT_COMMAND` 能让退出提示写成 Mesa 的续聊方式。金丝雀：assistant 行多 `madeBy`（Mesa 不读，macOS 基线已接受） |
| 发版复核（2026-11-04） | 核到 2.1.318。**已修**：2.1.318 官方登录到期报「this login reached its time limit … Run `claude auth login`」，`ai.rs summarize_headless_error` 收成中文；到期前 10 天 `-p` 往 stderr 写一行提醒，无头失败改为 stdout + stderr 一起摘要；`claude auth status` 的 `loginExpiresAt` 在最后 10 天写进连接页检测说明。**已修**：2.1.318 起 `claude mcp add/remove` 等 `~/.claude.json.lock`，Mesa MCP 写同一文件也拿这把锁（§10.4）。留意：2.1.318 修了「发消息后紧跟的按键被当成审批回答」，菜单刚出现就按的键可能被丢，Mesa 先挪高亮、读屏核对再回车，不受影响（I）。无影响：2.1.317 的 `CLAUDE_CODE_DISABLE_NESTED_SESSION_ID`、mod / 云端 / Gateway / VSCode 条目 |
| 发版复核（2026-11-01） | 核到 2.1.316。**会坏已修**：2.1.302 起 `-p` 在第三方网关上默认 `default` 档（见「关键启动参数」，定时任务改带 `bypassPermissions`）。无影响：2.1.304 自定义 `ANTHROPIC_BASE_URL` 下默认开 tool search（Mesa 对非 `claude-` 模型已注 `ENABLE_TOOL_SEARCH=false`）、2.1.311 JSON 输出控制字符转义 `\uXXXX`、2.1.311 `[1m]` 在无效模型上不显示、2.1.312 拒答后自动换模型覆盖未知模型名、2.1.316 新 `CLAUDE_CODE_SUBAGENT_EFFORT` / `CLAUDE_CODE_DISABLE_ULTRATHINK`（Mesa 不写子 Agent 设置） |

**Anthropic 兼容端点（2026-08-05 核实，来源均为官方文档）**：

- **智谱 GLM**：`ANTHROPIC_BASE_URL=https://open.bigmodel.cn/api/anthropic` + `ANTHROPIC_AUTH_TOKEN`（国内站；国际站为 `https://api.z.ai/api/anthropic`，两站账号不通用）。官方推荐模型映射 `glm-4.7`（haiku）/ `glm-5.2[1m]`（sonnet/opus）。来源：docs.bigmodel.cn/cn/guide/develop/claude、docs.z.ai/devpack/tool/claude；实测 `POST /api/anthropic/v1/messages` 无 key 返回 401，端点存活。
- **DeepSeek**：`ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic` + `ANTHROPIC_AUTH_TOKEN`。官方推荐 `deepseek-v4-pro[1m]`（opus/sonnet）+ `deepseek-v4-flash`（haiku/轻量任务）；传入 claude 模型名会自动映射。来源：api-docs.deepseek.com/guides/anthropic_api、/quick_start/agent_integrations/claude_code。
- 两家兼容端点注入方式与官方一致（同一组 env），适配器无需特殊分支；注意「坑」行所述非官方 base URL 的副作用同样适用。

## 2. Codex CLI

> **0.163 默认工具（2026-10-21 假网关实测，官方 gpt-5.5 与第三方模型同）**：不再发 `update_plan`（改发 goals：create_goal / update_goal / get_goal），
> `tools.update_plan.enabled=true` 打开（`tools.update_plan` 是表，写 `=true` 报 invalid type）；`request_user_input` 照发，但只有 Plan 模式能用，
> Default 模式调用返回「request_user_input is unavailable in Default mode」（`features.default_mode_request_user_input` 开发中、默认关，Mesa 不开）。
> Mesa 原生通道在「先出方案」（`discuss` 档）下通过 `turn/start` / `thread/settings/update` 的 `collaborationMode: "plan"` 进入真实 Plan 模式（切出时恢复 `"default"`，旧版自动降级），并将 `item/tool/requestUserInput` 直接接成聊天层原生提问表单（用户若自行在 `config.toml` 开启 `default_mode_request_user_input`，Default 模式下触发的提问同样原生弹窗）。

| 项 | 值 |
|---|---|
| 二进制 / 检测 | `codex`；`codex --version`；`codex login status`；`codex doctor` |
| 注入 env | `CODEX_API_KEY`（优先级高于 auth.json）、`OPENAI_API_KEY`。**没有 base URL / 默认模型的环境变量** |
| base URL 注入方式 | 启动参数 `-c model_providers.<id>.base_url='"https://..."'`（需同时在 config 里定义 provider）或写 `~/.codex/config.toml`：`openai_base_url` 或 `[model_providers.<id>]`（`base_url` + `env_key` = 存放 key 的环境变量名） |
| 全局配置 | `~/.codex/config.toml`（TOML）+ `~/.codex/auth.json`；`CODEX_HOME` 可整体搬迁（目录必须预先存在） |
| 会话存储 | `~/.codex/sessions/YYYY/MM/DD/rollout-<时间>-<uuid>.jsonl`；旧文件会被后台 **zstd 压缩为 `.jsonl.zst`**（magic `28 b5 2f fd`），两者都要能读；归档目录 `archived_sessions/` 是**扁平结构**（rollout 直接在根下、无日期分层，0.151 实测，扫描须兼容两种形态）；另有 `history.jsonl`（仅用户 prompt）和 SQLite 镜像库（版本化文件名，勿依赖）。Ccode 观察到会话关联成功后，会在自己的 `app.db` 记录 profile 归属，历史/外部会话可能为空。。根目录随 `CODEX_HOME` 搬家，Mesa 扫描 / 删除 / 导入都认（2026-11-01，`sessions::SessionRoots`） |
| 会话格式 | JSONL `RolloutLine {timestamp, type, payload}`；首行 `session_meta`（含 **cwd** = 项目归属依据）；`response_item`（消息）、`event_msg`（含 token_count）、`turn_context`（每轮 model/cwd）。不按项目分目录，**项目归属靠 session_meta.cwd**。**易漂移**。`session_meta.model_provider` 记的是 **config 里的 provider 名，不记认证身份**：`requires_openai_auth=true` 时官方账号（ChatGPT 登录）对话同样落本地 rollout 且记该 provider 名（2026-08-31 实测）；同一 provider 名下换过 Key 的历史会话事后无法区分 |
| 关键启动参数 | `-m`、`--profile`、`-c key=value`（最高优先级）、`codex exec`（非交互，`--json` 输出事件流）、`codex resume` |
| 官方账号 | `codex login --device-auth`（设备码，0.152.1 核实；内嵌 PTY 比浏览器 OAuth 可靠）/ `codex login`（浏览器 OAuth）/ `codex logout`；凭证 `~/.codex/auth.json` 或 OS 钥匙串：`config.toml` 顶层 `cli_auth_credentials_store = "keyring"`（macOS 上 `"auto"` 同样走钥匙串）时不落 auth.json，钥匙串 service `Codex Auth`、account `cli|<CODEX_HOME 真实路径 sha256 前 16 位>`（2026-12-04 macOS 0.174 实测）；此时 Mesa 以 `codex login status`（钉 `CODEX_HOME`、去掉 `CODEX_API_KEY` / `OPENAI_API_KEY`）判形态：stdout `Logged in using ChatGPT` = 官方登录，`API key configured - sk-***` = API Key 模式，未登录时 stdout 空、`Not logged in` 只进 stderr（exit 1）；Mesa 不读也不改钥匙串项，API Key 登录只能提示 `codex logout`。内置 ChatGPT 渠道名是保留字 `openai`（读 ChatGPT 登录态）。磁盘 `config.toml` 的 `model_provider` 指向自定义网关会盖过 ChatGPT 登录（2026-09-02 本机：启动栏选官方账号仍走网关计费）。Ccode 官方启动注入 `-c model_provider="openai"`（`-c` 最高优先级，本进程、不改用户文件、不写 `[model_providers.*]`）。auth.json 顶层仅 `OPENAI_API_KEY` = API Key 模式，不算官方登录 |
| 桌面客户端 | 内嵌于 ChatGPT.app（`Contents/Frameworks/Codex Framework/…/Helpers/Codex`，无独立 Codex.app；2026-08-31 实测 151.0.7922）。会话进统一注册表 `~/.codex/state_5.sqlite` 的 `threads` 表：cli/exec/vscode/桌面端来源混存、**不按登录身份分区**（host 仅 `local`）——切换登录方式不碰会话存储，双向实测对话不丢；`thread_history_1.sqlite` 为内容缓存。rollout→DB 有迁移机制，失败文件记 `rollout_migration_skipped_rollouts`（带 skip_reason）——**文件在盘但客户端不显示**，Ccode 直扫文件免疫。「换登录方式丢对话」的真凶多为云端线程（网页版/云任务不落本地），非本地过滤。登出即删 `auth.json`，客户端 UI 登录态可能滞后于磁盘（注销「没反应」多为已生效未刷新，重启客户端即正常）。深链 **`codex://threads/<session_id>`** 精确打开指定对话（macOS 实测跳转成功；Windows 待验证）——Mesa 对话页「在 Codex 客户端打开」用之（2026-10-18 起统一走 `client_open.rs` 预检，见 §13）；**客户端打开会话时校验 `model_provider` 须在 config.toml 有定义**——Ccode 内联 provider（`ccode`/`ccode-<短id>`）会话跳转会报「Model provider `ccode` not found」无法继续（2026-08-31 实测），Ccode 按 `codex_client_config_providers`（读 config.toml 的 model_providers 名单）对这类会话置灰跳转入口；缺渠道定义时由 `client_open_launch` 的「写入并打开」补写定义块（2026-10-19 起连接页不再有「注册 / 移除注册」入口，撤销走「撤销上次写入」）。**补写定义块 / 设为全局认证口径（v3.250）**：定义块写 `experimental_bearer_token`（ChatGPT 自带 Codex 的 ModelProviderInfo 认这个字段），`requires_openai_auth = false`，**不写 auth.json**，也不写 `http_headers`（MCP 字段，写在 provider 上客户端加载失败报 Model provider not found）。密钥明文落 config.toml。旧 `http_headers` / `requires_openai_auth`+auth.json 再补写或再设为全局一次即迁移。**改 config.toml 后的生效面（2026-10-28 隔离 CODEX_HOME 实测，客户端随包 app-server 0.164）**：`thread/start` 每次重读 config.toml，新建对话立即走新 `model_provider`（假网关按 bearer 区分实证）；已开对话的后续回合仍走旧渠道（**0.166 起不再成立**：续聊与发输入前核对对话记下的渠道，与当前渠道——含 profile 与 `-c` 覆盖——不同就拒绝，`thread/resume failed: This chat uses <记下的>, but your current provider is <当前>. Switch to <记下的> to continue.`，`data.type = modelProviderMismatch`，请求不发；定义缺失报 `modelProviderNotConfigured`。openai/codex#57840 合入 rust-v0.166.0，不在 ChatGPT 当时自带的 0.166.0-alpha.5.1 里；2026-11-01 本机 0.166.0 隔离 CODEX_HOME 实测：换全局后续聊被拒，`-c model_provider=<记下的>` 指回即通过）；`model/list`（模型目录 `model_catalog_json`）只在 app-server 启动时读；`thread/list` 的 `modelProviders` 省略或 `null` = 只列**启动时**默认渠道的对话、`[]` = 全部。客户端侧栏发 `modelProviders: null`、搜索发 `[]`，新建对话另带客户端自己选的模型并有预热线程——故切渠道后侧栏只见当前渠道的对话，客户端要重启才拿到新目录。自定义渠道写成 `name = "OpenAI"` + `requires_openai_auth = true`、不写 base_url 时，`account/read` 回 `requiresOpenaiAuth: true`、`thread/start` 记 `modelProvider: custom`（同日隔离实测；未用真实 ChatGPT 账号发请求）——cc-switch 的统一官方块即此形。但把它写进中转共用的渠道名后，客户端里中转跑过的老对话会被接到官方，历史条目官方接口不收（`Invalid 'input[13].content': array too long. Expected an array with maximum length 0`，用户实测），Mesa 官方账号因此改回撤 `model_provider`。ChatGPT 账号能用的模型：app-server `model/list`（`-c model_provider="openai"`）与 `models_cache.json` 里 `visibility = "list"` 的一致（同日真账号核对）。 |
| 坑 | **只支持 Responses API**（`wire_api="chat"` 已移除并报错）——中转必须实现 `/v1/responses`；`codex exec` 默认要求 git 仓库（`--skip-git-repo-check`）；凭证可能存 OS keyring 而非 auth.json；auth.json 顶层只有 `OPENAI_API_KEY` = API Key 模式（官方 `--api-key` 与第三方中转同一形状，**不算官方账号登录**，检测见 v3.55）；TUI `/model` 选择器的模型目录来自 `model_catalog_json` 指定的 JSON 文件（**仅启动时读取**，Ccode 已为每条绑定生成 catalog：display_name = 「配置名 · 模型」，context_window/max_context_window 取自 model_registry；reasoning levels 全量模板 [low/medium/high]，与 cc-switch 同口径——模型不支持时端点忽略 effort）；**`/model` 无内联参数**（main 源码 `supports_inline_args` 名单不含 Model，0.154 核实，2026-09-15）——会话内换模型只能走选择器，Mesa 状态栏 picker 档点芯片即唤选择器、不摆模型假菜单；内置 `codex_apps` MCP（ChatGPT apps 连接器，0.153.0 起随启动拉起，只认 ChatGPT OAuth）——本机 auth.json 留有失效登录态时启动必刷 `401 token_revoked`；**关内置 apps：0.154 起网关不注 `features.apps=false`**（会把用户 HTTP MCP 收成 `mcp__<名>` 占位），改 `-c plugins.codex-app-tools@openai-bundled.enabled=false`；`mcp_servers.codex_apps.enabled=false` 报 `invalid transport` 不可用（内置 server 不接受 transport 反序列化）。官方账号保留 apps。**渠道命令取令牌（0.166 二进制 + 实测，2026-10-31）**：`[model_providers.<名>.auth]` 认 `command` / `args` / `timeout_ms` / `refresh_interval_ms` / `cwd`，请求前跑命令、stdout 作 Bearer（ChatGPT 随包 app-server 同为 0.166）；与 `env_key` / `experimental_bearer_token` 同块并存报 `provider auth cannot be combined with …` 且整份 config 加载失败（`-c` 覆盖层合进来也算）；命令不存在只在用到该渠道时失败。Windows（同日，0.164 与客户端随包 0.165-alpha 实测）：命令由 codex 以无窗口控制台拉起（探针 `GetConsoleWindow` 为 0、控制台里只有它自己；app-server 隐藏或分离启动都一样），客户端里不闪黑窗，helper 不必改成 GUI 子系统；`command` 写成 TOML 字面量串 `'C:\…\mesa_helper.exe'` 照常认，老对话续聊、新对话都走对了渠道与密钥。`codex debug models` 渲染当前模型目录，目录条目缺 `base_instructions` 与 `model_messages.instructions_template` 时整份拒收（报错退出）；`models_cache.json` 的官方条目原样放进目录可用。**目录条目不写 `default_reasoning_level` 时默认思考档是 `none`**（app-server `model/list` 的 `defaultReasoningEffort` 实测），客户端新建对话照发 `reasoning.effort = "none"`，推理模型 400「'none' is not supported」；Mesa 模板写 `medium`，确知不思考的模型不写。**渠道自带目录与隐藏条目（同日）**：渠道可写 `model_catalog_url`（带该渠道认证去取，Codex 格式 `{"models":[…]}`；`file://` 读出空表），但 app-server `model/list` 参数只有分页与 `includeHidden`、不带对话或渠道，客户端的模型列表因此全局一份；目录条目 `visibility = "hide"` 时 `model/list` 默认不返回，客户端新建对话列表里没有，老对话照样认得（用户客户端实测）。**客户端「分支」（同日用户实测）**：分支出的新对话走当前默认渠道、带原记录——官方对话分支到中转可以接着用新模型；中转对话分支到官方不行（官方接口不收中转留下的条目，同 10-28 `array too long`）。**`forced_login_method` 会删登录（0.166 实测，2026-11-01）**：用户 config.toml 设成 `"chatgpt"` 时，`CODEX_API_KEY` 注入的连接被当成不许用的 API key 登录，报「ChatGPT login is required」退出并 Logging out——`auth.json` 被删；Mesa 按 API 连接启动时 `-c forced_login_method="api"` 只盖本进程（`agents::codex_login_method_args`）。**压缩点**：实际取 `min(model_auto_compact_token_limit, 窗口 × 90%)`（openai_models.rs `auto_compact_token_limit`），另有「窗口 × effective_context_window_percent」强制压缩，两者都触发压缩、不是报超限；Mesa 写的 95% 落到 90%。思考摘要：中转请求已带 `reasoning.summary = "auto"`（同日假网关），不另设 |
| 兼容端点（2026-09-15 核实） | 智谱 GLM 的 Codex 专用 Responses 端点为 **`https://open.bigmodel.cn/api/v1`**（官方 docs.bigmodel.cn/cn/coding-plan/tool/codex，配套 `wire_api="responses"`）；`https://open.bigmodel.cn/api/paas/v4` 仅 `chat/completions`，Codex 打 `/responses` 实测 404（zai-org/GLM-5#39 同结论）。**模型目录只有 `paas/v4/models` 有**（api/v1 的 `/models` 对列表请求回 HTTP 200 包错误体，不出目录）——正确填法 = Base URL/OpenAI 槽 `paas/v4` + Responses 槽 `api/v1` 分槽填。预设表按 api/v1 收录；网关库 responses 槽/主输入命中 bigmodel paas/v4 时前端告警（`responsesSlotUrlWarning`）。智谱习惯把业务错误包成 HTTP 200（`{"code":…,"msg":…,"success":false}` / `{"error":{…}}`），fetch_models 已按错误体识别（`gateway_error_envelope`）不误报「0 个模型」。无 key 空探针只到鉴权层（三条路径同返 1001），分不出路由死活，别用未认证探针下结论 |
| 官方额度渠道（2026-12-01，0.172.0 本机实测；协议由 `codex app-server generate-ts` 导出核对） | `codex app-server`（stdio JSON-RPC，标 experimental）：`initialize` → `initialized` → `account/read {refreshToken?}`（`account.type` = `chatgpt` / `apiKey` / …，`email`、`planType`；不带 `refreshToken` 时不续期）→ `account/rateLimits/read {}`：`ordinaryUsageAllowed`（null = 不知道）、`rateLimits` 与 `rateLimitsByLimitId.codex` 的 `primary` / `secondary {usedPercent, windowDurationMins, resetsAt(秒)}`、`planType`、`rateLimitResetCredits {availableCount, credits[{id, status: available/redeeming/redeemed/unknown, grantedAt, expiresAt(秒/null), title}] / null}`（明细可能被截断）。`account/rateLimitResetCredit/consume {idempotencyKey, creditId?}` → `outcome: reset / nothingToReset / noCredit / alreadyRedeemed`。免费档实测只有一个 43200 分钟（30 天）主窗。Mesa 只走这条，不读 `auth.json` 令牌、不调 `chatgpt.com/backend-api/wham/*`（`official_cli.rs`） |
| 发版复核（2026-12-03，ChatGPT.app 26.1123.92249 / 随包 0.173.0-alpha.4.1 实测） | ① 桌面客户端侧栏已改由 `~/.codex/sqlite/codex.db` 的 `local_thread_catalog` 承载，同步时调 `thread/list` 传 `modelProviders: []`（不按渠道过滤），官方（`openai`）、API（`custom`）与 Mesa（`ccode-*`）本地会话切换全局后同时保留在侧栏；仅旧版客户端与终端 `codex resume`（`--all` 只去目录过滤）仍按默认渠道过滤；② `0.168+` 跨渠道续聊（`thread/resume` + `turn/start`）在隔离双假网关实测确认：按线程记录的原 `model_provider` 与凭证路由，不再报 0.166 的 `modelProviderMismatch`；③ 顶层 `model_catalog_json` 在 0.173 仍全局覆盖所有渠道（含显式 `modelProvider: "openai"`）的 `model/list`，故 `codex-global.json` 的隐藏官方/老对话模型继续必需——**但官方默认下若本机无可见官方模型（未登 ChatGPT 或缺 `models_cache.json`），写入全隐藏目录会让 `model/list` 返回 `0` 个模型**，此时不得接管目录而应撤掉 `model_catalog_json`；④ `[model_providers.<id>.auth]`（`auth.command`）仍与 `requires_openai_auth = true` 互斥并导致配置整份加载失败；⑤ 桌面前端直读 `[model_providers.<id>].name` 展示渠道名，Mesa 改为写 `Mesa · <连接名>`；⑥ API 写入不动 `~/.codex/auth.json` 可保住 `currentAccountOnly` 过滤、云端 `chatgpt:` 会话与官方会话续聊；**但切回官方账号时，若 `auth.json` 残留纯 `OPENAI_API_KEY`（无 `tokens`），或同时含 `tokens` 与非空 `OPENAI_API_KEY` 且 `auth_mode != "chatgpt"`（0.173 隔离实测），内置 `openai` 渠道仍会按 `apiKey` 账户打开**——前者由切回官方事务备份后移除，后者因含官方令牌仅提示执行 `codex logout` 后重登；仅写 `{"OPENAI_API_KEY": null}` 会令 `account/read` 报 `plan type is required`，不得保留空壳 `auth.json` |
| 发版复核（2026-11-23，v0.2.3） | 核到 0.171.0。无会坏，金丝雀检查全过；指纹一处变化待 `--accept`：请求体不再带 `text`（Mesa 不读请求体）。留意：TUI 工作区（文档 / 图片预览、子 Agent 记录并排）默认开启，金丝雀读屏检查仍过；`codex exec` 改走共享 app-server 客户端（#61706）并新增 `--remote`，Mesa 无头调用照常。无影响：GPT-6.2 Sol / Astra 进内置目录、`/statusline` 自定义状态栏、换工作目录保留权限档（#61195） |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 核到 0.170.0。无会坏。#61144 删的是 `Config` 内部的旧沙箱设置入口，Mesa 传的 `-s` / `-c sandbox_mode=…` 照常（金丝雀 0.170 指纹不变）；0.170 新回显当日已认（CHANGELOG 未发布段）。利好：WebSocket 请求超大时直接退回 HTTP 不再重试（#60840 / #60841），中转上大请求少一类失败 |
| 发版复核（2026-11-16） | 核到 0.169.0（0.167.0–0.169.0 正式版）。无会坏。0.169 `codex exec` 在未受信任目录不加载项目级配置与项目 MCP，`--sandbox workspace-write` 也不再隐式信任，另加 `--trust` 持久保存信任（#60041）：Mesa 只写用户层 `~/.codex/config.toml`、不靠项目 `.codex/config.toml`，不加 `--trust`（会往用户配置里写信任）。0.168 换新对话默认渠道后旧对话仍用自己保存的渠道（#59503，与 Mesa 补渠道口径一致）；TUI 新增 Sessions → Model providers 可在 Codex 里改默认渠道（同一个 `model_provider` 键，用户在 Codex 里改了以 Codex 为准）；本地历史 / 续聊选择器按登录的 ChatGPT 账号筛新会话（`session_meta.account_scoped`，只影响 Codex 自己的选择器，Mesa 按文件列会话）。0.167.2 Vertex 默认增量工具，与 Mesa 无关 |
| 发版复核（2026-11-04） | 正式版仍是 0.166.0（0.167.0 只有 alpha.2–4，无发布说明）。转正时看三条提交：#58202 换渠道后旧对话仍能打开（可能放宽 0.166 渠道校验）、#58918 本地历史只列当前 ChatGPT 账号的、#58876 app-server 新增写 provider 配置的接口。**已修**：Codex 生成中拒收斜杠命令，会话内切换改为等这一轮结束（terminal.md） |
| 发版复核（2026-11-01） | 核到 0.166.0（config.schema 0.162.1→0.166.0 无删键）。**会坏已修**：0.166 渠道校验（见「桌面客户端」，Mesa 续聊按对话自己的渠道）。**已用（2026-11-04）**：0.164 起 `/model [model] --reasoning <档> --speed <档>` 带内联参数、只改本会话（「坑」里「`/model` 无内联参数」已过时；本机 0.166 实测 config.toml 不动、--remote 下请求照换，模型可省只换档），Mesa 对 ≥0.164 改回中途切（terminal.md 同日条）。无影响：0.165 渠道报模型不存在不再重试、0.166 内置 openai 渠道认 `model_catalog_url`（仅 ChatGPT 域）、0.164 rollout 内部结构重构（金丝雀指纹未变） |

## 3. Gemini CLI

| 项 | 值 |
|---|---|
| 二进制 / 检测 | `gemini`（npm `@google/gemini-cli`，Node ≥ 20）；`gemini --version`。**0.64 实测（2026-10-20）**：`~/.gemini/projects.json` 不存在时，每次启动都异步「写 `projects.json.<uuid>.tmp` + 改名」登记项目，`--version` 先退出、改名来不及做，tmp 文件留在 `~/.gemini` 越积越多（每次两个；已有 projects.json 时不写，交互跑过一次后自然消失）。Mesa 的无头探测（版本、启动预检）因此带 `GEMINI_CLI_HOME=<系统临时目录>/ccode-gemini-probe` 并预放 projects.json（`agents::quiet_cli_probe`），不碰用户目录 |
| 注入 env | `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`（设了即进入 GATEWAY 模式，官方支持中转；要求 HTTPS 或 localhost；**CLI 对 base 无条件自拼 `/v1beta/models/<模型>:…`——2026-10-19 探针实测带 `/v1` 的 base 会请求 `/v1/v1beta/…` 被中转 404、CLI 报「Model … not found or is invalid」，Mesa 物化 Profile 与拉目录时剥掉槽位末尾版本段**）、`GEMINI_MODEL`。env 优先级仅次于 CLI 参数 |
| 全局配置 | `~/.gemini/settings.json`（`model.name`、`security.auth.selectedType`；逐模型参数 `modelConfigs.customOverrides`：`{match:{model}, modelConfig:{generateContentConfig:{temperature, topP, maxOutputTokens, thinkingConfig}}}`，0.66 ModelConfigService 按 overrides → customOverrides → runtime 合并；**2026-12-07 0.72.1 假网关实测**：`GEMINI_CLI_SYSTEM_SETTINGS_PATH` 与 `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` 均走 `checkPosixStatsSecurity` 强制父目录属主为 `root` uid=0，非 root 桌面端无法用系统覆盖层做单次会话注入；而在用户 `settings.json` 写 `thinkingConfig` 时，`gemini-3.8-flash` 默认发 `thinkingLevel: "HIGH"`、覆盖 `"LOW"` / `"MEDIUM"` 实线生效，`gemini-2.5-pro` 覆盖 `thinkingBudget` 实线生效，故 `reasoning_effort` 与三项采样参数同标 `persist`，经「设为全局」写入）。**`.gemini/.env` 只读一份**：从当前目录往上找到第一个 `.gemini/.env` 或 `.env` 就停，`~/.gemini/.env` 还要当前目录被信任才读，shell 变量又排在 `.env` 前面——所以全局写入另写 `model.name`；`GEMINI_CLI_HOME` 顶替的是**家目录**，配置在 `$GEMINI_CLI_HOME/.gemini/`（0.66 bundle `homedir()` 实证，2026-10-30；此前 MCP / 技能按「顶替 .gemini」写错过） |
| 会话存储 | `~/.gemini/tmp/<slug>/chats/session-<时间>-<id8>.jsonl`；**slug 映射读 `~/.gemini/projects.json` 和目录内 `.project_root` 标记，不要自己推导**（旧版是 sha256 目录，有迁移）；**0.64 实测**：目录没登记进 projects.json 时 Gemini 会扫 `tmp/*/.project_root` 自行认领并回写登记；已登记的只认登记的 slug，落到别的目录看不见（会话包导入因此先查 projects.json）。`GEMINI_CLI_HOME` 顶替家目录、会话仍在其下 `.gemini/`，Mesa 扫描 / 删除 / 导入都认（2026-11-01，`sessions::SessionRoots`） |
| 会话格式 | JSONL。首行 metadata；消息 `{id, timestamp, content, type: user/info/error/warning/gemini}`，gemini 类型带 `toolCalls` 和 `tokens{input,output,cached,thoughts,tool,total}`；**控制记录 `$rewindTo`（截断后续消息）和 `$set`（patch 元数据）必须处理**，不能简单拼接。旧版单 JSON 文件仍需兼容。若多个落盘文件声明同一 `sessionId`，按最新文件作为唯一会话代表。**易漂移** |
| 关键启动参数 | `-m`、`-p`（进入 headless）、`--output-format stream-json`、`-r/--resume`、`--list-sessions` |
| 坑 | **默认 30 天自动删除会话**（`general.sessionRetention`）；新目录首次运行有信任确认（`--skip-trust` 绕过）；管道 stdio 会静默进入 headless；会话文件边写边追加，末行可能残缺；**`read_file` 受 `.gitignore` 阻断（2026-11-14 0.66 bundle `FileDiscoveryService` + HER 实证）**：显式调用 `read_file` 也会查 `shouldIgnoreFile`（报错 `is ignored by configured ignore patterns`），导致 `.ccode/handoff-*.md`、`TASK.md`、`artifacts/` 联系表预览与 `output/` 成稿读不到——`GitIgnoreParser` 按 `ignore().add(git).add(extraPatterns)` 合并 `.geminiignore`，Mesa 在 Git 仓/工作树根启动 Gemini 前按需写 `.geminiignore`（`!TASK.md`、`!/.ccode/` + `!/.ccode/**`、`!/artifacts/` + `!/artifacts/**`、`!/output/` + `!/output/**` 等，目录与子项须成对取反）并追加 `.geminiignore` 到 `.git/info/exclude`（`projects::ensure_geminiignore`，不覆盖用户手写文件）；**多模型切换无配置注入机制**（已核实），只能在 TUI 里 `/model set <id>` 手动切换。**0.46 实机核实补充**：`/model` 的「Select Model」选择器列表**硬编码**（main 视图 Auto/Manual 两项 + Manual 子视图官方模型），`GEMINI_MODEL` env 的值不进列表（优先级 `--model` > `GEMINI_MODEL` > settings `model.name`）；`/model set <id>` 零校验任意 id 当场生效。自定义模型进选择器的官方机制：`experimental.dynamicModelConfiguration: true` + `modelConfigs.modelDefinitions`（与内置表 merge，`tier:"custom"` + `isVisible:true` 进 Manual 子视图；实验开关，requiresRestart）——**Ccode「设为全局默认」已写入该登记**（2026-09-01：开关 + 逐模型 definition，displayName = 配置名·模型，thinking/multimodalToolUse 按注册表确知才写；只写不删旧条目）。**2026-11-18 起 `gemini-` 开头的不写**：用户定义按模型名整条盖过内置定义（0.68 bundle `mergedModelDefinitions`），写 family / tier = custom 后 `isGemini3Model` / `isProModel` 判成否；这类交给 Gemini 自带表或按名字判断，Mesa 以前写的（family 与 tier 都是 custom）撤掉，没有要写的定义时不开实验开关。**闪烁**：inline 模式 UI 高度超终端行数即整区重绘（内置 useFlickerDetector 检测；上游已知问题簇，官方 Epic google-gemini/gemini-cli#10673，与终端种类无关，维护者背书 alternate buffer 可根治），缓解 = settings `ui.useAlternateBuffer: true`（默认 false；开了之后 `ui.incrementalRendering`（默认 true）才生效），可叠加 `ui.showSpinner: false` / `ui.loadingPhrases: "off"` |
| 发版复核（2026-11-23，v0.2.3） | 核到 0.70.0（0.69.0、0.70.0）。无会坏，金丝雀指纹不变。可选：等响应头的 60 秒上限可用 `model.requestTimeoutMs` / `GEMINI_API_HEADERS_TIMEOUT_MS` 调大（#30183，慢中转可用，I）。利好：`${VAR:-default}` 变量为空时也取默认值（#30250）、恢复会话不再报 400（#30186）。无影响：系统级 MCP 命令权限不安全时跳过（#30283，Mesa 只写用户级） |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 仍是 0.68.0，自 11-16 无新版。无变化 |
| 发版复核（2026-11-16） | 核到 0.68.0（0.67.0、0.68.0）。无会坏。`GEMINI_CLI_CUSTOM_HEADERS` 改按 RFC 9110 字段名切分（#29865，值里带冒号、逗号不再被误切），Mesa 写的「名: 值, 名: 值」照旧；弃用设置迁移保留 `${VAR}` 占位；`gemini models` / `--list-models` 读内置表（11-04 已关闭） |
| 发版复核（2026-11-04） | 正式版仍是 0.66.0（之后只有 0.67 nightly）。**已接**：`GEMINI_CLI_CUSTOM_HEADERS`（§9）。每次启动注入 hooks 仍走不通（系统设置文件仍要过 `isFileAndDirectorySecureSync`），读屏债不变 |
| 发版复核（2026-11-01） | 核到 0.66.0（另看 0.67.0-preview.0）。无影响：0.65 未受信任文件夹里项目级 `.gemini/settings.json` 只读（Mesa 只写用户级）、0.66 settings 的 `$VAR` 在 `.env` 读完后才展开。0.67 预览新增 `gemini models [-o json]`：读的是内置静态模型表、不读网关（2026-11-04 读源码），与 Mesa 无关，关闭 |

## 4. Qwen Code

| 项 | 值 |
|---|---|
| 二进制 / 检测 | `qwen`（npm `@qwen-code/qwen-code`，Node ≥ 22；或 brew）；`qwen --version` |
| 注入 env（按协议） | openai 协议：`OPENAI_API_KEY`/`OPENAI_BASE_URL`/`OPENAI_MODEL`；anthropic 协议：`ANTHROPIC_*` 三件套；配合 `--auth-type openai|anthropic`。credential 优先级：CLI flags > shell env > .env > settings env。策略 env（0.22.0 bundle 全量扫 `QWEN_CODE_*` 实证）：仅 `QWEN_CODE_MAX_OUTPUT_TOKENS` 与 `QWEN_CODE_API_TIMEOUT_MS` 两条，无 temperature/top_p。**环境变量盖不过用户 settings.json（2026-11-01 0.26.3 假网关实测）**：模型取值 `--model` > settings `model.name` > `OPENAI_MODEL`，命中的 `modelProviders` 条目自带 baseUrl / envKey 又排在环境变量前——设过全局后按连接启动，模型不同名时换成全局模型、同名时打到全局地址用全局密钥，只加 `--model` 修不了同名。Mesa 每次 API 连接启动写一份系统设置覆盖层（`QWEN_CODE_SYSTEM_SETTINGS_PATH`，合并时排在用户设置之后、不要求 root 所有，与 Gemini 不同）：`security.auth.selectedType` + `model.name` + 本次连接的条目数组（envKey 指 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`，文件不含密钥；所选模型条目带 samplingParams，温度 / top_p / max_tokens / reasoning_effort 四项实测到线上），已有系统设置先读进来再盖这几个键（`agents::qwen_system_settings_overlay`） |
| 全局配置 | `~/.qwen/settings.json`：`modelProviders.<协议> = [{id, baseUrl, envKey, generationConfig}]`（**数组**，官方 model-providers 文档）+ `security.auth.selectedType` + `model.name`；`QWEN_HOME` 整体搬迁。包一层的旧写法 `modelProviders.<协议>.models` 只在文件没有 `$version`（或为 5）时被迁移成数组（0.26.3 `V5ToV4Migration`），带 `"$version": 4`（Qwen 自己写过一次就会带）时整段被忽略、退回 env 的 `OPENAI_*`（2026-11-01 假网关实测：旧写法打到 env 地址 / 密钥，数组写法打到条目的）；Mesa 写数组，读到旧写法按数组写回。顶层 `fastModel` = 会话标题、自动记忆整理、下一句提示用的模型，只认当前协议 `modelProviders` 名单里的，名单外忽略（0.31.0 假网关实测，2026-12-24）；没设时不自动起标题，其余用主模型 |
| 会话存储 | `~/.qwen/projects/<sanitize(cwd)>/chats/<uuid>.jsonl`（sanitize 规则同 Claude）；归档在 `chats/archive/`；目录名可能碰撞，**项目归属以首条记录的 `cwd` 为准**。**续会话按当前默认模型走（0.26.3 假网关实测，2026-10-31）**：`--continue` 续上一段时请求发给 settings.json 现在的 `model.name` 那个条目，不恢复会话当初的模型——切全局后 Qwen 属「跟当前全局走」一类。会话在 Qwen 的**运行时目录**下，不一定是配置根：`QWEN_RUNTIME_DIR` > 用户 settings `advanced.runtimeOutputDir` > `QWEN_HOME`（> `~/.qwen`）（0.26.3 `Storage.getRuntimeBaseDir`）；相对路径 Qwen 按自己的 cwd / 工作区解析，Mesa 不猜、按配置根处理（2026-11-01，`sessions::SessionRoots`） |
| 会话格式 | JSONL `ChatRecord {uuid, parentUuid, sessionId, timestamp, type: user/assistant/tool_result/system, subtype, cwd, version, message（genai Content 格式）, usageMetadata, model}`；`custom_title` 系统记录给标题。旧版（约 <0.10，具体版本未核实）是单 JSON 文件。**易漂移** |
| 关键启动参数 | `-m`、`--auth-type`、`--openai-api-key/--openai-base-url`（仅有的凭证 flags）、`--session-id`、`--continue/--resume` |
| 坑 | Qwen OAuth 免费档 2026-04-15 停用（0.26.3：`Limit: No longer available`）；0.29+ 官方认证已转向付费订阅 `qwen-subscription`（凭证落 `~/.qwen/subscription_credentials.json`，含 `tokens.access_token` 与缓存 `models` 列表）——Mesa 优先探测 `subscription_credentials.json`（已登录时放行并传 `--auth-type qwen-subscription` 进程级压过磁盘 API 密钥，未登录时仍拦下并引导 `/auth` 或改用 Coding Plan / API Key）；「设为全局」切回官方同时撤掉 `openai` / `openai-responses` / `anthropic` 并原样保留 `qwen-subscription`；**全局写入的模型条目 `envKey` 指 Mesa 专用的 `MESA_QWEN_API_KEY`**：settings.json `env` 优先级最低，项目里常见的 `.env` 有 `OPENAI_API_KEY` 就顶掉公共名（shell > 当前目录往上第一个 `.env` > settings env）；思考档写条目级 `samplingParams.reasoning_effort`、已知窗口写 `generationConfig.contextWindowSize`（bundle resolveReasoningForModel 实证）；绑定需记录协议类型（多协议 agent）；录制可被关闭（`general.chatRecording:false`），此时无会话文件；TUI `/model` 对话框列出的就是 `modelProviders.<协议>.models` 条目（仅全局写入模式可注入多模型，注入模式单模型是 CLI 限制） |
| 发版复核（2026-12-04，macOS） | 核到 0.29.4（0.29.x Breaking 均为「No known breaking changes」）。**读屏已修**：0.29.4 起输入框整体右移两格（`  ────` / `  >   Type your message…`），底边横线里嵌权限档文字（`── ⏸ Ask permissions (shift + tab to cycle) ──`），`src/live-reply.ts` 的 Qwen 输入框识别原先只认顶格 `>`，实时预览整段读不到（金丝雀 `previewReadable` 真→假），已放宽到行首 0–2 格；抓屏样本 `tests/fixtures/screens/qwen/darwin-0.29.4-*`。会话：`system/memory_catalog_snapshot` 换成 `system/permission_context_snapshot`（Mesa 不读） |
| 发版复核（2026-12-03） | 核到 0.29.3（Windows 本机源码与实机金丝雀检查全过）。`--auth-type` 新增 `qwen-subscription`（凭证 `~/.qwen/subscription_credentials.json`）与 `openai-responses`。已适配：①官方凭证探测优先认 `.qwen/subscription_credentials.json`（仅见旧 `.qwen/oauth_creds.json` 时标明免费档已停用）；②官方账号启动改传 `--auth-type qwen-subscription`、已检出订阅凭证时不再被 `QWEN_OAUTH_DISCONTINUED` 拦截并优先读取订阅缓存 `models`；③`patch_qwen_settings_official` 同步清理 `openai-responses` 并原样保留 `qwen-subscription` |
| 发版复核（2026-11-23，v0.2.3） | 核到 0.28.4（0.28.1、0.28.2 无发布说明；0.28.3、0.28.4 Breaking 都是「No known breaking changes」）。金丝雀指纹不变。0.28.4 内置 Gemini 4 思考档默认值（#18039）：中转条目 id 是 `gemini-4*` 时不写 `capabilities.reasoning` 也有档位（I）。`modelProviders` / `generationConfig` 无改动，其余是 Web Shell / 托管 Agent / 频道条目 |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 核到 0.28.0（Breaking：No known breaking changes）。新增 qwen4-max 自带思考档阶梯、`/effort` 只列当前模型支持的档（#17425），与当日 Mesa 按模型对齐思考档一致（`qwen4-max` 专属档表已在）。`modelProviders` / `generationConfig` 无改动 |
| 发版复核（2026-11-16） | 核到 0.27.4（0.26.7–0.27.4 各版 Breaking 都是「No known breaking changes」，0.27.2 只升 SDK / Web Shell 依赖）。`modelProviders` / `generationConfig` 无改动。无影响：自带记忆提示词整段改写（金丝雀 `request.main.contextHeadings` 变化，macOS 已接受、Windows 待接受）、Auto 模式审批、频道 / 托管 Agent / `qwen serve` 条目 |
| 发版复核（2026-11-04） | 核到 0.26.6（金丝雀已接受）。0.26.5 起按模型名内置思考档表：中转条目 id 是 `deepseek-v4*` 或新的 qwen 前缀时不写 `capabilities.reasoning` 也有 `/effort` 档位，用户没设思考档时 Qwen 自己会给中转发默认档（I）。无影响：两版 Breaking 都是「No known breaking changes」，其余是 Web Shell / Desktop / 频道 / `qwen serve` 条目 |
| 发版复核（2026-11-01） | 核到 0.26.4。**会坏已修**：`modelProviders` 写数组（见「全局配置」）。**已修（2026-11-04，0.26.5 假网关实测）**：anthropic 协议只读条目 `generationConfig.reasoning.effort`（请求出 `output_config.effort`、思考预算随档），写在 `samplingParams.reasoning_effort` 时请求里没有思考档；Mesa 的启动覆盖层与设为全局对 anthropic 条目改写前者，openai 协议照旧扁平 `reasoning_effort`（写 `reasoning` 对象会发成 `reasoning:{effort}`，中转不一定认）；条目可写 `capabilities.reasoning`（`profile` / `efforts` / `defaultEffort`）给中转模型声明 `/effort` 档位。无影响：0.25.1–0.26.4 的 Breaking 只涉 Web Shell / qqbot |

**兼容端点（2026-08-05 核实）**：openai 协议可接智谱 GLM（`https://open.bigmodel.cn/api/paas/v4`，官方 quick-start 仍在用）；anthropic 协议（`--auth-type anthropic` + `ANTHROPIC_*` 三件套）理论上可接 §1 附注的 GLM/DeepSeek Anthropic 兼容端点，但未实测，接入前需验证。

## 5. OpenCode

| 项 | 值 |
|---|---|
| 二进制 / 检测 | `opencode`（npm `opencode-ai`；仓库已更名 anomalyco/opencode）；`opencode --version` |
| OpenCode 2（2026-11-01 核对；2026-11-04 适配） | 2.2.0–2.2.5 已发布（2026-10-27 起），走 npm `@opencode/cli`、homebrew-core `opencode`、`/v2/install`；1.x 的 npm `opencode-ai` / anomalyco tap 常规更新不跨大版本（1.19.2 说明），`opencode upgrade --major` 才升；2.x 没有 winget 包。1.x / 2.x 同命令名、同一个 opencode.db，不能并存。2.x 主命令只认 `--standalone` / `--server` / `--auto` / `-c` / `-s` / `--prompt`，`--model` 报 `Unrecognized flag`，`--agent` / `--port` / `--fork` 只剩 `opencode run` 下有（`--standalone` 放在 `run` 前也认）。**Mesa 两版都支持，按 `--version` 大版本分开走（`agents::opencode_v2`）**：① 启动与无头调用一律加 `--standalone`——2.x 默认把对话交给共享后台服务，服务已在跑时 `OPENCODE_CONFIG_CONTENT` 被忽略，Mesa 注入的配置（含密钥）还会留在服务里被别的客户端看到；② 内联配置的 `provider` 换成原生 `providers`（`package: "aisdk:<npm>"`、`settings` / `headers` / `body`，openai-compatible 的模型 options 里 reasoningEffort 等留 `settings`、其余进 `body`——照 2.2.5 `opencode debug config` 对 1.x 写法的规整结果），2.x 读 1.x 写法会丢掉模型的 `reasoning` 声明——不声明时 2.x 按包给默认档（openai-compatible 只有 low / medium / high，2.2.5 `/api/model` 实测），连接设的 xhigh 之类在档位切换里选不到（默认档仍按 settings 发出）；思考模型写 `capabilities.reasoning: {supported, effort[]}`（三档 + 连接 / 该模型自己设的档），没声明视觉的写 `capabilities.input: ["text"]`（2.x 缺省收图）；`model` / `small_model` / `agent` / `permission` 的 1.x 写法 2.x 照读（`config/normalize.ts`，假网关实测 reasoning_effort / temperature 都到线上）；③ 只讨论：`default_agent: "plan"` + 顶层 `permission`（对所有 agent 生效，恢复一段原在 build 下的对话也兑现只讨论；代价是这段对话里切到 build 也改不了文件）。2.x 的 plan agent 只禁改文件、方案目录是 `~/.opencode/plan/`（单数、在家目录），**没有 plan_exit**，不会停下问开工；内置 build agent 起手 `* allow`（2.x 默认不问），规则后来者优先、deny 先判（`Permission.evaluate`）；④ 分叉按不支持（`fork_args` 返回 None，回落写简报）；⑤ 更新按装的大版本走 `@opencode/cli` / `homebrew/core/opencode`（`updater::opencode_v2_install`），全新安装仍装 1.x。设为全局（2026-11-04 起）：本机是 2.x 时 Mesa 的渠道块同样改写成原生写法进 `providers`（与启动注入同一个转换），同名的 1.x `provider` 块撤掉、用户的块两种写法都不动；1.x 照旧写 `provider`。2.x 不改写用户的配置文件；`{file:}` 密钥引用在原生写法里同样生效（假网关 + 外部直接跑 2.2.5 实测：模型、默认 xhigh、`-m 渠道/模型#medium` 切档都到线上，档位列表含 xhigh；金丝雀 opencode2「全局配置」层按真 CLI 版本写）。聊天层结构化旁路 2.x 另见 §14 |
| 注入方式 | **无通用 key/baseURL env**。用 `OPENCODE_CONFIG_CONTENT`（内联配置 JSON，优先级几乎最高）+ `OPENCODE_AUTH_CONTENT`（内联凭证 JSON，未文档化但源码确认）做启动注入。provider 配置：`provider.<id>.options.{apiKey, baseURL}` + `npm: "@ai-sdk/openai-compatible"` 接任意中转；provider 级 `name` 与 models 条目 `name`/`reasoning`/`limit.context` 是 models.dev 覆盖语义（官方文档 2026-08-17 核实），Ccode 填显示名（配置名 · 模型）+ 思考模型 `reasoning: true` + 上下文 limit（model_registry） |
| 全局配置 | `~/.config/opencode/opencode.json(c)`（支持 `{env:VAR}` / `{file:路径}` 插值，1.19.4 假网关实测两者都生效：`apiKey: "{file:…}"` 发出的 Bearer 是文件内容）。全局目录按 `config.json` → `opencode.json` → `opencode.jsonc` 合并、后者盖前者，OpenCode 自己也优先写 `.jsonc`。**`OPENCODE_CONFIG_DIR`（2026-11-13 读源码）**：2.x 用它整体顶替全局目录（`packages/util/src/global.ts`），1.x 把它当最后加载的一层、里面的 `opencode.json(c)` 盖过全局与项目 `.opencode`（v1.19.5 `config/paths.ts`、`config.ts`）；两版都是「设了就写这里才生效」，Mesa 配置根先认它、再退 `$XDG_CONFIG_HOME/opencode`（`agent_specs::agent_config_root_with`），并从登录 shell 带入。管理员托管配置目录（macOS `/Library/Application Support/opencode`、Windows `%ProgramData%\opencode`、Linux `/etc/opencode`）不随它搬。**优先级坑：config > auth.json > env**，注入必须走 config 层才确定 |
| 会话存储 | **v1.2.0+：单一 SQLite**。Unix：`~/.local/share/opencode/opencode.db`；Windows：优先 `%LOCALAPPDATA%\opencode\opencode.db`，回落 `%APPDATA%\opencode` 与 unix 形态路径（`OPENCODE_DB` 环境变量仍优先）。WAL 模式（**新会话 / 新消息先只进 `opencode.db-wal`，主库要等自动检查点（约 1000 页）才动——变更判定必须连 `-wal` 一起看，只看主库会几分钟扫不到新会话**，2026-10-21 实测）；表：`session/message/part/project`，`message.data`/`part.data` 为 JSON 列。更早版本是 `storage/` 目录的扁平 JSON 文件（需双解析）。数据目录按 XDG：设了 `XDG_DATA_HOME` 时在 `$XDG_DATA_HOME/opencode/`，`OPENCODE_DB` 直接指定库文件（Mesa 两个都认，`OPENCODE_DB` 从登录 shell 带入，2026-11-01） |
| 会话格式 | `session` 表直接有 `title/cost/tokens_*/time_*`；项目 = git 首个 commit hash，`project.worktree` 列给路径；message.data：`{role, time, model, tokens, cost, ...}`；part.data：`type: text/reasoning/tool/...` 判别联合。**drizzle 迁移频繁，易漂移**。**2.x 换表（2.2.5 实库 + 源码 `packages/schema/src/session-message.ts`，2026-11-04）**：会话 `session_v2`（列同 `session`）；消息 `session_message`（`type` 列：user / assistant / idle / system / shell / compaction / model-switched 等，`seq` 定序；data 不含 id / type，用户话在 `data.text`，assistant 内容在 `data.content[]`：text / reasoning / tool，工具结果在 `state.content[]`、失败在 `state.error.message`，模型 `data.model.{id, providerID}`）；`session_part` 有行时替换该 assistant 行的 content（按 `ordinal`）。`idle` 行 = 回合结束（关进程不写）。1.x 库首次用 2.x 打开就地升级：旧会话复制进新表、旧表保留（1.19.5 → 2.2.5 实测）。Mesa 两套表都读、同 id 取 `time_updated` 新的（平手取 2.x），2.x 的行规整成 1.x 形状后沿用同一套出块 / 快照 / 搜索（`sessions::opencode_v2_as_v1`）；删除两套表都删，2.x 子表照库里声明的外键逐表删（不开外键开关，1.x 旧表开了可能删不动） |
| 官方替代路径（推荐优先用） | `opencode export <id>`（完整 JSON）、`opencode session list --format json`、`opencode db "<sql>" --format json`、`opencode serve`（HTTP+OpenAPI）——比解析内部 DB 稳定 |
| 关键启动参数 | `-m/--model`、`--prompt`（交互会话首条指令）、`-s/--session`（按 ID 继续） |
| 坑 | 自更新会在启动时替换二进制（`OPENCODE_DISABLE_AUTOUPDATE=1`）；provider SDK 运行时下载（首跑要联网）；Windows 数据路径已按 `%LOCALAPPDATA%\opencode` 优先探测（2026-08-31）；`/models`（别名 `/mo`）的 run 不吃参数、只弹切换对话框（1.18.21 二进制实证，2026-09-15）——会话内换模型只能走选择器 |
| 发版复核（2026-11-23，v0.2.3） | 1.x 仍是 1.19.6，无变化。2.x 核到 2.4.0：金丝雀检查全过，指纹三处变化待 `--accept`（opencode2）：上下文标签换成 `background-result` / `system-update` / `tool`、新增 `generate_image` / `generate_video` 工具。2.4.0 Breaking 只涉 TUI 主题名（`opencode` 改指新主题）与 Code Mode 会话工具路径（`tools.opencode.session.rename`），Mesa 都不用 |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 1.x 核到 1.19.6：桌面版开始提示升级到 2.0（只在桌面应用，CLI 不变）；会话图片超 25 MiB 时最旧的换成占位、「请求体过大」改为触发压缩重试（利好中转 413）。2.x 仍是 2.3.0。无会坏 |
| 发版复核（2026-11-16） | 1.x 仍是 1.19.5（10-28 之后无新 1.x）；2.x 核到 2.3.0（2.2.6–2.3.0）。无会坏：2.3.0 子 Agent 一律后台跑、TUI 默认 `session.verbosity=low` 把工具调用折成一行（金丝雀 opencode2 指纹不变）；SDK Breaking 只涉 `@opencode/ai` 的 `ImageResponse.image` 与插件加载中的 `agent.list` 等端点，Mesa 都不调用。可选：provider `settings.tls`（mTLS 客户端证书，值认 `{file:}` / `{env:}`）。11-15 macOS 金丝雀 1.19.5 旁路没认出会话，本机同版本重跑全过，判为偶发 |

## 6. Kimi Code（注意：两个产品都叫 `kimi`）

| 项 | 新版 kimi-code（TS，0.x，现役） | 旧版 kimi-cli（Python，1.x，收缩中） |
|---|---|---|
| 检测 | `~/.kimi-code/` 存在；`kimi doctor` 可用 | `~/.kimi/` 存在；`kimi --version` 为 1.x |
| 注入 env | **故意忽略 shell env 的 API key**。唯一注入通道：合成模型 `KIMI_MODEL_NAME` + `KIMI_MODEL_API_KEY` + `KIMI_MODEL_BASE_URL` + `KIMI_MODEL_PROVIDER_TYPE`（kimi/anthropic/openai）。合成通道另有元数据字段（2026-08-17 二进制 strings 实证）：`KIMI_MODEL_CAPABILITIES`（逗号分隔小写）、`KIMI_MODEL_DISPLAY_NAME`（选择器 label 优先它）、`KIMI_MODEL_MAX_CONTEXT_SIZE`、`KIMI_MODEL_THINKING_EFFORT`/`ADAPTIVE_THINKING`/`REASONING_KEY` 等；Ccode 注入 display_name=配置名·模型、max_context_size 与 capabilities 判定统一走 model_registry（内置表 + model-capabilities.json 覆盖 + 关键词推断兜底） | `KIMI_API_KEY`/`KIMI_BASE_URL`/`KIMI_MODEL_NAME`（最高优先级）；或 `--config-file` / `--config '<json>'` |
| 全局配置 | `~/.kimi-code/config.toml`：`[providers.x]`（type/base_url/api_key/custom_headers）+ `[models.x]` + `default_model`；也可脚本化 `kimi provider add/remove`；`KIMI_CODE_HOME` 整体搬迁 | `~/.kimi/config.toml`，同构字段；`KIMI_SHARE_DIR` 整体搬迁。**模型段思考档（2.4.0，2026-10-30 假网关实测）**：`default_effort` 要连 `support_efforts` 一起写，只写前者请求的 `thinking` 里没有 `effort`；非 kimi 协议 Kimi 把档位原样发给中转 |
| 会话存储 | `~/.kimi-code/session_index.jsonl`（枚举入口：sessionId/sessionDir/**workDir**）+ `sessions/<wd_*>/<id>/agents/main/wire.jsonl`；**目录名规则（2026-10-21 kimi.exe 源码 + 本机实证）**：`wd_<末段slug>_<sha256(路径，反斜杠先换成斜杠、去尾斜杠)[:12]>`，slug=小写、非 `[a-z0-9._-]` 连续段并成 `-`、去首尾 `-`、截 40，空记 `workspace`；wire.jsonl 的 `runtime.set_binding.workspaceId` 必须等于所在目录名，否则恢复报「runtime binding workspace … does not match」 | `~/.kimi/sessions/<md5(workDir)>/<uuid>/context.jsonl`（无时间戳；时间戳在 `wire.jsonl`，标题在 `state.json`）；项目映射读 `~/.kimi/kimi.json` 的 `work_dirs[]`。根目录随 `KIMI_CODE_HOME` 搬家（旧版 `~/.kimi` 随 `KIMI_SHARE_DIR`），Mesa 扫描 / 删除 / 导入都认（2026-11-01，`sessions::SessionRoots`） |
| 会话格式 | wire.jsonl：版本化 record（`metadata` / `turn.prompt`（用户输入）/ `context.append_message`（assistant/tool）/ `usage.record`（token）），协议 v1.0→v1.4 有迁移 | context.jsonl：`{role, content, tool_calls, tool_call_id}`；`_` 开头的 role 是内部记录（跳过）；content 可能是字符串或 parts 数组；tool_calls.arguments 是 JSON 字符串 |
| 坑 | 密钥在 config.toml 里是明文；旧版 1.47+ 会催用户升级新版；模型选择器按 `[models.*]` 别名列出（注入模式的 KIMI_MODEL_* 合成通道是单模型设计，多模型需走全局写入）。**合成模型只当新会话的默认**：它注册成别名 `__kimi_env_model__`，`-S <id>` 续聊仍按会话里存的模型别名走（2.3.3 实证：换连接后续聊照打旧连接的 key）；Ccode 注入合成通道时一并传 `-m __kimi_env_model__`，新开与续聊都按当前连接走，点名后该会话再续聊也沿用（旧版 Python CLI 无此别名，不传）。运行中切换（0.36.1 pty 探针实证）：`/model <别名>` 与 `/effort <档>` 带参直切（/model 吃的是别名不是模型 id；档位随模型，K3 等布尔模型只有 on/off）；**kitty 键盘协议坑**：TUI 启动 push flags（`\x1b[>7u`）后只认 CSI-u 的 Enter（`\x1b[13u`），普通 `\r` 不提交——xterm.js 不支持该协议，Ccode 在 xterm 键盘层与写入链路两处改写（注册表 `submit_csi_u`） | 正在被新版替代，安装新版会迁移其数据（不改旧数据） |
| 官方额度渠道（2026-12-01，2.8.0 本机核对） | 只有界面里的斜杠命令 `/usage`（「session tokens + context window + plan quotas」）；ACP 内置的 `/usage` 只报会话 token；没有非交互的额度子命令。CLI 自己调 `https://api.kimi.com/coding/v1/usages` 与 `/me`（`KIMI_CODE_BASE_URL` 可改）——那是它的内部接口，Mesa 不拿令牌去调。余量卡对 Kimi Code 官方登录只写「暂不提供」；用 API 密钥接入的 Kimi For Coding 套餐网关照常查 |
| 发版复核（2026-12-25，Windows） | 核到 2.11.0（读 2.10.1–2.11.0 更新日志 + Windows 本机金丝雀）。无会坏：`WaitFor` 工具下线，等待改由 `TaskOutput` 做，Mesa 没用过它；`kimi acp` 新支持的回合中插话已接（§14.0）。Windows 金丝雀起比程序状态 |
| 发版复核（2026-12-04，macOS） | 核到 2.9.0（2.9.0 起有公开更新日志，GitHub Releases `@moonshot-ai/kimi-code@2.9.0`）。**会坏已修**：启动信任问句由「Trust this folder?」改成「Trust this project?」（选项仍是 `❯ Trust and continue / Exit`），`src/trust-prompt.ts` 原先认不出，聊天层不出信任卡、第一句的回车被拿去选「Trust and continue」。**默认全屏**（#5750）：`KIMI_CODE_TUI_FULL_SCREEN=1/0` 盖过 `~/.kimi-code/tui.toml` 的 `tui_mode`（源码 resolveTuiMode：环境变量优先），首次启动在对话区提示可在 `/settings → TUI mode` 改回 Regular；全屏与普通模式下 Mesa 实时预览、审批菜单都实测读得出，Mesa 不改用户的模式选择（代价：全屏时 Mesa 终端里没有回滚）。另：默认不再开 `WaitFor` 工具（#5333）；会话新增 `tools.settled` 记录、`turn.ended` 多 `continuation` / `modelSteps` / `replyModel`（Mesa 不读）；启动后会从云端拉公告（`client_banner`）画进对话区；OSC 7577 续聊协议（终端设 `OSC7577_TOKEN` 才报，#5571）Mesa 暂未接 |
| 发版复核（2026-11-23，v0.2.3） | 核到 2.7.2（无公开更新日志）。金丝雀检查全过、指纹不变，基线已自动前移。无会坏 |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 核到 2.6.3（无公开更新日志，读本机二进制）。Mesa 用到的 17 个 `KIMI_*` 变量都在，金丝雀 2.6.3 通过。2.6.1 起的回合结束与思考回显变化当日已适配（CHANGELOG 未发布段）。无会坏 |
| 发版复核（2026-11-16） | 核到 2.6.2（2.x 无公开更新日志，读本机 2.6.1 二进制）。Mesa 用到的 16 个 `KIMI_*` 变量与 `KIMI_MODEL_MAX_OUTPUT_SIZE` 都还在，金丝雀 2.6.2「全局配置」检查通过。无变化 |
| 发版复核（2026-11-04） | 正式版仍是 2.4.1（另有 2.5.0-canary.20261102）。**已接**：程序状态旁路（§14）、温度 / top_p / 输出上限 / 请求头四个变量（§9）。生成中 `/model`、`/effort` 2.5.3 已实测（下一轮生效；带参数 `/effort` 仍写 config.toml，选择器 Alt+S 只改本段，见「会话内换权限 / 思考档」节）；custom registry 模型 400「Invalid max_tokens」的修复（可考虑注 `KIMI_MODEL_MAX_OUTPUT_SIZE`，I）；openai / anthropic 编码器也读 sampling（I）。无影响：2.5 删 `KIMI_SECONDARY_MODEL/EFFORT` 与 `[secondary_model] force`（Mesa 没用）；Mesa 用到的变量 2.5 canary 都在。**进程级只读无头（2026-11-14，2.6.1 假网关实测）**：`-p` 仍拒收 `--plan`，但支持 `--agent-file <0600 临时 md>` 白名单锁定 `tools: [Read, Glob, Grep, ReadMediaFile]`、`subagents: []`（不与 `-S/--continue` 同用；`$KIMI_CODE_HOME/mcp.json` 的 MCP 工具也被自动排除，越界调用 `Bash` 被进程级拒绝），配合 `--add-dir` 与 `--output-format stream-json` 已接入 `ai::ai_inspect_readonly`（研讨「能看项目」与项目助手只读查看/看图） |
| 发版复核（2026-11-01） | 核到 2.4.1（另看 2.5.0 canary）。**已接（2026-11-04）**：2.4.0 起经 OSC 7501 报会话状态，kimi 已进 `chat_channel::PROGRAM_STATUS_MIN`（见 §14 Kimi 行）；温度 / top_p / 输出上限 / 请求头四个变量 2026-11-04 实测三种协议都认，已接（§9）。留意：2.4.0 Agent 不能自己进计划模式（`--plan` 仍在，不影响只讨论）；2.5.0 canary 工作区 id 多了 `wm_<uuid>` 形（Mesa 按 `session_index.jsonl` 枚举不受影响）；wire `protocol_version` 已是 1.5 |

**兼容端点（2026-08-05 核实）**：`KIMI_MODEL_PROVIDER_TYPE=openai` 可接任意 OpenAI 兼容端点（如智谱 `https://open.bigmodel.cn/api/paas/v4`、DeepSeek `https://api.deepseek.com/v1`）；`=anthropic` 理论上可接 §1 附注的 Anthropic 兼容端点，未实测。

## 7. CodeBuddy Code（本机 2.137.1 实测）

| 项 | 值 |
|---|---|
| 二进制 / 检测 | `codebuddy`（别名 `cbc`，npm 包 `@tencent-ai/codebuddy-code`）；`codebuddy --version` |
| 注入 env | **`CODEBUDDY_API_KEY` / `CODEBUDDY_BASE_URL` / `CODEBUDDY_MODEL`**（`ANTHROPIC_*` 无效）；**协议是 OpenAI Chat Completions**（2026-10-21 2.171 源码 `resolveModelBaseURL` + 实测更正，原记「Anthropic 兼容」是错的）：`CODEBUDDY_BASE_URL` 原样当 base、CLI 自拼 `/chat/completions`，不加 `/v1`；官方端点 = product endpoint + `/v2`。给 Anthropic 地址（如 `…/api/anthropic`）时网关回 200 + 非流式错误体，CLI 只画「└ Model returned no valid response」——Mesa 按 OpenAI 槽取地址（`slot_for_agent`），连接验证同走 chat/completions 形状 |
| 官方端点 | 国际站 `https://www.codebuddy.ai`（product.json `endpoint`，默认）/ 中国站 `https://copilot.tencent.com`（`officialEndpoints` 同源核实） |
| 全局配置 | `~/.codebuddy/settings.json`（env 块，同 Claude 形态）+ `~/.codebuddy/models.json`（官方 docs/cli/models：`models` 数组按 id 覆盖内置、新 id 追加，`availableModels` 只过滤下拉，项目级整份覆盖用户级，1 秒热加载；`url` 要完整到 `/chat/completions`，`apiKey` 支持 `${VAR}`，但**只从进程环境取值，取 settings.json env 的值靠时序、不可靠**（2026-10-31 bundle + 实测）：settings.json 的 `env` 由每轮 Agent 运行前的拦截器（`AgentRunInterceptorPriority.Env`）灌进 `process.env`，models.json 在加载产品配置时就经 `EnvUtils.resolveEnvVariables` 展开，先后不定——Windows 本机全局装的 2.176.0 七次六次原样发出 `${CODEBUDDY_API_KEY}`，临时目录里新装的 2.176–2.179 碰巧都过；10-30 macOS 记的「家目录在系统临时目录下不展开」是同一竞争。只写 settings.json 不写 models.json 时一切正常。**条目自带的 `url` / `apiKey` 压过 `CODEBUDDY_BASE_URL` / `CODEBUDDY_API_KEY` 与 `--settings`**（2.179.0 假网关实测，2026-11-01）：Mesa 启动的模型与条目同名时请求打到条目的地址、用条目的密钥；不写这两项的条目照样生效（名字、能力），请求按环境变量走。所以 Mesa 写的条目不带 `url` / `apiKey`，认 `vendor: "Mesa"`。lite / reasoning 场景槽位没配置时，自定义端点下回落主模型（交互模式五个请求都带所选模型，同日实测），`CODEBUDDY_CODE_SUBAGENT_MODEL` 不注入（子 Agent 本就跟随会话模型，注了反把会话里 `/model` 的切换钉死）。**分工模型**（2.191.6 假网关实测，2026-12-24）：`CODEBUDDY_CODE_SUBAGENT_MODEL` 单独设就生效，子 Agent 全用它；`CODEBUDDY_SMALL_FAST_MODEL` 要主、小两个模型都声明过（`models.json` 或 `ACC_PRODUCT_CONFIG_V3`）才用，否则静默回主模型，管 Explore 子任务、网页摘要等；会话标题只在主模型由环境变量声明时用小模型，`models.json` 里的一律用主模型（条目里写 `relatedModels` 也不行）。空串等于没设 |
| 会话存储 | `~/.codebuddy/projects/<slug>/<uuid>.jsonl`，slug = CLI 源码 `compressWorkspacePathName`（2026-10-21 2.170.0 实测）：`/ \ :`→`-`、去首尾 `-`、连续 `-` 并成一个（Windows 的 `C:\Users` 是 `C-Users`，**不是 Claude 的 `C--Users`**），超 255 字节改成「截 180 字节 + `-` + djb2 base36」；有损不解码，项目归属读行内 `cwd`，兜底目录名。根目录随 `CODEBUDDY_CONFIG_DIR` 搬家，Mesa 扫描 / 删除 / 导入都认（2026-11-01，`sessions::SessionRoots`） |
| 会话格式 | 工具（2.172.1 金丝雀实测）：`{"type":"function_call","callId","name","arguments":"<JSON 串>"}` / `{"type":"function_call_result","callId","status","output":{"type":"text","text"}}`，ptc 模式 name 是 `REPL`、参数里是一段调用别的工具的 JS；`{"type":"message","role":"user","content":[{"type":"input_text","text":...}],"sessionId":...,"cwd":...,"timestamp":<毫秒 epoch>}`；assistant 块为 `output_text`；`file-history-snapshot` 等事件行跳过。**与 Claude schema 不同构，独立解析器**；usage/工具调用字段未实证（防御式跳过） |
| 关键启动参数 | 交互初始 prompt = 位置参数（`codebuddy "<prompt>"`）；`-p` 无头；`-r|--resume [sessionId]` 按 ID 恢复（`-c` 续最近）；`--session-id <uuid>` 固定会话文件名；`--effort <minimal\|low\|medium\|high\|xhigh\|max>`（2.189.0 源码实测：会话级覆写、不写全局配置，且 CLI 按模型 `supportedEfforts` 自动钳制；TUI `/effort` 会调 `settingsManager.set("reasoningEffort", ..., USER)` 写回全局，故 Mesa 中途切换优先走 ACP 热切、否则重开接回）。**接中转也生效，前提是 CLI 认定这个模型会思考**（2.191.6 假网关实测，2026-12-24）：自带名单里的（`glm-5.3`、`deepseek-v4.1-flash`）直接生效；名单外的收下却不发、也不报错，`-p` 与 `--acp`、settings.json、ACP 切档都一样，要声明 `supportsReasoning: true`——设为全局写 `models.json`，从 Mesa 开对话走环境变量 `ACC_PRODUCT_CONFIG_V3`（值是 `{"models":[…]}`；不带 `_V3` 的同名变量不读），两处同一份（`agents/codebuddy_models.rs`）。声明时要连 `reasoning.supportedEfforts` 一起写，否则经环境变量声明的 `xhigh` / `max` 会降成 `high`；声明了又没选档时 CLI 自己发 `high`，所以没选档且不确定会不会思考的模型不声明。认定会思考后，档位原样落到 `/chat/completions` 的 `reasoning_effort`，不带时是 `high`；`models.json` 里声明不声明 `supportedEfforts` 都一样，只有 `minimal` 会变成 `low`；settings.json 顶层 `reasoningEffort` 同样生效，启动参数压过它；`models.json` 的 `reasoning.defaultEffort` 不改变默认 |
| 官方账号 | TUI 内 `/login`（浏览器 OAuth，分国际/中国站）；凭证 `~/.codebuddy/.credentials.json`。**env 优先压账号**（实测 401 提示），官方账号拉起必须 `env_remove CODEBUDDY_API_KEY`（连同 `CODEBUDDY_AUTH_TOKEN`） |
| 技能 | `~/.codebuddy/skills/<name>/SKILL.md`（frontmatter 与库格式兼容） |
| 安装 / 更新 | npm `@tencent-ai/codebuddy-code`；自更新 `codebuddy update`（非交互，可走行输入渠道） |
| 发版复核（2026-11-23，v0.2.3） | 仍是 2.185.0，自 11-18 无新版。无变化 |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 核到 2.185.0（本机包内 `CHANGELOG.md`）。无会坏：自配模型请求被上游拒绝时自动去掉不支持的内容重试、上下文超长可触发压缩恢复（利好中转）；用户级 settings 损坏只跳过该层不拖垮会话。新增可选 `CODEBUDDY_CONTEXT_STATUS_PCT`（模型主动压缩阈值），Mesa 不注入 |
| 发版复核（2026-11-16） | 核到 2.184.0（本机包内 `CHANGELOG.md`）。Mesa 用到的 7 个环境变量都在。无会坏：2.181–2.184 的不兼容变更只涉插件（插件 MCP 改名 `plugin:<插件>:<服务>`、删 `CODEBUDDY_PLUGIN_OPTION_*`），Mesa 不分发插件；自定义模型直连第三方端点不再带平台身份请求头（利好）；PTC 工具模式改由 `CODEBUDDY_CODE_MODE_ENABLED` 管、非 TUI 宿主默认关，系统提示里「当前工具模式」一节随之不再出现（Windows 金丝雀已见，待接受） |
| 发版复核（2026-11-04） | 核到 2.179.3（金丝雀已接受）。Mesa 用到的 7 个环境变量与 `--settings` / `--resume` / `--fork-session` / `--session-id` / `--permission-mode` 都在。无影响：2.179.1 的 `acp-v2` 积压保护与 `session/steer` 都在 ACP 通道上（upstream.json：不接）；桌面版 / 企业安全中心 / Web UI 条目 |
| 发版复核（2026-11-01） | 核到 2.179.0。`models.json` 的 `${VAR}` 竞争没有官方修复，10-31「写明文」继续成立；Mesa 用到的 env 都在、语义不变。可选：`relatedModels`（lite / reasoning）与 `CODEBUDDY_SMALL_FAST_MODEL` / `CODEBUDDY_BIG_SLOW_MODEL` 给辅助任务指模型；2.163 起条目可写 `"api": "openai-responses"` |

## 8. Cursor CLI（2026.08.04-aaa8809 实机验证）

| 项 | 值 |
|---|---|
| 二进制 / 检测 | **`cursor-agent`**（不要用 `agent`——太通用；cursor-agent 是 legacy symlink 但稳定）；安装到 `~/.local/share/cursor-agent/versions/<ver>/`，symlink 在 `~/.local/bin`（resolve_binary 通用候选已覆盖）；`cursor-agent --version` |
| 注入 | API key = `--api-key <key>` flag 或 env **`CURSOR_API_KEY`**；端点 = `-e/--endpoint` 或 env **`CURSOR_API_ENDPOINT`**（**Cursor 专有协议，非 OpenAI/Anthropic 兼容——第三方供应商预设无意义**）；模型 = **`--model <name>` flag（非 env）**，支持 `claude-opus-4-8[context=1m,effort=high]` bracket 参数化；2026.12.04 本机实测 `cursor-agent --list-models` 350 个条目中 72 个家族（332 条）带 `-none/-low/-medium/-high/-xhigh/-max`（及 `-fast`/`-thinking` 尾缀或裸中档）思考档变体，Mesa 现按目录家族自动开放思考档并在启动时映射到对应 `--model` 变体，无分档模型（`auto`/`composer-2.5`/`gemini-3.5-flash` 等）准确标「无分档」 |
| 关键启动参数 | 交互初始 prompt = argv 末尾位置参数；非交互 `-p/--print` + `--output-format text|json|stream-json`；`--resume <uuid>` 按 ID 恢复（必须带 id，无参会卡 Ink TUI）；`--continue` 续最近 |
| 会话存储 | `~/.cursor/projects/<编码cwd>/agent-transcripts/<uuid>/<uuid>.jsonl`（目录名=文件名=session id；cwd 编码：**2026-10-21 静态读 cursor-agent 源码**（`workspace-paths`）= 非字母数字→`-`、连续 `-` 并成一个、去首尾 `-`，Windows 的 `C:\Users` 是 `C-Users`，空格/下划线/点/中文也变 `-`，有损不解码）。**续聊不读这份 jsonl**：`--resume <id>` 只读 `~/.cursor/chats/<md5(cwd)>/<id>/store.db`（SQLite），`agent-transcripts` 是从它导出的副本——所以会话包导入的 Cursor 对话「Mesa 可看、Cursor 不一定能接着聊」（静态结论，未真机验证）。**`agent ls` 是 Ink TUI 非 TTY 会崩，会话发现只能文件扫描**。目录取法（2026.10.22 bundle `cursor-config/dist/paths.js`）：会话在 `CURSOR_DATA_DIR`（缺省 `~/.cursor`）下的 `projects/`，Mesa 扫描 / 删除 / 导入认这个变量（2026-11-01，`sessions::SessionRoots`；配置根仍是 `~/.cursor`）；`CURSOR_CONFIG_DIR` → `$XDG_CONFIG_HOME/cursor` → `~/.cursor` 只决定 `cli-config.json` 的位置（Mesa 不读）；`mcp.json`、rules、commands、skills 写死在 `~/.cursor`，所以 Mesa 的配置根写死 `~/.cursor` 是对的 |
| 会话格式 | JSONL 带 type 字段，源码枚举：`user_message`/`tool_call`/`tool_result`/`turn_ended`/`turn_id`/`message_id` 等（**完整字段样本未验证——防御式解析，未知 type 跳过**） |
| 官方账号 | `cursor-agent login`（浏览器 OAuth）；凭证**默认 macOS 钥匙串**，设 `AGENT_CLI_CREDENTIAL_STORE=file` 时落 `~/.cursor/auth.json`（检测需双通道：auth.json + 钥匙串只读查询）；官方账号拉起 `env_remove CURSOR_API_KEY` |
| 技能 | `~/.cursor/skills-cursor/`（**未验证 CLI 是否真读，分发走 copy 模式**）；`~/.cursor` 与 IDE 共享——**会话删除白名单必须限定 `projects/*/agent-transcripts/**/*.jsonl`** |
| 安装 / 更新 | 官方安装脚本（`curl -fsSL https://cursor.com/install | bash`）；自更新 `cursor-agent update`（非交互）；无 brew/npm 官方包。**Windows（2026-10-20 核实）**：官方有原生安装器 `irm 'https://cursor.com/install?win32=true' \| iex`，装到 `%LOCALAPPDATA%\cursor-agent`（写进用户 PATH），`cursor-agent.cmd` → PowerShell `cursor-agent.ps1` → 挑 `versions\<YYYY.M.D-提交>` 最新目录跑自带 `node.exe index.js`（Mesa 直启后两者，`process::cursor_entry_from_launcher`）；安装器提示运行需要 Git for Windows。本机 2026.10.19-6bbf2c4 版本探测已核；**登录、会话目录（预计仍是 `~/.cursor/projects/...`）需要 Cursor 账号，未核** |
| 发版复核（2026-11-23，v0.2.3） | 核到 2026.11.22。cursor.com/changelog 11-06 之后只有语音对话一条，不涉 CLI；金丝雀指纹不变，继续不支持「设为全局」。无变化 |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 核到 2026.11.17。cursor.com/changelog 最新条目 11-06，均非 CLI；继续不支持「设为全局」。无变化 |
| 发版复核（2026-11-16） | 核到 2026.11.13。cursor.com/changelog 10-22 之后没有 CLI 条目；配置 / 认证文档仍只有 `CURSOR_API_KEY` / `--api-key`，`cli-config.json` 没有端点 / 密钥字段，继续不支持「设为全局」。无变化 |
| 发版复核（2026-11-01） | 核到 2026.10.22。仍没有可写自定义端点 / 密钥的配置（BYOK 只有网页后台配的 Bedrock），继续不支持「设为全局」。`-e/--endpoint`、`CURSOR_API_ENDPOINT` 公开文档不再列但二进制仍认。10.17 子代理记录存 `agent-transcripts/<父会话>/subagents/`（第 5 层，Mesa 扫到第 4 层，不会当成独立会话）。`CURSOR_CONFIG_DIR`（未设退回 `XDG_CONFIG_HOME/cursor` 再退回 `~/.cursor`）只管 `cli-config.json`，mcp / hooks / 技能写死 `~/.cursor`、会话跟 `CURSOR_DATA_DIR`（Mesa 已认），Mesa 不读写 cli-config，关闭（2026-11-04 读 bundle）。凭证文件按平台：macOS `~/.cursor/auth.json`、Windows `%APPDATA%\Cursor\auth.json`、Linux `$XDG_CONFIG_HOME/cursor/auth.json`，官方账号检测三处都列（2026-11-04） |

## 9. Grok Build（本机 1.0.13 实测，2026-09-05）

| 项 | 值 |
|---|---|
| 二进制 / 检测 | **`grok`**（xAI 官方终端编码 agent，二进制也叫 grok）；`grok --version`；本机为 `grok 1.0.13`；`grok version --json` 给 `{"currentVersion":"X.Y.Z (commit)","channel":"stable"}`。官方安装落 `~/.grok/bin/grok`（另尝试 `~/.local/bin`、`/usr/local/bin` symlink；resolve_binary 已把 `~/.grok/bin` 收进三平台候选目录） |
| 注入 env | **`XAI_API_KEY`**（别名 `GROK_CODE_XAI_API_KEY`）、模型 **`GROK_DEFAULT_MODEL`**、base url 覆盖 **`GROK_MODELS_BASE_URL`**（1.0.5 实机核实，自带 user-guide 11-custom-models.md：模型目录从 `{base_url}/models` 拉取、推理同走该 base，`XAI_API_KEY` 作 Bearer；另可用 `GROK_MODELS_LIST_URL` 单独覆盖列表地址）。**`GROK_DEFAULT_MODEL` 只是「偏好」**：与可用模型目录比对，不在目录里走 `preferred model not in available models, falling back` 静默回退默认——第三方模型必须配 `GROK_MODELS_BASE_URL` 让目录来自网关自身。勿用 `GROK_CLI_CHAT_PROXY_BASE_URL`（xAI 内部 CLI chat API 代理覆盖口，非推理端点，第三方端点注进去模型流量不走它）。**模型列表收敛（1.0.5 实机核实）**：`GROK_CONFIG` env 是 JSON overlay 深合并进 config.toml（白名单含 `models` 表），注入 `{"models":{"allowed_models":[...]}}` 可把选择器/`-m` 可选范围收敛到绑定模型列表（不注则网关全量目录进选择器；空列表勿注——fail-closed 全不匹配），选中模型兜底并入。**`default` 与 `allowed_models` 的一致性（1.0.34 实机复现，2026-09-20）**：开会话前 grok 先拿「有效默认模型」比对 `allowed_models`，不匹配直接拒启动——原话 `"<id>" (your default) isn't allowed by allowed_models. Broaden the patterns or remove allowed_models, then try again.`（`remote_config/resolution.rs`）；有效默认取自 config.toml 的 `[models].default`（可能是别家绑定「设为全局默认」留下的模型），`GROK_DEFAULT_MODEL` 只是「偏好」、在这道门之后才生效（调试日志 `default model resolved … source=env`），救不回被拒的启动——所以 Ccode overlay 在本次有启动模型时同时写 `[models].default`（既是本次会话默认，也让比对通过；已实测 overlay 白名单放行 `default`）。**白名单边界（2026-08-31 main 源码实证，`OVERLAY_ALLOW_PATHS` fail-closed）**：只放行 `[models]` 全局块/`[features]`/少量 toolset 叶子，逐模型 `[model.<id>]` 明确除外——`api_backend`/`context_window` overlay 注不进，由中转 `/models` 目录条目字段 `apiBackend`（responses/chat_completions/messages）/`contextWindow`（缺省 256_000）或 config.toml 提供；Ccode 另经 overlay 注入请求策略的 `[models]` 全局默认（五项，见第 8 条）。凭证优先级：逐模型 `[model.<id>].api_key` / `env_key` > 登录 session token > `XAI_API_KEY`；**顶层 `api_key` 1.0.70 不读**（2026-10-30 隔离 GROK_HOME + 本地抓包实测：只写顶层报 "You are not authenticated"；官方 user-guide 02-authentication.md / 11-custom-models.md 同口径） |
| 官方端点 | xAI 官方 API 是 OpenAI chat_completions 兼容：`https://api.x.ai/v1`；config.toml `[model.<name>]` 的 `api_backend` 支持 chat_completions/responses/messages 三种 |
| 全局配置 | `$GROK_HOME`（缺省 `~/.grok`，三平台同）下 `config.toml`（主配置 TOML：`[model.<name>]` 段 + `[mcp_servers.<name>]` 段）；项目级 `<cwd>/.grok/config.toml` 只贡献 `[mcp_servers]` 等少数段。**「设为全局默认」2026-09-01 起支持**（`global_config.rs patch_grok_config`）：密钥经每个 `[model.<id>].auth_provider` 指向 `[auth_provider.mesa-<短id>]`（`command` + `args`，stdout 是令牌；1.0.70 实测，2026-11-01 起，Mesa helper 现取，找不到 helper 才写 `[model.<id>].api_key` 明文；以前写的顶层 `api_key` 撤掉）+ 每段自己的 `base_url`（**不写 `[endpoints].models_base_url`**，2026-11-01 起，见「坑」；Mesa 以前写的撤掉）+ `[models].default`（首个绑定模型）与请求策略 `[models]` 全局默认（temperature/top_p/max_completion_tokens/default_reasoning_effort/extra_headers=`$VAR` 引用，`load_toml_file` 读盘时展开，密文不落盘）；`[models]` 通用键**只设不删**（防误清用户手写值）；用户设了 `allowed_models` 时只把默认模型并进去（不在名单里拒启动）。每个绑定模型都写 `[model.<id>]` 段（name=配置名·模型；段键 = 目录模型 id，含 `/` 的 id 自动加引号）。绑定设了「API 后端」或权威层确知上下文窗口时同段再写 api_backend / context_window——这是 api_backend 在 Ccode 侧的唯一通道（overlay 白名单不放行 [model.*]），中转目录声明仍优先推荐。同段补推理强度菜单（2026-09-22，Grok 1.0.40；**2026-11-18 起只在网关库给该模型设了思考档时写**，没依据整段不碰、中转目录的 `supports_reasoning_effort = false` 原样保留，下文「改回 true」「四档」只适用于有依据时）：`supports_reasoning_effort = true` + `reasoning_efforts`（`value`/`label`/`description`，四档 xhigh/high/medium/low，与内置 grok-4.6 同形；旧 `{ effort = "..." }` 整段被忽略）。中转 `/v1/models` 不带 `reasoning_efforts` 时不写这段则 `/effort` 不出；只写 `[models].default_reasoning_effort` 也不出菜单。已有 `reasoning_efforts` 不覆盖。中转目录把模型标成 `supports_reasoning_effort = false` 时改回 true，否则菜单写了也不出。思考档只收单词闭集，斜杠串与拼写错误不写入 `default_reasoning_effort`。首版不支持的旧决策作废——`[models].default` 字段与 `[endpoints]` 段已从官方 user-guide 实证 |
| 官方账号 | `grok models`（1.0.70）列账号可用模型：stdout「  * grok-4.7 (default)」「  - grok-4.5」，要联网约 3 秒；GROK_CONFIG 覆盖层的 `[models].default/session_summary/prompt_suggestion` 对官方账号同样生效（2026-10-28 `grok -p` 实测）。`grok login`（浏览器 OAuth，auth.x.ai）/ `grok login --device-auth` / `grok logout`；凭证落 `~/.grok/auth.json`（0600，顶层 map：scope → GrokAuth{key, auth_mode, refresh_token, expires_at}，grok 自己原子重写——我们只读）。官方账号拉起必须 `env_remove XAI_API_KEY`/`GROK_CODE_XAI_API_KEY`/`GROK_MODELS_BASE_URL`/`GROK_XAI_API_BASE_URL` |
| 会话存储 | `~/.grok/sessions/<encoded-cwd>/<session-id-uuidv7>/` 目录式会话（目录 0700）：`summary.json`（info{id,cwd}、generated_title、created_at/updated_at、num_messages、current_model_id）+ **`updates.jsonl`（权威对话日志，append-only）** + `chat_history.jsonl` 等；`<encoded-cwd>` 是 cwd 的 URL 编码（超长则 slug+hash 且目录内有 `.cwd` 元数据文件）。**`~/.grok/sessions/session_search.sqlite` 只是 FTS 索引不是会话本体**，扫描须排除。项目归属以 `summary.json` 的 `info.cwd` 为准（比解码目录名可靠）。根目录随 `GROK_HOME` 搬家，Mesa 扫描 / 删除 / 导入都认（2026-11-01，`sessions::SessionRoots`） |
| 会话格式 | `updates.jsonl` 每行 `{"timestamp": <unix秒>, "method": "session/update", "params": <ACP SessionNotification>}`；消费方式 = `params.update.sessionUpdate`：`user_message_chunk`/`agent_message_chunk`（content 为 ACP ContentBlock，text 在 `content.text`）/`tool_call`/`tool_call_update`/`plan` 等，另有 `_x.ai/` 前缀扩展通知；未识别类型跳过（防御式）。token usage 在 turn 结束通知上（2026-09-22 本机实锤：`method` 为 `_x.ai/session/update`，`sessionUpdate=turn_completed`，对象在 **`params.update.usage`**，camelCase：`inputTokens`/`outputTokens`/`cachedReadTokens`/`cacheCreationTokens`/`reasoningTokens` + `modelUsage{<model>:{同名字段}}`）。`inputTokens` 已含缓存读（`cachedReadTokens ≤ inputTokens`，`totalTokens = input + output`），入库时拆成未命中输入；`reasoningTokens` 不是 total 之外的第三项，不另加。多模型按 `modelUsage` 各记各的。流式行上的 `params._meta.totalTokens` 只是累计计数，不是用量记录。早期猜测的 `params._meta.usage` / `params.update._meta.usage`（snake_case `input_tokens`）磁盘上未出现，解析器仍认，避免旧夹具失效 |
| 关键启动参数 | `-p/--print`（headless，**不读 stdin**，prompt 必须走参数）+ `--output-format plain\|json\|streaming-json`；`-m/--model`、`--cwd`、`-r/--resume [ID_OR_TITLE]`、`-c/--continue`、`-s/--session-id <UUID>`（仅新建会话，固定会话关联）、`--max-turns`、`--yolo`、`--tools/--disallowed-tools`、`--permission-mode <default\|acceptEdits\|auto\|dontAsk\|bypassPermissions\|plan>`、`--sandbox <off\|workspace\|read-only\|strict>` |
| 只读模式 | headless 已验证语义最硬的组合：**`--permission-mode dontAsk`（CI 严格白名单，非白名单工具请求直接 Cancelled）+ `--sandbox read-only`（OS 级只读，只能写 ~/.grok 和临时目录）**；研讨「能看项目」与项目助手只读查看（1.0.77 假网关实测，2026-11-14）在此基础上再加 `--output-format streaming-json --disable-web-search --no-subagents --tools read_file,list_dir,grep --deny use_tool`（封死内置 MCP 代理 `use_tool`；`read_file` 原生支持读外部目录与 `.png` 多模态附图，**切勿传 `--add-dir`**——1.0.77 虽在 `--help` 列出该参数，实传会 `rc=1` 报错 `additionalDirectories is not supported: a session works only in its cwd`）。`--permission-mode plan` 的值被接受但主会话门控链路**未确认**，不要用 |
| 技能 | `~/.grok/skills/<name>/SKILL.md`（目录+SKILL.md，与 Ccode SSOT 同构；另兼容读 `~/.claude/skills`、`~/.cursor/skills`）。首版未经实机验证，分发**强制 copy**（同 cursor 口径） |
| MCP | `~/.grok/config.toml` 的 **`[mcp_servers.<name>]` 段（TOML，不是 JSON）**——stdio = `command`+`args[]`+`env{}`+`cwd`；远程 = `url`+`type`("http"/"sse"，省略时 url 以 /sse 结尾即 sse)+`headers{}`+`bearer_token_env_var`（env 读 token 注入 Authorization: Bearer，密钥不落盘）；通用 `enabled`/`startup_timeout_sec`/`tool_timeout_sec`；headers/env 值支持 `${VAR}` 引用。grok 另兼容读 `~/.claude.json`/`.mcp.json`/`~/.cursor/mcp.json`（可在 config 关）。**2026-12-07 起（1.0.100 实测）支持一键分发写入与 `grok mcp login`**（`src-tauri/src/mcp.rs` 保格式原子读写 `[mcp_servers.<name>]` 段并写前备份，见 §10.1） |
| 安装 / 更新 | 官方脚本 `curl -fsSL https://x.ai/cli/install.sh \| bash`（mac/Linux/Git Bash）→ `~/.grok/bin/grok`；Windows `irm https://x.ai/cli/install.ps1 \| iex` → `%USERPROFILE%\.grok\bin\grok.exe`；**npm 官方包 `@xai-official/grok`**（postinstall 解压到 `~/.grok/bin/`）。自更新 `grok update`（非交互；`grok update --check --json` 机器可读）。Windows 支持官方称 best-effort |
| 坑 | `auth.json` grok 自己原子重写（0600），我们只读；`session_search.sqlite` 不是会话本体；headless 不读 stdin；`--permission-mode plan` 门控链路未确认别用；base url 注入必须走 `GROK_MODELS_BASE_URL`（见「注入 env」行），`GROK_CLI_CHAT_PROXY_BASE_URL` 是 xAI 内部代理口勿用；`GROK_DEFAULT_MODEL` 不在目录即静默回退；当前版本支持 `-m/--model`、`--reasoning-effort`，Ccode 启动时优先使用 flag；**未选模型时 Ccode 用绑定模型清单第一个兜底注入 `GROK_DEFAULT_MODEL`+`-m`（2026-09-17 实测）**——grok 按 id 路由，不注会回落 config.toml `[models].default` 的第一方 grok-* 模型，第一方 id 绕过网关直连 `cli-chat-proxy.grok.com`，网络不通的环境表现为「连接超时」而非「模型不存在」，极易误诊成网关不通；`[models].default` 与注入的 `allowed_models` 不一致会**直接拒启动**（1.0.34 实证，见「注入 env」行——Ccode 已改为 overlay 同时写 `default`）；`api_backend`/`context_window` 仍必须来自 `[model.<id>]` 或网关目录，声明非 `chat_completions` 但未登记时 Ccode 会阻止启动；**能连上 x.ai 时用非 xAI 密钥可能被要求登录**（1.0.70，2026-10-25 起 CI 实证，同版本此前不会，疑为服务端变化）：`resolved credentials auth_type=ApiKey` 之后仍 `auto-triggering login at startup`、转设备登录、不发请求；连不上 x.ai 的环境照常。`auth.preferred_method = "api_key"` 可固定只用密钥，但 GROK_CONFIG overlay 白名单不收 `auth` 段（`grok inspect --json` 实测只剩 `sections: models`），只能写用户 config.toml——Mesa 不写，暂未处理，真实中转用户撞上再定。金丝雀里 Grok 出站指向不监听的本机代理（canary.py `OFFLINE`），与连不上 x.ai 的开发机可比。**配置文件里的去向压过 Mesa 注入（1.0.70 假网关实测，2026-11-01）**：`[endpoints].models_base_url` 压过 `GROK_MODELS_BASE_URL`（文档写的 env > config 对它不成立），按连接启动的任何模型都打到那里、带着这条连接的密钥；同名 `[model.<id>]` 段自带的 `base_url` / `api_key` 压过注入（打到段的地址、用段的密钥）。`GROK_CONFIG` 覆盖层的白名单不放行改网络去向的键，命令行也没有地址参数，都盖不了。所以「设为全局」不再写 `[endpoints]`，配置里有别家地址时 Mesa 启动前拦下说明（`agents::grok_endpoint_conflict`）；同名段（设为全局写的、老会话补的）同样会把同名模型拉去那条连接，地址不是这条连接（或 helper 取的是别的网关的钥）时 Mesa 启动前拦下说明（`agents::grok_model_section_conflict`，2026-11-01 用户拍板）。启动更新检查：`GROK_DISABLE_AUTOUPDATER=1` / `--no-auto-update` / `[cli] auto_update = false` 可关，后台静默更新、不弹进对话，按 10-29 拍板不关 |
| 官方额度渠道（2026-12-01，1.0.92 本机核对） | `grok usage [--json]`：不带会话 ID 时打印套餐用量上限，但要走 Grok 后台服务（daemon 路线）；shell 路线报「`grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.」；没登录时 stderr 说未登录、退出码 1。本机无 Grok 官方登录，`--json` 的输出形状未实测，**接入前先实测**。余量卡对 Grok 官方登录只写「暂不提供」；Mesa 不读 `auth.json` 令牌、不调 grok.com 计费接口 |
| 发版复核（2026-12-03） | 核到 1.0.100（Windows 本机实测）。ACP `grok agent stdio` 在 `initialize` 阶段会向 `https://api.x.ai/v1/api-key` 探活 `XAI_API_KEY`（重试 2 次）：连不上 x.ai 会卡死 20s+ 导致建链超时，连得上 x.ai 会把第三方网关密钥外泄给 x.ai 并因 401 强弹设备登录。现非 x.ai API 连接启动时同步注入 `GROK_XAI_API_BASE_URL=<base_url>`（`extra_env` 显式覆盖优先，官方账号启动 `env_purge_list` 一并清除 `GROK_MODELS_BASE_URL` / `GROK_XAI_API_BASE_URL`）；中转对 `/v1/api-key` 回 404 时 `grok -p` 与 `grok agent stdio` 均 ~2s 正常通过，且不关闭后台静默自更新（维持 10-29 拍板）。`[endpoints].xai_api_base_url` 同为 `pin` 级别，全局写入继续不碰 `[endpoints]` |
| 发版复核（2026-11-23，v0.2.3） | 核到 1.0.92（npm latest；x.ai 更新日志未读）。金丝雀检查全过（含「全局配置」）。11-23 金丝雀报的审批菜单少「always-approve」、Windows 实时预览读不到，是 CI 跑在 1.0.89 适配（40302690）推上 main 之前：拿当次抓屏过现行 `tui-menu.ts` / `live-reply.ts`（`scripts/e2e-model-routing/capture-check.ts`），两平台预览都读出 8 行、菜单四项齐全，随本版发出。剩会话记录多 `timestamp_us`，待 `--accept` |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 仍是 1.0.77，自 11-16 无新版。无变化 |
| 发版复核（2026-11-16） | 核到 1.0.77（npm latest；alpha 已到 1.0.87）。x.ai 更新日志仍读不到（404 / 403），改读 1.0.77 二进制内置配置参考：`model.<id>.supports_reasoning_effort` 与逐模型 `reasoning_effort` 标「Deprecated; prefer `reasoning_efforts`」，仍解析；Mesa 已同时写 `reasoning_efforts` 菜单（`write_grok_reasoning_menu`），继续保留写 true，等真删再改。`auth_provider`、`GROK_MODELS_BASE_URL` / `models_base_url` 都在，金丝雀「全局配置」检查通过。注意 `~/.grok/docs/` 不随升级刷新（本机停在 10-24），复核以二进制为准 |
| 发版复核（2026-11-01） | 核到 1.0.70（对比 1.0.73 alpha 内置文档，env 表与 75 个配置键不变；x.ai 网页更新日志本机连不上，未读）。**已用**：`[auth_provider.<名>] command = …` + `[model.<id>] auth_provider = "<名>"` 由命令现取令牌，全局写入早已改用它（`global_config.rs grok_auth_provider_table`，1.0.70 假网关实测），不写明文 `api_key`；注意别与顶层 `auth.auth_provider_command` 混用。`supports_reasoning_effort` 1.0.74 alpha 文档标弃用，但中转目录常给第三方模型标 `false`、只有写 `true` 才盖得过，**保留写 true**，等 Grok 真删这个键再改（2026-11-04 复核）。1.0.74 alpha 新增 `ui.multiline_default`：开了回车变换行，见 terminal.md「Grok 多行回车」 |

## 9b. Antigravity CLI（本机 1.5.8 实测，2026-11-14）

| 项 | 值 |
|---|---|
| 二进制 / 检测 | `agy`（macOS/Linux 候选 `~/.antigravity/antigravity/bin` 等，Windows `%LOCALAPPDATA%\agy\bin`、`%USERPROFILE%\.antigravity\antigravity\bin`）；`agy --version`（输出 `Antigravity CLI 1.5.8 (...)`） |
| 注入 env + 参数 | API / 中转连接不改用户 `~/.gemini/antigravity-cli/settings.json`，也不往 shell 配置加包装函数：Mesa 在 `<config_root>/agy-settings/<uuid>.json`（目录 0700、文件 0600，自动扫 >7 天陈旧文件）生成会话级设置文件，原样保留用户非 `mesa/` 的 `customModelsConfig.customModels`（JSONC 容错读）与 `"modelProvider": "gemini"`；**内置 Gemini 家族优先从本机 `agy models` 缓存（`agy-display.json`）动态归纳**（按 `-low/-medium/-high/-xhigh/-max` 后缀合并多档家族、保留如 `gemini-pro-orchestrator-*` 等无档内置项、反向排除 API 模式会被改写为 `-preview` 的 `gemini-3.1-pro`；启动遇到未知型号时按需带冷却刷新缓存，离线回落静态兜底表），直接传 `--model <base> [--effort <档>]` 并写顶层 `"model": "<显示名>[ (<Effort>)]"`，在 TUI 内同时解锁原生上下文窗口、`/effort` 与 `/model` 档位条（新版本 CLI 新增模型无需改代码）；对其余自定义模型写 `"mesa/<m>"`（含 `"thinkingLevel"` 与 `-low`/`-medium`/`-high` 变体供外部终端 `/model` 切档）并传 `--model mesa/<选中>`。环境注入 `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL`（自动剥尾部 `/v1` 与 `/v1beta`），移除 `GOOGLE_API_KEY` 防冲突 |
| 官方端点 | Google Gemini 原生协议 `https://generativelanguage.googleapis.com`（网关槽 `gemini`） |
| 全局配置 | `~/.gemini/antigravity-cli/settings.json`（JSONC，无搬迁环境变量）。**`agy` 只从环境变量读端点与密钥，配置文件里没有 `baseUrl` / `apiKey` 字段**：因此「设为全局默认」**仅支持官方 Google 账号**（撤 `modelProvider: "gemini"`、以 `mesa/` 开头的 `model`、`customModelsConfig.customModels` 下的 `mesa/*` 条目，保 JSONC 注释与 `trustedWorkspaces` 等用户项），API / 中转连接置灰并说明原因 |
| 官方账号 | `agy login` / `agy logout`；凭证落 `~/.gemini/antigravity-cli/oauth_creds.json`（含 `access_token` 或 `refresh_token` 判已登录）。官方账号启动 `env_remove GEMINI_API_KEY`、`GOOGLE_API_KEY`、`GOOGLE_GEMINI_BASE_URL` |
| 会话存储与格式 | 默认 `~/.gemini/antigravity-cli`，并一并扫描同级 **Antigravity 桌面客户端**（`~/.gemini/antigravity/`）、`$ANTIGRAVITY_APP_DATA_DIR` 与 `~/.cc-switch/agy/*/antigravity-cli` 等外部 `--gemini_dir` 数据根：优先读 `brain/<uuid>/.system_generated/logs/transcript_full.jsonl`（缺时回落 `transcript.jsonl`，按 `step_index` 去重）；尚未生成 `brain/` 日志的纯文字外部对话只读解析 `conversation_summaries.db` 的 `conversations_fts`（运行中导出 JSONL 后自动无缝升级）。工作目录只读查 `conversation_summaries.db`（`SQLITE_OPEN_READ_ONLY \| SQLITE_OPEN_NO_MUTEX`，按所属数据根分别限定 `app_data_dir = 'antigravity-cli'` / `'antigravity'` 并排除嵌套子 Agent / `is_internal`），依次回落 `conversation_metadata.json`、`cache/last_conversations.json`、`history.jsonl`。`conversations/*.pb` protobuf 不解析。`PLANNER_RESPONSE` 行的 token 统计计入用量（`inputTokens` 不含缓存读，不二次相减）；来自 `~/.gemini/antigravity/` 的桌面端对话默认按官方订阅口径（`official = 1`）记账不虚增 API 花费，且认领逻辑与 CLI 新建会话隔离防误绑。状态分散在 SQLite + protobuf，**暂不支持 `.ccode-sessions.zip` 会话包导出** |
| 关键启动参数 | `--conversation <UUID>`（续聊：来自 `~/.gemini/antigravity/` 桌面端自动前置 `--app_data_dir=antigravity`，2026-12-07 本机 1.5.25 隔离实测 CLI 与 `agy acp` 均完整加载并保留标题；来自外部 `--gemini_dir` 根自动前置 `--gemini_dir=<目录>`）、`-i <prompt>`（交互首条提示词）、`-p <prompt>`（无头；分轮续跑加 `--output-format stream-json`）、`--settings <file>`、`--model <id>`、`--effort <low\|medium\|high\|xhigh>`（内置多档家族在 TUI 内亦可用 `/effort` 与 `/model` 切档，但会写回全局 `settings.json`，故 Mesa 内统一走重开接回；1.5.14 实测对 `gemini-4-neon` 传 `--model gemini-4-neon --effort <档>` 会弹 `⚠ Warning: --effort is not supported for model "gemini-4-neon". Ignoring the flag.` 并丢档位，多档内置家族统一改为直传目录原生组合 slug `--model <base>-<effort>` 不再另传 `--effort`，非多档模型如 `claude-sonnet-4-6` 亦仅传 `--model`）；权限档：`--mode plan`（先出方案）/ 默认（请求批准）/ `--mode auto`（帮我批准）/ `--dangerously-skip-permissions`（完全访问）。无原生会话分叉 |
| 只读边界 | `--mode plan` 仅靠系统提示词约束，进程层面没有只读沙箱保证（实测 1.5.8 仍暴露写文件工具声明）；聊天「先出方案」可用，**研讨「能看项目」与项目助手只读查看（`inspect_readonly_args`）不纳入 `agy`**；研讨「只看材料」与项目助手只看记录走临时空目录 `ai_prompt_impl_full`（`-p <prompt> --output-format stream-json`，按 `conversation_id` 标 `internal`；未显式指定连接的后台起名/翻译自动回落仍跳过 `agy`） |
| 技能 / MCP / Hooks | **全部在 `~/.gemini/config/` 下**（与 Gemini CLI 的 `~/.gemini/skills/`、`~/.gemini/settings.json` 隔离）：技能 `~/.gemini/config/skills/<name>/SKILL.md`（切勿写 `~/.gemini/skills/`，否则两家同时加载）；MCP `~/.gemini/config/mcp_config.json`（`mcpServers`，容忍首次生成的 0 字节空文件；stdio `command/args/env/cwd`，远程字段叫 **`serverUrl` + `headers`**，拒写 SSE）；Hooks `~/.gemini/config/hooks.json` 命名组 `mesa-attention`（`UserPromptSubmit` / `Stop` / `PreToolUse`，工具名 PascalCase 如 `Bash`、`WriteFile`） |
| 安装 / 更新 | macOS `curl -fsSL https://antigravity.google/cli/install.sh \| sh`，Windows PowerShell `irm https://antigravity.google/cli/install.ps1 \| iex`；暂无 `agy update` 子命令，重跑安装脚本覆盖升级 |
| 坑 | 后台小模型请求（如 `gemini-3.1-flash-lite`，1.6.4 起不带 `-preview`）同样走 `GOOGLE_GEMINI_BASE_URL`（假网关实测无云端泄漏），中转网关若无该小模型只影响后台摘要不影响主对话；聊天内 `/model` 在 API 连接下需写 `/model mesa/<模型>`（Mesa `runtimeModelSwitch` 自动补前缀）；`mcp_config.json` 首次常为 0 字节空文件，JSONC 解析前须把空串视为空对象 `{}` |
| 官方额度渠道 | 1.5.22+ 优先 `agy usage --output-format json`（独立子命令，0 token、不建会话；2026-12-04 macOS 1.5.24 已登录真机核对：顶层 `status:"SUCCESS"`、`num_turns:0`、`usage` 全 0，`command.data.groups[]` 为「Gemini Models」与「Claude and GPT models」两组，桶字段 `id` / `name` / `window`（`5h` / `weekly`）/ `remaining_fraction` / `reset_time`（ISO 8601 UTC），桶 id `gemini-5h` / `gemini-weekly` / `3p-5h` / `3p-weekly`，与 `parse_agy_usage` 一致；另带一份制表符文字的 `response`，不读，遇未知子命令非 JSON 失败自动回落旧版 `agy --print /usage --output-format json`；未登录时仍可能弹浏览器 OAuth，查询前先核对凭据在不在）。1.5.20+ 无多账号参数或环境变量，登录写死钥匙串 `gemini` / `antigravity` 一项。Mesa 不读这项内容、不刷新 Google 令牌、不调 `daily-cloudcode-pa` 内部接口（旧版托管快照多号 2026-12-01 撤下） |
| 发版复核（2026-12-03） | 核到 1.5.23（Windows 本机金丝雀检查全过；1.5.22 新增 `agy usage` 子命令与 `agy usage --output-format json`）。`official_quota.rs` 现按版本门控对 1.5.22+ 直调 `agy usage --output-format json`（旧版与非 JSON 失败自动回落 `--print /usage`），`parse_agy_usage` 同步兼容 `command.data.groups` / `data.groups` / 顶层 `groups` |
| 发版复核（2026-11-23，v0.2.3） | 核到 1.5.15（无公开更新日志）。1.5.14 的读屏与收尾变化已在本版适配（CHANGELOG）；1.5.15 金丝雀（macOS）指纹不变，基线已自动前移。无会坏 |
| 发版复核（2026-11-18，v0.2.1 / v0.2.2） | 核到 1.5.11（无公开更新日志）。官方 `claude-opus-5-5` / `claude-sonnet-5-5` 思考档到 `max`、补 `gemini-3.5-flash`，当日已按 1.5.11 对齐（CHANGELOG 未发布段）；金丝雀通过。无会坏 |
| 发版复核（2026-11-16） | 核到 1.5.9（无公开更新日志）。1.5.9 每步 `PLANNER_RESPONSE` 多了 `model`，写的是内部枚举名（自定义模型恒为 `MODEL_GOOGLE_GEMINI_INTERNAL_BYOM`）；**已修**：用量不再把它当模型名（`usage.rs agy_is_model_enum`，回落 Model Selection / 启动记录） |

## 原生分叉（2026-10-31 本机 --help + 假网关端到端 E2E_FORK=1 核实；实现 = agent_specs `fork`）

| Agent | 参数 | 能同时 `--session-id` 定新 id | 新会话文件 |
|---|---|---|---|
| claude-code 2.1.308 | `-r <id> --fork-session` | 能（不带 --fork-session 时报「--session-id can only be used with --continue or --resume if --fork-session is also specified」） | 抄全部历史 |
| codebuddy | `-r <id> --fork-session` | 能 | 抄全部历史 |
| qwen | `-r <id> --fork-session` | 不能（「Cannot use --session-id with --continue or --resume」） | 抄全部历史 |
| grok | `-r <id> --fork-session` | 能 | 抄全部历史，首条加「This session was forked from another session」提示 |
| opencode | `--session <id> --fork` | 无此参数 | 抄全部历史（库里新 ses_） |
| codex 0.163 | `codex fork <id>`（子命令，放最前；`--remote` 与权限参数同 resume） | 无此参数 | **不抄历史**，只在 session_meta 记 `forked_from_id`；模型上下文照带 |
| kimi | `kimi fork [id]`（`-y` 跳过确认）是否进交互未实测，暂不用 | — | — |
| cursor | 无 | — | — |
| gemini | 本机未装，未核实 | — | — |
| agy 1.5.8 | 无 | — | — |


**聊天（原生模式）里的分叉（2026-12-24，本机假网关实测，`chat_channel/acp.rs` 的 `fork_session`、`codex_rpc.rs`、`chat_channel.rs`）**：不靠命令行参数，经协议做。Kimi 2.11.0、Qwen 0.31.0 用标准 `session/fork`（握手声明 `sessionCapabilities.fork`；Antigravity 也声明了，没有实跑）；Grok 1.0.116 用 `_x.ai/session/fork` 再 `session/load`；CodeBuddy 2.191.5 先 `session/load`，再 `_codebuddy.ai/conversations/fork`；Codex 0.180.0 用 `thread/fork`；OpenCode 1.19.6 用 `POST /session/{id}/fork`；Claude Code 仍用 `--fork-session`。Gemini 0.74.1 不支持，Cursor 本机没装，OpenCode 2.x 没测，这三种照旧写简报另开。

1. **会话格式全是内部格式**——解析层统一防御式策略，并准备「原始 JSON 视图」作为降级。
2. **项目归属推导各家各样**——在各自 adapter 的 `list_sessions` 里解决，对上层统一暴露 `project_path`。
3. **注入模式没有统一三件套**——Claude/Gemini/Qwen(openai 协议）/旧 Kimi/CodeBuddy 有标准 env；Codex 靠 `-c` 参数；OpenCode 靠 `OPENCODE_CONFIG_CONTENT`；新 Kimi 靠 `KIMI_MODEL_*` 合成通道；Cursor 是 env（key/端点）+ flag（模型）混合；Grok 是 `XAI_API_KEY`+`GROK_*` env 三件套，当前版本另用 `-m`/`--reasoning-effort` 直传模型与思考档。`launch_plan { env, args }` 抽象覆盖了全部九种情况。
4. **前六家都有整体搬迁环境变量**（`CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`GEMINI_CLI_HOME`/`QWEN_HOME`/`KIMI_CODE_HOME`/`KIMI_SHARE_DIR`；CodeBuddy 未核实；Grok 有 `GROK_HOME`）——可做「完全隔离 profile」的进阶功能，但会连会话历史一起隔离，MVP 不用。
5. **都支持非交互模式**——为「绕过终端直接驱动 agent」留了路。
6. **只读/计划模式参数（2026-08-12 本机 `--help` 实测，「聊想法」想法期只读保护用）**：claude `--permission-mode plan`、
   codex `-s read-only`（替换 Ccode 默认注入的 `-s workspace-write`，重复 -s 生效顺序未文档化故先剔除）、
   gemini `--approval-mode plan`、kimi（新版）`--plan`、cursor `--plan`（= `--mode plan`）、codebuddy `--permission-mode plan`；
   ~~qwen 0.21.1 无 approval/plan 类参数；opencode 只有 prompt 软约束~~（2026-10-26 起两家都有，见本条末「Qwen / OpenCode」）。
   grok（源码调研，待实机验证）：`--permission-mode dontAsk --sandbox read-only`（CI 严格白名单 + OS 级只读；
   `--permission-mode plan` 门控链路未确认，不用）。
   注册表落点：`agent_specs.rs` 的 `AgentSpec.readonly_args`，应用逻辑 `agents::readonly_launch_args`。
   **Claude 计划模式的出口（2026-10-26，2.1.308 假网关 TRIGGER_PLAN 实测）**：系统提示给出方案文件路径（`~/.claude/plans/<名>.md`），
   模型先 Write 进去再调 ExitPlanMode（参数只剩已弃用的 allowedPrompts；hook 的 tool_input 由 CLI 补 `plan` 全文与 `planFilePath`，
   会话文件里的这条调用也带）。屏上「Ready to code? / Here is Claude's plan: / ╌ 方案 ╌ / Would you like to proceed?」，选项随本机设置，
   实测「1. Yes, and use auto mode / 2. Yes, manually approve edits / 3. Tell Claude what to change（下一行 shift+tab to approve with this feedback）」；
   第 3 项是能打字的一行：挪过去、打字、回车 = 带意见拒绝（工具结果「the user said: <意见>」，留在计划模式）。开工后会话文件记
   `permission-mode`（如 auto）。没写方案文件就调只问「Exit plan mode?」（1. Yes, and switch to default (ask each time) / 2. No）。
   **其余几家（同日同法实测）**：CodeBuddy 2.175 系统提示同 Claude（`.codebuddy/plans/`），ptc 下只有 REPL、写方案文件要先批一次，
   屏上「Ready to code? / 方案 / ─── / Would you like to proceed? / 1. Yes / 2. No, keep planning (escape) / 3. Exit plan mode」，
   Yes 回到启动时的权限，Exit plan mode 结束计划但工具结果告诉模型用户没批；Gemini 0.65 系统提示「implementation plan in `<目录>`」、
   `write_file` 后 `exit_plan_mode(plan_filename)`，框里「Ready to start implementation? / 方案 / 1. Yes, automatically accept edits（→ Auto-Edit）/
   2. Yes, manually accept edits（→ Default）/ 3. Type your feedback...（直接打字）」；Kimi 2.3.1 系统提示「Plan file: <路径>」、Write(path)
   后 ExitPlanMode，屏上「Current plan ┌ plan: … ┐ / Ready to build with this plan? / 1. Approve / 2. Reject / 3. Revise」，Revise 回车后
   出「Type feedback · ↵ submit」再打字。改方案的意见四家都回成带意见的拒绝。Grok 1.0.70 只读档下 exit_plan_mode 仍可调，
   弹 a approve / s request changes / c comment / q quit 的方案查看器，但只读沙箱不随之放开；Codex 只读档没有结束计划的工具；
   Cursor 假网关下起不来未核实。
   **Qwen / OpenCode 接上只讨论（2026-10-26 同法实测）**：Qwen 0.25.3 `--approval-mode plan`——改状态的命令直接拦下
   （「Plan mode blocked this shell command…」），`exit_plan_mode(plan=全文)` 没有方案文件，屏上「? ExitPlanMode Plan: / 方案 /
   Would you like to proceed? / 1. Yes, restore previous mode (default)（→ Ask permissions）/ 2. Yes, and auto-accept edits /
   3. Yes, and manually approve edits / 4. No, keep planning (esc)」；Dual Output 旁路把它报成 can_use_tool（Approve / Reject Plan），
   聊天层不用旁路的两键，交给屏上那张。OpenCode 1.19.3 `--agent plan`：自带 plan agent 只禁改文件，bash / task / MCP 不问就跑
   （`echo > 文件` 实测写成），plan_exit 要 `OPENCODE_EXPERIMENTAL_PLAN_MODE=1` 才有；Mesa 只讨论时经 OPENCODE_CONFIG_CONTENT 给
   agent.plan 注入 `"*":"ask"` 再放行只读几样、edit 只放行 `*opencode/plans/*.md`（规则按顺序后者优先，serde_json 键名排序 * 在前），
   实测 bash 先问、方案照写进数据目录 plans/。屏上「Plan at <文件> is complete. Would you like to switch to the build agent and start
   implementing? / 1. Yes / 2. No」（各带一行说明，当前项只靠序号颜色：6a91c6 对 808080），Yes 切到 build agent。
   两家都按版本放行（`agents::readonly_min_version`：Qwen 0.25.3、OpenCode 1.19.3），查不到或更旧 = 不支持只讨论。
   **模型路由端到端核对（2026-10-17，`scripts/e2e-model-routing/`）**：Claude 2.1.292 / CodeBuddy / Codex / Qwen / Kimi / OpenCode / Grok
   的请求都带所选模型（Claude `/v1/messages`、Codex `/v1/responses`、其余 `/v1/chat/completions`，Grok 先 GET `/v1/models`；
   OpenCode、Qwen 的标题 / 记忆小任务也用所选模型）。Claude 的 settings.json env 压过进程 env：用户级 env 里的
   `ANTHROPIC_DEFAULT_HAIKU_MODEL`（会话标题 query_source=generate_session_title 用它）与 `CLAUDE_CODE_SUBAGENT_MODEL`（子 agent，
   `[1m]` 后缀发请求时去掉）会盖过 Mesa 未填的槽——见 profiles.md 模型配置约定。Gemini 0.64：认证只看 settings 的
   `security.auth.selectedType`（`configuredAuthType || getAuthTypeFromEnv()`），设了 `GOOGLE_GEMINI_BASE_URL` 时环境推断为 gateway 而
   CLI 模式不收；`GEMINI_CLI_SYSTEM_SETTINGS_PATH` 文件须归 root（普通用户写的静默跳过）；无头模式在未信任目录要 `GEMINI_CLI_TRUST_WORKSPACE=true`。
   **原生权限档（2026-10-17 本机 `--help` 实测，聊天权限菜单四档用）**：请求批准 / 帮我批准 / 完全访问 =
   claude / codebuddy / grok `--permission-mode default|auto|bypassPermissions`（claude 2.1.292 PTY 实测：default 显示「manual mode on」，
   auto 是它的新默认「auto mode on」，bypassPermissions 首次启动弹「WARNING: Bypass Permissions mode」确认菜单、默认高亮 No）；
   codex `-a on-request` / `--approve-for-me`（帮助文字：经自动评审放行，用 workspace-write 沙箱）/ `-a never -s danger-full-access`
   （ask 保留 Mesa 默认 `-s workspace-write`；auto、full 先剔原 -s——**`--approve-for-me` 与 `-s` 同给时 codex 0.163 拒绝启动**
   「the argument '--sandbox' cannot be used with '--approve-for-me'」，2026-10-18 实录）；qwen `--approval-mode default|auto|yolo`（auto = LLM 分类器）；
   gemini `--approval-mode default|yolo`（无分类器档；本机未装，按官方文档）；kimi 无「请求批准」参数，`--yolo`（Ask When Needed）/
   `--auto`（Never Ask）；cursor `--auto-review`（服务端分类器）/ `--force`；opencode 只有 `--auto`。注册表落点
   `AgentSpec.permission_args`，应用逻辑 `agents::permission_launch_args`。
   **聊天层第三期逐家抓屏（2026-10-18，假 API + PTY，`scripts/e2e-model-routing/chat-capture.py`）**：
   - 审批菜单（发「跑一条命令」的工具调用）：Claude 2.1.292「Do you want to proceed? / ❯ 1. Yes / 2. Yes, and always allow access to
     <折行路径>…」（虚线框夹命令；**按 y 无效**，回车 / 数字 / 方向键有效）；Codex 0.163 沙箱内命令不问，申请出沙箱
     （`sandbox_permissions: require_escalated` + `justification`；只给 justification 不给 sandbox_permissions 会被它退回）才弹
     「Would you like to run the following command? / › 1. Yes, proceed (y)」，`--approve-for-me` 把出沙箱请求交给自动评审
     （guardian，要真模型）；Qwen 0.25「Allow execution of: 'echo'? / › 1. Yes, allow once」，auto 档交给 LLM 分类器（分类器答不出时
     退回问人并建议切 Default）；Gemini 0.64 整个审批画在 ╭│╰ 框里「Allow execution of [Shell]? / ● 1. Allow once」；
     Kimi 2.2「▶ Run this command? / ▶ 1. Approve once」，`--yolo` 普通命令直接放行；CodeBuddy 2.168 ptc 模式只给一个 `REPL` 工具
     （JS 里 `await Bash({ command })`），审批框「Confirm … Are you sure you want to do this? / > 1. Yes」，auto 档交给它的分类器；
     Grok 1.0.62 单选「2 (●) Yes, proceed / 3 (○) No, reject」。七家方向键 + 回车都能选中（Kimi 的 CSI-u 回车也行）。
   - 屏上流式：Claude、Codex、Qwen、Gemini、Grok、Kimi 都是逐行画出（各家行首符号与输入框形态见 `src/live-reply.ts` 文件头）；
     **CodeBuddy 生成中只画「✹ Waking… (streaming · ↓ N tokens)」，写完才一次画出**；OpenCode 分栏整屏重绘，不按行排。
   - 读回：Gemini `/model set x` 回显「ℹ Model set to x」，底栏右下也写模型；Codex 底栏「<模型> <档位> · <目录>」；Qwen 0.25.1
     `/effort low` 后屏上只剩空的「●」，档位写在底栏「➜ 目录 · 模型 档位」；Grok 输入框下边写的是连接里的显示名（不一定是模型 id）。
   - 中途换模型：Kimi 用 Mesa 接口连接（环境变量只带一个模型）时 `/model <别名>` 报「Unknown model alias」——只认它配置文件里的别名；
     CodeBuddy `/model x` 只认它自家的模型清单。
   - **中途切换会写回全局配置**（临时 HOME 里比对切换前后的配置文件）：Claude 2.1.292 `/model x` → settings.json `"model"`，`/effort l` →
     settings.json 里该模型的 `effortLevel`（回显都写「saved as your default for new sessions」）；Codex 0.163 `/model` 选择器 → config.toml
     `model` 与 `model_reasoning_effort`（回显「• Model changed to gpt-6.1-sol low」，选择器列官方模型不列自定义 provider 的 catalog）；
     Grok 1.0.62 `/model x` → config.toml `[models] default`；Qwen 0.25 `/effort l` → settings.json `reasoningEffort`；Kimi 2.2 `/effort off` →
     config.toml thinking `enabled = false`。不写的：Gemini 0.64 `/model set x`（只管这一段）、Grok `/effort`。Mesa 据此改为重开接回（switch-strategy.ts）。
     2026-11-11 按本机新版本重测，见「会话内换权限 / 思考档」节（Claude 2.1.311 `/effort` 仍写、不再弹确认；Codex 0.166 生成中也收 `/model --reasoning`；Kimi 2.5.3 选择器 Alt+S 只改本段）。
   **Claude 2.1.292 中途 `/model X`、`/effort L` 都先弹确认菜单**（「Switch model? / Change effort level?」，▔ 边框 + ❯ 1. Yes / 2. No），
   确认后回显「Set model to X and saved as your default for new sessions」（写 settings.json 的 model；effort max 是 this session only）。
7. **模型能力元数据统一走 `model_registry.rs`**（2026-08-17 起；2026-08-26 扩为分层数据源）：**逐字段**查询链 =
   用户覆盖文件（model-capabilities.json）> **网关实测缓存**（model-capabilities-relay.json，
   「获取模型」时 fetch_models 顺带解析 OpenRouter 风格 /models 元数据落盘，最准）> **公共能力库**
   （model-capabilities-db.json，配置页 ⋯ 菜单主动下载：models.dev 优先、OpenRouter 回落——
   models.dev 本机直连超时实证）> 内置前缀表 > 关键词推断兜底。能力字段四项：thinking/context/output/vision，
   **全 Option——「这层不知道」继续向下找，显式 false 只在数据源如实给出时生效**（网关只报上下文不挡公共库的推理声明）。
   kimi 的 capabilities/max_context_size、codex catalog、opencode 的 reasoning/limit/modalities 全从这条链出；
   内置表宁缺毋滥（收错比漏报有害）。
   **声明层 vs 估值层（2026-09-26）**：兜底层（`fallback_context_size` 的 128K/256K/1M、关键词推断 thinking、
   硬编码视觉清单）是**已知会错**的一层，只能喂 UI 显示；写进别人家配置的值必须走 `model_*_declared_for`
   （只认链上显式值的三个访问器，未命中 = 不知道）。分流口径按**目标格式的必填性**：
   可省略的未知就不写（codex catalog 的 context_window/max_context_window/input_modalities、codex `-c` 两键、
   kimi `KIMI_MODEL_MAX_CONTEXT_SIZE`）；必填的写保守下限并注明不是声明（kimi config.toml `max_context_size`——
   二进制无值硬抛；opencode `limit.*`——`limit` 键存在则 context/output 强制）。
   理由：把 128K 猜测当声明写进 codex `-c model_context_window` 是硬覆盖，会把 codex 自带 registry 认得的
   272K/1M 窗口**压低**，比不写更坏；`input_modalities: ["text"]` 则是替用户断言「这是纯文本模型」，
   中继上的视觉模型会在 CLI 里丢掉图像输入。
   有能力声明通道的只有 kimi/codex/opencode/claude；gemini/qwen/codebuddy/cursor/grok 无此机制（2026-08-25 逐家核实）。
   各通道声明面（2026-08-25 补齐，字段可用性见上条）：codex catalog = context_window + effective_context_window_percent(95) +
   input_modalities（`model_supports_vision`）+ supports_search_tool(false) + reasoning levels（前两者可选，未知即缺省）；
   kimi = max_context_size（config.toml 必填 / env 可省）+
   capabilities（补集写入：env 通道恒写 `tool_use` + 保留 CLI 缺省里未被声明为假的成员；config.toml 通道仅写声明为真的成员、未确知则整键省略；详见 profiles.md 硬规则）；
   opencode = limit.context/output（整块可省，写了才两项必填；Mesa 只在确知窗口时写，2026-11-18）+ reasoning + modalities（视觉模型 input 加 image；tool_call 缺省即开，实测请求带全量
   工具）；claude = 显示名槽 + CLAUDE_CODE_MAX_CONTEXT_TOKENS（非 Claude 模型一律写，查不到的写 200000，2026-12-24；不需要时清旧值）。
   注意边界：streaming/function calling/结构化输出是协议层能力（声明补不了）；web search/file search/code interpreter
   等 hosted tools 是第一方服务端能力，第三方中继没有对应物，声明了等于摆死工具——如实不写。

8. **请求策略不是通用请求代理**（2026-08-27；2026-08-30 拆层后载体改到网关模型行）：
   可迁移声明仍是 `temperature`、`top_p`、`max_output_tokens`、`reasoning_effort`，以及 Header 名到环境变量名的引用。
   Header 存在**网关**；思考档/温度/输出上限存在**网关的每个模型**。启动只取当时选中模型上、且求交允许的字段。
   扁平 `Profile.requestPolicy` 是物化视图，不是落盘形状。Ccode 当前在启动计划中只注入各 Agent 已核实的环境变量/命令行参数，不重写 HTTP body；能力未知或不支持时保留配置、
   在校验结果提示并跳过强制注入。Header 值必须由用户在运行环境提供，网关不落密文。真实请求级注入若以后实现，
   必须按「Agent + protocol」建立逐字段适配和测试矩阵，不能把 `max_output_tokens` 直接等同为所有 CLI 的 `max_tokens`。

   逐字段通道实证（2026-08-28，Windows 本机安装二进制 strings/配置 schema；实现见 `agent_specs.rs`
   `request_policy_support`）。**2026-09-01 起取值按入口记账**（旧 supported 一词被求交器误当
   「启动可注」，qwen 温度被画成可注入即此案）：`inject` = 启动注入（env/flag/内联/overlay，
   拉起即生效）；`persist` = 仅「设为全局默认」写 CLI 配置文件可达；`tui` = 仅进程内原生命令
   （如 /effort），Ccode 不携带存储值；`unsupported` = 协议支持但 CLI 无入口；`unknown` = 未实证。
   求交器 `combo.rs` 的 `inject_*_allowed` 只认 inject；persist 字段存储可携带（可编辑、
   设为全局要写）但启动不注；协议维度在 `channel_status_for` 门控（kimi effort 仅 kimi 协议通道）：
   - **claude-code**（v2.x exe，全五项 inject）：temperature/top_p 经 `CLAUDE_CODE_EXTRA_BODY`
     （env 解析为 JSON 对象后展开进 API 请求体，反编译实证）；`CLAUDE_CODE_MAX_OUTPUT_TOKENS`；
     `CLAUDE_CODE_EFFORT_LEVEL`（同 `/effort`，档位闭集 low/medium/high/xhigh/max，保存期校验）；
     `ANTHROPIC_CUSTOM_HEADERS`（`Name: value` 逐行）。
   - **codebuddy**（claude-code fork，env 前缀独立，无 EXTRA_BODY/EFFORT 入口）：
     `CODEBUDDY_CODE_MAX_OUTPUT_TOKENS`、`CODEBUDDY_CUSTOM_HEADERS` 实证 → inject；
     temperature/top_p → unsupported；effort → inject（`--effort`，2026-12-24 起接中转也开）。
   - **codex**：temperature/top_p 仅存在于 wire schema（ModelPreferences），config 无键；
     二进制里的 `max_output_tokens` 全部是 exec pragma（工具输出截断）非模型请求 → unsupported；
     `model_reasoning_effort`（config 键）与 provider `http_headers`/`env_http_headers` 实证 → inject。
   - **gemini**：settings schema chunk 内 temperature/topP/maxOutputTokens 零命中 → unsupported；
     headers：`GEMINI_CLI_CUSTOM_HEADERS`（逗号分隔「名: 值」，0.66 parseCustomHeaders；2026-11-04 假网关实测请求带上）→ inject。
     effort 未核实 → unknown（modelConfigs.customAliases 可挂生成参数但需 experimental
     开关且消费链未逐键实证，不接线）。
   - **qwen**（0.22.0 bundle 复核，2026-09-01，旧「无通道」结论修正）：temperature/top_p/
     max_output_tokens 通道 = settings.json **条目级** `generationConfig.samplingParams`
     （snake_case 线格式键名 temperature/top_p/max_tokens；dialog schema 未列该子键——「代码读、
     schema 未写」的半隐藏通道，条目级优先于顶层 model.generationConfig，逐字段合并实证）
     → persist（「设为全局」写入；启动 env 够不到）。**2026-11-01 起启动也能注**：系统设置覆盖层里本次条目的 samplingParams，通道表改 inject。env 侧仅 `QWEN_CODE_MAX_OUTPUT_TOKENS`
     一条策略通道（条目已配 samplingParams 时被跳过）。注意：条目配了 samplingParams 会跳过
     qwen 的 known-model max_tokens 自动钳制，用户显式值原样下发（超上限 400 风险自控）。
     effort：无注入通道；但 0.22.0 有 `/effort low|medium|high|xhigh|max` 直切命令
     （写运行时 reasoning.effort，effortCommand 实证）→ effort_levels 状态栏槽位已接。
     headers：`generationConfig.customHeaders` 在字段白名单内但请求注入点未逐键实证 → 保守 unknown。
   - **opencode**：config schema 实证 agent/model options 含 temperature/topP/maxOutputTokens/
     reasoningEffort（枚举），provider options 支持 headers → 全 inject。
   - **kimi**（2026-08-28 二进制反编译实证）：`KIMI_MODEL_THINKING_EFFORT` 原样透传 + 小写归一，
     env 路径无闭集校验（合法值随模型 catalog 漂移：low/medium/high/xhigh/max/on/off），但**仅
     kimi 协议通道读取**，anthropic/openai 兼容通道静默忽略 → reasoning_effort inject。
     **2026-11-04 假网关实测 2.4.1 补齐其余四项 → 全 inject**：`KIMI_MODEL_TEMPERATURE` / `KIMI_MODEL_TOP_P` /
     `KIMI_MODEL_MAX_COMPLETION_TOKENS`（合成通道 modelOverrides，kimi 协议发 max_completion_tokens、openai / anthropic 发
     max_tokens，三种协议都带）、`KIMI_CODE_CUSTOM_HEADERS`（每行「名: 值」，所有渠道都带）；只在合成通道启用（有模型）时生效。
     求交按绑定 protocol 门控（combo.rs channel_status_for：非 kimi 协议的绑定该字段按 unknown 计）。
     配套（2026-09-01 语义核实，判决**不接入自动注入**，留 extra_env 逃生口）：
     `KIMI_MODEL_ADAPTIVE_THINKING`（布尔）是 Anthropic 思考 wire 形态开关（true=adaptive 新形态
     带 effort 透传 / false=budget 旧形态收敛档位 / 未设=按模型家族+档位自动推断），**仅 anthropic
     兼容通道读**——Ccode 缺省 kimi 原生通道下是死参数，且形态正误取决于模型代际+中转实现，
     注错 = 请求 400；`KIMI_MODEL_REASONING_KEY` 是思考字段方言 pin，**仅 openai 兼容通道读**，
     正确取值取决于中转方言（本地无可推导依据），缺省三键自动探测已覆盖常态（DeepSeek/
     OpenRouter），explicit pin 是异常中转的修复手段。
   - **grok**（v1.0.5 二进制 + 随附 README 双实证，全五项 inject）：通道是 config 不是 env
     （GROK_* 无此类变量）。Ccode 侧接线（2026-08-31，main 源码实证）：GROK_CONFIG overlay 白名单
     （`config_override.rs OVERLAY_ALLOW_PATHS`，fail-closed 丢弃未列出键）只放行 `[models]` 全局块，
     **逐模型 `[model.<id>]` 明确不在内**（源码注释原话 "not the per-model [model.<id>] block"）——
     故五项全经 `[models]` 全局默认注入（temperature/top_p/max_completion_tokens/
     default_reasoning_effort/extra_headers=`$VAR` 引用，overlay 管线会展开 env 变量）；
     `api_backend`/`context_window` 是 `[model.<id>]` 字段，overlay 注不进——Ccode 侧通道 =
     绑定级「API 后端」字段 +「设为全局默认」写 `[model.*]` 段（2026-09-01 起；context_window
     只写权威层值：用户覆盖/网关实测缓存，估值层不配覆盖目录声明）；中转 `/models` 目录条目
     （`apiBackend`/`contextWindow`，`parse_remote_model_value` 实证解析）仍是首选渠道；
     目录缺 contextWindow 时 grok 按 256_000 计。
   - **cursor**：本机未安装（2026-08-28），无法 strings 实证——保持全 unknown，装机后补。
   - 汇总：claude-code 全五项 inject、codebuddy max output+headers+effort inject、codex effort+headers inject、
     gemini 前三项 unsupported、qwen 温度/topP persist + max output inject + effort tui、
     opencode 全五项 inject、kimi effort inject（协议门控）、grok 全五项 inject（overlay [models] 全局默认）。

   接线状态（2026-08-28 第二批）：`launch_plan` 已接 claude-code（EXTRA_BODY 合并
   temperature/top_p + MAX_OUTPUT_TOKENS + EFFORT_LEVEL + CUSTOM_HEADERS）、codebuddy
   （CODEBUDDY_ 前缀两条）、codex（`-c model_reasoning_effort` + provider `env_http_headers`，
   无 base_url 时 headers 无处挂载不注）、opencode（OPENCODE_CONFIG_CONTENT 的 model options 四项
   + provider options.headers，headers 值拉起瞬间从进程环境解析——只在 env 内联合并不进
   opencode_provider_json，防全局写入路径把密文落盘）、kimi（KIMI_MODEL_THINKING_EFFORT，仅
   kimi 协议通道）、grok（GROK_CONFIG overlay 的 [models] 全局默认五项，2026-08-31 白名单
   源码实证后接线；headers 以 $VAR 引用透传不解析密文）、qwen（QWEN_CODE_MAX_OUTPUT_TOKENS
   一条 env，2026-09-01；temperature/top_p 走「设为全局」的条目级 generationConfig.samplingParams）。
   「设为全局」侧的条目级策略写入：opencode models.*.options 四项、kimi [models.*]、qwen
   generationConfig.samplingParams 三项（均按各模型自己的值）。claude 另接
   CLAUDE_CODE_SUBAGENT_MODEL（名单 ≥3 时复用 HAIKU 槽，启动注入与设为全局同键，2026-09-01）。
   只注用户填了的字段；extra_env 仍最后注入可覆盖；官方账号拉起不注策略。

   网关体检探针（2026-08-28，`profile_validation.rs probe_gateway_slot`）：绕过 CLI 直连端点发
   max_tokens=16 的最小请求，观测裸响应回答「网关把请求怎么了」——① 基础请求（鉴权+模型存在）
   ② 裸 stream:true 看回不回 SSE ③ 带请求策略参数再发流式（对比②定位「加参数就不流式」的降级）
   ④ 自定义 Header 接受度（值从进程环境解析，未设置的变量名在结果里点名）。鉴权镜像 CLI 真实
   形态（claude/codebuddy 走 Bearer 同 ANTHROPIC_AUTH_TOKEN 口径）；cursor 专有协议与 gemini
   协议暂不支持探针。出站文案统一过 redact_sensitive_text。

   配套防护（2026-08-28）：Anthropic 通道 Base URL 以 `/v1` 结尾会被 SDK 拼成 `/v1/v1/messages` 404
   （实测），且「获取模型」走 OpenAI 风格 `{base}/models` 照样成功、极具迷惑性——profile 校验给提醒
   （不阻断保存），配置弹层 Base URL 行内同步警示。

## 会话内换权限 / 思考档（2026-11-11 实测；设计 docs/archive/design/design-chat-inline-switch.md）

先查二进制 / 随包文档里的命令表，再用 `chat-capture.py` 的 `MID_CMD` / `MID_KEYS` 一幕实跑：临时 HOME + 假网关，第一轮先慢慢想
（`TRIGGER_THINK`，`E2E_THINK_FILE` + `E2E_THINK_CHUNK=20` + `E2E_THINK_DELAY=1.2` 拉到二十多秒）再调工具，**想的时候**发命令或按键；
同一轮随后的工具调用问不问人 = 是否这一轮生效，`MID_THEN` 下一轮的请求参数 = 思考档何时生效；发命令前后比对临时 HOME 整棵目录
（配置类给差异）与会话文件新增行。「写全局」只算设置 / 配置文件的**语义**变化，计数、输入历史、MRU、缓存、启动时自己装插件不算。

| 家 · 本机版本 | 会话内换权限 | 生成中 | 写全局 | 会话文件里的换档记录 | 思考档 | 生成中 | 写全局 |
|---|---|---|---|---|---|---|---|
| Claude Code 2.1.311 | ⇧Tab 轮换：default → acceptEdits → plan → auto → manual(=default) → …（不是 bypass 启动的轮不到 bypass；从 bypass 按一下到 auto）；`/permissions` 只管允许 / 拒绝规则 | 能按，**这一轮生效**（auto→manual 后同一轮的工具改成问人） | 否（`.claude.json` 只动计数与 `lastPlanModeUse`） | `{"type":"permission-mode","permissionMode":…}` | `/effort <档>`；⇧↑/⇧↓ 生成中按无反应 | 能发，不再弹确认，回显「saved as your default for new sessions」，下一轮生效 | **是**：settings.json 该模型的 `effortLevel` |
| Codex 0.167.1（先在 ChatGPT.app 自带的 0.166.0-alpha.6 上测，正式版复测结论相同） | `/permissions` 选择器「Update Model Permissions」：1. Ask for approval / 2. Approve for me / 3. Full Access / 4. Read Only；选 Full Access 还要再答一层「Enable full access? › 1. Yes, continue anyway」 | 能发、选择器照弹（**不再拒收**），**下一轮生效**（这一轮余下的工具仍按原档） | 否（只动会话文件与 `history.jsonl`） | `event_msg` `thread_settings_applied{thread_settings.approval_policy}`，下一轮 `turn_context` 也带 | `/model <模型> --reasoning <档>` | 能发，回显「Model changed to … for this session only」，下一轮请求 effort 即新档 | 否 |
| Kimi Code 2.5.3 | `/permission` 选择器「Select permission mode」：Always Ask(manual) / Ask When Needed(yolo) / Never Ask(auto)，每项下面一行说明；`/yolo`、`/auto` 已在别档时打开同一选择器并预选，不直切 | 能发（命令表 `availability:"always"`），**这一轮生效**（切到 Never Ask 后同一轮的工具直接跑） | 否（只动本会话 `state.json` 与缓存） | `wire.jsonl` `{"type":"permission.set_mode","mode":…,"time":…}`；非默认档启动时开头就有一条；**不带参数接回旧会话时沿用会话里存的档、不再写一条**——以最后一条为准 | `/effort` 横排选择器「[ On ]  Off」，←→ 切，**Alt+S 只改本段**；带参数 `/effort off` 存成默认 | 能发，回显「Takes effect from the next turn.」 | 带参数 / 选择器回车：**是**（config.toml thinking `enabled`）；**Alt+S：否**（回显「… for this session only」）。Alt+S 只认 kitty 写法 `\x1b[115;3u`，传统 `ESC s` 无效 |
| Qwen Code 0.26.7 | `/approval-mode <plan\|default\|auto-edit\|auto\|yolo>`；⇧Tab 轮换 default → auto-accept edits → Auto mode → YOLO mode | 斜杠命令**排队**（「⏳ 1 queued」），这一轮结束后执行；⇧Tab **这一轮生效** | 否 | 未见换档事件（斜杠命令原文记成 user 行） | `/effort <档>` | 排队，结束后执行 | **是**：settings.json `model.reasoningEffort` |
| Gemini CLI 0.68.0 | ⇧Tab 轮换 manual → auto-accept edits → plan → manual（无 yolo）；Ctrl+Y 开关 YOLO；`/permissions` 是目录信任 | ⇧Tab / Ctrl+Y 能按；Ctrl+Y **立刻生效**（挂着的审批被自动放行） | 否 | 无（离开 plan 时会话里记一句「User has manually exited Plan Mode…」） | 无命令 | — | — |
| Grok Build 1.0.77 | ⇧Tab 轮换 default → plan → auto-review → always-approve；`/always-approve`、`/auto` 是开关（对已在的档再发一次回 ask） | 能发 / 能按，**这一轮生效** | 否（`config.toml` 启动时会被 Grok 重排格式，语义不变；`slash-mru.json` 记最近用的命令） | `events.jsonl` 每轮 `turn_started` 带 `yolo_mode`，无单独换档事件 | `/effort <档>` | 未实证：假网关模型没声明思考档（「current model does not support reasoning effort」）；1.0.62 时不写配置 | 未实证 |
| OpenCode 1.19.5 | 无权限档；Tab / ⇧Tab 换代理（Build / Plan） | — | — | — | Ctrl+T 轮换模型变体 | 未实证：假网关模型没有变体 | 未实证 |
| CodeBuddy Code 2.182.0 | 只有 ⇧Tab 轮换：default → **bypassPermissions** → acceptEdits → auto → plan → delegate | 能按，**这一轮生效**；从 default 按一下就是 bypass | 否 | 未见 | 无 `/effort`（Tab 切思考，文档说部分支持） | — | — |
| Cursor CLI 2026.11.10 | `/run-everything`；`/settings` 的 Approval mode（Allowlist / Auto-review / Run Everything）；⇧Tab 换的是 Agent / Plan / Ask / Debug | 未实证：只认 cursor.com 账号，假网关起不来 | 未实证 | 会话元数据存 `approvalMode` | 未见命令 | — | — |

要点：

- **替人按键要防竞态**：生成中开着权限选择器时，工具调用的审批菜单会顶上来。第一次实跑按行数算方向键格数（Kimi 每项下面一行说明，多挪了两格），
  挪的时候审批菜单出现，最后那下回车**批准了工具调用**、换档没换成。Mesa 只能按选项原文算格数，回车前再读屏核对仍是这张选择器、高亮停在目标上
  （`tui-menu.ts menuReadyToConfirm` 的口径），对不上就 Esc，绝不回车。
- 结果行（聊天层收「命令 + 结果」用）：Kimi「Permission mode: <档>」/「Permission mode unchanged: <档>」/「Thinking set to <档>[ for this session only]. Takes effect from the next turn.」；
  Codex「Model changed to … for this session only」，换权限后底栏档位变；Qwen 底栏「YOLO mode (shift + tab to cycle)」；Grok 输入框下沿「· always-approve」与「⚠ Always-approve ON: …」。
- 轮换型（⇧Tab、开关命令）只能从「当前是哪一档」推下一档，CodeBuddy 第二档就是 bypass，Grok / Gemini 的开关对已在的档再按一次会切回去——不适合替人按。

## 10. MCP 配置分发调研（2026-08-10 起；2026-11-14 加入 agy，2026-12-07 补齐 grok 保格式写入——十家全部支持一键写入分发）

**目标**：Ccode 维护一份 MCP server 清单，一键分发进各 CLI 自己的配置文件。本节是实现规格的单一出处——写字段/路径前以此为准，不要凭印象。

### 10.1 分发通道总表

| CLI | 用户级配置落点 | 顶层键 | 格式 | 分发主通道 | 备选通道 |
|---|---|---|---|---|---|
| claude-code | `~/.claude.json`（**高频共享状态文件，高危**） | `mcpServers` | JSON | 项目级 `<repo>/.mcp.json`（独立单用途文件，最安全；交互会话有审批闸） | `claude mcp add --scope user`（CLI 自己做读改写） |
| codex | `~/.codex/config.toml`（与 model/notice/trust 同文件） | `[mcp_servers.<name>]`（下划线） | TOML | `codex mcp add/remove`（原子写；add 命中 OAuth server 会弹浏览器登录，注意） | 读-改-原子写 config.toml 只动 `mcp_servers` 段 |
| gemini | `~/.gemini/settings.json`（混合状态文件） | `mcpServers` | JSONC（容忍注释） | `gemini mcp add/remove -s user`（**scope 默认 project，必须显式 user**） | 读-改-合并写 settings.json 只动 `mcpServers` 键 |
| qwen | `~/.qwen/settings.json`（Ccode「设为全局」已写同文件） | `mcpServers` | JSONC | **直接写用户级 settings.json**（免审批 + 运行时热加载；JSON 损坏会被 CLI 清空重置，必须原子写+备份） | `qwen mcp add`（scope 默认 user，逐条无批量） |
| opencode | `~/.config/opencode/opencode.json(c)`（三个文件合并加载：config.json→opencode.json→opencode.jsonc，写已存在者） | `mcp` | JSONC | 直接写文件（纯用户设置文件，最友好；`mcp add` 只能写全局且无 remove） | `opencode mcp add`（非交互，保注释） |
| kimi | `~/.kimi-code/mcp.json`（`KIMI_CODE_HOME` 可搬迁；**MCP 专用纯声明文件，引擎只读不写**） | `mcpServers` | JSON | **直接写文件**（无可脚本化 CLI 命令，TUI `/mcp-config` 不算） | —（只能写文件；写后新会话生效） |
| codebuddy | `~/.codebuddy/.mcp.json`（MCP 专用文件，回退链 mcp.json→.codebuddy.json） | `mcpServers` + 并列 `disabledMcpServers` | JSONC | `codebuddy mcp add-json -s user`（默认 scope 是 local，寄生全局状态文件，禁用） | 直写 user 级 .mcp.json（保留 disabledMcpServers 键；有 watch 热生效） |
| cursor | `~/.cursor/mcp.json`（**CLI 与 IDE 共享**，写入同时改变 IDE 行为） | `mcpServers` | JSON | **直接写文件**（CLI 无 add/remove 子命令；`agent mcp list` 是交互 TUI 不能用于校验） | —（全局 server 免审批，项目级逐工作区批准） |
| grok | `$GROK_HOME/config.toml`（缺省 `~/.grok/config.toml`，与 model/hooks 同文件） | `[mcp_servers.<name>]`（**TOML 段**，非 JSON） | 读-改-原子写 config.toml 只动 `mcp_servers` 段（`write_toml_entry` 保格式+写前备份，2026-12-07 实测 1.0.100 落地） | `grok mcp add/remove/login`（grok 亦兼容读 `~/.claude.json`/`.mcp.json`/`~/.cursor/mcp.json`） |
| agy | `~/.gemini/config/mcp_config.json`（**CLI 与 Antigravity 桌面客户端共用**；首次生成可能为 0 字节空文件） | `mcpServers` | JSONC（容忍注释与 0 字节空文件） | **直接写文件**（远程字段名 **`serverUrl`** + `headers`，不支持 SSE；stdio `command/args/env/cwd`） | — |

### 10.2 条目 schema 映射（Ccode 统一模型 → 各家字段）

Ccode 清单模型只收公共子集：stdio（command/args/env/cwd）+ remote（url/headers）+ enabled（v3.93 已落地：
清单级全局开关，停用 = 从各 agent 移除条目但保留 apps 映射，重开按原样重投——各家条目 schema 无原生禁用字段，
故不停用各家配置表达，codebuddy 的 `disabledMcpServers` / grok 的 `enabled` 暂不接入）。映射表：

| Ccode 字段 | claude | codex (TOML) | gemini | qwen | opencode | kimi | codebuddy | cursor | grok (TOML) | agy |
|---|---|---|---|---|---|---|---|---|---|---|
| stdio | `command/args/env`（显式 `type:"stdio"`） | `command/args/env/cwd`（有 command 即 stdio） | `command/args/env/cwd` | 同 gemini | `type:"local"`，**command 是数组**（命令+参数合一），env 叫 `environment` | `command/args/env/cwd`（无 transport 自动推断） | `type:"stdio"` + command/args/env | command/args/env（type 可省略） | `command/args/env/cwd`（有 command 即 stdio；通用 `enabled`/`startup_timeout_sec`/`tool_timeout_sec`） | `command/args/env/cwd` |
| remote | `type:"http"` + url/headers | `url` + `http_headers`（SSE 不支持） | **`httpUrl`**（url=SSE 已 legacy） | 同 gemini（httpUrl） | `type:"remote"` + url/headers | url/headers（http；SSE 须显式 transport） | `type:"http"` + url/headers | url/headers（自动协商 transport） | `url` + `type`("http"/"sse"，省略时 /sse 结尾即 sse) + `headers`/`bearer_token_env_var` | **`serverUrl`** + `headers`（不支持 SSE） |
| cwd | 未核实，**不写** | `cwd` | `cwd` | `cwd` | `cwd` | `cwd` | 未核实，**不写** | 未核实，**不写** | `cwd` | `cwd` |

### 10.3 密钥与插值（防明文落盘口径）

- claude/codebuddy：`${VAR}` / `${VAR:-default}` 插值（codebuddy **只认全大写变量名**）；codex：**无通用插值**，用 `bearer_token_env_var`/`env_http_headers`/`env_vars` 按名引用环境变量（内联 `bearer_token` 会被显式拒绝）；gemini/qwen/agy：`$VAR`/`${VAR}` 全文件插值（gemini 有出站 env 脱敏，密钥必须在 env 块显式声明）；opencode：`{env:VAR}` 语法；kimi：`bearerTokenEnvVar` 间接引用；cursor：`${VAR}` 与 `${env:NAME}`；grok：headers/env 值支持 `${VAR}` 引用 + `bearer_token_env_var`（env 读 token 注入 `Authorization: Bearer`，密钥不落盘）。
- 结论：Ccode 清单里密钥一律存「环境变量名引用」，各家映射成各自的间接引用字段，不落明文。

### 10.4 共性红线

- **绝不整文件覆盖**：claude/codex/gemini/qwen 的目标文件都是混合状态文件（存登录态/信任记录/model 选择等），只读-改-写一个键/段，写前备份 + 原子写（复用 global_config.rs 的 agent 级事务批次模式）。
- **~/.claude.json 拿 Claude 自己的锁**（2026-11-04，`mcp.rs ClaudeJsonLock`）：Claude Code 改它前建 `<文件>.lock` 目录（持有期间刷时间，10 秒没刷算陈旧），2.1.318 起 `claude mcp add/remove` 也等这把锁；Mesa 读改写全程同样拿，5 秒拿不到不写。
- **企业管理层探测**：claude（managed-mcp.json 三系统路径）/opencode（managed 目录）存在即放弃分发并提示。
- **项目级都有审批闸**（claude/qwen/cursor/codebuddy 逐工作区批准，gemini/qwen 未信任目录整层忽略）——默认只写用户级。
- **校验手段**：claude `mcp get`（不要 `mcp list`，会真连 server）、codex `mcp list --json`（脱敏）、cursor 没有非交互校验命令（只能解析文件）。
- **stdio 命令解析**（Ccode 侧分发义务）：裸命令名必须经 `resolve_binary` 落绝对路径（GUI/打包环境 PATH 短）；node 系 shim（`#!/usr/bin/env node` shebang 的脚本/symlink，如 npx）要再换成 node 绝对路径 + shim 真实路径首参，否则宿主 PATH 无 node 时 spawn ENOENT（实机踩坑：npx symlink → npx-cli.js，shebang 依赖 PATH 里的 node）。**相对路径命令（`./` `../` 开头）先解后拦**（2026-09-03 起，替代旧的直接拒写）：基准序 = 条目自己的绝对 cwd → 来源 agent 配置家目录 → 有实证的插件/缓存目录（目前仅 codex 的 `~/.codex/computer-use`、`~/.codex/plugins`）；收编/粘贴导入时命中即存绝对路径并把相对 cwd 规范化为命中基准，全部不命中 fail-open 照原样收进清单（清单页 `mcp_command_path_status` 标 relative 告警 + `resolve_mcp_command_fix` 一键修复）；分发时按条目自己的 cwd 先试解，解不出才拒写（2026-08-17 实机案例：codex 插件的 computer-use 以 `./…` 收编后分发 kimi 连不上；2026-09-03 实机案例：ChatGPT 桌面版写入的 `[mcp_servers.computer-use]` 为 `./Codex Computer Use.app/…` + `cwd="."`，只有以插件目录为工作目录拉起才解析得到，Ccode 内嵌终端在项目目录拉起即 ENOENT）。
- **kimi `/mcp-config` 交互编辑器实测坑**：曾把启动参数整体写进 `cwd` 字段（`"cwd": "-y <pkg> <dir>"`），spawn 时目录不存在报 ENOENT——报错文案指向 command 路径，极具迷惑性。遇到 kimi MCP ENOENT 先查 cwd 是否合法目录，再查命令路径。
- **远程 MCP 的 OAuth 登录**（2026-10-31 本机帮助核实；2026-12-07 补实测 grok 1.0.100）：终端登录子命令 codex `mcp login <名>`、claude（2.1.308）`mcp login <名>`、opencode（1.19.5）`mcp auth <名>`、cursor-agent（2026.10.22）`mcp login <名>`、grok（1.0.100）`mcp login <名>`；gemini / qwen 只有对话内 `/mcp auth <名>`，kimi / codebuddy 只有对话内 `/mcp`。登录态可查的：codex `mcp list --json` 的 `auth_status`、claude `mcp get` 的 Status 行、opencode `mcp auth list`（「✓ 名 authenticated」/「✗ 名 not authenticated」/「expired」）；cursor `mcp list` 只报 loaded / needs approval / Connection failed，分不出登录态。
- **server 命名**：统一 `[A-Za-z0-9_-]`；gemini 额外要求**不含下划线**（policy 引擎按下划线切分 FQN，含下划线安全策略静默失效）。

## 11. 图片输入实测表（2026-08-17 调研）

十家 CLI **全部内建图片输入**（2026-11-14 加入 agy，见 §9b），且「把图片/文件的绝对路径文本写进输入框」十家通吃——这是 Ccode 终端
图片/文件输入的实现基础（paste 事件拦图片 → 落盘 → 路径写 PTY；macOS Ctrl+V 透传 `\x16` 由 CLI 自读剪贴板）。

| CLI | 粘贴剪贴板图片（键位 + 机制） | 拖入图片 | @路径引用图片 | 模型能力门控 | 来源 |
|---|---|---|---|---|---|
| claude | macOS **Ctrl+V**（CLI 收到按键后自读系统剪贴板；Cmd+V 只在新版终端部分支持） | 拖入 = 路径文本，发送时升级为真附件 | 支持，自动升级为真附件 | 多模态模型才消费（当前默认模型均可） | [docs](https://docs.anthropic.com/en/docs/claude-code/interactive-mode) |
| codex | macOS Ctrl+V（TUI 自读剪贴板）；Windows/Linux Alt+V | 路径文本 → 真附件 | 支持 | 取决于所配模型是否多模态 | [repo](https://github.com/openai/codex) |
| gemini | macOS Ctrl+V；Windows Alt+V | 路径文本 | 路径原文进上下文，模型经工具读图 | 同左 | [repo](https://github.com/google-gemini/gemini-cli) |
| qwen | 同 gemini（fork 同源键位） | 路径文本 | 路径原文 + 工具读图 | 同左 | [repo](https://github.com/QwenLM/qwen-code) |
| opencode | macOS Ctrl+V；Windows Alt+V | 路径文本 → 真附件 | 支持 | 同左 | [docs](https://opencode.ai/docs/tui/) |
| kimi | macOS Ctrl+V；Windows Alt+V | 路径文本 | 路径原文 + 工具读图 | 同左 | [repo](https://github.com/MoonshotAI/kimi-cli) |
| codebuddy | macOS **Ctrl+V 与 Cmd+V 都认**；Windows Alt+V | 路径文本 | 路径原文 + 工具读图 | 同左 | [官网](https://www.codebuddy.ai) |
| cursor | 剪贴板图片键位同上口径；路径引用为主 | 路径文本 | 路径原文 + 工具读图 | 同左 | [docs](https://cursor.com/docs/cli) |
| grok | Ctrl+V（**另认 Cmd+V**，九家中仅 codebuddy/grok 两家） | 路径文本 → 真附件 | 支持 | 同左 | [repo](https://github.com/xai-org/grok-build) |

要点：

- **macOS 的网页侧坑**：Ctrl+V 在 WKWebView 里不产生 paste 事件也不进 PTY，Ccode 在键盘层改写为
  `\x16` 透传（kimi 因 kitty 键盘协议改写为 CSI-u `\x1b[118;5u`，待实机验证）；Cmd+V / Chromium 的 Ctrl+V
  走 paste 事件，有图片时拦下落盘转路径。Windows 各家贴图用 **Alt+V**（本就透传为 ESC+v，无需处理）。
- **路径文本的升级行为分两派**：claude/codex/qwen/grok/opencode 会把输入框里的图片路径升级为真附件
  （多模态直读）；gemini/kimi/codebuddy/cursor 是路径原文进上下文、模型经工具读图。两派用户体验等价，
  Ccode 只需保证写进去的是**转义后的绝对路径**。
- 临时落盘文件在 `<config>/ccode/tmp/paste-*`，保存时顺带清理 7 天前残留（clipboard.rs）。
- **2026-10-25 按聊天层的发法逐家实测（修正上一条）**：聊天层发的是「正文 + 换行 + 图片路径」整段（多行走 bracketed paste，
  pty_write_submit）。假网关 `E2E_DUMP` 看请求体：**只有 Claude Code 2.1.306** 把单独一行的图片路径升级成图片块（粘贴当下就变 `[Image #1]`）；
  Codex 0.164.0、Qwen 0.25.3、OpenCode 1.19.3、Grok 1.0.70、Gemini 0.65.0、Kimi 2.3.1、CodeBuddy 2.175.0 都按文字原样发（假模型 e2e-picked，
  能力未知；它们的升级可能只在「整段粘贴就是一个路径」或模型声明能看图时发生）。前面带字的行（`原图：/a.png`）九家都按文字发，
  Claude Code 也不升级。聊天层改图据此把图写成「原图：」「标注图：」行（`src/chat-image.ts attachmentLines`），看不了图的模型也不报错。
  Cursor 只能用官方账号，没走假网关，改用 `cursor-agent -p` 真跑一次核对出图工具可用。
- **出图工具逐家核对（2026-10-25；2026-11-14 补 agy）**：Mesa 给每个 PTY 都注入 `MESA_IMAGE_TOOL`（pty.rs，不分 agent）。十家都在完全访问档跑通
  `"$MESA_IMAGE_TOOL" image --image … --out …`（假网关回 shell 工具调用、出图工具换成同参数的桩）。
  回复里写出的图片路径，聊天层按回复文字出图片卡（`mentionedImageFiles`，与 agent 无关），前提是这家的回复能从会话文件读出来——
  十家都能，金丝雀每天核「解析器读到回复」。
  Codex 默认沙箱不让命令联网，真出图时它会申请出沙箱（技能 image-gen 已写）；其余九家没有默认沙箱。
  **Codex 的命令由私有 app-server 跑、不经 PTY**（chat_channel.rs）：上面的核对没走 app-server，漏了它——2026-10-26 用户实测 Codex 里
  `MESA_IMAGE_TOOL` 为空。PTY 上另加的变量（出图工具路径、Windows 的 `PYTHONIOENCODING`）由 `pty.rs pty_agent_env` 同时交给 app-server，往 PTY 加 Agent 要用的变量时一并加进去。

### 11b. 技能库与十家分发（26 个内置技能，实现 = `src-tauri/src/skills.rs`）

- **单一真源（SSOT）**：`<config>/ccode/skills/<name>/SKILL.md`；打包自带 **26 个内置科研与核验技能**（源目录 `src-tauri/resources/skills/`，首次启动或版本升级按哈希无损播种/更新未手工改动的内置技能）。
- **十家目标目录**：
  - `claude-code`：`~/.claude/skills/<name>`（symlink，Windows 无权限时自动回退目录 copy）
  - `codex`：`~/.agents/skills/<name>`（symlink/copy 回退）
  - `gemini`：`~/.gemini/skills/<name>`（symlink/copy 回退）
  - `qwen`：`~/.qwen/skills/<name>`（symlink/copy 回退）
  - `opencode`：`~/.config/opencode/skills/<name>`（symlink/copy 回退）
  - `kimi`：`~/.config/agents/skills/<name>`（symlink/copy 回退）
  - `codebuddy`：`~/.codebuddy/skills/<name>`（symlink/copy 回退）
  - `cursor`：`~/.cursor/skills/<name>`（**强制整目录 copy**，防 IDE/CLI symlink 解析差异）
  - `grok`：`~/.grok/skills/<name>`（**强制整目录 copy**，同 cursor 口径）
  - `agy`：`~/.gemini/config/skills/<name>`（symlink/copy 回退；**与 Gemini CLI 的 `~/.gemini/skills/` 完全隔离**）

## 12. 精确注意力 hooks 桥接调研（2026-08-20；实现 = hooks.rs 的 BRIDGE_SPECS，写字段/事件名前以本节为准）

**目标**：注意力标记从「会话尾部文本推断」升级为「CLI 原生事件实时驱动」——向各家 CLI 的 hooks 配置写入三个事件
（用户提交→工作中 / 轮次结束→已回复 / 等待确认→待确认）的命令条目，事件触发时 CLI 把原始 payload（加 unix 秒前缀）
追加到 `<config>/ccode/hooks-state/<tag>-hooks.jsonl`；注意力分类对已开启的 agent 优先读该日志，缺失或超 10 分钟
无更新回落尾部推断（消费侧零改动）。

### 12.1 桥接总表

> **2026-10-20 / 2026-11-14 起写入口径**：`BRIDGE_SPECS` 共覆盖八家（含 `agy`），但 Mesa 不再对全部八家写全局配置文件——`claude-code` / `codebuddy` 启动时经 `--settings` 注入
> hooks（不落盘用户配置），`qwen` / `codex` 改走原生聊天通道与结构化旁路取事件（§14），写全局配置的为 **`gemini` / `kimi` / `grok` / `agy` 四家**
> （`设置 → 通用 → 精确注意力信号` 开关也只列这四家；10-20 前写过其余家的启动时自动收回，见 `src-tauri/src/hooks.rs` 注释与 `docs/architecture.md` §10）。下表「配置文件 /
> 写入形态 / 状态」列保留各家调研核实的原始机制与事件名，写字段/事件名仍以本表为准。

| CLI | 配置文件 | 格式/写入形态 | 三事件映射（工作中 / 已回复 / 待确认） | 生效门槛 | 证据与版本 | Ccode 状态 |
|---|---|---|---|---|---|---|
| claude-code | `~/.claude/settings.json` hooks 键 | JSON | UserPromptSubmit / Stop / Notification | 无 | 原有落地（v3.32） | ✅ 已接入 |
| qwen | `~/.qwen/settings.json` hooks 键 | JSONC 容错读 | UserPromptSubmit / Stop / Notification（matcher `permission_prompt\|idle_prompt`） | 无 | 本机包源码核实 0.21.1 | ✅ 已接入 |
| codebuddy | `~/.codebuddy/settings.json` hooks 键 | JSON | UserPromptSubmit / Stop / Notification（matcher `permission_prompt\|idle_prompt`）——与 Claude 完全同名同语义 | **启动快照 hooks 配置**：运行中外部改文件需在 /hooks 面板 review 才生效（该行为未实测） | 官方文档+本机包源码核实 2.132.0 | ✅ 已接入 |
| gemini | `~/.gemini/settings.json` hooks 键 | JSONC 容错读 | **BeforeAgent / AfterAgent / Notification（matcher `*`，仅 ToolPermission 型）** | 无 | 本机包源码核实 0.46.0（官方 migrate 命令映射表确认事件对应） | ✅ 已接入 |
| kimi | `~/.kimi-code/config.toml` `[[hooks]]` | TOML strict 四字段（event/matcher/command/timeout，多写字段整个配置加载失败） | UserPromptSubmit / Stop / **PermissionRequest**（kimi 的 Notification 是后台任务通知，陷阱勿用） | 无 | 二进制内嵌源码+官方文档核实 0.37.2 | ✅ 已接入 |
| grok | `~/.grok/hooks/ccode.json`（整文件归 Ccode，全局目录免 folder trust） | JSON 整文件形态（开启=写文件，关闭=删文件，不含 marker 的外来文件拒绝覆盖） | UserPromptSubmit / Stop（**payload reason=end_turn 才算**，teardown 会以 shutdown/channel_closed 重发）/ Notification（matcher `permission_prompt\|idle_prompt`） | 无 | **实机验证 1.0.5** | ✅ 已接入 |
| codex | `~/.codex/hooks.json` | JSON，handler 带 `async: true` | UserPromptSubmit / Stop / **PermissionRequest** | **非托管 hook 需在 TUI /hooks 面板审核信任后才执行**（按 hook 定义 hash 记信任，改命令失效需重审） | 本机 0.148.0 实测 features stable + 官方仓库源码核实 | ✅ 已接入 |
| cursor | `~/.cursor/hooks.json`（扁平结构 `{version:1, hooks:{事件:[{command}]}}`） | JSON | beforeSubmitPrompt / stop / **无「等待确认」等价事件** | CLI 逐事件触发与 conversation_id↔会话文件映射未实机验证（未登录） | bundle 调用链+官方文档核实 2026.08.04 | ❌ 未接入（无等待确认等价事件 + 机制未实机验证） |
| opencode | 无 shell hooks 形态 | — | —（仅进程内 JS 插件：`~/.config/opencode/plugins/*.ts`，事件 session.idle/permission.asked 等，事件名 v2 重构中不稳定） | — | 官方文档+SDK 类型核实 1.18.18，本机未装未实测 | ❌ 未接入（无 shell hooks 形态） |
| agy | `~/.gemini/config/hooks.json` 命名组 `mesa-attention` | JSON 命名组形态 | UserPromptSubmit / Stop / PreToolUse（工具名 PascalCase：`Bash`、`WriteFile`、`EditFile`） | 无（设置页开关开启后写入全局配置；未开启时靠 §14 OSC 7501 程序状态兜底） | 本机 1.5.8 实测 | ✅ 已接入 |

### 12.2 各家全事件集要点与陷阱（挂钩前核对）

- **qwen（0.21.1）**：共 21 事件，含 idle_prompt/PermissionRequest/StopFailure；**UserPromptSubmit 语义比 Claude 宽**
  （工具续轮也触发，`submitted_prompt` 才是纯用户提交）——桥接仍挂 UserPromptSubmit，多报的 working 会被后续 Stop 纠正。
- **gemini（0.46.0）**：共 11 事件；**AfterModel 每 chunk 触发，勿挂**；SessionEnd 不等待 hook 完成（不能用于同步收尾）；
  官方 migrate 命令的映射表确认 Claude→Gemini 对应（UserPromptSubmit→BeforeAgent / Stop→AfterAgent / Notification→Notification）。
- **kimi（0.37.2）**：另有 SessionHeartbeat 每 60s 活性信号（本批未用）；`[[hooks]]` 是 TOML strict——event/matcher/command/timeout
  四字段多写一个整个配置加载失败，写入走 toml_edit 保格式、只增删条目。
  **2.6.1 起交互界面一轮说完不触发 `Stop`**（2026-11-16 本机挂全部事件实测：一轮只有 SessionStart / UserPromptSubmit / TurnStarted，
  退出才有 SessionEnd；二进制里 Stop 改由 `onDidFinishStep` 钩子触发，交互界面没走到）。开着 hooks 的标签旁路回合靠会话文件收：
  `sessions/kimi.rs kimi_turn_end_after` 认这一轮的 `turn.prompt` 后面跟着同一轮的 `turn.ended`。Kimi 修回 Stop 后两条路都在，先到先收。
- **codex（0.148.0）**：共 11 事件；另有 legacy `notify` 配置项（仅 agent-turn-complete 一个事件、payload 走 argv）——桥接不用它。
- **grok（1.0.5）**：envelope 键是 camelCase（sessionId/hookEventName/transcriptPath）、事件值是 snake_case
  （user_prompt_submit/stop/notification）；Stop 在会话 teardown 时会以 reason=shutdown/channel_closed 重复 fire。

### 12.3 日志解析与写入防护统一口径（hooks.rs）

- **双信封兼容**：claude/qwen/codebuddy/gemini/codex/kimi 的 payload 键是 snake_case，grok 是 camelCase——解析时两键都探。
- **事件名归一化**：去下划线 + 全小写（grok 的 snake_case 值与其余各家的 PascalCase 归到同一判定表）。
- **grok Stop 去重**：只认 reason 缺失或 `end_turn` 的记录，shutdown/channel_closed 跳过不更新状态。
- **会话归属双键匹配**：`session_id == 会话文件主名` 或 `transcript_path == 会话文件完整路径`（grok 会话文件主名恒为
  `updates`，必须靠 transcript_path 命中；kimi 无 transcript_path 自然只用前者）。
- **写入防护**（同 global_config 约定）：写前备份（同前缀留 10 份）+ 原子写 + 只动 hooks 段/键 + 用户已有 hooks 合并
  而非覆盖 + 移除只删含状态日志路径（marker 子串，匹配前反斜杠归一化为正斜杠）的条目并回收空壳键 + 配置损坏拒绝写入；
  **grok 整文件形态例外**（文件归 Ccode，外来文件拒绝覆盖）。

## 13. 桌面客户端接力调研（2026-10-18；实现 = client_open.rs，决策见 architecture §10 当日条目）

V = 源码 / 官方文档 / 本机实测核实，I = 推断。Codex、Claude 两家直接读本机已装客户端的 app.asar 源码；其余七家由调研代理查官方文档与源码（含本机各 CLI 家目录与 VS Code 扩展）。

### 13.1 总表

| agent | GUI 客户端 | 共享 CLI 会话存储 | 按会话 id 打开 | 按目录打开 / 新开 | 本期 |
|---|---|---|---|---|---|
| codex | ChatGPT.app 内嵌（bundle `com.openai.codex`，scheme `codex`，本机 26.1013；V） | 是，`~/.codex/state_<N>.sqlite` 的 `threads` 表（V；不能用 rollout 文件在不在判断——`.jsonl` 会被压成 `.zst`） | `codex://threads/<id>`（V） | `codex://threads/new?path=<绝对路径>`（V，`path` 经 `mi()` 校验必须绝对路径；另认 `prompt` / `mode` / `projectId` / `originUrl`） | 做 |
| claude-code | Claude 桌面版（`com.anthropic.claudefordesktop`，scheme `claude`，本机 2.42304；V）；VS Code 扩展 `anthropic.claude-code`（V） | 是，`~/.claude/projects`（V，桌面版 Code 标签就是 CLI 会话） | `claude://resume?session=<uuid>` = `importCliSession` 把 CLI 会话导入桌面版（V 源码）；VS Code `vscode://anthropic.claude-code/open?session=&prompt=`（V，但按窗口工作目录 `--resume`，落哪个窗口 Mesa 控制不了，**不做**） | `claude://code/new?folder=<路径>&q=<提示>`（V，folder 可多值） | 桌面版做 |
| kimi | Kimi Code Desktop ≥1.1.0（macOS/Windows/Linux）、`kimi web`、VS Code 扩展 `moonshot-ai.kimi-code`（V 文档） | 是，`~/.kimi-code/sessions`（V） | **无**：`kimi-code://open` 只认 `root` 与 `new=1`（V 源码）；浏览器兜底 `kimi vis <id>` | `kimi-code://open?root=<编码路径>&new=1`（`kimi app [path]` 即用它；已有工作区开的是新草稿不是旧会话，V）。桌面版 macOS bundle `com.kimi.code.desktop`、应用名 `Kimi Code`、scheme `kimi-code`（官方 dmg 1.2.1 Info.plist，V 2026-11-04）；Windows 为 NSIS 安装包 | 项目级，2026-11-04 已做 |
| opencode | 桌面版（Electron，scheme `opencode`，appId `ai.opencode.desktop[.beta]`，产品名 `OpenCode [Beta]`，Windows 为 NSIS 安装包；V）、`opencode web`、VS Code 扩展（只在终端跑 CLI） | 是，`~/.local/share/opencode/opencode.db`（V 本机；桌面版内置 CLI 服务共用） | `opencode://session/<id>`（V，v2.4.4 PR #64180，会话号形如 `ses_...`）；TUI `opencode -s <id>`，web 路由 `/:dir/session/:id` | `opencode://open-project?directory=<路径>`（V，v2.4.4 PR #64180；v2.4.3 起桌面版先弹确认框再开目录，拒收相对路径、网络共享与控制 / 双向字符，PR #65803） | 会话级 + 项目级，2026-12-03 已做（≥2.4.4，`ChannelPolicy::GlobalConfig`） |
| qwen | Tauri 版 Qwen Code Desktop（仓库 0.0.1，是否公开发布未确认）、`qwen serve` Web Shell、VS Code `qwenlm.qwen-code-vscode-ide-companion` | 是（daemon 扫 CLI 的 JSONL；VS Code 走 ACP `session/list`/`load`，V） | 仅浏览器 `http://127.0.0.1:4170/session/<id>?workspace=<id>`，桌面版无 scheme | `qwen serve --workspace <abs> --open`（实验性，cwd 与注册工作区不符返回 400） | 不做（要管服务进程） |
| codebuddy | 内置 Web UI `codebuddy --serve --open`；VS Code/JetBrains 用 `--ide`。WorkBuddy.app 是另一套存储（`~/.workbuddy`，V 本机） | Web UI 同进程同存储（I） | 无 | `cd <dir> && codebuddy --serve --open` | 不做 |
| gemini | **无会话级客户端**：VS Code / Antigravity 的 Gemini CLI Companion 只做 diff 与上下文（V）；Antigravity 是另一套存储，不读 Gemini CLI 会话（V 本机 `~/.gemini/antigravity*/conversations/*.db`） | 不适用 | 无 | `code <dir>` 再手动运行 | 不做 |
| cursor | Cursor IDE / Agents Window（本机未装）。`cursor://anysphere.cursor-deeplink/` 只有 `prompt` / `command` / `rule` 三类（V 文档） | 未见读 CLI 会话（I；CLI 在 `~/.cursor/chats/<hash>/<id>/store.db`） | 无（`agent --resume <id>` 仅终端） | `cursor <dir>`（I，VS Code fork 惯例） | 不做；CLI 只认 Cursor 自家账号，不能走第三方网关（V） |
| grok | **无已核实客户端**：文档只列 ACP 编辑器（Zed / Neovim / Emacs / marimo），JetBrains 即将（V）。本机 Grok Bot.app（`com.anysphere.sand`，schemes `grokbot` / `sand`）是 Cursor / SpaceXAI 的云电脑产品，与 `~/.grok` 无关，**不是** Grok Build 客户端（V） | 不适用 | 无 | 无 | 不做 |
| agy | Antigravity IDE 桌面版 | 同库不同分区：`conversation_summaries.db` 里桌面版为 `app_data_dir = 'antigravity'`，CLI 为 `'antigravity-cli'`（V 本机 1.5.8） | 无已核实按 CLI 会话 id 打开的深链 | `agy <dir>` 进 CLI | 不做（Mesa 扫描限定 `'antigravity-cli'` 隔离桌面版对话） |

Zed 是唯一核实过的跨 agent 路线：可从已配置的 ACP agent 导入会话到 Thread History（V Zed 文档）；未核实其 URL scheme。

### 13.2 Claude 桌面版深链细节（Claude.app 2.42304.0 app.asar 源码）

- 路由：`claude://resume?session=<uuid>`（`Ml.Resume`）、`claude://code/new?folder=&q=`（`jl.Code` 的 `/new`，`q` 与 `prompt` 同义）、`claude://code/continue?session=<uuid|last>`、`claude://code/needs-input`、`claude://code/search`。`folder` 带 `src=external`，由桌面版自己处理工作区信任。
- `resume` 只收 UUID 形态的 session；导入走 `LocalSessionManager.importCliSession` → `adoptCliSession`，要求已登录账号（无账号信息直接抛「Unable to import session」）、拒绝正在被删除 / 属于 Cowork 的 id。工作区未信任抛 `WorkspaceUntrusted`。
- 失败全部在桌面版内 toast，类别 `auth_expired` / `network` / `transcript_missing` / `other`——**Mesa 看不到**，只能在发链接前预检 transcript 文件存在。
- 桌面版继续时用自己的账号 / 推理配置，不带 Mesa 注入的 `ANTHROPIC_BASE_URL` 等环境变量（环境变量只对 Mesa 拉起的 CLI 进程生效）。

### 13.3 共性结论

1. **环境变量注入对所有 GUI 客户端无效**：它们都不带 Mesa 的注入启动。渠道能到达客户端的只有写盘配置（Codex 的 provider 定义块、「设为全局默认」）；claude 桌面版走自己的账号。
2. 客户端是否「无缝」取决于三条：读不读同一份会话存储、能否按 id / 目录定位、渠道能否带过去；缺一档降一档。
3. 本机 Codex 0.163 的 provider 支持 `command` 取令牌（`command / timeout_ms / refresh_interval_ms / cwd`，字符串表核实，**未实测 ChatGPT 内嵌客户端认不认**），若认则 `experimental_bearer_token` 明文落盘可替换为命令取密钥；单独起验证任务，不并入本期。

4. **Windows（2026-10-20 本机核实）**：Codex 客户端（MSIX 包 OpenAI.Codex 26.1013.4894.0）与 Claude 桌面版（MSIX 包 Claude 2.42304.2.0）的
   scheme 都注册在 `HKCR\<scheme>`（含 `URL Protocol` 值；Claude 另有 shell\open\command 指向 WindowsApps 下的 Claude.exe，Codex 没有，靠应用包激活）。
   版本从 `HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages` 的子键名（包全名）读，
   不起 PowerShell。深链打开本身仍需人点验（会真的拉起客户端）。

## 14. 原生聊天层与结构化旁路（实现 = `src-tauri/src/chat_channel.rs` + `src-tauri/src/stdio_bridge.rs` + `src-tauri/src/hooks.rs`，设计 `docs/archive/design/design-chat-native-mode.md` 与 `docs/archive/design/design-chat-structured-channels.md`）

### 14.0 十家原生聊天层总览（2026-11-26～12-03 全十家落地）

- **统一设置项**：`设置 → 聊天` 中的默认打开方式统一叫 **`工作界面`**（持久化字段 `openSurface: 'chat' | 'terminal'`，默认「对话」，顶栏可随时切回「终端」）。
- **十家原生结构化协议全覆盖**（聊天模式下默认直走原生结构化流式协议，告别 PTY 刮屏；用户切到「终端」或极端协议回退时无缝走 §14.1 兼容链路）：
  1. **7 家 ACP v1/v2**（`src-tauri/src/chat_channel/acp.rs` + `src-tauri/src/stdio_bridge.rs`）：**Kimi Code**（`kimi acp`）、**Gemini CLI**（`gemini --acp`）、**CodeBuddy Code**（`codebuddy --acp`）、**Grok Build**（`grok agent stdio`）、**Cursor CLI**（`cursor-agent acp`）、**Antigravity CLI**（`agy --acp`，官方账号；走网关时回退 PTY + OSC 7501）、**Qwen Code**（`qwen --acp`，≥0.28.4 走 ACP，旧版自动回退 §14.1 Dual Output JSON 文件通道）；
  2. **Claude Code 双向 `stream-json`**（`src-tauri/src/chat_channel/claude_native.rs`）：API 密钥与网关连接默认走双向 `stream-json` 原生通道（支持流式正文/思考块、结构化工具审批与热切模型/权限档）；官方订阅与网关兼容模式按需落 PTY + `--settings` hooks；
  3. **Codex 与 OpenCode 无头服务 + 按需零重启挂 TUI**（`src-tauri/src/chat_channel.rs`）：Codex 默认只起 `codex app-server` WebSocket 服务、OpenCode（1.x / 2.x）默认只起 `opencode serve` HTTP+SSE 服务；平时零隐藏终端进程，用户点「终端」时再按需起 PTY 挂载同一会话（Codex `--remote` / OpenCode `--server`），零重启不断流。

**提问与 MCP 弹问（2026-12-24，本机假网关 + 会弹问的假 MCP 逐家实测，`chat_channel/ask.rs`）**：

| CLI（实测版本） | 请求 | 回包 | 不处理会怎样 |
|---|---|---|---|
| claude-code 2.1.357 | `control_request {subtype: elicitation, mcp_server_name, message, mode, requested_schema, property_order}` | `control_response` 里 `{action: accept\|decline\|cancel, content}` | 那个工具一直挂着（V） |
| kimi 2.11.0、qwen 0.31.0 | 初始化声明 `clientCapabilities.elicitation.form` 后，提问工具发 ACP `elicitation/create {toolCallId, mode, message, requestedSchema}`，题目键 `q0…`，选项在 `oneOf[{const,title}]`（Qwen 把选项说明拼在 description 里） | `{action, content: {q0: const}}` | 没声明时改发 `session/request_permission`，每个选项的 kind 都是 `allow_once`（V）。Kimi 的 MCP 弹问不转给客户端 |
| grok 1.0.116 | `_x.ai/ask_user_question {questions: [{question, options, multiSelect}]}`（声不声明都发）；MCP 弹问 `_x.ai/mcp/elicit` | 提问回 `{outcome: accepted, answers: {题目原文: [选项]}}` 或 `{outcome: cancelled}`；弹问回 `{outcome: accept\|decline\|cancel, content}`——两者用词不同，写错当没答 | 回「不支持」时工具直接报错（V） |
| codex 0.180.0 | `mcpServer/elicitation/request {serverName, mode, message, requestedSchema, _meta}`；`_meta.codex_approval_kind = mcp_tool_call` 是工具审批，`_meta.persist` 列出能记多久 | `{action, content, _meta: {persist: session\|always}}` | 只能去终端答 |
| opencode 1.19.6 | `question.asked {id, questions: [{question, header, options, multiple, custom}]}` | `POST /question/<id>/reply {answers: [[选项]]}`，不答 `POST /question/<id>/reject` | 只能去终端答 |
| opencode 2.x | `form.created` | 本机没装 2.x，没测，仍只提示、去终端答 | — |
| codebuddy 2.191.6 | 初始化声明 `clientCapabilities._meta["codebuddy.ai"].question = true` 才给模型提问工具；提问是一条 `session/request_permission`，`toolCall._meta["codebuddy.ai/toolName"] = AskUserQuestion`，题目在 `rawInput.questions` | 先发请求 `_codebuddy.ai/resolveInterruption {sessionId, toolCallId, decision: allow\|deny, answers: {q_0: [选项]}}`，再回那条审批 `allow` / `reject`（V） | 只点「允许」会一直卡住（V） |
| cursor 2026.12.23 | `cursor/ask_question {title, questions: [{id, prompt, options: [{id, label}], allowMultiple}]}`（按安装包代码，没登录、没实测） | `{outcome: {outcome: answered, answers: [{questionId, selectedOptionIds}]}}` 或 `{outcome: {outcome: skipped, reason}}` | 改发一串普通审批，每题一张 |

**方案写好了、问要不要开工（2026-12-24，本机假网关逐家实测，`chat_channel/acp_ext.rs`）**：

| CLI（实测版本） | 发什么 | 怎么答 | 答完之后 |
|---|---|---|---|
| kimi 2.11.0 | 普通审批，标题 `ExitPlanMode`，正文第一段「Plan saved to: 路径」加方案全文；几种做法各一个 allow_once | `plan_approve` / `plan_revise` / `plan_reject_and_exit` | 同意后回 `default`；`plan_revise` 这一轮就此结束，意见要当下一句发（V） |
| qwen 0.31.0 | 普通审批，`_meta.toolName = exit_plan_mode`，`rawInput.plan` | `proceed_once` / `proceed_always` / `cancel`；`restore_previous` 回到它记着的上一档（实测成了 `auto`），Mesa 不用 | `cancel` 后这一轮结束，**此时它取走的插话会丢**（V） |
| codebuddy 2.191.6 | 普通审批，参数是空的，方案在 `toolCall._meta["codebuddy.ai/plan"]`、`…planFilePath` | `allow` / `reject` / `reject_and_exit_plan` | `reject` 后这一轮以 `cancelled` 结束（V） |
| grok 1.0.116 | 请求 `_x.ai/exit_plan_mode {toolCallId, planContent}` | `{outcome: approved}`、`{outcome: request_changes, feedback}`、`{outcome: abandoned}`；认不出的都当「要修改」 | 回「不支持」整轮被取消（V） |
| gemini 0.74.1 | 普通审批，只有标题「Requesting plan approval for: 路径」，正文是空的（按安装包代码） | `proceed_once` / `cancel` | 同意后回 `default` |
| cursor 2026.12.23 | `cursor/create_plan {name, overview, plan, todos}`（按安装包代码，没实测） | `{outcome: {outcome: accepted}}` 或 `{outcome: {outcome: rejected, reason}}` | 不接就自动当同意 |

**后台任务、重试与压缩（2026-12-24，本机假网关逐家实测，`chat_channel/extras.rs`）**：

| CLI（实测版本） | 后台任务状态 | 单独停止 | 重试 / 压缩 |
|---|---|---|---|
| claude-code 2.1.357 | `system` 消息 `background_tasks_changed {tasks}`（只列在跑的）、`task_started {task_id, tool_use_id, is_backgrounded, task_type: local_bash\|local_agent}`、`task_updated {task_id, patch: {status, end_time}}`、`task_notification {status: completed\|failed\|stopped, summary}`（V） | `control_request {subtype: stop_task, task_id}`；前台子 Agent 也能停（V） | `api_retry {attempt, max_retries, retry_delay_ms, error_status}`；`status {status: compacting}` → `compact_boundary {compact_metadata: {trigger, pre_tokens, post_tokens}}`（V） |
| grok 1.0.116 | `_x.ai/session_notification` 的 `background_tasks {tasks: [{task_id, command, status, started_at, ended_at, exit_code, signal}]}`，整张表；被停掉的报 `failed` + `signal: killed`（V） | `_x.ai/task/kill {sessionId, taskId}` → `{outcome}`（V） | `retry_state {type: retrying, attempt, max_retries, reason}`，状态码只写在 `reason` 里（V） |
| codebuddy 2.191.5 | 声明 `clientCapabilities._meta["codebuddy.ai"].terminalOutput` 后发 `terminal_update {terminalId, command}`，结束带 `exitStatus`；是不是后台看工具结果里的 `Status: Running in background`（V） | `_codebuddy.ai/session/cancelBackgroundTask {sessionId, terminalId}`（V） | 没有 |
| qwen 0.31.0 | 不通知，问 `qwen/status/session/tasks {sessionId}`（V） | `qwen/control/session/task/cancel {sessionId, taskId, taskKind}`（V） | `qwen/notify/session/retry-status {active, attempt, maxRetries, delayMs, statusCode}`（V） |
| codex 0.180.0 | 不通知，问 `thread/backgroundTerminals/list {threadId}`，只列在跑的 | `thread/backgroundTerminals/terminate {threadId, processId}` | 压缩是 `contextCompaction` 条目的开始与结束，不带数字 |
| kimi、opencode、agy、gemini | 没有接口，右栏按工具参数与结果推断；放到后台的写「状态未知」 | — | — |

终端模式与兼容模式下没有上表的接口，只能读会话文件（2026-12-25 查本机真实记录）：Claude Code 把结局写成 `<task-notification>`
（带 `<tool-use-id>`、`<status>completed\|failed\|stopped\|killed`）；Grok、Kimi、Qwen、CodeBuddy 的会话文件里没有找到结局。

**子 Agent 的审批与步骤（2026-12-24，本机假网关实录，`chat_channel/child.rs`）**：

| CLI（实测版本） | 子 Agent 在哪 | 怎么认 | 审批 |
|---|---|---|---|
| codex 0.180.0 | 自己的线程，事件发到同一条连接，**没有 `thread/started`** | 主线程 `collabAgentToolCall` 做完时的 `receiverThreadIds`，或 `subAgentActivity {kind: started, agentThreadId, agentPath}`（id 就是 spawn_agent 的 call_id）（V） | `requestApproval` 的 `threadId` 是子线程；**常在主线程 `turn/completed` 之后才来**（V）。改文件的审批不带内容，要从子线程前一个 `fileChange` 条目取。停止用 `turn/interrupt {子线程, 它的 turnId}` |
| opencode 1.19.6 | 子会话 | `session.created` 的 `info.parentID`；父会话 `task` 工具的 `state.metadata.sessionId`（V） | `permission.asked` 的 `sessionID` 是子会话，`POST /permission/<id>/reply` 照常可答（V）；子 Agent 在跑时父会话一直是 busy |
| opencode 2.x | 同上 | `session.created` 的 `parentID` | 回复地址挂在子会话下（本机没装，按 schema 写，没实测） |

Codex 的 `webSearch` / `imageView` / `imageGeneration` 条目与会话文件里的 `web_search_call` / `image_generation_call`（图在 `result`，base64）同一个 id。命令边跑边出 `item/commandExecution/outputDelta`（逐块）；OpenCode 每次给 `state.metadata.output` 全量。

**图片随消息发（2026-12-24）**：Codex `turn/start`、`turn/steer` 的 `input` 加 `{type: image, url: data:…}`；OpenCode 1.x `parts` 加 `{type: file, mime, url: data:…}`，2.x `files: [{uri}]`（没实测）。生成中插话：Kimi、CodeBuddy 用普通 ACP 图片块；Grok `_x.ai/interject` 另带 `content`（ACP 块，实测收下；太小的图它自己丢掉并告诉模型）；Qwen 的取话回包另带 `items: [{messageId, displayText, content}]`。

**Kimi 原生模式的权限名（2026-12-24，2.11.0 本机假网关实测）**：ACP 的 `yolo` = 日常放行、敏感操作仍发审批（Mesa「帮我批准」），`auto` = 无人值守、敏感操作也直接跑（Mesa「完全访问」），与终端旗标、会话文件里记的一致。2.7.3 / 2.8.0 那时两个名字相反，Mesa 按 `modes.availableModes` 里 `auto` 的说明（含「unattended」= 新的）分辨。会话里换档 `current_mode_update {currentModeId}`：Kimi、CodeBuddy、Grok 会通知，Qwen 只在方案同意后通知。

**会话选项、MCP 实况与猜下一句（2026-12-24，本机假网关逐家实测，`chat_channel/session_options.rs`、`mcp_live.rs`）**：

| CLI（实测版本） | 会话选项 | MCP 状态 / 重连 | 猜下一句 |
|---|---|---|---|
| claude-code 2.1.357 | `initialize` 回包列出输出风格；`apply_flag_settings` 改，是合并不是替换，下一句生效，不写用户配置（V） | `mcp_status` / `mcp_reconnect`（V） | 终端里读屏 |
| qwen 0.31.0 | `configOptions` 的 `workflow_mode` | `qwen/status/workspace/mcp` / `qwen/control/workspace/mcp/restart`，重连约 4.5 秒（V） | `qwen/notify/session/prompt-suggestion {suggestion}` |
| codebuddy 2.191.5 | `configOptions` 的 `sandbox`、`multitask`、`context_window`；布尔项回写必须带 `type: boolean`，不带会被拒（V） | 没有 | 没有 |
| opencode 1.19.6 | 没有 | `GET /mcp` / `POST /mcp/<名>/connect`（V） | 没有 |
| grok 1.0.116、codex 0.180.0 | 没有 | `_x.ai/mcp/list`、`mcpServerStatus/list`，只能看（V） | 没有 |

**命令、`!`、思考档、快速模式、登录与费用（2026-12-24，本机假网关逐家实测，`chat_channel/native_commands.rs`、`claude_native.rs`、`mcp_live.rs`）**：

| CLI（实测版本） | 命令与技能 | `!` 命令 | 当场换思考档 | 快速模式 | MCP 登录 | 费用 |
|---|---|---|---|---|---|---|
| claude-code 2.1.357 | `initialize` 回包列出，当正文发就执行（V） | 没有接口，`!…` 会当成一句话发给模型（V） | `apply_flag_settings {effortLevel}`，`null` 恢复默认，下一句生效；各模型的档在 `initialize` 的 `models[].supportedEffortLevels`（V） | `apply_flag_settings {fastMode}`，只有 `supportsFastMode` 的模型有；没开过时 `result.fast_mode_disabled_reason` 是 `sdk_opt_in_required`（V） | `mcp_authenticate {serverName}` → `authUrl`，自己收回调（V） | `result.total_cost_usd` 累计；`modelUsage.*.costBasis` 是 `unknown` 的不可信 |
| codex 0.180.0 | `skills/list`；发送时 `input` 加 `{type: skill, name, path}`（V） | `thread/shellCommand {command}`，不经沙箱（V） | `thread/settings/update {effort}` | `thread/settings/update {serviceTier: priority}`，`null` 关掉；哪些模型有看 `model/list` 的 `serviceTiers`（V） | `mcpServer/oauth/login {name, threadId}` → `authorizationUrl`（V） | 没有 |
| opencode 1.19.6 | `GET /command`；`POST /session/{id}/command {command, arguments, model, variant}`，整轮跑完才回包（V） | `POST /session/{id}/shell {agent, command, model}`（V） | 每句带 `variant`，档在 `GET /config/providers` 的 `variants`（V） | 没有 | `POST /mcp/{name}/auth/authenticate` 自己开浏览器、等到登录完才回包（按接口文档，没实测；`/auth` 只给网址，V） | 每条助手消息的 `cost`（V） |
| 其余 ACP 家 | `available_commands_update`，当正文发就执行 | 没有 | `session/set_config_option` | 没有 | 没有 | `usage_update.cost`（标准字段，给了才有） |

**自动拦截、换模型与重试压缩的提示（2026-12-24，`extras.rs`）**：Claude `system` 消息 `permission_denied {tool_name, decision_reason_type, message}`、`model_fallback {trigger, original_model, fallback_model}`、`model_refusal_no_fallback`、`informational {level, content}`（V），`model_refusal_fallback`（按文档）。Kimi 2.11 声明 `clientCapabilities.session.notices` 后把重试与提醒发成 `session/update` 的 `notice {severity, title, description}`，压缩失败仍是正文 `Compaction failed: …`（按安装包代码，没实测）。Grok 1.0.116 `_x.ai/session_notification` 的 `subagent_spawned` / `subagent_finished`（V），`auto_compact_*`、`model_auto_switched`、`subagent_progress`（按安装包字符串，没实测）。

**目标与代码审查（2026-12-24，本机假网关实测，`chat_channel/goal.rs`）**：Codex 0.180.0 `thread/goal/set|get|clear`，变化推 `thread/goal/updated` / `thread/goal/cleared`；设成进行中立刻自己开跑，`turn/interrupt` 能停下这一轮，但目标仍是进行中（V）。审查用 `review/start`，中断要用内层 `turn/started` 报的回合 id（V）。Qwen 0.31.0 `qwen/control/session/goal/get|control|clear`，只通知 `goal-changed`，内容要自己问，改状态要带 `goalId` 与 `revision`（V）。其余各家没有。

**生成中插话（2026-12-24，本机假网关实测，`chat_channel/steer.rs`）**：Kimi 2.11.0 `_session/steering` → `outcome: injected`；Grok 1.0.116 `_x.ai/interject`；CodeBuddy 2.191.5 在这一轮里再发一次 `session/prompt`，立刻回包并入同一轮，那个回包不是一轮的结束；Qwen 0.31.0 反过来由它每走一步来取（`craft/drainMidTurnQueue`），再发 `session/prompt` 会取消这一轮（均 V）。四家都把插进去的话当用户消息写进会话文件。Gemini、Cursor、Antigravity 没有接口。

**退回对话（2026-12-24，本机假网关实测退回后模型收到的历史，`chat_channel/rewind.rs`、`sessions/body.rs`）**：

| CLI（实测版本） | 请求 | 会话文件里怎么体现 |
|---|---|---|
| claude-code 2.1.357 | `rewind_conversation {target_message_uuid}`，一次只能退最后一句，否则回 `rewound: false`、`stale_target`（V） | 不写；下一句的 `parentUuid` 指回更早处（V） |
| codex 0.180.0 | `thread/revert {threadId, beforeTurnId}` → `thread.path`（V） | 换新文件 `rollout-<时间>-<线程号>_<段号>.jsonl`，首行 `history_base {thread_id, end_byte_offset}` 引用旧文件；`thread/fork` 同样只存引用（V） |
| grok 1.0.116 | `_x.ai/rewind/execute {sessionId, targetPromptIndex, mode: conversation_only, force}`（V） | 改写 `chat_history.jsonl`（V） |
| qwen 0.31.0 | `qwen/control/session/rewind {sessionId, promptId, rewindFiles: false}`（V） | 写一行 `subtype: rewind`，父节点指回更早处（V） |
| codebuddy 2.191.5 | `_codebuddy.ai/session/rollback {sessionId, targetMessageId, files: false, reason: resend_edit}`（V） | 不写；下一句的 `parentId` 指回更早处（V） |
| opencode 1.19.6 | `/session/{id}/revert` 会一并改回文件，不接 | — |

**对话中的额度变化（2026-12-24，`official_quota.rs`）**：Codex 0.180.0 推 `account/rateLimits/updated {rateLimits: {limitId, primary, secondary}}`，只认 `limitId` 为空或 `codex` 的那份（V：本机假网关）；Claude Code 推 `rate_limit_event {rate_limit_info: {rateLimitType, utilization, resetsAt}}`，按现有解析接上，没有用真实订阅账号跑过（I）。

### 14.1 终端模式与结构化旁路（2026-10-20 起，PTY 共存与兼容回退链）

**目标**：TUI 照常跑在 PTY 里，同时让 CLI 自己把「会话是哪个、这一轮在哪步、在等批准什么、正在写什么」用结构化事件交给 Mesa；
**不写用户配置**（只用启动参数 / 环境变量 / Mesa 自己目录下的临时文件）。核实工具：`scripts/e2e-model-routing/channel-probe.py`、
`codex-appserver-probe.py`（CLI 机制），`chat_channel::e2e::e2e_channel`（Mesa 实现）。

| CLI（核实版本） | 旁路 | 会话 | 回合边界 | 审批 | 实时文字 | 回复审批 |
|---|---|---|---|---|---|---|
| claude-code 2.1.292 | `--settings` 带 hooks（并进 Mesa 的 0600 覆盖文件；没有覆盖文件时内联 JSON）；与用户 `~/.claude/settings.json` 的 hooks **合并、都触发**（V） | SessionStart：`session_id` + `transcript_path` + `source`（startup / resume / **clear** / compact）（V） | UserPromptSubmit / Stop（带 `last_assistant_message`）（V） | PreToolUse 带 `tool_name` / `tool_input` / `tool_use_id`；Notification `notification_type=permission_prompt` 比 PreToolUse 晚约 6 秒（V） | 无 | 只能终端菜单 |
| codebuddy 2.169.0 | `--settings <JSON>`（帮助未列，二进制有 `--settings <file-or-json>`）（V）；2.177.0 实测 settings.json env 的 `CODEBUDDY_BASE_URL` / `CODEBUDDY_API_KEY` 压过进程 env（`CODEBUDDY_MODEL` 进程 env 赢），连接键要放 `--settings` | 同 Claude（V） | 同 Claude（V） | ptc 模式只有 `REPL` 工具，参数是 JS 代码（V） | 无 | 只能终端菜单 |
| qwen 0.25.2 | Dual Output：`--json-file <事件>` + `--input-file <命令>`；首行 `system/session_start` 带 `protocol_version: 2` 与 `supported_events`（V）。另：`QWEN_CODE_SYSTEM_DEFAULTS_PATH` 注入 hooks 也通（V，未用） | `session_start.session_id`（V） | 用户消息 / **交互态不发 `result`**：一次模型回复里没有 `tool_use` = 本轮结束（V） | `control_request{subtype:can_use_tool, tool_name, tool_use_id, input, permission_suggestions}`（V） | `stream_event` 的 `text_delta`（V） | input 文件追加 `{"type":"confirmation_response","request_id","allowed"}`，哪边先答算哪边（V） |
| opencode 1.19.3 | TUI 自带服务 `--port <n>`，`OPENCODE_SERVER_PASSWORD` 开 Basic 鉴权（用户名 opencode；无口令 401）（V） | SSE `session.created`（只给 id）（V） | `session.status` busy / idle、`session.idle`（V） | `permission.asked{id, permission, patterns, metadata.command, tool.callID}`（V） | `message.part.delta`（V） | `POST /permission/<id>/reply {"reply":"once"\|"always"\|"reject"}`（V） |
| opencode 2.2.5（2026-11-04） | 主命令不认 `--port`，`--standalone` 的口令随机拿不到：Mesa 自起 `opencode serve --stdio --port 0`（环境同 PTY，口令 `OPENCODE_PASSWORD`；stdout 首行 `{"url"}` 即就绪；stdin 管道是租约，断了服务自己退出——2.x `services/standalone.ts` 同法），TUI 改 `--server <url>`、同一口令走环境变量；无口令 401（V） | SSE `/api/event` 帧 `{id, type, data}`；`session.created{sessionID, agent, model}`，子会话带 parentID；接着聊旧对话没有 created，从第一条会话事件认（V） | `session.execution.started` / `succeeded` / `failed{error}` / `interrupted`；`session.retry.scheduled`（V） | `permission.asked{id, sessionID, action, resources, save, source.id}`——不带命令，卡片从先到的 `session.tool.called{id, input}` 补；question 工具是 `form.created`（只提示）（V） | `session.text.delta` / `session.reasoning.delta`（V） | `POST /api/session/<sid>/permission/<rid>/reply {"decision":"once"\|"always"\|"reject"}` → 204；停止 `POST /api/session/<sid>/interrupt`（V） |
| codex 0.163.0 | 私有 `codex app-server --listen ws://127.0.0.1:<n> --ws-auth capability-token --ws-token-sha256 <hex>`（带 Mesa 的 `-c` 注入）+ TUI `--remote ws://… --remote-auth-token-env <变量>`；Mesa 作为第二个客户端（V） | `thread/started` 带 `thread.path`（rollout 路径）；恢复的会话不广播，靠 `thread/loaded/list`（V） | `turn/started` / `turn/completed`；未订阅前也广播 `thread/status/changed` active / idle（V） | 服务端请求 `item/commandExecution/requestApproval` / `item/fileChange/requestApproval`；`serverRequest/resolved` 撤卡（V） | `item/agentMessage/delta`（V） | JSON-RPC 响应 `{"decision":"accept"\|"acceptForSession"\|"decline"}`（V） |
| gemini 0.64.0 | 没有事件通道，回合与等确认读窗口标题（2026-12-25，见下「窗口标题里的状态」）。hooks 注不进去：系统设置 / 系统默认设置路径（`GEMINI_CLI_SYSTEM_SETTINGS_PATH` / `_DEFAULTS_PATH`）注入的 hooks 被丢——文件必须属 root（`isFileAndDirectorySecureSync`）（V） | — | — | — | — | — |
| kimi 2.2.0 → 2.4.1 | 2.2 **无**：没有指定配置文件的参数或环境变量（二进制环境变量清单核实）（V）。**2.4.0 起程序状态 OSC 7501**（2026-11-04 本机 2.4.1）：启动探询 `OSC 7501;?`（在 DA1 之后、OSC 11 之间），答了即报；不写配置（V：假网关 e2e_channel 走完一轮，金丝雀 macOS 基线已接受） | 无（照旧认领） | 启动报 `blocked:kind=permission`（msg `Workspace trust required`，信任目录，不开回合）→ `idle`；发话后 `working`（msg 先是 `Kimi Code`，再是这句话原文）/ `done`（msg 同句）→ `clear`（V） | `blocked:kind=permission`，msg `Approval required`（不带工具说明）（V） | — | 终端菜单回车（Kimi 开 kitty 后用 CSI-u 回车） |
| grok 1.0.67 | **程序状态 OSC 7501**（2026-10-22）：终端答 `OSC 7501 ; ?` 后 Grok 把状态写进输出流（`program_status = auto`）；不写任何配置（V：本机抓到 + 假网关 e2e_channel 走完一轮）。原先 `GROK_CONFIG` 覆盖层按白名单只收 models / features / toolset / shell_environment_policy，hooks 被丢（I） | 无（照旧认领） | `working`（msg = 它自己的进度一句：`Waiting for response…`、`Connection failed \| Retrying (1/15)`、工具说明）/ `done`（msg `Turn complete in 3.3s.`）后再报 `clear`（V） | `blocked:kind=permission`，msg 是工具说明（「写一个探针文件」）；启动信任菜单也报 blocked（msg `Trust this folder?`）（V） | 无 | 只能终端菜单 |
| agy 1.5.8 | **程序状态 OSC 7501**（2026-11-14 本机 1.5.8 实测）：启动探询 `OSC 7501;?`，答了即报，不写配置；开了精确注意力开关时同时消费 `~/.gemini/config/hooks.json` 的 `mesa-attention`（V：假网关 + 金丝雀 macOS 基线已接受） | 无（照旧认领，或 hooks 带 `session_id`） | `working` / `done` → `idle`（V） | `blocked:kind=permission`，msg 带 `Approve Bash: <命令>` 时直接拆出 `execute` + `Bash` 与命令预览（即使未开全局 hooks）（V） | 读屏 `LAYOUTS.agy`（两格缩进无前缀正文，V） | 只能终端菜单 |
| cursor | 无「等待确认」事件 | — | — | — | — | — |

**程序状态 OSC 7501（2026-10-22，`program_status.rs`；规格 superlogical.com/rex/docs/build/program-status，机制参照 Orca `.reference/orca/src/main/agent-hooks/README.md`）**：
CLI 往输出流写 `ESC ] 7501 ; state=<idle|working|done|blocked|error>[:kind=<permission|question|auth>][:app=…][:msg=<base64>] ST`；多数要终端先答探询。
本机实测：Claude Code 2.1.306 启动探测一次写出 XTVERSION、Kitty `?u`、`OSC 7501;?`、DA1，答了报 `state=idle:app=claude-code`；**环境里有
`CLAUDE_CODE_DISABLE_TERMINAL_TITLE` 就不问**（从 Claude Code 会话里起的进程会继承）。Grok 1.0.67 见上表。Codex 0.163 不问也报 idle / working（启动时
idle → working → idle 一次，不是在回答问题）。Kimi 2.4.0 起也问（2026-11-04，见上表）。Gemini / OpenCode / Qwen / CodeBuddy / Cursor 未见（Orca 表 2026-10-17 同）。Mesa 只在这家没有别的旁路时用它。
**Windows（2026-12-25 本机实测，取代 2026-10-25「Windows 用不了」；WezTerm 与系统自带两套 ConPTY 结果一致，Windows 11 26200）**：报告能从
ConPTY 出来，过不来的是终端写回去的裸应答。Antigravity CLI 1.6.4 收按键记录编码的应答即开始报（`idle` / `working` / `blocked:kind=permission` / `done` 全有）；
Kimi 2.11.0 按键记录也收不到，带 `PI_PROGRAM_STATUS=1` 启动就不等应答直接报；Grok 1.0.116 在 Windows 上既不问也不报，只有标题。

**窗口标题里的状态（2026-12-25 本机实录，`title_status.rs`）**：

| CLI（实测版本） | 空闲 | 在干活 | 等你处理 | 说明 |
|---|---|---|---|---|
| gemini 0.74.1 | `◇  Ready (目录)` | `✦  Working… (目录)`；命令跑着没输出是 `⏲` | `✋  Action Required (目录)` | 用户设置 `ui.dynamicWindowTitle`（默认开）能关 |
| grok 1.0.116（Windows） | `grok`、`会话名 - grok` | `\ - 在做的事… - 会话名 - grok`，开头 `- \ \| /` 轮流转 | `! Action required - …` | 终端失焦后「! Action required」每亮半秒灭半秒，灭时与在干活一样 |
| kimi、agy | — | — | — | 标题只写会话名（agy 等确认时带 `⚑ 1 needs you`），不用 |

**「现在在做什么」（2026-10-21，聊天层生成中那一行，`chat-status.ts`）**：正在跑的工具五家都有（Claude / CodeBuddy PreToolUse·PostToolUse、Qwen 的 tool_use·tool_result、OpenCode tool part 的 status、Codex `item/started`·`item/completed` 的 commandExecution / fileChange / mcpToolCall）；思考摘要只有三家：Codex `item/reasoning/summaryTextDelta`（每段前 `summaryPartAdded`；没摘要的模型只有 `item/reasoning/textDelta` 原始推理，拿来兜底）、Qwen `content_block_delta` 的 `thinking_delta`、OpenCode reasoning part 的 `message.part.delta`（V：假网关 TRIGGER_THINK，四家 e2e_channel 逐家核对，Codex 0.163.0 / Qwen 0.25.2 / OpenCode 1.19.3）。Claude hooks 不带思考，聊天层用会话文件里刚落盘的思考块兜底。

**子 Agent 自己的记录怎么对回主对话（2026-12-24，`sessions/subagent.rs`）**：Claude 2.1.357 `<会话 id>/subagents/agent-<id>.jsonl` 旁边 `.meta.json` 的 `toolUseId`（行都带 `isSidechain`）；Codex 0.180.0 另一个 rollout 文件，`session_meta` 的 `parent_thread_id` + `agent_path`，后者等于派出时回的 `task_name`；OpenCode 1.19.6 子会话在同一个库，编号在那一步的 `state.metadata.sessionId`；Grok 1.0.116 同级会话目录，编号写在结果的 `subagent_id: …`。其余几家没有找到可靠的对应关系，不接。

**Cursor 会话文件的写法（2026.12.23 安装包 `324.index.js`，未登录没实测）**：每行 `{role, message: {content: [{type: text, text} | {type: tool_use, name, input}]}}`，不带 `type`、时间和编号，也不记工具结果；回合结束另有一行 `{type: turn_ended, status}`；加密思考写成 `[REDACTED]`。

**插件、钩子、规则与记忆文件各在哪（2026-12-24，按安装包自带文档、接口定义与源码字符串核对，`cli_setup.rs`；`<根>` 是各家配置目录）**：

| CLI | 插件 | 钩子 | 权限规则 | 记忆与规则文件 |
|---|---|---|---|---|
| Claude Code、CodeBuddy | `settings.json` 的 `enabledPlugins` | `settings.json` 的 `hooks`；`disableAllHooks` 全关 | `permissions.allow / ask / deny` | `CLAUDE.md` / `CODEBUDDY.md`、`*.local.md`、`rules/*.md`；Claude 另有 `projects/<目录>/memory/MEMORY.md` |
| Codex | `config.toml` 的 `[plugins."名@市场"] enabled` | `hooks.json`、`config.toml` 的 `hooks` | `rules/*.rules` 的 `prefix_rule(pattern, decision)` | `AGENTS.md`、`AGENTS.override.md` |
| Gemini CLI | `extensions/<名>/gemini-extension.json` | `settings.json` 的 `hooks` | `policies/*.toml` 的 `[[rule]]`（项目级目前不生效）、`tools.allowed / exclude` | `GEMINI.md` |
| Qwen Code | `extensions/<名>/qwen-extension.json` | 同上 | `permissions.*`；旧写法 `tools.allowed / exclude` | `QWEN.md`、`rules/`、`memories/MEMORY.md` |
| OpenCode | `opencode.json` 的 `plugin`、`plugin(s)/*.ts` | 没有 | `permission`：`{工具: 决定}` 或 `{工具: {模式: 决定}}` | `AGENTS.md` |
| Kimi Code | `plugins/installed.json` | `config.toml` 的 `[[hooks]]` | `config.toml` 的 `[[permission.rules]] {decision, pattern}` | `AGENTS.md` |
| Grok Build | `config.toml` 的 `[plugins] enabled / disabled` | `hooks/*.json` | `[permission] allow / ask / deny` | `AGENTS.md`、`CLAUDE.md`、`rules/*.md` |
| Cursor CLI | 不列（没核到清单位置） | `hooks.json` | `cli-config.json`、项目 `cli.json` 的 `permissions` | `rules/*.mdc`、`AGENTS.md` |
| Antigravity CLI | `~/.gemini/config/config.json` 的 `plugins` | `~/.gemini/config/hooks.json`（命名组） | `settings.json` 的 `permissions` | `~/.gemini/config/` 与项目里的 `AGENTS.md`、`GEMINI.md` |

扩展在 `extension-enablement.json` 里单独停用的，这里仍显示为装着。

**做完后的思考从会话文件读（2026-12-24 逐家核对，决定「过程详细程度」能显示多少）**：Claude `thinking` 块、Codex `reasoning` 的摘要、Qwen `parts[].thought`、Kimi `think`、OpenCode `reasoning` part、Antigravity `thinking`、Grok `chat_history.jsonl` 的 `{type: reasoning, summary: [{text}]}`（V，本机会话；只有加密内容时 `summary` 为空）、CodeBuddy `{type: reasoning, content: [], rawContent: [{type: reasoning_text, text}]}`（V，本机会话）、Gemini `type: gemini` 消息的 `thoughts: [{subject, description}]`（0.74.1 源码 `recordThought`，本机没有带思考的样本）。Cursor 的会话文件只解析出用户与助手文字，步骤和思考都没有（本机无样本，未核实是否另有记录）。

**生成中再发一句（2026-10-22，聊天层排队 / 立即发送，`src/mid-turn-send.ts`）**：本机假网关逐家实测（`chat-capture.py` 的 `QUEUE_*` 一幕：先让它跑一条
`sleep 9` 命令，第 4–6 秒打一句回车，看这句出现在假网关哪个请求里；`QUEUE_THEN` 再按一个键看能不能让它马上处理）。「下一步」= 和工具结果同一个请求，
插进这一轮；「轮后」= 这一轮说完后新起的请求。纯文字回复（这一轮没有工具调用）时「下一步」几家也是等说完再发。
Claude 的 hooks（2.1.311，2026-11-09 用户会话 + hooks 日志实证）：`UserPromptSubmit` 在**排进队时**就发，真被处理时不再发；会话文件记 `queue-operation` enqueue / dequeue（插进这一轮记 `attachment.queued_command`，轮后处理记成上一轮 `turn_duration` 之后的一句 user）。轮后那种紧跟上一轮的 `Stop` 开始、没有开始事件，Mesa 的旁路因此在一轮里又收到开始时记下「有排着的」，之后第一个收尾不认、交会话文件核对（队里还有没取出的不算收尾，`chat_channel.rs` Tracker.prompt_queued、`sessions/claude.rs claude_turn_end_after`）。

| CLI（实测版本） | 回车之后终端里的样子 | 落在哪 | 别的键 | 让它马上处理 |
|---|---|---|---|---|
| claude-code 2.1.292 | 那句挂在过程下面「ctrl+enter to send now」，输入框「Press up to edit queued messages」 | 下一步（`The user sent a new message while you were working: …`） | ↑ 拿回来改 | Ctrl+Enter 或 Esc：打断手头这一步并马上发（V） |
| codex 0.163.0 | 「Messages to be submitted after next tool call (press esc to interrupt and send immediately)」 | 下一步（steer） | Tab =「Queued follow-up inputs」，轮后（V） | Esc：「Model interrupted to submit steer instructions」（V） |
| codebuddy 2.170.0 | 同 Codex 的提示 | 下一步（`<system-reminder data-role="message-queue">`） | — | Esc：打断并马上发（V） |
| qwen 0.25.2 | 底栏「Enter to steer · Ctrl+Q to queue」，「⏳ 1 queued」 | 下一步（steer） | Ctrl+Q 轮后 | 无：Esc 取消这一轮，排着的那句不发（V） |
| opencode 1.19.3 | 输入框里「QUEUED」 | 下一步（跟在工具结果后） | — | 未核实：Esc 要按两次才打断 |
| gemini 0.65.0 | 「Queued (press ↑ to edit)」 | 轮后 | ↑ 拿回来改 | Esc：取消这一轮并马上发（`[The previous response was interrupted…]`）（V） |
| kimi 2.2.0 | 「↑ to edit · ctrl-s to steer immediately」 | 轮后 | Ctrl+S（kitty 下 `ESC[115;5u`）= 插进这一轮（下一步），不打断（V） | 同左 |
| grok 1.0.62 | 「#1 …」「Queued · Enter to send now」，底栏「Ctrl+;:queue」 | 轮后 | — | 输入框空着再按回车：马上插进这一轮（`The user sent a message while you were working`），正在跑的命令照常跑完（V） |
| cursor | 未测（第三方网关钥匙进不了 Cursor） | — | — | — |

Claude 会话文件：排上记 `queue-operation`（`enqueue` 带原文；轮后被取走 `dequeue`；下一步插进去 `remove` + `reason: absorbed_mid_turn`），
插进去的那句另记一行 `attachment` / `queued_command`（`prompt` 原文、`commandMode: prompt`、`origin.kind: human`），**不是 user 行**——
解析要认它（`sessions.rs parse_claude`），否则聊天层与回放里这句话消失。后台任务通知、别的会话发来的也是 `queued_command`
（`commandMode: task-notification` / `origin.kind: peer`），不算用户说的。
Agent 闲着时到的后台通知（后台命令 / 子 Agent 跑完、2.1.310 起第三方网关下也开放的 Monitor 事件）则是**普通 user 行**：
`origin.kind: task-notification`、`promptSource: system`、**不标 `isMeta`**，内容是 `<task-notification>…`。`parse_claude` 对 user 行只认
`origin.kind` 缺省（旧版）或 `human`，其余跳过（2026-10-25；`peer` 本来就标 `isMeta`）。

**Claude 只画在屏上的两样（2026-10-22，2.1.306，假网关 126×29 抓屏 + 源码）**：
- **猜你下一句（prompt suggestion）**：一轮做完另发一次请求（系统提示带 `[SUGGESTION MODE: …]`，带整段历史），回的话当占位字灰着放进输入框；
  Tab 填入、空着回车直接发（`acceptMethod` tab / enter），打出一样的字也算采纳，连着 20 次没用会少出。服务端开关 growthbook
  `tengu_chomp_inflection`，`CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1/0` 强开强关，设置里 `promptSuggestionEnabled: false` 关；头一轮不猜
  （对话里助手消息少于两条）、计划模式 / 有待批权限 / 限流时不猜；终端失焦（ESC[O）后实测照样出。会话文件、hooks 都不记——
  聊天层读屏（`src/prompt-suggestion.ts`）：占位字整句 SGR 2、终端有焦点时第一个字反色；同一位置还有新手示例 `Try "…"`、排队提示
  `Press up to edit queued messages`、队友 `Message @…`。
- **提问表单（AskUserQuestion）**：画在输入框的位置（`src/tui-ask.ts` 文件头有逐行样子）；题签行当前题只靠底色（permission 色）标；
  最后一项「Type something.」是就地输入行，多选里打字自动勾上；横线下是「Chat about this」（工具结果「User declined to answer questions」，
  模型接着说）；多题答完是确认页（只有一道多选题时交了也要过这一页；交了马上再按回车，隔 80ms 实测也能过），Cancel 同样记 declined 但这一轮直接停。←→ / Tab 换题，↑↓ 逐行，回车选 / 勾。工具结果
  「User answered Claude's questions: · 问句 → 答案」。

**陷阱（实证）**：
- **Codex `-c hooks.<事件>=…`** 认得出（来源记作 Session flags），但每次都要在 /hooks 面板审核信任才执行——不能当默认通道。
- **Codex 新线程第一条消息前没有 rollout**：`thread/resume` 报「no rollout found」；线程转 active 时再订，resume 会重放挂着的审批。
- **Codex 远程 TUI 恢复会话拒收权限参数**（`Permission overrides are not supported when resuming a remote task`）：改成 app-server 的
  `-c sandbox_mode / approval_policy / approvals_reviewer="auto_review"`；`-m` 照收。
- **Codex app-server 的工具在服务进程里跑**：环境变量（连接密钥、MCP 密钥、工作区端口段）要和 TUI 同一份；代理变量同理。
- **OpenCode 的 `OPENCODE_CONFIG_CONTENT` 不能整份覆盖**：Mesa 用它注入连接，覆盖会打到 OpenCode 自己的免费模型（2026-10-20 探针误触一次）。
- **Codex 同一回复里并行的工具各自开始 / 结束**（2026-10-21 用户实录：要提权的 `exec_command` 与 MCP `js` 同一刻发出，MCP 先结束）：审批要按 `serverRequest/resolved` 或它自己那个 item 结束撤卡，别的工具开始 / 结束不代表答过。
- **Kimi 2.3 启动**：先发 DA1 查询，约 1.5 秒后才推 kitty 键盘、画界面；之前写进 PTY 的字全丢（2026-10-21 ConPTY 探针 3/3）。
- **读屏字形（2026-10-21）**：Kimi 2.3 等首字时转月相「🌑 · Tip: …」；Qwen 0.25.3 的字形带 U+FE0E（「◆︎ 正文」「∴︎ Thought for 1s (click or ctrl+o to expand)」）；Gemini 0.65 输入框上方「? for shortcuts」单独一行、「Shift+Tab to accept edits / auto-accept edits  Shift+Tab to manual」随权限档变、MCP 后跟「· N skills」，粘贴多行后回显下多一行「Press Ctrl+O to expand pasted text」。
- **Gemini 0.65 hook 显示名**：转圈行写「Executing Hook: <name>」，`name` 缺省时取 `command` 原文（`getHookName`）——Mesa 写 `name`。
- **Grok 1.0.62 内置 web_search 经第三方网关必 401**（2026-10-21 用户实测）：它是 xAI 服务端搜索，另用 `models.web_search`（缺省 grok-4.x）、拿 `XAI_API_KEY` 去 xAI 鉴权；网关钥匙不认。顶层 `--disable-web-search` 摘掉它（连带 web_fetch，后者 `features.web_fetch` 缺省本就关），假网关核对请求里的工具从 26 个变 25 个。Mesa：API 连接且地址不是 `*.x.ai` 时加这个参数（`agents.rs`）。
- **Grok 1.0.70 本地有过期官方登录时，API 连接也先去续期**（2026-10-26 用户实测「发消息没反应」）：`auth.json` 里的 OIDC 登录 6 小时过期，每条消息前先刷新；连不上 auth.x.ai 时日志 `unified.jsonl` 反复记 `oidc refresh failed`（带 `network_unreachable: true`），每次约 32 秒，多标签轮流抢 `auth.json.lock`，屏上无报错。Mesa：`grok_login.rs` 判出后提示，人点了才 `grok logout` 并接回会话。

## 15. 各家自己的全局指令文件（2026-12-23；实现 = `src-tauri/src/agent_instructions/global_sync.rs`）

临时家目录里每份候选文件各放一个记号，用假网关收请求体，看哪些记号真的发了出去。除注明外均为实测；目录都认各家自己的搬迁变量（`agent_specs::agent_config_root_with`）。

| Agent（实测版本） | 文件 | 发送位置 | 要留意 |
|---|---|---|---|
| Claude Code 2.1.357 | `~/.claude/CLAUDE.md` | 用户消息 | |
| Codex 0.180.0 | `~/.codex/AGENTS.md` | 用户消息 | 同目录有非空 `AGENTS.override.md` 时只读它（官方文档）；Codex App 的自定义指令就是这份 |
| Gemini CLI 0.74.1 | `~/.gemini/GEMINI.md` | 系统指令 | 不读 `~/.gemini/AGENTS.md` 与 `~/.gemini/config/` |
| Qwen Code 0.31.0 | `~/.qwen/QWEN.md` | 系统指令 | 同目录 `AGENTS.md` 也读 |
| OpenCode 1.19.6 | `~/.config/opencode/AGENTS.md` | 系统指令 | 没有这份时借用 `~/.claude/CLAUDE.md`，建了就不再借：撤走后不能留空文件 |
| Kimi Code 2.10.2 | `~/.kimi-code/AGENTS.md` | 系统指令 | `~/.agents/AGENTS.md` 也读；旧版 kimi-cli 不支持 |
| CodeBuddy 2.191.5 | `~/.codebuddy/CODEBUDDY.md` | 用户消息 | 不读同目录 `AGENTS.md` |
| Grok Build 1.0.116 | `~/.grok/AGENTS.md` | 用户消息 | 默认还读 `~/.claude/CLAUDE.md` |
| Antigravity 1.6.2 | `~/.gemini/config/AGENTS.md` | 未实测（走不了假网关） | 按官方文档：`~/.gemini/` 与 `~/.gemini/config/` 下的 `AGENTS.md`、`GEMINI.md` 全部叠加；单文件上限 24 KB |
| Cursor | 无 | — | 全局规则只在应用设置里 |

## 16. 上下文明细与自动压缩阈值（2026-12-24；实现 = `src-tauri/src/chat_channel/context_usage.rs`、`src-tauri/src/auto_compact.rs`）

除 Cursor 外都在隔离目录 + 本机假网关上跑过，没有动用户的账号、会话与配置。「明细」指对话开着时直接问 CLI，不起新进程；「阈值」指对话占到多少时 CLI 自己压缩。

| Agent（实测版本） | 明细从哪来 | 阈值怎么设 | 要留意 |
|---|---|---|---|
| Claude Code 2.1.357 | 控制请求 `get_context_usage`，`detail:"summary"`：分类、延迟加载、MCP 工具、技能、记忆文件、子 Agent | 环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW=N`（进程 env 与 `--settings` 的 env 都写），在 N−33000 处压缩，最低 100K | `detail:"full"` 首次会发二十多次计数请求，不用；设了阈值后它把窗口也报成 N；会话中 `apply_flag_settings` 改不动；`/autocompact` 会写用户级 `settings.json`，不用。官方账号走终端兼容模式、没有控制通道，仍用无头 `/context` |
| Codex 0.180.0 | 只有总量与窗口（`thread/tokenUsage/updated`） | `-c model_auto_compact_token_limit=N` | |
| Qwen Code 0.31.0 | ACP `qwen/status/session/context_usage`（`detail:true`）：分类、内置工具、MCP、指令文件、记忆、技能、压缩点 | 系统设置覆盖层 `context.autoCompactTokenLimit` | 只有 API 连接有覆盖层 |
| Grok Build 1.0.116 | ACP `_x.ai/session/info`：系统提示、工具定义、消息、压缩次数、阈值百分比 | 用户 `config.toml` 的 `[session] auto_compact_threshold_percent`（默认 85） | 启动参数与覆盖层都不生效，只能写用户文件 |
| CodeBuddy 2.191.5 | `usage_update` 帧里的 `codebuddy.ai/usageByCategory`：系统提示、对话、工具、MCP、技能 | 环境变量 `CODEBUDDY_AUTO_COMPACT_WINDOW=N`，约在 0.8×N 处压缩 | 只有它认识的模型才发用量帧；`--autocompact N` 等效，但旧版会因未知参数报错，所以用环境变量 |
| Kimi Code 2.10.2 | 只有总量 | API 连接：`KIMI_MODEL_MAX_CONTEXT_SIZE=N`，在 0.85×N 处压缩；官方账号：用户 `config.toml` 的 `[loop_control] compaction_trigger_ratio`（默认 0.85） | 没注入 `KIMI_MODEL_NAME` 时不看这个变量；比例键在假网关上验证有效，没用官方账号实跑过 |
| Gemini CLI 0.74.1 | 只有总量 | 用户 `settings.json` 的 `model.compressionThreshold`（默认 0.5） | 系统设置文件在 Windows 上过不了它的目录安全检查，只能写用户文件 |
| OpenCode 1.19.6 | 只有总量 | 内联配置里这个模型的 `limit.input=N` 与 `compaction.reserved=0` 一起写 | 只写 `reserved` 无效；`limit` 要连窗口一起写，没声明窗口的模型不给设；2.x 没测，不给设 |
| Antigravity 1.6.2 | 本地会话记录与子智能体库（原有做法） | 环境变量 `AGY_CLI_AUTO_COMPACT_OVERRIDE=N` | 终端模式实测有效，ACP 模式未测 |
| Cursor | — | — | 本机没装，没测，不提供 |

## 17. 请求超时各家怎么设（2026-12-24，慢网关实测；实现 = 网关「请求超时」，`profiles.rs GatewayCompat`）

| CLI | 默认多久断 | 调长的键 |
|---|---|---|
| Claude Code 2.1.358 | 自定义地址 5 分钟没回第一个字节就断开重发 | `API_TIMEOUT_MS` 与 `CLAUDE_STREAM_IDLE_TIMEOUT_MS` 都要写：只写前者（600000）在 305 秒断，都写后等到 330 秒的回复 |
| Codex | 两段输出之间 5 分钟（文档） | 渠道 `stream_idle_timeout_ms` |
| Qwen Code 0.31.0 | 等首个响应 2 分钟、中途停顿 4 分钟（bundle 常量） | 模型条目 `generationConfig.timeout`；`QWEN_STREAM_IDLE_TIMEOUT_MS` 只管开始回复之后 |
| OpenCode 1.19.6 | 响应头、两段输出之间各 5 分钟（schema） | provider `options.headerTimeout` / `chunkTimeout`；`timeout` 是整个请求的总时长，默认没有，不要写 |
| Gemini CLI 0.74.1 | 等模型开口 1 分钟（文档） | settings.json `model.requestTimeoutMs`；没有环境变量，启动时注不进 |
| CodeBuddy | 20 分钟（文档） | `CODEBUDDY_FIRST_TOKEN_TIMEOUT_MS` / `CODEBUDDY_STREAM_TIMEOUT_MS`，Mesa 不写 |
| Grok Build | 10 分钟（文档） | `[model.<id>]` 的 `inference_idle_timeout_secs`，启动覆盖层注不进，Mesa 不写 |
| Kimi Code | 没有公开说明 | 二进制里有 `KIMI_CODE_LLM_HEADERS_TIMEOUT_MS`，文档没写，不接 |

## 18. 子 Agent 与后台任务用哪个模型（2026-12-24，假网关实测；实现 = `src-tauri/src/connection_form.rs`、`src-tauri/src/agents/side_models.rs`）

假网关让主模型派一个子任务（`scripts/e2e-model-routing/gateway.py`，消息里带 `TRIGGER_SUBAGENT`），看子任务的请求带哪个模型、发到哪。Claude Code、Qwen、CodeBuddy 见各自小节。

| CLI | 键 | 启动时带 | 写全局 | 别的连接写在全局里的值会不会影响 Mesa 会话 |
|---|---|---|---|---|
| Codex 0.180.0 | `agents.default_subagent_model` | `-c` 生效 | config.toml 生效 | 会；`-c` 传这次的模型能盖掉，传空串报错。模型必须在模型目录里，否则派子任务时报 `Unknown model … for spawn_agent` |
| OpenCode 1.19.6 | `small_model`；`agent.general.model`、`agent.explore.model` | `OPENCODE_CONFIG_CONTENT` 生效 | opencode.json 生效 | 会：标题、子任务发到那条连接的网关；内联写这次的模型能盖掉。2.x 没有实测 |
| Grok Build 1.0.116 | `[subagents.models]` | 不生效：`GROK_CONFIG` 覆盖层不认，`--agents` 改 general-purpose 也无效 | config.toml 生效 | 会，盖不掉。Mesa 不写 |
| Kimi Code 2.11.0 | `[secondary_model.models."<别名>"]` | 不生效 | config.toml 生效 | 会，`KIMI_MODEL_*` 启动的会话也受影响，盖不掉。Mesa 不写 |
| Gemini CLI | 没有设置键，内置别名（classifier、summarizer 等）固定用 flash-lite 类型号 | — | — | — |
