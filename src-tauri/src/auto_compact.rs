//! 自动压缩阈值（上下文卡里的下拉框，2026-12-24）：对话占到多少上下文时让 CLI 自己压缩。
//!
//! 两种落法，按各家实测能做到的来（假网关 + 隔离目录逐家跑过，记录见 docs/agent-integration-matrix.md）：
//! - `launch`：Mesa 记住「Agent + 模型 → token 数」，启动时带给这一个进程，不写 CLI 的配置文件。
//!   Claude Code、Codex、Qwen Code、OpenCode 1.x、CodeBuddy、Antigravity，以及 API 连接的 Kimi；
//! - `cli`：只认自己配置文件的家（Gemini、Grok、官方账号的 Kimi），用户在下拉框里选了才写，
//!   与「编辑配置文件」同锁同事务（写前备份、可撤销），对这家的所有对话生效。
//!
//! 会话里的 `/autocompact` 不用：Claude Code 与 CodeBuddy 都会把它写进用户级设置。

use crate::agents::LaunchPlan;
use crate::profiles::{AccountType, Profile, ProfileStore};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// 各家能收的最小窗口（Claude Code、CodeBuddy 低于 100K 会被抬回 100K；其余家再小就没有工作空间了）
const MIN_TOKENS: i64 = 100_000;
const MAX_TOKENS: i64 = 1_000_000;
/// Claude Code 在窗口之前留的压缩余量（2.1.357 实测：阈值 = 窗口 − 33000）
const CLAUDE_COMPACT_BUFFER: i64 = 33_000;

const CLAUDE_ENV: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const CODEBUDDY_ENV: &str = "CODEBUDDY_AUTO_COMPACT_WINDOW";
const KIMI_ENV: &str = "KIMI_MODEL_MAX_CONTEXT_SIZE";
const AGY_ENV: &str = "AGY_CLI_AUTO_COMPACT_OVERRIDE";
const CODEX_KEY: &str = "model_auto_compact_token_limit=";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoCompactStateDto {
    /// 这份设置管到哪：launch 档是「agent/模型」，cli 档是配置文件路径。前端按它认哪些标签共用同一份
    pub key: String,
    /// launch = 随 Mesa 启动带上；cli = 写进这家自己的配置文件
    pub scope: &'static str,
    /// tokens | percent
    pub unit: &'static str,
    /// 用户选的值；None = 自动
    pub value: Option<i64>,
    pub min: i64,
    pub max: i64,
    /// 选了 value 之后真正开始压缩的点（与 unit 同单位）；自动时只在知道 CLI 默认值时给
    pub trigger: Option<i64>,
    /// 自动时 CLI 在窗口的百分之几压缩；不知道就不给
    pub default_percent: Option<i64>,
    /// cli 档要写的文件（界面写明写到哪）
    pub config_path: Option<String>,
}

/// 只认配置文件的家：按窗口百分比设
struct FileRule {
    tag: &'static str,
    path: &'static [&'static str],
    /// 文件里写整数百分比（Grok）还是 0–1 的小数
    whole_percent: bool,
    min: i64,
    max: i64,
    default: i64,
}

fn file_rule(profile: &Profile) -> Option<FileRule> {
    match profile.agent.as_str() {
        "gemini" => Some(FileRule {
            tag: "settings.json",
            path: &["model", "compressionThreshold"],
            whole_percent: false,
            min: 20,
            max: 90,
            default: 50,
        }),
        "grok" => Some(FileRule {
            tag: "config.toml",
            path: &["session", "auto_compact_threshold_percent"],
            whole_percent: true,
            min: 20,
            max: 95,
            default: 85,
        }),
        // API 连接用启动变量缩窗口，不必动用户文件；官方账号的模型元数据来自服务端，只剩这一条
        "kimi" if profile.account_type == AccountType::Official => Some(FileRule {
            tag: "config.toml",
            path: &["loop_control", "compaction_trigger_ratio"],
            whole_percent: false,
            min: 50,
            max: 95,
            default: 85,
        }),
        _ => None,
    }
}

/// 启动时会带的模型：没选就用连接的第一个（与 launch_plan 同口径），官方账号没选就是空
fn launch_model<'a>(profile: &'a Profile, model: Option<&'a str>) -> &'a str {
    model
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .or_else(|| profile.models.iter().map(|m| m.trim()).find(|m| !m.is_empty()))
        .unwrap_or("")
}

