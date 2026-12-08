//! 官方账号只读登录态探测与 CLI 本地配置文件残留密钥冲突清理（P1a）。

use super::*;

// ===== 官方账号（P1a）：只读检测 auth 文件，绝不写入/删除 =====

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialAccountStatusDto {
    /// 注册表已填该 agent 的官方账号规格
    pub supported: bool,
    /// auth 文件存在且解析出凭证字段
    pub connected: bool,
    /// 检测说明（漏报场景/文件异常），界面直接展示
    pub detail: Option<String>,
    /// 终端内执行的登录命令（含二进制名；不支持官方账号时 None）
    pub login_command: Option<String>,
    /// 配置文件冲突告警（中文可读描述；只含文件名与变量名，绝不含密钥值）
    pub conflicts: Vec<String>,
    /// Files that can be safely cleaned by removing only Mesa-owned API keys.
    pub cleanup_supported: bool,
    /// 组头登录标签要注入的环境（出网代理；连接 extra_env 由前端再覆盖）
    pub login_env: std::collections::BTreeMap<String, String>,
    /// 登录账号的套餐（Pro / Max / Plus / Free …），只在 connected 时给（2026-10-28 用户：官方账号行端点栏只显示套餐，
    /// 不显示邮箱）。目前只读 Claude Code / Codex 实测过的来源，其余读不到就 None，不猜
    pub plan: Option<String>,
    /// 登录账号的邮箱：只在悬停提示里给（2026-10-28 用户：不常驻显示，鼠标放上去再看）。
    /// Claude Code / Codex 读文件，Cursor 取 status 输出；只在 connected 时给
    pub email: Option<String>,
}

/// auth 文件里标识「官方账号已登录」的凭证字段名（各家结构不同，命中任一即算）：
/// codex tokens.access_token、claude claudeAiOauth.accessToken、gemini access_token / refresh_token。
/// 注意 OPENAI_API_KEY 不在此列——那是 API Key 模式（第三方中转同一形状），
/// 由 OfficialAccountSpec.api_key_fields 单独识别，不能算作官方账号连接
pub(super) const CREDENTIAL_FIELD_NAMES: &[&str] = &[
    "access_token",
    "accessToken",
    "refresh_token",
    "refreshToken",
    "id_token",
];

/// 递归（限深）查找指定字段：值是非空字符串才命中；防御式——结构随版本漂移时不误判
pub(super) fn json_has_field(value: &serde_json::Value, fields: &[&str], depth: u8) -> bool {
    if depth == 0 || fields.is_empty() {
        return false;
    }
    match value {
        serde_json::Value::Object(map) => map.iter().any(|(k, v)| {
            (fields.contains(&k.as_str()) && v.as_str().is_some_and(|s| !s.is_empty()))
                || json_has_field(v, fields, depth - 1)
        }),
        _ => false,
    }
}

/// 单个 auth 文件的只读探测；文件不存在/不可读 → None（按缺失处理）。
/// api_key_fields 命中（且无官方凭证字段）→ ApiKeyMode：API Key 模式不算官方账号连接
pub(super) fn probe_auth_file(path: &std::path::Path, api_key_fields: &[&str]) -> Option<AuthProbe> {
    let text = std::fs::read_to_string(path).ok()?;
    Some(match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(v) if json_has_field(&v, CREDENTIAL_FIELD_NAMES, 4) => AuthProbe::Connected,
        Ok(v) if json_has_field(&v, api_key_fields, 4) => AuthProbe::ApiKeyMode,
        Ok(_) => AuthProbe::Unrecognized,
        Err(_) => AuthProbe::Corrupt,
    })
}

