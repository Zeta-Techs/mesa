//! Antigravity CLI 会话级 `--settings` 生成与 Antigravity / Cursor 动态思考档位模型族解析。

use super::*;

/// Antigravity CLI 会话级 `--settings` 文件：落 `<config_root>/agy-settings/<uuid>.json`（0700 目录 / 0600 文件）。
/// 不能复用 `external-launch` 的 60 秒自删（会话中途 `/model` 或续聊还要读它；文件内不含任何密钥，只扫 >7 天旧文件）。
/// 走 `storage::config_root()`，使单测与金丝雀的 `TestConfigRoot` 重定向生效，不碰真实配置目录。
pub(super) fn agy_settings_dir() -> Option<std::path::PathBuf> {
    #[cfg(test)]
    {
        if let Some(redirected) = crate::storage::test_config_root() {
            return Some(redirected.join("agy-settings"));
        }
        let thread = format!("{:?}", std::thread::current().id())
            .replace(|c: char| !c.is_ascii_alphanumeric(), "");
        return Some(
            std::env::temp_dir()
                .join(format!("ccode-test-config-{thread}"))
                .join("ccode")
                .join("agy-settings"),
        );
    }
    #[cfg(not(test))]
    Some(crate::storage::config_root()?.join("agy-settings"))
}

pub(super) fn write_agy_session_settings(profile: &Profile, picked: &str) -> Result<String, String> {
    let dir = agy_settings_dir().ok_or("无法确定平台配置目录")?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 Antigravity 会话设置目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("收紧 Antigravity 会话设置目录权限失败: {e}"))?;
    }
    sweep_stale_agy_settings(&dir);
    let body = agy_session_settings_body(
        profile,
        picked,
        agy_user_settings_text(profile).as_deref(),
    )
    .to_string();
    let path = dir.join(format!("{}.json", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|e| format!("创建 Antigravity 会话设置文件失败: {e}"))?;
    use std::io::Write;
    file.write_all(body.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|e| {
            let _ = std::fs::remove_file(&path);
            format!("写入 Antigravity 会话设置文件失败: {e}")
        })?;
    Ok(path.to_string_lossy().into_owned())
}

pub(super) fn sweep_stale_agy_settings(dir: &std::path::Path) {
    let Some(cutoff) =
        std::time::SystemTime::now().checked_sub(std::time::Duration::from_secs(7 * 86_400))
    else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.path().extension().is_some_and(|e| e == "json")
            && entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|mtime| mtime < cutoff)
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

pub(super) fn agy_user_settings_text(profile: &Profile) -> Option<String> {
    #[cfg(test)]
    {
        let _ = profile;
        return tests::TEST_AGY_SETTINGS.with(|k| k.borrow().clone());
    }
    #[cfg(not(test))]
    {
        let home = profile
            .extra_env
            .get("HOME")
            .filter(|d| !d.trim().is_empty())
            .map(PathBuf::from)
            .or_else(crate::dirs::home_dir)?;
        std::fs::read_to_string(home.join(".gemini/antigravity-cli/settings.json")).ok()
    }
}

/// Antigravity CLI 内置模型族匹配结果（动态读 `agy-display.json` 优先，静态表离线兜底）。
/// - `levels` 为空表示该内置模型无 `--effort` 切档（如 `gemini-pro-orchestrator-neon`）；
/// - `suffix_effort` 为调用方传入的别名尾部自带的档位（如 `gemini-4-neon-xhigh` → `Some("xhigh")`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgyFamilyMatch {
    pub base: String,
    pub display: String,
    pub levels: Vec<&'static str>,
    pub suffix_effort: Option<&'static str>,
}

/// 离线兜底表：仅在 `agy-display.json` 缓存不存在/未覆盖该模型时使用。
/// 运行时优先动态解析本机 `agy models` 缓存（`agy-display.json`），新版本 CLI 新增模型无需改代码即可识别。
/// - `gemini-3.1-pro` 在 API 模式下线上会被改写为 `gemini-3.1-pro-preview`，故被反向排除，API 连接仍走 `mesa/` 保原名。
pub(super) const AGY_BUILTIN_GEMINI_FAMILIES: &[(&str, &str, &[&str])] = &[
    ("gemini-4-neon", "Gemini 4 Neon", &["low", "medium", "high", "xhigh"]),
    ("gemini-4-carbon", "Gemini 4 Carbon", &["low", "medium", "high"]),
    ("gemini-4-hydrogen", "Gemini 4 Hydrogen", &["low", "medium", "high", "xhigh"]),
    ("gemini-4-argon", "Gemini 4 Argon", &["low", "medium", "high"]),
    ("gemini-pro-orchestrator-neon", "Orchestrator (Neon)", &[]),
    ("gemini-pro-orchestrator-g1-pro", "Orchestrator (Argon)", &[]),
    ("gemini-3.8-flash", "Gemini 3.8 Flash", &["low", "medium", "high"]),
    ("gemini-3.7-flash", "Gemini 3.7 Flash", &["low", "medium", "high"]),
    ("gemini-3.6-flash", "Gemini 3.6 Flash", &["low", "medium", "high"]),
    ("gemini-3.5-flash", "Gemini 3.5 Flash", &["low", "medium", "high"]),
];

