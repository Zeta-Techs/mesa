//! 订阅余量卡的官方账号行（2026-10-31 起；2026-12-01 按「官方订阅令牌红线」改为只经官方 CLI，safety.md）。
//! Mesa 不读、不存、不刷新各家官方订阅令牌，也不拿令牌直连厂商接口；登录、套餐、额度都问官方 CLI 自己报的（official_cli.rs）：
//! - Claude Code：`claude auth status --json` 认登录与套餐（本地读），`claude -p /usage` 的文字里取「本次会话 / 本周（全部模型）」
//!   用量与重置时间（CLI 按本机时区写成 `Dec 1 at 2pm (Asia/Taipei)`，与今年同年时省年份）；文字认不出就如实写「没报」。
//! - Codex：`codex app-server` 的 `account/read`（邮箱、套餐）+ `account/rateLimits/read`（主 / 副两窗按窗长归 5 小时 / 周 / 月；
//!   重置卡明细；`ordinaryUsageAllowed` = 此刻是否被卡住）。用卡走 `account/rateLimitResetCredit/consume`，只经显式命令 + 前端确认。
//!   登录在不在只看 `auth.json` 有没有 `tokens` 段（不读令牌值）；被 cc-switch 暂存走的登录 CLI 读不到，就不出行。
//! - Antigravity CLI：`agy --print /usage --output-format json`（0 token、不建会话），只解析自家 Gemini 额度桶（2026-11-15 用户拍板）。
//! - Grok Build / Kimi Code：没有实测可用的非交互官方额度命令，登录了也只出一行「暂不提供」并给官网链接（只看登录记录在不在）。
//! 后台自动查（用量页每 2 分钟）只在设置里配了出网代理时拉 CLI；没配时出一行说明，用户点 ⟳ 才查一次（`official_cli::outbound_for`）。
//! 与网关行共用 `subscription_quota` 的 DTO、2 分钟缓存与失败回落。

use crate::subscription_quota::{
    cache_get, now_ms, settle_fresh, PlanQuotaDto, PlanQuotaWindowDto, PlanResetCardsDto,
    WINDOW_FIVE_HOUR, WINDOW_MONTHLY, WINDOW_WEEKLY,
};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

const AGY_USAGE_TIMEOUT: Duration = Duration::from_secs(15);

const CLAUDE_ROW_ID: &str = "official:claude-code";
const CLAUDE_ROW_PREFIX: &str = "official:claude-code:";
pub(crate) const CODEX_ROW_ID: &str = "official:codex";
pub(crate) const CODEX_ROW_PREFIX: &str = "official:codex:";
pub(crate) const AGY_ROW_ID: &str = "official:agy";
const GROK_ROW_ID: &str = "official:grok";
const GROK_ROW_PREFIX: &str = "official:grok:";
const KIMI_ROW_ID: &str = "official:kimi";
const KIMI_ROW_PREFIX: &str = "official:kimi:";
const CLAUDE_CONSOLE_URL: &str = "https://claude.ai/settings/usage";
const CODEX_CONSOLE_URL: &str = "https://chatgpt.com/codex/settings/usage";
const AGY_CONSOLE_URL: &str = "https://antigravity.google";
const GROK_CONSOLE_URL: &str = "https://grok.com";
const KIMI_CN_CONSOLE_URL: &str = "https://www.kimi.com/code/console";
const KIMI_GLOBAL_CONSOLE_URL: &str = "https://www.kimi.ai/code/console";
const ROW_NAME: &str = "官方账号";

const NO_PROXY_NOTE: &str = "在设置里配好出网代理后自动显示官方余量；也可以点 ⟳ 手动查一次";
const GROK_NOTE: &str = "Grok Build 暂不提供可供 Mesa 读取的官方额度（Mesa 不读登录令牌、不调网页接口），点「去控制台」到官网查看";
const KIMI_NOTE: &str = "Kimi Code 暂不提供可供 Mesa 读取的官方额度（Mesa 不读登录令牌、不调网页接口），点「去控制台」查看；也可以在 Kimi Code 里用 /usage";

/// 未检测到 agy 官方登录时的负缓存截止毫秒（2 分钟，force 强刷时跳过），免得只用 API Key 的用户每次进页都拉起一次 agy
static AGY_ABSENT_UNTIL: AtomicI64 = AtomicI64::new(0);

// ===== 通用 =====

fn window_dto(window: &str, used_percent: f64, resets_at: Option<i64>) -> PlanQuotaWindowDto {
    PlanQuotaWindowDto {
        window: window.into(),
        used_percent: used_percent.max(0.0),
        resets_at,
        used: None,
        total: None,
    }
}

fn iso_ms(v: Option<&serde_json::Value>) -> Option<i64> {
    let s = v?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn blank_row(id: &str, provider: &str, plan: Option<String>, console: &str) -> PlanQuotaDto {
    PlanQuotaDto {
        gateway_id: id.into(),
        gateway_name: ROW_NAME.into(),
        provider: provider.into(),
        plan_level: plan,
        ok: false,
        error: None,
        windows: Vec::new(),
        reset_cards_supported: false,
        reset_cards: PlanResetCardsDto::default(),
        queried_at: now_ms(),
        from_cache: false,
        console_url: console.into(),
        binding_id: None,
        account_hint: None,
        note: None,
    }
}

fn blank_official_row(
    id: &str,
    name: &str,
    provider: &str,
    plan: Option<String>,
    console: &str,
    binding_id: Option<String>,
    account_hint: Option<String>,
) -> PlanQuotaDto {
    let mut dto = blank_row(id, provider, plan, console);
    if !name.trim().is_empty() {
        dto.gateway_name = name.trim().to_string();
    }
    dto.binding_id = binding_id;
    dto.account_hint = account_hint;
    dto
}

// ===== Claude Code =====

/// pro → Pro；max + `…_20x` → Max 20x（档位只在以「数字x」结尾时追加）
pub(crate) fn claude_plan_label(sub: Option<&str>, tier: Option<&str>) -> Option<String> {
    let sub = sub.map(str::trim).filter(|s| !s.is_empty())?;
    let mut label = capitalize(sub);
    if let Some(t) = tier.and_then(|t| t.rsplit('_').next()) {
        let digits = t.strip_suffix('x').unwrap_or("");
        if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
            label.push(' ');
            label.push_str(t);
        }
    }
    Some(label)
}

/// `claude -p /usage` 的文字 → 5 小时（Current session）/ 本周（Current week (all models)）两窗；
/// Max / Team 的「Sonnet only」与按模型的周窗不上卡（同旧口径）。认不出的行跳过
fn parse_claude_usage_text<Tz: chrono::TimeZone>(text: &str, now: &chrono::DateTime<Tz>) -> Vec<PlanQuotaWindowDto> {
    let mut out: Vec<PlanQuotaWindowDto> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let (window, rest) = if let Some(r) = line.strip_prefix("Current session:") {
            (WINDOW_FIVE_HOUR, r)
        } else if let Some(r) = line.strip_prefix("Current week (all models):") {
            (WINDOW_WEEKLY, r)
        } else {
            continue;
        };
        if out.iter().any(|w| w.window == window) {
            continue;
        }
        let rest = rest.trim();
        let Some(end) = rest.find("% used") else { continue };
        let Ok(pct) = rest[..end].trim().parse::<f64>() else { continue };
        let resets_at = rest.split_once("resets ").and_then(|(_, r)| parse_claude_reset(r, now));
        out.push(window_dto(window, pct, resets_at));
    }
    out
}

fn detect_local_iana_tz() -> Option<String> {
    if let Some(t) = std::env::var("TZ").ok().map(|s| s.trim().trim_start_matches(':').to_string()).filter(|s| !s.is_empty()) {
        return Some(t);
    }
    #[cfg(unix)]
    if let Ok(link) = std::fs::read_link("/etc/localtime") {
        if let Some((_, z)) = link.to_string_lossy().split_once("zoneinfo/") {
            if !z.trim().is_empty() { return Some(z.trim().to_string()); }
        }
    }
    None
}

fn fixed_tz_offset_secs(label: &str) -> Option<i32> {
    let low = label.trim().to_ascii_lowercase();
    match low.as_str() {
        "utc" | "gmt" | "etc/utc" | "etc/gmt" | "z" => return Some(0),
        "asia/taipei" | "asia/shanghai" | "asia/chongqing" | "asia/hong_kong" | "asia/macau"
        | "asia/singapore" | "asia/kuala_lumpur" | "asia/manila" | "asia/makassar"
        | "australia/perth" | "prc" | "roc" => return Some(8 * 3600),
        "asia/tokyo" | "asia/seoul" | "asia/jayapura" => return Some(9 * 3600),
        "asia/bangkok" | "asia/ho_chi_minh" | "asia/saigon" | "asia/jakarta" => return Some(7 * 3600),
        "asia/kolkata" | "asia/calcutta" => return Some(5 * 3600 + 1800),
        "asia/dubai" => return Some(4 * 3600),
        "europe/moscow" | "asia/riyadh" => return Some(3 * 3600),
        _ => {}
    }
    let (rest, invert) = low.strip_prefix("etc/gmt").map(|r| (r, true))
        .or_else(|| low.strip_prefix("utc").or_else(|| low.strip_prefix("gmt")).map(|r| (r, false)))?;
    let (sign, digits) = rest.strip_prefix('+').map(|d| (1i32, d)).or_else(|| rest.strip_prefix('-').map(|d| (-1i32, d)))?;
    let (h, m) = match digits.split_once(':') {
        Some((hs, ms)) => (hs.parse::<i32>().ok()?, ms.parse::<i32>().ok()?),
        None => (digits.parse::<i32>().ok()?, 0),
    };
    ((0..=14).contains(&h) && (0..=59).contains(&m)).then_some((if invert { -sign } else { sign }) * (h * 3600 + m * 60))
}

