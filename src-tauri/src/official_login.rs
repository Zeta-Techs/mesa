//! 官方账号卡片式登录会话（2026-12-07）：
//!
//! 严格守住「官方订阅令牌红线」（safety.md）：
//! - 只拉起用户本机未修改的官方 CLI 完成登录，Mesa 绝不读取、保存、刷新或转发任何 OAuth 令牌；
//! - 只从官方 CLI 的终端输出里提取公开的登录网址与一次性设备码，包装成前端引导卡片；
//! - 保留全部终端兜底能力（无独立登录子命令的 Gemini / Qwen / CodeBuddy 直接标 `needsTerminal: true`，
//!   其余家也随时可切换回内嵌终端）；
//! - 卡片展示的日志行一律经 `sessions::redact_sensitive_text` 脱敏，退出应用或取消登录时立刻结束子进程。

use portable_pty::{native_pty_system, ChildKiller, PtySize};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

const MAX_LOG_LINES: usize = 24;
const SESSION_RETENTION: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct OfficialLoginSessionDto {
    pub session_id: String,
    pub agent: String,
    pub binding_id: Option<String>,
    pub method: String,
    /// "running" | "succeeded" | "failed" | "cancelled" | "terminal_required"
    #[ts(type = "\"running\" | \"succeeded\" | \"failed\" | \"cancelled\" | \"terminal_required\"")]
    pub status: String,
    pub auth_url: Option<String>,
    pub device_code: Option<String>,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
    pub log_lines: Vec<String>,
    pub needs_terminal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct LoginHints {
    pub auth_url: Option<String>,
    pub device_code: Option<String>,
}

struct SessionState {
    dto: OfficialLoginSessionDto,
    raw_tail: String,
    updated_at: Instant,
    cancelled: bool,
}

struct ActiveLoginSession {
    state: Arc<Mutex<SessionState>>,
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    killer: Arc<Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>>,
    agent: String,
    binding_id: Option<String>,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, Arc<ActiveLoginSession>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 每家官方账号支持的卡片登录方式 → CLI 参数；None 表示该家无独立登录子命令（需在 TUI 终端内 `/auth`）
pub(crate) fn login_args_for_method(agent: &str, method: Option<&str>) -> Result<(String, Option<Vec<String>>), String> {
    let spec = crate::agent_specs::agent_spec(agent)
        .ok_or_else(|| format!("未知 Agent: {agent}"))?;
    let oa = spec
        .official_account
        .as_ref()
        .ok_or_else(|| format!("{} 暂不支持官方账号登录", spec.display_name))?;
    let requested = method.map(str::trim).filter(|s| !s.is_empty());
    match agent {
        "codex" => match requested.unwrap_or("browser") {
            "browser" => Ok(("browser".into(), Some(vec!["login".into()]))),
            "device" => Ok(("device".into(), Some(vec!["login".into(), "--device-auth".into()]))),
            other => Err(format!("Codex 不支持登录方式: {other}")),
        },
        "claude-code" => match requested.unwrap_or("claudeai") {
            "claudeai" => Ok(("claudeai".into(), Some(vec!["auth".into(), "login".into(), "--claudeai".into()]))),
            "sso" => Ok(("sso".into(), Some(vec!["auth".into(), "login".into(), "--sso".into()]))),
            other => Err(format!("Claude Code 不支持登录方式: {other}")),
        },
        "agy" => match requested.unwrap_or("browser") {
            "browser" => Ok(("browser".into(), Some(vec!["acp".into(), "--login".into()]))),
            other => Err(format!("Antigravity 不支持登录方式: {other}")),
        },
        _ => {
            if oa.login_cmd.is_empty() {
                Ok(("terminal".into(), None))
            } else {
                let m = requested.unwrap_or("default");
                if m != "default" && m != "browser" {
                    return Err(format!("{} 不支持登录方式: {m}", spec.display_name));
                }
                Ok((
                    "default".into(),
                    Some(oa.login_cmd.iter().map(|s| (*s).to_string()).collect()),
                ))
            }
        }
    }
}

/// 剥离 ANSI 控制序列（CSI / OSC / 双字节转义）并把 CR 归并成可读纯文本
pub(crate) fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'[' => {
                    // CSI: ESC [ ... final byte 0x40..=0x7E
                    i += 1;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                }
                b']' => {
                    // OSC: ESC ] ... BEL or ESC \
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                b'(' | b')' | b'*' | b'+' => {
                    i += 1;
                    if i < bytes.len() && bytes[i] < 0x80 {
                        i += 1;
                    }
                }
                _ => {
                    if bytes[i] < 0x80 {
                        i += 1;
                    }
                }
            }
            continue;
        }
        if bytes[i] == b'\r' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 1;
                continue;
            }
            out.push('\n');
            i += 1;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        if !ch.is_control() || ch == '\n' || ch == '\t' {
            out.push(ch);
        }
        i += ch.len_utf8();
    }
    out
}