/// Codex 的 auth.json 需额外判 `OPENAI_API_KEY` + `auth_mode` 优先级（0.173 实测：同时含 `tokens` 与非空
/// `OPENAI_API_KEY` 且 `auth_mode != "chatgpt"` 时，Codex 仍走 API Key 账户而非 ChatGPT 登录）
pub(super) fn probe_codex_auth_file(path: &std::path::Path) -> Option<AuthProbe> {
    let text = std::fs::read_to_string(path).ok()?;
    Some(match crate::official_quota::classify_codex_auth_json(&text) {
        Some(crate::official_quota::CodexAuthKind::ChatGpt) => AuthProbe::Connected,
        Some(crate::official_quota::CodexAuthKind::ApiKeyOnly) => AuthProbe::ApiKeyMode,
        Some(crate::official_quota::CodexAuthKind::MixedApiKeyPrecedence) => AuthProbe::MixedApiKeyMode,
        Some(crate::official_quota::CodexAuthKind::Other) => AuthProbe::Unrecognized,
        None => AuthProbe::Corrupt,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum AuthProbe {
    Connected,
    /// API Key 模式（如 codex auth.json 顶层 OPENAI_API_KEY）：可能是官方 --api-key，
    /// 也可能是第三方中转，不能显示为「已连接官方账号」
    ApiKeyMode,
    /// Codex 混合态：同时含 ChatGPT tokens 与非空 OPENAI_API_KEY（且 auth_mode 不是 chatgpt），
    /// Codex 会优先按 API Key 账户运行
    MixedApiKeyMode,
    /// 存在但找不到凭证字段（结构可能随版本漂移）
    Unrecognized,
    /// 存在但解析失败（可能损坏或末行截断）
    Corrupt,
}

// ===== 配置冲突探测（P1a 增强）：CLI 自读配置文件里的残留密钥会覆盖官方账号登录 =====
// 只读扫描，只报变量名；密钥值只在这一行内存里经过，绝不进 DTO/日志

/// .env 逐行解析：容忍注释/空行/export 前缀与等号两侧空白；
/// 大小写敏感（env 变量名本身大小写敏感，小写变体不会被 CLI 当作同一变量读取）
pub(super) fn dotenv_conflict_keys(text: &str, keys: &[&str]) -> Vec<String> {
    let mut hits = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line).trim_start();
        let Some((name, _)) = line.split_once('=') else {
            continue;
        };
        let name = name.trim();
        if keys.contains(&name) {
            hits.push(name.to_string());
        }
    }
    hits
}

/// settings.json 防御式解析：只查顶层 env 对象的键；文件损坏/env 非对象 → 无冲突
pub(super) fn settings_env_conflict_keys(text: &str, keys: &[&str]) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return Vec::new();
    };
    let Some(env) = value.get("env").and_then(|e| e.as_object()) else {
        return Vec::new();
    };
    env.keys()
        .filter(|k| keys.contains(&k.as_str()))
        .cloned()
        .collect()
}