fn pref_key(profile: &Profile, model: Option<&str>) -> String {
    format!("{}/{}", profile.agent, launch_model(profile, model))
}

fn declared_window(profile: &Profile, model: Option<&str>) -> Option<i64> {
    let m = launch_model(profile, model);
    if m.is_empty() {
        return None;
    }
    let gateway = profile.gateway_id.as_deref();
    if profile.agent == "claude-code" {
        crate::agents::claude_declared_context_for(m, gateway)
    } else {
        crate::model_registry::model_context_size_declared_for(m, gateway)
    }
}

/// 走启动参数的家这次能不能设
fn launch_supported(profile: &Profile, model: Option<&str>) -> bool {
    let api = profile.account_type == AccountType::Api;
    match profile.agent.as_str() {
        "claude-code" | "codex" | "codebuddy" | "agy" => true,
        // 靠 Mesa 自己的系统设置覆盖层带进去，官方账号没有这一层
        "qwen" => api,
        "kimi" => api,
        // 要写进内联配置里这个模型的 limit，而 limit 必须连窗口一起写；2.x 换了配置形状，没测过不承诺
        "opencode" => api && !crate::agents::opencode_v2() && declared_window(profile, model).is_some(),
        _ => false,
    }
}

/// 选了 N 之后真正开始压缩的 token 数（2026-12-24 逐家实测）
fn trigger_tokens(agent: &str, n: i64) -> i64 {
    match agent {
        "claude-code" => n - CLAUDE_COMPACT_BUFFER,
        "codebuddy" => n * 80 / 100,
        "kimi" => n * 85 / 100,
        _ => n,
    }
}

/// 自动时已知的默认压缩点（窗口百分比）
fn launch_default_percent(profile: &Profile, model: Option<&str>) -> Option<i64> {
    match profile.agent.as_str() {
        "kimi" => Some(85),
        // Mesa 替确知窗口的模型写了 95%（agents::launch_plan）
        "codex" => {
            let m = launch_model(profile, model);
            crate::agents::codex_context_override_for(m, profile.gateway_id.as_deref()).map(|_| 95)
        }
        _ => None,
    }
}

/// 可选的上限：压缩点必须落在窗口以内，直接按 token 数触发的家再留一成给这一步的输出
fn launch_max(profile: &Profile, model: Option<&str>) -> i64 {
    let Some(w) = declared_window(profile, model) else {
        return MAX_TOKENS;
    };
    let cap = match profile.agent.as_str() {
        "claude-code" | "codebuddy" | "kimi" => w - 1,
        _ => w * 90 / 100,
    };
    cap.min(MAX_TOKENS)
}

fn preferred(profile: &Profile, model: Option<&str>) -> Option<i64> {
    let key = pref_key(profile, model);
    #[cfg(test)]
    let hit = tests::TEST_PREFS.with(|p| p.borrow().get(&key).copied());
    #[cfg(not(test))]
    let hit = crate::settings::read_current()
        .auto_compact_windows
        .and_then(|m| m.get(&key).copied());
    hit.filter(|n| *n >= MIN_TOKENS && *n <= launch_max(profile, model))
}

// ===== 启动时带上 =====

/// 连接的附加环境变量里自己写了压缩窗口
fn user_env_set(profile: &Profile) -> bool {
    [CLAUDE_ENV, CODEBUDDY_ENV, KIMI_ENV, AGY_ENV].iter().any(|k| profile.extra_env.contains_key(*k))
}

