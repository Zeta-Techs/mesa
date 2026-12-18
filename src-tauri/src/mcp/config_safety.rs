//! MCP 参数无损保留、目标配置差异预览、按目标+版本唯一备份还原与零秘密模板导出（R17 · V17A / V17B）：
//! - **按目标与版本唯一备份还原**：备份文件名与 `backup-index.json` 同时按 `(agent, version_id)` 隔离，
//!   解决 Gemini 与 Qwen 同名 `settings.json`（或 Cursor 与 Kimi 同名 `mcp.json`）在同一秒写入时的覆盖碰撞；
//!   还原前校验 `post_write_sha256`，若目标已被外部修改且未显式确认覆盖，则保护外部改动不静默回滚；
//! - **保留未知字段与只读属性**：收编、粘贴导入、编辑改名与重投目标配置时保留 `readonly` 与未知扩展字段 `extra_fields`；
//! - **目标配置差异预览与零秘密值导出**：预览写入前后差异、导出模板与日志统一经过脱敏与占位符替换，绝不泄露明文秘密值。

use super::*;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicU64, Ordering};

static BACKUP_SEQ: AtomicU64 = AtomicU64::new(1);

const KNOWN_JSON_ENTRY_KEYS: &[&str] = &[
    "command",
    "args",
    "cwd",
    "env",
    "environment",
    "url",
    "httpUrl",
    "serverUrl",
    "headers",
    "http_headers",
    "env_http_headers",
    "env_vars",
    "bearer_token_env_var",
    "bearerTokenEnvVar",
    "type",
    "enabled",
    "startup_timeout_sec",
    "readonly",
];

