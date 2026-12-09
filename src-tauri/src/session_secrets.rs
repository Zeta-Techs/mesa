//! 防泄露「临时口令输入卡」后端（2026-12-07）：
//!
//! - 供用户在对话里给科研/开发脚本提供第三方 API Key、数据库口令或访问令牌，明文**绝不进入对话记录或发给模型**；
//! - 内存保存（按工作目录归一化的作用域分桶，另支持全局作用域），随撤销或 Mesa 退出立即清空，不持久化到配置库；
//! - 同步两路供给：
//!   1. 新启动的交互终端（pty.rs）与无头任务（ai.rs）直接作为子进程环境变量注入；
//!   2. 对已经运行中的会话，在 `<config_root>/ccode/tmp/secrets-<作用域哈希>.env` 落一份 0600 临时文件
//!      （撤销、清空或 Mesa 退出时立即覆零并删除，启动时自动清理上次崩溃残留）；
//! - 所有长度 ≥ 8 的口令自动汇入 `profiles::stored_secrets()`，即使脚本意外打印到终端或日志，出站仍会被 `redact_sensitive_text` 脱敏。

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_SECRETS_PER_SCOPE: usize = 32;
const MAX_VALUE_BYTES: usize = 16 * 1024;
const ENV_FILE_PREFIX: &str = "secrets-";
const ENV_FILE_SUFFIX: &str = ".env";

#[derive(Clone)]
struct SecretEntry {
    var_name: String,
    value: String,
    created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionSecretSummaryDto {
    pub var_name: String,
    pub masked_tail: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionSecretSetResultDto {
    pub summary: SessionSecretSummaryDto,
    pub env_file_path: String,
}

fn store() -> &'static Mutex<HashMap<String, Vec<SecretEntry>>> {
    static STORE: OnceLock<Mutex<HashMap<String, Vec<SecretEntry>>>> = OnceLock::new();
    STORE.get_or_init(Default::default)
}

fn normalize_scope(scope: Option<&str>) -> String {
    let Some(raw) = scope.map(str::trim).filter(|s| !s.is_empty()) else {
        return "global".into();
    };
    let expanded = crate::sessions::expand_tilde(raw);
    crate::paths::path_key(&expanded)
}

fn mask_value(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= 4 {
        return "••••".into();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("••••{tail}")
}

fn is_reserved_var(name: &str) -> bool {
    const EXACT: &[&str] = &[
        "PATH",
        "HOME",
        "USER",
        "USERNAME",
        "LOGNAME",
        "SHELL",
        "PWD",
        "OLDPWD",
        "TERM",
        "TERM_PROGRAM",
        "COLORTERM",
        "LANG",
        "TMPDIR",
        "TEMP",
        "TMP",
        "NODE_OPTIONS",
        "NODE_EXTRA_CA_CERTS",
        "PYTHONPATH",
        "PYTHONHOME",
        "PYTHONSTARTUP",
        "RUBYOPT",
        "PERL5OPT",
        "BASH_ENV",
        "ENV",
        "IFS",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "GOOGLE_API_KEY",
    ];
    if EXACT.contains(&name) {
        return true;
    }
    const PREFIXES: &[&str] = &[
        "LD_",
        "DYLD_",
        "LC_",
        "MESA_",
        "CCODE_",
        "OPENAI_",
        "ANTHROPIC_",
        "CLAUDE_",
        "CODEX_",
        "GEMINI_",
        "QWEN_",
        "KIMI_",
        "GROK_",
        "XAI_",
        "OPENCODE_",
        "CURSOR_",
        "CODEBUDDY_",
        "AGY_",
        "ANTIGRAVITY_",
    ];
    PREFIXES.iter().any(|p| name.starts_with(p))
}

/// 校验并归一化环境变量名：仅接受 2–64 位 ASCII 大写字母/数字/下划线，拒绝系统、加载器与 Agent 认证保留键
pub(crate) fn validate_var_name(raw: &str) -> Result<String, String> {
    let name = raw.trim().to_ascii_uppercase();
    if name.len() < 2 || name.len() > 64 {
        return Err("变量名长度需在 2–64 个字符之间（如 NCBI_API_KEY）".into());
    }
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return Err("请填写环境变量名".into());
    };
    if !first.is_ascii_uppercase() {
        return Err("变量名须以英文字母开头，只能包含字母、数字和下划线".into());
    }
    if !chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') {
        return Err("变量名只能包含英文字母、数字和下划线（如 DB_PASSWORD）".into());
    }
    if is_reserved_var(&name) {
        return Err(format!(
            "变量名 {name} 属于系统或 Agent 自身保留键，请换一个脚本专用名称"
        ));
    }
    Ok(name)
}