pub(super) fn toml_conflict_keys(text: &str, keys: &[&str]) -> Vec<String> {
    let Ok(value) = text.parse::<toml::Value>() else {
        return Vec::new();
    };
    let mut out = value
        .as_table()
        .into_iter()
        .flat_map(|table| table.keys())
        .filter(|key| keys.contains(&key.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    out.sort();
    out.dedup();
    out
}

/// 逐条执行注册表的冲突探测；文件缺失/不可读静默跳过（不算冲突）
pub(super) fn probe_conflicts(
    home: &std::path::Path,
    oa: &crate::agent_specs::OfficialAccountSpec,
) -> Vec<String> {
    probe_conflict_hits(home, oa)
        .into_iter()
        .map(|(file, key, note)| format!("~/{file} 中存在 {key}，{note}"))
        .collect()
}

/// 探测结果的三元组形态（文件、键名、该探测器的说明）。只回键名不回值——
/// 调用方各自决定措辞与去向（官方账号：拒绝启动；API 连接：启动预览里提示）。
pub(super) fn probe_conflict_hits(
    home: &std::path::Path,
    oa: &crate::agent_specs::OfficialAccountSpec,
) -> Vec<(&'static str, String, &'static str)> {
    let mut out = Vec::new();
    for probe in oa.conflict_probes {
        let Ok(text) = std::fs::read_to_string(home.join(probe.file)) else {
            continue;
        };
        let hits = if probe.file.ends_with(".json") {
            settings_env_conflict_keys(&text, probe.keys)
        } else if probe.file.ends_with(".toml") {
            toml_conflict_keys(&text, probe.keys)
        } else {
            dotenv_conflict_keys(&text, probe.keys)
        };
        for key in hits {
            out.push((probe.file, key, probe.note));
        }
    }
    out
}

/// API 连接启动前的只读提醒：磁盘配置文件里的同名键会盖过 Mesa 本次注入。
///
/// 与官方账号防线的区别是**不阻断**——API 连接本来就靠注入这些变量工作，磁盘上有残留
/// 是可疑而非致命；而 `claude_settings_override` 现在会把 base_url 与 token 一起提升到
/// `--settings` 层压过磁盘，多数情况已经自愈。这条提醒留给覆盖层管不到的键
///（例如与 `ANTHROPIC_AUTH_TOKEN` 并存的 `ANTHROPIC_API_KEY`）。
pub(super) fn api_launch_conflict_notes(home: &std::path::Path, profile: &Profile) -> Vec<String> {
    // Claude Code / CodeBuddy 的连接键已由 --settings 覆盖层盖过（finalize_settings_overlay），不再提醒
    if matches!(profile.agent.as_str(), "claude-code" | "codebuddy") {
        return Vec::new();
    }
    let Some(spec) = agent_spec(&profile.agent) else {
        return Vec::new();
    };
    let Some(oa) = &spec.official_account else {
        return Vec::new();
    };
    probe_conflict_hits(home, oa)
        .into_iter()
        .map(|(file, key, _)| {
            format!(
                "注意：~/{file} 中存在 {key}，其配置层优先级高于本次启动注入的变量，可能盖掉本连接的设置"
            )
        })
        .collect()
}

pub(super) fn clear_conflict_keys_in_file(
    path: &std::path::Path,
    probe: &crate::agent_specs::ConflictProbe,
) -> Result<bool, String> {
    let text =
        std::fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    if probe.file.ends_with(".json") {
        let mut value: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| format!("{} 不是合法 JSON，已停止清理: {e}", path.display()))?;
        let Some(env) = value.get_mut("env").and_then(|v| v.as_object_mut()) else {
            return Ok(false);
        };
        let mut changed = false;
        for key in probe.keys {
            changed |= env.remove(*key).is_some();
        }
        if changed {
            let mut out = serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?;
            out.push('\n');
            crate::profiles::atomic_write(path, &out)?;
            tighten_private_file(path)?;
        }
        return Ok(changed);
    }
    if probe.file.ends_with(".toml") {
        let mut doc = text
            .parse::<toml_edit::DocumentMut>()
            .map_err(|e| format!("{} 不是合法 TOML，已停止清理: {e}", path.display()))?;
        let mut changed = false;
        for key in probe.keys {
            changed |= doc.remove(key).is_some();
        }
        if changed {
            crate::profiles::atomic_write(path, &doc.to_string())?;
            tighten_private_file(path)?;
        }
        return Ok(changed);
    }
    if probe.file.ends_with(".env") {
        let mut changed = false;
        let lines: Vec<String> = text
            .lines()
            .filter(|line| {
                let trimmed = line.trim();
                let assignment = trimmed.strip_prefix("export ").unwrap_or(trimmed);
                let name = assignment.split_once('=').map(|(name, _)| name.trim());
                let remove = name.is_some_and(|name| probe.keys.contains(&name));
                changed |= remove;
                !remove
            })
            .map(String::from)
            .collect();
        if changed {
            let mut out = lines.join("\n");
            out.push('\n');
            crate::profiles::atomic_write(path, &out)?;
            tighten_private_file(path)?;
        }
        return Ok(changed);
    }
    Ok(false)
}

// unix 收紧 0600；Windows 无 unix 权限位语义，空操作（参数仅 unix 分支消费）
#[cfg_attr(not(unix), allow(unused_variables))]
pub(super) fn tighten_private_file(path: &std::path::Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("收紧冲突配置权限失败: {e}"))?;
    }
    Ok(())
}