const KNOWN_TOML_ENTRY_KEYS: &[&str] = &[
    "command",
    "args",
    "cwd",
    "env",
    "env_vars",
    "url",
    "headers",
    "http_headers",
    "env_http_headers",
    "bearer_token_env_var",
    "enabled",
    "startup_timeout_sec",
    "type",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigBackupEntryDto {
    pub version_id: String,
    pub agent: String,
    pub file_name: String,
    pub target_path: String,
    pub backup_file: String,
    pub created_at: String,
    pub pre_write_sha256: String,
    pub post_write_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpTargetDiffPreviewDto {
    pub agent: String,
    pub target_path: String,
    pub exists_on_disk: bool,
    pub current_sha256: Option<String>,
    pub externally_modified: bool,
    pub managed_blocked_reason: Option<String>,
    pub before_redacted: String,
    pub after_redacted: String,
    pub changed: bool,
}

pub(super) fn backup_dir_resolved() -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(p) = TEST_BACKUP.with(|c| c.borrow().clone()) {
        return Ok(p);
    }
    Ok(crate::dirs::config_dir()
        .ok_or("无法确定平台配置目录")?
        .join("ccode")
        .join("backups")
        .join("mcp"))
}

pub(super) fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn sha256_file(path: &Path) -> Option<String> {
    std::fs::read(path).ok().map(|b| sha256_bytes(&b))
}

fn backup_index_path(dir: &Path) -> PathBuf {
    dir.join("backup-index.json")
}

fn read_backup_index(dir: &Path) -> Vec<McpConfigBackupEntryDto> {
    std::fs::read_to_string(backup_index_path(dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_backup_index(dir: &Path, list: &[McpConfigBackupEntryDto]) -> Result<(), String> {
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&backup_index_path(dir), &text)
}

/// 按 `(agent, version_id)` 创建唯一目标配置备份（同名 `settings.json` / `mcp.json` 同秒备份绝不碰撞）。
pub(super) fn backup_for_agent(agent: &str, path: &Path) -> Result<Option<String>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let dir = backup_dir_resolved()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建备份目录失败: {e}"))?;
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "config".into());
    let pre_bytes =
        std::fs::read(path).map_err(|e| format!("读取待备份文件 {} 失败: {e}", path.display()))?;
    let pre_sha = sha256_bytes(&pre_bytes);

    let seq = BACKUP_SEQ.fetch_add(1, Ordering::Relaxed);
    let now_iso = crate::sessions::now_iso();
    let ts_clean = now_iso.replace([':', '.'], "-");
    let prefix_key = format!("{agent}__{file_name}");
    let backup_file = format!("{prefix_key}.{ts_clean}-{seq:04}.bak");
    let short_id = &uuid::Uuid::new_v4().to_string()[..8];
    let version_id = format!("{agent}-{ts_clean}-{seq:04}-{short_id}");

    let dest = dir.join(&backup_file);
    std::fs::write(&dest, &pre_bytes)
        .map_err(|e| format!("备份 {} 失败: {e}", path.display()))?;
    prune_backups(&dir, &prefix_key);

    let mut index = read_backup_index(&dir);
    index.push(McpConfigBackupEntryDto {
        version_id: version_id.clone(),
        agent: agent.to_string(),
        file_name,
        target_path: path.to_string_lossy().into_owned(),
        backup_file,
        created_at: now_iso,
        pre_write_sha256: pre_sha,
        post_write_sha256: None,
    });
    index.retain(|item| dir.join(&item.backup_file).exists());
    write_backup_index(&dir, &index)?;
    Ok(Some(version_id))
}

/// 写入并读回校验成功后记录 `post_write_sha256`，供后续还原前识别外部手工修改。
pub(super) fn finalize_backup_post_write(version_id: Option<&str>, path: &Path) {
    let Some(vid) = version_id else {
        return;
    };
    let Ok(dir) = backup_dir_resolved() else {
        return;
    };
    let post_sha = sha256_file(path);
    let mut index = read_backup_index(&dir);
    if let Some(entry) = index.iter_mut().find(|e| e.version_id == vid) {
        entry.post_write_sha256 = post_sha;
        let _ = write_backup_index(&dir, &index);
    }
}

pub(super) fn list_backups_impl(agent: Option<&str>) -> Result<Vec<McpConfigBackupEntryDto>, String> {
    let dir = backup_dir_resolved()?;
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut list: Vec<McpConfigBackupEntryDto> = read_backup_index(&dir)
        .into_iter()
        .filter(|e| dir.join(&e.backup_file).exists())
        .filter(|e| agent.is_none_or(|a| e.agent == a))
        .collect();
    list.reverse();
    Ok(list)
}

pub(super) fn restore_backup_impl(
    version_id: &str,
    force_overwrite_external: bool,
) -> Result<McpConfigBackupEntryDto, String> {
    let _lock = agent_config_guard()?;
    let dir = backup_dir_resolved()?;
    let index = read_backup_index(&dir);
    let entry = index
        .into_iter()
        .find(|e| e.version_id == version_id)
        .ok_or_else(|| format!("找不到备份版本: {version_id}"))?;
    check_managed_guard(&entry.agent)?;

    let bak_path = dir.join(&entry.backup_file);
    if !bak_path.is_file() {
        return Err(format!("备份文件不存在或已被清理: {}", entry.backup_file));
    }
    let target = PathBuf::from(&entry.target_path);
    if target.exists() && !force_overwrite_external {
        if let (Some(expected_post), Some(actual_now)) =
            (entry.post_write_sha256.as_deref(), sha256_file(&target))
        {
            if actual_now != expected_post {
                return Err(format!(
                    "EXTMOD_RESTORE:{} 的配置文件在备份后已被外部修改，已保留当前配置未覆盖；请先核对差异后再决定是否强制还原",
                    entry.agent
                ));
            }
        }
    }

    let content = std::fs::read_to_string(&bak_path)
        .map_err(|e| format!("读取备份 {} 失败: {e}", entry.backup_file))?;
    crate::profiles::atomic_write(&target, &content)?;
    Ok(entry)
}

fn looks_like_secret_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    ["key", "token", "secret", "password", "passwd", "authorization", "credential", "cookie"]
        .iter()
        .any(|kw| lower.contains(kw))
}

fn scrub_json_secrets(val: &serde_json::Value, parent_key: Option<&str>) -> serde_json::Value {
    match val {
        serde_json::Value::String(s) => {
            if env_ref(s).is_some() {
                return serde_json::Value::String(s.clone());
            }
            if parent_key.is_some_and(looks_like_secret_key) && !s.trim().is_empty() {
                return serde_json::Value::String("[REDACTED]".into());
            }
            serde_json::Value::String(crate::sessions::redact_sensitive_text(s))
        }
        serde_json::Value::Array(arr) => serde_json::Value::Array(
            arr.iter()
                .map(|item| scrub_json_secrets(item, parent_key))
                .collect(),
        ),
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                out.insert(k.clone(), scrub_json_secrets(v, Some(k)));
            }
            serde_json::Value::Object(out)
        }
        other => other.clone(),
    }
}