pub(super) const AGY_ALL_EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// API 模式下会被 `agy` CLI 改写线上请求路径的内置 Gemini 型号（反向排除表）：
/// 这些型号在 API / 中转连接里必须继续包成 `mesa/<id>`，保证中转收到原样模型名。
pub(super) fn agy_api_passthrough_excluded(base: &str) -> bool {
    base.eq_ignore_ascii_case("gemini-3.1-pro")
}

#[derive(Debug, Clone)]
pub(super) struct AgyDiscoveredFamily {
    pub(super) base: String,
    pub(super) display: String,
    pub(super) levels: Vec<&'static str>,
}

pub(super) fn split_agy_effort_slug(slug: &str) -> Option<(&str, &'static str)> {
    let trimmed = slug.trim();
    for &lv in AGY_ALL_EFFORT_LEVELS {
        if trimmed.len() > lv.len() + 1
            && trimmed.as_bytes()[trimmed.len() - lv.len() - 1] == b'-'
            && trimmed[trimmed.len() - lv.len()..].eq_ignore_ascii_case(lv)
        {
            return Some((&trimmed[..trimmed.len() - lv.len() - 1], lv));
        }
    }
    None
}

pub(super) fn strip_display_effort_suffix(display: &str, eff: &str) -> String {
    let cap = agy_effort_display_cap(eff);
    let suffix = format!(" ({cap})");
    if display.len() > suffix.len()
        && display[display.len() - suffix.len()..].eq_ignore_ascii_case(&suffix)
    {
        return display[..display.len() - suffix.len()].trim_end().to_string();
    }
    display.trim().to_string()
}