fn parenthesized_tz_matches_local(label: &str, now_offset_secs: i32, local_iana_hint: Option<&str>) -> bool {
    let trimmed = label.trim();
    !trimmed.is_empty()
        && (local_iana_hint.is_some_and(|h| h.trim().eq_ignore_ascii_case(trimmed))
            || fixed_tz_offset_secs(trimmed).is_some_and(|off| off == now_offset_secs))
}

/// Claude Code 写的重置时刻（`Dec 1 at 2pm (Asia/Taipei)`、`Dec 7 at 5:30am`、跨年时 `Jan 2, 2027 at 9am`；
/// 旧版 ICU 用逗号代替 at）→ 毫秒。括号内时区与本机不符或无法确认时直接返回 None（绝不臆测本机时区）。
fn parse_claude_reset<Tz: chrono::TimeZone>(text: &str, now: &chrono::DateTime<Tz>) -> Option<i64> {
    parse_claude_reset_with_tz(text, now, detect_local_iana_tz().as_deref())
}

fn parse_claude_reset_with_tz<Tz: chrono::TimeZone>(
    text: &str,
    now: &chrono::DateTime<Tz>,
    local_iana_hint: Option<&str>,
) -> Option<i64> {
    use chrono::{Datelike, Offset};
    let s = if let Some((head, tail)) = text.split_once(" (") {
        let tz_label = tail.split_once(')')?.0.trim();
        let now_off = now.offset().fix().local_minus_utc();
        if !parenthesized_tz_matches_local(tz_label, now_off, local_iana_hint) {
            return None;
        }
        head.trim()
    } else {
        text.trim()
    };
    let (date_part, time_part) = s.split_once(" at ").or_else(|| s.rsplit_once(", "))?;
    let mut it = date_part.split([' ', ',']).filter(|t| !t.is_empty());
    let month = match it.next()?.to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let day: u32 = it.next()?.parse().ok()?;
    let year: i32 = match it.next() {
        Some(y) => y.parse().ok()?,
        None => now.year(),
    };
    let t = time_part.trim().to_ascii_lowercase();
    let (clock, pm) = if let Some(c) = t.strip_suffix("pm") {
        (c.trim(), true)
    } else if let Some(c) = t.strip_suffix("am") {
        (c.trim(), false)
    } else {
        return None;
    };
    let (h, m) = match clock.split_once(':') {
        Some((h, m)) => (h.parse::<u32>().ok()?, m.parse::<u32>().ok()?),
        None => (clock.parse::<u32>().ok()?, 0),
    };
    if !(1..=12).contains(&h) || m > 59 {
        return None;
    }
    let hour = match (h, pm) {
        (12, false) => 0,
        (12, true) => 12,
        (h, false) => h,
        (h, true) => h + 12,
    };
    let naive = chrono::NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hour, m, 0)?;
    now.timezone().from_local_datetime(&naive).earliest().map(|d| d.timestamp_millis())
}

/// 一行 Claude 官方账号（`config_dir == None` = 默认目录）：没用 Claude 订阅登录就不出行
async fn query_claude_row(
    row_id: String,
    name: String,
    binding_id: Option<String>,
    preset_hint: Option<String>,
    config_dir: Option<PathBuf>,
    force: bool,
) -> Option<PlanQuotaDto> {
    let dir = config_dir.clone();
    let auth = tauri::async_runtime::spawn_blocking(move || crate::official_cli::claude_auth_status(dir.as_deref()))
        .await
        .ok()
        .flatten()?;
    if !auth.logged_in || !auth.subscription {
        return None;
    }
    let plan = claude_plan_label(auth.subscription_type.as_deref(), auth.plan_tier.as_deref());
    let mut dto = blank_official_row(
        &row_id,
        &name,
        "claude",
        plan,
        CLAUDE_CONSOLE_URL,
        binding_id,
        preset_hint.or(auth.email),
    );
    let Some(outbound) = crate::official_cli::outbound_for(force) else {
        dto.note = Some(NO_PROXY_NOTE.into());
        return Some(dto);
    };
    let res = tauri::async_runtime::spawn_blocking(move || crate::official_cli::claude_usage(config_dir.as_deref(), &outbound))
        .await
        .unwrap_or_else(|_| Err("查询被中断，稍后再刷新".into()));
    match res {
        Ok(text) => {
            let windows = parse_claude_usage_text(&text, &chrono::Local::now());
            if windows.is_empty() {
                dto.error = Some("Claude Code 这次没报 5 小时 / 本周额度，稍后再刷新".into());
            } else {
                dto.ok = true;
                dto.windows = windows;
            }
        }
        Err(e) => dto.error = Some(e),
    }
    Some(dto)
}

// ===== Codex =====

/// `~/.codex/auth.json` 的认证形态（不保留任何令牌或密钥原文，只按结构分类）。
/// 判据以真机 `codex 0.173` 隔离 `CODEX_HOME` 实测为准。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CodexAuthKind {
    /// ChatGPT OAuth 登录生效（有非空 `tokens` 对象，且未被 `OPENAI_API_KEY` / `auth_mode="apikey"` 盖成 API 账户）
    ChatGpt,
    /// 纯 API Key 模式（无 `tokens` 对象，存在非空 `OPENAI_API_KEY` 或 `auth_mode == "apikey"`）
    ApiKeyOnly,
    /// 混合态（同时含 `tokens` 对象与非空 `OPENAI_API_KEY` 且 `auth_mode != "chatgpt"`，或 `auth_mode == "apikey"`）：
    /// 实测 Codex 会优先走 API 账户；含官方 OAuth 令牌，Mesa 不代为改写也不进备份
    MixedApiKeyPrecedence,
    /// 其它合法 JSON（如空对象或仅 `OPENAI_API_KEY: null`，不含有效登录）
    Other,
}

fn de_has_non_empty_str<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    struct V;
    impl<'de> serde::de::Visitor<'de> for V {
        type Value = bool;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("string or null")
        }
        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<bool, E> {
            Ok(!v.trim().is_empty())
        }
        fn visit_unit<E: serde::de::Error>(self) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_none<E: serde::de::Error>(self) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_some<D2: serde::Deserializer<'de>>(self, d: D2) -> Result<bool, D2::Error> {
            d.deserialize_any(self)
        }
        fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<bool, A::Error> {
            while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
            Ok(false)
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
            while map
                .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                .is_some()
            {}
            Ok(false)
        }
    }
    d.deserialize_any(V)
}

fn de_has_non_empty_map<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    struct V;
    impl<'de> serde::de::Visitor<'de> for V {
        type Value = bool;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("object or null")
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
            let mut has_any = false;
            while map
                .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                .is_some()
            {
                has_any = true;
            }
            Ok(has_any)
        }
        fn visit_unit<E: serde::de::Error>(self) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_none<E: serde::de::Error>(self) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_some<D2: serde::Deserializer<'de>>(self, d: D2) -> Result<bool, D2::Error> {
            d.deserialize_any(self)
        }
        fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<bool, A::Error> {
            while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
            Ok(false)
        }
    }
    d.deserialize_any(V)
}

/// 分类 `~/.codex/auth.json` 文本；非法 JSON 返回 `None`。全程不把密钥或 OAuth 令牌值留进内存。
pub(crate) fn classify_codex_auth_json(text: &str) -> Option<CodexAuthKind> {
    #[derive(serde::Deserialize)]
    struct AuthShape {
        #[serde(default)]
        auth_mode: Option<String>,
        #[serde(default, rename = "OPENAI_API_KEY", deserialize_with = "de_has_non_empty_str")]
        has_api_key: bool,
        #[serde(default, rename = "tokens", deserialize_with = "de_has_non_empty_map")]
        has_tokens: bool,
    }
    let shape: AuthShape = serde_json::from_str(crate::mcp::strip_bom(text)).ok()?;
    let mode = shape
        .auth_mode
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase());
    let kind = if shape.has_tokens {
        if mode.as_deref() == Some("apikey") || (shape.has_api_key && mode.as_deref() != Some("chatgpt")) {
            CodexAuthKind::MixedApiKeyPrecedence
        } else {
            CodexAuthKind::ChatGpt
        }
    } else if shape.has_api_key || mode.as_deref() == Some("apikey") {
        CodexAuthKind::ApiKeyOnly
    } else {
        CodexAuthKind::Other
    };
    Some(kind)
}

/// 读取 `<codex_home>/auth.json` 的认证形态；文件不存在或解析失败返回 `None`
pub(crate) fn classify_codex_auth_file(codex_home: &Path) -> Option<CodexAuthKind> {
    std::fs::read_to_string(codex_home.join("auth.json"))
        .ok()
        .and_then(|t| classify_codex_auth_json(&t))
}