/// 从导入/收编条目提取未知扩展字段（剔除已知映射字段并脱敏潜在秘密值）。
pub(super) fn extract_extra_fields(raw_entry: &serde_json::Value) -> serde_json::Map<String, serde_json::Value> {
    let mut out = serde_json::Map::new();
    let Some(obj) = raw_entry.as_object() else {
        return out;
    };
    for (k, v) in obj {
        if KNOWN_JSON_ENTRY_KEYS.contains(&k.as_str()) {
            continue;
        }
        out.insert(k.clone(), scrub_json_secrets(v, Some(k)));
    }
    out
}

/// 将 `server.extra_fields` 与目标 JSON 原条目上的未知字段合并进新条目（绝不覆盖标准映射字段）。
pub(super) fn merge_extra_into_json_entry(
    entry: &mut serde_json::Value,
    server_extra: &serde_json::Map<String, serde_json::Value>,
    existing_disk_entry: Option<&serde_json::Value>,
) {
    let Some(dst) = entry.as_object_mut() else {
        return;
    };
    if let Some(disk_obj) = existing_disk_entry.and_then(|v| v.as_object()) {
        for (k, v) in disk_obj {
            if !KNOWN_JSON_ENTRY_KEYS.contains(&k.as_str()) && !dst.contains_key(k) {
                dst.insert(k.clone(), v.clone());
            }
        }
    }
    for (k, v) in server_extra {
        if !KNOWN_JSON_ENTRY_KEYS.contains(&k.as_str()) && !dst.contains_key(k) {
            dst.insert(k.clone(), v.clone());
        }
    }
}

/// 将目标 TOML 原表上的未知扩展键（如 `tool_timeout_sec`、`enabled_tools`）保留到新表。
pub(super) fn merge_extra_into_toml_entry(
    entry: &mut toml_edit::Table,
    server_extra: &serde_json::Map<String, serde_json::Value>,
    existing_disk_table: Option<&toml_edit::Table>,
) {
    if let Some(disk_tbl) = existing_disk_table {
        for (k, item) in disk_tbl.iter() {
            if !KNOWN_TOML_ENTRY_KEYS.contains(&k) && entry.get(k).is_none() {
                entry.insert(k, item.clone());
            }
        }
    }
    for (k, v) in server_extra {
        if KNOWN_TOML_ENTRY_KEYS.contains(&k.as_str()) || entry.get(k).is_some() {
            continue;
        }
        match v {
            serde_json::Value::Bool(b) => {
                entry[k] = toml_edit::value(*b);
            }
            serde_json::Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    entry[k] = toml_edit::value(i);
                } else if let Some(f) = n.as_f64() {
                    entry[k] = toml_edit::value(f);
                }
            }
            serde_json::Value::String(s) => {
                entry[k] = toml_edit::value(s.as_str());
            }
            serde_json::Value::Array(arr) if arr.iter().all(|x| x.is_string()) => {
                let mut t_arr = toml_edit::Array::new();
                for x in arr {
                    if let Some(s) = x.as_str() {
                        t_arr.push(s);
                    }
                }
                entry[k] = toml_edit::value(t_arr);
            }
            _ => {}
        }
    }
}

/// 深度脱敏配置预览与日志文本（结合全局 `redact::redact` 与密钥键名遮盖，确保零秘密值外露）。
pub(super) fn redact_mcp_config_text(raw: &str) -> String {
    if let Ok(json_val) = serde_json::from_str::<serde_json::Value>(raw) {
        let scrubbed = scrub_json_secrets(&json_val, None);
        if let Ok(pretty) = serde_json::to_string_pretty(&scrubbed) {
            return crate::sessions::redact_sensitive_text(&pretty);
        }
    }
    let mut lines = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some((k, _)) = trimmed.split_once('=') {
            let key_clean = k.trim().trim_matches('"').trim_matches('\'');
            if looks_like_secret_key(key_clean) && !trimmed.contains("${") && !trimmed.contains("env_var") {
                lines.push(format!("{} = \"[REDACTED]\"", k.trim_end()));
                continue;
            }
        }
        lines.push(crate::sessions::redact_sensitive_text(line));
    }
    lines.join("\n")
}

