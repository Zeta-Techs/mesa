# 聊天层原生模式：第 0 步探针记录（2026-11-26）

> 状态：**2026-11-26 用户已拍板**（§4 建议全部采纳，§6 待拍板四条按建议定），决策正文见 `conventions/product-decisions.md`「聊天层原生模式」；第 1 期 Codex 原生模式实施记录见文末。
> 背景：现在的聊天层是「终端是事实来源，聊天是同一进程的另一层」（`design-chat-structured-channels.md` §0），
> 读屏的家永远做不到「原生消息、原生审批卡、绝不按错」。原生模式 = CLI 跑在协议模式（没有 TUI），聊天层是这段会话的主人；
> 终端模式保留，两种模式按对话选、在空闲时经同一份会话记录互相接续。这次只验三家：Claude Code、Kimi、Antigravity CLI（agy），
> Codex 已有私有 app-server，不在这次。全部只连假网关，没碰真账号、没花模型调用。

## 0. 结论

| | Claude Code 2.1.326 | Kimi 2.7.3（中途自更新到 2.8.0） | agy 1.5.17 |
|---|---|---|---|
| 协议 | `-p` 双向 stream-json（SDK 的控制协议） | ACP（`kimi acp`） | ACP（`agy acp`） |
| 原生审批卡 | ✓ `can_use_tool`，带「总是允许」建议规则 | ✓ 允许一次 / 本会话总是允许 / 拒绝 | ✓ 只有允许 / 拒绝 |
| 提问表单 | ✓ 答案经 `updatedInput.answers` 回，不用按键 | — | — |
| 计划模式「要不要开工」 | ✓ `ExitPlanMode` 走审批，带方案全文与方案文件路径 | plan 模式下跑命令仍发审批（宿主要拒） | 有 plan 模式（未细测） |
| 边写边显示 | ✓ 加 `--include-partial-messages`，逐块 `text_delta` | ✓ 逐块 `agent_message_chunk` | ✓ 逐块 `agent_message_chunk` |
| 斜杠命令 | ✓ `/context` 等 48 条，结果直接回 | ✓ `available_commands_update` 列出 | ✓ 同左 |
| Mesa 的连接注入 | ✓ `--settings` / `--model` 原样生效 | ✓ `KIMI_MODEL_*` 环境变量生效 | ✗ **第三方自定义模型进不去**（§3.3） |
| 权限四档 | 四档都对得上 | 对得上，但模式名与 CLI 旗标错位（§3.2） | **缺「帮我批准」**；「完全访问」只能起进程时定 |
| 协议 → 终端接续 | ✓ 同一会话 id、同一份 jsonl | ✓ | ✓（但型号会变，§3.3） |
| 终端 → 协议接续 | ✓ | ✓ `session/load` 先回放历史再续 | ✓ |

一句话：**Claude 技术上最完整，但被订阅登录条款卡住（§1）；Kimi 可以直接做；agy 在第三方网关下暂时做不了。**

## 1. Claude 订阅登录的条款（2026-11-26 查）

- Agent SDK 概览页（code.claude.com/docs/en/agent-sdk/overview）：未经事先批准，第三方开发者不得为自己的产品提供 claude.ai 登录或订阅额度，
  点名「基于 Claude Agent SDK 搭的 Agent」，改用 API 密钥。
- 法律与合规页（code.claude.com/docs/en/legal-and-compliance）：不允许第三方把 Claude.ai 登录放进自己的应用，也不得收集、存储或中转
  Claude.ai 凭据与会话令牌；**用户在原样的 Claude Code 程序里用自己的订阅登录是允许的，平台托管 Claude Code 的情况也算**。例外只写了「联系销售」。
- 对 Mesa 的含义：
  - 终端模式（用户自己的 `claude`、自己登录）：明确允许，维持现状。
  - 原生模式：Mesa 当宿主、经 SDK 的控制协议驱动 `claude -p`。`-p` 没被点名，但用的正是 SDK 那套协议，**按保守口径视同 SDK 产品**：
    Claude 原生模式只对 API 密钥 / 中转网关连接开放，官方订阅账号的 Claude 对话只走终端模式。要放开需 Anthropic 书面同意。

## 2. 各家实测细节

### 2.1 Claude Code（`claude -p` 双向 stream-json）

- 启动：`claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompts host --permission-prompt-tool stdio`
  `[--include-partial-messages]`，后面接 Mesa 现有的 `--settings` / `--model` / `--permission-mode`。
- **`--permission-prompt-tool stdio` 是必需的隐藏参数**：`--help` 不单列它，只在 `--permission-prompts` 的说明里提到。不带它，
  要审批的工具一律被拒（`system:permission_denied`，工具结果写「needs approval」），宿主收不到请求。
- 握手：宿主发 `control_request` `initialize`，回包带命令清单；随后 `system:init` 带会话 id、工具清单、斜杠命令、当前权限模式。
- 审批：`control_request` `can_use_tool`，字段有 `tool_name`、`input`、`permission_suggestions`（「总是允许」的建议规则，如
  `addRules Bash(echo mesa *)`、`addDirectories`）、`blocked_path`、`tool_use_id`、`description`。宿主回 `control_response`
  `{behavior: allow, updatedInput}` 后照常执行。
- 提问表单（AskUserQuestion）走同一个 `can_use_tool`：`updatedInput` 里加 `answers: {题目: 选项}`，工具结果即「题目 = 绿」，不用按任何键。
- 计划模式（Mesa「只讨论」= `--permission-mode plan`）：`ExitPlanMode` 走 `can_use_tool`，带 `plan` 全文与 `planFilePath`；允许即「User has approved your plan」。
  探针里随后反复调 `ExitPlanMode` 是假网关按工具结果计数的问题，不是 CLI 的。
- 权限档：ask（`default`）问宿主；auto 由分类器判（分类器请求经网关，与终端里一样），不问宿主；full（`bypassPermissions`）不问；discuss 见上。
- 斜杠命令：`/context` 在协议里直接回 Markdown 明细（Mesa 现在为它起无头进程校准，原生模式下可以直接拿）。
- 续接：协议会话 `--resume <id>` 到终端，终端第一条请求带着协议那几轮，并写回同一份 jsonl；终端续过的再用协议 `--resume`，请求带着终端那一轮。会话 id 不变。

### 2.2 Kimi（`kimi acp`）

