//! 十家 Agent 独立指令库、版本历史与通道投递分级（R13 · V13A / V13B）：
//! - 独立落盘于 Mesa 配置根 `agent-instructions.json`（持 `config_lock` + 原子写），不改写 `CODEX_BASE_INSTRUCTIONS`；
//!   各家 CLI 自己的全局指令文件（`~/.codex/AGENTS.md` 等）默认不碰，只有用户打开「同步到它自己的全局指令」才由
//!   `global_sync` 写其中带标记的一段；
//! - 十家 Agent（`claude-code`、`codex`、`gemini`、`qwen`、`opencode`、`kimi`、`codebuddy`、`cursor`、`grok`、`agy`）
//!   各自独立维护指令正文、版本历史（保存、比较、复制为新版本、重置到上一版）、是否继承个人默认及「严格要求系统级」开关；
//! - 支持连接级覆写（`inherit` / `append` / `disable`）；
//! - 按「安装版本 × 账号类型 × 路径（新建普通对话 / 恢复分叉接力 / 终端或兼容路径 / 项目助手与无头只读）」诚实返回
//!   `system_append`（系统级追加）、`first_message`（随首条消息附带）、`cli_managed`（由 CLI 管理）、`unverified`（尚未验证）；
//! - 开启 `require_system_level` 而实际通道不支持 `system_append` 时，前后端同步阻止误发，绝不静默降级为首条用户消息。

use crate::util::now_ms;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub mod capability;
pub mod global_sync;
pub mod layering;

pub const KNOWN_INSTRUCTION_AGENTS: [&str; 10] = [
    "claude-code",
    "codex",
    "gemini",
    "qwen",
    "opencode",
    "kimi",
    "codebuddy",
    "cursor",
    "grok",
    "agy",
];

