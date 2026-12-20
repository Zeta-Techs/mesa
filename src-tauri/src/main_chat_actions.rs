//! 科研项目主对话（`project-main:`）能力桥接：零污染 MCP 挂接、本地事实进度上下文与受控提议原生操作卡校验（T14a，验收 A31「询问进度」、A32）。
//!
//! 核心边界：
//! 1. 主对话工具集只含只读查询与 `propose_*` / `suggest_actions` 提议工具；写状态/写盘/发消息/花钱工具在 `assistant_mcp.rs` 双重拦截；项目助手（含手机端与诊断）默认 `assistant` 模式完全不变。
//! 2. 零污染临时挂接与回落：Claude Code 走临时 0600 `--mcp-config`（进程结束即删），Codex 走 `-c mcp_servers.mesa.*`，OpenCode 走进程内 `OPENCODE_CONFIG_CONTENT` 合入 `mcp.mesa`，ACP 原生 7 家走 `session/new|load|resume` 的 `mcpServers`；无临时参数的纯终端模式零改配置并回落到说明包精简摘要 + 手动入口提示。
//! 3. 伪造卡无效与 Rust 权威校验：仅受控通道写入（核验 `channel_token`）、带 Mesa 签发 `mca-` ID 并经 Rust 范围/白名单/目标/版本校验的记录才进入操作卡列表；模型正文中的卡片文本仅作普通文字渲染。
//! 4. 幂等与过期保护：幂等键 = `项目规范化键::动作::目标::r轮次::批准版本`；执行前由 Rust 重新核对当前项目目标与版本，过期判 `stale`（只读查看当前状态、不执行旧动作），重复点击返回既有结果，执行完成记一张 T11 回执。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use crate::main_chat_receipts::{self, MainChatReceiptDto, MainChatReceiptInputDto};
use crate::sessions;

const ACTION_STATE_REL: &str = ".ccode/local/main-chat-action-state.json";
const CONTEXT_CHAR_CAP: usize = 6000;
const MAX_ACTION_CARDS: usize = 100;
const MAX_EXECUTED_KEYS: usize = 256;

/// 十类受控动作白名单标准标识（对应规格 §07 第 2 条：查看、起草、更新任务书、导入、启动、回访、协作、提出返工、审阅、定时草案）。
pub(crate) const ALLOWED_MAIN_CHAT_ACTION_KINDS: &[&str] = &[
    "view", "draft", "update_task_book", "import", "start",
    "revisit", "collaborate", "propose_rework", "review", "schedule_draft",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MainChatCliMcpMode {
    ClaudeTempConfig, CodexConfigFlag, OpenCodeInlineEnv, AcpSessionMcp, ContextPackFallback,
}

impl MainChatCliMcpMode {
    pub fn has_mcp(self) -> bool { !matches!(self, Self::ContextPackFallback) }
}

pub fn classify_main_chat_cli_mcp(agent_id: &str, acp_native_active: bool) -> MainChatCliMcpMode {
    match agent_id.trim() {
        "claude-code" => MainChatCliMcpMode::ClaudeTempConfig,
        "codex" => MainChatCliMcpMode::CodexConfigFlag,
        "opencode" => MainChatCliMcpMode::OpenCodeInlineEnv,
        "kimi" | "agy" | "gemini" | "qwen" | "codebuddy" | "grok" | "cursor" if acp_native_active => MainChatCliMcpMode::AcpSessionMcp,
        _ => MainChatCliMcpMode::ContextPackFallback,
    }
}

#[derive(Debug, Clone)]
struct ChannelRegistration { token: String, proposals_path: PathBuf }

static MAIN_CHAT_CHANNELS: LazyLock<Mutex<HashMap<String, ChannelRegistration>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static ACTIVE_PTY_MCP_FILES: LazyLock<Mutex<HashMap<String, PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) struct MainChatMcpLease {
    temp_config_path: Option<PathBuf>,
    acp_mcp_servers: Option<Value>,
}

impl MainChatMcpLease {
    pub(crate) fn empty() -> Self {
        Self { temp_config_path: None, acp_mcp_servers: None }
    }

    pub(crate) fn take_acp_mcp_servers(&mut self) -> Option<Value> {
        self.acp_mcp_servers.take()
    }

    pub(crate) fn bind_to_pty(mut self, pty_id: &str) {
        if let Some(path) = self.temp_config_path.take() {
            if let Ok(mut map) = ACTIVE_PTY_MCP_FILES.lock() {
                if let Some(prev) = map.insert(pty_id.to_string(), path) {
                    let _ = fs::remove_file(prev);
                }
            }
        }
    }
}