- 模型取 Mesa 注入的 `KIMI_MODEL_*`：会话的 `configOptions.model` 当前值就是 Mesa 的 `__kimi_env_model__`（显示名对）。
- 能力：`loadSession`，会话 list / resume / close / delete / fork；登录走 terminal 认证（`kimi login`）。
- 审批：`session/request_permission`，选项 `approve_once` / `approve_always` / `reject`（kind 为 allow_once / allow_always / reject_once）；
  `toolCall.title` 是工具名，命令原文在 `content` 的文字里，没有 `rawInput`（卡片要自己拆）。
- 配置项：model、thinking（off / on）、mode（default / plan / auto / yolo）。
- 续接：ACP 会话就写在 `~/.kimi-code/sessions/wd_*/session_*/agents/main/wire.jsonl`，即 Mesa 现有解析器读的那份；`kimi -S <id>` 打开
  终端能看到 ACP 那几轮，`kimi -S <id> -p` 的请求带着 ACP 那一轮；反向 `session/load` 先把历史逐条回放成 `session/update`，再接着聊。

### 2.3 Antigravity CLI（`agy acp`）

- `agy acp` 没有 `--settings` / `--model`，只有 `--dangerously-skip-permissions`、`--sandbox`、`--add-dir` 等进程级参数。
- 审批：选项只有 `allow` / `deny`，没有「总是允许」；`toolCall` 带 `rawInput`（`CommandLine` 等），`title` 是命令本身。
- 配置项：model、thought_level、mode（default / accept-edits / plan）。
- 续接：ACP 的 `sessionId` 就是 `--conversation` 的 id，两向都通。

## 3. 发现的坑

1. **Claude 的审批参数是隐藏参数**（§2.1）。原生模式靠它，金丝雀必须盯：加一层「协议」指纹，核对 `can_use_tool` 的字段与 `--permission-prompt-tool stdio` 还在。
2. **Kimi 模式名与 CLI 旗标错位**：终端的 `--yolo` 是「Ask When Needed」（Mesa「帮我批准」），对应 ACP 的 `auto`；终端的 `--auto` 是
   「Never Ask」（Mesa「完全访问」），对应 ACP 的 `yolo`。照字面映射会把「帮我批准」开成全放行。另外 plan 模式下跑命令仍会发审批请求，
   「只讨论」档宿主必须拒，不能交给用户点。
3. **agy 的第三方模型进不去**：Mesa 给的 `customModelsConfig` 写进 `settings.json` 后 ACP 不读（日志「Setting default model override: Gemini 3.1 Pro (Low)」），
   `session/set_model` 与 `session/set_config_option` 都报 `Unknown model ID: mesa/e2e-picked`；请求仍打到 `GOOGLE_GEMINI_BASE_URL`，型号却是官方的。
   同一段对话从终端切回 ACP，型号从 Mesa 选的变成默认 Gemini。官方登录线不受影响。
   **2026-12-04 复测 1.5.24（假网关，现象不变）**：`agy acp --help` 仍无 `--settings` / `--model`；会话只列内置 Gemini 型号，
   `set_model mesa/e2e-picked` 仍报 `Unknown model ID`；同一份设置文件 `agy --settings … --model mesa/e2e-picked -p` 请求照常打到
   `models/e2e-picked`。另核实：ACP 里选**内置**型号（如 `gemini-4-neon-high`）时请求会带官方型号名打到 `GOOGLE_GEMINI_BASE_URL`
   （`models/gemini-4-neon`，另有一条 `gemini-3.1-flash-lite-preview` 辅助请求），即只认官方型号名的 Gemini 协议中转在 ACP 下能用，自定义型号名仍不能。
   但 ACP 不读会话级设置文件：不写全局 `modelProvider: "gemini"` 时 `session/new` 报 `Authentication required`，须先 `authenticate`
   `{"methodId":"gemini-api-key"}`（不改 `settings.json`），而 agy 会把它持久写进 `cache/acp-auth-state.json`（`{"methodId":"gemini-api-key"}`），
   之后不带密钥的 ACP 会话（Zed 等、官方登录线）也要重新登录。用户拍板先不放开（见 architecture §10 同日条）。
4. **agy 缺「帮我批准」**：ACP 模式里没有 Mesa 现在用的 `--mode auto`；「完全访问」只能起进程时带 `--dangerously-skip-permissions`，会话里切不了。
5. **切换时型号要核对**：上面第 3 条说明「同一份会话记录」不等于「同一套设置」，切换后要比对模型、思考档、权限档，对不上就提示，不能默默换。

## 4. 对方案的影响（建议，待拍板）

1. Codex 原生模式（复用私有 app-server）仍是第一步：成本最低，先把「原生审批卡 + 空闲切换」的体验跑通。
2. Kimi 可以排第二：协议齐全、连接注入照旧生效、会话文件与 Mesa 现有解析同一份。按 §3.2 修正模式映射。
3. Claude 技术上最完整，但只对 API 密钥 / 中转网关连接开放（§1）；同时给金丝雀加协议层（§3.1）。
4. agy 在第三方网关下先不做，只给官方登录线，或等上游修好自定义模型；upstream.json 的 agy `acp` 结论等拍板后再改。
5. 默认仍是终端模式，原生模式按家点亮、标「测试版」。切换只在回合空闲时做，并按 §3.5 核对设置。

## 5. 复现

```bash
PROBE_DIR=/tmp/native python3 -I scripts/native-probe/prepare.py 18931   # 起假网关、生成 plans.json、拷设置文件
cd /tmp/native
EXTRA="--permission-prompt-tool stdio" python3 <仓库>/scripts/native-probe/claude_probe.py ask c-tool tool   # 档：ask / auto / full / discuss
python3 <仓库>/scripts/native-probe/acp_probe.py kimi k-tool tool          # MODE=<模式> 先切模式；LOAD=<会话 id> 走 session/load
python3 <仓库>/scripts/native-probe/acp_probe.py agy a-tool tool           # SETMODEL=<型号> 试会话内换模型
python3 <仓库>/scripts/native-probe/tui_resume.py claude-code c-tool "--resume <会话 id>"   # 终端接回，看请求带不带旧轮
```

每次输出目录里有 `wire.log`（逐条收发）与 `report.json`。假网关按整段请求找触发词，同一会话里前一轮的 `TRIGGER_TOOL` 会盖过后面的
`TRIGGER_ASK` / `TRIGGER_SLOW`，这几种各开一个输出目录跑。`tui_resume.py` 在 Kimi 上送不进回车（Kimi 开了 kitty 键盘协议），
所以 Kimi / agy 的「协议 → 命令行」一项改用 `-S <id> -p` / `--conversation <id> -p` 验。