const MAX_INSTRUCTION_CHARS: usize = 24_000;
const MAX_VERSIONS_PER_AGENT: usize = 40;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstructionVersionDto {
    pub id: String,
    pub label: String,
    pub body: String,
    pub created_at: i64,
    #[serde(default)]
    pub based_on_version_id: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentInstructionRecordDto {
    pub agent: String,
    #[serde(default = "default_true")]
    pub inherit_personal: bool,
    #[serde(default)]
    pub require_system_level: bool,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub active_version_id: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub versions: Vec<InstructionVersionDto>,
    /// 同步到这家自己的全局指令文件（默认关；读写全在 `global_sync`）
    #[serde(default)]
    pub sync_global: bool,
    /// 上次写进文件的内容：和文件里现在的对不上，就是别处改过
    #[serde(default)]
    pub synced_block: Option<String>,
    /// 那份文件原本没有、是 Mesa 建的：撤走后不留空文件
    #[serde(default)]
    pub sync_created_file: bool,
    /// 上次没写成的原因
    #[serde(default)]
    pub sync_error: Option<String>,
}

impl AgentInstructionRecordDto {
    pub fn empty_for(agent: &str) -> Self {
        Self {
            agent: agent.to_string(),
            inherit_personal: true,
            require_system_level: false,
            body: String::new(),
            active_version_id: None,
            updated_at: 0,
            versions: Vec::new(),
            sync_global: false,
            synced_block: None,
            sync_created_file: false,
            sync_error: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionInstructionMode {
    #[default]
    Inherit,
    Append,
    Disable,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInstructionOverrideDto {
    pub profile_id: String,
    #[serde(default)]
    pub mode: ConnectionInstructionMode,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentInstructionStoreDto {
    #[serde(default)]
    pub personal_default: String,
    #[serde(default)]
    pub personal_updated_at: i64,
    #[serde(default)]
    pub agents: BTreeMap<String, AgentInstructionRecordDto>,
    #[serde(default)]
    pub connections: BTreeMap<String, ConnectionInstructionOverrideDto>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InstructionPathKind {
    NewChat,
    ResumeOrFork,
    TerminalCompat,
    HeadlessInspect,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InstructionDeliveryMode {
    SystemAppend,
    FirstMessage,
    CliManaged,
    Unverified,
}

impl InstructionDeliveryMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::SystemAppend => "系统级追加",
            Self::FirstMessage => "随首条消息附带",
            Self::CliManaged => "由 CLI 管理",
            Self::Unverified => "尚未验证",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstructionDeliveryReportDto {
    pub agent: String,
    pub path_kind: InstructionPathKind,
    pub mode: InstructionDeliveryMode,
    pub mode_label: String,
    /// 单一选定的底层传输通道标识（如 Qwen 只选 acp_prompt 或 qwen_dual_output 之一，绝不双路塞文本）
    pub single_path_id: String,
    /// 该 Agent 在工作目录自行管理的规则文件说明
    pub cli_managed_files: Vec<String>,
    /// 是否需要提前告知用户可能回终端操作（CodeBuddy / Cursor 等）
    pub requires_terminal_notice: Option<String>,
    /// 三层可观测事实一：Mesa 送出层
    pub mesa_sent_layer: String,
    /// 三层可观测事实二：协议接口接收形态
    pub wire_accepted_as: String,
    /// 三层可观测事实三：模型遵循边界说明
    pub compliance_note: String,
    /// 是否因「严格要求系统级」而通道不支持被阻断
    pub strict_blocked: bool,
    pub strict_block_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveAgentInstructionDto {
    pub agent: String,
    pub profile_id: Option<String>,
    pub personal_segment: Option<String>,
    pub agent_segment: Option<String>,
    pub connection_segment: Option<String>,
    pub combined_text: String,
    pub require_system_level: bool,
    pub active_version_id: Option<String>,
    pub delivery: InstructionDeliveryReportDto,
}

fn validate_agent_id(agent: &str) -> Result<String, String> {
    let trimmed = agent.trim();
    if KNOWN_INSTRUCTION_AGENTS.contains(&trimmed) {
        Ok(trimmed.to_string())
    } else {
        Err(format!("未知的 Agent 标识：{trimmed}"))
    }
}

fn normalize_body(raw: &str) -> Result<String, String> {
    let normalized = raw
        .replace("\r\n", "\n")
        .trim_matches(|c| c == '\n' || c == '\r')
        .to_string();
    if normalized.chars().count() > MAX_INSTRUCTION_CHARS {
        return Err(format!("指令内容超过上限（最多 {MAX_INSTRUCTION_CHARS} 字）"));
    }
    Ok(normalized)
}

fn store_path_in(root: &Path) -> PathBuf {
    root.join("agent-instructions.json")
}

pub(super) fn default_store_path() -> Result<PathBuf, String> {
    let root = crate::storage::config_root().ok_or("无法确定配置目录")?;
    Ok(store_path_in(&root))
}

pub(crate) fn read_store_in(root: &Path) -> Result<AgentInstructionStoreDto, String> {
    let path = store_path_in(root);
    let mut dto: AgentInstructionStoreDto = match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text)
            .map_err(|e| format!("读取 Agent 指令文件失败（{}）：{e}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => AgentInstructionStoreDto::default(),
        Err(e) => return Err(format!("读取 Agent 指令文件失败：{e}")),
    };
    for &id in &KNOWN_INSTRUCTION_AGENTS {
        dto.agents
            .entry(id.to_string())
            .or_insert_with(|| AgentInstructionRecordDto::empty_for(id));
    }
    Ok(dto)
}

fn write_store_in(root: &Path, dto: &AgentInstructionStoreDto) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(dto).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&store_path_in(root), &bytes, true)
}

pub(crate) fn read_store() -> Result<AgentInstructionStoreDto, String> {
    let path = default_store_path()?;
    let root = path.parent().ok_or("无效配置目录")?;
    read_store_in(root)
}

pub(crate) fn save_personal_in(root: &Path, body: &str) -> Result<AgentInstructionStoreDto, String> {
    let clean = normalize_body(body)?;
    let mut store = read_store_in(root)?;
    store.personal_default = clean;
    store.personal_updated_at = now_ms();
    write_store_in(root, &store)?;
    Ok(store)
}

pub(crate) fn save_agent_in(
    root: &Path,
    agent: &str,
    body: &str,
    inherit_personal: bool,
    require_system_level: bool,
    version_label: Option<&str>,
) -> Result<AgentInstructionRecordDto, String> {
    let agent_id = validate_agent_id(agent)?;
    let clean = normalize_body(body)?;
    let mut store = read_store_in(root)?;
    let now = now_ms();
    let rec = store
        .agents
        .entry(agent_id.clone())
        .or_insert_with(|| AgentInstructionRecordDto::empty_for(&agent_id));
    if rec.sync_global && require_system_level {
        return Err("已经同步到这家自己的全局指令，不能再「只按系统级发送」，请先关掉同步".into());
    }
    let prev_vid = rec.active_version_id.clone();
    rec.inherit_personal = inherit_personal;
    rec.require_system_level = require_system_level;
    let body_changed = rec.body != clean || version_label.is_some_and(|l| !l.trim().is_empty());
    rec.body = clean.clone();
    rec.updated_at = now;

    if body_changed && (!clean.trim().is_empty() || !rec.versions.is_empty()) {
        let vid = format!("v-{}-{}", rec.versions.len() + 1, uuid::Uuid::new_v4().simple());
        let label = version_label
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("版本 {}", rec.versions.len() + 1));
        rec.versions.push(InstructionVersionDto {
            id: vid.clone(),
            label,
            body: clean,
            created_at: now,
            based_on_version_id: prev_vid,
        });
        if rec.versions.len() > MAX_VERSIONS_PER_AGENT {
            let drain = rec.versions.len() - MAX_VERSIONS_PER_AGENT;
            rec.versions.drain(0..drain);
        }
        rec.active_version_id = Some(vid);
    }
    let out = rec.clone();
    write_store_in(root, &store)?;
    Ok(out)
}

pub(crate) fn fork_agent_version_in(
    root: &Path,
    agent: &str,
    source_version_id: Option<&str>,
    new_label: &str,
    override_body: Option<&str>,
) -> Result<AgentInstructionRecordDto, String> {
    let agent_id = validate_agent_id(agent)?;
    let mut store = read_store_in(root)?;
    let rec = store
        .agents
        .entry(agent_id.clone())
        .or_insert_with(|| AgentInstructionRecordDto::empty_for(&agent_id));
    let base_body = match override_body {
        Some(b) => normalize_body(b)?,
        None => {
            if let Some(sv) = source_version_id.map(str::trim).filter(|s| !s.is_empty()) {
                rec.versions
                    .iter()
                    .find(|v| v.id == sv)
                    .map(|v| v.body.clone())
                    .ok_or_else(|| format!("找不到源版本：{sv}"))?
            } else {
                rec.body.clone()
            }
        }
    };
    let now = now_ms();
    let vid = format!("v-{}-{}", rec.versions.len() + 1, uuid::Uuid::new_v4().simple());
    let label = {
        let t = new_label.trim();
        if t.is_empty() {
            format!("副本 {}", rec.versions.len() + 1)
        } else {
            t.to_string()
        }
    };
    let based = source_version_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| rec.active_version_id.clone());
    rec.versions.push(InstructionVersionDto {
        id: vid.clone(),
        label,
        body: base_body.clone(),
        created_at: now,
        based_on_version_id: based,
    });
    if rec.versions.len() > MAX_VERSIONS_PER_AGENT {
        let drain = rec.versions.len() - MAX_VERSIONS_PER_AGENT;
        rec.versions.drain(0..drain);
    }
    rec.body = base_body;
    rec.active_version_id = Some(vid);
    rec.updated_at = now;
    let out = rec.clone();
    write_store_in(root, &store)?;
    Ok(out)
}

pub(crate) fn reset_agent_prev_in(
    root: &Path,
    agent: &str,
    target_version_id: Option<&str>,
) -> Result<AgentInstructionRecordDto, String> {
    let agent_id = validate_agent_id(agent)?;
    let mut store = read_store_in(root)?;
    let rec = store
        .agents
        .entry(agent_id.clone())
        .or_insert_with(|| AgentInstructionRecordDto::empty_for(&agent_id));
    let target = if let Some(tid) = target_version_id.map(str::trim).filter(|s| !s.is_empty()) {
        rec.versions
            .iter()
            .find(|v| v.id == tid)
            .cloned()
            .ok_or_else(|| format!("找不到指定历史版本：{tid}"))?
    } else {
        if rec.versions.len() < 2 {
            return Err("当前没有可回退的上一版本".into());
        }
        let active_idx = rec
            .active_version_id
            .as_deref()
            .and_then(|id| rec.versions.iter().position(|v| v.id == id))
            .unwrap_or(rec.versions.len() - 1);
        if active_idx == 0 {
            return Err("当前已是首个版本，无法继续回退到上一版本".into());
        }
        rec.versions[active_idx - 1].clone()
    };
    rec.body = target.body;
    rec.active_version_id = Some(target.id);
    rec.updated_at = now_ms();
    let out = rec.clone();
    write_store_in(root, &store)?;
    Ok(out)
}

pub(crate) fn save_connection_override_in(
    root: &Path,
    profile_id: &str,
    mode: ConnectionInstructionMode,
    body: &str,
) -> Result<ConnectionInstructionOverrideDto, String> {
    let pid = profile_id.trim();
    if pid.is_empty() {
        return Err("连接 ID 不能为空".into());
    }
    let clean = normalize_body(body)?;
    let mut store = read_store_in(root)?;
    let entry = ConnectionInstructionOverrideDto {
        profile_id: pid.to_string(),
        mode,
        body: clean,
        updated_at: now_ms(),
    };
    if entry.mode == ConnectionInstructionMode::Inherit && entry.body.is_empty() {
        store.connections.remove(pid);
    } else {
        store.connections.insert(pid.to_string(), entry.clone());
    }
    write_store_in(root, &store)?;
    Ok(entry)
}

pub fn parse_semver_triplet(raw: Option<&str>) -> Option<(u32, u32, u32)> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    for token in text.split(|c: char| !(c.is_ascii_digit() || c == '.')) {
        let parts: Vec<&str> = token.split('.').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 {
            let major = parts[0].parse::<u32>().ok()?;
            let minor = parts[1].parse::<u32>().ok()?;
            let patch = parts
                .get(2)
                .and_then(|p| p.parse::<u32>().ok())
                .unwrap_or(0);
            return Some((major, minor, patch));
        }
    }
    None
}

pub fn cli_managed_rule_files(agent: &str) -> Vec<String> {
    match agent {
        "claude-code" => vec!["CLAUDE.md".into(), ".claude/CLAUDE.md".into()],
        "codex" => vec!["AGENTS.md".into()],
        "gemini" => vec!["GEMINI.md".into()],
        "agy" => vec!["AGENTS.md".into(), "GEMINI.md".into()],
        "cursor" => vec![".cursor/rules".into(), "AGENTS.md".into()],
        "qwen" => vec!["QWEN.md".into(), "AGENTS.md".into()],
        "opencode" | "kimi" | "codebuddy" | "grok" => vec!["AGENTS.md".into()],
        _ => Vec::new(),
    }
}

pub struct DeliveryClassifyInput<'a> {
    pub agent: &'a str,
    pub path_kind: InstructionPathKind,
    pub account_type: &'a str,
    pub cli_installed: bool,
    pub cli_version: Option<&'a str>,
    pub direct_api_eligible: bool,
    pub has_instruction_text: bool,
    pub has_repo_rules: bool,
    pub require_system_level: bool,
}

/// 按十家 Agent 真实运行通道与版本诚实分类指令落点（与前端 `src/agent-instructions.ts` 共读夹具镜像）。
pub fn classify_instruction_delivery(
    input: &DeliveryClassifyInput<'_>,
) -> InstructionDeliveryReportDto {
    let ver = parse_semver_triplet(input.cli_version);
    let is_api = input.account_type != "official";
    let managed_files = cli_managed_rule_files(input.agent);
    let compliance_note = "仅能确认 Mesa 送出位置与协议字段；模型是否完全遵循不能凭单条回复保证，且提示词无法扩大运行时权限".to_string();

    let mut requires_terminal_notice: Option<String> = match input.agent {
        "codebuddy" if matches!(input.path_kind, InstructionPathKind::ResumeOrFork | InstructionPathKind::TerminalCompat) => {
            Some("CodeBuddy 分支与部分恢复流程需切回终端视图交互，Mesa 会提前提示".into())
        }
        "cursor" => Some("Cursor 维持原生协议与账号，不为拼接系统字段改走第三方直连；交互提示以终端/ACP 为准".into()),
        _ => None,
    };

    let (raw_mode, single_path_id): (InstructionDeliveryMode, &str) = match input.path_kind {
        InstructionPathKind::HeadlessInspect => {
            if is_api && input.agent != "cursor" && input.direct_api_eligible {
                (InstructionDeliveryMode::SystemAppend, "direct_llm_system")
            } else if !input.cli_installed {
                (InstructionDeliveryMode::Unverified, "cli_missing")
            } else {
                match input.agent {
                    "claude-code" => (
                        InstructionDeliveryMode::SystemAppend,
                        "claude_print_append_system",
                    ),
                    "kimi" if ver.is_some_and(|v| v >= (2, 7, 0)) => (
                        InstructionDeliveryMode::SystemAppend,
                        "kimi_temp_agent_role",
                    ),
                    "codex" => (InstructionDeliveryMode::FirstMessage, "codex_exec_prompt"),
                    "agy" if ver.is_some_and(|v| v >= (1, 5, 17)) => (
                        InstructionDeliveryMode::FirstMessage,
                        "agy_readonly_prompt",
                    ),
                    "grok" if ver.is_some_and(|v| v >= (1, 0, 92)) => (
                        InstructionDeliveryMode::FirstMessage,
                        "grok_readonly_prompt",
                    ),
                    "cursor" => (InstructionDeliveryMode::Unverified, "cursor_native_only"),
                    _ => (InstructionDeliveryMode::Unverified, "headless_unverified"),
                }
            }
        }
        InstructionPathKind::TerminalCompat => {
            if !input.cli_installed {
                (InstructionDeliveryMode::Unverified, "cli_missing")
            } else if input.agent == "opencode" && !ver.is_some_and(|v| v >= (1, 19, 3)) {
                (InstructionDeliveryMode::Unverified, "opencode_unverified")
            } else if input.agent == "cursor" && ver.is_none() {
                (InstructionDeliveryMode::Unverified, "cursor_unverified")
            } else {
                if requires_terminal_notice.is_none() && matches!(input.agent, "codebuddy" | "cursor") {
                    requires_terminal_notice = Some("终端兼容路径需在终端视图确认交互提示".into());
                }
                (InstructionDeliveryMode::FirstMessage, "pty_tui")
            }
        }
        InstructionPathKind::NewChat | InstructionPathKind::ResumeOrFork => {
            if !input.cli_installed {
                (InstructionDeliveryMode::Unverified, "cli_missing")
            } else {
                match input.agent {
                    "claude-code" => {
                        if is_api && ver.is_some_and(|v| v >= (2, 1, 326)) {
                            (
                                InstructionDeliveryMode::SystemAppend,
                                "claude_native_stream_json",
                            )
                        } else {
                            (InstructionDeliveryMode::FirstMessage, "pty_tui")
                        }
                    }
                    "codex" => {
                        if ver.is_some_and(|v| v >= (0, 163, 0)) {
                            (InstructionDeliveryMode::FirstMessage, "codex_app_server")
                        } else {
                            (InstructionDeliveryMode::FirstMessage, "pty_tui")
                        }
                    }
                    "kimi" => {
                        if ver.is_some_and(|v| v >= (2, 7, 0)) {
                            (InstructionDeliveryMode::FirstMessage, "acp_prompt")
                        } else if input.path_kind == InstructionPathKind::NewChat {
                            (InstructionDeliveryMode::FirstMessage, "pty_tui")
                        } else {
                            (InstructionDeliveryMode::Unverified, "kimi_resume_unverified")
                        }
                    }
                    "agy" => {
                        if ver.is_some_and(|v| v >= (1, 5, 17)) {
                            (InstructionDeliveryMode::FirstMessage, "acp_prompt")
                        } else if input.path_kind == InstructionPathKind::NewChat && ver.is_some() {
                            (InstructionDeliveryMode::FirstMessage, "pty_tui")
                        } else {
                            (InstructionDeliveryMode::Unverified, "agy_unverified")
                        }
                    }
                    "gemini" => {
                        if ver.is_some_and(|v| v >= (0, 71, 0)) {
                            (InstructionDeliveryMode::FirstMessage, "acp_prompt")
                        } else if input.path_kind == InstructionPathKind::NewChat && ver.is_some() {
                            (InstructionDeliveryMode::FirstMessage, "pty_tui")
                        } else {
                            (InstructionDeliveryMode::Unverified, "gemini_unverified")
                        }
                    }
                    "qwen" => {
                        if ver.is_some_and(|v| v >= (0, 28, 4)) {
                            (InstructionDeliveryMode::FirstMessage, "acp_prompt")
                        } else if ver.is_some_and(|v| v >= (0, 25, 2)) {
                            (InstructionDeliveryMode::FirstMessage, "qwen_dual_output")
                        } else if input.path_kind == InstructionPathKind::NewChat && ver.is_some() {
                            (InstructionDeliveryMode::FirstMessage, "pty_tui")
                        } else {
                            (InstructionDeliveryMode::Unverified, "qwen_unverified")
                        }
                    }
                    "codebuddy" => {
                        if ver.is_some_and(|v| v >= (2, 186, 0)) {
                            (InstructionDeliveryMode::FirstMessage, "acp_prompt")
                        } else if input.path_kind == InstructionPathKind::NewChat
                            && ver.is_some_and(|v| v >= (2, 169, 0))
                        {
                            (InstructionDeliveryMode::FirstMessage, "pty_tui")
                        } else {
                            (InstructionDeliveryMode::Unverified, "codebuddy_unverified")
                        }
                    }
                    "grok" => {
                        if ver.is_some_and(|v| v >= (1, 0, 92)) {
                            (InstructionDeliveryMode::FirstMessage, "acp_prompt")
                        } else if input.path_kind == InstructionPathKind::NewChat
                            && ver.is_some_and(|v| v >= (1, 0, 60))
                        {
                            (InstructionDeliveryMode::FirstMessage, "pty_tui")
                        } else {
                            (InstructionDeliveryMode::Unverified, "grok_unverified")
                        }
                    }
                    "cursor" => {
                        if ver.is_some_and(|v| v >= (2026, 11, 0)) {
                            (InstructionDeliveryMode::FirstMessage, "acp_prompt")
                        } else {
                            (InstructionDeliveryMode::Unverified, "cursor_unverified")
                        }
                    }
                    "opencode" => {
                        if ver.is_some_and(|v| v >= (2, 0, 0)) {
                            (InstructionDeliveryMode::FirstMessage, "opencode_v2_server")
                        } else if ver.is_some_and(|v| v >= (1, 19, 3)) {
                            (InstructionDeliveryMode::FirstMessage, "opencode_v1_port")
                        } else {
                            (InstructionDeliveryMode::Unverified, "opencode_unverified")
                        }
                    }
                    _ => (InstructionDeliveryMode::Unverified, "unknown_agent"),
                }
            }
        }
    };

    let mode = if !input.has_instruction_text
        && input.has_repo_rules
        && raw_mode != InstructionDeliveryMode::Unverified
    {
        InstructionDeliveryMode::CliManaged
    } else {
        raw_mode
    };

    let (mesa_sent_layer, wire_accepted_as) = match mode {
        InstructionDeliveryMode::SystemAppend => (
            format!("Mesa 经 `{single_path_id}` 系统参数/字段独立送出"),
            "接口作为系统级指令字段接收（不混入用户首句）".to_string(),
        ),
        InstructionDeliveryMode::FirstMessage => (
            format!("Mesa 经单一路径 `{single_path_id}` 在会话首条用户消息前附带一次"),
            "接口作为 `user` 角色首轮消息接收（非协议 `system` 字段）".to_string(),
        ),
        InstructionDeliveryMode::CliManaged => (
            "Mesa 未额外注入系统指令，交由 CLI 按项目目录规则自行读取".to_string(),
            format!("由 CLI 自行装载目录规则（{}）", managed_files.join(" / ")),
        ),
        InstructionDeliveryMode::Unverified => (
            "当前通道或 CLI 版本尚未验证可靠系统/首句投递".to_string(),
            "未知（未验证请求体落点）".to_string(),
        ),
    };

    let strict_blocked = input.require_system_level
        && input.has_instruction_text
        && mode != InstructionDeliveryMode::SystemAppend;
    let strict_block_reason = strict_blocked.then(|| {
        format!(
            "「只按系统级发送」开着，但这次只能「{}」，已拦下、没有发送。可以在连接页「Agent 指令」里关掉它，或换一个支持系统级的连接。",
            mode.label()
        )
    });

    InstructionDeliveryReportDto {
        agent: input.agent.to_string(),
        path_kind: input.path_kind,
        mode,
        mode_label: mode.label().to_string(),
        single_path_id: single_path_id.to_string(),
        cli_managed_files: managed_files,
        requires_terminal_notice,
        mesa_sent_layer,
        wire_accepted_as,
        compliance_note,
        strict_blocked,
        strict_block_reason,
    }
}

pub fn compose_effective_instruction_in(
    store: &AgentInstructionStoreDto,
    agent: &str,
    profile_id: Option<&str>,
    path_kind: InstructionPathKind,
    account_type: &str,
    cli_installed: bool,
    cli_version: Option<&str>,
    direct_api_eligible: bool,
    has_repo_rules: bool,
) -> EffectiveAgentInstructionDto {
    let rec = store
        .agents
        .get(agent)
        .cloned()
        .unwrap_or_else(|| AgentInstructionRecordDto::empty_for(agent));
    let conn = profile_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|pid| store.connections.get(pid));

    let conn_disabled = conn.is_some_and(|c| c.mode == ConnectionInstructionMode::Disable);
    let personal_seg = (!conn_disabled && rec.inherit_personal)
        .then(|| store.personal_default.trim().to_string())
        .filter(|s| !s.is_empty());
    let agent_seg = (!conn_disabled)
        .then(|| rec.body.trim().to_string())
        .filter(|s| !s.is_empty());
    let conn_seg = conn
        .filter(|c| c.mode == ConnectionInstructionMode::Append)
        .map(|c| c.body.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut blocks = Vec::new();
    if let Some(ref p) = personal_seg {
        blocks.push(p.clone());
    }
    if let Some(ref a) = agent_seg {
        blocks.push(a.clone());
    }
    if let Some(ref c) = conn_seg {
        blocks.push(c.clone());
    }
    let combined_text = blocks.join("\n\n");
    let delivery = classify_instruction_delivery(&DeliveryClassifyInput {
        agent,
        path_kind,
        account_type,
        cli_installed,
        cli_version,
        direct_api_eligible,
        has_instruction_text: !combined_text.is_empty(),
        has_repo_rules,
        require_system_level: rec.require_system_level,
    });

    EffectiveAgentInstructionDto {
        agent: agent.to_string(),
        profile_id: profile_id.map(str::to_string),
        personal_segment: personal_seg,
        agent_segment: agent_seg,
        connection_segment: conn_seg,
        combined_text,
        require_system_level: rec.require_system_level,
        active_version_id: rec.active_version_id,
        delivery,
    }
}

/// 供 `pty.rs`、`project_assistant.rs` 等真实运行入口读取当前有效指令与严格系统级门禁（读取失败不崩，仅在严格拦截时返回 Err）。
pub(crate) fn resolve_effective_for_runtime(
    agent: &str,
    profile_id: Option<&str>,
    path_kind: InstructionPathKind,
    account_type: &str,
    cli_installed: bool,
    cli_version: Option<&str>,
    direct_api_eligible: bool,
    project_root: Option<&Path>,
) -> Result<EffectiveAgentInstructionDto, String> {
    let store = read_store().unwrap_or_default();
    let has_repo_rules = project_root.is_some_and(|root| {
        cli_managed_rule_files(agent)
            .iter()
            .any(|rel| root.join(rel).exists())
    });
    let mut eff = compose_effective_instruction_in(
        &store,
        agent,
        profile_id,
        path_kind,
        account_type,
        cli_installed,
        cli_version,
        direct_api_eligible,
        has_repo_rules,
    );
    if let Some(ref reason) = eff.delivery.strict_block_reason {
        return Err(reason.clone());
    }
    // 项目助手与直连 API 不读这份文件，照旧附带
    if path_kind != InstructionPathKind::HeadlessInspect && global_sync::covers_live(&store, agent, profile_id) {
        global_sync::settle(&mut eff);
    }
    Ok(eff)
}

pub(crate) fn detect_agent_fast(agent_id: &str) -> (Option<String>, Option<String>) {
    crate::agents::cached_detect_entry(agent_id).unwrap_or_else(|| {
        crate::agent_specs::agent_spec(agent_id)
            .map(crate::agents::detect)
            .unwrap_or((None, None))
    })
}

/// 供 `pty.rs` 单行调用：按本次会话形态解析有效指令并执行严格系统级门禁，返回可注入 `claude_native` 的系统追加串。
pub(crate) fn resolve_claude_native_system_for_pty(
    agent: &str,
    profile: &crate::profiles::Profile,
    native: bool,
    is_resume_or_fork: bool,
    expanded_cwd: &str,
) -> Result<Option<String>, String> {
    let path_kind = if !native {
        InstructionPathKind::TerminalCompat
    } else if is_resume_or_fork {
        InstructionPathKind::ResumeOrFork
    } else {
        InstructionPathKind::NewChat
    };
    let acc_kind = if profile.account_type == crate::profiles::AccountType::Official {
        "official"
    } else {
        "api"
    };
    let (bin, ver) = detect_agent_fast(agent);
    let direct_ok = crate::direct_llm::target_from_profile(profile, None, None, false)
        .ok()
        .flatten()
        .is_some();
    let eff = resolve_effective_for_runtime(
        agent,
        Some(&profile.id),
        path_kind,
        acc_kind,
        bin.is_some(),
        ver.as_deref(),
        direct_ok,
        Some(Path::new(expanded_cwd)),
    )?;
    Ok((eff.delivery.mode == InstructionDeliveryMode::SystemAppend
        && !eff.combined_text.trim().is_empty())
    .then_some(eff.combined_text))
}

/// 保存后重写开着同步的全局指令，返回带最新同步信息的记录
fn synced_record(root: &Path, agent: &str) -> Result<AgentInstructionRecordDto, String> {
    global_sync::resync_live(root, Some(agent));
    let agent_id = validate_agent_id(agent)?;
    read_store_in(root)?
        .agents
        .remove(&agent_id)
        .ok_or_else(|| format!("未知的 Agent 标识：{agent_id}"))
}

// ===== Tauri 命令 =====

#[tauri::command]
pub async fn get_agent_instructions() -> Result<AgentInstructionStoreDto, String> {
    tauri::async_runtime::spawn_blocking(read_store)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_personal_instruction(body: String) -> Result<AgentInstructionStoreDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::storage::config_lock("agent-instructions")?;
        let path = default_store_path()?;
        let root = path.parent().ok_or("无效配置目录")?;
        save_personal_in(root, &body)?;
        global_sync::resync_live(root, None);
        read_store_in(root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_agent_instruction(
    agent: String,
    body: String,
    inherit_personal: bool,
    require_system_level: bool,
    version_label: Option<String>,
) -> Result<AgentInstructionRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::storage::config_lock("agent-instructions")?;
        let path = default_store_path()?;
        let root = path.parent().ok_or("无效配置目录")?;
        save_agent_in(
            root,
            &agent,
            &body,
            inherit_personal,
            require_system_level,
            version_label.as_deref(),
        )?;
        synced_record(root, &agent)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fork_agent_instruction_version(
    agent: String,
    source_version_id: Option<String>,
    new_label: String,
    override_body: Option<String>,
) -> Result<AgentInstructionRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::storage::config_lock("agent-instructions")?;
        let path = default_store_path()?;
        let root = path.parent().ok_or("无效配置目录")?;
        fork_agent_version_in(
            root,
            &agent,
            source_version_id.as_deref(),
            &new_label,
            override_body.as_deref(),
        )?;
        synced_record(root, &agent)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reset_agent_instruction_prev(
    agent: String,
    target_version_id: Option<String>,
) -> Result<AgentInstructionRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::storage::config_lock("agent-instructions")?;
        let path = default_store_path()?;
        let root = path.parent().ok_or("无效配置目录")?;
        reset_agent_prev_in(root, &agent, target_version_id.as_deref())?;
        synced_record(root, &agent)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_connection_instruction(
    profile_id: String,
    mode: ConnectionInstructionMode,
    body: String,
) -> Result<ConnectionInstructionOverrideDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::storage::config_lock("agent-instructions")?;
        let path = default_store_path()?;
        let root = path.parent().ok_or("无效配置目录")?;
        save_connection_override_in(root, &profile_id, mode, &body)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureFile {
        cases: Vec<FixtureCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureCase {
        name: String,
        agent: String,
        path_kind: InstructionPathKind,
        account_type: String,
        cli_installed: bool,
        cli_version: Option<String>,
        direct_api_eligible: bool,
        has_instruction_text: bool,
        has_repo_rules: bool,
        require_system_level: bool,
        expected_mode: InstructionDeliveryMode,
        expected_single_path: String,
        expected_strict_blocked: bool,
    }

    #[test]
    fn r13_v13a_v13b_channel_fixture_parity() {
        let raw = include_str!("../../tests/fixtures/agent-instruction-channels.json");
        let parsed: FixtureFile = serde_json::from_str(raw).expect("valid fixture json");
        assert!(parsed.cases.len() >= 15);
        for case in parsed.cases {
            let report = classify_instruction_delivery(&DeliveryClassifyInput {
                agent: &case.agent,
                path_kind: case.path_kind,
                account_type: &case.account_type,
                cli_installed: case.cli_installed,
                cli_version: case.cli_version.as_deref(),
                direct_api_eligible: case.direct_api_eligible,
                has_instruction_text: case.has_instruction_text,
                has_repo_rules: case.has_repo_rules,
                require_system_level: case.require_system_level,
            });
            assert_eq!(report.mode, case.expected_mode, "mode mismatch: {}", case.name);
            assert_eq!(
                report.single_path_id, case.expected_single_path,
                "single_path mismatch: {}",
                case.name
            );
            assert_eq!(
                report.strict_blocked, case.expected_strict_blocked,
                "strict_blocked mismatch: {}",
                case.name
            );
        }
    }

    #[test]
    fn r13_v13a_per_agent_isolation_and_version_lifecycle_zero_cli_writes() {
        let root_buf =
            std::env::temp_dir().join(format!("mesa-agent-inst-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root_buf).unwrap();
        let root = root_buf.as_path();

        // 修改 Agent A（codex）绝不影响 Agent B（claude-code），且只在 root 下生成 agent-instructions.json
        save_personal_in(root, "回答默认使用中文并保留关键英文学术术语").unwrap();
        let v1 = save_agent_in(
            root,
            "codex",
            "修改脚本前先说明涉及的数据表与验证方式",
            true,
            false,
            Some("初版规范"),
        )
        .unwrap();
        assert_eq!(v1.versions.len(), 1);

        let v2 = save_agent_in(
            root,
            "codex",
            "修改脚本前先列出输入输出表，完成后附上复现命令",
            true,
            true,
            Some("二版规范"),
        )
        .unwrap();
        assert_eq!(v2.versions.len(), 2);
        assert!(v2.require_system_level);

        let store_after = read_store_in(root).unwrap();
        let claude_rec = store_after.agents.get("claude-code").unwrap();
        assert_eq!(claude_rec.body, "", "修改 Codex 不影响 Claude Code");
        assert!(!claude_rec.require_system_level);

        // 复制为新版本
        let forked = fork_agent_version_in(
            root,
            "codex",
            Some(&v1.versions[0].id),
            "基于初版的严格分支",
            None,
        )
        .unwrap();
        assert_eq!(forked.versions.len(), 3);
        assert_eq!(forked.body, "修改脚本前先说明涉及的数据表与验证方式");

        // 重置到上一版本（回到 v2）
        let reset = reset_agent_prev_in(root, "codex", None).unwrap();
        assert_eq!(reset.body, "修改脚本前先列出输入输出表，完成后附上复现命令");

        // 连接级覆写：append 与 disable
        save_connection_override_in(
            root,
            "prof-corp",
            ConnectionInstructionMode::Append,
            "公司内网网关禁止外发未脱敏样本编号",
        )
        .unwrap();
        let store_conn = read_store_in(root).unwrap();
        let eff_append = compose_effective_instruction_in(
            &store_conn,
            "codex",
            Some("prof-corp"),
            InstructionPathKind::NewChat,
            "api",
            true,
            Some("0.165.0"),
            true,
            false,
        );
        assert!(eff_append.combined_text.contains("中文并保留关键英文"));
        assert!(eff_append.combined_text.contains("复现命令"));
        assert!(eff_append.combined_text.contains("未脱敏样本编号"));
        // Codex 普通对话开启了 require_system_level=true -> strict_blocked 必须为 true
        assert!(eff_append.delivery.strict_blocked);

        save_connection_override_in(root, "prof-clean", ConnectionInstructionMode::Disable, "")
            .unwrap();
        let store_dis = read_store_in(root).unwrap();
        let eff_dis = compose_effective_instruction_in(
            &store_dis,
            "codex",
            Some("prof-clean"),
            InstructionPathKind::NewChat,
            "api",
            true,
            Some("0.165.0"),
            true,
            false,
        );
        assert_eq!(eff_dis.combined_text, "", "停用本连接指令后不再叠加个人与 Agent 指令");
        assert!(!eff_dis.delivery.strict_blocked);

        // 目录内仅存在唯一文件 agent-instructions.json，不写任何外部 CLI 配置
        let files: Vec<_> = std::fs::read_dir(root)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(files, vec!["agent-instructions.json"]);
        let _ = std::fs::remove_dir_all(&root_buf);
    }
}
