# 客户端接力约定（在 GUI 客户端里打开）

> 原设计稿已归档至 `docs/archive/design/design-client-handoff.md`；本文件为现行唯一规范。改 `src-tauri/src/client_open.rs`、`agent_specs.rs` 的 `clients` 字段或 `src/components/ClientOpenDialog.tsx` 前必读。

## 1. 十家能力分档与判据

新增或调整 CLI 的桌面客户端支持时，按三条判据定档（缺一降一档）：①客户端是否读写同一份会话存储；②能否用 URL Scheme / 命令精确定位到会话或项目目录；③连接（API 渠道配置）能否在打开时带过去或明确告知变化。

| 档位 | 含义 | Agent | 客户端与深链模板 | 会话存储 |
|---|---|---|---|---|
| **A 对话级** | 精确打开指定会话 | `codex` | ChatGPT.app 内嵌 Codex：`codex://threads/<id>`（项目级 `codex://threads/new?path=<abs>`） | 共用 `state_5.sqlite` |
| **A 对话级** | 精确导入/打开指定会话 | `claude-code` | Claude 桌面版：`claude://resume?session=<uuid>`（项目级 `claude://code/new?folder=<abs>`；不做 VS Code 扩展，因其按最前窗口工作目录匹配、无法控落点） | 共用 `~/.claude/projects` |
| **A 对话级** | 精确打开指定会话 | `opencode` | OpenCode 桌面版 ≥2.4.4：`opencode://session/<id>`（`ses_…`；项目级 `opencode://open-project?directory=<abs>`） | 共用 `opencode.db` |
| **B 项目级** | 仅能按目录开新会话 | `kimi` | Kimi Code 桌面版 ≥1.1.0：`kimi-code://open?root=<abs>&new=1`（无 `session` 参数） | 共用 `~/.kimi-code/sessions` |
| **C 需起服务** | 暂不做（需托管本机 Web 服务与令牌） | `qwen` / `codebuddy` | `qwen serve --open` / `codebuddy --serve --open` | 共用 |
| **D 无可接力客户端** | 不展示按钮 | `gemini` / `cursor` / `grok` / `agy` | 存储不互通或无对应桌面客户端 | 不适用 / 分离 |

## 2. 四条硬规则

1. **先预检再发深链，发后不假装能兜底**：`openUrl` 只要系统注册了协议就算调用成功，客户端内部的登录过期、网络错误 Mesa 看不见；必须在发深链前完成全部确定性预检，并在浮层底部固定说明「打开后若客户端提示登录或网络问题，在客户端处理后再点一次」。
2. **按钮文案如实反映打开层级**：A 档写「在 `<客户端>` 打开这条对话」；B 档必须带「项目」二字（「在 Kimi 桌面版打开项目」）并附小字「只打开项目，不会定位到这条对话」，严禁 B 档冒充对话级。
3. **修复就地完成、可撤销、讲清代价**：环境变量零污染注入对独立启动的 GUI 客户端无效；需要写磁盘配置（如 Codex 注册 provider 定义块）时在同一预检浮层内确认，写明目标文件、是否含密钥及撤销入口，走统一备份/原子写/事务回滚。
4. **D 档不画置灰按钮**：没有可接力客户端的 Agent 不渲染外开按钮；原因仅在对话页 `⋯` 菜单给一行静态说明。

## 3. 预检与启动模型（`agent_specs.rs` + `client_open.rs`）

- 声明式规格：`agent_specs.rs` 中每家挂 `clients: &[ClientSpec]`（`id`、`display`、各平台应用路径与 URL scheme 探测及 `min_version`、`session_url`、`project_url`、`ChannelPolicy`: `RegisteredProvider` / `OwnAccount` / `GlobalConfig`）。
- 三个 Tauri 命令（前端统一经 `ClientOpenDialog.tsx` 的 `useClientOpen` 调用，禁止前端自行拼深链）：
  1. `client_open_list()`：返回全部客户端与本机安装探测结果（30 秒缓存）。
  2. `client_open_plan(client_id, target)`：只读预检会话或项目目录，返回 `{ level, url, verdict: ready | needs_fix | blocked, checks }`；只有**确定能判断**的才标 `block` / `fix`，不可知的登录态与工作区信任一律标 `note`。
  3. `client_open_launch(client_id, target, fix?)`：**服务端重新预检**（绝不信任前端回传的计划）→ 仍被拦或欠修复则拒绝 → 执行用户选定的候选修复 → Rust 侧调系统打开深链 → 写一条不含路径与密钥的 `client-open` 诊断日志事件。

## 4. 各家渠道与预检细则

- **Codex（`RegisteredProvider`）**：只读查 `state_5.sqlite` 的 `threads` 表确认会话存在（活跃对话原文常压为 `.zst`，严禁靠 rollout 文件在不在判断）；`config.toml` 缺对应 provider 定义块或残留 `http_headers` 时给出 `fix`「写入并打开 / 改写」（含装 Mesa 前用户自起名的非内置渠道，按原裸键名补写，不切全局默认；`ollama` / `lmstudio` / `oss` 内置名不代写），撤销走连接页 Codex 组头 `⋯`「撤销上次写入」。
- **Claude 桌面版（`OwnAccount`）**：预检 transcript `.jsonl` 文件存在（缺失则 `block`）；桌面版始终用其自身登录账号续聊、不走 Mesa 网关，非官方连接或历史最后一条模型名不含 `claude` 时给 `note` 提醒（首次勾选知悉）。
- **Kimi / OpenCode 桌面版（`GlobalConfig`）**：只认写盘全局配置，预检给 `channel_global` `note`；OpenCode 会话级额外放行含下划线的 `ses_...` 会话 ID。
- **双写冲突警告**：目标会话或同项目会话仍在 Mesa 终端里活跃时，四家统一给 `warn`（「还在终端里运行，两边同时写会错乱」），由用户确认是否先结束或仍然打开。

## 5. 失败分类与界面标准话术

| 类别 | 判定依据 | 界面标准话术 |
|---|---|---|
| 未安装 / 协议未注册 | `detect` 未命中 | 「没找到 `<客户端>`」+ 官方下载链接 |
| 版本过旧 | `Info.plist` / Windows 应用包仓库版本低于 `min_version` | 「`<客户端>` 需要 `<版本>` 以上」（Windows NSIS 包读不到版本时不误拦） |
| 对话记录缺失 | `threads` 表或 transcript 文件不存在 | 「这条对话文件已不在，无法在客户端打开」 |
| 渠道未写入配置 | Codex `config.toml` 缺定义块 | 「Codex 客户端不认识『xxx』这条连接。写入后可继续（含密钥，可在连接页撤销）」`[写入并打开]` `[在 Mesa 里继续]` |
| 渠道将切换 | Claude `OwnAccount` / `GlobalConfig` | 「客户端会用它自己的账号（或全局配置）继续，不会走『xxx』网关」 |
| 终端双写冲突 | `liveSessions` 命中 | 「这条对话还在 Mesa 终端里运行，两边同时写会错乱。先结束它？」 |
| 客户端内部登录/网络异常 | 发深链前不可探测 | 浮层底栏常驻：「打开后若客户端提示登录或网络问题，在客户端处理后再点一次」 |