/// `launch_plan` 收尾时调用：用户给这个 Agent + 模型定过阈值就带上。
/// 连接的附加环境变量里自己写了同名键的不动（那是用户更明确的指定）
pub(crate) fn apply(plan: &mut LaunchPlan, profile: &Profile, model: Option<&str>, dry_run: bool) -> Result<(), String> {
    if !launch_supported(profile, model) {
        return Ok(());
    }
    let Some(n) = preferred(profile, model) else {
        return Ok(());
    };
    if user_env_set(profile) {
        return Ok(());
    }
    match profile.agent.as_str() {
        "claude-code" => {
            set_env(plan, CLAUDE_ENV, n);
            // 用户 settings.json 的 env 盖过进程环境，所以 --settings 覆盖层里也要写
            patch_settings_arg(plan, dry_run, |v| {
                object_at(v, "env").insert(CLAUDE_ENV.into(), json!(n.to_string()));
            })?;
        }
        "codebuddy" => {
            set_env(plan, CODEBUDDY_ENV, n);
            patch_settings_arg(plan, dry_run, |v| {
                object_at(v, "env").insert(CODEBUDDY_ENV.into(), json!(n.to_string()));
            })?;
        }
        "codex" => {
            let arg = format!("{CODEX_KEY}{n}");
            match plan.args.iter_mut().find(|a| a.starts_with(CODEX_KEY)) {
                Some(slot) => *slot = arg,
                None => plan.args.extend(["-c".to_string(), arg]),
            }
        }
        // 没注入模型时 Kimi 不看这个变量
        "kimi" if plan.env.iter().any(|(k, _)| k == "KIMI_MODEL_NAME") => set_env(plan, KIMI_ENV, n),
        "agy" => set_env(plan, AGY_ENV, n),
        "qwen" => {
            if let Some(path) = env_value(plan, "QWEN_CODE_SYSTEM_SETTINGS_PATH") {
                patch_overlay(plan, &path, dry_run, |v| {
                    object_at(v, "context").insert("autoCompactTokenLimit".into(), json!(n));
                })?;
            }
        }
        "opencode" => {
            let id = launch_model(profile, model).to_string();
            if let Some((_, text)) = plan.env.iter_mut().rev().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT") {
                if let Some(next) = opencode_with_limit(text, &id, n) {
                    *text = next;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn env_value(plan: &LaunchPlan, key: &str) -> Option<String> {
    plan.env.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v.clone())
}

fn set_env(plan: &mut LaunchPlan, key: &str, n: i64) {
    plan.env.retain(|(k, _)| k != key);
    plan.env.push((key.into(), n.to_string()));
}

/// 取对象里的子对象，不是对象就换成空对象
fn object_at<'a>(v: &'a mut Value, key: &str) -> &'a mut serde_json::Map<String, Value> {
    if !v.is_object() {
        *v = json!({});
    }
    let slot = v.as_object_mut().expect("上面已保证是对象").entry(key).or_insert_with(|| json!({}));
    if !slot.is_object() {
        *slot = json!({});
    }
    slot.as_object_mut().expect("上面已保证是对象")
}

/// 改 `--settings`：可能是 Mesa 刚写的 0600 文件、预览里的虚拟文件，也可能是内联 JSON；没有就加一个内联的
fn patch_settings_arg(plan: &mut LaunchPlan, dry_run: bool, edit: impl FnOnce(&mut Value)) -> Result<(), String> {
    let Some(i) = plan.args.iter().position(|a| a == "--settings") else {
        let mut v = json!({});
        edit(&mut v);
        plan.args.extend(["--settings".to_string(), v.to_string()]);
        return Ok(());
    };
    let Some(cur) = plan.args.get(i + 1).cloned() else {
        return Ok(());
    };
    if cur.trim_start().starts_with('{') {
        let mut v: Value = serde_json::from_str(&cur).map_err(|e| format!("启动设置不是合法 JSON：{e}"))?;
        edit(&mut v);
        plan.args[i + 1] = v.to_string();
        return Ok(());
    }
    patch_overlay(plan, &cur, dry_run, edit)
}

/// 改 Mesa 自己写的临时覆盖文件（预览模式改内存里的那份，不落盘）
fn patch_overlay(plan: &mut LaunchPlan, path: &str, dry_run: bool, edit: impl FnOnce(&mut Value)) -> Result<(), String> {
    let parse = |t: &str| serde_json::from_str::<Value>(t).map_err(|e| format!("启动设置覆盖文件损坏：{e}"));
    if dry_run {
        if let Some((_, body)) = plan.virtual_files.iter_mut().find(|(p, _)| p == path) {
            let mut v = parse(body)?;
            edit(&mut v);
            *body = v.to_string();
        }
        return Ok(());
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取启动设置覆盖文件失败：{e}"))?;
    let mut v = parse(&text)?;
    edit(&mut v);
    crate::storage::atomic_write(Path::new(path), v.to_string().as_bytes(), true)
}

/// OpenCode 1.x：可用量 = `limit.input` − `compaction.reserved`，所以两个一起写才正好在 N 处压缩（1.19.6 实测只写 reserved 无效）
fn opencode_with_limit(text: &str, model: &str, n: i64) -> Option<String> {
    let mut v: Value = serde_json::from_str(text).ok()?;
    let mut hit = false;
    for provider in v.get_mut("provider")?.as_object_mut()?.values_mut() {
        // limit 必须连窗口与输出一起写，没有声明窗口的条目不硬造
        if let Some(limit) = provider
            .get_mut("models")
            .and_then(|m| m.get_mut(model))
            .and_then(|m| m.get_mut("limit"))
            .and_then(Value::as_object_mut)
        {
            limit.insert("input".into(), json!(n));
            hit = true;
        }
    }
    if !hit {
        return None;
    }
    object_at(&mut v, "compaction").insert("reserved".into(), json!(0));
    Some(v.to_string())
}

// ===== 写进 CLI 自己的配置文件 =====

/// 这条连接启动时这家实际读的配置目录：附加环境变量 > 自定义配置目录 > 隔离账号目录 > 进程环境 > 默认
fn config_root(profile: &Profile, home: &Path) -> Option<PathBuf> {
    let own = crate::agents::config_dir_env_for_agent(&profile.agent);
    let env = |var: &str| -> Option<PathBuf> {
        if let Some(v) = profile.extra_env.get(var).filter(|v| !v.trim().is_empty()) {
            return Some(PathBuf::from(crate::paths::expand_tilde(v.trim())));
        }
        if own == Some(var) {
            if let Some(d) = profile.runtime_overrides.home_dir.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
                return Some(PathBuf::from(crate::paths::expand_tilde(d)));
            }
            if let Some(d) = profile.official_isolated_dir() {
                return Some(d);
            }
        }
        crate::global_config::relocation_env(var)
    };
    crate::agent_specs::agent_config_root_with(&profile.agent, home, &env)
}

fn read_text(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read(path) {
        Ok(b) => String::from_utf8(b).map(Some).map_err(|_| "配置文件不是 UTF-8 文本".to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取配置文件失败：{e}")),
    }
}

/// 文件里现在写的百分比；没写、写坏或超出这家范围都当没设
fn read_percent(rule: &FileRule, text: &str) -> Option<i64> {
    let raw = if rule.tag.ends_with(".toml") {
        let doc = crate::global_config::parse_toml_doc(Some(text)).ok()?;
        let item = doc.get(rule.path[0])?.get(rule.path[1])?;
        item.as_float().or_else(|| item.as_integer().map(|i| i as f64))?
    } else {
        let v: Value = serde_json::from_str(&crate::mcp::strip_jsonc(text)).ok()?;
        v.get(rule.path[0])?.get(rule.path[1])?.as_f64()?
    };
    let pct = if rule.whole_percent { raw } else { raw * 100.0 };
    (pct > 0.0 && pct <= 100.0).then(|| pct.round() as i64)
}

/// 改一个键，其余内容（注释、顺序）照旧；None = 去掉这个键，回到 CLI 默认
fn write_percent(rule: &FileRule, text: Option<&str>, pct: Option<i64>) -> Result<String, String> {
    let [section, key] = [rule.path[0], rule.path[1]];
    if rule.tag.ends_with(".toml") {
        let mut doc = crate::global_config::parse_toml_doc(text)?;
        match pct {
            Some(p) => {
                let table = doc.entry(section).or_insert_with(toml_edit::table);
                let table = table.as_table_like_mut().ok_or_else(|| format!("配置文件里的 {section} 不是一个表，没有改动"))?;
                let v = if rule.whole_percent { toml_edit::value(p) } else { toml_edit::value(p as f64 / 100.0) };
                table.insert(key, v);
            }
            None => {
                let empty = match doc.get_mut(section).and_then(|t| t.as_table_like_mut()) {
                    Some(t) => t.remove(key).is_some() && t.is_empty(),
                    None => false,
                };
                if empty {
                    doc.remove(section);
                }
            }
        }
        return Ok(doc.to_string());
    }
    let original = text.unwrap_or("").to_string();
    let stripped = crate::mcp::strip_jsonc(&original);
    let mut v: Value = if stripped.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(&stripped).map_err(|e| format!("配置文件不是合法 JSON，没有改动：{e}"))?
    };
    if !v.is_object() || v.get(section).is_some_and(|s| !s.is_object()) {
        return Err("配置文件的结构和预期不一样，没有改动".into());
    }
    match pct {
        Some(p) => {
            object_at(&mut v, section).insert(key.into(), json!(p as f64 / 100.0));
        }
        None => {
            let empty = match v.get_mut(section).and_then(Value::as_object_mut) {
                Some(m) => m.remove(key).is_some() && m.is_empty(),
                None => false,
            };
            if empty {
                object_root(&mut v).remove(section);
            }
        }
    }
    let mut next = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
    next.push('\n');
    // 带注释的文件按键原地合并，注释与顺序留着
    if stripped.trim() != original.trim() && !stripped.trim().is_empty() {
        return crate::global_config::merge_jsonc_keys(&original, &next);
    }
    Ok(next)
}

fn object_root(v: &mut Value) -> &mut serde_json::Map<String, Value> {
    v.as_object_mut().expect("调用方已核过根节点是对象")
}

// ===== 读与设 =====

fn state(profile: &Profile, model: Option<&str>, home: &Path) -> Option<AutoCompactStateDto> {
    if let Some(rule) = file_rule(profile) {
        let path = config_root(profile, home)?.join(rule.tag);
        let value = read_text(&path).ok().flatten().and_then(|t| read_percent(&rule, &t));
        return Some(AutoCompactStateDto {
            scope: "cli",
            unit: "percent",
            value,
            min: rule.min,
            max: rule.max,
            trigger: value,
            default_percent: Some(rule.default),
            key: path.to_string_lossy().into_owned(),
            config_path: Some(crate::global_config::display_path(home, &path)),
        });
    }
    // 附加环境变量里自己写了的以那边为准，这里再给个下拉框只会显示成别的值
    if !launch_supported(profile, model) || user_env_set(profile) {
        return None;
    }
    let max = launch_max(profile, model);
    // 窗口本来就不到 100K 的模型没有可选的余地
    if max < MIN_TOKENS {
        return None;
    }
    let value = preferred(profile, model);
    Some(AutoCompactStateDto {
        scope: "launch",
        unit: "tokens",
        value,
        min: MIN_TOKENS,
        max,
        trigger: value.map(|n| trigger_tokens(&profile.agent, n)),
        key: pref_key(profile, model),
        default_percent: launch_default_percent(profile, model),
        config_path: None,
    })
}

fn set(profile: &Profile, model: Option<&str>, value: Option<i64>, home: &Path) -> Result<(), String> {
    let cur = state(profile, model, home).ok_or("这条连接不支持设置自动压缩阈值")?;
    if value.is_some_and(|n| n < cur.min || n > cur.max) {
        return Err("超出这个模型能设的范围".into());
    }
    let Some(rule) = file_rule(profile) else {
        return crate::settings::set_auto_compact_window(&pref_key(profile, model), value);
    };
    let path = config_root(profile, home).ok_or("无法确定配置目录")?.join(rule.tag);
    // 隔离账号目录里可能是指向主目录的链接：写到真实文件，不把链接冲掉
    let path = std::fs::canonicalize(&path).map(crate::paths::strip_verbatim).unwrap_or(path);
    let before = read_text(&path)?;
    if before.is_none() && value.is_none() {
        return Ok(());
    }
    let next = write_percent(&rule, before.as_deref(), value)?;
    if before.as_deref() == Some(next.as_str()) {
        return Ok(());
    }
    crate::global_config::write_user_edit(home, &profile.agent, rule.tag, &path, &next, |disk| {
        if disk == before.as_ref().map(|t| t.as_bytes()) {
            Ok(())
        } else {
            Err("配置文件刚被改过，请再试一次".into())
        }
    })
    .map(|_| ())
}

fn profile_for(store: &ProfileStore, profile_id: &str, model: Option<&str>) -> Result<Profile, String> {
    store.get_with_model(profile_id, model)
}

/// 这条连接 + 模型的自动压缩阈值；None = 这家没有可设的接口，界面不显示下拉框
#[tauri::command]
pub async fn auto_compact_state(
    store: tauri::State<'_, ProfileStore>,
    profile_id: String,
    model: Option<String>,
) -> Result<Option<AutoCompactStateDto>, String> {
    let model = model.filter(|m| !m.trim().is_empty());
    let profile = profile_for(&store, &profile_id, model.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let home = crate::dirs::home_dir().ok_or("无法确定用户目录")?;
        Ok(state(&profile, model.as_deref(), &home))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 设阈值（value 为空 = 恢复自动），返回设完后的状态
#[tauri::command]
pub async fn auto_compact_set(
    store: tauri::State<'_, ProfileStore>,
    profile_id: String,
    model: Option<String>,
    value: Option<i64>,
) -> Result<Option<AutoCompactStateDto>, String> {
    let model = model.filter(|m| !m.trim().is_empty());
    let profile = profile_for(&store, &profile_id, model.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let home = crate::dirs::home_dir().ok_or("无法确定用户目录")?;
        set(&profile, model.as_deref(), value, &home)?;
        Ok(state(&profile, model.as_deref(), &home))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests;