/// 从 `agy models` 缓存映射（`slug -> Display Name`）动态归纳出本机这版 `agy` 的所有内置模型家族：
/// - 同基名下出现 ≥2 个 effort 后缀变体（如 `gemini-4-krypton-{low,medium,high,xhigh}`）合并为一个可切档家族；
/// - 单一变体或无 effort 后缀（如 `gpt-oss-120b-medium`、`gemini-pro-orchestrator-neon`）保留为无切档内置模型（`levels = []`），
///   防止对单档固定模型误传 `--effort` 报 `rc=1`。
pub(super) fn agy_families_from_display_map(
    map: &std::collections::BTreeMap<String, String>,
) -> Vec<AgyDiscoveredFamily> {
    struct Acc {
        base: String,
        display: String,
        entries: Vec<(String, String, &'static str)>,
    }
    let mut grouped: std::collections::BTreeMap<String, Acc> = std::collections::BTreeMap::new();
    let mut plain: Vec<AgyDiscoveredFamily> = Vec::new();
    for (slug, display) in map {
        let slug_t = slug.trim();
        let disp_t = display.trim();
        if slug_t.is_empty() || slug_t.starts_with("mesa/") {
            continue;
        }
        if let Some((base, eff)) = split_agy_effort_slug(slug_t) {
            let cap = agy_effort_display_cap(eff);
            let expected_suffix = format!(" ({cap})");
            if disp_t.len() > expected_suffix.len()
                && disp_t[disp_t.len() - expected_suffix.len()..].eq_ignore_ascii_case(&expected_suffix)
            {
                let key = base.to_ascii_lowercase();
                let entry = grouped.entry(key).or_insert_with(|| Acc {
                    base: base.to_string(),
                    display: strip_display_effort_suffix(disp_t, eff),
                    entries: Vec::new(),
                });
                entry.entries.push((slug_t.to_string(), disp_t.to_string(), eff));
                continue;
            }
        }
        plain.push(AgyDiscoveredFamily {
            base: slug_t.to_string(),
            display: if disp_t.is_empty() { slug_t.to_string() } else { disp_t.to_string() },
            levels: Vec::new(),
        });
    }
    let mut out = Vec::new();
    for (_, acc) in grouped {
        let mut levels: Vec<&'static str> = Vec::new();
        for &lv in AGY_ALL_EFFORT_LEVELS {
            if acc.entries.iter().any(|(_, _, e)| *e == lv) {
                levels.push(lv);
            }
        }
        if levels.len() >= 2 {
            out.push(AgyDiscoveredFamily {
                base: acc.base,
                display: acc.display,
                levels,
            });
        } else {
            for (slug, disp, _) in acc.entries {
                out.push(AgyDiscoveredFamily {
                    base: slug,
                    display: disp,
                    levels: Vec::new(),
                });
            }
        }
    }
    out.extend(plain);
    out
}

pub(super) fn match_agy_family_slug_dyn(
    model: &str,
    base: &str,
    levels: &[&'static str],
) -> Option<Option<&'static str>> {
    let trimmed = model.trim();
    if trimmed.eq_ignore_ascii_case(base) {
        return Some(None);
    }
    for &lv in levels {
        if trimmed.len() == base.len() + 1 + lv.len()
            && trimmed[..base.len()].eq_ignore_ascii_case(base)
            && trimmed.as_bytes()[base.len()] == b'-'
            && trimmed[base.len() + 1..].eq_ignore_ascii_case(lv)
        {
            return Some(Some(lv));
        }
    }
    None
}

#[cfg(not(test))]
pub(super) fn cached_agy_display_map() -> std::collections::BTreeMap<String, String> {
    use std::sync::{Mutex, OnceLock};
    use std::time::SystemTime;
    struct CacheState {
        sig: Option<(SystemTime, u64)>,
        map: std::collections::BTreeMap<String, String>,
    }
    static CACHE: OnceLock<Mutex<CacheState>> = OnceLock::new();
    let Some(path) = agy_display_cache_path() else {
        return std::collections::BTreeMap::new();
    };
    let sig = std::fs::metadata(&path)
        .ok()
        .and_then(|m| Some((m.modified().ok()?, m.len())));
    let lock = CACHE.get_or_init(|| {
        Mutex::new(CacheState {
            sig: None,
            map: std::collections::BTreeMap::new(),
        })
    });
    if let Ok(mut guard) = lock.lock() {
        if guard.sig == sig && sig.is_some() {
            return guard.map.clone();
        }
        let fresh = read_agy_display_cache();
        guard.sig = sig;
        guard.map = fresh.clone();
        return fresh;
    }
    read_agy_display_cache()
}

#[cfg(test)]
pub(super) fn cached_agy_display_map() -> std::collections::BTreeMap<String, String> {
    std::collections::BTreeMap::new()
}

/// 启动遇到缓存与兜底表都未命中的候选模型时（如刚升级 `agy` 出现的新型号），
/// 按需刷新一次 `agy models` 缓存（带 60 秒冷却，避免离线或无 `agy` 时反复拉起子进程）。
#[cfg(not(test))]
pub(super) fn refresh_agy_display_cache_if_needed(model: &str) {
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    let trimmed = model.trim();
    if trimmed.is_empty() || trimmed.starts_with("mesa/") {
        return;
    }
    let map = cached_agy_display_map();
    if agy_builtin_gemini_family_with_map(trimmed, &map).is_some()
        || agy_official_effort_family_with_map(trimmed, &map).is_some()
    {
        return;
    }
    static LAST_PROBE: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    let lock = LAST_PROBE.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = lock.lock() {
        if guard.is_some_and(|t| t.elapsed() < Duration::from_secs(60)) {
            return;
        }
        *guard = Some(Instant::now());
    }
    if let Some(path) = resolve_binary("agy") {
        if let Some(pairs) = agy_models_output(&path, Duration::from_secs(8))
            .map(|t| parse_agy_model_pairs(&t))
            .filter(|p| !p.is_empty())
        {
            write_agy_display_cache(&pairs);
        }
    }
}

#[cfg(test)]
pub(super) fn refresh_agy_display_cache_if_needed(_model: &str) {}

pub(crate) fn agy_builtin_gemini_family_with_map(
    model: &str,
    map: &std::collections::BTreeMap<String, String>,
) -> Option<AgyFamilyMatch> {
    let trimmed = model.trim();
    if trimmed.is_empty() || trimmed.starts_with("mesa/") {
        return None;
    }
    // 1) 优先从本机 `agy models` 缓存动态匹配任意 `gemini-*` 内置家族（反向排除会改写线路径的型号）
    for fam in agy_families_from_display_map(map) {
        if !fam.base.to_ascii_lowercase().starts_with("gemini-")
            || agy_api_passthrough_excluded(&fam.base)
        {
            continue;
        }
        if let Some(suf) = match_agy_family_slug_dyn(trimmed, &fam.base, &fam.levels) {
            return Some(AgyFamilyMatch {
                base: fam.base,
                display: fam.display,
                levels: fam.levels,
                suffix_effort: suf,
            });
        }
    }
    // 2) 离线或尚未探测缓存时回落静态兜底表
    for &(base, display, levels) in AGY_BUILTIN_GEMINI_FAMILIES {
        if let Some(suf) = match_agy_family_slug_dyn(trimmed, base, levels) {
            return Some(AgyFamilyMatch {
                base: base.to_string(),
                display: display.to_string(),
                levels: levels.to_vec(),
                suffix_effort: suf,
            });
        }
    }
    None
}

pub(crate) fn agy_builtin_gemini_family(model: &str) -> Option<AgyFamilyMatch> {
    let map = cached_agy_display_map();
    agy_builtin_gemini_family_with_map(model, &map)
}

pub(crate) fn agy_official_effort_family_with_map(
    model: &str,
    map: &std::collections::BTreeMap<String, String>,
) -> Option<AgyFamilyMatch> {
    let trimmed = model.trim();
    if trimmed.is_empty() || trimmed.starts_with("mesa/") {
        return None;
    }
    // 1) 优先从本机 `agy models` 缓存动态匹配所有具备 ≥2 个 effort 档位的官方内置家族（含 Gemini 与 Claude）
    for fam in agy_families_from_display_map(map) {
        if fam.levels.is_empty() {
            continue;
        }
        if let Some(suf) = match_agy_family_slug_dyn(trimmed, &fam.base, &fam.levels) {
            return Some(AgyFamilyMatch {
                base: fam.base,
                display: fam.display,
                levels: fam.levels,
                suffix_effort: suf,
            });
        }
    }
    // 2) 缓存里明确列出但无切档（如 `gemini-pro-orchestrator-neon`、`gpt-oss-120b-medium`）直接判不支持 effort
    if map.keys().any(|k| k.eq_ignore_ascii_case(trimmed)) {
        return None;
    }
    // 3) 静态兜底表
    for &(base, display, levels) in AGY_BUILTIN_GEMINI_FAMILIES {
        if levels.is_empty() {
            continue;
        }
        if let Some(suf) = match_agy_family_slug_dyn(trimmed, base, levels) {
            return Some(AgyFamilyMatch {
                base: base.to_string(),
                display: display.to_string(),
                levels: levels.to_vec(),
                suffix_effort: suf,
            });
        }
    }
    if let Some(suf) = match_agy_family_slug_dyn(trimmed, "gemini-3.1-pro", &["low", "high"]) {
        return Some(AgyFamilyMatch {
            base: "gemini-3.1-pro".to_string(),
            display: "Gemini 3.1 Pro".to_string(),
            levels: vec!["low", "high"],
            suffix_effort: suf,
        });
    }
    for (base, display) in [
        ("claude-opus-5-5", "Claude Opus 5.5"),
        ("claude-sonnet-5-5", "Claude Sonnet 5.5"),
    ] {
        let fallback_levels = &["low", "medium", "high", "max"];
        if let Some(suf) = match_agy_family_slug_dyn(trimmed, base, fallback_levels) {
            return Some(AgyFamilyMatch {
                base: base.to_string(),
                display: display.to_string(),
                levels: fallback_levels.to_vec(),
                suffix_effort: suf,
            });
        }
    }
    None
}

pub(crate) fn agy_official_effort_family(model: &str) -> Option<AgyFamilyMatch> {
    let map = cached_agy_display_map();
    agy_official_effort_family_with_map(model, &map)
}

pub(super) fn agy_effort_display_cap(eff: &str) -> &'static str {
    match eff {
        "low" => "Low",
        "high" => "High",
        "xhigh" => "XHigh",
        "max" => "Max",
        _ => "Medium",
    }
}