## 6. 没验到的，与待拍板

没验到：
- 切换时后台任务（Claude 的后台命令、子 Agent、Monitor）会不会被杀。按进程模型推断一定会，切换前要先查有没有后台任务在跑。
- 真模型、Windows、Codex 原生模式、其余六家的 ACP。

待拍板：
1. 是否推翻 §11「ACP 不进交互聊天层」与 §12「切换界面就杀进程不借」（`design-chat-structured-channels.md`）。
2. Claude 原生模式只开放 API 密钥 / 中转网关连接（§1）。
3. 默认模式（建议仍是终端）与首批点亮的家（建议 Codex → Kimi → Claude）。
4. agy 原生模式先不做，还是只开官方登录线。

## 第 1 期实施记录：Codex 原生模式（2026-11-26，分支 `feat/chat-native-codex`）

Codex 能双客户端：Mesa 的私有 app-server 照旧起、终端里的 TUI 照旧以 `--remote` 连上去，原生模式只改聊天层怎么发——
不往终端里打字，改由 Mesa 这个客户端经 `turn/start` 发起这一轮、经 `turn/interrupt` 停止，审批本来就经通道回。终端不重启、不断开。

先实测（codex 0.172，假网关，`chat_channel::e2e::e2e_channel` 加 `E2E_NATIVE=1`）：
- TUI 一起来就建好线程（`thread/loaded/list` 有），但第一轮之前没有 rollout，`thread/resume` 报「no rollout found」；
  第二个客户端发 `turn/start` 照样能跑，回包带回合 id，之后约 0.02 秒就能订阅上。所以发出后先在本地开回合，订阅由 `thread/status/changed` 补。
- 第二个客户端发起的回合终端里照样画出（用户那句、命令、回复），审批菜单也画出；从 Mesa 批准后终端菜单跟着撤。
- `turn/interrupt` 停的是这一轮，回合收成 cancelled，会话不退出；过期回合号被拒。

落地：
- 后端（`chat_channel.rs`）：`chat_channel_send`（async + spawn_blocking；Codex 通道连着、认出线程、这一轮没在跑才发）；
  `codex_request` 发请求等回包（`CodexState.waiters`，10 秒上限，出错用 CLI 原话并脱敏）；`CodexState.turn` 记当前回合 id；
  `chat_channel_interrupt` 放开 Codex。
- 前端：标签 `nativeMode`（按对话记、进重启白名单）；`TerminalView.sendMessage` 原生模式且 `canSendViaChannel` 时走 `chat_channel_send`，
  斜杠 / `!` 命令、还没认出对话的第一句、通道断了照旧打进终端；停止按钮原生模式经通道停；
  开关在模型菜单说明页（`ChatBetaNotes`），只对 `nativeModeAvailable` 的家出。
- 没做（留给后续期）：没有 TUI 的纯协议运行时（Kimi ACP、Claude `-p`）、空闲时切换模式、切换后核对设置、金丝雀的协议层指纹。

## 剩余路线（2026-11-26 排定，做完一项在行首标 ✓ 并写日期）

推进顺序：第 1 期收尾 1、2、7 → 公共件 1 → 第 2 期 Kimi；Qwen、OpenCode 穿插做。

### 一、第 1 期收尾（Codex）

1. 用户在 Mesa Dev 里核对四步：开关 → 发第二句看终端同步 → 停止 → 确认卡批准后终端菜单跟着撤。
2. ✓（2026-11-26）接回旧对话后的第一句：原生模式等通道认出对话（`deliverAfterRelaunch`，最多 8 秒）后经 `turn/start` 发，等不到再退回打字；`E2E_RESUME=1 E2E_NATIVE=1` 实测接回后经通道发出、回合走完。
3. ✓（2026-11-26）回合进行中再发话：app-server 有 `turn/steer`（`expectedTurnId` 作前提，回合换了就拒），后端回合中改发它，插进正在跑的这一轮（同终端里回合中按回车）；`E2E_STEER_MS` 实测插话被收下、下一条模型请求里带着这句，仍是同一轮。
4. ✓ 评估后不改（2026-11-26；2026-12-01 补充）：双客户端模式下 `/model … --reasoning …` 在远程 TUI 里线程级生效；2026-12-01 落地 Codex 无头按需挂 TUI（见下第 9 项）后，聊天层模型 / 思考档 / 权限切换直接经 `app-server` 的 `thread/settings/update` 原地热切，不再需要拉起 TUI，仅 TUI 独有斜杠 / `!` 命令才按需挂载远程 TUI。
5. ✓ 评估后不改（2026-11-26）：更新提示 Mesa 早已用 `-c check_for_update_on_startup=false` 关掉；信任目录是用户对这个文件夹的同意，不能替用户用参数跳过，照旧出 Mesa 的信任卡由人点。
6. ✓（2026-12-01，Windows x64 + Codex 0.172.0 + 假网关实测）：① ConPTY 下双客户端同步 4/4 全绿（`e2e_channel E2E_NATIVE=1`：经通道发话 + WS 批准后 TUI 同步撤菜单并画出 `done`、回合中 `turn/steer` 插话、经通道 `turn/interrupt` 停止、接回会话同步）；② 稳态单标签开销对比：仅服务端 2 进程（`node.exe` 44.5 / 20.9 MB + `codex.exe` 103.7 / 21.6 MB，合计 148.2 MB WS / 42.5 MB Priv）vs 双客户端 5 进程（+ `conhost.exe` + `node.exe` + `codex.exe`，合计 326.3 MB WS / 97.1 MB Priv，净增 +3 进程 / +178.1 MB WS / +54.6 MB Priv，未计前端 xterm/WebGL）；③ 按需晚挂 TUI 可行性：审批挂起中晚挂 `codex resume <tid> --remote` 可完整补画审批菜单并同步撤回，流式输出中途晚挂可即时续画后续块并在 `turn/completed` 时补齐前段，流式途中强杀 TUI 服务端无损跑完；仅 0 轮空白线程（未落 rollout）执行 `resume` 会报 `no rollout found`，按需挂 TUI 时 0 轮需直起不带 `resume` 的 `--remote`。
8. ✓（2026-12-01）Codex 原生审批卡：`codex_loop` 的 `initialize` 声明 `capabilities.experimentalApi: true` 接收 `availableDecisions`，后端 `chat_channel.rs` 将 `item/commandExecution/requestApproval`（含 `acceptWithExecpolicyAmendment` 命令前缀、`applyNetworkPolicyAmendment` 网络白/黑名单、`acceptForSession`、`decline`/`cancel`，并兼容无 `availableDecisions` 的旧版字段合成，遇未知变体自动退回空表兜底）与 `item/fileChange/requestApproval` 映射为 `ApprovalDto.choices`，按精确选项 ID（`codex:N`）回传原始 JSON 决策（工作台快捷 `allow` / `deny` 仍兼容且绝不误选持久化网络禁止规则）；前端 `menuOutgrowsChannel` 对已带结构化 `choices` 的 Codex 审批直接由原生审批卡接管（同步接入高危风险行与禁用持久化放行）。
9. ✓（2026-12-01）Codex 无头按需挂 TUI（Lazy-Attach TUI）：聊天模式（`coveredByChat && nativeMode && !forkSessionId`）默认仅拉起私有 `codex app-server`（无远程 TUI、无 ConPTY、前端延迟创建 `xterm.js` / WebGL），发话（`turn/start` / `turn/steer`）、停止（`turn/interrupt`）、结构化审批（`codex:N`）、`/compact`（`thread/compact/start`）及模型 / 思考档 / 权限原地热切（`thread/settings/update`，保留口径 C `writableRoots`）均经 WebSocket 原生完成；仅当用户点 `⋯ → 改用终端模式打开`、执行 TUI 独有斜杠 / `!` 命令或遇到非标准 TUI 提问时，经异步 Tauri 命令 `pty_attach_lazy_tui` 在同一运行中 `app-server` 与同一 `pty_id` 上零重启挂载远程 TUI（已落 rollout 传 `resume <tid> --remote`；0 轮空白线程直起不带 `resume` 的 `--remote` 并携带当前热切模型 / 思考档 / 权限，由通道接管 TUI 新主线程）。Windows 11 + Codex 0.172.0 + 假网关真机 E2E（`chat_channel::e2e::e2e_codex_headless_lazy_tui` 三阶段 + 双客户端 `e2e_channel E2E_NATIVE=1` 回归）全绿。
7. ✓（2026-11-26）金丝雀加原生层：`canary.py native_phase` 用 `E2E_NATIVE` 跑发出 + 审批、发出 + 停止两趟，四项只进检查、不进指纹；先只在 macOS 跑（Windows 等第 6 项实测）。本机 Codex 0.172 全过、与基线无变化。

