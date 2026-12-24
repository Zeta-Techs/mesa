//! Codex app-server 状态结构、无头建线、权限/协作模式与结构化审批决策纯逻辑。

use super::*;

#[derive(Debug, Clone)]
pub(crate) struct CodexPendingApproval {
    pub(crate) rpc_id: Value,
    pub(crate) method: String,
    /// 结构化选项表：(choice_id, 语义分档 allow|allow_always|deny, 是否持久化写规则, 精确回传给 Codex 的 decision JSON)
    pub(crate) options: Vec<(String, &'static str, bool, Value)>,
    /// `item/tool/requestUserInput` 题目键表：(question_id, question_text)，用于把前端表单答案映射到 Codex 协议的 `{ answers: { [id]: { answers: [...] } } }`
    pub(crate) question_keys: Vec<(String, String)>,
}

/// 无头 Codex（按需挂 TUI）：app-server 连上后由 Mesa 主动发 `thread/start` 或 `thread/resume`
#[derive(Debug, Clone, Default)]
pub(crate) struct CodexHeadlessBoot {
    pub(crate) cwd: String,
    pub(crate) model: Option<String>,
    pub(crate) effort: Option<String>,
    /// None = 按本机设置（默认 workspace-write）；Some("discuss" | "ask" | "auto" | "full")
    pub(crate) permission_tier: Option<String>,
    pub(crate) resume_session_id: Option<String>,
    /// true = 不接回，从 `resume_session_id` 复制出新线程（`thread/fork`）
    pub(crate) fork: bool,
}

/// 按需挂载 Codex 远程 TUI 所需的启动材料（挂在 PtyEntry 上，切到终端或发斜杠命令时再现起 TUI）
#[derive(Clone)]
pub(crate) struct CodexLazyTuiConfig {
    pub(crate) binary: PathBuf,
    pub(crate) cwd: String,
    pub(crate) port: u16,
    /// 不含 `resume <id>` 与 `--remote ...` 的 TUI 基础参数
    pub(crate) tui_base_args: Vec<String>,
    pub(crate) env: Vec<(String, String)>,
    pub(crate) env_remove: Vec<String>,
}

/// 供 `pty_attach_codex_tui` 读取的 Codex 线程挂载快照
#[derive(Debug, Clone, Default)]
pub(crate) struct CodexAttachState {
    pub(crate) thread_id: Option<String>,
    pub(crate) has_rollout: bool,
    pub(crate) current_model: Option<String>,
    pub(crate) current_effort: Option<String>,
    pub(crate) current_permission: Option<String>,
}

/// Codex app-server 的一条消息（通知 / 服务端请求 / 对我们请求的响应）
#[derive(Default)]
pub(crate) struct CodexState {
    /// 加入的线程（TUI 的主线程；子 agent 的线程不跟）
    pub(super) thread: Option<String>,
    /// 已认定要跟的线程（thread/started 或已加载列表里认出）
    pub(super) joined: bool,
    /// thread/resume 成功、开始收这条线程的条目事件与审批请求。新线程在第一条消息前没有 rollout，
    /// 这时 resume 会报「no rollout found」——等线程转为 active 再订一次（resume 会重放挂着的审批）
    pub(super) subscribed: bool,
    /// 无头模式启动参数：收到 initialize 回包后取走并发出 thread/start 或 thread/resume
    pub(super) boot: Option<CodexHeadlessBoot>,
    /// 正在等待 boot_start / boot_resume 回包：期间忽略并发到达的 thread/started，防止覆盖 calls 表
    pub(super) boot_pending: bool,
    /// 当前线程是否已有落盘 rollout（resume 起步或发过首轮后置 true）；
    /// 为 false 时按需挂 TUI 不带 `resume <tid>`（避免 0 轮空白线程报 no rollout found）
    pub(super) has_rollout: bool,
    /// 0 轮空白线程按需挂起全新 TUI 后置 true：等 TUI 建出新主线程时切过去接管
    pub(super) awaiting_tui_takeover: bool,
    /// 线程当前生效的模型 / 思考档 / 权限档（启动或热切后同步，用于 NativeConfig 与按需挂 TUI 对齐）
    pub(super) current_model: Option<String>,
    pub(super) current_effort: Option<String>,
    pub(super) current_permission: Option<String>,
    /// 本线程是否已下发过 Codex `collaborationMode: plan`（切出「先出方案」时据此下发 `mode: default` 复位）
    pub(super) plan_mode_applied: bool,
    /// 口径 C（papers/ 预授权可写目录）：`thread/settings/update` 切回 workspaceWrite 时一并带上，不丢预授权
    pub(super) writable_roots: Vec<String>,
    /// 未答的服务端请求：字符串化 id → (原 id, 方法, 可选结构化决策映射)
    pub(super) pending: HashMap<String, CodexPendingApproval>,
    /// MCP 服务弹出来、还没答的表单（ask.rs）
    pub(super) asks: HashMap<String, ask::PendingAsk>,
    /// 我们发出的请求 id → 用途
    pub(super) calls: HashMap<i64, &'static str>,
    pub(super) next_id: i64,
    /// 推理条目里出过摘要的：它的原始推理增量不再拼进思考摘要（两路混在一起读不通）
    pub(super) summarized: std::collections::HashSet<String>,
    /// 正在跑的回合 id（turn/started 或我们发起的 turn/start 回包记、turn/completed 清）：原生模式从聊天层停止时要带
    pub(super) turn: Option<String>,
    /// 等回包的请求（原生模式经通道发消息 / 停止）：请求 id → 回包整条送到这里
    pub(super) waiters: HashMap<i64, std::sync::mpsc::Sender<Value>>,
    /// 私有 app-server 的本机监听口与能力令牌（供侧边提问复用同一常驻服务发起 ephemeral 只读分叉）
    pub(super) server_endpoint: Option<(u16, String)>,
    /// 子 Agent 各在自己的线程里，事件与审批发到同一条连接
    pub(super) children: child::Children,
    /// 子 Agent 改文件那一步的内容：审批请求里不带，从这里补
    pub(super) child_changes: HashMap<String, Value>,
    /// 技能与快速模式（native_commands.rs）
    pub(super) catalog: native_commands::CodexCatalog,
}

pub(super) fn codex_native_config(st: &CodexState) -> NativeConfigDto {
    NativeConfigDto {
        model: st.current_model.clone(),
        models: Vec::new(),
        can_set_model: true,
        effort: st.current_effort.clone(),
        effort_options: Vec::new(),
        can_set_effort: true,
    }
}

/// 无头 Codex 建线 / 接回请求：按启动参数里的权限档与模型组装 `thread/start` 或 `thread/resume`
pub(super) fn codex_boot_request(boot: &CodexHeadlessBoot) -> (&'static str, Value, &'static str) {
    let mut params = serde_json::Map::new();
    params.insert("cwd".into(), json!(boot.cwd));
    if let Some(m) = boot.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        params.insert("model".into(), json!(m));
    }
    match boot.permission_tier.as_deref().map(str::trim) {
        Some("discuss") => {
            params.insert("approvalPolicy".into(), json!("on-request"));
            params.insert("approvalsReviewer".into(), json!("user"));
            params.insert("sandbox".into(), json!("read-only"));
        }
        Some("ask") => {
            params.insert("approvalPolicy".into(), json!("on-request"));
            params.insert("approvalsReviewer".into(), json!("user"));
            params.insert("sandbox".into(), json!("workspace-write"));
        }
        Some("auto") => {
            params.insert("approvalPolicy".into(), json!("on-request"));
            params.insert("approvalsReviewer".into(), json!("auto_review"));
            params.insert("sandbox".into(), json!("workspace-write"));
        }
        Some("full") => {
            params.insert("approvalPolicy".into(), json!("never"));
            params.insert("approvalsReviewer".into(), json!("user"));
            params.insert("sandbox".into(), json!("danger-full-access"));
        }
        _ => {
            // 按本机设置：保留 Mesa 默认 workspace-write 沙箱（与 agent_specs sandbox_args 一致），
            // 不覆写 approvalPolicy / approvalsReviewer，交给用户自己的 config.toml
            params.insert("sandbox".into(), json!("workspace-write"));
        }
    }
    if let Some(sid) = boot
        .resume_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        params.insert("threadId".into(), json!(sid));
        if boot.fork {
            // 回包与 thread/start 同形，按新线程收
            params.insert("threadSource".into(), json!("user"));
            return ("thread/fork", Value::Object(params), "boot_start");
        }
        ("thread/resume", Value::Object(params), "boot_resume")
    } else {
        params.insert("threadSource".into(), json!("user"));
        ("thread/start", Value::Object(params), "boot_start")
    }
}