pub(super) fn agy_has_effort_suffix(id: &str) -> bool {
    let lower = id.trim().to_ascii_lowercase();
    ["-low", "-medium", "-high", "-xhigh", "-max", "-minimal", "-none"]
        .iter()
        .any(|suf| lower.ends_with(suf))
}

pub(super) const CURSOR_EFFORT_ORDER: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CursorEffortFamily {
    pub levels: Vec<&'static str>,
    pub slug_by_level: Vec<(&'static str, String)>,
}

/// 拆分 Cursor 模型 slug：支持 `<base>-<effort>`、`<base>-<effort>-fast`、`<base>-<effort>-thinking`
/// 以及不带档位后缀的默认成员（如 `gpt-5.3-codex` / `gpt-5.3-codex-fast`）。
pub(super) fn parse_cursor_slug_parts(slug: &str) -> (String, Option<&'static str>, &'static str) {
    let trimmed = slug.trim();
    let lower = trimmed.to_ascii_lowercase();
    let (core, tail) = if let Some(c) = lower.strip_suffix("-fast") {
        (c, "-fast")
    } else if let Some(c) = lower.strip_suffix("-thinking") {
        (c, "-thinking")
    } else {
        (lower.as_str(), "")
    };
    for &eff in CURSOR_EFFORT_ORDER {
        let suf = format!("-{eff}");
        if let Some(base) = core.strip_suffix(&suf) {
            if !base.is_empty() {
                return (base.to_string(), Some(eff), tail);
            }
        }
    }
    (core.to_string(), None, tail)
}

/// 按 Cursor 模型目录（`official-models/cursor.json` + 连接模型表）解析所选模型所属的思考档家族。
/// - 至少有 2 个真实档位变体才返回 Some（如 `claude-opus-5-5-*`、`gpt-5.3-codex*`、`grok-4.7-*`、`gemini-4-neon-*`）；
/// - 无分档模型（如 `auto`、`composer-2.5`、`gemini-3.5-flash`、`gpt-5-mini`）返回 None；
/// - 带 `[...]` 参数化语法的模型（如 `claude-opus-4-8[context=1m,effort=high]`）返回通用五档供原地改写 `effort=...`。
pub(crate) fn cursor_effort_family_with_models(
    model: &str,
    catalog: &[String],
) -> Option<CursorEffortFamily> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains('[') && trimmed.ends_with(']') {
        let levels = vec!["low", "medium", "high", "xhigh", "max"];
        let slug_by_level = levels
            .iter()
            .map(|&lv| (lv, rewrite_cursor_bracket_effort(trimmed, lv)))
            .collect();
        return Some(CursorEffortFamily { levels, slug_by_level });
    }
    let (target_base, _target_eff, target_tail) = parse_cursor_slug_parts(trimmed);
    let mut found: Vec<(&'static str, String)> = Vec::new();
    let mut bare_slug: Option<String> = None;
    for item in catalog {
        let s = item.trim();
        if s.is_empty() || s.contains('[') {
            continue;
        }
        let (base, eff, tail) = parse_cursor_slug_parts(s);
        if base != target_base || tail != target_tail {
            continue;
        }
        match eff {
            Some(lv) => {
                if !found.iter().any(|(k, _)| *k == lv) {
                    found.push((lv, s.to_string()));
                }
            }
            None => {
                if bare_slug.is_none() {
                    bare_slug = Some(s.to_string());
                }
            }
        }
    }
    // 类似 gpt-5.3-codex / gpt-5.2：目录有 -low / 裸名 / -high / -xhigh，裸名即默认中档
    if let Some(bare) = bare_slug {
        if !found.is_empty() && !found.iter().any(|(k, _)| *k == "medium") {
            found.push(("medium", bare));
        }
    }
    if found.len() < 2 {
        return None;
    }
    let mut levels = Vec::new();
    let mut slug_by_level = Vec::new();
    for &lv in CURSOR_EFFORT_ORDER {
        if let Some((_, slug)) = found.iter().find(|(k, _)| *k == lv) {
            levels.push(lv);
            slug_by_level.push((lv, slug.clone()));
        }
    }
    (levels.len() >= 2).then_some(CursorEffortFamily { levels, slug_by_level })
}

pub(super) fn rewrite_cursor_bracket_effort(model: &str, effort: &str) -> String {
    let Some((head, rest)) = model.split_once('[') else {
        return model.to_string();
    };
    let inner = rest.trim_end_matches(']');
    let mut parts: Vec<String> = Vec::new();
    let mut replaced = false;
    for part in inner.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if part.to_ascii_lowercase().starts_with("effort=") {
            parts.push(format!("effort={effort}"));
            replaced = true;
        } else {
            parts.push(part.to_string());
        }
    }
    if !replaced {
        parts.push(format!("effort={effort}"));
    }
    format!("{head}[{}]", parts.join(","))
}