pub(super) fn clear_account_conflicts_impl(agent_id: &str) -> Result<Vec<String>, String> {
    let spec = agent_spec(agent_id).ok_or_else(|| format!("未知 agent: {agent_id}"))?;
    let oa = spec
        .official_account
        .as_ref()
        .ok_or_else(|| "该 agent 没有可清理的官方账号冲突项".to_string())?;
    let home = crate::dirs::home_dir().ok_or("无法确定用户主目录")?;
    let backup_dir = crate::dirs::config_dir()
        .ok_or("无法确定平台配置目录")?
        .join("ccode")
        .join("conflict-backups");
    std::fs::create_dir_all(&backup_dir).map_err(|e| format!("创建冲突备份目录失败: {e}"))?;
    if agent_id == "agy" {
        return clear_agy_settings_conflicts_at(&home, &backup_dir);
    }
    let mut changed = Vec::new();
    for probe in oa.conflict_probes {
        if !probe.file.ends_with(".json")
            && !probe.file.ends_with(".env")
            && !probe.file.ends_with(".toml")
        {
            continue;
        }
        let path = home.join(probe.file);
        if path.is_file() {
            let backup = backup_dir.join(format!(
                "{}-{}-{}.bak",
                agent_id,
                uuid::Uuid::new_v4(),
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
            std::fs::copy(&path, &backup).map_err(|e| format!("备份冲突文件失败: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&backup, std::fs::Permissions::from_mode(0o600))
                    .map_err(|e| format!("设置冲突备份权限失败: {e}"))?;
            }
            if clear_conflict_keys_in_file(&path, probe)? {
                changed.push(format!("~/{}（备份已保存）", probe.file));
            } else {
                let _ = std::fs::remove_file(&backup);
            }
        }
    }
    Ok(changed)
}

pub(crate) fn clear_agy_settings_conflicts_at(
    home: &std::path::Path,
    backup_dir: &std::path::Path,
) -> Result<Vec<String>, String> {
    let rel = ".gemini/antigravity-cli/settings.json";
    let path = home.join(rel);
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let text =
        std::fs::read_to_string(&path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    let clean = crate::mcp::strip_jsonc(&text);
    let mut v: serde_json::Value = serde_json::from_str(&clean)
        .map_err(|e| format!("{} 不是合法 JSON/JSONC，已停止清理: {e}", path.display()))?;
    let Some(obj) = v.as_object_mut() else {
        return Err(format!("{} 根节点不是对象，已停止清理", path.display()));
    };
    let mut changed = false;
    if obj.get("modelProvider").and_then(|x| x.as_str()) == Some("gemini") {
        obj.remove("modelProvider");
        changed = true;
    }
    if obj
        .get("model")
        .and_then(|x| x.as_str())
        .is_some_and(|m| m.starts_with("mesa/"))
    {
        obj.remove("model");
        changed = true;
    }
    if let Some(cm) = obj
        .get_mut("customModelsConfig")
        .and_then(|c| c.get_mut("customModels"))
        .and_then(|m| m.as_object_mut())
    {
        let before = cm.len();
        cm.retain(|k, _| !k.starts_with("mesa/"));
        changed |= cm.len() != before;
    }
    if !changed {
        return Ok(Vec::new());
    }
    let backup = backup_dir.join(format!(
        "agy-{}-settings.json.bak",
        uuid::Uuid::new_v4()
    ));
    std::fs::copy(&path, &backup).map_err(|e| format!("备份冲突文件失败: {e}"))?;
    tighten_private_file(&backup)?;
    let mut pretty = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
    pretty.push('\n');
    let out = if clean != crate::mcp::strip_bom(&text) {
        crate::global_config::merge_jsonc_keys(&text, &pretty).unwrap_or(pretty)
    } else {
        pretty
    };
    crate::profiles::atomic_write(&path, &out)?;
    tighten_private_file(&path)?;
    Ok(vec![format!("~/{rel}（备份已保存）")])
}

/// 展开 auth 文件候选：(展示路径, 绝对路径)。`/*` 结尾 = 目录扫描（kimi credentials/<name>.json
/// 文件名随 provider 名变化）：只探直接子级 *.json，不进 mcp/ 等子目录（那是 MCP 服务器凭证，
/// 不算 CLI 登录态）；目录缺失/不可读 = 无候选（按未检出处理）。扫描结果按文件名排序保证稳定输出
pub(super) fn auth_probe_candidates(
    home: &std::path::Path,
    oa: &crate::agent_specs::OfficialAccountSpec,
) -> Vec<(String, std::path::PathBuf)> {
    let mut out: Vec<(String, std::path::PathBuf)> = Vec::new();
    for rel in oa.auth_file_paths {
        if let Some(dir_rel) = rel.strip_suffix("/*") {
            let Ok(entries) = std::fs::read_dir(home.join(dir_rel)) else {
                continue;
            };
            let mut scanned: Vec<(String, std::path::PathBuf)> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_file() && p.extension().is_some_and(|e| e == "json"))
                .map(|p| {
                    let display = format!(
                        "{dir_rel}/{}",
                        p.file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default()
                    );
                    (display, p)
                })
                .collect();
            scanned.sort_by(|a, b| a.0.cmp(&b.0));
            out.extend(scanned);
        } else {
            out.push(((*rel).to_string(), home.join(rel)));
        }
    }
    out
}

/// 官方账号连接状态（P1a）。supported = 注册表有规格；connected = auth 文件检出凭证。
/// 断开不做文件删除——引导用户用 CLI 自己的 logout（前端文案）
pub(super) fn official_login_env() -> std::collections::BTreeMap<String, String> {
    crate::settings::official_outbound_env()
        .into_iter()
        .collect()
}

/// 会跑 `claude auth status`（最多几秒）：不占主线程
pub(super) async fn official_account_status_impl(agent_id: String) -> OfficialAccountStatusDto {
    let id = agent_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // 官方别名对应的完整型号（Claude、Gemini）：CLI 版本变了才后台重测（model_aliases.rs）
        crate::model_aliases::refresh_in_background(&id);
        let mut st = official_account_status_sync(&id);
        // 已登录才读套餐：Claude Code 登出后 ~/.claude.json 里的 oauthAccount 可能还留着
        if st.connected {
            if let Some(home) = crate::dirs::home_dir() {
                let (plan, email) = official_identity(&id, &home);
                st.plan = plan;
                st.email = st.email.take().or(email);
            }
        }
        st
    })
        .await
        .unwrap_or_else(|e| OfficialAccountStatusDto {
            supported: false,
            connected: false,
            detail: Some(format!("检测官方账号状态失败: {e}")),
            login_command: None,
            conflicts: Vec::new(),
            cleanup_supported: false,
            login_env: official_login_env(),
            plan: None,
            email: None,
        })
}

/// 套餐代号转人看的：claude_pro → Pro、plus → Plus；空串 None
pub(super) fn plan_label(raw: &str) -> Option<String> {
    let s = raw.trim().trim_start_matches("claude_").replace('_', " ");
    let mut chars = s.chars();
    let first = chars.next()?;
    Some(first.to_uppercase().chain(chars).collect())
}

pub(super) fn email_of(v: Option<&serde_json::Value>) -> Option<String> {
    v.and_then(|x| x.as_str()).map(str::trim).filter(|e| e.contains('@')).map(str::to_string)
}

/// ~/.claude.json 的 oauthAccount：(套餐 organizationType（claude_pro / claude_max …）, 邮箱 emailAddress)
pub(super) fn claude_identity(v: &serde_json::Value) -> (Option<String>, Option<String>) {
    let Some(oa) = v.get("oauthAccount") else { return (None, None) };
    (
        oa.get("organizationType").and_then(|x| x.as_str()).and_then(plan_label),
        email_of(oa.get("emailAddress")),
    )
}

/// `cursor-agent status` 的「✓ Logged in as a@b.com」
pub(super) fn cursor_email(line: &str) -> Option<String> {
    let rest = line.split("Logged in as").nth(1)?;
    let word = rest.split_whitespace().next()?;
    email_of(Some(&serde_json::Value::String(word.to_string())))
}

/// `cursor-agent about` 的「Subscription Tier   Free」「User Email   a@b.com」
pub(super) fn cursor_about_identity(text: &str) -> (Option<String>, Option<String>) {
    let field = |name: &str| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix(name).map(|v| v.trim().to_string()))
            .filter(|v| !v.is_empty())
    };
    (
        field("Subscription Tier").as_deref().and_then(plan_label),
        email_of(field("User Email").map(serde_json::Value::String).as_ref()),
    )
}