/// `<codex_home>/config.toml` 顶层 `cli_auth_credentials_store` 是 `keyring` / `auto`：登录凭据进系统钥匙串、
/// 不落 `auth.json`（2026-12-04 macOS codex 0.174 实测：钥匙串 service `Codex Auth`、account
/// `cli|<CODEX_HOME 真实路径 sha256 前 16 位>`；`auto` 在有钥匙串的平台同样走钥匙串）。只看这个键，不碰钥匙串
pub(crate) fn codex_keyring_store(codex_home: &Path) -> bool {
    std::fs::read_to_string(codex_home.join("config.toml"))
        .ok()
        .and_then(|t| crate::mcp::strip_bom(&t).parse::<toml::Table>().ok())
        .and_then(|t| t.get("cli_auth_credentials_store")?.as_str().map(|s| s.trim().to_ascii_lowercase()))
        .is_some_and(|s| s == "keyring" || s == "auto")
}

/// 解析 `codex login status` 的标准输出（未登录时 stdout 为空、`Not logged in` 只进 stderr，exit 1）。
/// 0.174 实测：ChatGPT 登录 `Logged in using ChatGPT`；API Key `API key configured - sk-…`（掩码，本函数不留原文）；
/// 其余 `Logged in using …`（访问令牌、Bedrock、工作负载身份等）不是 ChatGPT 订阅，归 `Other`
pub(crate) fn parse_codex_login_status(stdout: &str) -> Option<CodexAuthKind> {
    let line = stdout.lines().map(str::trim).find(|l| !l.is_empty())?;
    if line.starts_with("Not logged in") {
        None
    } else if line.starts_with("Logged in using ChatGPT") {
        Some(CodexAuthKind::ChatGpt)
    } else if line.starts_with("API key configured") || line.starts_with("Logged in using an API key") {
        Some(CodexAuthKind::ApiKeyOnly)
    } else if line.starts_with("Logged in using") {
        Some(CodexAuthKind::Other)
    } else {
        None
    }
}

/// 这份 Codex 登录的形态：先看 `auth.json`；没有这个文件且 config.toml 把凭据放进钥匙串时问 `codex login status`
///（钥匙串项由 Codex 自己读，Mesa 不碰）。两头都查不到返回 `None`
pub(crate) fn classify_codex_login(codex_home: &Path) -> Option<CodexAuthKind> {
    if let Some(kind) = classify_codex_auth_file(codex_home) {
        return Some(kind);
    }
    if codex_home.join("auth.json").exists() || !codex_keyring_store(codex_home) {
        return None;
    }
    crate::agents::codex_login_status_kind(codex_home)
}

/// 这份 Codex 登录是不是 ChatGPT 登录：令牌内容由 `IgnoredAny` 跳过、不留在内存里；
/// 钥匙串存储（`cli_auth_credentials_store = keyring / auto`）时以 `codex login status` 为准
pub(crate) fn codex_chatgpt_login_present(codex_home: &Path) -> bool {
    classify_codex_login(codex_home) == Some(CodexAuthKind::ChatGpt)
}

/// Codex 窗长 → 卡上的窗口名；不在三档附近的窗不展示。窗长缺失时按老口径：主窗 5 小时、副窗本周
fn codex_window_kind(seconds: Option<f64>, primary: bool) -> Option<&'static str> {
    match seconds {
        Some(s) if s <= 0.0 => None,
        Some(s) if s <= 8.0 * 3600.0 => Some(WINDOW_FIVE_HOUR),
        Some(s) if s <= 10.0 * 86400.0 => Some(WINDOW_WEEKLY),
        Some(s) if s <= 40.0 * 86400.0 => Some(WINDOW_MONTHLY),
        Some(_) => None,
        None if primary => Some(WINDOW_FIVE_HOUR),
        None => Some(WINDOW_WEEKLY),
    }
}

/// `account/rateLimits/read` 里 Mesa 用到的部分
#[derive(Debug)]
struct CodexLimits {
    plan: Option<String>,
    windows: Vec<PlanQuotaWindowDto>,
    /// 可用重置卡（id, 过期毫秒），先过期的排前面、不过期的排最后
    cards: Vec<(String, Option<i64>)>,
    card_count: u32,
    /// 此刻是否被限额卡住（`ordinaryUsageAllowed` 取反）；None = Codex 没报
    blocked: Option<bool>,
}