fn trim_url_trailing(raw: &str) -> &str {
    raw.trim_end_matches(|c: char| {
        matches!(
            c,
            '.' | ',' | ';' | ':' | ')' | ']' | '}' | '>' | '"' | '\'' | '`' | '。' | '，'
        )
    })
}

fn url_priority(url: &str) -> i32 {
    let lower = url.to_ascii_lowercase();
    let mut score = 0;
    if lower.starts_with("https://") {
        score += 20;
    } else if lower.starts_with("http://localhost") || lower.starts_with("http://127.0.0.1") {
        score += 5;
    }
    for kw in [
        "oauth",
        "authorize",
        "device",
        "login",
        "signin",
        "sign-in",
        "codex/device",
        "auth.openai.com",
        "chatgpt.com",
        "claude.ai",
        "accounts.google.com",
        "accounts.x.ai",
        "auth.x.ai",
        "moonshot",
        "kimi",
        "cursor",
    ] {
        if lower.contains(kw) {
            score += 10;
        }
    }
    for low in ["docs.", "help.", "support.", "github.com/", "privacy", "terms", "status."] {
        if lower.contains(low) {
            score -= 25;
        }
    }
    score
}

fn looks_like_device_code_token(token: &str) -> bool {
    let cleaned = token.trim_matches(|c: char| {
        matches!(c, '(' | ')' | '[' | ']' | '{' | '}' | '"' | '\'' | '`' | ',' | '.' | ':' | ';')
    });
    if cleaned.len() < 7 || cleaned.len() > 14 {
        return false;
    }
    let parts: Vec<&str> = cleaned.split('-').collect();
    if parts.len() != 2 {
        return false;
    }
    let (a, b) = (parts[0], parts[1]);
    if !(3..=6).contains(&a.len()) || !(3..=6).contains(&b.len()) {
        return false;
    }
    let all_upper_alnum = |s: &str| {
        s.bytes()
            .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit())
    };
    if !all_upper_alnum(a) || !all_upper_alnum(b) {
        return false;
    }
    // 排除纯年份日期（如 2026-1207）或纯常见词（如 AUTO-SAVE）
    let has_alpha = cleaned.bytes().any(|ch| ch.is_ascii_uppercase());
    let has_digit = cleaned.bytes().any(|ch| ch.is_ascii_digit());
    has_alpha && (has_digit || (a.len() == 4 && b.len() == 4))
}