### 二、公共件（第 2、3 期共用，先于第 2 期）

1. ✓（2026-11-26，分支 feat/chat-native-2）不绑终端的运行时：PTY 里改起 `mesa_helper stdio-bridge -- <CLI> <参数>`（stdio_bridge.rs），桥连回 Mesa 在 127.0.0.1 开的一次性口（令牌经环境变量），把 CLI 标准输入输出接过来，标签起停 / 关标签 / 退出清理沿用 PTY；后端 SpawnResult.native_runtime 告诉前端这次是不是真按原生起的。
2. ✓（2026-11-26，未在界面实测）空闲时切换模式：Kimi / Claude 正在跑时翻开关先确认，空闲就停下按会话接回，这一轮在跑就等它结束（TerminalView maybeSwitchNative）。后台任务按工具参数数（`run_in_background` 的命令 / 子 Agent、Claude 的 Monitor，快照 `backgroundStarted`）：确认框写「起过 N 个后台任务，会一起停掉」，看得到工具参数而一个没起过就不提；看不到的旁路照旧泛泛提醒（`nativeSwitchWarning`）。只数起过、不知道是否已跑完。
3. ✓（2026-11-26）切换后核对：ACP 开会话后比对 configOptions 的模型（-m）与思考开关（Mesa 的思考档换算成 on / off，`thinking_switch`），能改就 set_config_option、改不了就提示；权限档 set_mode 失败提示。另：原生模式下没有终端可打命令，模型菜单换模型 / 思考档一律停下按会话接回（TabStatus.nativeRuntime → runtime-model-effort.ts）。
4. ✓（2026-11-26）聊天层分档与说明：`design-chat-fidelity.md` 加「原生模式」一段（承诺与摘测试版条件）；说明页在 Kimi / Claude 开着原生时换成官方协议的说法（`nativeFidelityNote`）。

### 三、第 2 期：Kimi（ACP）

1. ✓（2026-11-26，分支 feat/chat-native-2）Rust 通用 ACP 客户端 `chat_channel/acp.rs`：initialize、session/new|load（回放期间不当实时事件）、prompt、request_permission、cancel、set_mode、set_config_option；e2e_channel E2E_NATIVE=1 实测 Kimi 发出 + 聊天里答审批 + 停止 + 接回都过，Mesa 解析器读得出 ACP 写的会话文件。
2. ✓ 模式映射已按 §3.2 修正（acp::mode_from_args，单测钉住）；「只讨论」档下要执行 / 改文件的审批由 Mesa 直接拒并提示。
3. ✓ 审批卡三选项（后端给 alwaysLabel「本会话都允许」），命令原文从前面 tool_call 的 content JSON 里补。
4. 没登录时引导去终端登录（authMethods 是 terminal 类）。
5. ✓（2026-11-26，macOS）金丝雀原生层扩到五家（`native_phase`）：本机 Kimi 2.8.0、Claude Code 2.1.326、Qwen 0.28.4、OpenCode 1.19.5 原生层全过。Windows 实测仍待做。

### 四、第 3 期：Claude（只对 API 密钥 / 中转网关连接）

1. ✓（2026-11-26，分支 feat/chat-native-2）`chat_channel/claude_native.rs`：桥里起 `claude -p` 双向 stream-json + `--permission-prompt-tool stdio`，can_use_tool 出卡、提问表单（`src/native-ask.ts` 照终端同一种表单画、答案经 updatedInput.answers 交回）、计划确认都在聊天里接；「本会话都允许」把建议规则落点改成 session，不写设置文件。e2e_channel E2E_NATIVE=1（Claude 2.1.326 + 假网关）审批、提问表单（答案原样到了模型）、停止、`-r` 接回都过。
2. ✓ `--include-partial-messages` 拿边写边显示（text_delta / thinking_delta）。
3. ✓ 官方订阅连接不出开关（`nativeModeAllowed`），后端 pty.rs 再挡一道。
4. ✓ 说明页写明原生模式下终端独有的面板用不了（`nativeFidelityNote`）；`/context` 这类命令经通道照常发。
5. ✓ 金丝雀原生层每天跑 Claude 的发出 + 审批、发出 + 停止（隐藏参数没了或 `can_use_tool` 变形就红）。

