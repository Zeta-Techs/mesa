//! 问它一句（不打断，2026-11-11 工作台版；2026-11-25 扩展到聊天页与全 10 家 Agent）：
//! 不打断正在干活的 Agent、也不污染原对话上下文，借当前对话记忆只读答一句（答完不落盘进原会话）。
//! - Claude Code：原生分叉——`-p --resume <会话> --fork-session --no-session-persistence`，接上完整记忆、只读工具、
//!   原会话一字节不动（ai::with_fork_session）。
//! - Codex / Kimi / Grok / Antigravity CLI：连同 Claude Code 共 5 家支持 `ai_inspect_readonly`（进程级只读查看工作区），
//!   用同家连接读脱敏后的对话记录副本（最近 4 万字）+ 卡内追问历史回答，不碰原会话（Codex `--ephemeral` 不落盘，Kimi/Grok 标 `internal`）。
//! - 其余 5 家（Gemini / Qwen / OpenCode / CodeBuddy / Cursor）：暂未开放可靠无头只读工具，
//!   自动借项目助手 / 全局默认 / 本机可用的上述 5 家只读连接读当前对话副本代答（`how = "delegate"`）；
//!   若本机未配置这 5 家中任意一家，则回落一次性纯文本调用按记录回答（`how = "text"`，不读写工作区文件）。
//! - 外发守门：所有路径在最终解析出实际连接与真实服务商后，均经单一不可绕过的 `outbound_gate` 校验项目外发策略，
//!   受限项目严禁在直连网关、代答或纯文本回退时发往未批准服务商；单次用户确认绑定实际连接与材料范围，回退须重过门。
use crate::profiles::{AccountType, Profile};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

pub const ASIDE_CANCELLED: &str = "ASIDE_CANCELLED";
pub const OUTBOUND_GATE_BLOCKED: &str = "OUTBOUND_GATE_BLOCKED";

enum ActiveAsideStream {
    Pending,
    Running(String),
    Flag(Arc<AtomicBool>),
    Cancelled,
}

fn active_streams() -> &'static Mutex<HashMap<String, ActiveAsideStream>> {
    static MAP: OnceLock<Mutex<HashMap<String, ActiveAsideStream>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

struct StreamGuard(Option<String>);
impl Drop for StreamGuard {
    fn drop(&mut self) {
        if let Some(id) = self.0.take() {
            active_streams().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        }
    }
}

fn sanitize_stream_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|id| !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .map(str::to_string)
}

fn is_stream_cancelled(stream_id: &Option<String>) -> bool {
    stream_id.as_ref().is_some_and(|id| {
        matches!(
            active_streams().lock().unwrap_or_else(|e| e.into_inner()).get(id),
            Some(ActiveAsideStream::Cancelled)
        )
    })
}

/// 停止正在进行的侧边提问：按 stream_id 终止对应后台 CLI 子进程树或常驻分叉回合
#[tauri::command]
pub fn chat_ask_aside_cancel(stream_id: String) -> bool {
    let key = stream_id.trim();
    if key.is_empty() {
        return false;
    }
    let mut run_to_stop: Option<String> = None;
    let mut flag_to_stop: Option<Arc<AtomicBool>> = None;
    {
        let mut map = active_streams().lock().unwrap_or_else(|e| e.into_inner());
        match map.get(key) {
            Some(ActiveAsideStream::Running(run_id)) => {
                run_to_stop = Some(run_id.clone());
                map.insert(key.to_string(), ActiveAsideStream::Cancelled);
            }
            Some(ActiveAsideStream::Flag(flag)) => {
                flag_to_stop = Some(flag.clone());
                map.insert(key.to_string(), ActiveAsideStream::Cancelled);
            }
            Some(ActiveAsideStream::Pending) => {
                map.insert(key.to_string(), ActiveAsideStream::Cancelled);
            }
            Some(ActiveAsideStream::Cancelled) => return true,
            None => return false,
        }
    }
    if let Some(flag) = flag_to_stop {
        flag.store(true, Ordering::Release);
    }
    if let Some(run_id) = run_to_stop {
        let _ = crate::process::cancel_capture(&run_id);
    }
    true
}

/// 记忆副本最多带这么多字（从最近的往前截）
const COPY_CAP: usize = 40_000;
const QUESTION_CAP: usize = 2_000;
/// 侧边浮卡内连续追问历史：最多保留最近 8 轮，总长封顶 12,000 字
const HISTORY_TURNS_CAP: usize = 8;
const HISTORY_CHARS_CAP: usize = 12_000;
/// 侧边对话按主会话持久化上限（单主会话最多 12 条线程、每条 20 轮、整文件 ≤ 256 KB）
const MAX_PERSISTED_THREADS: usize = 12;
const MAX_PERSISTED_TURNS_PER_THREAD: usize = 20;
const MAX_PERSISTED_FILE_BYTES: usize = 256 * 1024;
const MAX_PERSISTED_TITLE_CHARS: usize = 120;
const MAX_PERSISTED_TURN_TEXT_CHARS: usize = 16_000;

use crate::util::default_true;