/// 从去噪后的登录输出里提取最佳登录网址与设备码
pub(crate) fn extract_login_hints(lines: &[String]) -> LoginHints {
    let mut best_url: Option<(i32, String)> = None;
    let mut device_code: Option<String> = None;

    // 兼容被 PTY 折行拆开的超长 OAuth URL：连续两行中首行含 https:// 且次行像 URL 续段（无空格且不含中文）时尝试拼接
    let mut joined_candidates: Vec<String> = Vec::with_capacity(lines.len());
    let mut idx = 0;
    while idx < lines.len() {
        let cur = lines[idx].trim();
        if let Some(pos) = cur.find("https://").or_else(|| cur.find("http://")) {
            let mut combined = cur[pos..].to_string();
            // 如果整行本身到末尾没有空白，检查后续行是否为折行续段
            if !combined.contains(char::is_whitespace) {
                let mut next = idx + 1;
                while next < lines.len() {
                    let seg = lines[next].trim();
                    if seg.is_empty()
                        || seg.contains(char::is_whitespace)
                        || seg.starts_with("http://")
                        || seg.starts_with("https://")
                        || !seg.is_ascii()
                        || looks_like_device_code_token(seg)
                    {
                        break;
                    }
                    combined.push_str(seg);
                    next += 1;
                }
            }
            joined_candidates.push(combined);
        }
        idx += 1;
    }

    for cand in &joined_candidates {
        for token in cand.split_whitespace() {
            if let Some(pos) = token.find("https://").or_else(|| token.find("http://")) {
                let url = trim_url_trailing(&token[pos..]);
                if url.len() > 10 {
                    let score = url_priority(url);
                    if score > 0
                        && best_url
                            .as_ref()
                            .is_none_or(|(best, _)| score >= *best)
                    {
                        best_url = Some((score, url.to_string()));
                    }
                }
            }
        }
    }

    // 设备码提取：优先看带 code/验证码 提示语的附近行，其次扫独立成行的 XXXX-XXXXX
    for (line_idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.contains("http://") || trimmed.contains("https://") {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        let prev_is_code_prompt = line_idx > 0 && {
            let prev = lines[line_idx - 1].to_ascii_lowercase();
            prev.contains("code") || prev.contains("验证码") || prev.contains("设备码")
        };
        let is_code_line = lower.contains("code")
            || lower.contains("验证码")
            || lower.contains("设备码")
            || prev_is_code_prompt;

        if is_code_line {
            for token in trimmed.split_whitespace() {
                if looks_like_device_code_token(token) {
                    let clean = token.trim_matches(|c: char| {
                        matches!(c, '(' | ')' | '[' | ']' | '{' | '}' | '"' | '\'' | '`' | ',' | '.' | ':' | ';')
                    });
                    device_code = Some(clean.to_string());
                    break;
                }
            }
        } else if trimmed.split_whitespace().count() == 1 && looks_like_device_code_token(trimmed) {
            let clean = trimmed.trim_matches(|c: char| {
                matches!(c, '(' | ')' | '[' | ']' | '{' | '}' | '"' | '\'' | '`' | ',' | '.' | ':' | ';')
            });
            device_code = Some(clean.to_string());
        }
        if device_code.is_some() {
            break;
        }
    }

    LoginHints {
        auth_url: best_url.map(|(_, u)| u),
        device_code,
    }
}

fn push_chunk(state: &mut SessionState, chunk: &str) {
    let clean = strip_ansi(chunk);
    if clean.is_empty() {
        return;
    }
    state.raw_tail.push_str(&clean);
    if state.raw_tail.len() > 16_384 {
        let mut cut = state.raw_tail.len() - 12_000;
        while cut < state.raw_tail.len() && !state.raw_tail.is_char_boundary(cut) {
            cut += 1;
        }
        state.raw_tail.drain(..cut);
    }

    let raw_lines: Vec<String> = state
        .raw_tail
        .lines()
        .map(|l| l.trim_end().to_string())
        .filter(|l| !l.trim().is_empty())
        .collect();

    let hints = extract_login_hints(&raw_lines);
    if let Some(url) = hints.auth_url {
        state.dto.auth_url = Some(url);
    }
    if let Some(code) = hints.device_code {
        state.dto.device_code = Some(code);
    }

    let start = raw_lines.len().saturating_sub(MAX_LOG_LINES);
    state.dto.log_lines = raw_lines[start..]
        .iter()
        .map(|l| crate::sessions::redact_sensitive_text(l))
        .collect();
    state.updated_at = Instant::now();
}

fn prune_stale_sessions(map: &mut HashMap<String, Arc<ActiveLoginSession>>) {
    let now = Instant::now();
    map.retain(|_, s| {
        let Ok(st) = s.state.lock() else {
            return false;
        };
        st.dto.status == "running" || now.duration_since(st.updated_at) < SESSION_RETENTION
    });
}

fn cancel_session_arc(session: &Arc<ActiveLoginSession>) {
    {
        let mut st = session.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.dto.status == "running" {
            st.cancelled = true;
            st.dto.status = "cancelled".into();
            st.updated_at = Instant::now();
        }
    }
    if let Some(mut killer) = session.killer.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = killer.kill();
    }
    drop(session.writer.lock().unwrap_or_else(|e| e.into_inner()).take());
}

/// 取消同 (agent, binding_id) 上次仍在跑的登录会话，避免弹两个登录页打架
fn cancel_matching(agent: &str, binding_id: Option<&str>) {
    let victims: Vec<Arc<ActiveLoginSession>> = {
        let mut map = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        prune_stale_sessions(&mut map);
        map.values()
            .filter(|s| s.agent == agent && s.binding_id.as_deref() == binding_id)
            .cloned()
            .collect()
    };
    for v in victims {
        cancel_session_arc(&v);
    }
}

