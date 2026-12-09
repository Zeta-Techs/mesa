//! 聊天层多人对话第一期（设计稿 `docs/design-chat-multiparty.md`）：
//! - 房间挂在现有主对话会话上：成员名单落 `session_meta.multiparty_members`，
//!   只读成员气泡与轮次历史落同库伴随表 `multiparty_messages`（不改写任何 CLI 原始会话文件）；
//! - 第一期仅实现案 B：用户 `@` 谁就并发问谁（每人最多 1 轮），不 `@` 时零额外 AI 调用；
//! - 主对话删除时经 `forget_in_tx` 同事务级联清理 `multiparty_messages`。

mod member_call;
#[cfg(test)]
mod tests;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub(crate) const MAX_MEMBERS: usize = 4;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceSessionRef {
    pub agent: String,
    pub session_id: String,
    #[serde(default)]
    pub file_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MultipartyMemberDto {
    pub id: String,
    pub name: String,
    pub agent: String,
    pub profile_id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_session: Option<SourceSessionRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MultipartyMessageDto {
    pub id: String,
    pub turn_id: String,
    /// `user_ask` | `member_reply`
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_model: Option<String>,
    #[serde(default)]
    pub target_names: Vec<String>,
    pub text: String,
    #[serde(default)]
    pub refs: Vec<crate::consult::RefCheck>,
    /// `ok` | `error` | `cancelled`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub how: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub injected_to_host: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MultipartyStateDto {
    pub members: Vec<MultipartyMemberDto>,
    pub messages: Vec<MultipartyMessageDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeakingEligibilityDto {
    pub id: String,
    /// `profile` | `gateway`
    pub kind: String,
    pub agent: String,
    pub name: String,
    pub eligible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultipartyAskReq {
    pub host_agent: String,
    pub host_session_id: String,
    #[serde(default)]
    pub cwd: Option<String>,
    pub question: String,
    pub target_member_ids: Vec<String>,
    #[serde(default)]
    pub host_recent_transcript: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MultipartyAskRes {
    pub turn_id: String,
    pub user_message: MultipartyMessageDto,
    pub replies: Vec<MultipartyMessageDto>,
}

pub(super) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

const MULTIPARTY_DDL: &str = "
CREATE TABLE IF NOT EXISTS multiparty_messages (
  id TEXT PRIMARY KEY,
  host_agent TEXT NOT NULL,
  host_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  role TEXT NOT NULL,
  member_id TEXT,
  member_name TEXT,
  member_agent TEXT,
  member_model TEXT,
  target_names_json TEXT NOT NULL DEFAULT '[]',
  text TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'ok',
  error TEXT,
  how TEXT,
  cost_usd REAL,
  duration_ms INTEGER,
  injected_to_host INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_multiparty_messages_host
  ON multiparty_messages(host_agent, host_session_id, created_at);
";

pub(crate) fn ensure_schema(conn: &Connection) -> Result<(), String> {
    crate::storage::ensure_db_schema_once(conn, "multiparty", |c| {
        c.execute_batch(MULTIPARTY_DDL)
            .map_err(|e| format!("初始化 multiparty_messages 表失败: {e}"))
    })
}

fn open_multiparty_db() -> Result<Connection, String> {
    let conn = crate::sessions::open_db()?;
    ensure_schema(&conn)?;
    Ok(conn)
}

/// 删除主会话时同事务清理伴随的多人对话记录（未建表时静默跳过）
pub(crate) fn forget_in_tx(tx: &rusqlite::Transaction<'_>, agent: &str, session_id: &str) {
    let _ = tx.execute(
        "DELETE FROM multiparty_messages WHERE host_agent=?1 AND host_session_id=?2",
        params![agent, session_id],
    );
}

fn read_members_in(
    conn: &Connection,
    host_agent: &str,
    host_session_id: &str,
) -> Result<Vec<MultipartyMemberDto>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT multiparty_members FROM session_meta WHERE agent=?1 AND session_id=?2",
            params![host_agent, host_session_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("读取多人对话成员失败: {e}"))?;
    let Some(json_str) = raw else {
        return Ok(Vec::new());
    };
    if json_str.trim().is_empty() {
        return Ok(Vec::new());
    }
    Ok(serde_json::from_str(&json_str).unwrap_or_default())
}

fn read_messages_in(
    conn: &Connection,
    host_agent: &str,
    host_session_id: &str,
) -> Result<Vec<MultipartyMessageDto>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, turn_id, role, member_id, member_name, member_agent, member_model,
                    target_names_json, text, refs_json, status, error, how, cost_usd,
                    duration_ms, injected_to_host, created_at
             FROM multiparty_messages
             WHERE host_agent=?1 AND host_session_id=?2
             ORDER BY rowid ASC",
        )
        .map_err(|e| format!("查询多人对话消息失败: {e}"))?;
    let rows = stmt
        .query_map(params![host_agent, host_session_id], |r| {
            let target_json: String = r.get(7)?;
            let text: String = r.get(8)?;
            let refs_json: String = r.get(9)?;
            let error: Option<String> = r.get(11)?;
            let duration: Option<i64> = r.get(14)?;
            let injected: i64 = r.get(15)?;
            Ok(MultipartyMessageDto {
                id: r.get(0)?,
                turn_id: r.get(1)?,
                role: r.get(2)?,
                member_id: r.get(3)?,
                member_name: r.get(4)?,
                member_agent: r.get(5)?,
                member_model: r.get(6)?,
                target_names: serde_json::from_str(&target_json).unwrap_or_default(),
                text: crate::sessions::redact_sensitive_text(&text),
                refs: serde_json::from_str(&refs_json).unwrap_or_default(),
                status: r.get(10)?,
                error: error.map(|e| crate::sessions::redact_sensitive_text(&e)),
                how: r.get(12)?,
                cost_usd: r.get(13)?,
                duration_ms: duration.and_then(|v| u64::try_from(v).ok()),
                injected_to_host: injected != 0,
                created_at: r.get(16)?,
            })
        })
        .map_err(|e| format!("读取多人对话消息失败: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("解析多人对话消息失败: {e}"))?);
    }
    Ok(out)
}

fn validate_and_normalize_members(
    members: Vec<MultipartyMemberDto>,
    profiles: &[crate::profiles::Profile],
    gateways: &[crate::profiles::Gateway],
) -> Result<Vec<MultipartyMemberDto>, String> {
    if members.len() > MAX_MEMBERS {
        return Err(format!("每个对话最多拉入 {MAX_MEMBERS} 位只读成员"));
    }
    let mut seen_ids = HashSet::new();
    let mut seen_names = HashSet::new();
    let mut normalized = Vec::with_capacity(members.len());
    for mut m in members {
        m.id = m.id.trim().to_string();
        m.name = m.name.trim().to_string();
        m.agent = m.agent.trim().to_string();
        m.profile_id = m.profile_id.trim().to_string();
        m.model = m.model.trim().to_string();
        if m.id.is_empty() {
            return Err("成员 ID 不能为空".into());
        }
        if m.name.is_empty() {
            return Err("成员昵称不能为空".into());
        }
        if !seen_ids.insert(m.id.clone()) {
            return Err(format!("成员 ID 重复：{}", m.id));
        }
        let name_key = m.name.to_lowercase();
        if !seen_names.insert(name_key) {
            return Err(format!("成员昵称重复：「{}」，请区分名称以便 @ 点名", m.name));
        }
        // 强制校验只读说话资格（官方登录 agy 与非只读官方 CLI 在此处直接拦截）
        member_call::validate_member_speaking_eligibility(&m, profiles, gateways)?;
        normalized.push(m);
    }
    Ok(normalized)
}

fn save_members_in(
    conn: &Connection,
    host_agent: &str,
    host_session_id: &str,
    members: &[MultipartyMemberDto],
) -> Result<(), String> {
    let json = serde_json::to_string(members).map_err(|e| format!("序列化成员名单失败: {e}"))?;
    conn.execute(
        "INSERT INTO session_meta(agent, session_id, multiparty_members)
         VALUES(?1, ?2, ?3)
         ON CONFLICT(agent, session_id)
         DO UPDATE SET multiparty_members = excluded.multiparty_members",
        params![host_agent, host_session_id, json],
    )
    .map_err(|e| format!("保存多人对话成员失败: {e}"))?;
    Ok(())
}

fn insert_messages_in(
    conn: &mut Connection,
    host_agent: &str,
    host_session_id: &str,
    items: &[&MultipartyMessageDto],
) -> Result<(), String> {
    let tx = conn
        .transaction()
        .map_err(|e| format!("开启事务失败: {e}"))?;
    for m in items {
        let target_json = serde_json::to_string(&m.target_names).unwrap_or_else(|_| "[]".into());
        let refs_json = serde_json::to_string(&m.refs).unwrap_or_else(|_| "[]".into());
        let clean_text = crate::sessions::redact_sensitive_text(&m.text);
        let clean_err = m
            .error
            .as_deref()
            .map(crate::sessions::redact_sensitive_text);
        tx.execute(
            "INSERT INTO multiparty_messages(
               id, host_agent, host_session_id, turn_id, role,
               member_id, member_name, member_agent, member_model,
               target_names_json, text, refs_json, status, error, how,
               cost_usd, duration_ms, injected_to_host, created_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
            params![
                m.id,
                host_agent,
                host_session_id,
                m.turn_id,
                m.role,
                m.member_id,
                m.member_name,
                m.member_agent,
                m.member_model,
                target_json,
                clean_text,
                refs_json,
                m.status,
                clean_err,
                m.how,
                m.cost_usd,
                m.duration_ms.map(|v| v as i64),
                if m.injected_to_host { 1 } else { 0 },
                m.created_at,
            ],
        )
        .map_err(|e| format!("写入多人对话消息失败: {e}"))?;
    }
    tx.commit().map_err(|e| format!("提交多人对话消息失败: {e}"))
}

fn mark_injected_in(
    conn: &mut Connection,
    host_agent: &str,
    host_session_id: &str,
    message_ids: &[String],
) -> Result<usize, String> {
    if message_ids.is_empty() {
        return Ok(0);
    }
    let tx = conn
        .transaction()
        .map_err(|e| format!("开启事务失败: {e}"))?;
    let mut updated = 0usize;
    for id in message_ids {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            continue;
        }
        updated += tx
            .execute(
                "UPDATE multiparty_messages
                 SET injected_to_host = 1
                 WHERE id=?1 AND host_agent=?2 AND host_session_id=?3",
                params![trimmed, host_agent, host_session_id],
            )
            .map_err(|e| format!("更新消息注入状态失败: {e}"))?;
    }
    tx.commit().map_err(|e| format!("提交注入状态失败: {e}"))?;
    Ok(updated)
}

#[tauri::command]
pub async fn multiparty_get_state(
    host_agent: String,
    host_session_id: String,
) -> Result<MultipartyStateDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let agent = host_agent.trim();
        let sid = host_session_id.trim();
        if agent.is_empty() || sid.is_empty() {
            return Ok(MultipartyStateDto {
                members: Vec::new(),
                messages: Vec::new(),
            });
        }
        let conn = open_multiparty_db()?;
        let members = read_members_in(&conn, agent, sid)?;
        let messages = read_messages_in(&conn, agent, sid)?;
        Ok(MultipartyStateDto { members, messages })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn multiparty_set_members(
    host_agent: String,
    host_session_id: String,
    members: Vec<MultipartyMemberDto>,
) -> Result<Vec<MultipartyMemberDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let agent = host_agent.trim().to_string();
        let sid = host_session_id.trim().to_string();
        if agent.is_empty() || sid.is_empty() {
            return Err("主对话尚未生成会话 ID，发送首句后即可保存成员名单".into());
        }
        let profiles = crate::profiles::ProfileStore::new()?.list()?;
        let gateways = crate::gateway_store::load_gateways().unwrap_or_default();
        let normalized = validate_and_normalize_members(members, &profiles, &gateways)?;
        let conn = open_multiparty_db()?;
        save_members_in(&conn, &agent, &sid, &normalized)?;
        Ok(normalized)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn multiparty_speaking_eligibility() -> Result<Vec<SpeakingEligibilityDto>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let profiles = crate::profiles::ProfileStore::new()?.list()?;
        let gateways = crate::gateway_store::load_gateways().unwrap_or_default();
        Ok(member_call::list_speaking_eligibility(&profiles, &gateways))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn multiparty_ask_members(
    app: tauri::AppHandle,
    req: MultipartyAskReq,
) -> Result<MultipartyAskRes, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let agent = req.host_agent.trim().to_string();
        let sid = req.host_session_id.trim().to_string();
        if agent.is_empty() || sid.is_empty() {
            return Err("当前对话尚未就绪，请先启动主对话".into());
        }
        let (roster, prior_messages) = {
            let conn = open_multiparty_db()?;
            (
                read_members_in(&conn, &agent, &sid)?,
                read_messages_in(&conn, &agent, &sid)?,
            )
        };
        let res = member_call::run_ask_members(&app, req, &roster, &prior_messages)?;
        let mut conn = open_multiparty_db()?;
        let mut to_save: Vec<&MultipartyMessageDto> = Vec::with_capacity(1 + res.replies.len());
        to_save.push(&res.user_message);
        for reply in &res.replies {
            to_save.push(reply);
        }
        insert_messages_in(&mut conn, &agent, &sid, &to_save)?;
        Ok(res)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn multiparty_cancel(turn_id: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(member_call::cancel_turn(&turn_id)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn multiparty_mark_injected(
    host_agent: String,
    host_session_id: String,
    message_ids: Vec<String>,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let agent = host_agent.trim();
        let sid = host_session_id.trim();
        if agent.is_empty() || sid.is_empty() || message_ids.is_empty() {
            return Ok(0);
        }
        let mut conn = open_multiparty_db()?;
        mark_injected_in(&mut conn, agent, sid, &message_ids)
    })
    .await
    .map_err(|e| e.to_string())?
}
