//! 连对话一起退回到某一句之前（2026-12-24 本机假网关实测）：退回之后模型看不到那一句和它后面的内容。
//!
//! - Claude Code 2.1.357：控制请求 `rewind_conversation`，一次只肯退最后一句，要从尾巴一句句往回退；不写进会话文件。
//! - Codex 0.180.0：`thread/revert`，换一个新的记录文件。
//! - Grok Build 1.0.116：`_x.ai/rewind/execute`（`conversation_only`）。
//! - Qwen Code 0.31.0：`qwen/control/session/rewind`。
//! - CodeBuddy Code 2.191.5：`_codebuddy.ai/session/rollback`，不写进会话文件。
//!
//! OpenCode 1.x 的 `/revert` 会自己把文件也改回去，绕过 Mesa 逐个勾选和回退前备份，不接；
//! Kimi、Gemini、Antigravity、Cursor 没有接口。文件由 `turn_checkpoints.rs` 另管，这里一律只动对话。

use super::extras::{acp_call, acp_session, ExtrasPatch};
use super::*;
use crate::sessions::PromptRef;

const CALL_TIMEOUT: Duration = Duration::from_secs(15);

/// 会话文件看不出退回过的两家：发下一句之前由 Mesa 遮住
fn hide(ch: &Arc<Channel>, path: &Path, from: u64) {
    let weak = Arc::downgrade(ch);
    let alive = move || {
        weak.upgrade().is_some_and(|c| {
            !c.stop.load(Ordering::Acquire) && c.tracker.lock().is_ok_and(|t| t.snap.connection == Some("connected"))
        })
    };
    crate::sessions::hide_until_next(path, from, Box::new(alive));
}

fn claude(ch: &Arc<Channel>, path: &Path, list: &[PromptRef]) -> Result<(), String> {
    let mut gone = None;
    let mut why = String::new();
    // 途中插进去的话跟着它那一轮走，不单独退
    for (i, p) in list.iter().enumerate().rev().filter(|(_, p)| !p.mid_turn) {
        let r = claude_native::call_control(ch, json!({ "subtype": "rewind_conversation", "target_message_uuid": p.key }));
        match r.map(|r| r.pointer("/response/response").cloned().unwrap_or(Value::Null)) {
            Ok(r) if r.get("rewound").and_then(Value::as_bool) == Some(true) => gone = Some((i, p.at)),
            // 斜杠命令这类记录不算一句话，它不认；跳过接着往前
            Ok(r) => {
                why = match r.get("reason").and_then(Value::as_str) {
                    Some("target_not_found") => "它不认得这一句，多半已经被压缩掉了".into(),
                    Some("stale_target") => "它只肯从最后一句往回退".into(),
                    _ => r.get("error").and_then(Value::as_str).unwrap_or("它没有照做").to_string(),
                }
            }
            Err(e) => {
                why = e;
                break;
            }
        }
    }
    if let Some((i, at)) = gone {
        hide(ch, path, at);
        if i > 0 {
            feed(ch, vec![ChannelEvent::Extras(ExtrasPatch::Rewound)]);
        }
    }
    match gone {
        Some((0, _)) => Ok(()),
        Some(_) => Err(format!("只退掉了后面几句，没能退到这一句：{why}")),
        None => Err(why),
    }
}

fn rewind(ch: &Arc<Channel>, text: &str, message_id: Option<&str>, later_same: usize) -> Result<(), String> {
    let (agent, path) = {
        let t = ch.tracker.lock().map_err(|_| "实时通道不可用")?;
        if is_open(&t.snap.turn) {
            return Err("这一轮还没结束，等它结束或先停止再退回".into());
        }
        (t.snap.agent.clone(), t.snap.transcript_path.clone().ok_or("还没找到这段对话的记录")?)
    };
    if !matches!(agent.as_str(), "claude-code" | "codex" | "grok" | "qwen" | "codebuddy") {
        return Err("这家没有退回对话的接口".into());
    }
    let file = PathBuf::from(path);
    let list = crate::sessions::prompts_from(&agent, &file, text, message_id, later_same)?;
    let target = &list[0];
    if target.mid_turn {
        return Err("这一句是生成途中插进去的，没法单独退回；请退回到那一轮开头的那句".into());
    }
    let acp = |method: &str, mut params: Value, done: &str| -> Result<(), String> {
        params["sessionId"] = json!(acp_session(ch)?);
        let r = acp_call(ch, method, params, CALL_TIMEOUT)?;
        match r.get(done).and_then(Value::as_bool) {
            Some(true) => Ok(()),
            _ => Err(crate::sessions::redact_sensitive_text(r.get("error").and_then(Value::as_str).unwrap_or("它没有照做"))),
        }
    };
    let failed = |e: String| format!("没能退回对话：{e}");
    match agent.as_str() {
        "claude-code" => claude(ch, &file, &list).map_err(failed)?,
        "codex" => {
            let r = codex_request(ch, "thread/revert", |t| json!({ "threadId": t, "beforeTurnId": target.key })).map_err(failed)?;
            let got = |p: &str| r.pointer(p).and_then(Value::as_str).map(String::from);
            if let (Some(id), Some(p)) = (got("/thread/id"), got("/thread/path")) {
                feed(ch, vec![ChannelEvent::Session { id, path: Some(p), source: None }]);
            }
        }
        "grok" => {
            let index: u64 = target.key.parse().map_err(|_| "没认出这是第几句")?;
            let params = json!({ "targetPromptIndex": index, "mode": "conversation_only", "force": true });
            acp("_x.ai/rewind/execute", params, "success").map_err(failed)?;
        }
        "qwen" => {
            let params = json!({ "promptId": target.key, "rewindFiles": false });
            acp("qwen/control/session/rewind", params, "success").map_err(failed)?;
        }
        _ => {
            let params = json!({ "targetMessageId": target.key, "files": false, "reason": "resend_edit" });
            acp("_codebuddy.ai/session/rollback", params, "applied").map_err(failed)?;
            hide(ch, &file, target.at);
        }
    }
    feed(ch, vec![ChannelEvent::Extras(ExtrasPatch::Rewound)]);
    context_usage::poll_total(ch);
    Ok(())
}

/// 「回退到此步」勾了「对话也退回」：`later_same` = 后面还有几句一模一样的提问
#[tauri::command]
pub async fn chat_channel_rewind(
    tab_id: String,
    text: String,
    message_id: Option<String>,
    later_same: usize,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ch = channel_for_tab(&tab_id).ok_or("实时通道不可用，请先接回这段对话")?;
        rewind(&ch, &text, message_id.as_deref(), later_same)
    })
    .await
    .map_err(|e| e.to_string())?
}