/// Codex `thread/settings/update` 的权限档补丁（不含 threadId）
pub(super) fn codex_permission_settings(tier: &str, writable_roots: &[String]) -> Result<Value, String> {
    let ws_policy = || {
        if writable_roots.is_empty() {
            json!({ "type": "workspaceWrite" })
        } else {
            json!({ "type": "workspaceWrite", "writableRoots": writable_roots })
        }
    };
    match tier.trim() {
        "discuss" => Ok(json!({
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandboxPolicy": { "type": "readOnly" },
        })),
        "ask" => Ok(json!({
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandboxPolicy": ws_policy(),
        })),
        "auto" => Ok(json!({
            "approvalPolicy": "on-request",
            "approvalsReviewer": "auto_review",
            "sandboxPolicy": ws_policy(),
        })),
        "full" => Ok(json!({
            "approvalPolicy": "never",
            "approvalsReviewer": "user",
            "sandboxPolicy": { "type": "dangerFullAccess" },
        })),
        other => Err(format!("Codex 不支持的权限档：{other}")),
    }
}

/// 为 Codex 组装 `collaborationMode`（`discuss` → `"plan"`，其他可写档 → `"default"`）。
/// Codex 协议要求 `settings.model` 非空字符串；模型尚未确定时返回 None，避免发非法载荷。
pub(super) fn codex_collaboration_mode(
    permission_tier: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Option<Value> {
    let mode = match permission_tier.map(str::trim) {
        Some("discuss") => "plan",
        Some("ask" | "auto" | "full") => "default",
        _ => return None,
    };
    let model = model.map(str::trim).filter(|s| !s.is_empty())?;
    let reasoning_effort = effort
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
        .map(|s| if s.eq_ignore_ascii_case("off") { "none" } else { s });
    Some(json!({
        "mode": mode,
        "settings": {
            "model": model,
            "reasoning_effort": reasoning_effort,
            "developer_instructions": Value::Null,
        }
    }))
}

/// 旧版 Codex app-server 不认识实验字段 `collaborationMode` 时用于自动降级重试（避免破坏基础权限/回合请求）
pub(super) fn codex_rejects_collaboration_mode(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("collaborationmode")
        || lower.contains("collaboration_mode")
        || lower.contains("unknown field")
        || lower.contains("invalid params")
        || lower.contains("experimental")
}

/// 为按需挂载的 Codex 远程 TUI 拼出最终命令行参数：
/// - `has_rollout == true` 且已有 `thread_id`：走 `resume <tid> --remote ...`，剔除远程 resume 拒收的权限/沙箱与旧模型参数，
///   保留更新检查关闭项与最新的思考档（若热切过）让 TUI 底栏一致；
/// - `has_rollout == false`（0 轮空白线程尚未落盘 rollout，直接 resume 会报 no rollout found）：
///   不带 `resume`，让 TUI 在同一个 app-server 上开出新主线程，并将当前已热切的模型 / 思考档 / 权限档对齐进去
pub(crate) fn codex_attach_args(
    cfg: &CodexLazyTuiConfig,
    thread_id: Option<&str>,
    has_rollout: bool,
    current_model: Option<&str>,
    current_effort: Option<&str>,
    current_permission: Option<&str>,
) -> Vec<String> {
    let mut out = Vec::new();
    let use_resume = has_rollout && thread_id.is_some_and(|s| !s.trim().is_empty());
    if use_resume {
        out.push("resume".into());
        out.push(thread_id.unwrap().trim().to_string());
    }
    out.push("--remote".into());
    out.push(format!("ws://127.0.0.1:{}", cfg.port));
    out.push("--remote-auth-token-env".into());
    out.push("CCODE_CODEX_TOKEN".into());

    let eff_set = current_effort.is_some();
    let eff = current_effort
        .map(str::trim)
        .filter(|e| !e.is_empty() && !e.eq_ignore_ascii_case("default"))
        .map(|e| if e.eq_ignore_ascii_case("off") { "none" } else { e });
    let model = current_model.map(str::trim).filter(|m| !m.is_empty());
    let perm = current_permission.map(str::trim).filter(|p| !p.is_empty());

    let is_effort_cfg = |v: &str| v.split('=').next().map(str::trim) == Some("model_reasoning_effort");
    let mut i = 0;
    while i < cfg.tui_base_args.len() {
        let a = cfg.tui_base_args[i].as_str();
        let next = cfg.tui_base_args.get(i + 1);
        match a {
            "resume" | "fork" if i == 0 => {
                i += if next.is_some() { 2 } else { 1 };
                continue;
            }
            "--remote" | "--remote-auth-token-env" => {
                i += if next.is_some() { 2 } else { 1 };
                continue;
            }
            "-s" | "--sandbox" | "-a" | "--ask-for-approval" if use_resume || perm.is_some() => {
                i += if next.is_some() { 2 } else { 1 };
                continue;
            }
            "--approve-for-me" | "--dangerously-bypass-approvals-and-sandbox"
                if use_resume || perm.is_some() =>
            {
                i += 1;
                continue;
            }
            "-m" | "--model" if use_resume || model.is_some() => {
                i += if next.is_some() { 2 } else { 1 };
                continue;
            }
            "-c" | "--config" if next.is_some_and(|v| is_effort_cfg(v)) && eff_set => {
                i += 2;
                continue;
            }
            _ => {
                out.push(cfg.tui_base_args[i].clone());
                i += 1;
            }
        }
    }

    if !use_resume {
        if let Some(m) = model {
            out.push("-m".into());
            out.push(m.to_string());
        }
        if let Some(p) = perm {
            match p {
                "discuss" => out.extend(["-s".into(), "read-only".into()]),
                "ask" => out.extend(["-s".into(), "workspace-write".into(), "-a".into(), "on-request".into()]),
                "auto" => out.extend(["-s".into(), "workspace-write".into(), "--approve-for-me".into()]),
                "full" => out.extend(["-a".into(), "never".into(), "-s".into(), "danger-full-access".into()]),
                _ => {}
            }
        }
    }
    if let Some(e) = eff {
        out.push("-c".into());
        out.push(format!("model_reasoning_effort=\"{e}\""));
    }
    out
}

pub(super) fn codex_extract_model(args: &[String]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if matches!(args[i].as_str(), "-m" | "--model") {
            if let Some(v) = args.get(i + 1).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                return Some(v.to_string());
            }
            i += 2;
            continue;
        }
        i += 1;
    }
    None
}

