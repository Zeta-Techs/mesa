//! 给导师 / 同门看的「只读围观链接」（2026-12-07）：
//!
//! - **零云端中转**：完全复用手机工作台既有的 `127.0.0.1` 回环监听与 Cloudflare / Tailscale / 自定义 HTTPS 通道；
//! - **最小暴露面**：每条链接严格绑定到**单个已注册项目**，仅存令牌 SHA-256（明文只在创建瞬间返回一次、不落盘）、强制带有效期、随时一键撤销；
//! - **严格只读与全量脱敏**：只返回该项目的进度概览、安全白名单内的文本文件预览（复用 `resolve_safe_project_file`，拒读 `.env`/私钥/`keys.json`）与近期项目讨论摘录；永不暴露本机绝对路径、其他项目、密钥、终端或审批能力，所有出站文本均过 `redact_sensitive_text`；
//! - **批注仅入待审队列**：开启批注时，导师/同门留下的意见按频率限流（每链接 10 分钟最多 10 条）进入 `pending` 队列并通知桌面端，由项目作者自己决定复制给 AI 还是忽略，绝不自动改文件或触发 AI。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;

const SHARES_FILE: &str = "guest-shares.json";
const LOCK_NAME: &str = "guest-shares";
const MAX_ACTIVE_SHARES: usize = 16;
const MAX_COMMENTS_PER_SHARE: usize = 50;
const MAX_FILE_READ_BYTES: usize = 256 * 1024;
const COMMENT_WINDOW: Duration = Duration::from_secs(600);
const MAX_COMMENTS_PER_WINDOW: usize = 10;

pub(crate) const GUEST_HTML: &str = include_str!("../resources/guest-share/index.html");
pub(crate) const GUEST_JS: &str = include_str!("../resources/guest-share/app.js");
pub(crate) const GUEST_CSS: &str = include_str!("../resources/guest-share/app.css");
pub(crate) const GUEST_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestCommentRecord {
    pub id: String,
    pub author: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_title: Option<String>,
    pub body: String,
    pub created_at: String,
    /// "pending" | "applied" | "dismissed"
    #[serde(default = "default_comment_status")]
    pub status: String,
}