### 五、其余各家

- ✓（2026-11-26，分支 feat/chat-native-2）Qwen、OpenCode 同 Codex 第 1 期做法：Qwen 发话走 Dual Output 的 `{"type":"submit"}`（官方只有 submit 与确认回复两种命令，停止仍按 Esc，开关说明写明）；OpenCode 1.x 发话走 `POST /session/<id>/prompt_async`（1.19.5 OpenAPI 核对），停止照旧 `/abort`，接回时会话 id 取自 `--session` 参数；OpenCode 2.x 的发送接口没在本机核实，后端不给 `canSend`，照旧打字。能不能发由后端快照的 `canSend` 定。e2e_channel E2E_NATIVE=1 E2E_RESUME=1 实测 Qwen 0.28.4 新开 / 接回、OpenCode 1.19.5 接回都经通道发出、回合走完。
- ✓（2026-12-01）OpenCode 1.x / 2.x 无头按需挂 TUI（复用同一 `pty_attach_lazy_tui` 体系）：聊天模式（非分叉）默认仅拉起私有无头 `opencode serve`（1.x：`opencode serve --hostname 127.0.0.1 --port <p>` + `OPENCODE_SERVER_PASSWORD`；2.x：`opencode serve --stdio --port 0` + `OPENCODE_PASSWORD`），不建 PTY、不起后台 TUI、前端延迟建 `xterm.js` / WebGL；`full` 权限与只讨论 `default_agent=plan` 折进 `OPENCODE_CONFIG_CONTENT`，SSE 连上后主动 `POST /session`（或接回时 `GET /session/<sid>`）确认再放出 `Session` 与 `NativeConfig`（包含同连接已注册模型白名单）；支持协议内首句直发、同连接模型原地热切（1.x 随 `prompt_async.model` 生效，2.x 走 `POST /api/session/<sid>/model`）与 `/compact`（1.x `/summarize`、2.x `/compact`）；点 `⋯ → 改用终端模式打开`、执行 TUI 独有斜杠 / `!` 命令或收到 `question.asked` 提问时经 `pty_attach_lazy_tui` 零重启挂上远程 TUI（1.x：`opencode attach <url> --dir <cwd> --session <sid>`；2.x：`opencode --server <url> --session <sid>`）。Windows 11 + 真 `opencode 1.19.6` + 假网关真机 E2E（`chat_channel::e2e::e2e_opencode_headless_lazy_tui` 两阶段：无头首轮 bash 审批 + 模型热切命中网关 + `/compact` + ConPTY 晚挂 `opencode attach` 第二轮 + 无头接回首句零竞态）全绿。
- 等上游：agy（ACP 不认 Mesa 的第三方自定义模型、缺「帮我批准」），或先只开官方登录线。
- 维护级尽力而为：Gemini、CodeBuddy、Cursor、Grok 的 ACP。
- 一直没验过的：真模型、Windows 全部、切换时后台任务会不会被杀。

### 六、原生模式收尾（2026-11-26，分支 feat/chat-native-3）

- ✓ 思考原文：Kimi ACP 的 agent_thought_chunk、Claude 的 thinking_delta 进快照 `thinking_live`（最近 16000 字节、出站脱敏），聊天层照终端模式读屏的思考框显示（已合并进 main）。
- ✓ Claude 计划确认：ExitPlanMode 经通道来时用终端模式同一张方案卡（整篇方案、按方案开工 = 批准、接着改方案 = 带意见拒绝，`chat_channel_reply` 加 `message`）；e2e 实测审批里带着方案全文。
- ✓ 斜杠命令结果：Claude `-p` 把 `/context` 等的结果写进会话文件（`system/local_command`），Mesa 解析器照常出「命令 + 结果」；Kimi ACP 的斜杠命令结果只经文字增量来、不写会话文件，这一轮一结束就留成本地的「命令 + 结果」（同 Codex `/status` 的本地记录）。实测 `/usage`、`/help`。

### 七、边界加固与原地热切优化（2026-11-26）

- ✓ 边界六项修复（`4def56bd`）：`close_channel` 主动断开 `Replier::Acp` 唤醒读线程；`stdio-bridge` 强制退出清子进程树、Windows 经 `background_command` + `spawn_tied_to_app`；接回运行中 PTY 保留 `native_runtime` 标记；停止路由改按实际运行进程形态判（回合中刚翻开关不发错通道、Claude 首句报 id 前也可停）；输入框接管原生提问表单与原生方案卡改方案意见；Kimi ACP 回合中禁排队提示与去除无效的 Esc/Ctrl+S 立即发送按钮。
- ✓ 假网关实测原地热切权限（Claude 2.1.326、Kimi 2.8.0）：
  - Kimi ACP：`session/set_mode` 支持 `default` / `auto` / `yolo` / `plan` 四档会话内原地切换（无需重启进程、不打断后台任务）。
  - Claude `-p`：`control_request` `set_permission_mode` 支持 `default` / `auto` / `plan` 原地切换；切到 `bypassPermissions` 在未带 `--dangerously-skip-permissions` 启动时返回 `bypass_not_launched`，仍走重开确认；`ExitPlanMode` 允许后 Claude 自动回落 `permissionMode: "default"`，原生方案卡提供「按方案开工（帮我批准）」（批准后顺手切 `auto`）与「按方案开工（每次问我）」两档。
- ✓ 流式与视图体验补齐：`channelDeliversLiveText` 纳入 `acp` / `claude-native`（走流式 Markdown、停止日志屏读屏扫描、新回合清残留预览）；原生首轮工具开始时即提前锁定会话文件；原生 `live_text` 上限抬至 96 KB 避免科研长表格预览截头；纯协议原生模式切到「终端」视图时顶部给「回聊天 / 切回终端模式」引导条。

### 八、全十家原生覆盖、默认开关与双平台金丝雀（2026-11-26）