/// 支持 `ai::ai_inspect_readonly` 进程级只读无头调用的 5 家 Agent
pub(crate) const NATIVE_INSPECT_AGENTS: &[&str] = &["claude-code", "codex", "kimi", "grok", "agy"];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AsideTurnInput {
    pub question: String,
    pub answer: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAskAsideReq {
    pub agent: String,
    pub session_id: Option<String>,
    pub file_path: Option<String>,
    pub profile_id: Option<String>,
    pub model: Option<String>,
    /// 侧边栏独立选定的回答连接（可选；为空时按自动 4 档策略分流）
    #[serde(default)]
    pub override_profile_id: Option<String>,
    /// 侧边栏独立选定的回答模型（可选；与 override_profile_id 配合使用）
    #[serde(default)]
    pub override_model: Option<String>,
    /// 本次只读提问选定的思考强度档位（可选；支持注入的通道按 combo_surface 校验后透传）
    #[serde(default)]
    pub effort: Option<String>,
    pub cwd: Option<String>,
    pub question: String,
    #[serde(default)]
    pub history: Vec<AsideTurnInput>,
    /// 会话文件尚未落盘时的兜底对话纯文本（后端仍会完整脱敏）
    pub fallback_transcript: Option<String>,
    /// 本次流式提问标识（用于推送 `aside-stream-<stream_id>` 与按 id 取消子进程）
    #[serde(default)]
    pub stream_id: Option<String>,
    /// 是否附带当前主对话上下文（默认 true；false 时走独立只读快问，不分叉原会话、不读主对话记录）
    #[serde(default = "default_true")]
    pub include_parent_context: bool,
    #[serde(default)]
    pub materials_only: bool,
    /// 可选的单次显式外发确认：严格绑定最终解析出的实际连接指纹与材料范围，任一回退变动即失效须重过门
    #[serde(default)]
    pub approved_outbound: Option<ApprovedOutboundDto>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedOutboundDto {
    pub target_key: String,
    pub material_scope: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedAsideTurnDto {
    pub id: String,
    pub question: String,
    pub answer: String,
    pub how: String,
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub responder_agent: Option<String>,
    #[serde(default)]
    pub responder_profile: Option<String>,
    #[serde(default)]
    pub responder_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedAsideModelOverrideDto {
    pub profile_id: String,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedAsideSourceDto {
    pub kind: String,
    pub label: String,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub page: Option<u32>,
    #[serde(default)]
    pub line: Option<u32>,
    #[serde(default)]
    pub end_line: Option<u32>,
    #[serde(default)]
    pub excerpt: String,
    #[serde(default)]
    pub source_stamp: Option<String>,
    #[serde(default)]
    pub parent_agent_id: Option<String>,
    #[serde(default)]
    pub parent_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedAsideThreadDto {
    pub id: String,
    pub title: String,
    pub turns: Vec<PersistedAsideTurnDto>,
    #[serde(default = "default_true")]
    pub include_parent_context: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_override: Option<PersistedAsideModelOverrideDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<PersistedAsideSourceDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsideAnswerDto {
    pub text: String,
    /// fork = Claude Code 原生分叉；copy = 同家只读记忆副本；delegate = 借只读连接代答；text = 仅按记录纯文本回答
    pub how: String,
    pub cost_usd: Option<f64>,
    pub responder_agent: Option<String>,
    pub responder_profile: Option<String>,
    pub responder_model: Option<String>,
}

fn agent_display_name(agent: &str) -> &str {
    match agent {
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "kimi" => "Kimi Code",
        "grok" => "Grok Build",
        "gemini" => "Gemini CLI",
        "qwen" => "Qwen Code",
        "opencode" => "OpenCode",
        "codebuddy" => "CodeBuddy Code",
        "cursor" => "Cursor CLI",
        "agy" => "Antigravity CLI",
        other => other,
    }
}

fn tail_chars(s: &str, cap: usize) -> String {
    let n = s.chars().count();
    if n <= cap {
        s.to_string()
    } else {
        format!("…（更早的略）\n{}", s.chars().skip(n - cap).collect::<String>())
    }
}

fn format_aside_history(history: &[AsideTurnInput]) -> String {
    let recent: Vec<&AsideTurnInput> = history
        .iter()
        .filter(|t| !t.question.trim().is_empty() && !t.answer.trim().is_empty())
        .rev()
        .take(HISTORY_TURNS_CAP)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if recent.is_empty() {
        return String::new();
    }
    let mut parts = Vec::with_capacity(recent.len());
    for turn in recent {
        parts.push(format!("问：{}\n答：{}", turn.question.trim(), turn.answer.trim()));
    }
    let body = tail_chars(&parts.join("\n\n"), HISTORY_CHARS_CAP);
    format!("\n\n===== 刚才在旁边已追问过的几句（均不进原对话）=====\n{body}\n===== 追问记录结束 =====")
}

#[cfg(test)]
pub(crate) fn fork_prompt(question: &str) -> String {
    fork_prompt_with_history(question, &[])
}

pub(crate) fn fork_prompt_with_history(question: &str, history: &[AsideTurnInput]) -> String {
    let hist = format_aside_history(history);
    format!(
        "（旁边有人借你这段记忆的副本问一句，答完这份副本就丢掉。你现在只能看、不能动手：不改文件、不跑会改动东西的命令，\
         也别答应去做什么——要你做事，他会回到原对话里说。用中文简短直接回答。）{hist}\n\n{}",
        question.trim()
    )
}

#[cfg(test)]
pub(crate) fn copy_prompt(transcript: &str, question: &str) -> String {
    copy_prompt_with_history(transcript, question, &[])
}

pub(crate) fn copy_prompt_with_history(
    transcript: &str,
    question: &str,
    history: &[AsideTurnInput],
) -> String {
    let hist = format_aside_history(history);
    format!(
        "下面是一段正在进行或已暂停的对话记录，你就是记录里那位 AI，这是你记忆的副本，答完就丢掉。\
         你现在只能看、不能动手：不改文件、不跑会改动东西的命令，也别答应去做什么——要你做事，他会回到原对话里说。\n\n\
         ===== 对话记录（最近的部分）=====\n{}\n===== 记录结束 ====={hist}\n\n旁边有人问你一句：{}\n用中文简短直接回答；记录里看不出来的就直说看不出来。",
        tail_chars(transcript, COPY_CAP),
        question.trim()
    )
}

pub(crate) fn delegate_prompt(
    source_agent: &str,
    transcript: &str,
    question: &str,
    history: &[AsideTurnInput],
    can_read_files: bool,
) -> String {
    let hist = format_aside_history(history);
    let scope = if can_read_files {
        "你可以只读查看工作目录里的文件来核对细节，但绝不能修改文件、也不能运行会改动状态的命令。"
    } else {
        "你这次只能根据下面的对话记录回答，不能读写或修改任何文件。"
    };
    let source_label = agent_display_name(source_agent);
    format!(
        "下面是一段用户与 {source_label} 的对话记录副本。用户在旁边提出一个不打断主对话的临时问题，请你以只读旁观者身份简短代答，答完即丢，不会写入原对话。{scope}\n\n\
         ===== 原对话记录（最近的部分）=====\n{}\n===== 记录结束 ====={hist}\n\n旁边有人问你一句：{}\n用中文简短直接回答；记录里看不出来的就直说看不出来。",
        tail_chars(transcript, COPY_CAP),
        question.trim()
    )
}

/// 不附带主对话上下文的独立只读快问提示词：省上下文额度且不被主对话话题干扰
pub(crate) fn standalone_prompt(
    question: &str,
    history: &[AsideTurnInput],
    can_read_files: bool,
) -> String {
    let hist = format_aside_history(history);
    let scope = if can_read_files {
        "你可以只读查看工作目录里的文件来核对细节，但绝不能修改文件、也不能运行会改动状态的命令。"
    } else {
        "你这次只能直接回答，不能读写或修改任何文件。"
    };
    format!(
        "用户在旁边发起了一个不附带主对话上下文的独立只读快问，答完不会写入主对话。{scope}{hist}\n\n问题：{}\n用中文简短直接回答。",
        question.trim()
    )
}

pub(crate) fn is_native_inspect_agent(agent: &str) -> bool {
    NATIVE_INSPECT_AGENTS.contains(&agent)
}

fn cli_installed_for(agent: &str) -> bool {
    crate::agents::binary_for(agent)
        .and_then(crate::agents::resolve_binary)
        .is_some()
}

/// 连接能否走内置直连只读代理（普通 API / 网关，免 CLI 冷启动、不限 5 家 CLI）
fn profile_direct_readonly_eligible(p: &Profile, model: Option<&str>) -> bool {
    crate::direct_llm::target_from_profile(p, model, None, false)
        .ok()
        .flatten()
        .is_some()
}

fn can_readonly_inspect(p: &Profile, model: Option<&str>) -> bool {
    profile_direct_readonly_eligible(p, model)
        || (is_native_inspect_agent(&p.agent) && cli_installed_for(&p.agent))
}

/// 在同家 Agent 里挑一条可用连接（显式 profile_id 优先，否则未停用的同家最近连接）
pub(crate) fn pick_same_agent_profile<'a>(
    profiles: &'a [Profile],
    agent: &str,
    explicit_id: Option<&str>,
    hidden: &HashSet<String>,
) -> Option<&'a Profile> {
    if let Some(id) = explicit_id.map(str::trim).filter(|v| !v.is_empty()) {
        if let Some(p) = profiles.iter().find(|p| p.id == id && p.agent == agent) {
            return Some(p);
        }
    }
    let visible: Vec<&Profile> = profiles
        .iter()
        .filter(|p| p.agent == agent && !hidden.contains(&p.id))
        .collect();
    visible
        .iter()
        .copied()
        .filter(|p| p.account_type != AccountType::Official)
        .max_by(|a, b| a.last_used_at.cmp(&b.last_used_at))
        .or_else(|| visible.iter().copied().max_by(|a, b| a.last_used_at.cmp(&b.last_used_at)))
        .or_else(|| {
            profiles
                .iter()
                .filter(|p| p.agent == agent)
                .max_by(|a, b| a.last_used_at.cmp(&b.last_used_at))
        })
}

/// 给其余 5 家挑代答只读连接：项目助手专属 → 全局 AI 专用 → 未停用最近使用的原生只读 5 家连接；
/// 同时按所命中的槽位带回其指定模型
pub(crate) fn pick_delegate_readonly_profile<'a, F>(
    profiles: &'a [Profile],
    fn_profile_id: Option<&str>,
    fn_model: Option<&str>,
    dedicated_id: Option<&str>,
    dedicated_model: Option<&str>,
    hidden: &HashSet<String>,
    is_installed: F,
) -> Option<(&'a Profile, Option<String>)>
where
    F: Fn(&str) -> bool,
{
    let usable = |p: &&Profile| is_native_inspect_agent(&p.agent) && is_installed(&p.agent);
    if let Some(id) = fn_profile_id.map(str::trim).filter(|v| !v.is_empty()) {
        if let Some(p) = profiles.iter().find(|p| p.id == id && usable(&p)) {
            let model = fn_model.map(str::trim).filter(|m| !m.is_empty()).map(str::to_string);
            return Some((p, model));
        }
    }
    if let Some(id) = dedicated_id.map(str::trim).filter(|v| !v.is_empty()) {
        if let Some(p) = profiles.iter().find(|p| p.id == id && usable(&p)) {
            let model = dedicated_model.map(str::trim).filter(|m| !m.is_empty()).map(str::to_string);
            return Some((p, model));
        }
    }
    let visible: Vec<&Profile> = profiles
        .iter()
        .filter(|p| !hidden.contains(&p.id) && usable(p))
        .collect();
    let picked = visible
        .iter()
        .copied()
        .filter(|p| p.account_type != AccountType::Official)
        .max_by(|a, b| a.last_used_at.cmp(&b.last_used_at))
        .or_else(|| visible.iter().copied().max_by(|a, b| a.last_used_at.cmp(&b.last_used_at)))
        .or_else(|| {
            profiles
                .iter()
                .filter(|p| usable(p))
                .max_by(|a, b| a.last_used_at.cmp(&b.last_used_at))
        })?;
    Some((picked, None))
}

fn resolve_transcript(
    agent: &str,
    session_id: Option<&str>,
    file_path: Option<&str>,
    fallback_transcript: Option<&str>,
) -> Option<String> {
    if let Some(md) = crate::sessions::session_markdown_with_path(agent, session_id, file_path) {
        return Some(md);
    }
    let fb = fallback_transcript.map(str::trim).filter(|s| !s.is_empty())?;
    Some(crate::sessions::redact_sensitive_text(fb))
}

fn infer_session_model(agent: &str, session_id: Option<&str>, explicit_model: Option<&str>) -> Option<String> {
    if let Some(m) = explicit_model.map(str::trim).filter(|s| !s.is_empty()) {
        if m != "<synthetic>" && m != crate::agents::KIMI_ENV_MODEL_ALIAS {
            return Some(m.to_string());
        }
    }
    let sid = session_id.map(str::trim).filter(|s| !s.is_empty())?;
    crate::usage::session_models(agent, sid)
        .into_iter()
        .filter(|m| m != "<synthetic>" && m != crate::agents::KIMI_ENV_MODEL_ALIAS)
        .last()
        .or_else(|| crate::sessions::launch_model_of(agent, sid))
}

/// 校验侧边提问显式选定的连接是否存在（纯函数，便于无 I/O 单测与复用）
pub(crate) fn resolve_override_profile<'a>(
    profiles: &'a [Profile],
    override_profile_id: Option<&str>,
) -> Result<Option<&'a Profile>, String> {
    let Some(ov_id) = override_profile_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let found = profiles
        .iter()
        .find(|p| p.id == ov_id)
        .ok_or_else(|| "侧边提问所选连接已不存在，请重新选择或切回「自动跟随」".to_string())?;
    Ok(Some(found))
}

// ===== 全路径统一外发守门（R10：在最终解析出实际连接与真实服务商后拦截） =====

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AsideMaterialScope {
    StandaloneText,
    StandaloneWorkspace,
    ParentTranscriptText,
    ParentTranscriptWorkspace,
    ParentSessionForkWorkspace,
}

impl AsideMaterialScope {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::StandaloneText => "standalone_text",
            Self::StandaloneWorkspace => "standalone_workspace",
            Self::ParentTranscriptText => "parent_transcript_text",
            Self::ParentTranscriptWorkspace => "parent_transcript_workspace",
            Self::ParentSessionForkWorkspace => "parent_session_fork_workspace",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::StandaloneText => "独立快问（纯文本）",
            Self::StandaloneWorkspace => "独立快问（只读工作区）",
            Self::ParentTranscriptText => "附主对话记录（纯文本）",
            Self::ParentTranscriptWorkspace => "附主对话记录（只读工作区）",
            Self::ParentSessionForkWorkspace => "主会话分叉（只读工作区）",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedOutboundTarget {
    pub source_id: Option<String>,
    pub gateway_id: Option<String>,
    pub agent: Option<String>,
    pub display_name: String,
    pub host: Option<String>,
    /// 规范化后的真实服务商键：`vendor:<厂商>`、`host:<主机>` 或 `"unknown"`（未知一律按受限拦截）
    pub provider_key: String,
}

impl ResolvedOutboundTarget {
    pub(crate) fn unknown() -> Self {
        Self {
            source_id: None,
            gateway_id: None,
            agent: None,
            display_name: "未知连接".into(),
            host: None,
            provider_key: "unknown".into(),
        }
    }

    pub(crate) fn from_profile(profile: &Profile, selected_model: Option<&str>) -> Self {
        let mut effective = profile.clone();
        crate::combo::apply_to_profile(&mut effective, selected_model);
        let raw_url = effective
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| custom_base_url_from_env(&effective.extra_env));
        let (host, provider_key) = if let Some(url) = raw_url {
            match extract_url_host(url) {
                Some(h) => {
                    let key = canonical_provider_for_host(&h);
                    (Some(h), key)
                }
                None => (None, "unknown".to_string()),
            }
        } else if let Some(vendor) = official_vendor_for_agent(&effective.agent) {
            (
                official_host_for_vendor(vendor).map(str::to_string),
                format!("vendor:{vendor}"),
            )
        } else {
            (None, "unknown".to_string())
        };
        Self {
            source_id: Some(effective.id.clone()),
            gateway_id: effective.gateway_id.clone().filter(|s| !s.trim().is_empty()),
            agent: Some(effective.agent.clone()),
            display_name: if effective.name.trim().is_empty() {
                effective.id.clone()
            } else {
                effective.name.clone()
            },
            host,
            provider_key,
        }
    }

    pub(crate) fn from_direct_target(target: &crate::direct_llm::DirectTarget) -> Self {
        let (host, provider_key) = match extract_url_host(&target.base_url) {
            Some(h) => {
                let key = canonical_provider_for_host(&h);
                (Some(h), key)
            }
            None => (None, "unknown".to_string()),
        };
        let gateway_id = crate::direct_llm::parse_direct_gateway_id(&target.source_id)
            .map(str::to_string);
        Self {
            source_id: Some(target.source_id.clone()),
            gateway_id,
            agent: Some(target.usage_agent.clone()),
            display_name: target.display_name.clone(),
            host,
            provider_key,
        }
    }

    pub(crate) fn binding_key(&self) -> String {
        format!(
            "{}|{}|{}",
            self.provider_key,
            self.source_id.as_deref().unwrap_or("unknown"),
            self.host.as_deref().unwrap_or("")
        )
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct OutboundPolicyRules {
    pub allow_same_provider: bool,
    pub allow_providers: Vec<String>,
    pub allow_hosts: Vec<String>,
    pub allow_profile_ids: Vec<String>,
    pub allow_gateway_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OutboundPolicy {
    Unrestricted,
    Restricted(OutboundPolicyRules),
    Corrupt(String),
}

struct OutboundGateCtx<'a> {
    policy: OutboundPolicy,
    origin_provider: Option<String>,
    approval: Option<&'a ApprovedOutboundDto>,
}

fn custom_base_url_from_env(env: &HashMap<String, String>) -> Option<&str> {
    for key in [
        "ANTHROPIC_BASE_URL",
        "OPENAI_BASE_URL",
        "OPENAI_API_BASE",
        "GEMINI_API_BASE_URL",
        "GOOGLE_GEMINI_BASE_URL",
        "KIMI_BASE_URL",
        "XAI_BASE_URL",
        "DEEPSEEK_BASE_URL",
    ] {
        if let Some(v) = env.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
            return Some(v);
        }
    }
    None
}

fn extract_url_host(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else if trimmed.contains("://") {
        return None;
    } else {
        ("https", trimmed)
    };
    let authority = rest.split(['/', '?', '#']).next()?.trim();
    if authority.is_empty() {
        return None;
    }
    let host_port = authority.rsplit('@').next()?.trim();
    if host_port.is_empty() || host_port.chars().any(char::is_whitespace) {
        return None;
    }
    let lower = host_port.to_ascii_lowercase();
    let normalized = if scheme == "https" {
        lower.strip_suffix(":443").unwrap_or(&lower)
    } else {
        lower.strip_suffix(":80").unwrap_or(&lower)
    };
    if normalized.is_empty() || normalized.starts_with(':') {
        return None;
    }
    Some(normalized.to_string())
}

fn host_without_port(host: &str) -> &str {
    if host.starts_with('[') {
        host.split(']').next().map(|s| s.trim_start_matches('[')).unwrap_or(host)
    } else {
        host.split(':').next().unwrap_or(host)
    }
}

fn canonical_provider_for_host(host: &str) -> String {
    match host_without_port(host) {
        "api.anthropic.com" => "vendor:anthropic".into(),
        "api.openai.com" | "chatgpt.com" => "vendor:openai".into(),
        "api.moonshot.cn" | "api.moonshot.ai" | "api.kimi.com" => "vendor:moonshot".into(),
        "api.x.ai" => "vendor:xai".into(),
        "generativelanguage.googleapis.com" | "cloudcode-pa.googleapis.com" => "vendor:google".into(),
        "dashscope.aliyuncs.com" | "dashscope-intl.aliyuncs.com" => "vendor:aliyun".into(),
        "api.deepseek.com" => "vendor:deepseek".into(),
        "open.bigmodel.cn" | "api.z.ai" => "vendor:zhipu".into(),
        "api.cursor.sh" | "api2.cursor.sh" => "vendor:cursor".into(),
        _ => format!("host:{host}"),
    }
}

fn official_vendor_for_agent(agent: &str) -> Option<&'static str> {
    match agent.trim().to_ascii_lowercase().as_str() {
        "claude-code" | "claude" | "anthropic" => Some("anthropic"),
        "codex" | "openai" => Some("openai"),
        "kimi" | "moonshot" => Some("moonshot"),
        "grok" | "xai" => Some("xai"),
        "gemini" | "agy" | "google" => Some("google"),
        "qwen" | "aliyun" | "dashscope" => Some("aliyun"),
        "cursor" => Some("cursor"),
        "codebuddy" | "tencent" => Some("tencent"),
        "deepseek" => Some("deepseek"),
        "zhipu" | "glm" => Some("zhipu"),
        _ => None,
    }
}

fn official_host_for_vendor(vendor: &str) -> Option<&'static str> {
    match vendor {
        "anthropic" => Some("api.anthropic.com"),
        "openai" => Some("api.openai.com"),
        "moonshot" => Some("api.moonshot.cn"),
        "xai" => Some("api.x.ai"),
        "google" => Some("generativelanguage.googleapis.com"),
        "aliyun" => Some("dashscope.aliyuncs.com"),
        "cursor" => Some("api.cursor.sh"),
        "deepseek" => Some("api.deepseek.com"),
        "zhipu" => Some("open.bigmodel.cn"),
        _ => None,
    }
}

fn normalize_policy_provider(raw: &str) -> Option<String> {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    if s.starts_with("vendor:") || s.starts_with("host:") {
        return Some(s);
    }
    if let Some(vendor) = official_vendor_for_agent(&s) {
        return Some(format!("vendor:{vendor}"));
    }
    if s.contains("://") || s.contains('.') || s.contains(':') {
        return extract_url_host(&s).map(|h| canonical_provider_for_host(&h));
    }
    Some(format!("vendor:{s}"))
}

fn normalize_policy_host(raw: &str) -> Option<String> {
    extract_url_host(raw)
}

fn normalize_gateway_id(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    Some(s.strip_prefix("gw:").unwrap_or(s).to_string())
}

fn read_toml_string_list(table: &toml::Value, key: &str) -> Vec<String> {
    table
        .get(key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn parse_outbound_policy_toml(text: &str) -> Result<OutboundPolicy, String> {
    let val: toml::Value = toml::from_str(text).map_err(|e| format!("project.toml 格式损坏: {e}"))?;
    let outbound = val.get("outbound");
    let security = val.get("security");

    let mut allow_providers: Vec<String> = Vec::new();
    let mut allow_hosts: Vec<String> = Vec::new();
    let mut allow_profile_ids: Vec<String> = Vec::new();
    let mut allow_gateway_ids: Vec<String> = Vec::new();

    for tbl in [outbound, security].into_iter().flatten() {
        for raw in read_toml_string_list(tbl, "allow_providers")
            .into_iter()
            .chain(read_toml_string_list(tbl, "allowed_providers"))
            .chain(read_toml_string_list(tbl, "provider_lock"))
        {
            if let Some(norm) = normalize_policy_provider(&raw) {
                allow_providers.push(norm);
            }
        }
        if let Some(single) = tbl.get("provider_lock").and_then(|v| v.as_str()) {
            if let Some(norm) = normalize_policy_provider(single) {
                allow_providers.push(norm);
            }
        }
        for raw in read_toml_string_list(tbl, "allow_hosts")
            .into_iter()
            .chain(read_toml_string_list(tbl, "allowed_hosts"))
        {
            if let Some(h) = normalize_policy_host(&raw) {
                allow_hosts.push(h);
            }
        }
        allow_profile_ids.extend(read_toml_string_list(tbl, "allow_profile_ids"));
        allow_profile_ids.extend(read_toml_string_list(tbl, "allowed_profile_ids"));
        for raw in read_toml_string_list(tbl, "allow_gateway_ids")
            .into_iter()
            .chain(read_toml_string_list(tbl, "allowed_gateway_ids"))
        {
            if let Some(id) = normalize_gateway_id(&raw) {
                allow_gateway_ids.push(id);
            }
        }
    }

    let mode_restricted = outbound
        .and_then(|t| t.get("mode"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .is_some_and(|m| matches!(m.as_str(), "restricted" | "same_provider" | "allowlist" | "strict"));

    let bool_flag = |tbl: Option<&toml::Value>, key: &str| {
        tbl.and_then(|t| t.get(key))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    };
    let explicit_restricted = val.get("restricted").and_then(|v| v.as_bool()).unwrap_or(false)
        || val.get("confidential").and_then(|v| v.as_bool()).unwrap_or(false)
        || bool_flag(outbound, "restricted")
        || bool_flag(outbound, "confidential")
        || bool_flag(security, "restricted")
        || bool_flag(security, "confidential")
        || mode_restricted;

    // SSH 节点入口已撤（2026-12-25），但写过这张名单的项目仍按受限处理，不因撤功能变成不设限
    let has_ssh_allowlist = outbound
        .is_some_and(|tbl| !read_toml_string_list(tbl, "allowed_ssh_nodes").is_empty());
    let has_allowlist = has_ssh_allowlist
        || !allow_providers.is_empty()
        || !allow_hosts.is_empty()
        || !allow_profile_ids.is_empty()
        || !allow_gateway_ids.is_empty();

    if !explicit_restricted && !has_allowlist {
        return Ok(OutboundPolicy::Unrestricted);
    }

    let explicit_same_provider = outbound
        .and_then(|t| t.get("allow_same_provider"))
        .and_then(|v| v.as_bool())
        .or_else(|| {
            security
                .and_then(|t| t.get("allow_same_provider"))
                .and_then(|v| v.as_bool())
        });
    let allow_same_provider = explicit_same_provider.unwrap_or(!has_allowlist);

    Ok(OutboundPolicy::Restricted(OutboundPolicyRules {
        allow_same_provider,
        allow_providers,
        allow_hosts,
        allow_profile_ids,
        allow_gateway_ids,
    }))
}

fn resolve_project_config_path(cwd: Option<&Path>) -> Option<PathBuf> {
    let dir = cwd?;
    if !dir.is_dir() {
        return None;
    }
    // 处于 Git worktree 内时优先读主仓 `.ccode/project.toml`，防止隔离副本弱化项目外发策略
    let repo_root = crate::coding::repo_path_for_worktree(&dir.to_string_lossy()).map(PathBuf::from);
    for ancestor in repo_root.as_deref().unwrap_or(dir).ancestors() {
        let cfg = ancestor.join(".ccode").join("project.toml");
        if cfg.is_file() {
            return Some(cfg);
        }
    }
    None
}

pub(crate) fn load_outbound_policy(cwd: Option<&Path>) -> OutboundPolicy {
    let Some(cfg_path) = resolve_project_config_path(cwd) else {
        return OutboundPolicy::Unrestricted;
    };
    match std::fs::read_to_string(&cfg_path) {
        Ok(text) => match parse_outbound_policy_toml(&text) {
            Ok(policy) => policy,
            Err(reason) => OutboundPolicy::Corrupt(reason),
        },
        Err(e) => OutboundPolicy::Corrupt(format!("读取 project.toml 失败: {e}")),
    }
}

pub(crate) fn resolve_origin_provider(profiles: &[Profile], req: &ChatAskAsideReq) -> Option<String> {
    if let Some(pid) = req.profile_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let prof = profiles.iter().find(|p| p.id == pid)?;
        let resolved = ResolvedOutboundTarget::from_profile(prof, req.model.as_deref());
        return (resolved.provider_key != "unknown").then_some(resolved.provider_key);
    }
    official_vendor_for_agent(&req.agent).map(|v| format!("vendor:{v}"))
}

/// 单一不可绕过的侧边问答外发守门：在最终解析出实际连接与真实服务商之后调用。
/// 受限项目未命中白名单（且无匹配实际连接与材料范围的显式确认）时直接阻断外发。
pub(crate) fn outbound_gate(
    policy: &OutboundPolicy,
    origin_provider: Option<&str>,
    target: &ResolvedOutboundTarget,
    scope: AsideMaterialScope,
    approval: Option<&ApprovedOutboundDto>,
) -> Result<(), String> {
    match policy {
        OutboundPolicy::Unrestricted => Ok(()),
        OutboundPolicy::Corrupt(reason) => Err(format!(
            "{OUTBOUND_GATE_BLOCKED}: 项目外发策略不可读，已按受限拦截本次侧边提问（{reason}）"
        )),
        OutboundPolicy::Restricted(rules) => {
            if let Some(app) = approval {
                if target.provider_key != "unknown"
                    && app.target_key == target.binding_key()
                    && app.material_scope == scope.as_str()
                {
                    return Ok(());
                }
            }

            let matched_profile = target
                .source_id
                .as_deref()
                .is_some_and(|id| rules.allow_profile_ids.iter().any(|a| a == id));
            let matched_gateway = target
                .gateway_id
                .as_deref()
                .and_then(normalize_gateway_id)
                .is_some_and(|gid| rules.allow_gateway_ids.iter().any(|a| a == &gid))
                || target
                    .source_id
                    .as_deref()
                    .and_then(|id| id.strip_prefix("gw:"))
                    .and_then(normalize_gateway_id)
                    .is_some_and(|gid| rules.allow_gateway_ids.iter().any(|a| a == &gid));
            if matched_profile || matched_gateway {
                return Ok(());
            }

            if target.provider_key == "unknown" {
                return Err(format!(
                    "{OUTBOUND_GATE_BLOCKED}: 受限科研项目无法识别本次侧边问答的真实服务商（连接：{}，范围：{}），已拒绝外发",
                    target.display_name,
                    scope.label()
                ));
            }

            let matched_host = target.host.as_deref().is_some_and(|h| {
                rules
                    .allow_hosts
                    .iter()
                    .any(|allowed| allowed == h || allowed == host_without_port(h))
            });
            let matched_provider = rules
                .allow_providers
                .iter()
                .any(|allowed| allowed == &target.provider_key);
            let matched_same_provider = rules.allow_same_provider
                && origin_provider
                    .filter(|orig| *orig != "unknown")
                    .is_some_and(|orig| orig == target.provider_key);

            if matched_host || matched_provider || matched_same_provider {
                return Ok(());
            }

            Err(format!(
                "{OUTBOUND_GATE_BLOCKED}: 当前受限科研项目不允许将侧边问答发往未批准服务商（实际连接：{}，服务商：{}，范围：{}，指纹：{}）",
                target.display_name,
                target.provider_key,
                scope.label(),
                target.binding_key()
            ))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn gated_inspect_readonly(
    gate: &OutboundGateCtx<'_>,
    target: &ResolvedOutboundTarget,
    scope: AsideMaterialScope,
    profiles: Vec<Profile>,
    profile_id: Option<String>,
    model: Option<String>,
    cwd: &Path,
    extra_dirs: &[String],
    prompt: String,
    effort: Option<&str>,
    on_line: Option<&mut dyn FnMut(&str)>,
    cost_out: Option<&mut Option<f64>>,
    images: &[String],
) -> Result<String, String> {
    outbound_gate(&gate.policy, gate.origin_provider.as_deref(), target, scope, gate.approval)?;
    crate::ai::ai_inspect_readonly(
        profiles,
        profile_id,
        model,
        cwd,
        extra_dirs,
        prompt,
        effort,
        on_line,
        cost_out,
        images,
    )
}

#[allow(clippy::too_many_arguments)]
fn gated_prompt_text(
    gate: &OutboundGateCtx<'_>,
    target: &ResolvedOutboundTarget,
    scope: AsideMaterialScope,
    profiles: Vec<Profile>,
    profile_id: Option<String>,
    model: Option<String>,
    fn_key: Option<&str>,
    prompt: String,
    effort: Option<&str>,
    on_line: Option<&mut dyn FnMut(&str)>,
    cost_out: Option<&mut Option<f64>>,
) -> Result<String, String> {
    outbound_gate(&gate.policy, gate.origin_provider.as_deref(), target, scope, gate.approval)?;
    crate::ai::ai_prompt_impl_full(
        profiles,
        profile_id,
        model,
        fn_key,
        prompt,
        effort,
        on_line,
        cost_out,
    )
}

#[allow(clippy::too_many_arguments)]
fn resolve_fallback_text_target(
    profiles: &[Profile],
    settings: &crate::settings::AppSettingsDto,
    hidden: &HashSet<String>,
    req: &ChatAskAsideReq,
    session_id: Option<&str>,
    fn_profile: Option<&str>,
    fn_model: Option<&str>,
    req_effort: Option<&str>,
) -> (Option<String>, Option<String>, Option<Profile>, ResolvedOutboundTarget) {
    let fallback_profile = fn_profile
        .and_then(|id| profiles.iter().find(|p| p.id == id))
        .or_else(|| {
            settings
                .ai_profile_id
                .as_deref()
                .and_then(|id| profiles.iter().find(|p| p.id == id))
        })
        .or_else(|| {
            req.profile_id
                .as_deref()
                .and_then(|id| profiles.iter().find(|p| p.id == id))
        })
        .cloned();
    if let Some(p) = fallback_profile {
        let explicit_id = Some(p.id.clone());
        let text_model = if explicit_id.as_deref() == req.profile_id.as_deref() {
            infer_session_model(&req.agent, session_id, req.model.as_deref())
        } else if explicit_id.as_deref() == fn_profile {
            fn_model.map(str::to_string)
        } else {
            None
        };
        let target = ResolvedOutboundTarget::from_profile(&p, text_model.as_deref());
        return (explicit_id, text_model, Some(p), target);
    }
    if let Ok(Some(gw)) = crate::ai::resolve_direct_gateway_choice(
        settings,
        None,
        None,
        Some("project-assistant"),
        req_effort,
        false,
    ) {
        let target = ResolvedOutboundTarget::from_direct_target(&gw);
        return (Some(gw.source_id), Some(gw.model), None, target);
    }
    if let Ok(p) = crate::ai::resolve_profile_from(
        profiles.to_vec(),
        None,
        fn_profile.map(str::to_string),
        settings.ai_profile_id.clone(),
        hidden,
    ) {
        let target = ResolvedOutboundTarget::from_profile(&p, None);
        return (Some(p.id.clone()), None, Some(p), target);
    }
    (None, None, None, ResolvedOutboundTarget::unknown())
}

/// 尝试复用主对话已常驻的 Codex `app-server` 发起 `ephemeral + read-only` 线程分叉：
/// 返回 `Some(Result)` 表示已由该通道处理（成功、报错或取消）；返回 `None` 表示不可复用，调用方静默回落 `codex exec --ephemeral`。
#[allow(clippy::too_many_arguments)]
fn try_codex_app_server_fork(
    gate: &OutboundGateCtx<'_>,
    stream_id: &Option<String>,
    sid: &str,
    cwd: &Path,
    profile: &Profile,
    model: Option<String>,
    question: &str,
    history: &[AsideTurnInput],
    on_update: Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)>,
) -> Option<Result<AsideAnswerDto, String>> {
    let srv = crate::chat_channel::codex_server_for_session(sid)?;
    if !srv.has_rollout {
        return None;
    }
    let effective_model = model
        .or_else(|| srv.model.clone())
        .or_else(|| profile.models.first().cloned());
    let target = ResolvedOutboundTarget::from_profile(profile, effective_model.as_deref());
    if let Err(err) = outbound_gate(
        &gate.policy,
        gate.origin_provider.as_deref(),
        &target,
        AsideMaterialScope::ParentSessionForkWorkspace,
        gate.approval,
    ) {
        return Some(Err(err));
    }
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(id) = stream_id {
        let mut map = active_streams().lock().unwrap_or_else(|e| e.into_inner());
        if matches!(map.get(id), Some(ActiveAsideStream::Cancelled)) {
            return Some(Err(ASIDE_CANCELLED.into()));
        }
        map.insert(id.clone(), ActiveAsideStream::Flag(cancel.clone()));
    }
    let prompt = crate::sessions::redact_sensitive_text(&fork_prompt_with_history(question, history));
    let req = crate::chat_channel::CodexAsideForkReq {
        port: srv.port,
        token: srv.token,
        thread_id: sid.to_string(),
        cwd: cwd.to_string_lossy().into_owned(),
        model: effective_model.clone(),
        prompt,
    };
    match crate::chat_channel::codex_ephemeral_fork_ask(req, cancel, on_update) {
        Ok(ans) => {
            let cost = crate::usage::events_cost_usd(&ans.events);
            if !ans.events.is_empty() {
                if let Err(e) = crate::usage::record_ephemeral_usage(
                    "codex",
                    &format!("ephemeral-aside-{}", uuid::Uuid::new_v4()),
                    &cwd.to_string_lossy(),
                    profile.account_type == AccountType::Official,
                    &ans.events,
                ) {
                    eprintln!("[ask_aside] {e}");
                }
            }
            Some(Ok(AsideAnswerDto {
                text: crate::sessions::redact_sensitive_text(ans.text.trim()),
                how: "fork".into(),
                cost_usd: cost,
                responder_agent: Some(profile.agent.clone()),
                responder_profile: Some(profile.name.clone()),
                responder_model: effective_model,
            }))
        }
        Err(crate::chat_channel::CodexForkError::Cancelled) => Some(Err(ASIDE_CANCELLED.into())),
        Err(crate::chat_channel::CodexForkError::Failed(e)) => Some(Err(e)),
        Err(crate::chat_channel::CodexForkError::Fallback(reason)) => {
            eprintln!("[ask_aside] codex app-server fork 回落: {reason}");
            if let Some(id) = stream_id {
                let mut map = active_streams().lock().unwrap_or_else(|e| e.into_inner());
                if !matches!(map.get(id), Some(ActiveAsideStream::Cancelled)) {
                    map.insert(id.clone(), ActiveAsideStream::Pending);
                }
            }
            None
        }
    }
}

fn execute_aside(
    profiles: Vec<Profile>,
    req: ChatAskAsideReq,
    mut on_update: Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)>,
) -> Result<AsideAnswerDto, String> {
    let valid_stream_id = sanitize_stream_id(req.stream_id.as_deref());
    if let Some(id) = &valid_stream_id {
        active_streams()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), ActiveAsideStream::Pending);
    }
    let _stream_guard = StreamGuard(valid_stream_id.clone());

    let question: String = req.question.trim().chars().take(QUESTION_CAP).collect();
    if question.is_empty() {
        return Err("先写一句要问的".to_string());
    }
    let settings = crate::settings::read_current_checked()?;
    let hidden: HashSet<String> = settings
        .hidden_profiles
        .clone()
        .unwrap_or_default()
        .into_iter()
        .collect();
    let session_id = req.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let cwd_path: Option<PathBuf> = req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir());

    // Codex 优先快路径：仅附带主对话上下文且主对话常驻私有 `app-server` 时，直接同进程 `thread/fork (ephemeral + read-only)`，零冷启动、保留完整上下文
    if !req.materials_only && req.include_parent_context && req.agent == "codex" {
        if let (Some(cwd), Some(sid)) = (cwd_path.as_deref(), session_id) {
            let override_prof = resolve_override_profile(&profiles, req.override_profile_id.as_deref())?.cloned();
            let can_reuse = match &override_prof {
                Some(ov) => {
                    ov.agent == "codex"
                        && req.profile_id.as_deref().is_some_and(|pid| pid == ov.id)
                }
                None => true,
            };
            if can_reuse {
                let target_prof = override_prof.or_else(|| {
                    pick_same_agent_profile(&profiles, "codex", req.profile_id.as_deref(), &hidden).cloned()
                });
                if let Some(prof) = target_prof {
                    let req_model = if req.override_profile_id.as_deref().is_some_and(|s| !s.trim().is_empty()) {
                        req.override_model
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    } else {
                        infer_session_model("codex", Some(sid), req.model.as_deref())
                    };
                    let has_cb = on_update.is_some();
                    let mut fork_cb = |u: crate::project_assistant::StreamUpdate| {
                        if let Some(cb) = on_update.as_deref_mut() {
                            cb(u);
                        }
                    };
                    let fork_on_update: Option<&mut (dyn FnMut(crate::project_assistant::StreamUpdate) + '_)> =
                        if has_cb { Some(&mut fork_cb) } else { None };
                    let gate = OutboundGateCtx {
                        policy: load_outbound_policy(Some(cwd)),
                        origin_provider: resolve_origin_provider(&profiles, &req),
                        approval: req.approved_outbound.as_ref(),
                    };
                    if let Some(res) = try_codex_app_server_fork(
                        &gate,
                        &valid_stream_id,
                        sid,
                        cwd,
                        &prof,
                        req_model,
                        &question,
                        &req.history,
                        fork_on_update,
                    ) {
                        return res;
                    }
                }
            }
        }
    }

    let streaming = on_update.is_some();
    let root_hint = req.cwd.as_deref().map(str::trim).unwrap_or("").to_string();
    let mut stream = streaming.then(|| crate::project_assistant::StreamState::new(root_hint));
    let mut line_cb = |line: &str| {
        if let (Some(state), Some(cb)) = (stream.as_mut(), on_update.as_deref_mut()) {
            if let Some(update) = state.handle_line(line) {
                cb(update);
            }
        }
    };
    let hook_id = valid_stream_id.clone();
    let hook: Box<dyn Fn(&str)> = Box::new(move |run_id: &str| {
        let Some(id) = &hook_id else { return };
        let should_cancel = {
            let mut map = active_streams().lock().unwrap_or_else(|e| e.into_inner());
            match map.get(id) {
                Some(ActiveAsideStream::Cancelled) => true,
                Some(_) => {
                    map.insert(id.clone(), ActiveAsideStream::Running(run_id.to_string()));
                    false
                }
                None => false,
            }
        };
        if should_cancel {
            let _ = crate::process::cancel_capture(run_id);
        }
    });
    let on_line: Option<&mut dyn FnMut(&str)> = if streaming { Some(&mut line_cb) } else { None };
    let res = crate::ai::with_run_hook(hook, || execute_aside_inner(profiles, req, on_line));
    if is_stream_cancelled(&valid_stream_id) {
        return Err(ASIDE_CANCELLED.into());
    }
    res
}

fn execute_aside_inner(
    profiles: Vec<Profile>,
    req: ChatAskAsideReq,
    on_line: Option<&mut dyn FnMut(&str)>,
) -> Result<AsideAnswerDto, String> {
    let question: String = req.question.trim().chars().take(QUESTION_CAP).collect();
    if question.is_empty() {
        return Err("先写一句要问的".to_string());
    }
    let settings = crate::settings::read_current_checked()?;
    let hidden: HashSet<String> = settings
        .hidden_profiles
        .clone()
        .unwrap_or_default()
        .into_iter()
        .collect();
    let session_id = req.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let file_path = req.file_path.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let cwd_path: Option<PathBuf> = req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir());

    if req.materials_only && cwd_path.is_none() {
        return Err("找不到段落反馈所属的项目目录，请回到原项目后重试。".into());
    }
    let mut cost: Option<f64> = None;
    let req_effort = req.effort.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let gate = OutboundGateCtx {
        policy: load_outbound_policy(cwd_path.as_deref()),
        origin_provider: resolve_origin_provider(&profiles, &req),
        approval: req.approved_outbound.as_ref(),
    };

    if req.materials_only {
        return execute_aside_excerpt(&gate, &profiles, &settings, &req, &question, on_line);
    }

    // 不附带主对话上下文（独立只读快问）：跳过分叉与主对话副本读取，仅送侧聊历史与当前问题
    if !req.include_parent_context {
        return execute_aside_standalone(
            &gate,
            profiles,
            &req,
            &question,
            &settings,
            &hidden,
            session_id,
            cwd_path.as_deref(),
            req_effort,
            on_line,
        );
    }

    // 路径 0：用户在侧边提问栏显式选择了自己的连接 / 模型
    if let Some(ov_prof) = resolve_override_profile(&profiles, req.override_profile_id.as_deref())?.cloned() {
        let ov_model = req
            .override_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        // 选的是同为 Claude Code 的连接且原会话有 session_id：直接用新模型走原生无落盘分叉
        if ov_prof.agent == "claude-code" && req.agent == "claude-code" && cli_installed_for("claude-code") {
            if let (Some(cwd), Some(sid)) = (cwd_path.as_deref(), session_id) {
                let prompt = crate::sessions::redact_sensitive_text(&fork_prompt_with_history(
                    &question,
                    &req.history,
                ));
                let used_model = ov_model.clone().or_else(|| ov_prof.models.first().cloned());
                let target = ResolvedOutboundTarget::from_profile(&ov_prof, used_model.as_deref());
                let raw = crate::ai::with_fork_session(sid.to_string(), || {
                    gated_inspect_readonly(
                        &gate,
                        &target,
                        AsideMaterialScope::ParentSessionForkWorkspace,
                        profiles.clone(),
                        Some(ov_prof.id.clone()),
                        ov_model.clone(),
                        cwd,
                        &[],
                        prompt,
                        req_effort,
                        on_line,
                        Some(&mut cost),
                        &[],
                    )
                })?;
                return Ok(AsideAnswerDto {
                    text: crate::sessions::redact_sensitive_text(raw.trim()),
                    how: "fork".into(),
                    cost_usd: cost,
                    responder_agent: Some(ov_prof.agent),
                    responder_profile: Some(ov_prof.name),
                    responder_model: used_model,
                });
            }
        }

        let transcript = resolve_transcript(
            &req.agent,
            session_id,
            file_path,
            req.fallback_transcript.as_deref(),
        )
        .ok_or_else(|| "还没读到这段对话的记录：先发一句再问".to_string())?;

        // 选的是支持只读查看（直连只读引擎或原生只读 5 家）且目录有效：走只读查看工作区
        if can_readonly_inspect(&ov_prof, ov_model.as_deref()) {
            if let Some(cwd) = cwd_path.as_deref() {
                let same_agent = ov_prof.agent == req.agent;
                let prompt = crate::sessions::redact_sensitive_text(&if same_agent {
                    copy_prompt_with_history(&transcript, &question, &req.history)
                } else {
                    delegate_prompt(&req.agent, &transcript, &question, &req.history, true)
                });
                let used_model = ov_model.clone().or_else(|| ov_prof.models.first().cloned());
                let target = ResolvedOutboundTarget::from_profile(&ov_prof, used_model.as_deref());
                let raw = gated_inspect_readonly(
                    &gate,
                    &target,
                    AsideMaterialScope::ParentTranscriptWorkspace,
                    profiles.clone(),
                    Some(ov_prof.id.clone()),
                    ov_model,
                    cwd,
                    &[],
                    prompt,
                    req_effort,
                    on_line,
                    Some(&mut cost),
                    &[],
                )?;
                return Ok(AsideAnswerDto {
                    text: crate::sessions::redact_sensitive_text(raw.trim()),
                    how: if same_agent { "copy" } else { "delegate" }.into(),
                    cost_usd: cost,
                    responder_agent: Some(ov_prof.agent),
                    responder_profile: Some(ov_prof.name),
                    responder_model: used_model,
                });
            }
        }

        // 其余 5 家（或目录不存在）：用用户选定的连接与模型按对话记录纯文本回答
        let prompt = crate::sessions::redact_sensitive_text(&delegate_prompt(
            &req.agent,
            &transcript,
            &question,
            &req.history,
            false,
        ));
        let used_model = ov_model.clone().or_else(|| ov_prof.models.first().cloned());
        let target = ResolvedOutboundTarget::from_profile(&ov_prof, used_model.as_deref());
        let raw = gated_prompt_text(
            &gate,
            &target,
            AsideMaterialScope::ParentTranscriptText,
            profiles,
            Some(ov_prof.id.clone()),
            ov_model,
            Some("project-assistant"),
            prompt,
            req_effort,
            on_line,
            Some(&mut cost),
        )?;
        return Ok(AsideAnswerDto {
            text: crate::sessions::redact_sensitive_text(raw.trim()),
            how: "text".into(),
            cost_usd: cost,
            responder_agent: Some(ov_prof.agent),
            responder_profile: Some(ov_prof.name),
            responder_model: used_model,
        });
    }

    // 路径 1：同家连接可用且支持只读查看（内置直连只读代理或原生只读 5 家 CLI）且工作目录存在
    if let (Some(cwd), Some(same_prof)) = (
        cwd_path.as_deref(),
        pick_same_agent_profile(&profiles, &req.agent, req.profile_id.as_deref(), &hidden),
    ) {
        let same_prof = same_prof.clone();
        let model = infer_session_model(&req.agent, session_id, req.model.as_deref());
        let used_model = model.clone().or_else(|| same_prof.models.first().cloned());
        if can_readonly_inspect(&same_prof, model.as_deref()) {
            if req.agent == "claude-code" && cli_installed_for("claude-code") {
                if let Some(sid) = session_id {
                    let prompt = crate::sessions::redact_sensitive_text(&fork_prompt_with_history(
                        &question,
                        &req.history,
                    ));
                    let target = ResolvedOutboundTarget::from_profile(&same_prof, used_model.as_deref());
                    let raw = crate::ai::with_fork_session(sid.to_string(), || {
                        gated_inspect_readonly(
                            &gate,
                            &target,
                            AsideMaterialScope::ParentSessionForkWorkspace,
                            profiles.clone(),
                            Some(same_prof.id.clone()),
                            model.clone(),
                            cwd,
                            &[],
                            prompt,
                            req_effort,
                            on_line,
                            Some(&mut cost),
                            &[],
                        )
                    })?;
                    return Ok(AsideAnswerDto {
                        text: crate::sessions::redact_sensitive_text(raw.trim()),
                        how: "fork".into(),
                        cost_usd: cost,
                        responder_agent: Some(same_prof.agent),
                        responder_profile: Some(same_prof.name),
                        responder_model: used_model,
                    });
                }
            }
            // 同家记忆副本只读回答（API 连接走 0 冷启动内置只读引擎；官方账号走 CLI）
            if let Some(transcript) = resolve_transcript(
                &req.agent,
                session_id,
                file_path,
                req.fallback_transcript.as_deref(),
            ) {
                let prompt = crate::sessions::redact_sensitive_text(&copy_prompt_with_history(
                    &transcript,
                    &question,
                    &req.history,
                ));
                let target = ResolvedOutboundTarget::from_profile(&same_prof, used_model.as_deref());
                let raw = gated_inspect_readonly(
                    &gate,
                    &target,
                    AsideMaterialScope::ParentTranscriptWorkspace,
                    profiles.clone(),
                    Some(same_prof.id.clone()),
                    model,
                    cwd,
                    &[],
                    prompt,
                    req_effort,
                    on_line,
                    Some(&mut cost),
                    &[],
                )?;
                return Ok(AsideAnswerDto {
                    text: crate::sessions::redact_sensitive_text(raw.trim()),
                    how: "copy".into(),
                    cost_usd: cost,
                    responder_agent: Some(same_prof.agent),
                    responder_profile: Some(same_prof.name),
                    responder_model: used_model,
                });
            }
        }
    }

    // 路径 2：其余 5 家（或同家连接/目录不可用时），读取脱敏后的对话记录副本
    let transcript = resolve_transcript(
        &req.agent,
        session_id,
        file_path,
        req.fallback_transcript.as_deref(),
    )
    .ok_or_else(|| "还没读到这段对话的记录：先发一句再问".to_string())?;

    let fn_profile = settings
        .ai_profiles
        .as_ref()
        .and_then(|m| m.get("project-assistant").map(String::as_str));
    let fn_model = settings
        .ai_profile_models
        .as_ref()
        .and_then(|m| m.get("project-assistant").map(String::as_str));

    // 路径 2a-直连：项目助手或全局默认指定了直连网关（gw:*）时直接走内置只读引擎/纯文本直连
    if let Some(gw_target) = crate::ai::resolve_direct_gateway_choice(
        &settings,
        None,
        None,
        Some("project-assistant"),
        req_effort.as_deref(),
        false,
    )? {
        let can_read = cwd_path.is_some();
        let prompt = crate::sessions::redact_sensitive_text(&delegate_prompt(
            &req.agent,
            &transcript,
            &question,
            &req.history,
            can_read,
        ));
        let target = ResolvedOutboundTarget::from_direct_target(&gw_target);
        let raw = if let Some(cwd) = cwd_path.as_deref() {
            gated_inspect_readonly(
                &gate,
                &target,
                AsideMaterialScope::ParentTranscriptWorkspace,
                profiles.clone(),
                Some(gw_target.source_id.clone()),
                Some(gw_target.model.clone()),
                cwd,
                &[],
                prompt,
                req_effort,
                on_line,
                Some(&mut cost),
                &[],
            )?
        } else {
            gated_prompt_text(
                &gate,
                &target,
                AsideMaterialScope::ParentTranscriptText,
                profiles.clone(),
                Some(gw_target.source_id.clone()),
                Some(gw_target.model.clone()),
                Some("project-assistant"),
                prompt,
                req_effort,
                on_line,
                Some(&mut cost),
            )?
        };
        return Ok(AsideAnswerDto {
            text: crate::sessions::redact_sensitive_text(raw.trim()),
            how: if can_read { "delegate" } else { "text" }.into(),
            cost_usd: cost,
            responder_agent: Some(gw_target.usage_agent),
            responder_profile: Some(gw_target.display_name),
            responder_model: Some(gw_target.model),
        });
    }

    // 路径 2a：优先借项目助手 / 全局默认 / 本机可用的只读 5 家连接，保留只读查看项目文件能力
    if let (Some(cwd), Some((delegate, del_model))) = (
        cwd_path.as_deref(),
        pick_delegate_readonly_profile(
            &profiles,
            fn_profile,
            fn_model,
            settings.ai_profile_id.as_deref(),
            settings.ai_model.as_deref(),
            &hidden,
            cli_installed_for,
        ),
    ) {
        let delegate = delegate.clone();
        let used_model = del_model.clone().or_else(|| delegate.models.first().cloned());
        let prompt = crate::sessions::redact_sensitive_text(&delegate_prompt(
            &req.agent,
            &transcript,
            &question,
            &req.history,
            true,
        ));
        let target = ResolvedOutboundTarget::from_profile(&delegate, used_model.as_deref());
        let raw = gated_inspect_readonly(
            &gate,
            &target,
            AsideMaterialScope::ParentTranscriptWorkspace,
            profiles.clone(),
            Some(delegate.id.clone()),
            del_model,
            cwd,
            &[],
            prompt,
            req_effort,
            on_line,
            Some(&mut cost),
            &[],
        )?;
        return Ok(AsideAnswerDto {
            text: crate::sessions::redact_sensitive_text(raw.trim()),
            how: "delegate".into(),
            cost_usd: cost,
            responder_agent: Some(delegate.agent),
            responder_profile: Some(delegate.name),
            responder_model: used_model,
        });
    }

    // 路径 2b：本机未装上述 5 家或工作目录不存在 → 纯文本一次性调用，仅据对话记录回答、不碰工作区
    let prompt = crate::sessions::redact_sensitive_text(&delegate_prompt(
        &req.agent,
        &transcript,
        &question,
        &req.history,
        false,
    ));
    let (explicit_id, text_model, fallback_profile, target) = resolve_fallback_text_target(
        &profiles,
        &settings,
        &hidden,
        &req,
        session_id,
        fn_profile,
        fn_model,
        req_effort,
    );
    let used_model = text_model
        .clone()
        .or_else(|| fallback_profile.as_ref().and_then(|p| p.models.first().cloned()));
    let raw = gated_prompt_text(
        &gate,
        &target,
        AsideMaterialScope::ParentTranscriptText,
        profiles,
        explicit_id,
        text_model,
        Some("project-assistant"),
        prompt,
        req_effort,
        on_line,
        Some(&mut cost),
    )?;
    Ok(AsideAnswerDto {
        text: crate::sessions::redact_sensitive_text(raw.trim()),
        how: "text".into(),
        cost_usd: cost,
        responder_agent: fallback_profile.as_ref().map(|p| p.agent.clone()).or(target.agent),
        responder_profile: fallback_profile
            .as_ref()
            .map(|p| p.name.clone())
            .or_else(|| (!target.display_name.is_empty()).then_some(target.display_name)),
        responder_model: used_model,
    })
}

fn execute_aside_excerpt(
    gate: &OutboundGateCtx<'_>,
    profiles: &[Profile],
    settings: &crate::settings::AppSettingsDto,
    req: &ChatAskAsideReq,
    question: &str,
    mut on_line: Option<&mut dyn FnMut(&str)>,
) -> Result<AsideAnswerDto, String> {
    let explicit = req
        .override_profile_id
        .as_deref()
        .or(req.profile_id.as_deref());
    let selected_model = if req.override_profile_id.is_some() {
        req.override_model.as_deref()
    } else {
        req.model.as_deref()
    };
    let effort = req.effort.as_deref();
    let (target, gateway_id) = match explicit {
        Some(id) if !id.starts_with("gw:") => {
            let profile = profiles
                .iter()
                .find(|profile| profile.id == id)
                .ok_or("段落反馈的连接已不可用，请在侧聊中重新选择。")?;
            (
                crate::direct_llm::target_from_profile(profile, selected_model, effort, false)?,
                profile.gateway_id.clone(),
            )
        }
        _ => (
            crate::ai::resolve_direct_gateway_choice(
                settings,
                explicit,
                selected_model,
                Some("project-assistant"),
                effort,
                false,
            )?,
            None,
        ),
    };
    let target = target.ok_or("段落反馈只发所选文字，请在侧聊中选择支持纯文本直连的连接。")?;
    let mut outbound = ResolvedOutboundTarget::from_direct_target(&target);
    outbound.gateway_id = outbound.gateway_id.or(gateway_id);
    outbound_gate(
        &gate.policy,
        gate.origin_provider.as_deref(),
        &outbound,
        AsideMaterialScope::StandaloneText,
        gate.approval,
    )?;
    let prompt = crate::sessions::redact_sensitive_text(&standalone_prompt(
        question,
        &req.history,
        false,
    ));
    let timeouts = crate::ai::ai_effort::timeouts_for_effort(effort, false);
    let streaming = on_line.is_some();
    let mut bridge = |delta: &str| {
        if let Some(callback) = on_line.as_deref_mut() {
            callback(&crate::direct_llm::stream_delta_compat_line(delta));
        }
    };
    let mut cost = None;
    let answer = crate::direct_llm::run_oneshot_prompt(
        &target,
        Some("project-assistant"),
        &prompt,
        if streaming {
            timeouts.total_cap
        } else {
            timeouts.non_streaming_cap
        },
        timeouts.idle_cap,
        streaming.then_some(&mut bridge as &mut dyn FnMut(&str)),
        Some(&mut cost),
        crate::ai::notify_run_started,
    )?;
    Ok(AsideAnswerDto {
        text: crate::sessions::redact_sensitive_text(answer.trim()),
        how: "standalone".into(),
        cost_usd: cost,
        responder_agent: Some(target.usage_agent),
        responder_profile: Some(target.display_name),
        responder_model: Some(target.model),
    })
}

#[allow(clippy::too_many_arguments)]
fn execute_aside_standalone(
    gate: &OutboundGateCtx<'_>,
    profiles: Vec<Profile>,
    req: &ChatAskAsideReq,
    question: &str,
    settings: &crate::settings::AppSettingsDto,
    hidden: &HashSet<String>,
    session_id: Option<&str>,
    cwd_path: Option<&Path>,
    req_effort: Option<&str>,
    on_line: Option<&mut dyn FnMut(&str)>,
) -> Result<AsideAnswerDto, String> {
    let mut cost: Option<f64> = None;

    // 路径 0：用户在侧边栏显式选定了连接与模型
    if let Some(ov_prof) = resolve_override_profile(&profiles, req.override_profile_id.as_deref())?.cloned() {
        let ov_model = req
            .override_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let used_model = ov_model.clone().or_else(|| ov_prof.models.first().cloned());
        if can_readonly_inspect(&ov_prof, ov_model.as_deref()) {
            if let Some(cwd) = cwd_path {
                let prompt = crate::sessions::redact_sensitive_text(&standalone_prompt(
                    question,
                    &req.history,
                    true,
                ));
                let target = ResolvedOutboundTarget::from_profile(&ov_prof, used_model.as_deref());
                let raw = gated_inspect_readonly(
                    gate,
                    &target,
                    AsideMaterialScope::StandaloneWorkspace,
                    profiles,
                    Some(ov_prof.id.clone()),
                    ov_model,
                    cwd,
                    &[],
                    prompt,
                    req_effort,
                    on_line,
                    Some(&mut cost),
                    &[],
                )?;
                return Ok(AsideAnswerDto {
                    text: crate::sessions::redact_sensitive_text(raw.trim()),
                    how: "standalone".into(),
                    cost_usd: cost,
                    responder_agent: Some(ov_prof.agent),
                    responder_profile: Some(ov_prof.name),
                    responder_model: used_model,
                });
            }
        }
        let prompt = crate::sessions::redact_sensitive_text(&standalone_prompt(
            question,
            &req.history,
            false,
        ));
        let target = ResolvedOutboundTarget::from_profile(&ov_prof, used_model.as_deref());
        let raw = gated_prompt_text(
            gate,
            &target,
            AsideMaterialScope::StandaloneText,
            profiles,
            Some(ov_prof.id.clone()),
            ov_model,
            Some("project-assistant"),
            prompt,
            req_effort,
            on_line,
            Some(&mut cost),
        )?;
        return Ok(AsideAnswerDto {
            text: crate::sessions::redact_sensitive_text(raw.trim()),
            how: "standalone".into(),
            cost_usd: cost,
            responder_agent: Some(ov_prof.agent),
            responder_profile: Some(ov_prof.name),
            responder_model: used_model,
        });
    }

    // 路径 1：同家连接支持只读查看（直连引擎或原生只读 5 家）且工作目录存在
    if let (Some(cwd), Some(same_prof)) = (
        cwd_path,
        pick_same_agent_profile(&profiles, &req.agent, req.profile_id.as_deref(), hidden),
    ) {
        let same_prof = same_prof.clone();
        let model = infer_session_model(&req.agent, session_id, req.model.as_deref());
        let used_model = model.clone().or_else(|| same_prof.models.first().cloned());
        if can_readonly_inspect(&same_prof, model.as_deref()) {
            let prompt = crate::sessions::redact_sensitive_text(&standalone_prompt(
                question,
                &req.history,
                true,
            ));
            let target = ResolvedOutboundTarget::from_profile(&same_prof, used_model.as_deref());
            let raw = gated_inspect_readonly(
                gate,
                &target,
                AsideMaterialScope::StandaloneWorkspace,
                profiles,
                Some(same_prof.id.clone()),
                model,
                cwd,
                &[],
                prompt,
                req_effort,
                on_line,
                Some(&mut cost),
                &[],
            )?;
            return Ok(AsideAnswerDto {
                text: crate::sessions::redact_sensitive_text(raw.trim()),
                how: "standalone".into(),
                cost_usd: cost,
                responder_agent: Some(same_prof.agent),
                responder_profile: Some(same_prof.name),
                responder_model: used_model,
            });
        }
    }

    let fn_profile = settings
        .ai_profiles
        .as_ref()
        .and_then(|m| m.get("project-assistant").map(String::as_str));
    let fn_model = settings
        .ai_profile_models
        .as_ref()
        .and_then(|m| m.get("project-assistant").map(String::as_str));

    // 路径 2a-直连：项目助手或全局默认指定了直连网关（gw:*）时直接走内置只读引擎/纯文本直连
    if let Some(gw_target) = crate::ai::resolve_direct_gateway_choice(
        &settings,
        None,
        None,
        Some("project-assistant"),
        req_effort.as_deref(),
        false,
    )? {
        let can_read = cwd_path.is_some();
        let prompt = crate::sessions::redact_sensitive_text(&standalone_prompt(
            question,
            &req.history,
            can_read,
        ));
        let target = ResolvedOutboundTarget::from_direct_target(&gw_target);
        let raw = if let Some(cwd) = cwd_path {
            gated_inspect_readonly(
                gate,
                &target,
                AsideMaterialScope::StandaloneWorkspace,
                profiles,
                Some(gw_target.source_id.clone()),
                Some(gw_target.model.clone()),
                cwd,
                &[],
                prompt,
                req_effort,
                on_line,
                Some(&mut cost),
                &[],
            )?
        } else {
            gated_prompt_text(
                gate,
                &target,
                AsideMaterialScope::StandaloneText,
                profiles,
                Some(gw_target.source_id.clone()),
                Some(gw_target.model.clone()),
                Some("project-assistant"),
                prompt,
                req_effort,
                on_line,
                Some(&mut cost),
            )?
        };
        return Ok(AsideAnswerDto {
            text: crate::sessions::redact_sensitive_text(raw.trim()),
            how: "standalone".into(),
            cost_usd: cost,
            responder_agent: Some(gw_target.usage_agent),
            responder_profile: Some(gw_target.display_name),
            responder_model: Some(gw_target.model),
        });
    }

    // 路径 2a：借项目助手 / 全局默认 / 本机可用的原生只读 5 家查看工作区回答
    if let (Some(cwd), Some((delegate, del_model))) = (
        cwd_path,
        pick_delegate_readonly_profile(
            &profiles,
            fn_profile,
            fn_model,
            settings.ai_profile_id.as_deref(),
            settings.ai_model.as_deref(),
            hidden,
            cli_installed_for,
        ),
    ) {
        let delegate = delegate.clone();
        let used_model = del_model.clone().or_else(|| delegate.models.first().cloned());
        let prompt = crate::sessions::redact_sensitive_text(&standalone_prompt(
            question,
            &req.history,
            true,
        ));
        let target = ResolvedOutboundTarget::from_profile(&delegate, used_model.as_deref());
        let raw = gated_inspect_readonly(
            gate,
            &target,
            AsideMaterialScope::StandaloneWorkspace,
            profiles,
            Some(delegate.id.clone()),
            del_model,
            cwd,
            &[],
            prompt,
            req_effort,
            on_line,
            Some(&mut cost),
            &[],
        )?;
        return Ok(AsideAnswerDto {
            text: crate::sessions::redact_sensitive_text(raw.trim()),
            how: "standalone".into(),
            cost_usd: cost,
            responder_agent: Some(delegate.agent),
            responder_profile: Some(delegate.name),
            responder_model: used_model,
        });
    }

    // 路径 2b：无原生只读 CLI 或无工作目录 → 纯文本独立回答
    let prompt = crate::sessions::redact_sensitive_text(&standalone_prompt(
        question,
        &req.history,
        false,
    ));
    let (explicit_id, text_model, fallback_profile, target) = resolve_fallback_text_target(
        &profiles,
        settings,
        hidden,
        req,
        session_id,
        fn_profile,
        fn_model,
        req_effort,
    );
    let used_model = text_model
        .clone()
        .or_else(|| fallback_profile.as_ref().and_then(|p| p.models.first().cloned()));
    let raw = gated_prompt_text(
        gate,
        &target,
        AsideMaterialScope::StandaloneText,
        profiles,
        explicit_id,
        text_model,
        Some("project-assistant"),
        prompt,
        req_effort,
        on_line,
        Some(&mut cost),
    )?;
    Ok(AsideAnswerDto {
        text: crate::sessions::redact_sensitive_text(raw.trim()),
        how: "standalone".into(),
        cost_usd: cost,
        responder_agent: fallback_profile.as_ref().map(|p| p.agent.clone()).or(target.agent),
        responder_profile: fallback_profile
            .as_ref()
            .map(|p| p.name.clone())
            .or_else(|| (!target.display_name.is_empty()).then_some(target.display_name)),
        responder_model: used_model,
    })
}

// ===== 侧边对话记录按主会话轻量持久化（0600 + 出入站脱敏 + 空则自动删除） =====

fn aside_store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 生成与前端 `buildAsideStorageKey` 对齐的会话持久化键（用于会话删除时同步清理侧边对话记录）
pub(crate) fn session_storage_key(agent: &str, session_id: &str) -> Option<String> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return None;
    }
    let ag = agent.trim().to_ascii_lowercase();
    Some(format!("session:{ag}:{sid}"))
}

fn aside_threads_path(session_key: &str) -> Option<PathBuf> {
    let trimmed = session_key.trim();
    if trimmed.is_empty() {
        return None;
    }
    let root = crate::storage::config_root()?;
    let digest = format!("{:x}", Sha256::digest(trimmed.as_bytes()));
    let short = &digest[..24];
    Some(root.join("aside-threads").join(format!("{short}.json")))
}

fn clip_chars(s: &str, cap: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= cap {
        trimmed.to_string()
    } else {
        trimmed.chars().take(cap).collect()
    }
}

fn sanitize_persisted_threads(threads: Vec<PersistedAsideThreadDto>) -> Vec<PersistedAsideThreadDto> {
    let mut cleaned: Vec<PersistedAsideThreadDto> = Vec::new();
    for t in threads {
        let id = clip_chars(&t.id, 64);
        if id.is_empty() {
            continue;
        }
        let mut turns: Vec<PersistedAsideTurnDto> = t
            .turns
            .into_iter()
            .filter_map(|turn| {
                let q = crate::sessions::redact_sensitive_text(&clip_chars(
                    &turn.question,
                    MAX_PERSISTED_TURN_TEXT_CHARS,
                ));
                let a = crate::sessions::redact_sensitive_text(&clip_chars(
                    &turn.answer,
                    MAX_PERSISTED_TURN_TEXT_CHARS,
                ));
                if q.is_empty() || a.is_empty() {
                    return None;
                }
                let tid = clip_chars(&turn.id, 80);
                Some(PersistedAsideTurnDto {
                    id: if tid.is_empty() {
                        uuid::Uuid::new_v4().to_string()
                    } else {
                        tid
                    },
                    question: q,
                    answer: a,
                    how: clip_chars(&turn.how, 32),
                    cost_usd: turn.cost_usd.filter(|v| v.is_finite() && *v >= 0.0),
                    responder_agent: turn.responder_agent.map(|s| clip_chars(&s, 64)).filter(|s| !s.is_empty()),
                    responder_profile: turn.responder_profile.map(|s| clip_chars(&s, 120)).filter(|s| !s.is_empty()),
                    responder_model: turn.responder_model.map(|s| clip_chars(&s, 120)).filter(|s| !s.is_empty()),
                })
            })
            .collect();
        if turns.is_empty() {
            continue;
        }
        if turns.len() > MAX_PERSISTED_TURNS_PER_THREAD {
            let drain = turns.len() - MAX_PERSISTED_TURNS_PER_THREAD;
            turns.drain(0..drain);
        }
        let title = crate::sessions::redact_sensitive_text(&clip_chars(&t.title, MAX_PERSISTED_TITLE_CHARS));
        let model_override = t.model_override.and_then(|m| {
            let pid = clip_chars(m.profile_id.trim(), 120);
            if pid.is_empty() {
                None
            } else {
                Some(PersistedAsideModelOverrideDto {
                    profile_id: pid,
                    model: m.model.map(|s| clip_chars(s.trim(), 120)).filter(|s| !s.is_empty()),
                })
            }
        });
        let source = t.source.map(|s| PersistedAsideSourceDto {
            kind: match s.kind.as_str() {
                "pdf" | "file" | "chat" | "review-excerpt" => s.kind,
                _ => "chat".into(),
            },
            label: crate::sessions::redact_sensitive_text(&clip_chars(s.label.trim(), 160)),
            file_path: s.file_path.map(|p| clip_chars(p.trim(), 512)).filter(|p| !p.is_empty()),
            page: s.page.filter(|p| *p > 0),
            line: s.line.filter(|l| *l > 0),
            end_line: s.end_line.filter(|l| *l > 0),
            excerpt: crate::sessions::redact_sensitive_text(&clip_chars(s.excerpt.trim(), 2000)),
            source_stamp: s.source_stamp.map(|v| clip_chars(v.trim(), 120)).filter(|v| !v.is_empty()),
            parent_agent_id: s.parent_agent_id.map(|v| clip_chars(v.trim(), 64)).filter(|v| !v.is_empty()),
            parent_session_id: s.parent_session_id.map(|v| clip_chars(v.trim(), 160)).filter(|v| !v.is_empty()),
        });
        cleaned.push(PersistedAsideThreadDto {
            id,
            title: if title.is_empty() { "侧边提问".into() } else { title },
            turns,
            include_parent_context: t.include_parent_context,
            model_override,
            source,
        });
    }
    if cleaned.len() > MAX_PERSISTED_THREADS {
        let drain = cleaned.len() - MAX_PERSISTED_THREADS;
        cleaned.drain(0..drain);
    }
    cleaned
}

fn load_persisted_threads_sync(session_key: &str) -> Result<Vec<PersistedAsideThreadDto>, String> {
    let Some(path) = aside_threads_path(session_key) else {
        return Ok(Vec::new());
    };
    let _proc = aside_store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let _file_lock = crate::storage::config_lock("aside-threads")?;
    let Ok(meta) = std::fs::metadata(&path) else {
        return Ok(Vec::new());
    };
    if meta.len() as usize > MAX_PERSISTED_FILE_BYTES * 2 {
        return Ok(Vec::new());
    }
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Ok(Vec::new());
    };
    let Ok(parsed) = serde_json::from_str::<Vec<PersistedAsideThreadDto>>(&raw) else {
        return Ok(Vec::new());
    };
    Ok(sanitize_persisted_threads(parsed))
}