pub(super) fn codex_extract_effort(args: &[String]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if matches!(args[i].as_str(), "-c" | "--config") {
            if let Some(v) = args.get(i + 1) {
                if let Some((k, val)) = v.split_once('=') {
                    if k.trim() == "model_reasoning_effort" {
                        let clean = val.trim().trim_matches('"').trim_matches('\'').trim();
                        if !clean.is_empty() {
                            return Some(clean.to_string());
                        }
                    }
                }
            }
            i += 2;
            continue;
        }
        i += 1;
    }
    None
}

/// 剥掉 `split_codex_args` 自动插进 TUI 参数里的 `resume <id>` / `--remote ...` / `--remote-auth-token-env ...`
pub(super) fn strip_codex_remote_and_resume(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let next = args.get(i + 1);
        match a {
            "resume" | "fork" if i == 0 => {
                i += if next.is_some() { 2 } else { 1 };
            }
            "--remote" | "--remote-auth-token-env" => {
                i += if next.is_some() { 2 } else { 1 };
            }
            _ => {
                out.push(args[i].clone());
                i += 1;
            }
        }
    }
    out
}

impl CodexState {
    pub(super) fn call(&mut self, method: &str, params: Value, purpose: &'static str) -> Value {
        self.next_id += 1;
        self.calls.insert(self.next_id, purpose);
        json!({ "jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params })
    }
}

pub(super) fn rpc_id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

pub(super) use crate::util::clip_ellipsis as truncate_chars;

/// 把 Codex `execpolicy_amendment` 的 argv 剥掉外层 shell 包装（zsh -lc / pwsh -Command / cmd /c）给人看
pub(super) fn format_codex_execpolicy_prefix(tokens: &[String]) -> String {
    let raw = if tokens.len() >= 3 {
        // 不能依赖 std::path::Path::file_name：Unix 上不会按 `\` 切分 Windows 绝对路径
        let exe = tokens[0]
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(&tokens[0])
            .to_ascii_lowercase();
        let stem = exe.strip_suffix(".exe").unwrap_or(&exe);
        match stem {
            "sh" | "bash" | "zsh" | "dash" | "fish"
                if matches!(tokens[1].as_str(), "-c" | "-lc" | "-cl") =>
            {
                tokens[2..].join(" ")
            }
            "pwsh" | "powershell" => {
                let mut i = 1;
                let mut inner = None;
                while i + 1 < tokens.len() {
                    let arg = tokens[i].to_ascii_lowercase();
                    if matches!(arg.as_str(), "-command" | "-c") {
                        inner = Some(tokens[i + 1..].join(" "));
                        break;
                    }
                    if arg == "-executionpolicy" && i + 2 < tokens.len() {
                        i += 2;
                    } else if arg.starts_with('-') {
                        i += 1;
                    } else {
                        break;
                    }
                }
                inner.unwrap_or_else(|| join_command_tokens(tokens))
            }
            "cmd" => {
                let mut i = 1;
                let mut inner = None;
                while i + 1 < tokens.len() {
                    let arg = tokens[i].to_ascii_lowercase();
                    if arg == "/c" {
                        inner = Some(tokens[i + 1..].join(" "));
                        break;
                    }
                    if matches!(arg.as_str(), "/d" | "/s" | "/q") {
                        i += 1;
                    } else {
                        break;
                    }
                }
                inner.unwrap_or_else(|| join_command_tokens(tokens))
            }
            _ => join_command_tokens(tokens),
        }
    } else {
        join_command_tokens(tokens)
    };
    let clean = crate::sessions::redact_sensitive_text(raw.trim());
    clean.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn join_command_tokens(tokens: &[String]) -> String {
    tokens
        .iter()
        .map(|t| {
            if t.chars().any(char::is_whitespace) && !(t.starts_with('"') && t.ends_with('"')) {
                format!("\"{t}\"")
            } else {
                t.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) fn codex_network_detail(params: &Value, reason: Option<String>) -> Option<String> {
    let ctx = params.get("networkApprovalContext")?;
    let host = ctx.get("host").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
    let proto = ctx.get("protocol").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let target = if proto.is_empty() {
        host.to_string()
    } else {
        format!("{proto}://{host}")
    };
    match reason {
        Some(r) if !r.trim().is_empty() => {
            if r.contains(host) {
                Some(r)
            } else {
                Some(format!("{r}（访问 {target}）"))
            }
        }
        _ => Some(format!("访问 {target}")),
    }
}

/// 把 Codex `availableDecisions` 逐项映射成聊天层结构化按钮 + 后端精确回传表；
/// 遇到未知决策形态返回 None（前端保留旧兜底，不吞掉未知选项）
pub(super) fn codex_choices_from_decisions(
    decisions: &[Value],
    grant_root: Option<&str>,
) -> Option<(Vec<ApprovalChoiceDto>, Vec<(String, &'static str, bool, Value)>)> {
    if decisions.is_empty() {
        return None;
    }
    let has_decline = decisions.iter().any(|d| d.as_str() == Some("decline"));
    let has_cancel = decisions.iter().any(|d| d.as_str() == Some("cancel"));
    let has_both_deny = has_decline && has_cancel;

    let mut dtos = Vec::with_capacity(decisions.len());
    let mut entries = Vec::with_capacity(decisions.len());

    for (idx, d) in decisions.iter().enumerate() {
        let id = format!("codex:{idx}");
        if let Some(s) = d.as_str() {
            match s {
                "accept" => {
                    dtos.push(ApprovalChoiceDto {
                        id: id.clone(),
                        label: "允许".into(),
                        kind: "allow",
                        persistent: false,
                        title: Some("只允许这一次，下次同类操作还会问你".into()),
                        receipt: Some("已允许这一次，等它接着做".into()),
                        primary: true,
                    });
                    entries.push((id, "allow", false, d.clone()));
                }
                "acceptForSession" => {
                    let (label, title) = match grant_root.map(str::trim).filter(|g| !g.is_empty()) {
                        Some(root) => {
                            let safe_root = crate::sessions::redact_sensitive_text(root);
                            (
                                "本会话允许改此目录".into(),
                                format!("这段对话里允许修改 {safe_root} 下的文件；关掉这段对话后失效，不改 Codex 的规则文件"),
                            )
                        }
                        None => (
                            "本会话都允许".into(),
                            "这段对话里同类操作不再问你；关掉这段对话后失效，不改 Codex 的规则文件".into(),
                        ),
                    };
                    dtos.push(ApprovalChoiceDto {
                        id: id.clone(),
                        label,
                        kind: "allow_always",
                        persistent: false,
                        title: Some(title),
                        receipt: Some("已允许，这段对话里同类操作不再问".into()),
                        primary: false,
                    });
                    entries.push((id, "allow_always", false, d.clone()));
                }
                "decline" => {
                    dtos.push(ApprovalChoiceDto {
                        id: id.clone(),
                        label: if has_both_deny { "拒绝，让它换个办法" } else { "拒绝" }.into(),
                        kind: "deny",
                        persistent: false,
                        title: Some("不让它执行，这一轮不中断，它会换个办法接着做".into()),
                        receipt: Some("已拒绝，它会换个办法".into()),
                        primary: false,
                    });
                    entries.push((id, "deny", false, d.clone()));
                }
                "cancel" => {
                    dtos.push(ApprovalChoiceDto {
                        id: id.clone(),
                        label: if has_both_deny { "拒绝并停下这一轮" } else { "拒绝" }.into(),
                        kind: "deny",
                        persistent: false,
                        title: Some("不让它执行，并立即停下这一轮，你可以重新告诉它怎么做".into()),
                        receipt: Some("已拒绝并中断这一轮".into()),
                        primary: false,
                    });
                    entries.push((id, "deny", false, d.clone()));
                }
                _ => return None,
            }
            continue;
        }
        if let Some(obj) = d.as_object() {
            if let Some(amend) = obj
                .get("acceptWithExecpolicyAmendment")
                .and_then(|v| v.get("execpolicy_amendment"))
                .and_then(Value::as_array)
            {
                let tokens: Vec<String> = amend
                    .iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect();
                let full = format_codex_execpolicy_prefix(&tokens);
                if full.is_empty() {
                    return None;
                }
                let short = truncate_chars(&full, 44);
                dtos.push(ApprovalChoiceDto {
                    id: id.clone(),
                    label: format!("同类命令不再问：{short}"),
                    kind: "allow_always",
                    persistent: true,
                    title: Some(format!(
                        "允许这次，并把命令前缀规则 `{full}` 写入 Codex 本机规则；以后匹配该前缀的命令不再问你"
                    )),
                    receipt: Some("已允许，并记住这条命令前缀规则".into()),
                    primary: false,
                });
                entries.push((id, "allow_always", true, d.clone()));
                continue;
            }
            if let Some(net) = obj
                .get("applyNetworkPolicyAmendment")
                .and_then(|v| v.get("network_policy_amendment"))
                .and_then(Value::as_object)
            {
                let host = net.get("host").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
                let action = net.get("action").and_then(Value::as_str)?;
                let safe_host = crate::sessions::redact_sensitive_text(host);
                match action {
                    "allow" => {
                        dtos.push(ApprovalChoiceDto {
                            id: id.clone(),
                            label: format!("始终允许访问 {safe_host}"),
                            kind: "allow_always",
                            persistent: true,
                            title: Some(format!(
                                "允许这次，并将 {safe_host} 写入 Codex 网络允许规则；以后访问该域名不再问你"
                            )),
                            receipt: Some(format!("已允许，并记住允许访问 {safe_host}")),
                            primary: false,
                        });
                        entries.push((id, "allow_always", true, d.clone()));
                        continue;
                    }
                    "deny" => {
                        dtos.push(ApprovalChoiceDto {
                            id: id.clone(),
                            label: format!("始终禁止访问 {safe_host}"),
                            kind: "deny",
                            persistent: true,
                            title: Some(format!(
                                "拒绝这次，并将 {safe_host} 写入 Codex 网络禁止规则；以后访问该域名会自动拦截"
                            )),
                            receipt: Some(format!("已拒绝，并记住禁止访问 {safe_host}")),
                            primary: false,
                        });
                        entries.push((id, "deny", true, d.clone()));
                        continue;
                    }
                    _ => return None,
                }
            }
        }
        return None;
    }

    // 确认至少有允许项；避免异常空表误锁死原生卡
    if dtos.is_empty() {
        return None;
    }
    Some((dtos, entries))
}

pub(super) fn codex_command_approval_choices(
    params: &Value,
) -> (Vec<ApprovalChoiceDto>, Vec<(String, &'static str, bool, Value)>) {
    if let Some(arr) = params.get("availableDecisions").and_then(Value::as_array) {
        if !arr.is_empty() {
            return codex_choices_from_decisions(arr, None).unwrap_or_default();
        }
    }
    // 兼容未下发 availableDecisions 的旧版 Codex：从稳定协议字段合成完整选项
    let mut synthesized: Vec<Value> = vec![json!("accept")];
    if let Some(amend) = params
        .get("proposedExecpolicyAmendment")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    {
        synthesized.push(json!({
            "acceptWithExecpolicyAmendment": { "execpolicy_amendment": amend }
        }));
    }
    let mut net_denies = Vec::new();
    if let Some(nets) = params
        .get("proposedNetworkPolicyAmendments")
        .and_then(Value::as_array)
    {
        for item in nets {
            let Some(host) = item.get("host").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            match item.get("action").and_then(Value::as_str) {
                Some("allow") => synthesized.push(json!({
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": { "host": host, "action": "allow" }
                    }
                })),
                Some("deny") => net_denies.push(json!({
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": { "host": host, "action": "deny" }
                    }
                })),
                _ => {}
            }
        }
    }
    synthesized.push(json!("decline"));
    synthesized.extend(net_denies);
    codex_choices_from_decisions(&synthesized, None).unwrap_or_default()
}

pub(super) fn codex_file_change_approval_choices(
    params: &Value,
) -> (Vec<ApprovalChoiceDto>, Vec<(String, &'static str, bool, Value)>) {
    let grant_root = params.get("grantRoot").and_then(Value::as_str);
    if let Some(arr) = params.get("availableDecisions").and_then(Value::as_array) {
        if !arr.is_empty() {
            return codex_choices_from_decisions(arr, grant_root).unwrap_or_default();
        }
    }
    let defaults = [json!("accept"), json!("acceptForSession"), json!("decline")];
    codex_choices_from_decisions(&defaults, grant_root).unwrap_or_default()
}

pub(super) fn codex_resolve_decision(pending: &CodexPendingApproval, decision: &str) -> Result<Value, String> {
    if let Some((_, _, _, payload)) = pending.options.iter().find(|(id, _, _, _)| id == decision) {
        return Ok(payload.clone());
    }
    match decision {
        "allow" => Ok(pending
            .options
            .iter()
            .find(|(_, kind, _, _)| *kind == "allow")
            .map(|(_, _, _, v)| v.clone())
            .unwrap_or_else(|| json!("accept"))),
        "allow_always" => Ok(pending
            .options
            .iter()
            .find(|(_, kind, _, _)| *kind == "allow_always")
            .map(|(_, _, _, v)| v.clone())
            .unwrap_or_else(|| json!("acceptForSession"))),
        "deny" => Ok(pending
            .options
            .iter()
            .find(|(_, kind, persistent, v)| *kind == "deny" && !*persistent && v.as_str() == Some("decline"))
            .or_else(|| {
                pending
                    .options
                    .iter()
                    .find(|(_, kind, persistent, _)| *kind == "deny" && !*persistent)
            })
            .map(|(_, _, _, v)| v.clone())
            .unwrap_or_else(|| json!("decline"))),
        _ => Err(format!("不认识的选择: {decision}")),
    }
}

/// 「能不能用这个 MCP 工具」也走 `mcpServer/elicitation/request`（0.180.0 实测：`_meta.codex_approval_kind` = `mcp_tool_call`，
/// `_meta.persist` 列出能记多久），不是让人填表：按审批画。选项里存的是整个回包
pub(super) fn codex_mcp_tool_approval(
    params: &Value,
) -> Option<(String, Value, Vec<ApprovalChoiceDto>, Vec<(String, &'static str, bool, Value)>)> {
    let meta = params.get("_meta")?;
    if meta.get("codex_approval_kind").and_then(Value::as_str) != Some("mcp_tool_call") {
        return None;
    }
    let text = |v: Option<&Value>| v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    let server = text(params.get("serverName")).unwrap_or_default();
    let tool = text(meta.get("tool_name")).unwrap_or_default();
    let persist: Vec<&str> = match meta.get("persist") {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).collect(),
        Some(Value::String(s)) => vec![s.as_str()],
        _ => Vec::new(),
    };
    let accept = |keep: Option<&str>| json!({ "action": "accept", "content": {}, "_meta": keep.map(|k| json!({ "persist": k })) });
    let mut rows: Vec<(&'static str, bool, &str, Option<&str>, Value)> = vec![("allow", false, "允许", None, accept(None))];
    if persist.contains(&"session") {
        rows.push(("allow_always", false, "本会话都允许", Some("这段对话里再用这个工具不再问"), accept(Some("session"))));
    }
    if persist.contains(&"always") {
        rows.push(("allow_always", true, "以后都允许", Some("写进 Codex 自己的配置，以后的对话用这个工具也不再问"), accept(Some("always"))));
    }
    rows.push(("deny", false, "拒绝", None, json!({ "action": "decline" })));
    let mut choices = Vec::new();
    let mut options = Vec::new();
    for (i, (kind, persistent, label, title, body)) in rows.into_iter().enumerate() {
        let id = format!("codex:{i}");
        choices.push(ApprovalChoiceDto {
            id: id.clone(),
            label: label.into(),
            kind,
            persistent,
            title: title.map(String::from),
            primary: i == 0,
            ..Default::default()
        });
        options.push((id, kind, persistent, body));
    }
    let input = meta.get("tool_params").cloned().unwrap_or(Value::Null);
    Some((format!("mcp__{server}__{tool}"), input, choices, options))
}

/// `item/permissions/requestApproval`（要额外的联网 / 读写目录权限）：选项里存的是整个回包
pub(super) fn codex_permission_grant(params: &Value) -> (String, Vec<ApprovalChoiceDto>, Vec<(String, &'static str, bool, Value)>) {
    let asked = params.get("permissions").cloned().unwrap_or(Value::Null);
    // 回包的字段只能有值或不带，不能是 null
    let granted: serde_json::Map<String, Value> =
        asked.as_object().map(|m| m.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default();
    let mut lines: Vec<String> = Vec::new();
    lines.extend(params.get("reason").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from));
    if asked.pointer("/network/enabled").and_then(Value::as_bool) == Some(true) {
        lines.push("访问网络".into());
    }
    for (key, label) in [("write", "写入"), ("read", "读取")] {
        let old = asked.pointer(&format!("/fileSystem/{key}")).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        lines.extend(old.iter().filter_map(Value::as_str).map(|p| format!("{label} {p}")));
    }
    for e in asked.pointer("/fileSystem/entries").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
        let path = e.get("path").map(|p| p.as_str().map(String::from).unwrap_or_else(|| p.get("path").and_then(Value::as_str).map(String::from).unwrap_or_else(|| p.to_string())));
        let label = match e.get("access").and_then(Value::as_str) {
            Some("write") => "写入",
            Some("none") => continue,
            _ => "读取",
        };
        lines.extend(path.map(|p| format!("{label} {p}")));
    }
    lines.dedup();
    let rows = [
        ("allow", "这一轮允许", "只在这一轮里多给这些权限", json!({ "permissions": granted, "scope": "turn" })),
        ("allow_always", "本会话都允许", "这段对话里一直多给这些权限", json!({ "permissions": granted, "scope": "session" })),
        ("deny", "拒绝", "", json!({ "permissions": {}, "scope": "turn" })),
    ];
    let mut choices = Vec::new();
    let mut options = Vec::new();
    for (i, (kind, label, title, body)) in rows.into_iter().enumerate() {
        let id = format!("codex:{i}");
        choices.push(ApprovalChoiceDto {
            id: id.clone(),
            label: label.into(),
            kind,
            title: (!title.is_empty()).then(|| title.to_string()),
            primary: i == 0,
            ..Default::default()
        });
        options.push((id, kind, false, body));
    }
    (lines.join("\n"), choices, options)
}

/// 解析 Codex `item/tool/requestUserInput` 的题目表：要求至少有一道带非空 `id` 与 `question` 的题目，
/// 才能在聊天层渲染原生提问表单并按协议映射 `{ answers: { [id]: { answers: [...] } } }` 回传；否则返回 None 退回终端兜底。
pub(super) fn codex_request_user_input_questions(params: &Value) -> Option<(Value, Vec<(String, String)>)> {
    let arr = params.get("questions").and_then(Value::as_array)?;
    let mut normalized = Vec::new();
    let mut keys = Vec::new();
    for item in arr.iter().take(20) {
        let Some(obj) = item.as_object() else { continue };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let question = obj
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (Some(id), Some(question)) = (id, question) else { continue };

        let mut q = serde_json::Map::new();
        q.insert("id".into(), json!(id));
        q.insert("question".into(), json!(question));
        if let Some(h) = obj.get("header").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            q.insert("header".into(), json!(h));
        }
        if let Some(is_other) = obj.get("isOther").and_then(Value::as_bool) {
            q.insert("isOther".into(), json!(is_other));
        }
        if let Some(is_secret) = obj.get("isSecret").and_then(Value::as_bool) {
            q.insert("isSecret".into(), json!(is_secret));
        }
        let options: Vec<Value> = obj
            .get("options")
            .and_then(Value::as_array)
            .map(|opts| {
                opts.iter()
                    .take(20)
                    .filter_map(|o| {
                        if let Some(s) = o.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            return Some(json!({ "label": s }));
                        }
                        let label = o
                            .get("label")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())?;
                        let mut opt = serde_json::Map::new();
                        opt.insert("label".into(), json!(label));
                        if let Some(desc) = o
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            opt.insert("description".into(), json!(desc));
                        }
                        Some(Value::Object(opt))
                    })
                    .collect()
            })
            .unwrap_or_default();
        q.insert("options".into(), Value::Array(options));
        normalized.push(Value::Object(q));
        keys.push((id.to_string(), question.to_string()));
    }
    if keys.is_empty() {
        return None;
    }
    Some((Value::Array(normalized), keys))
}

/// 组装 Codex `item/tool/requestUserInput` 的 JSON-RPC 回包 `ToolRequestUserInputResponse`。
/// 用户取消/跳过（`decision == "deny"`）回 `{ "answers": {} }`，Codex 协议约定无答案时由模型按最佳判断继续推进。
pub(super) fn codex_request_user_input_result(
    pending: &CodexPendingApproval,
    decision: &str,
    answers: Option<&Value>,
) -> Value {
    if decision == "deny" {
        return json!({ "answers": {} });
    }
    let mut mapped = serde_json::Map::new();
    if let Some(obj) = answers.and_then(Value::as_object) {
        for (qid, qtext) in &pending.question_keys {
            let raw = obj.get(qid).or_else(|| obj.get(qtext));
            let vals: Vec<String> = match raw {
                Some(Value::String(s)) => {
                    let t = s.trim();
                    if t.is_empty() { Vec::new() } else { vec![t.to_string()] }
                }
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect(),
                _ => Vec::new(),
            };
            if !vals.is_empty() {
                mapped.insert(qid.clone(), json!({ "answers": vals }));
            }
        }
    }
    json!({ "answers": mapped })
}