/// 纯函数：`account/rateLimits/read` 的结果 → 窗口与重置卡。优先取 `rateLimitsByLimitId.codex`，没有再用兼容的 `rateLimits`
fn parse_codex_rate_limits(body: &serde_json::Value, now: i64) -> Result<CodexLimits, String> {
    let snap = body
        .get("rateLimitsByLimitId")
        .and_then(|m| m.get("codex"))
        .filter(|x| x.is_object())
        .or_else(|| body.get("rateLimits").filter(|x| x.is_object()))
        .ok_or_else(|| "Codex 没报额度窗口".to_string())?;
    let plan = snap
        .get("planType")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(capitalize);
    let mut windows: Vec<PlanQuotaWindowDto> = Vec::new();
    for (slot, primary) in [("primary", true), ("secondary", false)] {
        let Some(w) = snap.get(slot).filter(|x| x.is_object()) else { continue };
        let Some(pct) = w.get("usedPercent").and_then(|x| x.as_f64()) else { continue };
        let secs = w.get("windowDurationMins").and_then(|x| x.as_f64()).map(|m| m * 60.0);
        let Some(kind) = codex_window_kind(secs, primary) else { continue };
        if windows.iter().any(|o| o.window == kind) {
            continue;
        }
        let resets_at = w.get("resetsAt").and_then(|x| x.as_i64()).filter(|s| *s > 0).map(|s| s * 1000);
        windows.push(window_dto(kind, pct, resets_at));
    }
    // 恒按 5 小时 → 周 → 月输出（前端并列时锚靠前者）
    let rank = |w: &str| match w {
        WINDOW_FIVE_HOUR => 0,
        WINDOW_WEEKLY => 1,
        _ => 2,
    };
    windows.sort_by_key(|w| rank(&w.window));
    if windows.is_empty() {
        return Err("Codex 没报可展示的额度窗口".into());
    }
    let credits = body.get("rateLimitResetCredits").filter(|x| x.is_object());
    let available = credits
        .and_then(|c| c.get("availableCount"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let list = credits.and_then(|c| c.get("credits")).and_then(|x| x.as_array());
    let mut cards: Vec<(String, Option<i64>)> = list
        .into_iter()
        .flatten()
        .filter(|c| c.get("status").and_then(|s| s.as_str()) == Some("available"))
        .filter_map(|c| {
            let id = c.get("id")?.as_str()?.trim().to_string();
            let exp = c.get("expiresAt").and_then(|x| x.as_i64()).map(|s| s * 1000);
            (!id.is_empty() && !exp.is_some_and(|at| at <= now)).then_some((id, exp))
        })
        .collect();
    cards.sort_by_key(|(_, at)| (at.is_none(), *at));
    // 明细可能被后端截断（条数少于 availableCount）：那时以 availableCount 为准；没给明细也用它
    let card_count = match list {
        Some(l) if (l.len() as u64) < available => available,
        Some(_) => cards.len() as u64,
        None => available,
    } as u32;
    let blocked = body.get("ordinaryUsageAllowed").and_then(|x| x.as_bool()).map(|ok| !ok);
    Ok(CodexLimits { plan, windows, cards, card_count, blocked })
}

/// 对话进行中 Codex 推来的额度变化（`account/rateLimits/updated`）：只有它自己那份套餐窗口，别的限额不混进来
pub(crate) fn codex_pushed_windows(params: &serde_json::Value) -> Vec<PlanQuotaWindowDto> {
    match params.pointer("/rateLimits/limitId").and_then(|x| x.as_str()) {
        None | Some("codex") => parse_codex_rate_limits(params, 0).map(|l| l.windows).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// 对话进行中 Claude 推来的额度变化（`rate_limit_event`）：只认带了用量的 5 小时 / 本周两窗
pub(crate) fn claude_pushed_windows(msg: &serde_json::Value) -> Vec<PlanQuotaWindowDto> {
    let kind = msg.pointer("/rate_limit_info/rateLimitType").and_then(|x| x.as_str());
    let window = match kind {
        Some("five_hour") => WINDOW_FIVE_HOUR,
        Some("seven_day") => WINDOW_WEEKLY,
        _ => return Vec::new(),
    };
    let info = crate::ai::ai_effort::extract_rate_limit_event(msg);
    let Some(used) = info.and_then(|i| i.utilization_pct) else { return Vec::new() };
    let resets = msg.pointer("/rate_limit_info/resetsAt").and_then(|x| x.as_i64()).filter(|s| *s > 0).map(|s| s * 1000);
    vec![window_dto(window, used, resets)]
}

/// app-server 一次读到的账号与额度
struct CodexSnapshot {
    email: Option<String>,
    plan: Option<String>,
    limits: serde_json::Value,
}

/// 阻塞（app-server 会话内）：读账号与额度；不是 ChatGPT 登录就报错
fn codex_read_in(server: &mut crate::official_cli::CodexAppServer) -> Result<CodexSnapshot, String> {
    let account = server.request("account/read", serde_json::json!({}))?;
    let (email, plan) = crate::official_cli::parse_codex_account(&account)
        .ok_or_else(|| "Codex 现在没有用 ChatGPT 账号登录：到连接页重新登录".to_string())?;
    let limits = server.request("account/rateLimits/read", serde_json::json!({}))?;
    Ok(CodexSnapshot { email, plan: plan.map(|p| capitalize(&p)), limits })
}

/// Codex 套餐原值（free / plus / pro …）→ 显示名
pub(crate) fn codex_plan_label(raw: &str) -> Option<String> {
    let raw = raw.trim();
    (!raw.is_empty()).then(|| capitalize(raw))
}

fn codex_read_blocking(codex_home: Option<&Path>, outbound: &[(String, String)]) -> Result<CodexSnapshot, String> {
    let mut server = crate::official_cli::CodexAppServer::start(codex_home, outbound)?;
    codex_read_in(&mut server)
}

/// 把 app-server 读到的结果填进一行
fn apply_codex_snapshot(dto: &mut PlanQuotaDto, res: Result<CodexSnapshot, String>, now: i64) {
    let snap = match res {
        Ok(s) => s,
        Err(e) => {
            dto.error = Some(format!("Codex 没查到额度：{e}"));
            return;
        }
    };
    if dto.account_hint.is_none() {
        dto.account_hint = snap.email;
    }
    match parse_codex_rate_limits(&snap.limits, now) {
        Ok(l) => {
            dto.ok = true;
            dto.plan_level = l.plan.or(snap.plan);
            dto.windows = l.windows;
            dto.reset_cards = PlanResetCardsDto {
                ok: true,
                general: l.card_count,
                general_expires_at: l.cards.first().and_then(|(_, at)| *at),
                general_applicable: l.blocked.map(|b| if b { l.card_count } else { 0 }),
                ..PlanResetCardsDto::default()
            };
        }
        Err(e) => dto.error = Some(e),
    }
}

/// 一行 Codex 官方账号（`codex_home == None` = 默认目录）：不是 ChatGPT 登录就不出行
async fn query_codex_row(
    row_id: String,
    name: String,
    binding_id: Option<String>,
    preset_hint: Option<String>,
    codex_home: Option<PathBuf>,
    force: bool,
) -> Option<PlanQuotaDto> {
    let probe_dir = codex_home.clone().or_else(|| crate::agent_specs::agent_config_root("codex"))?;
    let logged_in = tauri::async_runtime::spawn_blocking(move || codex_chatgpt_login_present(&probe_dir))
        .await
        .unwrap_or(false);
    if !logged_in {
        return None;
    }
    let mut dto = blank_official_row(&row_id, &name, "codex", None, CODEX_CONSOLE_URL, binding_id, preset_hint);
    dto.reset_cards_supported = true;
    let Some(outbound) = crate::official_cli::outbound_for(force) else {
        dto.note = Some(NO_PROXY_NOTE.into());
        return Some(dto);
    };
    let res = tauri::async_runtime::spawn_blocking(move || codex_read_blocking(codex_home.as_deref(), &outbound))
        .await
        .unwrap_or_else(|_| Err("查询被中断".into()));
    apply_codex_snapshot(&mut dto, res, now_ms());
    Some(dto)
}

/// 解析某个 Codex 官方行 ID 对应的 `(row_name, binding_id, account_hint, isolated_dir)`
fn resolve_codex_row_target(row_id: &str) -> Result<(String, Option<String>, Option<String>, Option<PathBuf>), String> {
    if row_id == CODEX_ROW_ID {
        let bindings = crate::gateway_store::load_bindings().unwrap_or_default();
        let default_b = bindings.into_iter().find(|b| {
            b.agent == "codex"
                && b.kind == crate::profiles::BindingKind::Official
                && b.official_ref
                    .as_ref()
                    .map(|r| &r.mode)
                    .unwrap_or(&crate::official_accounts::OfficialAccountMode::Default)
                    == &crate::official_accounts::OfficialAccountMode::Default
        });
        let name = default_b
            .as_ref()
            .map(|b| b.name.clone())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| ROW_NAME.to_string());
        let bid = default_b.as_ref().map(|b| b.id.clone());
        let hint = default_b.and_then(|b| b.official_ref).and_then(|r| r.account_hint);
        return Ok((name, bid, hint, None));
    }
    let bid = row_id
        .strip_prefix(CODEX_ROW_PREFIX)
        .ok_or_else(|| "未知的 Codex 官方账号行标识".to_string())?;
    let bindings = crate::gateway_store::load_bindings()?;
    let b = bindings
        .into_iter()
        .find(|b| b.id == bid && b.agent == "codex" && b.kind == crate::profiles::BindingKind::Official)
        .ok_or_else(|| "该 Codex 官方账号绑定不存在或已被删除".to_string())?;
    let dir = b
        .official_ref
        .as_ref()
        .and_then(|r| r.local_dir_id.as_deref())
        .map(|id| crate::official_accounts::isolated_dir_path("codex", id))
        .transpose()?;
    let name = if b.name.trim().is_empty() { ROW_NAME.to_string() } else { b.name.clone() };
    let hint = b.official_ref.and_then(|r| r.account_hint);
    Ok((name, Some(b.id), hint, dir))
}

/// 阻塞：在一个 app-server 会话里先重查「此刻能不能用」，能用才消费最早过期的那张，用完重读账号与额度
fn codex_consume_blocking(codex_home: Option<&Path>, outbound: &[(String, String)]) -> Result<CodexSnapshot, String> {
    let mut server = crate::official_cli::CodexAppServer::start(codex_home, outbound)?;
    // 界面上的数可能是 2 分钟前的
    let limits = server.request("account/rateLimits/read", serde_json::json!({}))?;
    let parsed = parse_codex_rate_limits(&limits, now_ms())?;
    if parsed.blocked == Some(false) {
        return Err("Codex 现在没被限额卡住，重置卡用不了；额度用满被卡住后再来".into());
    }
    if parsed.card_count == 0 {
        return Err("没有可用的 Codex 重置卡".into());
    }
    let credit_id = parsed.cards.first().map(|(id, _)| id.clone());
    let res = server.request(
        "account/rateLimitResetCredit/consume",
        serde_json::json!({"idempotencyKey": uuid::Uuid::new_v4().to_string(), "creditId": credit_id}),
    )?;
    match res.get("outcome").and_then(|x| x.as_str()) {
        Some("reset") => {}
        Some("nothingToReset") => return Err("Codex 说现在没有要重置的额度，没有用卡".into()),
        Some("noCredit") => return Err("没有可用的 Codex 重置卡".into()),
        Some("alreadyRedeemed") => return Err("这张重置卡已经用过了，刷新后再看".into()),
        other => return Err(format!("Codex 回的用卡结果认不出（{}），刷新看看额度", other.unwrap_or("空"))),
    }
    codex_read_in(&mut server)
}

/// 用一张 Codex 重置卡（消费性写操作，前端已确认）：经官方 app-server 按行 ID 定向到对应账号；此刻用不了就不消费。
/// 用户显式操作，没配出网代理也照做（走系统环境）
pub async fn use_codex_reset_card(row_id: &str) -> Result<PlanQuotaDto, String> {
    let (row_name, binding_id, account_hint, iso_dir) = resolve_codex_row_target(row_id)?;
    let outbound = crate::official_cli::outbound_for(true).unwrap_or_default();
    let dir = iso_dir.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || codex_consume_blocking(dir.as_deref(), &outbound))
        .await
        .map_err(|e| format!("用卡被中断: {e}"))??;
    crate::subscription_quota::cache_invalidate(row_id);
    let mut dto = blank_official_row(row_id, &row_name, "codex", None, CODEX_CONSOLE_URL, binding_id, account_hint);
    dto.reset_cards_supported = true;
    apply_codex_snapshot(&mut dto, Ok(snap), now_ms());
    Ok(settle_fresh(dto))
}

// ===== Grok Build / Kimi Code：暂不提供 =====

/// Kimi 控制台按站点：配置里的服务地址是国际站（kimi.ai）就去国际站，否则国内站（只读 config.toml，不碰凭据）
fn kimi_console_for(root: &Path) -> &'static str {
    let cfg = std::fs::read_to_string(root.join("config.toml")).unwrap_or_default();
    if cfg.contains("kimi.ai") {
        KIMI_GLOBAL_CONSOLE_URL
    } else {
        KIMI_CN_CONSOLE_URL
    }
}

/// Grok / Kimi 登录了就出一行「暂不提供」（只看登录记录在不在，不读令牌值）
async fn unsupported_row(
    agent: &'static str,
    row_id: String,
    name: String,
    binding_id: Option<String>,
    hint: Option<String>,
    dir: Option<PathBuf>,
) -> Option<PlanQuotaDto> {
    let dir = dir.or_else(|| crate::agent_specs::agent_config_root(agent))?;
    let (present, console) = tauri::async_runtime::spawn_blocking(move || match agent {
        "grok" => (crate::official_accounts::probe_isolated_grok(&dir).0, GROK_CONSOLE_URL),
        _ => (crate::official_accounts::probe_isolated_kimi(&dir).0, kimi_console_for(&dir)),
    })
    .await
    .ok()?;
    if !present {
        return None;
    }
    let (provider, note) = if agent == "grok" { ("grok", GROK_NOTE) } else { ("kimi", KIMI_NOTE) };
    let mut dto = blank_official_row(&row_id, &name, provider, None, console, binding_id, hint);
    dto.note = Some(note.into());
    Some(dto)
}

// ===== Antigravity CLI =====

fn agy_window_kind(bucket_id: &str) -> Option<(&'static str, usize)> {
    match bucket_id {
        // 2026-11-15 用户拍板：仅显示自己的订阅（Gemini），不在 Antigravity 卡内混出第三方 Claude / GPT 桶
        "gemini-5h" => Some((WINDOW_FIVE_HOUR, 0)),
        "gemini-weekly" => Some((WINDOW_WEEKLY, 1)),
        "gemini-argon-wtu-weekly" => Some(("agy_argon_weekly", 2)),
        _ => None,
    }
}

fn agy_location_blocked(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("unsupported_location")
        || lower.contains("not currently available in your location")
}

fn agy_failure_message(stdout: &str, stderr: &str) -> &'static str {
    if agy_location_blocked(stdout) || agy_location_blocked(stderr) {
        "当前代理出口或账号地区不支持 Google 官方个人额度（如香港节点会被拦截，Error 1008），请将代理切到美 / 新 / 日等支持地区后刷新"
    } else {
        "Antigravity 额度查询失败：请检查设置里的出网代理，或到连接页重新登录"
    }
}