/// 应用退出前清理全部仍在跑的官方登录子进程
pub(crate) fn shutdown() {
    let all: Vec<Arc<ActiveLoginSession>> = {
        let mut map = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        map.drain().map(|(_, v)| v).collect()
    };
    for s in all {
        cancel_session_arc(&s);
    }
}

fn resolve_login_env(
    agent: &str,
    binding_id: Option<&str>,
) -> Result<(BTreeMap<String, String>, Vec<String>), String> {
    let spec = crate::agent_specs::agent_spec(agent)
        .ok_or_else(|| format!("未知 Agent: {agent}"))?;
    let purge: Vec<String> = spec
        .official_account
        .as_ref()
        .map(|oa| oa.env_purge_list.iter().map(|s| (*s).to_string()).collect())
        .unwrap_or_default();

    let mut env: BTreeMap<String, String> = crate::settings::official_outbound_env()
        .into_iter()
        .collect();

    if let Some(bid) = binding_id.filter(|s| !s.trim().is_empty()) {
        if let Ok(store) = crate::profiles::ProfileStore::new() {
            if let Ok(profile) = store.get(bid) {
                if let Some(dir) = profile.official_isolated_dir() {
                    for (k, v) in crate::official_accounts::login_env_for_isolated(agent, &dir) {
                        env.insert(k, v);
                    }
                }
                if let Some(raw_home) = profile
                    .runtime_overrides
                    .home_dir
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if let Some(var) = crate::agents::config_dir_env_for_agent(agent) {
                        let expanded = crate::agents::expand_user_path(raw_home)
                            .to_string_lossy()
                            .into_owned();
                        env.insert(var.to_string(), expanded);
                    }
                }
                for (k, v) in profile.extra_env {
                    env.insert(k, v);
                }
            }
        }
    }
    Ok((env, purge))
}