fn save_persisted_threads_sync(
    session_key: &str,
    threads: Vec<PersistedAsideThreadDto>,
) -> Result<(), String> {
    let Some(path) = aside_threads_path(session_key) else {
        return Ok(());
    };
    let mut cleaned = sanitize_persisted_threads(threads);
    let _proc = aside_store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let _file_lock = crate::storage::config_lock("aside-threads")?;
    if cleaned.is_empty() {
        match std::fs::remove_file(&path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(format!("清理空侧边对话记录失败：{e}")),
        }
    }
    let mut bytes = serde_json::to_vec(&cleaned).map_err(|e| format!("序列化侧边对话记录失败：{e}"))?;
    while bytes.len() > MAX_PERSISTED_FILE_BYTES {
        if cleaned.len() > 1 {
            cleaned.remove(0);
        } else if let Some(only) = cleaned.first_mut() {
            if only.turns.len() > 1 {
                only.turns.remove(0);
            } else {
                break;
            }
        } else {
            break;
        }
        bytes = serde_json::to_vec(&cleaned).map_err(|e| format!("序列化侧边对话记录失败：{e}"))?;
    }
    crate::storage::atomic_write(&path, &bytes, true)
}

fn delete_persisted_threads_sync(session_key: &str) -> Result<(), String> {
    let Some(path) = aside_threads_path(session_key) else {
        return Ok(());
    };
    let _proc = aside_store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let _file_lock = crate::storage::config_lock("aside-threads")?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("删除侧边对话记录失败：{e}")),
    }
}