/// `agy usage` 独立子命令自 1.5.22 起提供，输出与 `--print /usage` 一致且不创建会话
const AGY_USAGE_SUBCMD_MIN: (u32, u32, u32) = (1, 5, 22);

fn agy_usage_args(version: Option<(u32, u32, u32)>) -> &'static [&'static str] {
    if version.is_some_and(|v| v >= AGY_USAGE_SUBCMD_MIN) {
        &["usage", "--output-format", "json"]
    } else {
        &["--print", "/usage", "--output-format", "json"]
    }
}

/// `agy usage` 子命令非结构化失败（例如版本探测滞后落到旧版 CLI 报未知子命令）时回落 `--print /usage`；
/// 已拿到地区封锁或合法 JSON 响应时不再重复拉起子进程
fn should_fallback_agy_usage_subcmd(ok: bool, stdout: &str, stderr: &str) -> bool {
    if ok || agy_location_blocked(stdout) || agy_location_blocked(stderr) {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(stdout.trim()).is_err()
}

/// 解析 `agy usage --output-format json`（1.5.22+）或 `agy --print /usage --output-format json` 的输出：
/// 将各桶的 remaining_fraction 转为已用百分比
fn parse_agy_usage(body: &serde_json::Value) -> Result<Vec<PlanQuotaWindowDto>, String> {
    if let Some(status) = body.get("status").and_then(|s| s.as_str()) {
        if status != "SUCCESS" {
            let raw = body.to_string();
            if agy_location_blocked(&raw) {
                return Err(agy_failure_message(&raw, "").into());
            }
            return Err("Antigravity 用量返回未就绪".into());
        }
    } else if body.is_null() {
        return Err("Antigravity 用量返回未就绪".into());
    }
    let groups = body
        .pointer("/command/data/groups")
        .or_else(|| body.pointer("/data/groups"))
        .or_else(|| body.get("groups"))
        .and_then(|g| g.as_array())
        .ok_or_else(|| "Antigravity 用量返回里没有分组数据".to_string())?;
    let mut ranked: Vec<(usize, PlanQuotaWindowDto)> = Vec::new();
    for group in groups {
        let Some(buckets) = group.get("buckets").and_then(|b| b.as_array()) else {
            continue;
        };
        for bucket in buckets {
            let Some(id) = bucket.get("id").and_then(|x| x.as_str()) else {
                continue;
            };
            let Some((kind, order)) = agy_window_kind(id) else {
                continue;
            };
            let Some(rem) = bucket.get("remaining_fraction").and_then(|x| x.as_f64()) else {
                continue;
            };
            if ranked.iter().any(|(_, w)| w.window == kind) {
                continue;
            }
            let used_pct = ((1.0 - rem.clamp(0.0, 1.0)) * 100.0).max(0.0);
            ranked.push((order, window_dto(kind, used_pct, iso_ms(bucket.get("reset_time")))));
        }
    }
    if ranked.is_empty() {
        return Err("Antigravity 用量接口没有返回可识别的额度桶".into());
    }
    ranked.sort_by_key(|(order, _)| *order);
    Ok(ranked.into_iter().map(|(_, w)| w).collect())
}

fn agy_token_file_present() -> bool {
    crate::dirs::home_dir().is_some_and(|h| {
        h.join(".gemini/antigravity-cli/antigravity-oauth-token")
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() > 0)
    })
}

fn run_agy_usage_with_args(
    bin: &std::path::Path,
    outbound: &[(String, String)],
    args: &[&str],
) -> Option<(bool, String, String)> {
    let mut cmd = crate::process::background_command(bin);
    for (k, v) in outbound {
        cmd.env(k, v);
    }
    // 剥掉环境里的 Gemini API Key / 自定义地址，防止 agy 切入 Key 模式而跳过官方 Google 账号
    cmd.env_remove("GEMINI_API_KEY")
        .env_remove("GOOGLE_GEMINI_BASE_URL")
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().ok()?;
    let deadline = std::time::Instant::now() + AGY_USAGE_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) if std::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(30)),
            Err(_) => return None,
        }
    };
    let out = child.wait_with_output().ok()?;
    let stdout = String::from_utf8(out.stdout).unwrap_or_default();
    let stderr = String::from_utf8(out.stderr).unwrap_or_default();
    Some((status.success(), stdout, stderr))
}

fn run_agy_usage_cli(bin: &std::path::Path, outbound: &[(String, String)]) -> Option<(bool, String, String)> {
    let primary = agy_usage_args(crate::agents::cli_version("agy"));
    let first = run_agy_usage_with_args(bin, outbound, primary)?;
    if primary.first() == Some(&"usage") && should_fallback_agy_usage_subcmd(first.0, &first.1, &first.2) {
        return run_agy_usage_with_args(bin, outbound, &["--print", "/usage", "--output-format", "json"]);
    }
    Some(first)
}

async fn query_agy_row(force: bool, now: i64) -> Option<PlanQuotaDto> {
    if cfg!(test) {
        return None;
    }
    if !force {
        if let Some(hit) = cache_get(AGY_ROW_ID, now) {
            return Some(hit);
        }
    }
    let has_token_file = agy_token_file_present();
    if !force && !has_token_file && now < AGY_ABSENT_UNTIL.load(Ordering::Relaxed) {
        return None;
    }
    // 确定没登录就不跑 `agy --print /usage`：未登录的打印模式会自己弹浏览器 OAuth（手动刷新也一样）
    let present = tauri::async_runtime::spawn_blocking(crate::official_accounts::agy_credential_present)
        .await
        .ok()
        .flatten();
    if present == Some(false) {
        AGY_ABSENT_UNTIL.store(now + 120_000, Ordering::Relaxed);
        return None;
    }
    // 后台自动查要设置里配了出网代理；没配时只出一行说明（登录在的话），用户点 ⟳ 才查
    let Some(outbound) = crate::official_cli::outbound_for(force) else {
        if has_token_file || present == Some(true) {
            let mut dto = blank_row(AGY_ROW_ID, "agy", None, AGY_CONSOLE_URL);
            dto.note = Some(NO_PROXY_NOTE.into());
            return Some(settle_fresh(dto));
        }
        return None;
    };
    let bin = tauri::async_runtime::spawn_blocking(|| crate::agents::resolve_binary("agy"))
        .await
        .ok()
        .flatten()?;
    let ran = tauri::async_runtime::spawn_blocking(move || run_agy_usage_cli(&bin, &outbound))
        .await
        .ok()
        .flatten();
    let mut dto = blank_row(AGY_ROW_ID, "agy", None, AGY_CONSOLE_URL);
    match ran {
        Some((true, stdout, stderr)) => {
            let body: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap_or(serde_json::Value::Null);
            match parse_agy_usage(&body) {
                Ok(windows) => {
                    AGY_ABSENT_UNTIL.store(0, Ordering::Relaxed);
                    dto.ok = true;
                    dto.windows = windows;
                    return Some(settle_fresh(dto));
                }
                Err(e) if has_token_file => {
                    let msg = if agy_location_blocked(&stdout) || agy_location_blocked(&stderr) {
                        agy_failure_message(&stdout, &stderr).to_string()
                    } else {
                        e
                    };
                    dto.error = Some(msg);
                    return Some(settle_fresh(dto));
                }
                Err(_) => {}
            }
        }
        Some((false, stdout, stderr)) if has_token_file => {
            dto.error = Some(agy_failure_message(&stdout, &stderr).into());
            return Some(settle_fresh(dto));
        }
        None if has_token_file => {
            dto.error = Some("Antigravity 额度查询超时：请检查设置里的出网代理后刷新".into());
            return Some(settle_fresh(dto));
        }
        _ => {}
    }
    AGY_ABSENT_UNTIL.store(now + 120_000, Ordering::Relaxed);
    None
}

// ===== 汇总 =====