impl Drop for MainChatMcpLease {
    fn drop(&mut self) {
        if let Some(path) = self.temp_config_path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

pub(crate) fn cleanup_mcp_lease_for_pty(pty_id: &str) {
    if let Some(path) = ACTIVE_PTY_MCP_FILES.lock().ok().and_then(|mut m| m.remove(pty_id)) {
        let _ = fs::remove_file(path);
    }
}

fn ensure_project_channel(project_root: &Path) -> Result<ChannelRegistration, String> {
    let clean_root = crate::paths::strip_verbatim(project_root.to_path_buf()).to_string_lossy().into_owned();
    let key = crate::paths::path_key(&clean_root);
    if key.is_empty() {
        return Err("项目路径无效".into());
    }
    let mut map = MAIN_CHAT_CHANNELS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(existing) = map.get(&key) {
        if existing.proposals_path.exists() {
            return Ok(existing.clone());
        }
    }
    let dir = std::env::temp_dir().join("mesa-main-chat-channels");
    fs::create_dir_all(&dir).map_err(|e| format!("创建主对话提议临时目录失败：{e}"))?;
    let cid = uuid::Uuid::new_v4().simple().to_string();
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let proposals_path = dir.join(format!("proposals-{cid}.json"));
    crate::storage::atomic_write(&proposals_path, b"[]", true)?;
    let reg = ChannelRegistration { token, proposals_path };
    map.insert(key, reg.clone());
    Ok(reg)
}

fn is_research_main_chat_spawn(cwd: &str, reuse_key: Option<&str>) -> Option<PathBuf> {
    let key_path = reuse_key?.trim().strip_prefix("project-main:")?.trim();
    if key_path.is_empty() {
        return None;
    }
    let expanded = sessions::expand_tilde(cwd.trim());
    if !crate::paths::same_path(&expanded, key_path) {
        return None;
    }
    let root = PathBuf::from(&expanded);
    if !root.is_dir() {
        return None;
    }
    if let Ok(conn) = crate::workspaces::db() {
        if let Ok(list) = crate::projects::list_projects_in(&conn) {
            if let Some(proj) = list.into_iter().find(|p| crate::paths::same_path(&p.path, &expanded)) {
                let m = proj.work_mode.trim();
                return (!matches!(m, "coding" | "office")).then_some(root);
            }
        }
    }
    let cfg = crate::projects::read_config_at(&root).config;
    if matches!(cfg.work_mode.trim(), "coding" | "office") {
        return None;
    }
    root.join(".ccode").is_dir().then_some(root)
}

fn build_helper_mcp_args(project_root: &Path, proposals_path: &Path, token: &str, origin_conv: Option<&str>) -> Vec<String> {
    let clean = |p: &Path| crate::paths::strip_verbatim(p.to_path_buf()).to_string_lossy().into_owned();
    let mut args = vec![
        "assistant-mcp".into(), "--mode".into(), "main-chat".into(),
        "--project".into(), clean(project_root),
        "--proposals".into(), clean(proposals_path),
        "--channel-token".into(), token.to_string(),
    ];
    if let Some(conv) = origin_conv.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--origin-conversation".into());
        args.push(conv.to_string());
    }
    args
}

pub(crate) fn merge_opencode_inline_mcp(
    env: &mut Vec<(String, String)>,
    helper_path: &Path,
    mcp_args: &[String],
) -> bool {
    let helper_str = crate::paths::strip_verbatim(helper_path.to_path_buf()).to_string_lossy().into_owned();
    let mut cmd_arr = Vec::with_capacity(1 + mcp_args.len());
    cmd_arr.push(Value::String(helper_str));
    cmd_arr.extend(mcp_args.iter().cloned().map(Value::String));

    let idx = env.iter().rposition(|(k, _)| k == "OPENCODE_CONFIG_CONTENT");
    let mut obj = idx
        .and_then(|i| serde_json::from_str::<Value>(&env[i].1).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut mcp_map = obj.remove("mcp").and_then(|v| v.as_object().cloned()).unwrap_or_default();
    mcp_map.insert("mesa".into(), json!({ "type": "local", "command": cmd_arr }));
    obj.insert("mcp".into(), Value::Object(mcp_map));
    let Ok(serialized) = serde_json::to_string(&Value::Object(obj)) else {
        return false;
    };
    match idx {
        Some(i) => env[i].1 = serialized,
        None => env.push(("OPENCODE_CONFIG_CONTENT".into(), serialized)),
    }
    true
}

pub(crate) fn inject_for_pty_spawn(
    agent_id: &str, cwd: &str, reuse_key: Option<&str>, acp_native_active: bool,
    origin_conv: Option<&str>, command_args: &mut Vec<String>, plan_env: &mut Vec<(String, String)>,
) -> MainChatMcpLease {
    let Some(project_root) = is_research_main_chat_spawn(cwd, reuse_key) else {
        return MainChatMcpLease::empty();
    };
    let mode = if matches!(agent_id.trim(), "codex" | "opencode") {
        let (bin, ver) = crate::agent_instructions::detect_agent_fast(agent_id);
        let (m, ok) = crate::agent_instructions::capability::cli_version_supports_main_chat_mcp(
            agent_id,
            bin.is_some(),
            ver.as_deref(),
            acp_native_active,
        );
        if ok { m } else { MainChatCliMcpMode::ContextPackFallback }
    } else {
        classify_main_chat_cli_mcp(agent_id, acp_native_active)
    };
    if !mode.has_mcp() {
        return MainChatMcpLease::empty();
    }
    let Some(helper) = crate::image_gen::find_bundled_helper("assistant-mcp") else {
        return MainChatMcpLease::empty();
    };
    let Ok(reg) = ensure_project_channel(&project_root) else {
        return MainChatMcpLease::empty();
    };
    let mcp_args = build_helper_mcp_args(&project_root, &reg.proposals_path, &reg.token, origin_conv);
    let clean_helper = crate::paths::strip_verbatim(helper.clone()).to_string_lossy().into_owned();

    match mode {
        MainChatCliMcpMode::ClaudeTempConfig => {
            let path = std::env::temp_dir().join(format!("mesa-main-chat-mcp-{}.json", uuid::Uuid::new_v4()));
            let cfg = json!({
                "mcpServers": { "mesa": { "type": "stdio", "command": clean_helper, "args": mcp_args } }
            });
            if let Ok(bytes) = serde_json::to_vec(&cfg) {
                if crate::storage::atomic_write(&path, &bytes, true).is_ok() {
                    command_args.push("--mcp-config".into());
                    command_args.push(path.to_string_lossy().into_owned());
                    return MainChatMcpLease { temp_config_path: Some(path), acp_mcp_servers: None };
                }
            }
            MainChatMcpLease::empty()
        }
        MainChatCliMcpMode::CodexConfigFlag => {
            if let (Ok(cmd_toml), Ok(args_toml)) = (serde_json::to_string(&clean_helper), serde_json::to_string(&mcp_args)) {
                command_args.extend([
                    "-c".into(),
                    format!("mcp_servers.mesa.command={cmd_toml}"),
                    "-c".into(),
                    format!("mcp_servers.mesa.args={args_toml}"),
                ]);
            }
            MainChatMcpLease::empty()
        }
        MainChatCliMcpMode::OpenCodeInlineEnv => {
            let _ = merge_opencode_inline_mcp(plan_env, &helper, &mcp_args);
            MainChatMcpLease::empty()
        }
        MainChatCliMcpMode::AcpSessionMcp => MainChatMcpLease {
            temp_config_path: None,
            acp_mcp_servers: Some(json!([{ "name": "mesa", "command": clean_helper, "args": mcp_args, "env": [] }])),
        },
        MainChatCliMcpMode::ContextPackFallback => MainChatMcpLease::empty(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawMainChatProposal {
    pub proposal_id: String,
    #[serde(default)] pub channel_token: String,
    pub raw_kind: String,
    pub project_ref: String,
    #[serde(default)] pub target_ref: Option<String>,
    #[serde(default)] pub step_number: Option<u32>,
    #[serde(default)] pub source_revision: Option<String>,
    #[serde(default)] pub round: Option<u32>,
    pub title: String,
    pub proposed_changes: String,
    #[serde(default)] pub payload: Option<Value>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MainChatActionCardDto {
    pub card_id: String,
    pub raw_kind: String,
    pub kind: String,
    pub kind_label: String,
    pub project_ref: String,
    #[serde(default)] pub target_ref: Option<String>,
    #[serde(default)] pub target_step_index: Option<u32>,
    #[serde(default)] pub target_step_name: Option<String>,
    #[serde(default)] pub target_workspace_name: Option<String>,
    #[serde(default)] pub source_revision: Option<String>,
    #[serde(default)] pub current_revision: Option<String>,
    pub title: String,
    pub proposed_changes: String,
    pub scope_summary: String,
    pub requires_confirmation: bool,
    pub validation_status: String,
    #[serde(default)] pub rejection_guidance: Option<String>,
    pub round: u32,
    pub idempotency_key: String,
    pub execution_state: String,
    #[serde(default)] pub executed_result: Option<String>,
    #[serde(default)] pub payload: Option<Value>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrepareActionExecutionDto {
    pub status: String,
    pub card: MainChatActionCardDto,
    #[serde(default)] pub message: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedActionStateFile {
    #[serde(default)] proposals: Vec<RawMainChatProposal>,
    #[serde(default)] ingested_ids: Vec<String>,
    #[serde(default)] card_states: HashMap<String, CardExecutionRecord>,
    #[serde(default)] executed_by_idempotency: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CardExecutionRecord {
    state: String,
    #[serde(default)] result: Option<String>,
    updated_at: String,
}

pub fn normalize_whitelisted_action_kind(raw: &str) -> Option<&'static str> {
    let mapped = match raw.trim().to_ascii_lowercase().as_str() {
        "view" | "inspect" | "step" | "checklist" | "open_file" | "files" => "view",
        "draft" | "discuss" | "seed_task_draft" | "propose_memory" | "memory" => "draft",
        "update_task_book" | "task_md" | "update_task_draft" | "propose_task_book" => "update_task_book",
        "import" | "zotero_import" | "local_import" => "import",
        "start" | "kickoff" | "start_step" | "propose_work_order" | "work_order" => "start",
        "revisit" | "resume" | "continue_step" => "revisit",
        "collaborate" | "consult" | "collab_desk" | "propose_expert" => "collaborate",
        "propose_rework" | "rework" | "send_back" => "propose_rework",
        "review" | "open_review" | "signoff" => "review",
        "schedule_draft" | "schedule" | "lit_watch_draft" => "schedule_draft",
        _ => return None,
    };
    ALLOWED_MAIN_CHAT_ACTION_KINDS.iter().copied().find(|k| *k == mapped)
}

pub fn action_kind_label(kind: &str) -> &'static str {
    match kind {
        "view" => "查看",
        "draft" => "起草",
        "update_task_book" => "更新任务书",
        "import" => "导入",
        "start" => "启动",
        "revisit" => "回访",
        "collaborate" => "协作",
        "propose_rework" => "提出返工",
        "review" => "审阅",
        "schedule_draft" => "定时草案",
        _ => "不代办的操作",
    }
}

pub fn action_requires_confirmation(kind: &str, raw_kind: &str, payload: Option<&Value>) -> bool {
    match kind {
        "view" | "review" => false,
        "draft" => {
            matches!(raw_kind.trim().to_ascii_lowercase().as_str(), "propose_memory" | "memory")
                || payload.and_then(|p| p.get("subKind")).and_then(Value::as_str) == Some("memory")
        }
        "revisit" => payload
            .and_then(|p| p.get("instruction"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty()),
        _ => true,
    }
}

pub fn build_action_idempotency_key(
    project_root: &str,
    kind: &str,
    canonical_target: &str,
    round: u32,
    approved_revision: &str,
) -> String {
    let proj_key = crate::paths::path_key(project_root);
    let tgt = if canonical_target.trim().is_empty() { "project" } else { canonical_target.trim() };
    let rev = if approved_revision.trim().is_empty() { "unversioned" } else { approved_revision.trim() };
    format!("{proj_key}::{kind}::{tgt}::r{}::{rev}", round.max(1))
}

fn short_rev(rev: Option<&str>) -> String {
    match rev.map(str::trim).filter(|s| !s.is_empty()) {
        Some("empty") => "空稿".into(),
        Some(r) if r.len() > 8 => r.chars().take(8).collect(),
        Some(r) => r.to_string(),
        None => "当前版".into(),
    }
}

fn sanitize_and_check_rel_path(root: &Path, raw_target: &str) -> Result<String, &'static str> {
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return Err("empty");
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        if !crate::paths::path_within(trimmed, &root.to_string_lossy()) {
            return Err("out_of_scope");
        }
        let rel = candidate.strip_prefix(root).map_err(|_| "out_of_scope")?.to_string_lossy().replace('\\', "/");
        return sanitize_and_check_rel_path(root, &rel);
    }
    let mut parts = Vec::new();
    for comp in candidate.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if !s.is_empty() {
                    parts.push(s.into_owned());
                }
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return Err("out_of_scope"),
        }
    }
    if parts.is_empty() {
        return Err("empty");
    }
    let rel = parts.join("/");
    let joined = root.join(&rel);
    if joined.exists() {
        let canon_root = crate::paths::canonicalize_plain(root).map_err(|_| "out_of_scope")?;
        let canon_target = crate::paths::canonicalize_plain(&joined).map_err(|_| "out_of_scope")?;
        if !crate::paths::path_within_path(&canon_target, &canon_root) {
            return Err("out_of_scope");
        }
    }
    Ok(rel)
}