/// ~/.grok/auth.json 是「issuer::id → 账号」的表，取第一个带 email 的账号
pub(super) fn grok_email(v: &serde_json::Value) -> Option<String> {
    v.as_object()?.values().find_map(|acc| email_of(acc.get("email")))
}

/// ~/.grok/settings_cache.json 的 payload（JSON 字符串）里 settings.subscription_tier_display（缺了退 subscription_tier）
pub(super) fn grok_plan(v: &serde_json::Value) -> Option<String> {
    let payload: serde_json::Value = serde_json::from_str(v.get("payload")?.as_str()?).ok()?;
    let st = payload.get("settings")?;
    ["subscription_tier_display", "subscription_tier"]
        .iter()
        .find_map(|k| st.get(*k).and_then(|x| x.as_str()))
        .and_then(plan_label)
}

/// 已登录账号的 (套餐, 邮箱)：各家实测过的来源（2026-10-28 本机核对；2026-12-01 起不解任何令牌）；读不到的就 None，不猜。
/// Gemini 本地只存当前账号邮箱，套餐（Code Assist 档位）要联网问，不取
pub(super) fn official_identity(agent_id: &str, home: &std::path::Path) -> (Option<String>, Option<String>) {
    let read = |rel: &str| -> Option<serde_json::Value> {
        serde_json::from_str(&std::fs::read_to_string(home.join(rel)).ok()?).ok()
    };
    match agent_id {
        "claude-code" => read(".claude.json").map(|v| claude_identity(&v)).unwrap_or_default(),
        // 不解 auth.json 里的 id_token：问 Codex app-server 的 account/read（本地读，official_cli::codex_identity）
        "codex" => crate::official_cli::codex_identity(&home.join(".codex"))
            .map(|(email, plan)| (plan.as_deref().and_then(plan_label), email))
            .unwrap_or_default(),
        "grok" => (
            read(".grok/settings_cache.json").and_then(|v| grok_plan(&v)),
            read(".grok/auth.json").and_then(|v| grok_email(&v)),
        ),
        "gemini" => (
            None,
            read(".gemini/google_accounts.json").and_then(|v| email_of(v.get("active"))),
        ),
        "cursor" => resolve_binary("cursor-agent")
            .and_then(|p| cli_output_with_timeout(&p, &["about"], std::time::Duration::from_secs(10)))
            .map(|t| cursor_about_identity(&t))
            .unwrap_or_default(),
        _ => (None, None),
    }
}