fn start_login_blocking(
    agent: String,
    binding_id: Option<String>,
    method: Option<String>,
) -> Result<OfficialLoginSessionDto, String> {
    let (resolved_method, args_opt) = login_args_for_method(&agent, method.as_deref())?;
    let session_id = format!("login-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);

    let Some(args) = args_opt else {
        return Ok(OfficialLoginSessionDto {
            session_id,
            agent,
            binding_id,
            method: resolved_method,
            status: "terminal_required".into(),
            auth_url: None,
            device_code: None,
            exit_code: None,
            error: None,
            log_lines: Vec::new(),
            needs_terminal: true,
        });
    };

    let spec = crate::agent_specs::agent_spec(&agent)
        .ok_or_else(|| format!("未知 Agent: {agent}"))?;
    let bin = if let Some(bid) = binding_id.as_deref().filter(|s| !s.trim().is_empty()) {
        if let Ok(store) = crate::profiles::ProfileStore::new() {
            if let Ok(p) = store.get(bid) {
                crate::agents::resolve_profile_binary(&p)?
            } else {
                crate::agents::resolve_binary(spec.binary).ok_or_else(|| {
                    format!("未找到 {} 可执行程序（{}），请先安装", spec.display_name, spec.binary)
                })?
            }
        } else {
            crate::agents::resolve_binary(spec.binary).ok_or_else(|| {
                format!("未找到 {} 可执行程序（{}），请先安装", spec.display_name, spec.binary)
            })?
        }
    } else {
        crate::agents::resolve_binary(spec.binary).ok_or_else(|| {
            format!("未找到 {} 可执行程序（{}），请先安装", spec.display_name, spec.binary)
        })?
    };

    cancel_matching(&agent, binding_id.as_deref());
    let (extra_env, purge_env) = resolve_login_env(&agent, binding_id.as_deref())?;

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 32,
            cols: 140,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("初始化登录终端失败: {e}"))?;

    let mut cmd = crate::process::pty_command(&bin, &args);
    if let Some(home) = crate::dirs::home_dir() {
        cmd.cwd(home);
    }
    cmd.env_remove("NO_COLOR");
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Mesa");
    for k in &purge_env {
        cmd.env_remove(k);
    }
    for (k, v) in &extra_env {
        cmd.env(k, v);
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("启动 {} 登录失败: {e}", spec.display_name))?;
    drop(pair.slave);

    let killer = child.clone_killer();
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("监听登录输出失败: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("打开登录输入通道失败: {e}"))?;

    let initial_dto = OfficialLoginSessionDto {
        session_id: session_id.clone(),
        agent: agent.clone(),
        binding_id: binding_id.clone(),
        method: resolved_method,
        status: "running".into(),
        auth_url: None,
        device_code: None,
        exit_code: None,
        error: None,
        log_lines: Vec::new(),
        needs_terminal: false,
    };

    let state = Arc::new(Mutex::new(SessionState {
        dto: initial_dto.clone(),
        raw_tail: String::new(),
        updated_at: Instant::now(),
        cancelled: false,
    }));
    let writer_arc: Arc<Mutex<Option<Box<dyn Write + Send>>>> = Arc::new(Mutex::new(Some(writer)));
    let killer_arc: Arc<Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>> =
        Arc::new(Mutex::new(Some(killer)));

    let session = Arc::new(ActiveLoginSession {
        state: Arc::clone(&state),
        writer: Arc::clone(&writer_arc),
        killer: Arc::clone(&killer_arc),
        agent: agent.clone(),
        binding_id: binding_id.clone(),
    });
    {
        let mut map = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        prune_stale_sessions(&mut map);
        map.insert(session_id.clone(), Arc::clone(&session));
    }

    // 输出读取线程：保持 pair.master 存活直至读完，避免 PTY 提前关闭
    let state_reader = Arc::clone(&state);
    std::thread::spawn(move || {
        let _master_keepalive = pair.master;
        let mut r = reader;
        let mut buf = [0u8; 4096];
        loop {
            match r.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    let mut st = state_reader.lock().unwrap_or_else(|e| e.into_inner());
                    push_chunk(&mut st, &chunk);
                }
                Err(_) => break,
            }
        }
    });

    // 退出等待线程：CLI 退出后更新状态并清理句柄
    let state_wait = Arc::clone(&state);
    let writer_wait = Arc::clone(&writer_arc);
    let killer_wait = Arc::clone(&killer_arc);
    std::thread::spawn(move || {
        let status = child.wait();
        drop(killer_wait.lock().unwrap_or_else(|e| e.into_inner()).take());
        drop(writer_wait.lock().unwrap_or_else(|e| e.into_inner()).take());
        let mut st = state_wait.lock().unwrap_or_else(|e| e.into_inner());
        if st.cancelled {
            return;
        }
        match status {
            Ok(es) => {
                let code = es.exit_code() as i32;
                st.dto.exit_code = Some(code);
                if es.success() {
                    st.dto.status = "succeeded".into();
                } else {
                    st.dto.status = "failed".into();
                    st.dto.error = Some(format!("官方登录命令退出（状态码 {code}），可查看日志或改用终端登录"));
                }
            }
            Err(e) => {
                st.dto.status = "failed".into();
                st.dto.error = Some(format!("等待登录结束失败: {e}"));
            }
        }
        st.updated_at = Instant::now();
    });

    Ok(initial_dto)
}

#[tauri::command]
pub async fn official_login_start(
    agent: String,
    binding_id: Option<String>,
    method: Option<String>,
) -> Result<OfficialLoginSessionDto, String> {
    tauri::async_runtime::spawn_blocking(move || start_login_blocking(agent, binding_id, method))
        .await
        .map_err(|e| format!("启动官方登录失败: {e}"))?
}

#[tauri::command]
pub async fn official_login_poll(session_id: String) -> Result<OfficialLoginSessionDto, String> {
    let session = {
        let map = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        map.get(&session_id).cloned()
    }
    .ok_or_else(|| "登录会话不存在或已过期".to_string())?;
    let st = session.state.lock().unwrap_or_else(|e| e.into_inner());
    Ok(st.dto.clone())
}

#[tauri::command]
pub async fn official_login_send_input(session_id: String, input: String) -> Result<(), String> {
    let session = {
        let map = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        map.get(&session_id).cloned()
    }
    .ok_or_else(|| "登录会话已结束".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = session.writer.lock().unwrap_or_else(|e| e.into_inner());
        let w = guard.as_mut().ok_or_else(|| "登录进程已关闭".to_string())?;
        let line = if input.ends_with('\n') || input.ends_with('\r') {
            input
        } else {
            format!("{input}\r\n")
        };
        w.write_all(line.as_bytes())
            .and_then(|_| w.flush())
            .map_err(|e| format!("发送输入失败: {e}"))
    })
    .await
    .map_err(|e| format!("发送输入失败: {e}"))?
}