fn resolve_project_step(
    steps: &[crate::projects::StepDto],
    step_number: Option<u32>,
    target_ref: Option<&str>,
) -> Option<(u32, crate::projects::StepDto)> {
    if let Some(n) = step_number.filter(|n| *n >= 1 && (*n as usize) <= steps.len()) {
        return Some((n, steps[(n - 1) as usize].clone()));
    }
    let q = target_ref?.trim();
    if q.is_empty() {
        return None;
    }
    if let Ok(n) = q.parse::<u32>() {
        if n >= 1 && (n as usize) <= steps.len() {
            return Some((n, steps[(n - 1) as usize].clone()));
        }
    }
    let q_lower = q.to_lowercase();
    for (idx, step) in steps.iter().enumerate() {
        let short = crate::project_group::short_step_name(&step.name);
        if step.name.eq_ignore_ascii_case(q)
            || step.workspace_name.eq_ignore_ascii_case(q)
            || short.eq_ignore_ascii_case(q)
            || step.name.to_lowercase().contains(&q_lower)
        {
            return Some(((idx + 1) as u32, step.clone()));
        }
    }
    None
}

fn file_fingerprint(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return Some("dir".into());
    }
    if meta.len() <= 512 * 1024 {
        return fs::read(path).ok().map(|b| format!("{:x}", Sha256::digest(&b)));
    }
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    Some(format!("size:{}:mtime:{mtime}", meta.len()))
}

pub(crate) fn compute_current_target_revision(
    root: &Path,
    kind: &str,
    step: Option<&crate::projects::StepDto>,
    rel_file: Option<&str>,
    raw_kind: &str,
) -> String {
    if kind == "draft" && matches!(raw_kind.trim().to_ascii_lowercase().as_str(), "propose_memory" | "memory") {
        return crate::project_memory::read_at(root).map(|d| d.revision).unwrap_or_else(|_| "empty".into());
    }
    if kind == "review" {
        if let Some(st) = step {
            if let Ok(ws_list) = crate::workspaces::list_workspaces_sync() {
                if let Some(ws) = ws_list.into_iter().find(|w| {
                    crate::paths::same_path(&w.repo_path, &root.to_string_lossy())
                        && w.name == st.workspace_name
                        && w.status == "active"
                        && w.merged_at.is_none()
                }) {
                    if let Some(h) = crate::workspaces::run_git_raw(Path::new(&ws.worktree_path), &["rev-parse", "HEAD"])
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        return h;
                    }
                    return format!("ws:{}", ws.id);
                }
            }
        }
    }
    if let Some(st) = step {
        if let Ok(draft) = crate::task_drafts::read_task_draft_at(root, &st.name) {
            return draft.revision.unwrap_or_else(|| "empty".into());
        }
    }
    if let Some(rel) = rel_file {
        if let Some(fp) = file_fingerprint(&root.join(rel)) {
            return fp;
        }
    }
    crate::projects::read_config_at(root).version
}

fn redact_value(val: &Value) -> Value {
    match val {
        Value::String(s) => Value::String(sessions::redact_sensitive_text(s)),
        Value::Array(arr) => Value::Array(arr.iter().map(redact_value).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), redact_value(v))).collect()),
        other => other.clone(),
    }
}

fn manual_guidance_for_rejected(raw_kind: &str, reason: &str) -> String {
    let l = raw_kind.trim().to_ascii_lowercase();
    let where_hint = if ["delete", "remove", "write", "overwrite", "file"].iter().any(|k| l.contains(k)) {
        "右侧「文件」栏或项目文件夹"
    } else if ["cmd", "exec", "shell", "bash", "git"].iter().any(|k| l.contains(k)) {
        "终端模式"
    } else if l.contains("setting") {
        "项目设置"
    } else {
        "右侧面板或对应手动入口"
    };
    format!("{reason}这个操作 Mesa 不代办，请你自己在{where_hint}中处理。")
}

#[allow(clippy::too_many_arguments)]
fn make_rejected_card(
    card_id: String, raw_kind: String, kind: String, kind_label: String,
    project_ref: String, target_ref: Option<String>, step_info: Option<(u32, &crate::projects::StepDto)>,
    source_revision: Option<String>, title: String, proposed_changes: String,
    scope_summary: String, requires_confirmation: bool, validation_status: &str, guidance: String,
    round: u32, idempotency_key: String, execution_state: String, executed_result: Option<String>,
    payload: Option<Value>, created_at: String,
) -> MainChatActionCardDto {
    MainChatActionCardDto {
        card_id, raw_kind, kind, kind_label, project_ref, target_ref,
        target_step_index: step_info.map(|(n, _)| n),
        target_step_name: step_info.map(|(_, s)| s.name.clone()),
        target_workspace_name: step_info.map(|(_, s)| s.workspace_name.clone()),
        source_revision, current_revision: None, title, proposed_changes, scope_summary,
        requires_confirmation, validation_status: validation_status.to_string(),
        rejection_guidance: Some(guidance), round, idempotency_key,
        execution_state, executed_result, payload, created_at,
    }
}