fn default_comment_status() -> String {
    "pending".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GuestShareRecord {
    id: String,
    label: String,
    project_path: String,
    project_name: String,
    token_hash: String,
    created_at: String,
    expires_at: String,
    #[serde(default = "default_true")]
    allow_comments: bool,
    #[serde(default)]
    comments: Vec<GuestCommentRecord>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGuestShares {
    #[serde(default)]
    shares: Vec<GuestShareRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestShareDto {
    pub id: String,
    pub label: String,
    pub project_path: String,
    pub project_name: String,
    pub created_at: String,
    pub expires_at: String,
    pub expired: bool,
    pub allow_comments: bool,
    pub pending_comments: usize,
    pub comments: Vec<GuestCommentRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestShareCreatedDto {
    pub share: GuestShareDto,
    pub share_url: String,
    pub is_public_url: bool,
    pub qr_svg: Option<String>,
}

fn shares_path() -> Result<PathBuf, String> {
    crate::storage::config_root()
        .map(|r| r.join(SHARES_FILE))
        .ok_or_else(|| "无法确定 Mesa 配置目录".to_string())
}

fn load_store() -> StoredGuestShares {
    let Ok(path) = shares_path() else {
        return StoredGuestShares::default();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return StoredGuestShares::default();
    };
    match serde_json::from_str::<StoredGuestShares>(&raw) {
        Ok(s) => s,
        Err(_) => {
            let corrupt = path.with_extension(format!("corrupt-{}", chrono::Local::now().timestamp()));
            let _ = fs::rename(&path, corrupt);
            StoredGuestShares::default()
        }
    }
}

fn with_store_mut<T>(
    f: impl FnOnce(&mut StoredGuestShares) -> Result<T, String>,
) -> Result<T, String> {
    let _lock = crate::storage::config_lock(LOCK_NAME)?;
    let path = shares_path()?;
    let mut store = load_store();
    let out = f(&mut store)?;
    let bytes = serde_json::to_vec_pretty(&store)
        .map_err(|e| format!("序列化只读围观链接配置失败: {e}"))?;
    crate::storage::atomic_write(&path, &bytes, true)?;
    Ok(out)
}

fn is_expired_at(expires_at: &str, now_utc: chrono::DateTime<chrono::Utc>) -> bool {
    chrono::DateTime::parse_from_rfc3339(expires_at)
        .map(|dt| dt.with_timezone(&chrono::Utc) <= now_utc)
        .unwrap_or(true)
}

fn to_dto(rec: &GuestShareRecord) -> GuestShareDto {
    let now = chrono::Utc::now();
    let pending_comments = rec
        .comments
        .iter()
        .filter(|c| c.status == "pending")
        .count();
    GuestShareDto {
        id: rec.id.clone(),
        label: rec.label.clone(),
        project_path: rec.project_path.clone(),
        project_name: rec.project_name.clone(),
        created_at: rec.created_at.clone(),
        expires_at: rec.expires_at.clone(),
        expired: is_expired_at(&rec.expires_at, now),
        allow_comments: rec.allow_comments,
        pending_comments,
        comments: rec.comments.clone(),
    }
}

fn find_valid_share_by_token(token: &str) -> Result<GuestShareRecord, (u16, String)> {
    let clean = token.trim();
    if clean.len() < 16 || clean.len() > 128 {
        return Err((401, "访问凭证无效或已缺失".into()));
    }
    let want_hash = crate::mobile_workbench::sha256_hex(clean);
    let store = load_store();
    let Some(rec) = store
        .shares
        .into_iter()
        .find(|s| crate::mobile_workbench::ct_eq(&s.token_hash, &want_hash))
    else {
        return Err((404, "该只读围观链接不存在或已被作者撤销".into()));
    };
    if is_expired_at(&rec.expires_at, chrono::Utc::now()) {
        return Err((410, "该只读围观链接已过期，请联系作者重新生成".into()));
    }
    if crate::mobile_workbench::verify_registered_project(&rec.project_path).is_err() {
        return Err((404, "对应项目已从 Mesa 移除，链接已自动失效".into()));
    }
    Ok(rec)
}

fn comment_rate_limiter() -> &'static Mutex<HashMap<String, Vec<Instant>>> {
    static LIMITER: OnceLock<Mutex<HashMap<String, Vec<Instant>>>> = OnceLock::new();
    LIMITER.get_or_init(Default::default)
}

fn check_comment_rate_limit(share_id: &str) -> Result<(), String> {
    let mut map = comment_rate_limiter()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    let slots = map.entry(share_id.to_string()).or_default();
    slots.retain(|&t| now.saturating_duration_since(t) < COMMENT_WINDOW);
    if slots.len() >= MAX_COMMENTS_PER_WINDOW {
        return Err("提交过于频繁，请稍候几分钟后再补充批注".into());
    }
    slots.push(now);
    Ok(())
}

fn step_status_meta(state: &str, saved: bool) -> (&'static str, &'static str) {
    if saved || state == "saved" {
        return ("已保存", "done");
    }
    match state {
        "working" => ("进行中", "active"),
        "review" => ("待评审", "active"),
        "confirm" => ("待确认", "active"),
        "failed" => ("需处理", ""),
        _ => ("未开始", ""),
    }
}

/// HTTP `GET /api/guest/overview`：仅返回当前链接绑定的单个项目的脱敏只读进度、安全文件列表与批注
pub(crate) fn api_overview(token: &str) -> Result<serde_json::Value, (u16, String)> {
    let rec = find_valid_share_by_token(token)?;
    let ov = crate::assistant_state::project_overview(&rec.project_path)
        .map_err(|e| (500, format!("读取项目概况失败: {e}")))?;

    let steps: Vec<serde_json::Value> = ov
        .steps
        .iter()
        .map(|s| {
            let (status_label, status_tone) = step_status_meta(&s.state, s.saved);
            let summary = if s.human_total > 0 {
                format!("人工确认项 {}/{}", s.human_done, s.human_total)
            } else if !s.brief_state.trim().is_empty() {
                crate::sessions::redact_sensitive_text(&s.brief_state)
            } else {
                String::new()
            };
            serde_json::json!({
                "id": s.workspace_name,
                "title": crate::sessions::redact_sensitive_text(&s.name),
                "statusLabel": status_label,
                "statusTone": status_tone,
                "summary": summary,
            })
        })
        .collect();

    let files: Vec<String> = crate::assistant_state::list_files(&rec.project_path, None, None, 120)
        .map(|res| {
            res.entries
                .into_iter()
                .map(|e| e.path)
                .filter(|rel| {
                    crate::mobile_workbench::resolve_safe_project_file(&rec.project_path, rel).is_ok()
                })
                .collect()
        })
        .unwrap_or_default();

    let recent_qa: Vec<serde_json::Value> =
        crate::project_assistant::assistant_log_read_sync(&rec.project_path)
            .unwrap_or_default()
            .into_iter()
            .filter(|t| !t.question.trim().is_empty() && !t.answer.trim().is_empty())
            .rev()
            .take(8)
            .map(|t| {
                let ans = crate::sessions::redact_sensitive_text(&t.answer);
                let clipped_ans: String = ans.chars().take(600).collect();
                serde_json::json!({
                    "at": t.at,
                    "question": crate::sessions::redact_sensitive_text(&t.question),
                    "answer": clipped_ans,
                })
            })
            .collect();

    let summary_text = {
        let mut parts = Vec::new();
        if let Some(topic) = ov.topic.as_deref().filter(|s| !s.trim().is_empty()) {
            parts.push(format!("课题：{}", crate::sessions::redact_sensitive_text(topic)));
        }
        if !ov.progress_summary.trim().is_empty() {
            parts.push(crate::sessions::redact_sensitive_text(&ov.progress_summary));
        }
        parts.join("\n")
    };

    Ok(serde_json::json!({
        "ok": true,
        "label": rec.label,
        "projectName": crate::sessions::redact_sensitive_text(&ov.name),
        "expiresAt": rec.expires_at,
        "summary": summary_text,
        "steps": steps,
        "files": files,
        "recentQa": recent_qa,
        "allowComments": rec.allow_comments,
        "comments": rec.comments,
    }))
}

/// HTTP `GET /api/guest/file?path=...`：严格只读绑定项目内的非敏感文本文件并做全量脱敏
pub(crate) fn api_read_file(token: &str, rel_path: &str) -> Result<serde_json::Value, (u16, String)> {
    let rec = find_valid_share_by_token(token)?;
    let target = crate::mobile_workbench::resolve_safe_project_file(&rec.project_path, rel_path)
        .map_err(|e| (403, e))?;
    let mut f = fs::File::open(&target).map_err(|_| (404, "文件不存在或无法读取".into()))?;
    let mut buf = Vec::new();
    let _ = f
        .by_ref()
        .take((MAX_FILE_READ_BYTES + 1) as u64)
        .read_to_end(&mut buf);
    let truncated = buf.len() > MAX_FILE_READ_BYTES;
    if truncated {
        buf.truncate(MAX_FILE_READ_BYTES);
    }
    if buf.iter().take(4096).any(|&b| b == 0) {
        return Err((415, "该文件为二进制内容，只读围观页暂仅支持文本与 Markdown 预览".into()));
    }
    let raw = String::from_utf8_lossy(&buf);
    let text = crate::sessions::redact_sensitive_text(&raw);
    Ok(serde_json::json!({
        "ok": true,
        "path": rel_path,
        "text": text,
        "truncated": truncated,
    }))
}

/// HTTP `POST /api/guest/comment`：收集导师/同门批注进待审队列（绝不自动执行）
pub(crate) fn api_add_comment(
    app: Option<&tauri::AppHandle>,
    token: &str,
    body: &serde_json::Value,
) -> Result<serde_json::Value, (u16, String)> {
    let rec = find_valid_share_by_token(token)?;
    if !rec.allow_comments {
        return Err((403, "作者已关闭该围观链接的批注功能".into()));
    }
    check_comment_rate_limit(&rec.id).map_err(|e| (429, e))?;

    let raw_body = body
        .get("body")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if raw_body.is_empty() {
        return Err((400, "批注内容不能为空".into()));
    }
    let clean_body: String = crate::sessions::redact_sensitive_text(raw_body)
        .chars()
        .take(1000)
        .collect();
    let author_raw = body
        .get("author")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("访客");
    let clean_author: String = crate::sessions::redact_sensitive_text(author_raw)
        .chars()
        .take(32)
        .collect();
    let ref_title = body
        .get("refTitle")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            crate::sessions::redact_sensitive_text(s)
                .chars()
                .take(160)
                .collect::<String>()
        });

    let comment = GuestCommentRecord {
        id: uuid::Uuid::new_v4().simple().to_string(),
        author: clean_author,
        ref_title,
        body: clean_body,
        created_at: chrono::Local::now().to_rfc3339(),
        status: "pending".into(),
    };
    let comment_out = comment.clone();

    with_store_mut(|store| {
        let Some(target) = store.shares.iter_mut().find(|s| s.id == rec.id) else {
            return Err("该链接已被撤销".into());
        };
        if target.comments.len() >= MAX_COMMENTS_PER_SHARE {
            return Err(format!("单条围观链接最多保留 {MAX_COMMENTS_PER_SHARE} 条批注"));
        }
        target.comments.push(comment);
        Ok(())
    })
    .map_err(|e| (409, e))?;

    if let Some(handle) = app {
        let _ = handle.emit("guest-share-updated", ());
    }
    Ok(serde_json::json!({ "ok": true, "comment": comment_out }))
}

fn clamp_ttl_hours(hours: u32) -> u32 {
    hours.clamp(1, 24 * 30)
}

// ===== Tauri 命令 =====

#[tauri::command]
pub async fn guest_share_list(
    project_path: Option<String>,
) -> Result<Vec<GuestShareDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = load_store();
        let filter = project_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(crate::sessions::expand_tilde);
        let mut out: Vec<GuestShareDto> = store
            .shares
            .iter()
            .filter(|s| match &filter {
                Some(fp) => crate::paths::same_path(&s.project_path, fp),
                None => true,
            })
            .map(to_dto)
            .collect();
        out.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn guest_share_create(
    app: tauri::AppHandle,
    project_path: String,
    label: String,
    ttl_hours: Option<u32>,
    allow_comments: Option<bool>,
) -> Result<GuestShareCreatedDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let proj = crate::mobile_workbench::verify_registered_project(&project_path)?;
        let ttl = clamp_ttl_hours(ttl_hours.unwrap_or(72));
        let clean_label: String = label
            .trim()
            .chars()
            .take(60)
            .collect();
        let final_label = if clean_label.is_empty() {
            format!("{} 只读围观", proj.name)
        } else {
            clean_label
        };
        let token = crate::mobile_workbench::new_random_token();
        let token_hash = crate::mobile_workbench::sha256_hex(&token);
        let now_local = chrono::Local::now();
        let expires = now_local + chrono::Duration::hours(i64::from(ttl));

        let record = GuestShareRecord {
            id: uuid::Uuid::new_v4().simple().to_string(),
            label: final_label,
            project_path: proj.path.clone(),
            project_name: proj.name.clone(),
            token_hash,
            created_at: now_local.to_rfc3339(),
            expires_at: expires.to_rfc3339(),
            allow_comments: allow_comments.unwrap_or(true),
            comments: Vec::new(),
        };

        let dto = with_store_mut(|store| {
            let now_utc = chrono::Utc::now();
            store.shares.retain(|s| !is_expired_at(&s.expires_at, now_utc));
            if store.shares.len() >= MAX_ACTIVE_SHARES {
                return Err(format!(
                    "最多同时保留 {MAX_ACTIVE_SHARES} 条有效围观链接，请先撤销不再使用的旧链接"
                ));
            }
            let out = to_dto(&record);
            store.shares.push(record);
            Ok(out)
        })?;

        let (base_url, is_public_url) = match crate::mobile_workbench::current_public_url_fast() {
            Some(pub_url) => (pub_url.trim_end_matches('/').to_string(), true),
            None => (
                crate::mobile_workbench::current_local_url_fast()
                    .unwrap_or_else(|| "http://127.0.0.1:<端口>".into()),
                false,
            ),
        };
        // 令牌放在 URL fragment (#<token>)：不进入外部隧道/代理访问日志与 Referer 头
        let share_url = format!("{base_url}/guest#{token}");
        let qr_svg = if is_public_url {
            crate::mobile_workbench::qr_svg(&share_url)
        } else {
            None
        };
        let _ = app.emit("guest-share-updated", ());
        Ok(GuestShareCreatedDto {
            share: dto,
            share_url,
            is_public_url,
            qr_svg,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn guest_share_revoke(
    app: tauri::AppHandle,
    share_id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_store_mut(|store| {
            store.shares.retain(|s| s.id != share_id);
            Ok(())
        })?;
        let _ = app.emit("guest-share-updated", ());
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn guest_share_mark_comment(
    app: tauri::AppHandle,
    share_id: String,
    comment_id: String,
    status: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !matches!(status.as_str(), "pending" | "applied" | "dismissed") {
            return Err("不支持的批注状态".into());
        }
        with_store_mut(|store| {
            let Some(share) = store.shares.iter_mut().find(|s| s.id == share_id) else {
                return Err("未找到对应的围观链接".into());
            };
            let Some(comment) = share.comments.iter_mut().find(|c| c.id == comment_id) else {
                return Err("未找到对应的批注".into());
            };
            comment.status = status;
            Ok(())
        })?;
        let _ = app.emit("guest-share-updated", ());
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ttl_and_expiration_enforce_bounds() {
        assert_eq!(clamp_ttl_hours(0), 1);
        assert_eq!(clamp_ttl_hours(72), 72);
        assert_eq!(clamp_ttl_hours(9999), 720);

        let now = chrono::Utc::now();
        let past = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let future = (now + chrono::Duration::hours(2)).to_rfc3339();
        assert!(is_expired_at(&past, now));
        assert!(!is_expired_at(&future, now));
        assert!(is_expired_at("not-a-timestamp", now));
    }

    #[test]
    fn comment_rate_limit_caps_bursts_per_share() {
        let id = format!("share-rate-{}", uuid::Uuid::new_v4().simple());
        for _ in 0..MAX_COMMENTS_PER_WINDOW {
            assert!(check_comment_rate_limit(&id).is_ok());
        }
        assert!(check_comment_rate_limit(&id).is_err());
    }
}