- ✓ **默认开启开关**：设置 → AI 与 Agent 新增 **新建对话默认开启原生模式**（`chatNativeDefault`，默认关）；仅影响新建对话，已开对话各自保留原选择，且仍严格服从各家与连接类型闸门。
- ✓ **Antigravity（`agy` 1.5.18）官方账号原生模式**：与 Claude 严格对称——仅对 **官方 Google 登录账号** 开放 `agy acp`（前后端双重挡掉第三方中转 / API 密钥连接）；支持 `ask`（`default`）/ `discuss`（`plan`）原地热切，`full` 仍走 `--dangerously-skip-permissions` 重开；透传 `--gemini_dir` / `--sandbox` / `--add-dir`。
- ✓ **维护级四家全部实测接入 ACP**（全部经本机真 CLI 探针验证 `protocolVersion: 1`、`loadSession: true`）：
  - **Gemini 0.71.1**（`gemini --acp`）：真机假网关 `e2e_channel E2E_NATIVE=1` 全通（发话、聊天答审批、锁定 `session-*-<sid8>.jsonl`）；支持 `ask` / `full` / `discuss` 原地热切，从 `kind=execute` 的 `title` 提取命令原文。
  - **CodeBuddy 2.186.0**（`codebuddy --acp --settings ... --model ...`）：真机假网关 `e2e_channel E2E_NATIVE=1` 全通；四档（`default` / `auto` / `bypassPermissions` / `plan`）全支持原地热切，从 `_meta["codebuddy.ai/toolName"]` 与 `rawInput` 还原审批工具与命令。
  - **Grok Build 1.0.92**（`grok agent [-m ...] [--reasoning-effort ...] [--always-approve] --no-leader stdio`）：实测 `grok agent stdio` 即标准 ACP，`e2e_channel E2E_NATIVE=1` 与 `session/load` 全通；原生模式下停止走 `session/cancel`（不再受终端 Esc 退出确认限制，`ChatComposer` 显示停止按钮）。
  - **Cursor 2026.11.22**（`cursor-agent acp`）：实测 `session/new` 前须先执行 `authenticate({ methodId: "cursor_login" })`；已接入握手与 `~/.cursor/projects/*/agent-transcripts/<sid>/<sid>.jsonl` 定位（无假网关，需已登录 Cursor 账号使用）。
- ✓ **OpenCode 2.x 原生发话**：核对真实 `opencode 2.4.2` OpenAPI（`POST /api/session/{sessionID}/prompt`，体 `{"text": ...}`，默认 `steer`），补齐 `Replier::OpenCode2` 的 `can_send`、`opencode_prompt` 与 `--session` 接回识别。
- ✓ **双平台金丝雀原生层**：`scripts/cli-canary/canary.py` 放开 Windows `native_phase`，并将原生检查扩至全部 9 路可连假网关对象（`codex`、`qwen`、`opencode`、`opencode2`、`kimi`、`claude-code`、`gemini`、`codebuddy`、`grok`）；同步更新 `upstream.json`。
- ✓ **ACP 协议版本协商（2026-11-28）**：`acp.rs` 的 `initialize` 不再写死 `protocolVersion: 1`，改为先发 `2`（v2 preview，2026-11-20 起；请求里同时带 v2 的 `info` / `capabilities` 与 v1 的 `clientInfo` / `clientCapabilities`，与 t3code 相同）。协商规则（纯函数 `negotiate`，单测钉住）：
  - 回包报 `2` 且是 v2 形状（带 `info`）→ 按 v2 走，记入 `AcpState.protocol`；
  - 其余成功回包一律按 v1 走，**不重发** `initialize`：规格要求对方选「不高于请求的最高一版」并按该版形状回包，v1 家对 v2 请求本就回 `1`；规格也写明只认旧版的家可能不接受重复初始化。报 `2` 却回 v1 形状（t3code 记的 Antigravity 旧行为）按形状认 v1；没给版本或给了怪值，沿用写死 v1 时的放行口径；
  - 回包报错（`-32022` Unsupported protocol version、`-32602` 等，连接仍未初始化）→ 用 `1` 重新初始化；`1` 仍报错才按原口径归类为认证 / 兼容回落。超时与断开不重试（那是进程没起来）。
  - 依据：规格仓 `agentclientprotocol/agent-client-protocol`（`docs/protocol/v2/initialization.mdx`「Version negotiation / Repeating Initialization」、`docs/protocol/v2/migration.mdx`、`schema/v2/schema.json` 与 `schema/v1/schema.json` 对照，main@927e3186）；t3code `docs/user/providers-acp.md`「negotiates ACP v2 preview when supported and falls back to ACP v1 automatically」及其 `packages/effect-acp/src/client.ts`（按回包有无 `info` 判版本、不重发）。