fn validate_main_chat_proposal_at(
    root: &Path,
    raw: &RawMainChatProposal,
    state_file: &PersistedActionStateFile,
) -> MainChatActionCardDto {
    let root_str = crate::paths::strip_verbatim(root.to_path_buf()).to_string_lossy().into_owned();
    let card_id = format!("mca-{}", raw.proposal_id.trim());
    let round = raw.round.unwrap_or(1).max(1);
    let title = sessions::redact_sensitive_text(raw.title.trim());
    let proposed_changes = sessions::redact_sensitive_text(raw.proposed_changes.trim());
    let payload = raw.payload.as_ref().map(redact_value);
    let raw_kind = sessions::redact_sensitive_text(raw.raw_kind.trim());
    let raw_target = raw.target_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(sessions::redact_sensitive_text);

    let saved = state_file.card_states.get(&card_id);
    let base_exec_state = saved.map(|s| s.state.clone()).unwrap_or_else(|| "pending".into());
    let mut exec_result = saved.and_then(|s| s.result.clone());

    if !raw.project_ref.trim().is_empty() && !crate::paths::same_path(&raw.project_ref, &root_str) {
        let idem = build_action_idempotency_key(&root_str, &raw_kind, "out-of-project", round, "rejected");
        return make_rejected_card(
            card_id, raw_kind.clone(), raw_kind, "越出当前项目".into(), root_str, raw_target, None,
            raw.source_revision.clone(), if title.is_empty() { "跨项目操作请求已拦截".into() } else { title },
            proposed_changes, "作用范围不在当前项目内".into(), true, "rejected_out_of_scope",
            "提议指向了其他项目或未授权目录。这个操作 Mesa 不代办，请你自己在目标项目主对话或右侧「文件」栏中处理。".into(),
            round, idem, base_exec_state, exec_result, payload, raw.created_at.clone(),
        );
    }

    let Some(kind) = normalize_whitelisted_action_kind(&raw.raw_kind) else {
        let idem = build_action_idempotency_key(&root_str, &raw_kind, raw_target.as_deref().unwrap_or("project"), round, "rejected");
        let scope = raw_target.as_ref().map(|t| format!("请求对象：{t}（动作：{raw_kind}）")).unwrap_or_else(|| format!("请求动作：{raw_kind}"));
        let fallback_title = if title.is_empty() { format!("未授权动作「{raw_kind}」") } else { title };
        let guidance = manual_guidance_for_rejected(&raw_kind, "删除或改写研究成果、执行任意命令及白名单外操作均不受支持。");
        return make_rejected_card(
            card_id, raw_kind.clone(), raw_kind, action_kind_label("rejected").into(), root_str, raw_target, None,
            raw.source_revision.clone(), fallback_title, proposed_changes, scope, true, "rejected_not_whitelisted",
            guidance, round, idem, base_exec_state, exec_result, payload, raw.created_at.clone(),
        );
    };

    let cfg_read = crate::projects::read_config_at(root);
    let resolved_step = resolve_project_step(&cfg_read.config.steps, raw.step_number, raw.target_ref.as_deref());
    let looks_like_path = raw.target_ref.as_deref().is_some_and(|t| {
        resolved_step.is_none()
            && (t.contains('/') || t.contains('\\') || t.contains("..") || Path::new(t).is_absolute()
                || [".md", ".json", ".bib", ".pdf", ".toml"].iter().any(|ext| t.ends_with(ext)))
    });

    let mut checked_rel_path: Option<String> = None;
    if let Some(t) = raw.target_ref.as_deref() {
        if t.contains("..") || Path::new(t).is_absolute() || looks_like_path {
            match sanitize_and_check_rel_path(root, t) {
                Ok(rel) => checked_rel_path = Some(rel),
                Err("out_of_scope") => {
                    let idem = build_action_idempotency_key(&root_str, kind, "out-of-scope", round, "rejected");
                    return make_rejected_card(
                        card_id, raw_kind, kind.into(), action_kind_label(kind).into(), root_str, raw_target, None,
                        raw.source_revision.clone(), title, proposed_changes, "目标路径超出当前项目目录".into(),
                        true, "rejected_out_of_scope",
                        "目标路径越出了当前项目目录边界。这个操作 Mesa 不代办，请你自己在项目内右侧「文件」栏核对。".into(),
                        round, idem, base_exec_state, exec_result, payload, raw.created_at.clone(),
                    );
                }
                Err(_) => {}
            }
        }
    }

    if kind == "update_task_book" {
        if let Some(ref rel) = checked_rel_path {
            if !rel.starts_with(".ccode/drafts/") && rel != "TASK.md" {
                let idem = build_action_idempotency_key(&root_str, kind, rel, round, "rejected");
                return make_rejected_card(
                    card_id, raw_kind, kind.into(), action_kind_label("rejected").into(), root_str, Some(rel.clone()), None,
                    raw.source_revision.clone(), title, proposed_changes, format!("受保护或非任务书路径：{rel}"),
                    true, "rejected_not_whitelisted",
                    "更新任务书只能作用于步骤任务书草稿，不能直接改写研究成果或项目其他文件。这个操作 Mesa 不代办，请你自己在右侧「文件」栏中处理。".into(),
                    round, idem, base_exec_state, exec_result, payload, raw.created_at.clone(),
                );
            }
        }
    }

    if matches!(kind, "start" | "update_task_book" | "revisit" | "propose_rework" | "review") && resolved_step.is_none() {
        let missing = raw_target.clone().or_else(|| raw.step_number.map(|n| format!("第 {n} 步"))).unwrap_or_else(|| "未指定步骤".into());
        let idem = build_action_idempotency_key(&root_str, kind, &missing, round, "missing");
        return make_rejected_card(
            card_id, raw_kind, kind.into(), action_kind_label(kind).into(), root_str, raw_target, None,
            raw.source_revision.clone(), title, proposed_changes, format!("目标不存在：{missing}"),
            true, "rejected_missing_target",
            format!("当前项目流程中未找到目标步骤「{missing}」，请你自己在右侧「任务书 / 清单」中核对当前步骤。"),
            round, idem, base_exec_state, exec_result, payload, raw.created_at.clone(),
        );
    }

    if kind == "view" {
        if let Some(ref rel) = checked_rel_path {
            if !root.join(rel).exists() {
                let idem = build_action_idempotency_key(&root_str, kind, rel, round, "missing");
                return make_rejected_card(
                    card_id, raw_kind, kind.into(), action_kind_label(kind).into(), root_str, Some(rel.clone()), None,
                    raw.source_revision.clone(), title, proposed_changes, format!("文件不存在：{rel}"),
                    false, "rejected_missing_target",
                    format!("项目目录中未找到「{rel}」，请你自己在右侧「文件」栏核对路径。"),
                    round, idem, base_exec_state, exec_result, payload, raw.created_at.clone(),
                );
            }
        }
    }

    if kind == "review" {
        if let Some((idx, ref st)) = resolved_step {
            let has_ws = crate::workspaces::list_workspaces_sync().unwrap_or_default().into_iter().any(|w| {
                crate::paths::same_path(&w.repo_path, &root_str)
                    && w.name == st.workspace_name
                    && w.status == "active"
                    && w.merged_at.is_none()
            });
            if !has_ws {
                let idem = build_action_idempotency_key(&root_str, kind, &st.workspace_name, round, "no-ws");
                let step_name = st.name.clone();
                return make_rejected_card(
                    card_id, raw_kind, kind.into(), action_kind_label(kind).into(), root_str, Some(step_name.clone()),
                    Some((idx, st)), raw.source_revision.clone(), title, proposed_changes,
                    format!("第 {idx} 步「{step_name}」尚无待审工作区候选"), false, "rejected_missing_target",
                    format!("「{step_name}」当前没有活跃待审的工作区候选，请先在清单核对进展。"),
                    round, idem, base_exec_state, exec_result, payload, raw.created_at.clone(),
                );
            }
        }
    }

    let current_rev = compute_current_target_revision(
        root, kind, resolved_step.as_ref().map(|(_, s)| s), checked_rel_path.as_deref(), &raw.raw_kind,
    );
    let source_rev_clean = raw.source_revision.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    let is_stale = source_rev_clean.as_deref().is_some_and(|src| src != current_rev);

    let canonical_target = if let Some((_, ref st)) = resolved_step {
        st.workspace_name.clone()
    } else if let Some(ref rel) = checked_rel_path {
        rel.clone()
    } else if let Some(ref t) = raw_target {
        t.clone()
    } else {
        let digest = format!("{:x}", Sha256::digest(proposed_changes.as_bytes()));
        format!("project:{}", &digest[..8])
    };

    let approved_rev = source_rev_clean.clone().unwrap_or_else(|| current_rev.clone());
    let idem = build_action_idempotency_key(&root_str, kind, &canonical_target, round, &approved_rev);

    let mut final_exec_state = base_exec_state;
    if final_exec_state == "pending" {
        if let Some(prev_res) = state_file.executed_by_idempotency.get(&idem) {
            final_exec_state = "executed".into();
            exec_result = Some(prev_res.clone());
        }
    }

    let requires_confirmation = action_requires_confirmation(kind, &raw.raw_kind, payload.as_ref());
    let rev_badge = short_rev(source_rev_clean.as_deref().or(Some(&current_rev)));
    let scope_summary = if let Some((idx, ref st)) = resolved_step {
        format!("动作：{} · 目标：第 {idx} 步「{}」（{}） · 版本：{rev_badge}", action_kind_label(kind), st.name, st.workspace_name)
    } else if let Some(ref rel) = checked_rel_path {
        format!("动作：{} · 文件：{rel} · 版本：{rev_badge}", action_kind_label(kind))
    } else {
        format!("动作：{} · 范围：当前项目 · 版本：{rev_badge}", action_kind_label(kind))
    };

    let (validation_status, rejection_guidance) = if final_exec_state == "executed" {
        ("valid".into(), None)
    } else if is_stale {
        (
            "stale".into(),
            Some(format!(
                "目标版本已从 {} 变为 {}，原提议已过期；仅可打开查看当前最新状态，旧动作不会执行。",
                short_rev(source_rev_clean.as_deref()),
                short_rev(Some(&current_rev))
            )),
        )
    } else {
        ("valid".into(), None)
    };

    MainChatActionCardDto {
        card_id,
        raw_kind,
        kind: kind.into(),
        kind_label: action_kind_label(kind).into(),
        project_ref: root_str,
        target_ref: raw_target.or_else(|| resolved_step.as_ref().map(|(_, s)| s.name.clone())),
        target_step_index: resolved_step.as_ref().map(|(n, _)| *n),
        target_step_name: resolved_step.as_ref().map(|(_, s)| s.name.clone()),
        target_workspace_name: resolved_step.as_ref().map(|(_, s)| s.workspace_name.clone()),
        source_revision: source_rev_clean,
        current_revision: Some(current_rev),
        title: if title.is_empty() { format!("{}：{canonical_target}", action_kind_label(kind)) } else { title },
        proposed_changes,
        scope_summary,
        requires_confirmation,
        validation_status,
        rejection_guidance,
        round,
        idempotency_key: idem,
        execution_state: final_exec_state,
        executed_result: exec_result,
        payload,
        created_at: raw.created_at.clone(),
    }
}