pub(super) fn preview_target_diff_impl(
    server: &McpServerDto,
    agent: &str,
    install: bool,
) -> Result<McpTargetDiffPreviewDto, String> {
    let (path, _) = agent_paths(agent)?;
    let exists_on_disk = path.exists();
    let current_sha256 = sha256_file(&path);
    let managed_blocked_reason = check_managed_guard(agent).err();
    let externally_modified = entry_modified_externally(agent, server).unwrap_or(false);

    if agent == "codex" || agent == "grok" {
        let key = toml_servers_key(agent);
        let raw_before = if exists_on_disk {
            std::fs::read_to_string(&path)
                .map_err(|e| format!("读取 {} 失败: {e}", path.display()))?
        } else {
            String::new()
        };
        let mut doc = if exists_on_disk && !raw_before.trim().is_empty() {
            strip_bom(&raw_before)
                .parse::<toml_edit::DocumentMut>()
                .map_err(|e| format!("{} 解析失败: {e}", path.display()))?
        } else {
            toml_edit::DocumentMut::new()
        };
        if doc.get(key).is_none() {
            doc[key] = toml_edit::Item::Table(toml_edit::Table::new());
        }
        let servers = doc[key]
            .as_table_mut()
            .ok_or_else(|| format!("{} 的 {key} 不是表", path.display()))?;
        if install {
            let mut tbl = if agent == "codex" {
                entry_toml(server)?
            } else {
                entry_grok_toml(server)?
            };
            merge_extra_into_toml_entry(
                &mut tbl,
                &server.extra_fields,
                servers.get(&server.name).and_then(|i| i.as_table()),
            );
            servers.insert(&server.name, toml_edit::Item::Table(tbl));
        } else {
            servers.remove(&server.name);
        }
        let raw_after = doc.to_string();
        let before_redacted = redact_mcp_config_text(&raw_before);
        let after_redacted = redact_mcp_config_text(&raw_after);
        let changed = before_redacted != after_redacted;
        Ok(McpTargetDiffPreviewDto {
            agent: agent.to_string(),
            target_path: path.to_string_lossy().into_owned(),
            exists_on_disk,
            current_sha256,
            externally_modified,
            managed_blocked_reason,
            before_redacted,
            after_redacted,
            changed,
        })
    } else {
        let mut root = if exists_on_disk {
            jsonc_read(&path)?
        } else {
            serde_json::json!({})
        };
        let before_pretty = if exists_on_disk {
            serde_json::to_string_pretty(&root).unwrap_or_default()
        } else {
            String::new()
        };
        let obj = root
            .as_object_mut()
            .ok_or_else(|| format!("{} 顶层不是 JSON 对象", path.display()))?;
        let key = top_key(agent);
        if !obj.contains_key(key) {
            obj.insert(key.to_string(), serde_json::json!({}));
        }
        let servers = obj
            .get_mut(key)
            .and_then(|v| v.as_object_mut())
            .ok_or_else(|| format!("{} 的 {key} 不是对象", path.display()))?;
        if install {
            let mut next_entry = entry_json(server, agent)?;
            merge_extra_into_json_entry(
                &mut next_entry,
                &server.extra_fields,
                servers.get(&server.name),
            );
            servers.insert(server.name.clone(), next_entry);
        } else {
            servers.remove(&server.name);
        }
        let after_pretty = serde_json::to_string_pretty(&root).unwrap_or_default();
        let before_redacted = redact_mcp_config_text(&before_pretty);
        let after_redacted = redact_mcp_config_text(&after_pretty);
        let changed = before_redacted != after_redacted;
        Ok(McpTargetDiffPreviewDto {
            agent: agent.to_string(),
            target_path: path.to_string_lossy().into_owned(),
            exists_on_disk,
            current_sha256,
            externally_modified,
            managed_blocked_reason,
            before_redacted,
            after_redacted,
            changed,
        })
    }
}

fn sanitize_pair_value_for_template(key: &str, value: &str) -> String {
    let trimmed = value.trim();
    if env_ref(trimmed).is_some() || !scan_env_refs(trimmed).is_empty() {
        return crate::sessions::redact_sensitive_text(trimmed);
    }
    let env_name: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    if looks_like_secret_key(key) || crate::sessions::redact_sensitive_text(trimmed) != trimmed {
        let placeholder = env_name.trim_matches('_');
        let var = if placeholder.is_empty() {
            "MCP_SECRET"
        } else {
            placeholder
        };
        return format!("${{{var}}}");
    }
    crate::sessions::redact_sensitive_text(trimmed)
}