/// 主会话被删除时同步清理其侧边对话记录（尽力清理，不阻塞主会话删除）
pub(crate) fn delete_persisted_threads_for_session(agent: &str, session_id: &str) {
    if let Some(key) = session_storage_key(agent, session_id) {
        let _ = delete_persisted_threads_sync(&key);
    }
}

/// 读取主会话保存的侧边对话线程列表（出站经 Rust 层脱敏）
#[tauri::command]
pub async fn aside_threads_load(session_key: String) -> Result<Vec<PersistedAsideThreadDto>, String> {
    tauri::async_runtime::spawn_blocking(move || load_persisted_threads_sync(&session_key))
        .await
        .map_err(|e| e.to_string())?
}

/// 保存主会话的侧边对话线程列表（仅保存非空线程；全部清空/关闭时自动删文件）
#[tauri::command]
pub async fn aside_threads_save(
    session_key: String,
    threads: Vec<PersistedAsideThreadDto>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_persisted_threads_sync(&session_key, threads))
        .await
        .map_err(|e| e.to_string())?
}

/// 删除指定主会话保存的侧边对话记录
#[tauri::command]
pub async fn aside_threads_delete(session_key: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_persisted_threads_sync(&session_key))
        .await
        .map_err(|e| e.to_string())?
}