type RowTask = tauri::async_runtime::JoinHandle<Option<PlanQuotaDto>>;

/// 起一个查询任务：没强刷时先看 2 分钟缓存；查完入缓存（失败回落上次成功值），并按槽位渐进推给前端
fn spawn_row<F>(
    tasks: &mut Vec<RowTask>,
    sink: Option<std::sync::Arc<crate::subscription_quota::QuotaPartialSink>>,
    order: usize,
    row_id: String,
    now: i64,
    force: bool,
    query: F,
) where
    F: std::future::Future<Output = Option<PlanQuotaDto>> + Send + 'static,
{
    tasks.push(tauri::async_runtime::spawn(async move {
        let dto = match (!force).then(|| cache_get(&row_id, now)).flatten() {
            Some(hit) => hit,
            None => settle_fresh(query.await?),
        };
        if let Some(ref sk) = sink {
            sk.push(order, dto.clone());
        }
        Some(dto)
    }));
}

/// 某家 Agent 的官方绑定：第一条默认槽位 + 全部隔离目录号
fn official_bindings_of<'a>(
    bindings: &'a [crate::profiles::Binding],
    agent: &str,
) -> (Option<&'a crate::profiles::Binding>, Vec<&'a crate::profiles::Binding>) {
    use crate::official_accounts::OfficialAccountMode;
    let mut default = None;
    let mut isolated = Vec::new();
    for b in bindings.iter().filter(|b| b.agent == agent && b.kind == crate::profiles::BindingKind::Official) {
        match b.official_ref.as_ref().map(|r| &r.mode).unwrap_or(&OfficialAccountMode::Default) {
            OfficialAccountMode::Default => {
                if default.is_none() {
                    default = Some(b);
                }
            }
            OfficialAccountMode::IsolatedDir => isolated.push(b),
        }
    }
    (default, isolated)
}

fn binding_name(b: Option<&crate::profiles::Binding>) -> String {
    b.map(|b| b.name.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| ROW_NAME.to_string())
}

fn binding_hint(b: Option<&crate::profiles::Binding>) -> Option<String> {
    b.and_then(|b| b.official_ref.as_ref()).and_then(|r| r.account_hint.clone())
}