pub(crate) fn append_proposal_to_channel_file(
    proposals_path: &Path,
    channel_token: Option<&str>,
    mut raw: RawMainChatProposal,
) -> Result<(), String> {
    if raw.proposal_id.trim().is_empty() {
        raw.proposal_id = uuid::Uuid::new_v4().simple().to_string();
    }
    if let Some(tok) = channel_token {
        raw.channel_token = tok.to_string();
    }
    if raw.created_at.trim().is_empty() {
        raw.created_at = sessions::now_iso();
    }
    if raw.source_revision.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none() {
        let root = Path::new(raw.project_ref.trim());
        if root.is_dir() {
            if let Some(kind) = normalize_whitelisted_action_kind(&raw.raw_kind) {
                let cfg = crate::projects::read_config_at(root).config;
                let step = resolve_project_step(&cfg.steps, raw.step_number, raw.target_ref.as_deref());
                let rel = raw.target_ref.as_deref().and_then(|t| sanitize_and_check_rel_path(root, t).ok());
                raw.source_revision = Some(compute_current_target_revision(
                    root, kind, step.as_ref().map(|(_, s)| s), rel.as_deref(), &raw.raw_kind,
                ));
            }
        }
    }

    let mut existing: Vec<RawMainChatProposal> = fs::read_to_string(proposals_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    existing.push(raw);
    if existing.len() > MAX_ACTION_CARDS {
        let drop_n = existing.len() - MAX_ACTION_CARDS;
        existing.drain(0..drop_n);
    }
    let bytes = serde_json::to_vec(&existing).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(proposals_path, &bytes, true)
}

fn state_file_path(root: &Path) -> PathBuf {
    root.join(ACTION_STATE_REL)
}

fn read_state_file_at(root: &Path) -> PersistedActionStateFile {
    fs::read_to_string(state_file_path(root))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_state_file_at(root: &Path, state: &PersistedActionStateFile) -> Result<(), String> {
    let p = state_file_path(root);
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建操作卡状态目录失败：{e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&p, &bytes, true)
}

fn sync_channel_proposals_in_lock(root: &Path, state: &mut PersistedActionStateFile) -> Result<bool, String> {
    let clean_root = crate::paths::strip_verbatim(root.to_path_buf()).to_string_lossy().into_owned();
    let key = crate::paths::path_key(&clean_root);
    let Some(reg) = MAIN_CHAT_CHANNELS.lock().ok().and_then(|m| m.get(&key).cloned()) else {
        return Ok(false);
    };
    let Ok(raw_text) = fs::read_to_string(&reg.proposals_path) else {
        return Ok(false);
    };
    let Ok(items) = serde_json::from_str::<Vec<RawMainChatProposal>>(&raw_text) else {
        return Ok(false);
    };
    if items.is_empty() {
        return Ok(false);
    }
    let mut known: HashSet<String> = state.ingested_ids.iter().cloned().collect();
    let mut changed = false;
    for item in items {
        if item.channel_token != reg.token || item.proposal_id.trim().is_empty() || known.contains(&item.proposal_id) {
            continue;
        }
        known.insert(item.proposal_id.clone());
        state.ingested_ids.push(item.proposal_id.clone());
        state.proposals.push(item);
        changed = true;
    }
    if state.proposals.len() > MAX_ACTION_CARDS {
        let n = state.proposals.len() - MAX_ACTION_CARDS;
        state.proposals.drain(0..n);
    }
    if state.ingested_ids.len() > MAX_EXECUTED_KEYS {
        let n = state.ingested_ids.len() - MAX_EXECUTED_KEYS;
        state.ingested_ids.drain(0..n);
    }
    if changed {
        let _ = crate::storage::atomic_write(&reg.proposals_path, b"[]", true);
    }
    Ok(changed)
}

pub(crate) fn ingest_proposals_at(root: &Path, items: Vec<RawMainChatProposal>) -> Result<Vec<MainChatActionCardDto>, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let mut state = read_state_file_at(root);
    let mut known: HashSet<String> = state.ingested_ids.iter().cloned().collect();
    let mut changed = false;
    for mut item in items {
        if item.proposal_id.trim().is_empty() {
            item.proposal_id = uuid::Uuid::new_v4().simple().to_string();
        }
        if item.created_at.trim().is_empty() {
            item.created_at = sessions::now_iso();
        }
        if known.insert(item.proposal_id.clone()) {
            state.ingested_ids.push(item.proposal_id.clone());
            state.proposals.push(item);
            changed = true;
        }
    }
    if changed {
        write_state_file_at(root, &state)?;
    }
    Ok(state.proposals.iter().map(|p| validate_main_chat_proposal_at(root, p, &state)).filter(|c| c.execution_state != "dismissed").collect())
}

pub(crate) fn list_main_chat_action_cards_at(root: &Path) -> Result<Vec<MainChatActionCardDto>, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let mut state = read_state_file_at(root);
    if sync_channel_proposals_in_lock(root, &mut state)? {
        write_state_file_at(root, &state)?;
    }
    Ok(state.proposals.iter().map(|p| validate_main_chat_proposal_at(root, p, &state)).filter(|c| c.execution_state != "dismissed").collect())
}