- ✓ **v1 / v2 消息形状差异与 `acp.rs` 的分支**（协商出 v2 才走右列；v1 行为不变）：

  | 方法 | v1 | v2 | Mesa 处理 |
  |---|---|---|---|
  | `initialize` | `clientCapabilities` / `clientInfo`；回 `agentCapabilities.loadSession`、`authMethods[].id` | 改 `capabilities` / `info`（必填）；`loadSession` 删除，`capabilities.session` 在即 resume 为基线；`authMethods[].methodId`；`authenticate` → `auth/login` | `initialize_params` 混合两版字段；`can_resume` / `offers_auth` / `auth_method` 按版本取 |
  | `session/new` | `mcpServers` 必填；回包可带 `modes` / `models` | `mcpServers` 可选；回包去掉 `modes`，必带 `configOptions` | 请求不变（`[]` 两版都合法）；v2 不走 `models` + `session/set_model` 核对 |
  | `session/load` | 逐条回放后回包 | **删除**，改 `session/resume`（可选 `replayFrom`，回放以 `replay_complete` 收尾） | `resume_request`：v2 发 `session/resume` 且不要回放（正文本来读会话文件） |
  | `session/prompt` | 回包 `stopReason` = 一轮结束 | 回包只是 `{messageId}`（消息已收下）；一轮由 `session/update` 的 `state_update` `{state:"idle", stopReason}` 收，新增 `error` 停止原因 | v2 发话即记 `running`，`idle_end_events` 收这一轮；`prompt` 回包报错才当失败结束 |
  | `session/request_permission` | 必填 `toolCall` | 必填 `title` + 可选 `subject`（`tool_call` / `command`）；回包形状不变 | `normalize_permission` 整理回 v1 形状，只讨论档拦截与审批卡照旧；无主体时用 `title` / `description` |
  | `session/update` | `tool_call` 创建 + `tool_call_update` 修改；`plan`；`current_mode_update` | `tool_call` 删除（首条 `tool_call_update` 即创建）、新增 `cancelled` / `paused`；`plan_update`；`config_option_update` 用 `configId`；新增 `state_update`、`agent_message` 整段 upsert、子代理按自己的 `sessionId` 上报 | 原逻辑已按首条带标题 / 参数的 `tool_call_update` 报开始，补 `cancelled` 终态与 `name` 兜底；v2 只认本会话 `sessionId`；整段 upsert 与计划仍不进实时流（正文读会话文件） |
  | `session/set_mode` | 有 | **删除**，改 `session/set_config_option`（`category: "mode"` 那一项） | `mode_request`：v2 按 `mode_config_id` 改配置项，这家没给模式项就提示要重开 |
  | `session/set_config_option` | 选项值不带 `type` | `type: "id"` / `"boolean"` 必填 | `config_params` 按版本加 `type`；配置项编号 `configId` / `id` 两种都认 |
  | `session/cancel` | 客户端对挂着的审批逐条回 `cancelled` | 名称与参数不变；改由对方发 `$/cancel_request` 撤回审批，客户端不再逐条回 | v2 不逐条回，收到 `$/cancel_request` 回 `cancelled` 并收卡 |

  v2 路径目前没有真 CLI 可跑通（见下表六家都回 v1），只有纯函数单测；等第一家默认回 v2 时须按 `e2e_channel E2E_NATIVE=1` 补一次真机全通。
  - 本机握手探测（同一 cwd，只发 `initialize` 不开会话；`2` 用 Mesa 实际发的两版字段混合请求体，另发一次 `1`）：

    | 家 | 版本 | 发 2 时回 | 发 1 时回 | `loadSession` |
    |---|---|---|---|---|
    | Kimi Code | 2.8.1 | 1 | 1 | true |
    | Gemini CLI | 0.71.1 | 1 | 1 | true |
    | Grok Build（`grok agent --no-leader stdio`） | 1.0.92 | 1 | 1 | true |
    | Cursor（`cursor-agent acp`） | 2026.11.22 | 1 | 1 | true |
    | CodeBuddy Code | 2.186.0 | 1 | 1 | true |
    | Antigravity（`agy acp`） | 1.5.18 | 1 | 1 | true |

    六家都按规格回自己支持的 v1、没有一家对 v2 报错，回包也都是 v1 形状（`agentCapabilities` / `agentInfo`），因此当前实际全部走 v1，与改动前的线上消息完全一致；「用 v1 重新初始化」一支只在将来某家对 v2 直接报错时触发。探针脚本 `scripts/native-probe/acp_init_probe.py` 只发 `initialize` 后即结束进程树，不开会话（Windows 本机，2026-11-28）。
- ✓ **Qwen 原生模式由 Dual Output 改走 ACP（2026-11-30，用户拍板「改成 ACP」）**：`qwen --acp`（0.28.4 起，`acp.rs` `ACP_MIN`），从双客户端改为纯协议运行时。取舍：Dual Output 停止只能按 Esc、审批只回允许 / 拒绝、换档要重开；ACP 补上 `session/cancel` 停止、全套审批选项、四档 `session/set_mode` 原地热切与 `session/load` 接回；代价是不再与终端同进程（切终端要停下接回），回合中再发一句沿用 ACP 家的「等这一轮结束」。OpenCode（`opencode acp` 也有）与 Codex（只有 app-server）不换：前者自家 HTTP 接口已是主接口、双客户端更好，后者没有 ACP。
  - 探针 `scripts/native-probe/qwen_acp_probe.py`（假网关，Windows 本机 Qwen 0.28.4）：initialize 回 v1、`loadSession: true`、`sessionCapabilities` 有 list / resume；`session/new` 给五个模式 `plan` / `default` / `auto-edit` / `auto`（AI 分类器）/ `yolo`（不带 `--approval-mode` 时默认 `auto`），`configOptions` 有 `mode`、`model`（取值带认证方式后缀，如 `e2e-picked(openai)`）、`reasoning_effort`（category `thought_level`，`none` / `default` / `low` … `xhigh`）；`--approval-mode default` 启动即 `default`；审批请求标准 ACP 形状（`toolCall.kind` / `title` / `rawInput.command`，`_meta.toolName`），默认档选项是 `proceed_always_project`「Always Allow in project: echo *」、`proceed_always_user`「Always Allow for user: echo *」、`proceed_once`、`cancel`；**两项「总是允许」都写 Qwen 的设置文件，没有只管本会话的**；auto 档分类器不可用时多一项 `proceed_once_and_switch_to_default`；发出 0.55 秒 `session/cancel` → `stopReason: cancelled`（正常跑完 6.25 秒）；YOLO 不问直接执行；plan 档 Qwen 自己不执行也不发审批；回合中再发 `session/prompt` 不报错、排到这一轮之后处理；会话文件 `~/.qwen/projects/<目录 slug>/chats/<sid>.jsonl`；新进程 `session/load` 回放历史后回包。
  - 接入（`acp.rs`）：`acp_cli_args` 只传 `--acp`、`--auth-type`、`--approval-mode`、`--model`（`-r` / `--session-id` 不进，接回走 `session/load`）；`mode_for_tier` 四档全热切；`find_transcript_in` 认 Qwen 落点；思考档核对 `reasoning_effort`（`qwen_effort` 换算，缺档不提示）；「总是允许」：去掉写全局设置的 `proceed_always_user`，只留 `proceed_always_project`，卡上照实写「这个项目里都允许：<规则>」（`always_label`），悬停写明会写进项目设置（`approvalChoiceTitle`）。前端 `chat-fidelity.ts` 把 qwen 挪进纯协议与停止经通道两张表，`nativeInlinePermissionSpec` 给三档热切；0.28.4 以下后端照旧接 Dual Output，停止与切换按实际运行形态走。金丝雀 `canary.py` 把 qwen 挪进 `NATIVE_RUNTIME` / `NATIVE_STOP`。
  - 真机（`e2e_channel`，`MESA_E2E_REAL_CLI=1 E2E_NATIVE=1`，假网关）：发出、聊天里答审批、回合走完、锁定会话文件、`E2E_RESUME=1` 经 `session/load` 接回再跑一轮都过；`E2E_INTERRUPT_MS=800` 经 `session/cancel` 停下、回合 `cancelled`。
  - 没做：Qwen ACP 自身支持回合中收第二句，但为统一七家 ACP 体验并支持发出前编辑与撤回，统一改由 Mesa 侧发送队列（见下条）管理。