fn scope_env_file_path_in(dir: &Path, scope_key: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(scope_key.as_bytes());
    let hex = format!("{:x}", hasher.finalize());
    dir.join(format!("{ENV_FILE_PREFIX}{}{ENV_FILE_SUFFIX}", &hex[..12]))
}

fn posix_single_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\"'\"'");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn scrub_and_remove_file(path: &Path) {
    if let Ok(meta) = std::fs::metadata(path) {
        let len = (meta.len() as usize).min(256 * 1024);
        if len > 0 {
            let _ = std::fs::write(path, vec![0u8; len]);
        }
    }
    let _ = std::fs::remove_file(path);
}

fn sync_scope_env_file_in(
    dir: &Path,
    scope_key: &str,
    entries: &[SecretEntry],
) -> Result<PathBuf, String> {
    let path = scope_env_file_path_in(dir, scope_key);
    if entries.is_empty() {
        scrub_and_remove_file(&path);
        return Ok(path);
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("创建临时口令目录失败: {e}"))?;
    let mut content = String::from("# Mesa temporary session secrets (0600, auto-removed on exit)\n");
    for entry in entries {
        content.push_str(&format!(
            "export {}={}\n",
            entry.var_name,
            posix_single_quote(&entry.value)
        ));
    }
    let tmp = path.with_extension("env.tmp");
    std::fs::write(&tmp, content.as_bytes()).map_err(|e| format!("写入临时口令文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("落盘临时口令文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(path)
}

fn to_summary(entry: &SecretEntry) -> SessionSecretSummaryDto {
    SessionSecretSummaryDto {
        var_name: entry.var_name.clone(),
        masked_tail: mask_value(&entry.value),
        created_at_ms: entry.created_at_ms,
    }
}

/// 供 `pty.rs` / `ai.rs` 拉起子进程前调用：合并全局与当前目录作用域的临时口令
pub(crate) fn env_pairs_for_cwd(cwd: &str) -> Vec<(String, String)> {
    let scope = normalize_scope(Some(cwd));
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    let mut merged: HashMap<String, String> = HashMap::new();
    if let Some(global) = guard.get("global") {
        for e in global {
            merged.insert(e.var_name.clone(), e.value.clone());
        }
    }
    if scope != "global" {
        if let Some(local) = guard.get(&scope) {
            for e in local {
                merged.insert(e.var_name.clone(), e.value.clone());
            }
        }
    }
    merged.into_iter().collect()
}

/// 供 `profiles::stored_secrets()` 汇入全局脱敏词表：防止脚本误打印口令明文进入对话或导出
pub(crate) fn stored_values() -> Vec<String> {
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::new();
    for entries in guard.values() {
        for entry in entries {
            if entry.value.chars().count() >= 8 {
                out.push(entry.value.clone());
            }
        }
    }
    out
}

fn remove_all_env_files_in(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(ENV_FILE_PREFIX)
            && (name.ends_with(ENV_FILE_SUFFIX) || name.ends_with(".env.tmp"))
        {
            scrub_and_remove_file(&entry.path());
        }
    }
}

/// 应用启动时清理上次异常退出可能遗留的临时口令文件
pub(crate) fn prune_stale_files() {
    if cfg!(test) {
        return;
    }
    if let Ok(dir) = crate::clipboard::paste_dir() {
        remove_all_env_files_in(&dir);
    }
}

/// 应用退出前彻底清空内存口令并覆零删除所有临时 0600 文件
pub(crate) fn shutdown() {
    {
        let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
        for entries in guard.values_mut() {
            for entry in entries.iter_mut() {
                // 清空字符串内容再释放
                entry.value.clear();
            }
        }
        guard.clear();
    }
    if let Ok(dir) = crate::clipboard::paste_dir() {
        remove_all_env_files_in(&dir);
    }
}

#[tauri::command]
pub async fn session_secret_set(
    scope: Option<String>,
    var_name: String,
    value: String,
) -> Result<SessionSecretSetResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = validate_var_name(&var_name)?;
        let trimmed_val = value.trim_matches(&['\r', '\n'][..]).to_string();
        if trimmed_val.is_empty() {
            return Err("口令内容不能为空".into());
        }
        if trimmed_val.len() > MAX_VALUE_BYTES {
            return Err("口令长度超出 16KB 上限".into());
        }
        if trimmed_val.contains('\0') {
            return Err("口令不能包含空字符".into());
        }
        let scope_key = normalize_scope(scope.as_deref());
        let now_ms = chrono::Utc::now().timestamp_millis();
        let entry = SecretEntry {
            var_name: name.clone(),
            value: trimmed_val,
            created_at_ms: now_ms,
        };
        let snapshot = {
            let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
            let list = guard.entry(scope_key.clone()).or_default();
            if let Some(pos) = list.iter().position(|e| e.var_name == name) {
                list[pos] = entry.clone();
            } else {
                if list.len() >= MAX_SECRETS_PER_SCOPE {
                    return Err(format!(
                        "单个项目最多同时保存 {MAX_SECRETS_PER_SCOPE} 条临时口令，请先撤销旧条目"
                    ));
                }
                list.push(entry.clone());
            }
            list.clone()
        };
        let dir = crate::clipboard::paste_dir()?;
        let env_path = sync_scope_env_file_in(&dir, &scope_key, &snapshot)?;
        Ok(SessionSecretSetResultDto {
            summary: to_summary(&entry),
            env_file_path: env_path.to_string_lossy().into_owned(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn session_secret_list(scope: Option<String>) -> Result<Vec<SessionSecretSummaryDto>, String> {
    let scope_key = normalize_scope(scope.as_deref());
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::new();
    if let Some(entries) = guard.get(&scope_key) {
        for e in entries {
            out.push(to_summary(e));
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn session_secret_remove(scope: Option<String>, var_name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = var_name.trim().to_ascii_uppercase();
        let scope_key = normalize_scope(scope.as_deref());
        let snapshot = {
            let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(list) = guard.get_mut(&scope_key) {
                for e in list.iter_mut().filter(|e| e.var_name == name) {
                    e.value.clear();
                }
                list.retain(|e| e.var_name != name);
                let next = list.clone();
                if list.is_empty() {
                    guard.remove(&scope_key);
                }
                next
            } else {
                Vec::new()
            }
        };
        let dir = crate::clipboard::paste_dir()?;
        let _ = sync_scope_env_file_in(&dir, &scope_key, &snapshot)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn session_secret_clear_scope(scope: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope_key = normalize_scope(scope.as_deref());
        {
            let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut list) = guard.remove(&scope_key) {
                for e in &mut list {
                    e.value.clear();
                }
            }
        }
        let dir = crate::clipboard::paste_dir()?;
        let _ = sync_scope_env_file_in(&dir, &scope_key, &[])?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_var_name_accepts_custom_keys_and_blocks_reserved_ones() {
        assert_eq!(validate_var_name("ncbi_api_key").unwrap(), "NCBI_API_KEY");
        assert_eq!(validate_var_name("  HF_TOKEN_2 ").unwrap(), "HF_TOKEN_2");
        assert!(validate_var_name("A").is_err());
        assert!(validate_var_name("123_BAD").is_err());
        assert!(validate_var_name("BAD-NAME").is_err());
        assert!(validate_var_name("PATH").is_err());
        assert!(validate_var_name("LD_PRELOAD").is_err());
        assert!(validate_var_name("DYLD_INSERT_LIBRARIES").is_err());
        assert!(validate_var_name("OPENAI_API_KEY").is_err());
        assert!(validate_var_name("ANTHROPIC_API_KEY").is_err());
        assert!(validate_var_name("MESA_PYTHON").is_err());
    }

    #[test]
    fn scope_env_file_writes_quoted_exports_with_0600_and_scrubs_on_empty() {
        let dir = std::env::temp_dir().join(format!(
            "mesa-secret-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let entries = vec![SecretEntry {
            var_name: "MY_DB_PASS".into(),
            value: "pa'ss$word!123".into(),
            created_at_ms: 1,
        }];
        let path = sync_scope_env_file_in(&dir, "scope-a", &entries).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("export MY_DB_PASS='pa'\"'\"'ss$word!123'"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let removed = sync_scope_env_file_in(&dir, "scope-a", &[]).unwrap();
        assert!(!removed.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mask_value_hides_prefix_and_keeps_short_values_fully_masked() {
        assert_eq!(mask_value("abc"), "••••");
        assert_eq!(mask_value("1234"), "••••");
        assert_eq!(mask_value("sk-custom-987654"), "••••7654");
    }
}
