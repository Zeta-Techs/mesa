//! 多官方账号管理（2026-11-21，设计稿 docs/design-multi-official-accounts.md）：
//! - 目录隔离并发（6 家，凭据只读、绝不刷新/回写）：
//!   Claude Code (`CLAUDE_CONFIG_DIR`)、Codex (`CODEX_HOME`)、Grok Build (`GROK_HOME`)、
//!   Kimi Code (`KIMI_CODE_HOME` + `KIMI_SHARE_DIR`)、Gemini CLI (`GEMINI_CLI_HOME`)、
//!   CodeBuddy (`CODEBUDDY_CONFIG_DIR`)。
//! - Antigravity CLI (`agy`)：底层写死全局单条系统钥匙串、没有官方多账号参数，只有一个默认官方号。
//!   旧版托管快照多号（复制凭据、切号写钥匙串、自己刷新令牌）2026-12-01 撤下，启动时由 `retire_agy_snapshots` 收尾。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const OFFICIAL_ACCOUNTS_DIR: &str = "official-accounts";
/// 旧版 Antigravity 托管快照库的文件名：只用于启动时删掉它（`retire_agy_snapshots`）
const AGY_ACCOUNTS_FILE: &str = "agy-accounts.json";
const AGY_KEYCHAIN_SERVICE: &str = "gemini";
const AGY_KEYCHAIN_ACCOUNT: &str = "antigravity";

// ===== 核心模型（与 profiles.rs / 前端 types.ts 共享） =====

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum OfficialAccountMode {
    /// 指向本机 CLI 默认登录位置（~/.claude、~/.codex、系统默认钥匙串）。
    /// 旧版 Antigravity 托管快照（`managedSnapshot`）读入时并成这一项
    #[default]
    #[serde(alias = "managedSnapshot")]
    Default,
    /// Mesa 管理的隔离目录（Claude: CLAUDE_CONFIG_DIR / Codex: CODEX_HOME）
    IsolatedDir,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct OfficialAccountRef {
    #[serde(default)]
    pub mode: OfficialAccountMode,
    /// 隔离目录的相对短 ID（防绝对路径污染配置导出）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_dir_id: Option<String>,
    /// 旧版 Antigravity 托管快照 ID：只读不写，启动时据此认出旧托管连接并清掉（`strip_legacy_agy_refs`）
    #[serde(rename = "snapshotId", default, skip_serializing)]
    pub legacy_snapshot_id: Option<String>,
    /// 非敏感展示副标题（如邮箱、组织名），仅作界面区分
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_hint: Option<String>,
    /// 隔离目录模式是否共享主目录的非凭证配置（技能、提示词、配置等），只单独保存登录状态
    #[serde(default)]
    pub share_home: bool,
}

/// 连接页展示的单条官方绑定状态 DTO
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialBindingStatusDto {
    pub binding_id: String,
    pub agent: String,
    pub name: String,
    pub mode: OfficialAccountMode,
    pub connected: bool,
    pub detail: Option<String>,
    pub email: Option<String>,
    pub plan: Option<String>,
    /// 登录命令（已拼好，可直接进终端执行）
    pub login_command: Option<String>,
    /// 登录需注入的环境变量（含隔离目录 + 出网代理）
    pub login_env: BTreeMap<String, String>,
    /// 仅本机参考，非敏感
    pub isolated_dir: Option<String>,
    /// 是否启用了「只隔登录、共享配置」模式
    pub share_home: bool,
}

/// 创建附加官方账号的返回结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOfficialAccountResult {
    pub profile: crate::profiles::Profile,
    pub login_command: Option<String>,
    pub login_env: BTreeMap<String, String>,
    pub already_connected: bool,
}

/// 哪几家 Agent 能加多个官方账号：都靠 CLI 官方支持的配置目录隔离
pub fn is_isolated_dir_agent(agent: &str) -> bool {
    matches!(
        agent,
        "claude-code" | "codex" | "grok" | "kimi" | "gemini" | "codebuddy"
    )
}

// ===== 隔离目录管理（Claude / Codex） =====

pub fn official_accounts_root() -> Result<PathBuf, String> {
    let base = crate::storage::config_root().ok_or_else(|| "无法确定平台配置目录".to_string())?;
    Ok(base.join(OFFICIAL_ACCOUNTS_DIR))
}

pub fn validate_local_dir_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 {
        return Err("隔离目录标识长度不合法".into());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("隔离目录标识只能包含字母、数字、连字符和下划线".into());
    }
    Ok(())
}

fn agent_dir_segment(agent: &str) -> Result<&'static str, String> {
    match agent {
        "claude-code" => Ok("claude"),
        "codex" => Ok("codex"),
        "grok" => Ok("grok"),
        "kimi" => Ok("kimi"),
        "gemini" => Ok("gemini"),
        "codebuddy" => Ok("codebuddy"),
        other => Err(format!("{other} 不支持隔离目录模式")),
    }
}

pub fn isolated_dir_path(agent: &str, local_dir_id: &str) -> Result<PathBuf, String> {
    validate_local_dir_id(local_dir_id)?;
    let seg = agent_dir_segment(agent)?;
    Ok(official_accounts_root()?.join(seg).join(local_dir_id))
}