/// 五家官方账号的行（Claude Code / Codex / Grok Build / Kimi Code / Antigravity CLI），没登录不出行。
/// 并发探查并渐进回报全部官方账号余量：每个账号一个独立任务（拉 CLI 的慢查询不阻塞别家），命中 2 分钟缓存时 0ms 直接回报
pub(crate) async fn official_rows_streaming(
    force: bool,
    order_base: usize,
    sink: Option<std::sync::Arc<crate::subscription_quota::QuotaPartialSink>>,
) -> Vec<PlanQuotaDto> {
    if cfg!(test) {
        return Vec::new();
    }
    let now = now_ms();
    let bindings = crate::gateway_store::load_bindings().unwrap_or_default();
    let mut order = order_base;
    let mut next_order = || {
        let o = order;
        order += 1;
        o
    };
    let mut tasks: Vec<RowTask> = Vec::new();

    for (agent, row_id, prefix) in [
        ("claude-code", CLAUDE_ROW_ID, CLAUDE_ROW_PREFIX),
        ("codex", CODEX_ROW_ID, CODEX_ROW_PREFIX),
        ("grok", GROK_ROW_ID, GROK_ROW_PREFIX),
        ("kimi", KIMI_ROW_ID, KIMI_ROW_PREFIX),
    ] {
        let (default, isolated) = official_bindings_of(&bindings, agent);
        // 默认槽位（None = CLI 默认目录）在前，隔离号依次在后
        let mut rows: Vec<(String, String, Option<String>, Option<String>, Option<PathBuf>)> = vec![(
            row_id.to_string(),
            binding_name(default),
            default.map(|b| b.id.clone()),
            binding_hint(default),
            None,
        )];
        for b in isolated {
            let Some(dir) = b
                .official_ref
                .as_ref()
                .and_then(|r| r.local_dir_id.as_deref())
                .and_then(|id| crate::official_accounts::isolated_dir_path(agent, id).ok())
            else {
                continue;
            };
            rows.push((format!("{prefix}{}", b.id), binding_name(Some(b)), Some(b.id.clone()), binding_hint(Some(b)), Some(dir)));
        }
        for (id, name, bid, hint, dir) in rows {
            let o = next_order();
            let rid = id.clone();
            match agent {
                "claude-code" => spawn_row(&mut tasks, sink.clone(), o, id, now, force, query_claude_row(rid, name, bid, hint, dir, force)),
                "codex" => spawn_row(&mut tasks, sink.clone(), o, id, now, force, query_codex_row(rid, name, bid, hint, dir, force)),
                _ => spawn_row(&mut tasks, sink.clone(), o, id, now, force, unsupported_row(if agent == "grok" { "grok" } else { "kimi" }, rid, name, bid, hint, dir)),
            }
        }
    }

    // Antigravity：只有本机默认官方号
    let (agy_default, _) = official_bindings_of(&bindings, "agy");
    let agy_name = agy_default.filter(|b| !b.name.trim().is_empty()).map(|b| b.name.clone());
    let agy_bid = agy_default.map(|b| b.id.clone());
    let agy_hint = binding_hint(agy_default);
    let agy_order = next_order();
    let agy_sink = sink.clone();
    tasks.push(tauri::async_runtime::spawn(async move {
        let mut row = query_agy_row(force, now).await?;
        if let Some(n) = agy_name {
            row.gateway_name = n;
        }
        row.binding_id = agy_bid;
        row.account_hint = agy_hint;
        if let Some(ref sk) = agy_sink {
            sk.push(agy_order, row.clone());
        }
        Some(row)
    }));

    let mut out = Vec::new();
    for t in tasks {
        if let Ok(Some(dto)) = t.await {
            out.push(dto);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tz8() -> chrono::DateTime<chrono::FixedOffset> {
        // 2026-12-01 10:00 +08:00（本机 Asia/Taipei 实测时的时区）
        chrono::FixedOffset::east_opt(8 * 3600).unwrap().with_ymd_and_hms(2026, 12, 1, 10, 0, 0).unwrap()
    }

    use chrono::TimeZone;

    #[test]
    fn claude_usage_text_maps_session_and_all_models_week() {
        // 2.1.326 本机实测输出（行为分析段落略）
        let text = "You are currently using your subscription to power your Claude Code usage\n\n\
            Current session: 17% used · resets Dec 1 at 2pm (Asia/Taipei)\n\
            Current week (all models): 25% used · resets Dec 7 at 5am (Asia/Taipei)\n\
            Current week (Sonnet only): 3% used · resets Dec 7 at 5am (Asia/Taipei)\n\n\
            What's contributing to your usage?\n  98%  Check which models your subagents use";
        let now = tz8();
        let w = parse_claude_usage_text(text, &now);
        assert_eq!(w.iter().map(|x| x.window.as_str()).collect::<Vec<_>>(), ["five_hour", "weekly"]);
        assert_eq!(w[0].used_percent, 17.0);
        assert_eq!(w[0].resets_at, Some(now.timezone().with_ymd_and_hms(2026, 12, 1, 14, 0, 0).unwrap().timestamp_millis()));
        assert_eq!(w[1].used_percent, 25.0);
        assert_eq!(w[1].resets_at, Some(now.timezone().with_ymd_and_hms(2026, 12, 7, 5, 0, 0).unwrap().timestamp_millis()));
        // 5 小时窗没开始时没有 resets 段
        let w = parse_claude_usage_text("Current session: 0% used\n", &now);
        assert_eq!(w[0].resets_at, None);
        // 认不出就空（调用方写「没报」，不猜）
        assert!(parse_claude_usage_text("Usage limits are managed by your team.", &now).is_empty());
    }

    #[test]
    fn claude_reset_time_handles_minutes_year_and_old_icu_comma() {
        let now = tz8();
        let at = |y, mo, d, h, mi| now.timezone().with_ymd_and_hms(y, mo, d, h, mi, 0).unwrap().timestamp_millis();
        assert_eq!(parse_claude_reset("Dec 7 at 5:30am (Asia/Taipei)", &now), Some(at(2026, 12, 7, 5, 30)));
        assert_eq!(parse_claude_reset("Dec 1 at 12pm", &now), Some(at(2026, 12, 1, 12, 0)));
        assert_eq!(parse_claude_reset("Dec 2 at 12am", &now), Some(at(2026, 12, 2, 0, 0)));
        // 跨年时 CLI 写出年份
        assert_eq!(parse_claude_reset("Jan 2, 2027 at 9am (Asia/Taipei)", &now), Some(at(2027, 1, 2, 9, 0)));
        // 旧版 ICU 用逗号
        assert_eq!(parse_claude_reset("Dec 1, 2pm (Asia/Taipei)", &now), Some(at(2026, 12, 1, 14, 0)));
        assert_eq!(parse_claude_reset("tomorrow", &now), None);
        assert_eq!(parse_claude_reset("Dec 1 at 13pm", &now), None);
    }


    #[test]
    fn claude_reset_time_returns_none_on_foreign_or_ambiguous_parenthesized_tz() {
        let now = tz8();
        let at = |y, mo, d, h, mi| now.timezone().with_ymd_and_hms(y, mo, d, h, mi, 0).unwrap().timestamp_millis();
        // 同偏移固定时区匹配通过
        assert_eq!(
            parse_claude_reset_with_tz("Dec 1 at 2pm (Asia/Taipei)", &now, Some("Asia/Shanghai")),
            Some(at(2026, 12, 1, 14, 0))
        );
        assert_eq!(
            parse_claude_reset_with_tz("Dec 1 at 2pm (UTC+8)", &now, None),
            Some(at(2026, 12, 1, 14, 0))
        );
        // 异地时区（UTC / Tokyo / 美西 / 未知时区 / 残缺括号）一律返回 None，绝不按本机时区硬套
        assert_eq!(parse_claude_reset_with_tz("Dec 1 at 2pm (UTC)", &now, Some("Asia/Taipei")), None);
        assert_eq!(parse_claude_reset_with_tz("Dec 1 at 2pm (Asia/Tokyo)", &now, Some("Asia/Taipei")), None);
        assert_eq!(parse_claude_reset_with_tz("Dec 1 at 2pm (America/Los_Angeles)", &now, Some("Asia/Taipei")), None);
        assert_eq!(parse_claude_reset_with_tz("Dec 1 at 2pm (Mars/Olympus)", &now, Some("Asia/Taipei")), None);
        assert_eq!(parse_claude_reset_with_tz("Dec 1 at 2pm (Asia/Taipei", &now, Some("Asia/Taipei")), None);
        assert_eq!(parse_claude_reset_with_tz("Dec 1 at 2pm ()", &now, Some("Asia/Taipei")), None);
        // 夏令时区仅在与本机 IANA 标识一致时放行
        let ny = chrono::FixedOffset::west_opt(5 * 3600).unwrap().with_ymd_and_hms(2026, 12, 1, 10, 0, 0).unwrap();
        assert!(parse_claude_reset_with_tz("Dec 1 at 2pm (America/New_York)", &ny, Some("America/New_York")).is_some());
        assert_eq!(parse_claude_reset_with_tz("Dec 1 at 2pm (America/New_York)", &ny, Some("America/Chicago")), None);
        assert_eq!(parse_claude_reset_with_tz("Dec 1 at 2pm (America/New_York)", &ny, None), None);
    }

    #[test]
    fn claude_plan_label_appends_multiplier_only() {
        assert_eq!(claude_plan_label(Some("pro"), Some("pro")).as_deref(), Some("Pro"));
        assert_eq!(claude_plan_label(Some("max"), Some("default_claude_max_20x")).as_deref(), Some("Max 20x"));
        assert_eq!(claude_plan_label(None, Some("pro")), None);
    }

    #[test]
    fn pushed_windows_update_only_the_plan_limits() {
        let codex = |id: &str| serde_json::json!({ "rateLimits": { "limitId": id, "primary": { "usedPercent": 42, "windowDurationMins": 300, "resetsAt": 60 } } });
        let w = codex_pushed_windows(&codex("codex"));
        assert_eq!((w.len(), w[0].window.as_str(), w[0].used_percent, w[0].resets_at), (1, WINDOW_FIVE_HOUR, 42.0, Some(60_000)));
        assert!(codex_pushed_windows(&codex("other_model")).is_empty());
        let claude = |kind: &str| serde_json::json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "allowed_warning", "rateLimitType": kind, "utilization": 0.81, "resetsAt": 60 } });
        assert_eq!(claude_pushed_windows(&claude("seven_day"))[0].used_percent, 81.0);
        assert!(claude_pushed_windows(&claude("overage")).is_empty());
        // 没带用量的那种（只说「允许」）不动现有的数
        assert!(claude_pushed_windows(&serde_json::json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "allowed", "rateLimitType": "five_hour" } })).is_empty());
    }

    #[test]
    fn codex_rate_limits_from_app_server_free_and_paid() {
        // 0.172.0 本机实测：免费档只有一个 30 天主窗
        let free = serde_json::json!({
            "ordinaryUsageAllowed": true,
            "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 0, "windowDurationMins": 43200, "resetsAt": 1798679421},
                           "secondary": null, "planType": "free"},
            "rateLimitsByLimitId": {"codex": {"limitId": "codex", "primary": {"usedPercent": 6, "windowDurationMins": 43200, "resetsAt": 1798679421},
                           "secondary": null, "planType": "free"}},
            "rateLimitResetCredits": {"availableCount": 0, "credits": []}
        });
        let l = parse_codex_rate_limits(&free, 0).unwrap();
        assert_eq!(l.plan.as_deref(), Some("Free"));
        assert_eq!(l.windows.len(), 1);
        assert_eq!(l.windows[0].window, "monthly");
        assert_eq!(l.windows[0].used_percent, 6.0, "优先取 rateLimitsByLimitId.codex");
        assert_eq!(l.windows[0].resets_at, Some(1_798_679_421_000));
        assert_eq!((l.card_count, l.blocked), (0, Some(false)));
        // 付费档：5 小时 + 周；窗长缺失按主 / 副兜底
        let plus = serde_json::json!({
            "ordinaryUsageAllowed": null,
            "rateLimits": {"primary": {"usedPercent": 30, "windowDurationMins": 300, "resetsAt": 60},
                           "secondary": {"usedPercent": 80, "windowDurationMins": null, "resetsAt": null}, "planType": "plus"}
        });
        let l = parse_codex_rate_limits(&plus, 0).unwrap();
        assert_eq!(l.windows.iter().map(|x| x.window.as_str()).collect::<Vec<_>>(), ["five_hour", "weekly"]);
        assert_eq!(l.windows[0].resets_at, Some(60_000));
        assert_eq!(l.blocked, None);
        assert!(parse_codex_rate_limits(&serde_json::json!({"rateLimits": {"primary": null}}), 0).is_err());
    }

    #[test]
    fn codex_reset_cards_unexpired_available_earliest_first() {
        let now = 1_000_000_000_000; // 毫秒
        let body = serde_json::json!({
            "ordinaryUsageAllowed": false,
            "rateLimits": {"primary": {"usedPercent": 100, "windowDurationMins": 300}},
            "rateLimitResetCredits": {"availableCount": 3, "credits": [
                {"id": "a", "status": "available", "expiresAt": 1_000_500_000},
                {"id": "b", "status": "available", "expiresAt": 999_000_000},
                {"id": "c", "status": "redeemed", "expiresAt": 1_002_000_000},
                {"id": "d", "status": "available", "expiresAt": null},
                {"id": "e", "status": "available", "expiresAt": 1_000_100_000}
            ]}
        });
        let l = parse_codex_rate_limits(&body, now).unwrap();
        assert_eq!(l.cards.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["e", "a", "d"]);
        assert_eq!(l.card_count, 3);
        assert_eq!(l.blocked, Some(true));
        // 明细被截断（条数少于 availableCount）时按 availableCount 计
        let capped = serde_json::json!({
            "rateLimits": {"primary": {"usedPercent": 1, "windowDurationMins": 300}},
            "rateLimitResetCredits": {"availableCount": 5, "credits": [{"id": "x", "status": "available", "expiresAt": null}]}
        });
        assert_eq!(parse_codex_rate_limits(&capped, now).unwrap().card_count, 5);
        // 没给明细
        let summary_only = serde_json::json!({
            "rateLimits": {"primary": {"usedPercent": 1, "windowDurationMins": 300}},
            "rateLimitResetCredits": {"availableCount": 2, "credits": null}
        });
        assert_eq!(parse_codex_rate_limits(&summary_only, now).unwrap().card_count, 2);
    }

    #[test]
    fn codex_snapshot_fills_row_and_reset_cards() {
        let mut dto = blank_official_row(CODEX_ROW_ID, "", "codex", None, CODEX_CONSOLE_URL, None, None);
        let snap = CodexSnapshot {
            email: Some("u@x.test".into()),
            plan: Some("Plus".into()),
            limits: serde_json::json!({
                "ordinaryUsageAllowed": false,
                "rateLimits": {"primary": {"usedPercent": 100, "windowDurationMins": 300}},
                "rateLimitResetCredits": {"availableCount": 1, "credits": [{"id": "k", "status": "available", "expiresAt": 2_000_000_000}]}
            }),
        };
        apply_codex_snapshot(&mut dto, Ok(snap), 0);
        assert!(dto.ok);
        assert_eq!(dto.account_hint.as_deref(), Some("u@x.test"));
        assert_eq!(dto.plan_level.as_deref(), Some("Plus"), "额度里没报套餐时用 account/read 的");
        assert_eq!(dto.reset_cards.general, 1);
        assert_eq!(dto.reset_cards.general_applicable, Some(1), "被卡住时才能用");
        assert_eq!(dto.reset_cards.general_expires_at, Some(2_000_000_000_000));
        let mut failed = blank_official_row(CODEX_ROW_ID, "", "codex", None, CODEX_CONSOLE_URL, None, None);
        apply_codex_snapshot(&mut failed, Err("Codex 没有应答".into()), 0);
        assert!(!failed.ok && failed.error.as_deref().unwrap().contains("Codex 没有应答"));
    }

    /// 实机：经官方 CLI 读本机 Claude / Codex 的登录与额度（只读、0 token；要本机已登录、shell 里有出网代理）。
    /// `cargo test --lib official_cli_real -- --ignored --nocapture`
    #[test]
    #[ignore = "拉本机官方 CLI"]
    fn official_cli_real_claude_and_codex() {
        let auth = crate::agents::claude_cli_output(&["auth", "status", "--json"], None, Duration::from_secs(8))
            .and_then(|t| crate::official_cli::parse_claude_auth_status(&t));
        eprintln!("Claude 登录：{:?}", auth.as_ref().map(|a| (a.logged_in, a.subscription, &a.subscription_type)));
        match crate::official_cli::claude_usage(None, &[]) {
            Ok(text) => {
                let w = parse_claude_usage_text(&text, &chrono::Local::now());
                eprintln!("Claude 窗口：{:?}", w.iter().map(|x| (&x.window, x.used_percent, x.resets_at)).collect::<Vec<_>>());
                assert!(!w.is_empty(), "认不出 /usage 文字：{text}");
            }
            Err(e) => eprintln!("Claude 没查到：{e}"),
        }
        let home = crate::agent_specs::agent_config_root("codex").unwrap();
        eprintln!("Codex ChatGPT 登录在不在：{}", codex_chatgpt_login_present(&home));
        let mut dto = blank_official_row(CODEX_ROW_ID, "", "codex", None, CODEX_CONSOLE_URL, None, None);
        apply_codex_snapshot(&mut dto, codex_read_blocking(None, &[]), now_ms());
        eprintln!(
            "Codex：ok={} plan={:?} 窗口={:?} 重置卡={}/{:?} err={:?}",
            dto.ok,
            dto.plan_level,
            dto.windows.iter().map(|x| (&x.window, x.used_percent, x.resets_at)).collect::<Vec<_>>(),
            dto.reset_cards.general,
            dto.reset_cards.general_applicable,
            dto.error
        );
    }

    #[test]
    fn codex_keyring_store_and_login_status_parse() {
        let dir = std::env::temp_dir().join(format!("mesa-codex-keyring-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!codex_keyring_store(&dir), "没有 config.toml 按默认 file");
        for (text, want) in [
            ("cli_auth_credentials_store = \"keyring\"\n", true),
            ("\u{feff}cli_auth_credentials_store = \"Auto\"\nmodel = \"x\"\n", true),
            ("cli_auth_credentials_store = \"file\"\n", false),
            ("[profiles.a]\ncli_auth_credentials_store = \"keyring\"\n", false),
            ("not = = toml", false),
        ] {
            std::fs::write(dir.join("config.toml"), text).unwrap();
            assert_eq!(codex_keyring_store(&dir), want, "{text}");
        }
        // 0.174 真机输出（API Key 掩码原样，解析不留原文）
        assert_eq!(parse_codex_login_status("Logged in using ChatGPT\n"), Some(CodexAuthKind::ChatGpt));
        assert_eq!(
            parse_codex_login_status("API key configured - sk-mesa-***-0000\nAuthentication is checked when you send a request.\n"),
            Some(CodexAuthKind::ApiKeyOnly)
        );
        assert_eq!(parse_codex_login_status("Logged in using an API key - sk-***"), Some(CodexAuthKind::ApiKeyOnly));
        assert_eq!(parse_codex_login_status("Logged in using access token"), Some(CodexAuthKind::Other));
        assert_eq!(parse_codex_login_status("Not logged in"), None);
        assert_eq!(parse_codex_login_status(""), None);
        // 钥匙串存储、没有 auth.json：测试里不起 codex，查不到即不算 ChatGPT 登录；有 auth.json 仍以文件为准
        std::fs::write(dir.join("config.toml"), "cli_auth_credentials_store = \"keyring\"\n").unwrap();
        assert_eq!(classify_codex_login(&dir), None);
        std::fs::write(dir.join("auth.json"), r#"{"auth_mode":"chatgpt","tokens":{"access_token":"x"}}"#).unwrap();
        assert_eq!(classify_codex_login(&dir), Some(CodexAuthKind::ChatGpt));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn codex_login_presence_never_reads_token_values() {
        let dir = std::env::temp_dir().join(format!("mesa-codex-presence-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!codex_chatgpt_login_present(&dir), "没有 auth.json");
        std::fs::write(dir.join("auth.json"), r#"{"auth_mode":"chatgpt","tokens":{"access_token":"x","id_token":"y"}}"#).unwrap();
        assert!(codex_chatgpt_login_present(&dir));
        // API Key 模式没有 tokens 段：不算 ChatGPT 登录
        std::fs::write(dir.join("auth.json"), r#"{"OPENAI_API_KEY":"sk-x","tokens":null}"#).unwrap();
        assert!(!codex_chatgpt_login_present(&dir));
        assert_eq!(classify_codex_auth_file(&dir), Some(CodexAuthKind::ApiKeyOnly));
        // 混合态（无 auth_mode 或 auth_mode=apikey 且有非空 OPENAI_API_KEY）：Codex 0.173 实测仍走 API 账户
        assert_eq!(
            classify_codex_auth_json(r#"{"OPENAI_API_KEY":"sk-x","tokens":{"access_token":"x"}}"#),
            Some(CodexAuthKind::MixedApiKeyPrecedence)
        );
        assert_eq!(
            classify_codex_auth_json(r#"{"auth_mode":"apikey","OPENAI_API_KEY":"sk-x","tokens":{"access_token":"x"}}"#),
            Some(CodexAuthKind::MixedApiKeyPrecedence)
        );
        assert_eq!(
            classify_codex_auth_json(r#"{"auth_mode":"chatgpt","OPENAI_API_KEY":"sk-x","tokens":{"access_token":"x"}}"#),
            Some(CodexAuthKind::ChatGpt)
        );
        // UTF-8 BOM 与空态容错
        assert_eq!(
            classify_codex_auth_json("\u{feff}{\"OPENAI_API_KEY\":\"sk-x\"}"),
            Some(CodexAuthKind::ApiKeyOnly)
        );
        assert_eq!(
            classify_codex_auth_json(r#"{"OPENAI_API_KEY":null}"#),
            Some(CodexAuthKind::Other)
        );
        assert_eq!(classify_codex_auth_json("{broken"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agy_usage_maps_only_own_gemini_buckets() {
        let body = serde_json::json!({
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {"id": "gemini-weekly", "remaining_fraction": 0.75, "reset_time": "2026-11-21T22:42:06Z"},
                                {"id": "gemini-5h", "remaining_fraction": 1.0, "reset_time": "2026-11-15T10:00:00Z"},
                                {"id": "gemini-argon-wtu-weekly", "remaining_fraction": 0.6, "reset_time": "2026-11-21T22:42:06Z"}
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {"id": "3p-weekly", "remaining_fraction": 0.1, "reset_time": "2026-11-21T22:42:06Z"},
                                {"id": "unknown-bucket", "remaining_fraction": 0.5}
                            ]
                        }
                    ]
                }
            }
        });
        let w = parse_agy_usage(&body).unwrap();
        assert_eq!(
            w.iter().map(|x| x.window.as_str()).collect::<Vec<_>>(),
            ["five_hour", "weekly", "agy_argon_weekly"]
        );
        assert_eq!(w[0].used_percent.round(), 0.0);
        assert_eq!(w[1].used_percent.round(), 25.0);
        assert_eq!(w[2].used_percent.round(), 40.0);
        assert!(parse_agy_usage(&serde_json::json!({"status": "ERROR"})).is_err());
        let loc_err = parse_agy_usage(&serde_json::json!({
            "status": "ERROR",
            "error": "Your current account is not eligible for Gemini Code Assist for individuals because it is not currently available in your location."
        }))
        .unwrap_err();
        assert!(loc_err.contains("Error 1008"));
        assert_eq!(
            blank_row(AGY_ROW_ID, "agy", None, AGY_CONSOLE_URL).console_url,
            "https://antigravity.google"
        );
        // 兼容直接返回 data.groups 或顶层 groups 的形态
        let direct = serde_json::json!({
            "groups": [{ "buckets": [{ "id": "gemini-5h", "remaining_fraction": 0.5 }] }]
        });
        let w2 = parse_agy_usage(&direct).unwrap();
        assert_eq!(w2.len(), 1);
        assert_eq!(w2[0].window, "five_hour");
        assert_eq!(w2[0].used_percent.round(), 50.0);
    }

    #[test]
    fn agy_usage_cli_prefers_subcommand_from_1_5_22_and_falls_back_cleanly() {
        assert_eq!(agy_usage_args(None), &["--print", "/usage", "--output-format", "json"]);
        assert_eq!(
            agy_usage_args(Some((1, 5, 21))),
            &["--print", "/usage", "--output-format", "json"]
        );
        assert_eq!(agy_usage_args(Some((1, 5, 22))), &["usage", "--output-format", "json"]);
        assert_eq!(agy_usage_args(Some((1, 5, 23))), &["usage", "--output-format", "json"]);
        assert!(!should_fallback_agy_usage_subcmd(true, "{}", ""));
        assert!(!should_fallback_agy_usage_subcmd(false, r#"{"status":"ERROR"}"#, ""));
        assert!(!should_fallback_agy_usage_subcmd(false, "", "Error 1008 not currently available in your location"));
        assert!(should_fallback_agy_usage_subcmd(false, "", "unknown command \"usage\""));
    }
}