pub(crate) fn official_account_status_sync_pub(agent_id: &str) -> OfficialAccountStatusDto {
    official_account_status_sync(agent_id)
}

/// 子进程探测型官方账号（agy / claude-code / cursor）的短期已登录缓存（60 秒）：
/// 每次新开标签都会调 `official_account_status`，无缓存时每次跑 2–5 秒子进程（`agy models` / `claude auth status`），
/// 导致点「与 AI 商量一下」跳到新对话页后白等几秒才发开场话。
/// 只缓存 `connected == true`（未登录永不缓存，登完马上能认出）。
pub(super) static OFFICIAL_STATUS_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, OfficialAccountStatusDto)>>,
> = std::sync::OnceLock::new();
pub(super) const OFFICIAL_STATUS_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(60);

pub(super) fn cached_official_status(agent_id: &str) -> Option<OfficialAccountStatusDto> {
    if cfg!(test) {
        return None;
    }
    let guard = OFFICIAL_STATUS_CACHE
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
        .lock()
        .ok()?;
    let (at, st) = guard.get(agent_id)?;
    if at.elapsed() < OFFICIAL_STATUS_CACHE_TTL && st.connected {
        Some(st.clone())
    } else {
        None
    }
}

pub(super) fn store_official_status(agent_id: &str, st: &OfficialAccountStatusDto) {
    if cfg!(test) || !st.connected {
        return;
    }
    if let Ok(mut guard) = OFFICIAL_STATUS_CACHE
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
        .lock()
    {
        guard.insert(agent_id.to_string(), (std::time::Instant::now(), st.clone()));
    }
}