/// 聊天页「问它一句（不打断）」：面向任意标签 / 任意 10 家 Agent 的只读侧边提问（支持卡内连续追问、实时流式与停止取消）
#[tauri::command]
pub async fn chat_ask_aside(
    app: tauri::AppHandle,
    store: tauri::State<'_, crate::profiles::ProfileStore>,
    req: ChatAskAsideReq,
) -> Result<AsideAnswerDto, String> {
    let profiles = store.list()?;
    tauri::async_runtime::spawn_blocking(move || {
        let event_name = sanitize_stream_id(req.stream_id.as_deref()).map(|id| format!("aside-stream-{id}"));
        let mut emit_cb = |update: crate::project_assistant::StreamUpdate| {
            use tauri::Emitter;
            if let Some(ref ev) = event_name {
                let _ = app.emit(ev, update);
            }
        };
        if event_name.is_some() {
            execute_aside(profiles, req, Some(&mut emit_cb))
        } else {
            execute_aside(profiles, req, None)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_profile(id: &str, agent: &str, name: &str, last_used: Option<&str>, official: bool) -> Profile {
        Profile {
            id: id.into(),
            agent: agent.into(),
            name: name.into(),
            account_type: if official { AccountType::Official } else { AccountType::Api },
            no_auth: false,
            protocol: None,
            api_backend: None,
            base_url: None,
            models: vec![],
            role_models: Default::default(),
            extra_env: Default::default(),
            request_policy: Default::default(),
            key_hint: None,
            model: None,
            last_used_at: last_used.map(str::to_string),
            has_key: !official,
            gateway_id: None,
            slot_missing: false,
            connection_status: String::new(),
            model_sync_status: String::new(),
            model_sync_note: None,
            provider_override: None,
            official_ref: None,
            runtime_overrides: Default::default(),
        }
    }

    #[test]
    fn prompts_forbid_acting_and_keep_recent_transcript() {
        let f = fork_prompt("  做到哪了？ ");
        assert!(f.contains("不能动手") && f.ends_with("做到哪了？"));
        let long = format!("{}最近一句", "早".repeat(COPY_CAP + 10));
        let c = copy_prompt(&long, "为什么改列名？");
        assert!(c.contains("最近一句") && c.contains("更早的略"));
        assert!(c.contains("旁边有人问你一句：为什么改列名？"));
        assert!(c.chars().count() < COPY_CAP + 1000);
    }

    #[test]
    fn paragraph_feedback_rejects_cli_only_connection_before_dispatch() {
        let req = serde_json::from_value::<ChatAskAsideReq>(serde_json::json!({
            "agent": "codex",
            "profileId": "official",
            "question": "只读核对这段摘要",
            "materialsOnly": true,
            "includeParentContext": true,
        }))
        .unwrap();
        let profiles = [fake_profile("official", "codex", "Codex 官方", None, true)];
        let gate = OutboundGateCtx {
            policy: OutboundPolicy::Unrestricted,
            origin_provider: None,
            approval: None,
        };
        let result = execute_aside_excerpt(
            &gate,
            &profiles,
            &crate::settings::AppSettingsDto::default(),
            &req,
            &req.question,
            None,
        );
        assert!(result.unwrap_err().contains("支持纯文本直连"));
    }

    #[test]
    fn prompts_include_recent_aside_history_only() {
        let history: Vec<AsideTurnInput> = (1..=10)
            .map(|i| AsideTurnInput {
                question: format!("问题{i}"),
                answer: format!("回答{i}"),
            })
            .collect();
        let p = fork_prompt_with_history("最后追问", &history);
        assert!(p.contains("刚才在旁边已追问过的几句"));
        assert!(!p.contains("问题1\n") && !p.contains("问题2\n"));
        assert!(p.contains("问题3") && p.contains("回答10"));
        assert!(p.ends_with("最后追问"));

        let d = delegate_prompt("gemini", "用户：你好", "总结一下", &history[8..], true);
        assert!(d.contains("与 Gemini CLI 的对话记录副本"));
        assert!(d.contains("只读查看工作目录"));
        assert!(d.contains("问题9") && d.contains("总结一下"));

        let t = delegate_prompt("agy", "用户：你好", "总结一下", &[], false);
        assert!(t.contains("与 Antigravity CLI 的对话记录副本"));
        assert!(t.contains("不能读写或修改任何文件"));
    }

    #[test]
    fn delegate_picker_prefers_assistant_then_dedicated_then_recent_readonly() {
        let profiles = vec![
            fake_profile("p-gem", "gemini", "Gemini", Some("2026-11-25T10:00:00Z"), false),
            fake_profile("p-codex", "codex", "Codex Custom", Some("2026-11-20T10:00:00Z"), false),
            fake_profile("p-kimi", "kimi", "Kimi", Some("2026-11-24T10:00:00Z"), false),
            fake_profile("p-claude-off", "claude-code", "Claude Official", Some("2026-11-25T12:00:00Z"), true),
        ];
        let hidden = HashSet::new();

        // 1. 项目助手指向 Gemini（不在只读 5 家），全局专用指向 Codex → 选中 Codex 及其模型
        let (p, m) = pick_delegate_readonly_profile(
            &profiles,
            Some("p-gem"),
            Some("gemini-2.5"),
            Some("p-codex"),
            Some("gpt-5"),
            &hidden,
            |_| true,
        )
        .expect("应回落全局专用 Codex");
        assert_eq!(p.id, "p-codex");
        assert_eq!(m.as_deref(), Some("gpt-5"));

        // 2. 都没有指定 → 在原生 5 家中跳过官方账号，选最近用的非官方 Kimi
        let (p2, m2) = pick_delegate_readonly_profile(
            &profiles,
            None,
            None,
            None,
            None,
            &hidden,
            |_| true,
        )
        .expect("应选 Kimi");
        assert_eq!(p2.id, "p-kimi");
        assert!(m2.is_none());

        // 3. 若本机只有 Gemini 安装了 CLI → 返回 None 交给纯文本兜底
        let none = pick_delegate_readonly_profile(
            &profiles,
            None,
            None,
            None,
            None,
            &hidden,
            |a| a == "gemini",
        );
        assert!(none.is_none());
    }

    #[test]
    fn same_agent_picker_respects_explicit_and_skips_hidden() {
        let profiles = vec![
            fake_profile("c1", "codex", "隐藏的", Some("2026-11-25T12:00:00Z"), false),
            fake_profile("c2", "codex", "可用的", Some("2026-11-24T12:00:00Z"), false),
            fake_profile("g1", "gemini", "别的家", Some("2026-11-25T13:00:00Z"), false),
        ];
        let hidden: HashSet<String> = ["c1".to_string()].into_iter().collect();
        // 显式传错家的 id 不误选，回落同家可用 c2
        let picked = pick_same_agent_profile(&profiles, "codex", Some("g1"), &hidden).unwrap();
        assert_eq!(picked.id, "c2");
        // 显式传同家 c1（哪怕被隐藏）仍尊重
        let explicit = pick_same_agent_profile(&profiles, "codex", Some("c1"), &hidden).unwrap();
        assert_eq!(explicit.id, "c1");
    }

    #[test]
    fn override_profile_resolver_handles_none_found_and_missing() {
        let profiles = vec![fake_profile("p1", "codex", "Codex", None, false)];
        assert!(resolve_override_profile(&profiles, None).unwrap().is_none());
        assert!(resolve_override_profile(&profiles, Some("   ")).unwrap().is_none());
        let ok = resolve_override_profile(&profiles, Some("p1")).unwrap().unwrap();
        assert_eq!(ok.id, "p1");
        let err = resolve_override_profile(&profiles, Some("deleted-profile")).unwrap_err();
        assert!(err.contains("不存在"), "实际报错: {err}");
    }

    #[test]
    fn aside_stream_id_validation_and_cancel_state_machine() {
        assert_eq!(sanitize_stream_id(None), None);
        assert_eq!(sanitize_stream_id(Some("  ")), None);
        assert_eq!(sanitize_stream_id(Some("bad/id")), None);
        assert_eq!(sanitize_stream_id(Some("stream-123-abc")).as_deref(), Some("stream-123-abc"));

        let id = format!("test-aside-{}", uuid::Uuid::new_v4());
        assert!(!chat_ask_aside_cancel(id.clone()));
        {
            active_streams()
                .lock()
                .unwrap()
                .insert(id.clone(), ActiveAsideStream::Pending);
            let _guard = StreamGuard(Some(id.clone()));
            assert!(!is_stream_cancelled(&Some(id.clone())));
            assert!(chat_ask_aside_cancel(id.clone()));
            assert!(is_stream_cancelled(&Some(id.clone())));
            // 重复取消仍返回 true 且不 panic
            assert!(chat_ask_aside_cancel(id.clone()));
        }
        // StreamGuard 离开作用域后自动清理
        assert!(!chat_ask_aside_cancel(id));

        // CancelFlag 路径（Codex app-server 分叉取消）
        let flag_id = format!("test-aside-flag-{}", uuid::Uuid::new_v4());
        let flag = Arc::new(AtomicBool::new(false));
        {
            active_streams()
                .lock()
                .unwrap()
                .insert(flag_id.clone(), ActiveAsideStream::Flag(flag.clone()));
            let _guard = StreamGuard(Some(flag_id.clone()));
            assert!(!flag.load(Ordering::Acquire));
            assert!(chat_ask_aside_cancel(flag_id.clone()));
            assert!(flag.load(Ordering::Acquire));
            assert!(is_stream_cancelled(&Some(flag_id.clone())));
        }
        assert!(!chat_ask_aside_cancel(flag_id));
    }

    #[test]
    fn standalone_prompt_excludes_parent_context_and_keeps_history() {
        let hist = vec![AsideTurnInput {
            question: "构建脚本在哪个文件？".into(),
            answer: "在 package.json 的 scripts 里。".into(),
        }];
        let p_ro = standalone_prompt("测试命令是什么？", &hist, true);
        assert!(p_ro.contains("不附带主对话上下文"));
        assert!(p_ro.contains("只读查看工作目录"));
        assert!(p_ro.contains("构建脚本在哪个文件"));
        assert!(p_ro.contains("测试命令是什么？"));
        assert!(!p_ro.contains("原对话记录"));

        let p_text = standalone_prompt("解释一下 LRU", &[], false);
        assert!(p_text.contains("不能读写或修改任何文件"));
        assert!(!p_text.contains("追问记录"));

        // ChatAskAsideReq 省略 includeParentContext 时默认 true
        let default_req: ChatAskAsideReq = serde_json::from_str(
            r#"{"agent":"claude-code","question":"hi"}"#,
        )
        .expect("默认反序列化应成功");
        assert!(default_req.include_parent_context);

        let standalone_req: ChatAskAsideReq = serde_json::from_str(
            r#"{"agent":"claude-code","question":"hi","includeParentContext":false}"#,
        )
        .expect("显式 false 反序列化应成功");
        assert!(!standalone_req.include_parent_context);
    }

    #[test]
    fn aside_threads_persist_redact_and_cleanup_lifecycle() {
        let tmp = std::env::temp_dir().join(format!("ccode-aside-store-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let _guard = crate::storage::redirect_config_root(&tmp);

        let key = session_storage_key("Claude-Code", "sid-persist-1").unwrap();
        assert_eq!(key, "session:claude-code:sid-persist-1");
        assert!(load_persisted_threads_sync(&key).unwrap().is_empty());

        let threads = vec![
            PersistedAsideThreadDto {
                id: "sq-empty".into(),
                title: "空线程应被过滤".into(),
                turns: vec![],
                include_parent_context: true,
                model_override: None,
                source: None,
            },
            PersistedAsideThreadDto {
                id: "sq-1".into(),
                title: "查下密钥 sk-ant-api03-1234567890abcdef1234567890abcdef".into(),
                turns: vec![PersistedAsideTurnDto {
                    id: "t-1".into(),
                    question: "这里的 token sk-1234567890abcdef1234567890abcdef 在哪？".into(),
                    answer: "在环境变量里，不要硬编码 sk-1234567890abcdef1234567890abcdef。".into(),
                    how: "standalone".into(),
                    cost_usd: Some(0.002),
                    responder_agent: Some("claude-code".into()),
                    responder_profile: Some("Claude".into()),
                    responder_model: Some("claude-sonnet-4-5".into()),
                }],
                include_parent_context: false,
                model_override: None,
                source: None,
            },
        ];

        save_persisted_threads_sync(&key, threads).unwrap();
        let file = aside_threads_path(&key).unwrap();
        assert!(file.exists(), "非空线程应落盘");

        let loaded = load_persisted_threads_sync(&key).unwrap();
        assert_eq!(loaded.len(), 1, "空线程应被自动剔除");
        assert_eq!(loaded[0].id, "sq-1");
        assert!(!loaded[0].include_parent_context);
        assert!(!loaded[0].title.contains("sk-ant-api03-"));
        assert!(!loaded[0].turns[0].question.contains("1234567890abcdef"));
        assert!(!loaded[0].turns[0].answer.contains("1234567890abcdef"));

        // 保存全空列表自动删除磁盘文件
        save_persisted_threads_sync(&key, vec![]).unwrap();
        assert!(!file.exists(), "清空后应删除落盘文件");

        // 再次落盘后，通过主会话删除钩子清理
        save_persisted_threads_sync(&key, loaded).unwrap();
        assert!(file.exists());
        delete_persisted_threads_for_session("claude-code", "sid-persist-1");
        assert!(!file.exists(), "删除主会话时应同步清理侧边对话记录");

        let _ = std::fs::remove_dir_all(&tmp);
    }


    #[test]
    fn r10_outbound_gate_blocks_all_unauthorized_fallback_paths_for_restricted_projects() {
        let policy = parse_outbound_policy_toml(
            "[outbound]\nrestricted = true\n",
        )
        .unwrap();

        let claude_official = fake_profile("p-claude", "claude-code", "Claude 官方", None, true);
        let mut claude_relay = fake_profile("p-claude-relay", "claude-code", "第三方中转 Claude", None, false);
        claude_relay.base_url = Some("https://relay.thirdparty.example/v1".into());
        let mut codex_delegate = fake_profile("p-codex", "codex", "Codex 官方", None, true);
        codex_delegate.models = vec!["gpt-5.2".into()];
        let deepseek_gw = crate::direct_llm::DirectTarget {
            source_id: "gw:deepseek".into(),
            display_name: "DeepSeek 网关".into(),
            usage_agent: "direct-api".into(),
            wire: crate::direct_llm::WireKind::OpenAiChat,
            base_url: "https://api.deepseek.com/v1".into(),
            model: "deepseek-chat".into(),
            api_key: None,
            no_auth: false,
            anthropic_bearer: false,
            headers: vec![],
            temperature: None,
            top_p: None,
            max_output_tokens: None,
            reasoning_effort: None,
            timeout_secs: None,
            supports_images: false,
        };

        let origin = Some("vendor:anthropic");

        // 1. 同服务商官方账号（Claude）允许
        let t_same = ResolvedOutboundTarget::from_profile(&claude_official, None);
        assert!(outbound_gate(&policy, origin, &t_same, AsideMaterialScope::ParentSessionForkWorkspace, None).is_ok());

        // 2. 同 CLI 名但挂第三方中转 URL（真实服务商不是 Anthropic）→ 拦截
        let t_relay = ResolvedOutboundTarget::from_profile(&claude_relay, None);
        assert_eq!(t_relay.provider_key, "host:relay.thirdparty.example");
        let err = outbound_gate(&policy, origin, &t_relay, AsideMaterialScope::ParentTranscriptWorkspace, None)
            .unwrap_err();
        assert!(err.contains(OUTBOUND_GATE_BLOCKED), "got: {err}");

        // 3. 回退到直连网关（gw:deepseek）→ 拦截（含只读与纯文本路径）
        let t_gw = ResolvedOutboundTarget::from_direct_target(&deepseek_gw);
        assert_eq!(t_gw.provider_key, "vendor:deepseek");
        assert!(outbound_gate(&policy, origin, &t_gw, AsideMaterialScope::ParentTranscriptWorkspace, None).is_err());
        assert!(outbound_gate(&policy, origin, &t_gw, AsideMaterialScope::ParentTranscriptText, None).is_err());

        // 4. 回退到其他 CLI 代答（Codex）→ 拦截
        let t_del = ResolvedOutboundTarget::from_profile(&codex_delegate, None);
        assert_eq!(t_del.provider_key, "vendor:openai");
        assert!(outbound_gate(&policy, origin, &t_del, AsideMaterialScope::ParentTranscriptWorkspace, None).is_err());

        // 5. 纯文本兜底无法识别真实服务商（unknown）→ fail-closed 拦截
        let t_unknown = ResolvedOutboundTarget::unknown();
        assert!(outbound_gate(&policy, origin, &t_unknown, AsideMaterialScope::ParentTranscriptText, None).is_err());

        // 6. 单次用户确认绑定实际连接与材料范围：回退换连接或扩大材料范围必须重过门
        let approval = ApprovedOutboundDto {
            target_key: t_gw.binding_key(),
            material_scope: AsideMaterialScope::StandaloneText.as_str().into(),
        };
        assert!(outbound_gate(&policy, origin, &t_gw, AsideMaterialScope::StandaloneText, Some(&approval)).is_ok());
        // 范围扩大到带主对话记录 → 旧确认失效
        assert!(outbound_gate(&policy, origin, &t_gw, AsideMaterialScope::ParentTranscriptText, Some(&approval)).is_err());
        // 连接回退到 Codex → 旧确认失效
        assert!(outbound_gate(&policy, origin, &t_del, AsideMaterialScope::StandaloneText, Some(&approval)).is_err());
    }

    #[test]
    fn outbound_policy_supports_allowlist_same_relay_and_fails_closed_on_corrupt_toml() {
        // 损坏的 project.toml 必须 fail-closed
        let tmp = std::env::temp_dir().join(format!("mesa-r10-corrupt-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(tmp.join(".ccode")).unwrap();
        std::fs::write(tmp.join(".ccode").join("project.toml"), "[outbound\nbroken = true").unwrap();
        let corrupt = load_outbound_policy(Some(&tmp));
        assert!(matches!(corrupt, OutboundPolicy::Corrupt(_)));
        let p = fake_profile("p1", "claude-code", "Claude", None, true);
        let t = ResolvedOutboundTarget::from_profile(&p, None);
        assert!(outbound_gate(&corrupt, Some("vendor:anthropic"), &t, AsideMaterialScope::StandaloneText, None).is_err());
        let _ = std::fs::remove_dir_all(&tmp);

        // 允许同校内中转域名跨 CLI 协同，拒绝其他公网服务商
        let allow_lab = parse_outbound_policy_toml(
            "[outbound]\nrestricted = true\nallow_hosts = [\"https://llm.lab.edu.cn:8443/v1\"]\n",
        )
        .unwrap();
        let mut lab_codex = fake_profile("p-lab", "codex", "校内中转", None, false);
        lab_codex.base_url = Some("https://llm.lab.edu.cn:8443/v1".into());
        let t_lab = ResolvedOutboundTarget::from_profile(&lab_codex, None);
        assert!(outbound_gate(&allow_lab, Some("vendor:anthropic"), &t_lab, AsideMaterialScope::ParentTranscriptWorkspace, None).is_ok());
        // 非白名单官方 Claude 在显式白名单模式下也被拦截（除非显式 allow_same_provider = true）
        assert!(outbound_gate(&allow_lab, Some("vendor:anthropic"), &t, AsideMaterialScope::ParentTranscriptWorkspace, None).is_err());

        // SSH 节点入口撤了，但只写过节点名单的项目仍按受限处理
        let ssh_only = parse_outbound_policy_toml("[outbound]\nallowed_ssh_nodes = [\"hpc\"]\n").unwrap();
        assert!(matches!(ssh_only, OutboundPolicy::Restricted(_)));
        assert!(outbound_gate(&ssh_only, Some("vendor:anthropic"), &t, AsideMaterialScope::StandaloneText, None).is_err());

        // 未声明受限的普通项目全部放行
        let open = parse_outbound_policy_toml("name = \"demo\"\n").unwrap();
        assert_eq!(open, OutboundPolicy::Unrestricted);
        assert!(outbound_gate(&open, None, &ResolvedOutboundTarget::unknown(), AsideMaterialScope::ParentTranscriptText, None).is_ok());
    }

    #[test]
    fn outbound_policy_uses_main_repository_in_linked_worktree() {
        let dir = std::env::temp_dir().join(format!("mesa-r10-worktree-{}", uuid::Uuid::new_v4().simple()));
        let (repo, worktree) = (dir.join("repo"), dir.join("worktree"));
        std::fs::create_dir_all(repo.join(".ccode")).unwrap();
        let git = crate::agents::resolve_binary("git").unwrap();
        let run = |args: &[&str]| {
            let out = crate::process::background_command(&git)
                .current_dir(&repo)
                .args(["-c", "user.name=Mesa Test", "-c", "user.email=test@mesa.local"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}: {out:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        run(&["init", "-q"]);
        let tree = run(&["write-tree"]);
        let head = run(&["commit-tree", &tree, "-m", "fixture"]);
        run(&["worktree", "add", "--detach", "--no-checkout", &worktree.to_string_lossy(), &head]);
        std::fs::write(repo.join(".ccode/project.toml"), "[outbound]\nallow_hosts = ['llm.lab.edu.cn']\n").unwrap();
        // 隔离副本自己写成不设限，也不能放松主仓的限制
        std::fs::create_dir_all(worktree.join(".ccode")).unwrap();
        std::fs::write(worktree.join(".ccode/project.toml"), "name = 'demo'\n").unwrap();
        let policy = load_outbound_policy(Some(&worktree));
        assert!(matches!(policy, OutboundPolicy::Restricted(_)), "got: {policy:?}");
        assert_eq!(policy, load_outbound_policy(Some(&repo)));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn outbound_gate_is_single_unbypassable_choke_point_in_production_code() {
        let src = include_str!("ask_aside.rs").replace("\r\n", "\n");
        let prod = src
            .split("#[cfg(test)]\nmod tests")
            .next()
            .expect("should have mod tests");
        assert_eq!(
            prod.matches("crate::ai::ai_inspect_readonly(").count(),
            1,
            "生产代码只允许在 gated_inspect_readonly 中调用 ai_inspect_readonly"
        );
        assert_eq!(
            prod.matches("crate::ai::ai_prompt_impl_full(").count(),
            1,
            "生产代码只允许在 gated_prompt_text 中调用 ai_prompt_impl_full"
        );
        assert_eq!(
            prod.matches("crate::chat_channel::codex_ephemeral_fork_ask(").count(),
            1,
            "生产代码只允许在受门控的 try_codex_app_server_fork 中调用 codex_ephemeral_fork_ask"
        );
    }

    #[test]
    fn r21_persisted_threads_preserve_per_thread_model_and_redact_pdf_source() {
        let input = vec![
            PersistedAsideThreadDto {
                id: "sq-1".into(),
                title: "PDF 表 1 核对".into(),
                turns: vec![PersistedAsideTurnDto {
                    id: "t-1".into(),
                    question: "单位是 mmol 还是 mol？".into(),
                    answer: "原文第 3 页写明 mmol/L。".into(),
                    how: "delegate".into(),
                    cost_usd: Some(0.002),
                    responder_agent: Some("claude-code".into()),
                    responder_profile: Some("Claude 主号".into()),
                    responder_model: Some("claude-sonnet-4-5".into()),
                }],
                include_parent_context: true,
                model_override: Some(PersistedAsideModelOverrideDto {
                    profile_id: "p-claude".into(),
                    model: Some("claude-sonnet-4-5".into()),
                }),
                source: Some(PersistedAsideSourceDto {
                    kind: "pdf".into(),
                    label: "paper.pdf".into(),
                    file_path: Some("/repo/papers/paper.pdf".into()),
                    page: Some(3),
                    line: None,
                    end_line: None,
                    excerpt: "Table 1 concentration sk-ant-api03-1234567890abcdef1234567890abcdef".into(),
                    source_stamp: Some("2048:100".into()),
                    parent_agent_id: Some("claude-code".into()),
                    parent_session_id: Some("sid-main".into()),
                }),
            },
            PersistedAsideThreadDto {
                id: "sq-2".into(),
                title: "PDF 方法段核对".into(),
                turns: vec![PersistedAsideTurnDto {
                    id: "t-2".into(),
                    question: "对照组样本量？".into(),
                    answer: "n = 24。".into(),
                    how: "delegate".into(),
                    cost_usd: Some(0.001),
                    responder_agent: Some("codex".into()),
                    responder_profile: Some("Codex 网关".into()),
                    responder_model: Some("gpt-5.2".into()),
                }],
                include_parent_context: false,
                model_override: Some(PersistedAsideModelOverrideDto {
                    profile_id: "p-codex".into(),
                    model: Some("gpt-5.2".into()),
                }),
                source: Some(PersistedAsideSourceDto {
                    kind: "pdf".into(),
                    label: "paper.pdf".into(),
                    file_path: Some("/repo/papers/paper.pdf".into()),
                    page: Some(7),
                    line: None,
                    end_line: None,
                    excerpt: "Control group n = 24".into(),
                    source_stamp: Some("2048:100".into()),
                    parent_agent_id: Some("claude-code".into()),
                    parent_session_id: Some("sid-main".into()),
                }),
            },
        ];
        let cleaned = sanitize_persisted_threads(input);
        assert_eq!(cleaned.len(), 2);
        assert_eq!(
            cleaned[0].model_override.as_ref().and_then(|m| m.model.as_deref()),
            Some("claude-sonnet-4-5")
        );
        assert_eq!(
            cleaned[1].model_override.as_ref().and_then(|m| m.model.as_deref()),
            Some("gpt-5.2")
        );
        assert_eq!(cleaned[0].source.as_ref().and_then(|s| s.page), Some(3));
        assert_eq!(cleaned[1].source.as_ref().and_then(|s| s.page), Some(7));
        assert!(
            !cleaned[0]
                .source
                .as_ref()
                .unwrap()
                .excerpt
                .contains("sk-ant-api03-1234567890abcdef"),
            "持久化侧聊来源摘录必须经 Rust 层脱敏"
        );
    }

    /// 原生分叉真跑（2026-11-11，默认不跑）：MESA_ASIDE_REAL=1，MESA_ASIDE_PROFILE=Claude Code 连接 id。
    /// 先落盘跑一段会话让它记住一个数，再分叉问它；断言分叉答得出、原会话文件一个字节没变
    #[test]
    #[ignore]
    fn fork_real_run() {
        if std::env::var("MESA_ASIDE_REAL").is_err() {
            return;
        }
        let store = crate::profiles::ProfileStore::new().unwrap();
        let all = store.list().unwrap();
        let id = std::env::var("MESA_ASIDE_PROFILE").unwrap_or_default();
        let profile = all
            .iter()
            .find(|p| p.id == id && p.agent == "claude-code")
            .expect("MESA_ASIDE_PROFILE 要是一条 Claude Code 连接");
        let cwd = crate::dirs::home_dir()
            .unwrap()
            .join(format!(".ccode-aside-real-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&cwd).unwrap();
        let (text, run) = crate::ai::run_agent_task(
            profile,
            profile.models.first().map(String::as_str),
            "记住这个数：7319。只回答「记住了」。",
            &cwd,
            std::time::Duration::from_secs(300),
            None,
            false,
            None,
            None,
        )
        .expect("落盘的那一段没跑成");
        eprintln!("原会话回答：{text}");
        let rec = crate::runs::run_get_sync(run).unwrap().unwrap();
        let sid = rec.session_id.clone().expect("没认出会话 id");
        let files: Vec<std::path::PathBuf> = walk(&crate::dirs::home_dir().unwrap().join(".claude/projects"))
            .into_iter()
            .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(&sid)))
            .collect();
        let before: Vec<Vec<u8>> = files.iter().map(|p| std::fs::read(p).unwrap()).collect();
        let mut cost = None;
        let answer = crate::ai::with_fork_session(sid.clone(), || {
            crate::ai::ai_inspect_readonly(
                all.clone(),
                Some(profile.id.clone()),
                None,
                &cwd,
                &[],
                fork_prompt("刚才让你记住的数是多少？"),
                None,
                None,
                Some(&mut cost),
                &[],
            )
        });
        eprintln!("分叉回答：{answer:?}");
        let after: Vec<Vec<u8>> = files.iter().map(|p| std::fs::read(p).unwrap()).collect();
        let _ = std::fs::remove_dir_all(&cwd);
        assert!(answer.unwrap().contains("7319"), "分叉没接上原会话的记忆");
        assert!(!files.is_empty(), "没找到原会话文件");
        assert_eq!(before, after, "原会话文件被改了");
    }

    fn walk(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut out = Vec::new();
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() {
                    out.extend(walk(&p));
                } else {
                    out.push(p);
                }
            }
        }
        out
    }
}