/// 生成无任何秘密原值的可分享 MCP JSON 模板（保留完整参数数组、`readonly` 与未知字段）。
pub fn build_redacted_mcp_template(server: &McpServerDto) -> serde_json::Value {
    let mut entry = serde_json::Map::new();
    for (k, v) in &server.extra_fields {
        entry.insert(k.clone(), scrub_json_secrets(v, Some(k)));
    }
    if server.kind == "stdio" {
        entry.insert(
            "command".into(),
            serde_json::Value::String(crate::sessions::redact_sensitive_text(&server.command)),
        );
        entry.insert(
            "args".into(),
            serde_json::Value::Array(
                server
                    .args
                    .iter()
                    .map(|a| serde_json::Value::String(crate::sessions::redact_sensitive_text(a)))
                    .collect(),
            ),
        );
        if !server.cwd.trim().is_empty() {
            entry.insert(
                "cwd".into(),
                serde_json::Value::String(crate::sessions::redact_sensitive_text(server.cwd.trim())),
            );
        }
        if !server.env.is_empty() {
            let mut env_obj = serde_json::Map::new();
            for p in &server.env {
                let k = p.key.trim();
                if !k.is_empty() {
                    env_obj.insert(
                        k.to_string(),
                        serde_json::Value::String(sanitize_pair_value_for_template(k, &p.value)),
                    );
                }
            }
            if !env_obj.is_empty() {
                entry.insert("env".into(), serde_json::Value::Object(env_obj));
            }
        }
    } else {
        entry.insert(
            "url".into(),
            serde_json::Value::String(crate::sessions::redact_sensitive_text(server.url.trim())),
        );
        if !server.headers.is_empty() {
            let mut hdr_obj = serde_json::Map::new();
            for p in &server.headers {
                let k = p.key.trim();
                if !k.is_empty() {
                    hdr_obj.insert(
                        k.to_string(),
                        serde_json::Value::String(sanitize_pair_value_for_template(k, &p.value)),
                    );
                }
            }
            if !hdr_obj.is_empty() {
                entry.insert("headers".into(), serde_json::Value::Object(hdr_obj));
            }
        }
    }
    if server.readonly {
        entry.insert("readonly".into(), serde_json::Value::Bool(true));
    }
    if let Some(ms) = server.startup_timeout_ms {
        entry.insert(
            "startup_timeout_sec".into(),
            serde_json::json!(((ms / 1000) as i64).clamp(8, 30)),
        );
    }

    let mut servers_map = serde_json::Map::new();
    servers_map.insert(server.name.clone(), serde_json::Value::Object(entry));
    serde_json::json!({ "mcpServers": servers_map })
}