pub fn ensure_isolated_dir(agent: &str, local_dir_id: &str) -> Result<PathBuf, String> {
    let dir = isolated_dir_path(agent, local_dir_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建隔离账号目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// 「只隔登录、共享配置」模式允许从主目录链入隔离目录的非凭证条目白名单。
/// 红线：严禁把任何登录凭据文件（auth.json / .credentials.json / oauth_creds.json / credentials / .claude.json / google_accounts.json）放进白名单。
pub fn shared_entries_for_agent(agent: &str) -> &'static [&'static str] {
    match agent {
        "codex" => &["skills", "prompts", "instructions.md", "AGENTS.md", "config.toml"],
        "claude-code" => &["skills", "commands", "agents", "CLAUDE.md", "settings.json"],
        "grok" => &["skills", "config.toml"],
        "kimi" => &["skills", "config.toml"],
        "gemini" => &["skills", "GEMINI.md", "settings.json"],
        "codebuddy" => &["skills", "settings.json"],
        _ => &[],
    }
}

fn primary_config_dir(agent: &str, home: &Path) -> Option<PathBuf> {
    match agent {
        "claude-code" => Some(home.join(".claude")),
        "codex" => Some(home.join(".codex")),
        "grok" => Some(home.join(".grok")),
        "kimi" => Some(home.join(".kimi-code")),
        "gemini" => Some(home.join(".gemini")),
        "codebuddy" => Some(home.join(".codebuddy")),
        _ => None,
    }
}

fn isolated_config_target(agent: &str, isolated_root: &Path) -> PathBuf {
    if agent == "gemini" {
        isolated_root.join(".gemini")
    } else {
        isolated_root.to_path_buf()
    }
}

/// 将主目录里已存在的白名单非凭证条目安全链入隔离目录（幂等：目标已存在不覆盖，源不存在跳过）。
/// 返回本次新建的共享条目数。
pub fn link_shared_home_entries(agent: &str, primary_dir: &Path, isolated_root: &Path) -> usize {
    let entries = shared_entries_for_agent(agent);
    if entries.is_empty() || !primary_dir.exists() {
        return 0;
    }
    let target_dir = isolated_config_target(agent, isolated_root);
    if std::fs::create_dir_all(&target_dir).is_err() {
        return 0;
    }
    let mut linked = 0;
    for name in entries {
        let src = primary_dir.join(name);
        if !src.exists() {
            continue;
        }
        let dst = target_dir.join(name);
        if dst.symlink_metadata().is_ok() {
            continue;
        }
        if link_or_copy_entry(&src, &dst) {
            linked += 1;
        }
    }
    linked
}

#[cfg(unix)]
fn link_or_copy_entry(src: &Path, dst: &Path) -> bool {
    std::os::unix::fs::symlink(src, dst).is_ok()
}

#[cfg(windows)]
fn link_or_copy_entry(src: &Path, dst: &Path) -> bool {
    if src.is_dir() {
        if std::os::windows::fs::symlink_dir(src, dst).is_ok() {
            return true;
        }
        copy_dir_shallow(src, dst).is_ok()
    } else {
        if std::os::windows::fs::symlink_file(src, dst).is_ok() {
            return true;
        }
        std::fs::copy(src, dst).is_ok()
    }
}

#[cfg(windows)]
fn copy_dir_shallow(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_shallow(&from, &to)?;
        } else if ty.is_file() {
            let _ = std::fs::copy(&from, &to);
        }
    }
    Ok(())
}

/// 启动共享配置型隔离账号前幂等补齐新装的技能/配置链接（不改原文件、不碰登录态）
pub fn sync_shared_home_for_profile(profile: &crate::profiles::Profile) {
    let Some(r) = profile.official_ref.as_ref() else {
        return;
    };
    if r.mode != OfficialAccountMode::IsolatedDir || !r.share_home {
        return;
    }
    let Some(iso_dir) = profile.official_isolated_dir() else {
        return;
    };
    let Some(home) = crate::dirs::home_dir() else {
        return;
    };
    let Some(primary) = primary_config_dir(&profile.agent, &home) else {
        return;
    };
    let _ = link_shared_home_entries(&profile.agent, &primary, &iso_dir);
}

/// 安全移除隔离目录：先显式解绑直接子级与 `.gemini/` 下的符号链接，再删目录，绝不跟着链接删主目录文件
fn remove_isolated_dir_at(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    for sub in [dir.to_path_buf(), dir.join(".gemini")] {
        let Ok(entries) = std::fs::read_dir(&sub) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                if std::fs::remove_file(&path).is_err() {
                    let _ = std::fs::remove_dir(&path);
                }
            }
        }
    }
    std::fs::remove_dir_all(dir).map_err(|e| format!("清理隔离账号目录失败: {e}"))
}

/// 删除附加隔离账号的本地目录（绝不碰默认目录）。Claude 的登录在 macOS 上存在钥匙串里、不在目录里：
/// 先用 Claude Code 自己的 `auth logout`（带这个 CLAUDE_CONFIG_DIR）退出，由 CLI 清掉它的登录存储，Mesa 不直接动钥匙串
pub fn remove_isolated_dir(agent: &str, local_dir_id: &str) -> Result<(), String> {
    let dir = isolated_dir_path(agent, local_dir_id)?;
    if agent == "claude-code" && dir.exists() {
        crate::official_cli::claude_logout(&dir);
    }
    remove_isolated_dir_at(&dir)
}

/// 枚举某 Agent 所有已登记的附加隔离目录 `(binding_id, path)`
pub fn all_isolated_roots(agent: &str) -> Vec<(String, PathBuf)> {
    if !is_isolated_dir_agent(agent) {
        return Vec::new();
    }
    let Ok(bindings) = crate::gateway_store::load_bindings() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for b in bindings {
        if b.agent != agent || b.kind != crate::profiles::BindingKind::Official {
            continue;
        }
        let Some(r) = b.official_ref.as_ref() else {
            continue;
        };
        if r.mode != OfficialAccountMode::IsolatedDir {
            continue;
        }
        let Some(dir_id) = r.local_dir_id.as_deref() else {
            continue;
        };
        if let Ok(path) = isolated_dir_path(agent, dir_id) {
            out.push((b.id, path));
        }
    }
    out
}