pub(crate) fn prepare_main_chat_action_execution_at(root: &Path, card_id: &str) -> Result<PrepareActionExecutionDto, String> {
    let _guard = crate::projects::project_config_lock(root)?;
    let mut state = read_state_file_at(root);
    if sync_channel_proposals_in_lock(root, &mut state)? {
        write_state_file_at(root, &state)?;
    }
    let raw = state
        .proposals
        .iter()
        .find(|p| format!("mca-{}", p.proposal_id.trim()) == card_id.trim())
        .cloned()
        .ok_or_else(|| "未找到对应的受控操作卡（伪造或已清理的卡片无法执行）".to_string())?;

    let card = validate_main_chat_proposal_at(root, &raw, &state);
    if card.execution_state == "dismissed" {
        return Ok(PrepareActionExecutionDto { status: "dismissed".into(), message: card.executed_result.clone(), card });
    }
    if card.execution_state == "executed" {
        return Ok(PrepareActionExecutionDto { status: "already_executed".into(), message: card.executed_result.clone(), card });
    }
    if let Some(prev) = state.executed_by_idempotency.get(&card.idempotency_key) {
        let mut updated = card;
        updated.execution_state = "executed".into();
        updated.executed_result = Some(prev.clone());
        return Ok(PrepareActionExecutionDto { status: "already_executed".into(), message: Some(prev.clone()), card: updated });
    }
    let status = match card.validation_status.as_str() {
        "stale" => "stale",
        "valid" => "ready",
        _ => "rejected",
    };
    let message = (status != "ready").then(|| card.rejection_guidance.clone()).flatten();
    Ok(PrepareActionExecutionDto { status: status.into(), card, message })
}

pub(crate) fn record_main_chat_action_outcome_at(
    root: &Path,
    card_id: &str,
    result_summary: &str,
    record_receipt: bool,
) -> Result<(MainChatActionCardDto, Option<MainChatReceiptDto>), String> {
    let clean_summary = sessions::redact_sensitive_text(result_summary.trim());
    let card = {
        let _guard = crate::projects::project_config_lock(root)?;
        let mut state = read_state_file_at(root);
        let raw = state
            .proposals
            .iter()
            .find(|p| format!("mca-{}", p.proposal_id.trim()) == card_id.trim())
            .cloned()
            .ok_or_else(|| "未找到对应的受控操作卡".to_string())?;
        let validated = validate_main_chat_proposal_at(root, &raw, &state);
        if matches!(validated.execution_state.as_str(), "executed" | "dismissed") {
            return Ok((validated, None));
        }
        if validated.validation_status != "valid" {
            return Err(validated.rejection_guidance.unwrap_or_else(|| "操作卡未通过重验，拒绝记录执行".into()));
        }
        state.card_states.insert(
            validated.card_id.clone(),
            CardExecutionRecord { state: "executed".into(), result: Some(clean_summary.clone()), updated_at: sessions::now_iso() },
        );
        state.executed_by_idempotency.insert(validated.idempotency_key.clone(), clean_summary.clone());
        write_state_file_at(root, &state)?;
        validate_main_chat_proposal_at(root, &raw, &state)
    };

    let receipt = if record_receipt {
        let task_label = card.target_step_name.clone().or_else(|| card.target_ref.clone()).unwrap_or_else(|| card.kind_label.clone());
        main_chat_receipts::record_main_chat_receipts_at(
            root,
            vec![MainChatReceiptInputDto {
                idempotency_key: format!("action-receipt::{}", card.idempotency_key),
                kind: "action_executed".into(),
                task_label,
                workspace_name: card.target_workspace_name.clone(),
                worktree_path: None,
                run_id: None,
                source_kind: "action_card".into(),
                source_ref: Some(card.card_id.clone()),
                title: format!("已执行「{}」：{}", card.kind_label, card.title),
                summary: clean_summary,
                occurred_at: None,
            }],
        )?
        .into_iter()
        .next()
    } else {
        None
    };
    Ok((card, receipt))
}

pub(crate) fn dismiss_main_chat_action_card_at(root: &Path, card_id: &str, declined_turn_id: Option<&str>) -> Result<(), String> {
    crate::desk_broker::auto_collab::stop_for_dismissed_proposal(root, card_id.trim(), declined_turn_id.is_some(), || {
        let _guard = crate::projects::project_config_lock(root)?;
        let mut state = read_state_file_at(root);
        state.card_states.insert(
            card_id.trim().to_string(),
            CardExecutionRecord { state: "dismissed".into(), result: declined_turn_id.map(sessions::redact_sensitive_text), updated_at: sessions::now_iso() },
        );
        write_state_file_at(root, &state)
    })
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let cut: String = s.chars().take(max_chars.saturating_sub(24)).collect();
    format!("{cut}\n…（内容较长，已截断）")
}