#[tauri::command]
pub async fn preview_mcp_target_diff(
    server: McpServerDto,
    agent: String,
    install: Option<bool>,
) -> Result<McpTargetDiffPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        preview_target_diff_impl(&server, agent.trim(), install.unwrap_or(true))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_mcp_config_backups(
    agent: Option<String>,
) -> Result<Vec<McpConfigBackupEntryDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let a = agent.as_deref().map(str::trim).filter(|s| !s.is_empty());
        list_backups_impl(a)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn restore_mcp_config_backup(
    version_id: String,
    force_overwrite_external: Option<bool>,
) -> Result<McpConfigBackupEntryDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        restore_backup_impl(version_id.trim(), force_overwrite_external.unwrap_or(false))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_mcp_server_template(id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let list = read_store()?;
        let server = list
            .iter()
            .find(|s| s.id == id.trim())
            .ok_or_else(|| "该 MCP 服务不存在（可能已删除）".to_string())?;
        let val = build_redacted_mcp_template(server);
        serde_json::to_string_pretty(&val).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ScopedMcpEnv {
        dir: PathBuf,
    }

    impl ScopedMcpEnv {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("mesa-r17-mcp-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(dir.join("home")).unwrap();
            std::fs::create_dir_all(dir.join("backups")).unwrap();
            TEST_HOME.with(|h| *h.borrow_mut() = Some(dir.join("home")));
            TEST_STORE.with(|s| *s.borrow_mut() = Some(dir.join("mcp-servers.json")));
            TEST_BACKUP.with(|b| *b.borrow_mut() = Some(dir.join("backups")));
            Self { dir }
        }
    }

    impl Drop for ScopedMcpEnv {
        fn drop(&mut self) {
            TEST_HOME.with(|h| *h.borrow_mut() = None);
            TEST_STORE.with(|s| *s.borrow_mut() = None);
            TEST_BACKUP.with(|b| *b.borrow_mut() = None);
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn r17_v17a_preserves_windows_spaces_chinese_empty_args_quotes_readonly_and_unknown_fields_and_restores_same_second_same_basename_backups() {
        let env_guard = ScopedMcpEnv::new();

        // 1. 预置 Gemini 与 Qwen 同名 settings.json（各带不同外部字段）
        let gemini_cfg = env_guard.dir.join("home").join(".gemini").join("settings.json");
        let qwen_cfg = env_guard.dir.join("home").join(".qwen").join("settings.json");
        std::fs::create_dir_all(gemini_cfg.parent().unwrap()).unwrap();
        std::fs::create_dir_all(qwen_cfg.parent().unwrap()).unwrap();
        std::fs::write(
            &gemini_cfg,
            r#"{"theme":"gemini-dark","mcpServers":{"orig":{"command":"g-bin","args":["--g"],"alwaysAllow":["search"],"readonly":true}}}"#,
        )
        .unwrap();
        std::fs::write(
            &qwen_cfg,
            r#"{"theme":"qwen-light","mcpServers":{"orig":{"command":"q-bin","args":["--q"]}}}"#,
        )
        .unwrap();

        // 收编 Gemini 的 orig：必须完整带入 readonly=true 与未知字段 alwaysAllow
        let imported = import_from_agent_impl("gemini", "orig").unwrap();
        let mut srv = imported.servers[0].clone();
        assert!(srv.readonly, "收编应保留 readonly 属性");
        assert_eq!(
            srv.extra_fields.get("alwaysAllow"),
            Some(&serde_json::json!(["search"])),
            "收编应保留未知配置字段"
        );

        // 设置复杂数组参数（Windows 空格路径、中文空格、空字符串参数、内嵌引号）并只改名称重存
        srv.args = vec![
            r"C:\Program Files\Mesa MCP\bridge.js".into(),
            "--topic=电催化 综述".into(),
            "".into(),
            r#"--filter="alpha beta""#.into(),
        ];
        srv.name = "orig-renamed".into();
        let after_rename = save_impl_with_secrets(srv, false, None).unwrap();
        let saved = &after_rename[0];
        assert_eq!(saved.name, "orig-renamed");
        assert!(saved.readonly, "重命名后只读属性仍保留");
        assert_eq!(
            saved.extra_fields.get("alwaysAllow"),
            Some(&serde_json::json!(["search"])),
            "重命名后未知字段仍保留"
        );
        assert_eq!(
            saved.args,
            vec![
                r"C:\Program Files\Mesa MCP\bridge.js",
                "--topic=电催化 综述",
                "",
                r#"--filter="alpha beta""#,
            ],
            "Windows 空格路径、中文、空参数与引号往返 100% 一致"
        );

        // 检查写回 Gemini settings.json 的条目同样完整包含数组参数与 alwaysAllow
        let gemini_json = jsonc_read(&gemini_cfg).unwrap();
        assert_eq!(
            gemini_json["mcpServers"]["orig-renamed"]["alwaysAllow"],
            serde_json::json!(["search"])
        );
        assert_eq!(
            gemini_json["mcpServers"]["orig-renamed"]["args"][2],
            serde_json::json!("")
        );

        // 2. 同一秒再分发到 Qwen（同名 settings.json），验证两份同名配置各自产生独立 version_id 且可独立还原！
        set_app_impl(&saved.id, "qwen", true, false).unwrap();

        let gemini_baks = list_backups_impl(Some("gemini")).unwrap();
        let qwen_baks = list_backups_impl(Some("qwen")).unwrap();
        assert!(!gemini_baks.is_empty(), "Gemini 拥有独立备份");
        assert!(!qwen_baks.is_empty(), "Qwen 拥有独立备份");
        assert_ne!(gemini_baks[0].version_id, qwen_baks[0].version_id);

        // 先还原 Qwen 的最早备份：Qwen 回到 theme=qwen-light + q-bin，而 Gemini 不受影响！
        let qwen_first = qwen_baks.last().unwrap();
        restore_backup_impl(&qwen_first.version_id, false).unwrap();
        let qwen_restored = jsonc_read(&qwen_cfg).unwrap();
        assert_eq!(qwen_restored["theme"], "qwen-light");
        assert!(qwen_restored["mcpServers"].get("orig-renamed").is_none());
        assert!(
            jsonc_read(&gemini_cfg).unwrap()["mcpServers"]
                .get("orig-renamed")
                .is_some(),
            "还原 Qwen 不得串改同名 Gemini 配置"
        );
    }

    #[test]
    fn r17_v17b_blocks_restore_on_external_edits_and_never_leaks_secrets_in_diff_or_template() {
        let env_guard = ScopedMcpEnv::new();
        let cursor_cfg = env_guard.dir.join("home").join(".cursor").join("mcp.json");
        std::fs::create_dir_all(cursor_cfg.parent().unwrap()).unwrap();
        std::fs::write(&cursor_cfg, r#"{"mcpServers":{}}"#).unwrap();

        let mut srv = McpServerDto {
            id: String::new(),
            name: "lit-api".into(),
            kind: "remote".into(),
            command: String::new(),
            args: Vec::new(),
            cwd: String::new(),
            env: Vec::new(),
            url: "https://api.example.com/mcp".into(),
            headers: vec![McpEnvPair {
                key: "Authorization".into(),
                value: "Bearer ${CONSENSUS_API_KEY}".into(),
            }],
            apps: HashMap::new(),
            enabled: true,
            readonly: true,
            origin: "ccode".into(),
            startup_timeout_ms: None,
            last_check: None,
            extra_fields: serde_json::Map::new(),
        };
        let saved_list = save_impl_with_secrets(srv.clone(), false, None).unwrap();
        srv = saved_list[0].clone();
        set_app_impl(&srv.id, "cursor", true, false).unwrap();

        // 1. 模拟用户在外部编辑器手改了 ~/.cursor/mcp.json：未强制确认前，还原必须拒绝并保留外部改动！
        let user_edited = r#"{"mcpServers":{"user-handcrafted":{"command":"my-local"}}}"#;
        std::fs::write(&cursor_cfg, user_edited).unwrap();
        let cursor_baks = list_backups_impl(Some("cursor")).unwrap();
        let err = restore_backup_impl(&cursor_baks[0].version_id, false).unwrap_err();
        assert!(err.starts_with("EXTMOD_RESTORE:"), "外部修改必须拦截静默还原: {err}");
        assert_eq!(
            std::fs::read_to_string(&cursor_cfg).unwrap(),
            user_edited,
            "拦截后用户外部配置一字节不改"
        );

        // 2. 秘密值零泄露核验：差异预览与模板导出中绝不出现明文 sk- / Bearer token / apiKey 原值
        let raw_secret = "sk-live-99887766554433221100secretvalue";
        let mut leaky = srv.clone();
        leaky.headers = vec![McpEnvPair {
            key: "Authorization".into(),
            value: format!("Bearer {raw_secret}"),
        }];
        leaky
            .extra_fields
            .insert("vendorApiKey".into(), serde_json::json!(raw_secret));

        let tpl = serde_json::to_string_pretty(&build_redacted_mcp_template(&leaky)).unwrap();
        assert!(
            !tpl.contains(raw_secret),
            "导出模板中绝不能出现任何明文秘密值: {tpl}"
        );
        assert!(tpl.contains("${AUTHORIZATION}") || tpl.contains("[REDACTED]"));

        // 目标文件里若已有用户手写的明文 apiKey，差异预览也必须脱敏
        std::fs::write(
            &cursor_cfg,
            format!(r#"{{"mcpServers":{{"other":{{"env":{{"API_KEY":"{raw_secret}"}}}}}}}}"#),
        )
        .unwrap();
        let diff = preview_target_diff_impl(&srv, "cursor", true).unwrap();
        assert!(!diff.before_redacted.contains(raw_secret));
        assert!(!diff.after_redacted.contains(raw_secret));
    }
}