/// 给定历史会话文件路径，检查它是否落在某个附加隔离账号目录内；命中时返回该隔离目录（供续聊回注环境变量）
#[allow(dead_code)]
pub fn isolated_dir_for_session_file(agent: &str, file_path: &Path) -> Option<PathBuf> {
    let canon_file = file_path.canonicalize().unwrap_or_else(|_| file_path.to_path_buf());
    for (_, root) in all_isolated_roots(agent) {
        let canon_root = root.canonicalize().unwrap_or_else(|_| root.clone());
        if canon_file.starts_with(&canon_root) || file_path.starts_with(&root) {
            return Some(root);
        }
    }
    None
}

fn outbound_env_map() -> BTreeMap<String, String> {
    crate::settings::official_outbound_env().into_iter().collect()
}

/// 为指定隔离目录构造官方账号登录 env（叠加出网代理 + 对应隔离目录变量）
pub fn login_env_for_isolated(agent: &str, dir: &Path) -> BTreeMap<String, String> {
    let mut env = outbound_env_map();
    let dir_str = dir.to_string_lossy().to_string();
    match agent {
        "claude-code" => {
            env.insert("CLAUDE_CONFIG_DIR".into(), dir_str);
        }
        "codex" => {
            env.insert("CODEX_HOME".into(), dir_str);
        }
        "grok" => {
            env.insert("GROK_HOME".into(), dir_str);
        }
        "kimi" => {
            env.insert("KIMI_CODE_HOME".into(), dir_str);
            // 同步隔离旧版 kimi-cli 目录，避免落回 ~/.kimi
            env.insert(
                "KIMI_SHARE_DIR".into(),
                dir.join("legacy").to_string_lossy().to_string(),
            );
        }
        "gemini" => {
            // GEMINI_CLI_HOME 顶替家目录，CLI 会在其下读写 .gemini/
            env.insert("GEMINI_CLI_HOME".into(), dir_str);
        }
        "codebuddy" => {
            env.insert("CODEBUDDY_CONFIG_DIR".into(), dir_str);
        }
        _ => {}
    }
    env
}

// ===== 隔离账号登录态 / 身份探测 =====
// 只看登录记录在不在（不取令牌值来用）；邮箱、套餐问官方 CLI 或读配置里的非令牌字段，都没有就不显示（safety.md「官方订阅令牌红线」）

/// 从 Claude 配置目录的 `.claude.json` 只读提取账号邮箱/组织提示（非敏感）
pub fn read_claude_account_hint(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join(".claude.json")).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let oa = v.get("oauthAccount")?;
    let email = oa
        .get("emailAddress")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let org = oa
        .get("organizationName")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (email, org) {
        (Some(e), Some(o)) if !e.eq_ignore_ascii_case(o) => Some(format!("{e} · {o}")),
        (Some(e), _) => Some(e.to_string()),
        (None, Some(o)) => Some(o.to_string()),
        (None, None) => None,
    }
}

/// 探测某个隔离 `CLAUDE_CONFIG_DIR` 的登录态、邮箱和套餐：问 `claude auth status --json`（本地读，不碰钥匙串里的令牌）
pub fn probe_isolated_claude(dir: &Path) -> (bool, Option<String>, Option<String>) {
    let hint = read_claude_account_hint(dir);
    match crate::official_cli::claude_auth_status(Some(dir)) {
        Some(a) if a.logged_in && a.subscription => (
            true,
            a.email.or(hint),
            crate::official_quota::claude_plan_label(a.subscription_type.as_deref(), a.plan_tier.as_deref()),
        ),
        _ => (false, hint, None),
    }
}

/// 探测某个隔离 `CODEX_HOME` 的登录态、邮箱和套餐：登录在不在只看 `auth.json` 有没有 `tokens` 段，
/// 邮箱与套餐问 Codex app-server 的 `account/read`（本地读、按 auth.json 修改时间缓存）
pub fn probe_isolated_codex(dir: &Path) -> (bool, Option<String>, Option<String>) {
    if !crate::official_quota::codex_chatgpt_login_present(dir) {
        return (false, None, None);
    }
    match crate::official_cli::codex_identity(dir) {
        Some((email, plan)) => (true, email, plan.as_deref().and_then(crate::official_quota::codex_plan_label)),
        None => (true, None, None),
    }
}

/// 只读探测某个隔离 `GROK_HOME` 的登录态（auth.json 中存在非空 `key` 的 OIDC / sign-in 条目）
pub fn probe_isolated_grok(dir: &Path) -> (bool, Option<String>, Option<String>) {
    let Ok(text) = std::fs::read_to_string(dir.join("auth.json")) else {
        return (false, None, None);
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return (false, None, None);
    };
    let Some(root) = v.as_object() else {
        return (false, None, None);
    };
    let mut oidc = None;
    let mut legacy = None;
    for (scope, val) in root {
        let Some(entry) = val.as_object() else { continue };
        let has_key = entry
            .get("key")
            .and_then(|k| k.as_str())
            .is_some_and(|s| !s.trim().is_empty());
        if !has_key {
            continue;
        }
        if scope.starts_with("https://auth.x.ai::") {
            oidc = Some(entry);
        } else if scope == "https://accounts.x.ai/sign-in" || scope.contains("/sign-in") {
            legacy = Some(entry);
        }
    }
    let Some(entry) = oidc.or(legacy) else {
        return (false, None, None);
    };
    // 邮箱只认条目里的明文 email 字段，不解 id_token
    let email = entry
        .get("email")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    (true, email, None)
}