pub(super) fn official_account_status_sync(agent_id: &str) -> OfficialAccountStatusDto {
    // 登录凭证在文件里、下面的凭证检查会提前返回：先顺手缓存官方模型名单（单测不跑真 CLI、不写本机缓存）
    if agent_id == "grok" && !cfg!(test) {
        if let Some(path) = resolve_binary("grok") {
            let has_login = crate::dirs::home_dir().is_some_and(|h| h.join(".grok/auth.json").is_file());
            if has_login {
                // 要连 x.ai：带上设置里的出网代理（与官方启动同口径）
                refresh_official_models_cache("grok", || {
                    cli_output_with_env(&path, &["models"], &crate::settings::official_outbound_env(), std::time::Duration::from_secs(20))
                        .map(|t| parse_grok_models(&t))
                        .unwrap_or_default()
                });
            }
        }
    }
    let login_env = official_login_env();
    let Some(spec) = agent_spec(agent_id) else {
        return OfficialAccountStatusDto {
            supported: false,
            connected: false,
            detail: Some(format!("未知 agent: {agent_id}")),
            login_command: None,
            conflicts: Vec::new(),
            cleanup_supported: false,
            login_env,
            plan: None,
            email: None,
        };
    };
    let Some(oa) = spec.official_account.as_ref() else {
        return OfficialAccountStatusDto {
            supported: false,
            connected: false,
            detail: Some("该 CLI 暂未接入官方账号（不支持或无官方账号语义）".into()),
            login_command: None,
            conflicts: Vec::new(),
            cleanup_supported: false,
            login_env,
            plan: None,
            email: None,
        };
    };
    // login_cmd 为空 = 裸启动 CLI 后在 TUI 内登录（gemini / qwen）
    let login_command = Some(
        std::iter::once(spec.binary)
            .chain(oa.login_cmd.iter().copied())
            .collect::<Vec<_>>()
            .join(" "),
    );
    let home = crate::dirs::home_dir();
    // 冲突探测与连接状态无关：未登录时残留的 API 配置同样值得告警
    let mut conflicts = home
        .as_ref()
        .map(|h| probe_conflicts(h, oa))
        .unwrap_or_default();
    if agent_id == "agy" {
        if let Some(h) = home.as_ref() {
            conflicts.extend(agy_official_settings_conflicts(h));
        }
    }
    let mut unrecognized: Option<String> = None;
    let mut api_key_mode: Option<String> = None;
    let mut mixed_api_key_mode: Option<String> = None;
    let mut corrupt: Option<String> = None;
    let candidates = home
        .as_ref()
        .map(|h| auth_probe_candidates(h, oa))
        .unwrap_or_default();
    for (rel, path) in &candidates {
        let probed = if agent_id == "codex" {
            probe_codex_auth_file(path)
        } else {
            probe_auth_file(path, oa.api_key_fields)
        };
        match probed {
            Some(AuthProbe::Connected) => {
                return OfficialAccountStatusDto {
                    supported: true,
                    connected: true,
                    detail: Some(format!("已检测到登录凭证（~/{rel}）{}", official_connected_caveat(agent_id, rel))),
                    login_command,
                    conflicts,
                    cleanup_supported: oa.conflict_probes.iter().all(|probe| {
                        probe.file.ends_with(".json")
                            || probe.file.ends_with(".env")
                            || probe.file.ends_with(".toml")
                    }),
                    login_env: login_env.clone(),
                    plan: None,
                    email: None,
                };
            }
            Some(AuthProbe::Unrecognized) => {
                if unrecognized.is_none() {
                    unrecognized = Some(rel.clone());
                }
            }
            Some(AuthProbe::ApiKeyMode) => {
                if api_key_mode.is_none() {
                    api_key_mode = Some(rel.clone());
                }
            }
            Some(AuthProbe::MixedApiKeyMode) => {
                if mixed_api_key_mode.is_none() {
                    mixed_api_key_mode = Some(rel.clone());
                }
            }
            Some(AuthProbe::Corrupt) => {
                if corrupt.is_none() {
                    corrupt = Some(rel.clone());
                }
            }
            None => {}
        }
    }
    // Codex 凭据在系统钥匙串（cli_auth_credentials_store = keyring / auto）时没有 auth.json，问 codex login status
    let mut codex_keyring_api_key = false;
    if agent_id == "codex" && unrecognized.is_none() && api_key_mode.is_none() && mixed_api_key_mode.is_none() && corrupt.is_none() {
        if let Some(dir) = crate::agent_specs::agent_config_root("codex")
            .filter(|d| !d.join("auth.json").exists() && crate::official_quota::codex_keyring_store(d))
        {
            match codex_login_status_kind(&dir) {
                Some(crate::official_quota::CodexAuthKind::ChatGpt) => {
                    return OfficialAccountStatusDto {
                        supported: true,
                        connected: true,
                        detail: Some("codex login status：已登录 ChatGPT（凭据在系统钥匙串，cli_auth_credentials_store）".into()),
                        login_command,
                        conflicts,
                        cleanup_supported: true,
                        login_env,
                        plan: None,
                        email: None,
                    };
                }
                Some(crate::official_quota::CodexAuthKind::ApiKeyOnly) => codex_keyring_api_key = true,
                _ => {}
            }
        }
    }
    // 子进程探测分支（cursor / agy / claude-code）耗时 2–5 秒：
    // 短期内已确认登录的直接命中缓存（冲突列表仍用上面刚扫的本地文件结果），避免每次开新标签白等几秒。
    if matches!(agent_id, "cursor" | "agy" | "claude-code") {
        if let Some(mut cached) = cached_official_status(agent_id) {
            cached.conflicts = conflicts;
            return cached;
        }
    }
    if agent_id == "cursor" {
        if let Some(path) = resolve_binary("cursor-agent") {
            let status = cli_output_with_timeout(&path, &["status"], std::time::Duration::from_secs(8));
            if let Some(line) = status.as_deref().and_then(|t| t.lines().find(|l| l.contains("Logged in"))) {
                refresh_official_models_cache("cursor", || {
                    cli_output_with_timeout(&path, &["models"], std::time::Duration::from_secs(20))
                        .map(|t| parse_cursor_models(&t))
                        .unwrap_or_default()
                });
                let dto = OfficialAccountStatusDto {
                    supported: true,
                    connected: true,
                    detail: Some(format!("cursor-agent status：{}", line.trim().trim_start_matches('✓').trim())),
                    // 邮箱只进悬停提示，界面上不常驻
                    login_command,
                    conflicts,
                    cleanup_supported: true,
                    login_env,
                    plan: None,
                    email: cursor_email(line),
                };
                store_official_status(agent_id, &dto);
                return dto;
            }
        }
    }
    if agent_id == "agy" && !cfg!(test) {
        if let Some(path) = resolve_binary("agy") {
            let pairs = agy_models_output(&path, std::time::Duration::from_secs(10))
                .map(|t| parse_agy_model_pairs(&t))
                .unwrap_or_default();
            if !pairs.is_empty() {
                write_agy_display_cache(&pairs);
                let models: Vec<String> = pairs.into_iter().map(|(s, _)| s).collect();
                let count = models.len();
                refresh_official_models_cache("agy", || models);
                let dto = OfficialAccountStatusDto {
                    supported: true,
                    connected: true,
                    detail: Some(format!("agy models：已登录 Google 账号（共 {count} 个可用模型）")),
                    login_command,
                    conflicts,
                    cleanup_supported: true,
                    login_env,
                    plan: None,
                    email: None,
                };
                store_official_status(agent_id, &dto);
                return dto;
            }
        }
    }
    let mut cli_says_logged_out: Option<&str> = None;
    if agent_id == "claude-code" {
        if let Some((logged_in, method, expires_at)) = claude_auth_status() {
            if !logged_in {
                cli_says_logged_out = Some("claude auth status 显示未登录（登录已过期或已登出），点「官方登录」重登");
            }
            if logged_in {
                let mut detail = format!("claude auth status 显示已登录（{method}）");
                if let Some(note) = login_expiry_note(expires_at, chrono::Utc::now().timestamp()) {
                    detail = format!("{detail}；{note}");
                }
                let dto = OfficialAccountStatusDto {
                    supported: true,
                    connected: true,
                    detail: Some(detail),
                    login_command,
                    conflicts,
                    cleanup_supported: true,
                    login_env,
                    plan: None,
                    email: None,
                };
                store_official_status(agent_id, &dto);
                return dto;
            }
        }
    }
    let detail = if let Some(msg) = cli_says_logged_out {
        msg.to_string()
    } else if codex_keyring_api_key {
        "Codex 凭据在系统钥匙串里，当前是 API Key 登录（codex login status），不是官方账号登录；切回官方请先执行 codex logout 后重新登录".into()
    } else if let Some(rel) = corrupt {
        format!("~/{rel} 存在但无法解析（文件可能损坏）")
    } else if let Some(rel) = mixed_api_key_mode {
        format!("~/{rel} 同时含 OPENAI_API_KEY 与 ChatGPT 登录（且 auth_mode 不是 chatgpt），Codex 会优先走 API 账户；请先执行 codex logout 后重新登录官方账号")
    } else if let Some(rel) = api_key_mode {
        // API Key 模式不是官方账号：官方 --api-key 与第三方中转（如 cc-switch）写出的
        // 文件形状相同，文件层面无法区分，如实说明而不显示「已连接官方账号」
        format!("~/{rel} 是 API Key 配置（可能来自官方 --api-key 或第三方中转），不是官方账号登录")
    } else if let Some(rel) = unrecognized {
        format!("~/{rel} 存在但未识别到凭证字段（格式可能随版本变化）")
    } else {
        match oa.detection_note {
            Some(note) => format!("未检测到凭证文件；{note}"),
            None => "未检测到凭证文件".into(),
        }
    };
    OfficialAccountStatusDto {
        supported: true,
        connected: false,
        detail: Some(detail),
        login_command,
        conflicts,
        cleanup_supported: oa.conflict_probes.iter().all(|probe| {
            probe.file.ends_with(".json")
                || probe.file.ends_with(".env")
                || probe.file.ends_with(".toml")
        }),
        login_env,
        plan: None,
        email: None,
    }
}