#[tauri::command]
pub async fn official_login_cancel(session_id: String) -> Result<(), String> {
    let session = {
        let map = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        map.get(&session_id).cloned()
    };
    if let Some(s) = session {
        tauri::async_runtime::spawn_blocking(move || cancel_session_arc(&s))
            .await
            .map_err(|e| format!("取消登录失败: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ansi_cleans_csi_osc_and_cr() {
        let raw = "\x1b[32mOpen:\x1b[0m \x1b]8;;https://auth.openai.com/codex/device\x07https://auth.openai.com/codex/device\x1b]8;;\x07\r\nCode: \x1b[1mABCD-12345\x1b[0m\r";
        let clean = strip_ansi(raw);
        assert!(clean.contains("https://auth.openai.com/codex/device"));
        assert!(clean.contains("Code: ABCD-12345"));
        assert!(!clean.contains('\x1b'));
    }

    #[test]
    fn extract_codex_device_auth_url_and_code() {
        let lines: Vec<String> = vec![
            "Follow these steps to sign in with ChatGPT using device code authorization:".into(),
            "1. Open this link in your browser and sign in to your account".into(),
            "   https://auth.openai.com/codex/device".into(),
            "2. Enter this one-time code (expires in 15 minutes)".into(),
            "   WXYZ-48291".into(),
        ];
        let hints = extract_login_hints(&lines);
        assert_eq!(hints.auth_url.as_deref(), Some("https://auth.openai.com/codex/device"));
        assert_eq!(hints.device_code.as_deref(), Some("WXYZ-48291"));
    }

    #[test]
    fn extract_prefers_oauth_url_over_docs_and_handles_wrapped_url() {
        let lines: Vec<String> = vec![
            "Need help? See https://docs.anthropic.com/en/docs/claude-code".into(),
            "Visit https://claude.ai/oauth/authorize?client_id=abc123&redirect_uri=".into(),
            "http%3A%2F%2Flocalhost%3A54321%2Fcallback.".into(),
        ];
        let hints = extract_login_hints(&lines);
        assert_eq!(
            hints.auth_url.as_deref(),
            Some("https://claude.ai/oauth/authorize?client_id=abc123&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback")
        );
        assert_eq!(hints.device_code, None);
    }

    #[test]
    fn login_args_cover_guided_and_terminal_agents() {
        assert_eq!(
            login_args_for_method("codex", None).unwrap(),
            ("browser".into(), Some(vec!["login".into()]))
        );
        assert_eq!(
            login_args_for_method("codex", Some("device")).unwrap(),
            ("device".into(), Some(vec!["login".into(), "--device-auth".into()]))
        );
        assert_eq!(
            login_args_for_method("claude-code", Some("sso")).unwrap(),
            ("sso".into(), Some(vec!["auth".into(), "login".into(), "--sso".into()]))
        );
        assert_eq!(
            login_args_for_method("agy", None).unwrap(),
            ("browser".into(), Some(vec!["acp".into(), "--login".into()]))
        );
        assert_eq!(
            login_args_for_method("gemini", None).unwrap(),
            ("terminal".into(), None)
        );
        assert!(login_args_for_method("opencode", None).is_err());
        assert!(login_args_for_method("codex", Some("bogus")).is_err());
    }

    #[test]
    fn push_chunk_redacts_secrets_in_log_lines() {
        let mut state = SessionState {
            dto: OfficialLoginSessionDto {
                session_id: "s1".into(),
                agent: "codex".into(),
                binding_id: None,
                method: "device".into(),
                status: "running".into(),
                auth_url: None,
                device_code: None,
                exit_code: None,
                error: None,
                log_lines: Vec::new(),
                needs_terminal: false,
            },
            raw_tail: String::new(),
            updated_at: Instant::now(),
            cancelled: false,
        };
        push_chunk(
            &mut state,
            "Open https://auth.openai.com/codex/device\nCode: ABCD-99881\nBearer sk-ant-api03-secretvalue12345678901234567890\n",
        );
        assert_eq!(
            state.dto.auth_url.as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
        assert_eq!(state.dto.device_code.as_deref(), Some("ABCD-99881"));
        assert!(!state.dto.log_lines.join("\n").contains("secretvalue1234567890"));
    }

    #[test]
    fn strip_ansi_does_not_panic_when_esc_precedes_multibyte_utf8() {
        assert_eq!(strip_ansi("\x1b中文登录提示"), "中文登录提示");
        assert_eq!(strip_ansi("\x1b(中文https://example.com"), "中文https://example.com");
    }
}