/// 只读探测某个隔离 `KIMI_CODE_HOME` 的登录态（`credentials/*.json` 中存在有效 access_token 或 refresh_token）
pub fn probe_isolated_kimi(dir: &Path) -> (bool, Option<String>, Option<String>) {
    let creds_dir = dir.join("credentials");
    let Ok(entries) = std::fs::read_dir(&creds_dir) else {
        return (false, None, None);
    };
    let mut candidates: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    candidates.sort();
    for path in candidates {
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let has_access = v
            .get("access_token")
            .and_then(|x| x.as_str())
            .is_some_and(|s| !s.trim().is_empty());
        let has_refresh = v
            .get("refresh_token")
            .and_then(|x| x.as_str())
            .is_some_and(|s| !s.trim().is_empty());
        if has_access || has_refresh {
            return (true, None, None);
        }
    }
    (false, None, None)
}

/// 只读探测某个隔离 `GEMINI_CLI_HOME` 的登录态（`<dir>/.gemini/oauth_creds.json` 里有没有令牌字段）与邮箱
pub fn probe_isolated_gemini(dir: &Path) -> (bool, Option<String>, Option<String>) {
    let Ok(text) = std::fs::read_to_string(dir.join(".gemini").join("oauth_creds.json")) else {
        return (false, None, None);
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return (false, None, None);
    };
    let has_token = v
        .get("access_token")
        .or_else(|| v.get("refresh_token"))
        .and_then(|x| x.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    if !has_token {
        return (false, None, None);
    }
    // 邮箱读 Gemini CLI 记当前账号的 google_accounts.json（`active`，不是令牌），不解 id_token
    let email = std::fs::read_to_string(dir.join(".gemini").join("google_accounts.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| {
            v.get("active")
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| s.contains('@'))
                .map(str::to_string)
        });
    (true, email, None)
}

/// 只读探测某个隔离 `CODEBUDDY_CONFIG_DIR` 的登录态（`<dir>/.credentials.json`）
pub fn probe_isolated_codebuddy(dir: &Path) -> (bool, Option<String>, Option<String>) {
    let Ok(text) = std::fs::read_to_string(dir.join(".credentials.json")) else {
        return (false, None, None);
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return (false, None, None);
    };
    let Some(obj) = v.as_object() else {
        return (false, None, None);
    };
    if obj.is_empty() {
        return (false, None, None);
    }
    // 任意嵌套层级含非空 token / accessToken / access_token / refreshToken / refresh_token 即视为已登录
    fn has_nonempty_token(val: &Value) -> bool {
        match val {
            Value::Object(map) => map.iter().any(|(k, v)| {
                let lk = k.to_ascii_lowercase();
                if (lk.contains("token") || lk == "jwt" || lk == "session")
                    && v.as_str().is_some_and(|s| !s.trim().is_empty())
                {
                    return true;
                }
                has_nonempty_token(v)
            }),
            Value::Array(arr) => arr.iter().any(has_nonempty_token),
            _ => false,
        }
    }
    if !has_nonempty_token(&v) {
        return (false, None, None);
    }
    let email = obj
        .get("email")
        .or_else(|| obj.get("userEmail"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    (true, email, None)
}

// ===== Antigravity (`agy`)：只看登录凭据在不在；旧版托管快照库退役 =====


/// 本机有没有存 Antigravity 登录凭据：`~/.gemini/antigravity-cli/antigravity-oauth-token`，或 go-keyring 那一项
/// （macOS 钥匙串 service `gemini` / account `antigravity`，Windows 凭据管理器的普通凭据 `gemini:antigravity`）。
/// 只看有没有，不读内容（macOS 不带 -w，不弹钥匙串授权）。
/// `Some(false)` = 确定没登录：别在后台跑 `agy --print …`——未登录的打印模式会转去交互式 OAuth、自己弹浏览器登录页，
/// Mesa 几秒后就收掉进程，回调页成了死路（2026-11-25 Windows agy 1.5.16 实测：余量环查 `--print /usage` 每两分钟弹一次）。
/// 查不了（Linux 等）返回 None，调用方照旧
pub fn agy_credential_present() -> Option<bool> {
    if cfg!(test) {
        return None;
    }
    let token_file = crate::dirs::home_dir().is_some_and(|h| {
        h.join(".gemini/antigravity-cli/antigravity-oauth-token")
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() > 0)
    });
    if token_file {
        return Some(true);
    }
    agy_credential_present_os()
}

#[cfg(target_os = "macos")]
fn agy_credential_present_os() -> Option<bool> {
    let status = crate::process::background_command("/usr/bin/security")
        .args(["find-generic-password", "-s", AGY_KEYCHAIN_SERVICE, "-a", AGY_KEYCHAIN_ACCOUNT])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .ok()?;
    match status.code() {
        Some(0) => Some(true),
        Some(44) => Some(false), // errSecItemNotFound
        _ => None,
    }
}

#[cfg(windows)]
fn agy_credential_present_os() -> Option<bool> {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC};
    // go-keyring 的 Windows 实现：凭据名 = service + ":" + user
    let target: Vec<u16> = format!("{AGY_KEYCHAIN_SERVICE}:{AGY_KEYCHAIN_ACCOUNT}")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut cred: *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY：target 以 0 结尾；成功时 cred 由系统分配，随即 CredFree 释放，不读其中内容
    let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred) };
    if ok != 0 {
        unsafe { CredFree(cred as *const std::ffi::c_void) };
        return Some(true);
    }
    (unsafe { GetLastError() } == ERROR_NOT_FOUND).then_some(false)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn agy_credential_present_os() -> Option<bool> {
    None
}