pub(crate) fn build_main_chat_progress_context_at(root: &Path, has_mcp: bool) -> Result<String, String> {
    let root_str = crate::paths::strip_verbatim(root.to_path_buf()).to_string_lossy().into_owned();
    let ov = crate::assistant_state::project_overview(&root_str)?;
    let cfg_steps = crate::projects::read_config_at(root).config.steps;
    let mut lines = vec![
        "## 本地项目进展与已确认记录（Mesa 权威事实）".to_string(),
        format!("- 当前进展：{}", ov.progress_summary),
    ];
    if let Some(topic) = ov.topic.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("- 研究课题：{topic}"));
    }
    if let Ok(vdiff) = crate::research_impact::compute_version_diff_at(root, None, None) {
        if vdiff.mode == "candidate_vs_formal" {
            lines.push(format!(
                "- 正式文献清单：已保存纳入 {} 篇（{}；采纳前下游步骤仍以正式清单 {} 篇为准）",
                vdiff.formal_count, vdiff.headline, vdiff.formal_count
            ));
        } else if vdiff.mode == "formal_vs_previous" && vdiff.freshness == "compared" {
            lines.push(format!("- 正式文献清单：{}", vdiff.headline));
        } else if vdiff.mode == "formal_vs_previous" && vdiff.freshness == "unknown" {
            lines.push(format!(
                "- 正式文献清单：当前纳入 {} 篇（无法判断是否最新：{}）",
                vdiff.formal_count,
                vdiff.freshness_reason.as_deref().unwrap_or("缺少上一版正式清单记录")
            ));
        }
    }
    if !ov.steps.is_empty() {
        lines.push("### 流程步骤与正式版本".into());
        for s in &ov.steps {
            let mut item = format!("- 第 {} 步「{}」：{}", s.n, s.name, s.state);
            if s.human_total > 0 {
                item.push_str(&format!("（人工事项 {}/{}）", s.human_done, s.human_total));
            }
            if s.checks_blocked > 0 || s.checks_needs_human > 0 {
                item.push_str(&format!("（核验拦下 {}，待判断 {}）", s.checks_blocked, s.checks_needs_human));
            }
            let ws_name = cfg_steps.get((s.n.saturating_sub(1)) as usize).map(|st| st.workspace_name.as_str()).unwrap_or("");
            if let Some(adopted) = main_chat_receipts::latest_adoption_for_step_at(root, &s.name, ws_name) {
                item.push_str(&format!("｜正式版本：{}（{}）", adopted.formal_result_version(), adopted.format_upstream_scope()));
            }
            lines.push(item);
        }
    }
    if !ov.help_items.is_empty() {
        lines.push("### 待处理人工提问".into());
        for h in ov.help_items.iter().take(5) {
            lines.push(format!("- {}：{}", h.where_label, h.question));
        }
    }
    if let Ok(rec_list) = main_chat_receipts::list_main_chat_receipts_at(root, None, Some(5)) {
        if !rec_list.entries.is_empty() {
            lines.push("### 最近任务回执".into());
            for r in rec_list.entries.iter().rev().take(5) {
                let detail = if r.summary.trim().is_empty() { r.title.clone() } else { format!("{}（{}）", r.title, r.summary) };
                lines.push(format!("- [{}] {detail}", r.occurred_at));
            }
        }
    }
    if let Ok(mem_doc) = crate::project_memory::read_at(root) {
        let k = crate::project_memory::knowledge_for_ai(&mem_doc, 2200);
        let confirmed: Vec<&String> = k.lines.iter().filter(|l| !l.starts_with("待重新确认：")).collect();
        if !confirmed.is_empty() {
            lines.push("### 已确认项目知识（有效记录）".into());
            for l in confirmed {
                lines.push(format!("- {l}"));
            }
        }
        let stale: Vec<_> = mem_doc.entries.iter().filter(|e| e.meta.state == "active" && !e.stale_paths.is_empty()).collect();
        if !stale.is_empty() {
            lines.push("### 待重新确认（来源文件已变化，不得直接当作当前有效结论）".into());
            for e in stale {
                let snippet: String = e.text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect();
                lines.push(format!("- [{}] {snippet}（变化文件：{}）", e.meta.id, e.stale_paths.join("、")));
            }
        }
    }

    lines.push("### 主对话回答与操作边界".into());
    lines.push("- 回答进度与研究决定时，必须明确区分上述「已确认记录 / 本地事实」与你的「推测或建议」；未确认推测严禁当作既定事实或自动写入项目长期知识。".into());
    if has_mcp {
        lines.push("- 当前会话已挂载 `mesa` 只读诊断与受控提议工具（如 `main_chat_progress`、`project_overview`、`step_detail`、`project_knowledge`、`propose_main_chat_action`、`propose_memory`）。需要启动步骤、更新任务书、审阅或沉淀知识时，请调用提议工具交由用户点击原生操作卡确认，不要在正文里伪造按钮或直接改写成果文件。".into());
    } else {
        lines.push("- 当前 CLI 模式未挂载临时 MCP 工具，以上即为最新精简项目快照；若需启动步骤、处理文献清单、编辑任务书或审阅采纳，请提示用户使用对话顶栏「清单」与右侧「任务书 / 审阅 / 文件」手动入口。".into());
    }
    Ok(truncate_chars(&sessions::redact_sensitive_text(&lines.join("\n")), CONTEXT_CHAR_CAP))
}

#[tauri::command]
pub async fn main_chat_project_context(project_root: String, agent_id: Option<String>, native: Option<bool>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(sessions::expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目目录不存在".into());
        }
        let agent = agent_id.unwrap_or_default();
        let has_real_mcp =
            crate::agent_instructions::capability::real_main_chat_mcp_ready(&agent, native.unwrap_or(false));
        build_main_chat_progress_context_at(&root, has_real_mcp)
    })
    .await
    .map_err(|e| format!("读取主对话项目进展失败: {e}"))?
}

#[tauri::command]
pub async fn list_main_chat_action_cards(project_root: String) -> Result<Vec<MainChatActionCardDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(sessions::expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Ok(Vec::new());
        }
        list_main_chat_action_cards_at(&root)
    })
    .await
    .map_err(|e| format!("读取主对话操作卡失败: {e}"))?
}

#[tauri::command]
pub async fn prepare_main_chat_action_execution(project_root: String, card_id: String) -> Result<PrepareActionExecutionDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(sessions::expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目目录不存在".into());
        }
        prepare_main_chat_action_execution_at(&root, &card_id)
    })
    .await
    .map_err(|e| format!("重验主对话操作卡失败: {e}"))?
}

#[tauri::command]
pub async fn record_main_chat_action_outcome(
    project_root: String,
    card_id: String,
    result_summary: String,
    record_receipt: Option<bool>,
) -> Result<MainChatActionCardDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(sessions::expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目目录不存在".into());
        }
        let (card, _) = record_main_chat_action_outcome_at(&root, &card_id, &result_summary, record_receipt.unwrap_or(true))?;
        Ok(card)
    })
    .await
    .map_err(|e| format!("记录主对话操作卡结果失败: {e}"))?
}