- ✓ **原生 ACP 七家 Mesa 侧发送队列（2026-11-30）**：覆盖全部走 ACP 的七家（Kimi / Gemini / CodeBuddy / Grok / Cursor / Antigravity / Qwen）。回合进行中发出的消息暂存在前端 `TerminalView` 队列（纯状态机 `src/acp-queue.ts`），气泡渲染在 `ChatSurface` 实时流式回复下方（`AcpQueuedBubbles.tsx`，不污染 `messages` 与 `liveReply`）；当前轮正常结束时先拉取本轮记录再按 FIFO 自动发出下一条；发出前支持气泡内原地编辑（保留附件与出图指令、编辑队首期间暂缓自动发出）、撤回与队首「立即发送」（先走 `session/cancel` 停本轮再立刻发出）；普通停止、回合失败、断连或切终端模式时自动暂停并保留排队气泡，不擅自续发。`acp.rs` v2 同步以 `turn_busy()` 避免 `idle` 先于 `prompt` 回包到达时误拦队列续发。
- ✓ **原生模式会话内原地热切模型与思考档（2026-11-30）**：`ChannelSnapshot` 新增 `nativeConfig`（`NativeConfigDto`），ACP 从 `session/new|load|resume` 与 `config_option_update` 提取 `model`（及 v1 `result.models`）与 `thinking` / `thought_level` / `reasoning_effort`（过滤 `__kimi_env_model__` 占位符），Claude 原生从连接与 `system:init` 声明 `set_model`；后端新增异步命令 `chat_channel_set_model` / `chat_channel_set_effort`。前端 `runtime-model-effort.ts` 与 `ChatModelMenu.tsx` 优先走原地热切不重启进程；不在原生可选列表内的自定义网关模型或空闲失败时平滑回退 `relaunchWith`。
- ✓ **原生通道动态命令清单、实时计划与上下文用量（2026-11-30）**：`ChannelSnapshot` 新增 `commands`（`ChannelCommandDto[]`）、`plan`（`ChannelPlanEntryDto[]`）与 `usage`（`ChannelUsageDto`），均在 Rust 侧脱敏并限长。`acp.rs` 消费 `available_commands_update`、`plan` / `plan_update`、`usage_update`；`claude_native.rs` 消费 `system:init` `slash_commands` 与 `initialize` 控制回包 `commands`。前端 `slash-commands.ts`（`mergeSlashCommands`）驱动 `/` 动态命令面板，`ChatSurface.tsx` 活跃回合实时复用 `PlanCard`，`TerminalStatusBar` / `ChatSurface` / `ChatModelMenu` 接入 `channelContextUsage` 兜底上下文圆环与窗口上限。
- ✓ **原生活跃回合实时工具时间线与子 Agent 进展（2026-11-30）**：`ChannelSnapshot` 新增 `liveTools`（`LiveToolDto[]`，含 `parentId`、`status`、`outputTail`、`diff`）并在 `outbound` 统一走密钥脱敏；`acp.rs`（`map_live_tool_patch`）抽取 `tool_call_update` 的流式 `content` 文本、结构化 `{ type: "diff" }` 与 v2 子会话工具进展，`claude_native.rs`（`map_live_tool_patches`）抽取主工具输出/失败与 `parent_tool_use_id` 子 Agent 步骤（仍严格隔离不污染主回复正文）。前端新增 `src/live-turn.ts` + `src/components/LiveTurnTimeline.tsx`，活跃回合零落盘延迟渲染步骤、可展开输出尾段与红绿行内差异及子任务折叠栏，已落盘普通步骤按 `callId` 自动让位。
- ✓ **每轮改动摘要卡、行内批注与 ACP 统一方案流（2026-11-30）**：新增 `src/turn-diff.ts`、`src/inline-review.ts`、`src/components/TurnDiffCard.tsx`，在 `ConversationView` 已完成回合下方聚合并展示文件改动摘要与差异行内批注（一键带入输入框）；`ChatDecisionCard` 方案卡新增「逐段批注」模式按章节打包改方案意见；`ChatSurface` 为 ACP 只讨论模式新增无重启「按方案开工（帮我批准 / 请求批准）」快捷栏，直接经 `chat_channel_set_permission` 切出计划模式并开工。
- ✓ **原生多模态 `image` Content Block 直传（2026-11-30）**：`acp.rs` 在 `initialize` 协商时识别 v1/v2 `promptCapabilities.image` 并共享白名单抽图内核（`extract_prompt_images`，复用 `pdf::read_whitelisted_sync`、单图 10 MB / 最多 6 张，严格跳过 `使用 image-gen 技能` 与 `原图：` / `标注图：` / SVG）。ACP `session/prompt` 与 Claude 原生 `stream-json`（`claude_native.rs`）在保留原文路径的同时附带原生 base64 `image` 块，白名单外或超限图片自动静默回落纯路径文本。
- ✓ **按对话草稿持久化、排队快捷键闭环、附件体积感知与回合检查点回退（2026-11-30）**：① `composer-drafts.ts` + `ChatComposer.tsx` 按 `session:*` / `tab:*` 持久化输入框草稿（LRU 40 条），补齐空框 `↑` 编辑最新 ACP 待发气泡、生成中 `⌘/Ctrl+Enter` 立即发送 / 触发队首立即发送，并在附件卡展示体积徽标；② 新增 `src-tauri/src/turn_checkpoints.rs`（`checkpoint_capture` / `checkpoint_list` / `checkpoint_preview` / `checkpoint_restore`）+ `src/turn-checkpoints.ts` + `CheckpointRewindDialog.tsx`，发话前以私有临时 `GIT_INDEX_FILE`（或非 Git 目录 SHA-256 快照）留存工作区状态，用户气泡支持先预览差异再安全回退文件并把提问放回输入框修改。
- **2026-11-27 单一工作界面预设拍板（推翻上文「默认关 / 标测试版」）**：设置收口为单一 **工作界面：聊天 / 终端**（沿用 `openSurface`，默认聊天），移出 `chatNativeDefault` 与每对话原生开关；聊天模式默认原生且摘掉「测试版」标签，改为启动自动回落 + 每日金丝雀告警 + 新版 CLI 提示（附「改用终端模式打开」按钮）守护；受连接资格限制（Claude 官方订阅、Antigravity 第三方网关）或自动回落的对话走兼容模式并保留既有测试版标。