/// 旧版（v0.2.3 起）的 Antigravity 托管多号把 agy 登录凭据（含刷新令牌）复制进 `official-accounts/agy-accounts.json`，
/// 切号时写回钥匙串、查余量时自己刷新令牌。2026-12-01 用户拍板撤下：Mesa 不收集、不保存、不刷新官方订阅令牌。
/// 启动时收尾（幂等）：删掉这份快照库；旧托管连接读入时已并成普通官方连接（`mode` 别名），
/// 这里再清掉残留的快照 ID 与收录时记下的账号提示（那是当时收录的邮箱，已不对应 agy 现在登录的号）并落盘
pub fn retire_agy_snapshots(store: &crate::profiles::ProfileStore) {
    if let Ok(root) = official_accounts_root() {
        let path = root.join(AGY_ACCOUNTS_FILE);
        match std::fs::remove_file(&path) {
            Ok(()) => crate::logbuf::record("info", "official_accounts", "已删除旧版 Antigravity 托管快照库 agy-accounts.json"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => crate::logbuf::record("warn", "official_accounts", &format!("删除旧版 Antigravity 托管快照库失败: {e}")),
        }
    }
    match store.retire_agy_snapshot_refs() {
        Ok(0) => {}
        Ok(n) => crate::logbuf::record("info", "official_accounts", &format!("{n} 条旧版 Antigravity 托管连接已改成普通官方连接")),
        Err(e) => crate::logbuf::record("warn", "official_accounts", &format!("清理旧版 Antigravity 托管连接失败: {e}")),
    }
}

/// 把旧版 Antigravity 托管连接改成普通官方连接：去掉快照 ID 与收录时的账号提示。返回改了几条
pub(crate) fn strip_legacy_agy_refs(bindings: &mut [crate::profiles::Binding]) -> usize {
    let mut n = 0;
    for b in bindings.iter_mut() {
        if b.agent != "agy" || b.kind != crate::profiles::BindingKind::Official {
            continue;
        }
        let Some(r) = b.official_ref.as_mut() else { continue };
        if r.legacy_snapshot_id.take().is_some() {
            r.mode = OfficialAccountMode::Default;
            r.account_hint = None;
            n += 1;
        }
    }
    n
}

// ===== Tauri 命令 =====

fn default_login_command(agent: &str) -> Option<String> {
    let spec = crate::agent_specs::agent_spec(agent)?;
    let oa = spec.official_account.as_ref()?;
    Some(
        std::iter::once(spec.binary)
            .chain(oa.login_cmd.iter().copied())
            .collect::<Vec<_>>()
            .join(" "),
    )
}

/// 为支持目录隔离的官方 Agent（Claude / Codex / Grok / Kimi / Gemini / CodeBuddy）创建一条隔离目录官方账号绑定，返回新 Profile + 带隔离目录的登录命令
#[tauri::command]
pub async fn official_create_account(
    agent: String,
    name: String,
    share_home: Option<bool>,
) -> Result<CreateOfficialAccountResult, String> {
    if !is_isolated_dir_agent(&agent) {
        return Err(format!("{agent} 请使用对应的官方账号接入方式"));
    }
    let clean_name = name.trim().to_string();
    if clean_name.is_empty() {
        return Err("请填写账号备注名（如「个人 Max」「团队号」）".into());
    }
    let share = share_home.unwrap_or(false);
    let dir_id = format!("acc-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let dir = ensure_isolated_dir(&agent, &dir_id)?;
    if share {
        if let Some(home) = crate::dirs::home_dir() {
            if let Some(primary) = primary_config_dir(&agent, &home) {
                let _ = link_shared_home_entries(&agent, &primary, &dir);
            }
        }
    }
    let official_ref = OfficialAccountRef {
        mode: OfficialAccountMode::IsolatedDir,
        local_dir_id: Some(dir_id),
        legacy_snapshot_id: None,
        account_hint: None,
        share_home: share,
    };
    let store = crate::profiles::ProfileStore::new()?;
    let profile = store.create_official_with_ref(&agent, &clean_name, official_ref)?;
    let login_command = default_login_command(&agent);
    let login_env = login_env_for_isolated(&agent, &dir);
    Ok(CreateOfficialAccountResult {
        profile,
        login_command,
        login_env,
        already_connected: false,
    })
}

/// 某家隔离目录号的登录态、邮箱、套餐
fn probe_isolated(agent: &str, dir: &Path) -> (bool, Option<String>, Option<String>) {
    match agent {
        "claude-code" => probe_isolated_claude(dir),
        "codex" => probe_isolated_codex(dir),
        "grok" => probe_isolated_grok(dir),
        "kimi" => probe_isolated_kimi(dir),
        "gemini" => probe_isolated_gemini(dir),
        "codebuddy" => probe_isolated_codebuddy(dir),
        _ => (false, None, None),
    }
}

/// 批量查询某个 Agent 所有官方绑定的状态（默认号 + 隔离号）
#[tauri::command]
pub async fn official_bindings_status(agent_id: String) -> Vec<OfficialBindingStatusDto> {
    tauri::async_runtime::spawn_blocking(move || official_bindings_status_sync(&agent_id))
        .await
        .unwrap_or_default()
}

pub fn official_bindings_status_sync(agent_id: &str) -> Vec<OfficialBindingStatusDto> {
    let Ok(bindings) = crate::gateway_store::load_bindings() else {
        return Vec::new();
    };
    let default_status = crate::agents::official_account_status_sync_pub(agent_id);
    let bindings: Vec<crate::profiles::Binding> = bindings
        .into_iter()
        .filter(|b| b.agent == agent_id && b.kind == crate::profiles::BindingKind::Official)
        .collect();
    // 隔离号各问一次 CLI（Claude 要拉 `claude auth status`），并发问，免得号多时连接页等成串
    let probes: Vec<Option<(bool, Option<String>, Option<String>)>> = std::thread::scope(|scope| {
        let handles: Vec<_> = bindings
            .iter()
            .map(|b| {
                let dir = b
                    .official_ref
                    .as_ref()
                    .filter(|r| r.mode == OfficialAccountMode::IsolatedDir)
                    .and_then(|r| r.local_dir_id.as_deref())
                    .and_then(|id| isolated_dir_path(agent_id, id).ok());
                scope.spawn(move || dir.map(|d| probe_isolated(agent_id, &d)))
            })
            .collect();
        handles.into_iter().map(|h| h.join().ok().flatten()).collect()
    });
    let mut out = Vec::new();
    for (b, probe) in bindings.into_iter().zip(probes) {
        let mode = b
            .official_ref
            .as_ref()
            .map(|r| r.mode.clone())
            .unwrap_or(OfficialAccountMode::Default);
        let display_name = if b.name.trim().is_empty() {
            "官方账号".to_string()
        } else {
            b.name.clone()
        };
        match mode {
            OfficialAccountMode::Default => {
                out.push(OfficialBindingStatusDto {
                    binding_id: b.id,
                    agent: b.agent,
                    name: display_name,
                    mode,
                    connected: default_status.connected,
                    detail: default_status.detail.clone(),
                    email: default_status.email.clone(),
                    plan: default_status.plan.clone(),
                    login_command: default_status.login_command.clone(),
                    login_env: default_status.login_env.clone(),
                    isolated_dir: None,
                    share_home: false,
                });
            }
            OfficialAccountMode::IsolatedDir => {
                let share_home = b.official_ref.as_ref().is_some_and(|r| r.share_home);
                let dir_id = b
                    .official_ref
                    .as_ref()
                    .and_then(|r| r.local_dir_id.as_deref());
                let dir = dir_id.and_then(|id| isolated_dir_path(agent_id, id).ok());
                let (connected, email, plan) = probe.unwrap_or((false, None, None));
                let login_env = dir
                    .as_deref()
                    .map(|d| login_env_for_isolated(agent_id, d))
                    .unwrap_or_else(outbound_env_map);
                out.push(OfficialBindingStatusDto {
                    binding_id: b.id,
                    agent: b.agent,
                    name: display_name,
                    mode,
                    connected,
                    detail: Some(if connected {
                        if share_home {
                            "已登录独立账号（共享主目录技能与配置，登录单独保存）".into()
                        } else {
                            "已登录独立隔离账号".into()
                        }
                    } else if share_home {
                        "尚未登录（共享主目录技能与配置，点击登录后完成认证）".into()
                    } else {
                        "尚未登录：点击登录后完成认证".into()
                    }),
                    email: email.or_else(|| {
                        b.official_ref.as_ref().and_then(|r| r.account_hint.clone())
                    }),
                    plan,
                    login_command: default_login_command(agent_id),
                    login_env,
                    isolated_dir: dir.map(|d| d.to_string_lossy().to_string()),
                    share_home,
                });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_local_dir_id_rejects_traversal() {
        assert!(validate_local_dir_id("acc-1234abcd").is_ok());
        assert!(validate_local_dir_id("work_2").is_ok());
        assert!(validate_local_dir_id("").is_err());
        assert!(validate_local_dir_id("../etc").is_err());
        assert!(validate_local_dir_id("a/b").is_err());
        assert!(validate_local_dir_id("a b").is_err());
    }

    /// 实机：查得到本机钥匙串 / 凭据管理器里 Antigravity 那一项的有无（没登录时应为 Some(false)）。
    /// `cargo test --lib agy_credential_present_os_real -- --ignored --nocapture`
    #[test]
    #[ignore = "读本机钥匙串 / 凭据管理器"]
    fn agy_credential_present_os_real() {
        let got = agy_credential_present_os();
        eprintln!("Antigravity 登录凭据：{got:?}");
        if cfg!(any(target_os = "macos", windows)) {
            assert!(got.is_some(), "macOS / Windows 上应查得出有无");
        }
    }

    #[test]
    fn probe_isolated_codex_checks_login_without_decoding_tokens() {
        let dir = std::env::temp_dir().join(format!("mesa-codex-iso-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(probe_isolated_codex(&dir), (false, None, None));
        // id_token 里写着邮箱也不解：邮箱、套餐只问 Codex app-server（单测里不拉进程）
        let auth = serde_json::json!({"tokens": {"access_token": "acc-tok", "id_token": "hdr.eyJlbWFpbCI6ImJAeC50ZXN0In0.sig"}});
        std::fs::write(dir.join("auth.json"), auth.to_string()).unwrap();
        assert_eq!(probe_isolated_codex(&dir), (true, None, None));
        std::fs::write(dir.join("auth.json"), r#"{"OPENAI_API_KEY":"sk-x","tokens":null}"#).unwrap();
        assert!(!probe_isolated_codex(&dir).0, "API Key 模式不算官方登录");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_isolated_grok_kimi_gemini_codebuddy() {
        let base = std::env::temp_dir().join(format!("mesa-multi-iso-{}", uuid::Uuid::new_v4()));
        // Grok
        let grok_dir = base.join("grok");
        std::fs::create_dir_all(&grok_dir).unwrap();
        std::fs::write(
            grok_dir.join("auth.json"),
            r#"{"https://auth.x.ai::client1":{"key":"grok-tok","refresh_token":"rt","email":"g@x.test"}}"#,
        )
        .unwrap();
        assert_eq!(probe_isolated_grok(&grok_dir), (true, Some("g@x.test".into()), None));

        // Kimi
        let kimi_dir = base.join("kimi");
        std::fs::create_dir_all(kimi_dir.join("credentials")).unwrap();
        std::fs::write(
            kimi_dir.join("credentials").join("kimi-code.json"),
            r#"{"access_token":"km-tok","refresh_token":"km-rt"}"#,
        )
        .unwrap();
        assert!(probe_isolated_kimi(&kimi_dir).0);

        // Gemini (under .gemini/)
        let gem_dir = base.join("gemini");
        std::fs::create_dir_all(gem_dir.join(".gemini")).unwrap();
        // id_token 里的邮箱不解；邮箱只读 google_accounts.json 的 active
        std::fs::write(
            gem_dir.join(".gemini").join("oauth_creds.json"),
            r#"{"access_token":"g-tok","id_token":"h.eyJlbWFpbCI6Indyb25nQHgudGVzdCJ9.s"}"#,
        )
        .unwrap();
        assert_eq!(probe_isolated_gemini(&gem_dir), (true, None, None));
        std::fs::write(
            gem_dir.join(".gemini").join("google_accounts.json"),
            r#"{"active":"gem@google.test","old":[]}"#,
        )
        .unwrap();
        let (g_ok, g_email, _) = probe_isolated_gemini(&gem_dir);
        assert!(g_ok);
        assert_eq!(g_email.as_deref(), Some("gem@google.test"));

        // CodeBuddy
        let cb_dir = base.join("codebuddy");
        std::fs::create_dir_all(&cb_dir).unwrap();
        std::fs::write(
            cb_dir.join(".credentials.json"),
            r#"{"oauth":{"accessToken":"cb-tok"},"email":"dev@tencent.test"}"#,
        )
        .unwrap();
        let (cb_ok, cb_email, _) = probe_isolated_codebuddy(&cb_dir);
        assert!(cb_ok);
        assert_eq!(cb_email.as_deref(), Some("dev@tencent.test"));

        // Env var mapping
        let kimi_env = login_env_for_isolated("kimi", &kimi_dir);
        assert_eq!(
            kimi_env.get("KIMI_CODE_HOME").map(String::as_str),
            Some(kimi_dir.to_string_lossy().as_ref())
        );
        assert!(kimi_env.contains_key("KIMI_SHARE_DIR"));
        assert!(login_env_for_isolated("grok", &grok_dir).contains_key("GROK_HOME"));
        assert!(login_env_for_isolated("gemini", &gem_dir).contains_key("GEMINI_CLI_HOME"));
        assert!(login_env_for_isolated("codebuddy", &cb_dir).contains_key("CODEBUDDY_CONFIG_DIR"));

        let _ = std::fs::remove_dir_all(&base);
    }

    /// 旧版 Antigravity 托管连接：读入时 `managedSnapshot` 并成默认官方号，启动收尾清掉快照 ID 与账号提示、删掉快照库；
    /// 连接 ID、模型、环境变量原样保留（项目 / 任务对它的引用不断），再跑一次什么也不改
    #[test]
    fn retire_agy_snapshots_turns_managed_into_default_and_deletes_store() {
        let dir = std::env::temp_dir().join(format!("mesa-agy-retire-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = crate::profiles::ProfileStore::new_for_test(&dir);
        // 旧版落盘形状（v0.2.3）：两条托管号 + 一条 Claude 隔离号
        let legacy = serde_json::json!([
            {"id": "agy-a", "agent": "agy", "name": "官方 · alice", "kind": "official",
             "models": ["gemini-4-neon-high"], "extraEnv": {"CUSTOM_FLAG": "1"},
             "officialRef": {"mode": "managedSnapshot", "snapshotId": "sub-a", "accountHint": "alice@gmail.com"}},
            {"id": "agy-b", "agent": "agy", "name": "官方 · bob", "kind": "official",
             "officialRef": {"mode": "managedSnapshot", "snapshotId": "sub-b", "accountHint": "bob@gmail.com"}},
            {"id": "cc-iso", "agent": "claude-code", "name": "团队号", "kind": "official",
             "officialRef": {"mode": "isolatedDir", "localDirId": "acc-1", "accountHint": "team@corp.test"}}
        ]);
        let bindings_path = crate::gateway_store::bindings_path().unwrap();
        std::fs::create_dir_all(bindings_path.parent().unwrap()).unwrap();
        std::fs::write(&bindings_path, legacy.to_string()).unwrap();
        let snap_dir = official_accounts_root().unwrap();
        std::fs::create_dir_all(&snap_dir).unwrap();
        std::fs::write(snap_dir.join(AGY_ACCOUNTS_FILE), r#"{"accounts":{}}"#).unwrap();

        retire_agy_snapshots(&store);

        assert!(!snap_dir.join(AGY_ACCOUNTS_FILE).exists(), "快照库要删掉");
        let after = crate::gateway_store::load_bindings().unwrap();
        assert_eq!(after.len(), 3, "连接一条不少");
        let a = after.iter().find(|b| b.id == "agy-a").unwrap();
        let r = a.official_ref.as_ref().unwrap();
        assert_eq!(r.mode, OfficialAccountMode::Default);
        assert_eq!(r.legacy_snapshot_id, None);
        assert_eq!(r.account_hint, None, "收录时的邮箱已不对应 agy 当前登录的号");
        assert_eq!(a.models, vec!["gemini-4-neon-high"]);
        assert_eq!(a.extra_env.get("CUSTOM_FLAG").map(String::as_str), Some("1"));
        let cc = after.iter().find(|b| b.id == "cc-iso").unwrap();
        assert_eq!(cc.official_ref.as_ref().unwrap().mode, OfficialAccountMode::IsolatedDir);
        assert_eq!(
            cc.official_ref.as_ref().unwrap().account_hint.as_deref(),
            Some("team@corp.test"),
            "别家的隔离号不动"
        );
        // 落盘里不再有 snapshotId / managedSnapshot
        let text = std::fs::read_to_string(&bindings_path).unwrap();
        assert!(!text.contains("snapshotId") && !text.contains("managedSnapshot"));

        // 幂等：再跑一次不改文件
        let before = std::fs::read_to_string(&bindings_path).unwrap();
        retire_agy_snapshots(&store);
        assert_eq!(std::fs::read_to_string(&bindings_path).unwrap(), before);

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 动真实数据先干跑：把本机 bindings.json 的副本交给迁移，只打印改了哪几条，不碰原文件。
    /// `MESA_DRYRUN_BINDINGS=<副本路径> cargo test --lib retire_agy_snapshots_dry_run -- --ignored --nocapture`
    #[test]
    #[ignore = "读本机配置副本"]
    fn retire_agy_snapshots_dry_run() {
        let src = std::env::var("MESA_DRYRUN_BINDINGS").expect("设 MESA_DRYRUN_BINDINGS 指向 bindings.json 副本");
        let text = std::fs::read_to_string(&src).unwrap();
        let mut bindings: Vec<crate::profiles::Binding> = serde_json::from_str(&text).unwrap();
        let total = bindings.len();
        let before: Vec<_> = bindings.iter().map(|b| (b.id.clone(), b.name.clone())).collect();
        let n = strip_legacy_agy_refs(&mut bindings);
        eprintln!("共 {total} 条连接，改成普通官方连接 {n} 条：");
        for b in bindings.iter().filter(|b| b.agent == "agy") {
            eprintln!("  {} → mode={:?} hint={:?}", b.name, b.official_ref.as_ref().map(|r| &r.mode), b.official_ref.as_ref().and_then(|r| r.account_hint.as_deref()));
        }
        assert_eq!(bindings.len(), total);
        assert_eq!(before, bindings.iter().map(|b| (b.id.clone(), b.name.clone())).collect::<Vec<_>>());
        let out = serde_json::to_string(&bindings).unwrap();
        assert!(!out.contains("snapshotId") && !out.contains("managedSnapshot"));
    }

    #[test]
    fn shared_entries_never_include_credentials() {
        let forbidden = [
            "auth.json",
            ".credentials.json",
            "oauth_creds.json",
            "credentials",
            ".claude.json",
            "google_accounts.json",
            "antigravity-oauth-token",
        ];
        for agent in ["claude-code", "codex", "grok", "kimi", "gemini", "codebuddy", "agy"] {
            let list = shared_entries_for_agent(agent);
            for bad in forbidden {
                assert!(
                    !list.contains(&bad),
                    "{agent} 共享白名单绝不能包含凭据项 {bad}"
                );
            }
        }
    }

    #[test]
    fn shared_home_links_non_credentials_and_removal_preserves_primary() {
        let root = std::env::temp_dir().join(format!(
            "mesa-share-home-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let primary = root.join("primary_codex");
        let isolated = root.join("isolated_codex");
        std::fs::create_dir_all(primary.join("skills").join("demo")).unwrap();
        std::fs::create_dir_all(&isolated).unwrap();
        std::fs::write(primary.join("skills").join("demo").join("SKILL.md"), "skill-body").unwrap();
        std::fs::write(primary.join("config.toml"), "model = \"gpt-5\"\n").unwrap();
        std::fs::write(primary.join("auth.json"), r#"{"tokens":{"access_token":"secret"}}"#).unwrap();

        let count = link_shared_home_entries("codex", &primary, &isolated);
        assert_eq!(count, 2, "只链入存在的 skills 和 config.toml");
        assert!(isolated.join("skills").join("demo").join("SKILL.md").exists());
        assert!(isolated.join("config.toml").exists());
        assert!(
            !isolated.join("auth.json").exists(),
            "凭据文件 auth.json 绝不链入隔离目录"
        );
        // 幂等：再同步不重复创建
        assert_eq!(link_shared_home_entries("codex", &primary, &isolated), 0);

        // 在隔离目录写入独立凭据后删除隔离目录：主目录原文件必须完好无损
        std::fs::write(isolated.join("auth.json"), r#"{"tokens":{"access_token":"alt"}}"#).unwrap();
        remove_isolated_dir_at(&isolated).unwrap();
        assert!(!isolated.exists());
        assert_eq!(
            std::fs::read_to_string(primary.join("skills").join("demo").join("SKILL.md")).unwrap(),
            "skill-body"
        );
        assert_eq!(
            std::fs::read_to_string(primary.join("config.toml")).unwrap(),
            "model = \"gpt-5\"\n"
        );
        assert!(primary.join("auth.json").exists());

        let _ = std::fs::remove_dir_all(&root);
    }
}