#[tauri::command]
pub async fn dismiss_main_chat_action_card(project_root: String, card_id: String, declined_turn_id: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(sessions::expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Ok(());
        }
        dismiss_main_chat_action_card_at(&root, &card_id, declined_turn_id.as_deref())
    })
    .await
    .map_err(|e| format!("关闭主对话操作卡失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestTempDir(PathBuf);
    impl TestTempDir {
        fn new(prefix: &str) -> Self {
            let p = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn init_temp_research_project() -> TestTempDir {
        let dir = TestTempDir::new("mesa-t14a-test");
        let ccode = dir.path().join(".ccode");
        fs::create_dir_all(ccode.join("drafts")).unwrap();
        fs::create_dir_all(dir.path().join("papers")).unwrap();
        fs::write(
            ccode.join("project.toml"),
            concat!(
                "work_mode = \"research\"\n",
                "topic = \"碱性析氢催化剂综述\"\n",
                "settings = [\"目标语言：英文\", \"去向：投期刊\"]\n\n",
                "[[steps]]\nname = \"文献检索与筛选\"\nworkspace_name = \"lit-search\"\nprompt = \"检索文献\"\n\n",
                "[[steps]]\nname = \"文献精读\"\nworkspace_name = \"lit-notes\"\nprompt = \"精读文献\"\n"
            ),
        )
        .unwrap();
        fs::write(ccode.join("drafts/lit-notes.md"), "# 文献精读任务书\n\n- 重点阅读原位表征文献\n").unwrap();
        fs::write(dir.path().join("papers/included.json"), "[]").unwrap();
        dir
    }

    #[test]
    fn cli_mcp_classification_covers_all_ten_agents_and_fallback() {
        assert_eq!(classify_main_chat_cli_mcp("claude-code", false), MainChatCliMcpMode::ClaudeTempConfig);
        assert_eq!(classify_main_chat_cli_mcp("claude-code", true), MainChatCliMcpMode::ClaudeTempConfig);
        assert_eq!(classify_main_chat_cli_mcp("codex", false), MainChatCliMcpMode::CodexConfigFlag);
        assert_eq!(classify_main_chat_cli_mcp("opencode", false), MainChatCliMcpMode::OpenCodeInlineEnv);
        for acp_agent in ["kimi", "agy", "gemini", "qwen", "codebuddy", "grok", "cursor"] {
            assert_eq!(classify_main_chat_cli_mcp(acp_agent, true), MainChatCliMcpMode::AcpSessionMcp);
            assert_eq!(classify_main_chat_cli_mcp(acp_agent, false), MainChatCliMcpMode::ContextPackFallback);
        }
    }

    #[test]
    fn opencode_inline_env_merges_without_dropping_provider_config() {
        let mut env = vec![(
            "OPENCODE_CONFIG_CONTENT".to_string(),
            r#"{"model":"ccode/gpt-5","provider":{"ccode":{"name":"Mesa"}}}"#.to_string(),
        )];
        assert!(merge_opencode_inline_mcp(
            &mut env,
            Path::new("/usr/local/bin/mesa_helper"),
            &["assistant-mcp".into(), "--mode".into(), "main-chat".into()],
        ));
        let parsed: Value = serde_json::from_str(&env[0].1).unwrap();
        assert_eq!(parsed["model"], "ccode/gpt-5");
        assert_eq!(parsed["provider"]["ccode"]["name"], "Mesa");
        assert_eq!(parsed["mcp"]["mesa"]["type"], "local");
    }

    #[test]
    fn proposal_validation_enforces_whitelist_scope_target_staleness_and_idempotency() {
        let dir = init_temp_research_project();
        let root = dir.path();
        let root_str = root.to_string_lossy().into_owned();

        let bad_delete = RawMainChatProposal {
            proposal_id: "p-del".into(),
            channel_token: "tok".into(),
            raw_kind: "delete_file".into(),
            project_ref: root_str.clone(),
            target_ref: Some("papers/included.json".into()),
            step_number: None,
            source_revision: None,
            round: Some(1),
            title: "删除纳入清单".into(),
            proposed_changes: "删除 papers/included.json 重新开始".into(),
            payload: None,
            created_at: "2026-12-16T08:00:00Z".into(),
        };
        let bad_escape = RawMainChatProposal {
            proposal_id: "p-esc".into(),
            channel_token: "tok".into(),
            raw_kind: "view".into(),
            project_ref: root_str.clone(),
            target_ref: Some("../../etc/passwd".into()),
            step_number: None,
            source_revision: None,
            round: Some(1),
            title: "查看外部文件".into(),
            proposed_changes: "读取项目外文件".into(),
            payload: None,
            created_at: "2026-12-16T08:00:01Z".into(),
        };
        let bad_step = RawMainChatProposal {
            proposal_id: "p-nostep".into(),
            channel_token: "tok".into(),
            raw_kind: "start".into(),
            project_ref: root_str.clone(),
            target_ref: Some("不存在的步骤".into()),
            step_number: None,
            source_revision: None,
            round: Some(1),
            title: "启动未知步".into(),
            proposed_changes: "启动不存在的步骤".into(),
            payload: None,
            created_at: "2026-12-16T08:00:02Z".into(),
        };
        let init_rev = crate::task_drafts::read_task_draft_at(root, "文献精读").unwrap().revision.unwrap();
        let good_start = RawMainChatProposal {
            proposal_id: "p-start".into(),
            channel_token: "tok".into(),
            raw_kind: "start".into(),
            project_ref: root_str.clone(),
            target_ref: Some("文献精读".into()),
            step_number: Some(2),
            source_revision: Some(init_rev),
            round: Some(1),
            title: "启动文献精读".into(),
            proposed_changes: "按已确认任务书在独立工作区启动第 2 步「文献精读」".into(),
            payload: None,
            created_at: "2026-12-16T08:00:03Z".into(),
        };

        let cards = ingest_proposals_at(root, vec![bad_delete, bad_escape, bad_step, good_start]).unwrap();
        assert_eq!(cards.len(), 4);
        assert_eq!(cards[0].validation_status, "rejected_not_whitelisted");
        assert!(cards[0].rejection_guidance.as_deref().unwrap_or("").contains("这个操作 Mesa 不代办"));
        assert_eq!(cards[1].validation_status, "rejected_out_of_scope");
        assert_eq!(cards[2].validation_status, "rejected_missing_target");
        assert_eq!(cards[3].validation_status, "valid");
        assert!(cards[3].requires_confirmation);
        assert_eq!(cards[3].target_workspace_name.as_deref(), Some("lit-notes"));

        fs::write(root.join(".ccode/drafts/lit-notes.md"), "# 文献精读任务书（用户新改了一版）\n").unwrap();
        let prep_stale = prepare_main_chat_action_execution_at(root, "mca-p-start").unwrap();
        assert_eq!(prep_stale.status, "stale");
        assert_eq!(prep_stale.card.validation_status, "stale");

        let new_rev = crate::task_drafts::read_task_draft_at(root, "文献精读").unwrap().revision.unwrap();
        ingest_proposals_at(
            root,
            vec![RawMainChatProposal {
                proposal_id: "p-start-v2".into(),
                channel_token: "tok".into(),
                raw_kind: "start".into(),
                project_ref: root_str,
                target_ref: Some("lit-notes".into()),
                step_number: Some(2),
                source_revision: Some(new_rev),
                round: Some(1),
                title: "启动文献精读".into(),
                proposed_changes: "启动最新第 2 步任务书".into(),
                payload: None,
                created_at: "2026-12-16T08:01:00Z".into(),
            }],
        )
        .unwrap();
        assert_eq!(prepare_main_chat_action_execution_at(root, "mca-p-start-v2").unwrap().status, "ready");
        let (done_card, receipt) =
            record_main_chat_action_outcome_at(root, "mca-p-start-v2", "已通过开工宿主启动「文献精读」", true).unwrap();
        assert_eq!(done_card.execution_state, "executed");
        assert!(receipt.is_some());
        assert_eq!(prepare_main_chat_action_execution_at(root, "mca-p-start-v2").unwrap().status, "already_executed");
    }

    #[test]
    fn progress_context_separates_confirmed_knowledge_from_stale_and_redacts_secrets() {
        let dir = init_temp_research_project();
        let root = dir.path();
        let old_sha = "0000000000000000000000000000000000000000000000000000000000000000";
        let mem_raw = format!(
            concat!(
                "<!-- mesa-memory:{{\"id\":\"mem-confirmed\",\"createdAt\":\"2026-12-16T01:00:00Z\",\"sourceVersion\":null,\"goalName\":\"已定\",\"state\":\"active\",\"replaces\":null,\"reason\":\"人工确认\",\"files\":[]}} -->\n",
                "仅纳入报道了过电位与稳定性时长的实验研究（测试 token sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890ABCD）\n",
                "<!-- /mesa-memory -->\n\n",
                "<!-- mesa-memory:{{\"id\":\"mem-stale-1\",\"createdAt\":\"2026-12-16T01:05:00Z\",\"sourceVersion\":null,\"goalName\":\"文献检索\",\"state\":\"active\",\"replaces\":null,\"reason\":\"验收记录\",\"files\":[{{\"path\":\"papers/included.json\",\"size\":2,\"sha256\":\"{old_sha}\"}}]}} -->\n",
                "早期筛选共 80 篇旧结论\n",
                "<!-- /mesa-memory -->\n"
            ),
            old_sha = old_sha
        );
        fs::write(crate::projects::memory_path(root), mem_raw).unwrap();

        let ctx = build_main_chat_progress_context_at(root, false).unwrap();
        assert!(ctx.contains("已确认项目知识（有效记录）"));
        assert!(ctx.contains("仅纳入报道了过电位与稳定性时长的实验研究"));
        assert!(ctx.contains("待重新确认（来源文件已变化"));
        assert!(ctx.contains("mem-stale-1"));
        assert!(!ctx.contains("sk-ant-api03-"));
        assert!(ctx.contains("顶栏「清单」"));
    }
}
