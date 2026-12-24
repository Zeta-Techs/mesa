//! 目标：CLI 自己一轮接一轮做，直到完成（2026-12-24 本机假网关实测）。
//!
//! - Codex 0.180.0：`thread/goal/set|get|clear`，变化推 `thread/goal/updated` / `thread/goal/cleared`。设成进行中就立刻自己开跑，
//!   每轮结束马上接下一轮，所以界面必须一直看得见用量、随时能暂停。
//! - Qwen Code 0.31.0：`qwen/control/session/goal/get|control|clear`，变化只通知一声（`goal-changed`）、内容要自己问；
//!   改状态要带上目标编号和版本号，不然会被拒。
//! - 设目标：Codex 在聊天里打 `/goal 要做到的事`；Qwen 用它自己的 `/goal`。其余各家没有这类接口。

use super::extras::{acp_call, acp_session, agent_of, ExtrasPatch};
use super::*;

const CALL_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GoalDto {
    pub objective: String,
    /// active | paused | blocked | limited | complete
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_budget: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u64>,
    /// 停下来的原因（CLI 原话）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Qwen 改状态时要带回去的编号与版本
    #[serde(skip)]
    pub version: Option<(String, u64)>,
}

fn status_of(raw: &str) -> &'static str {
    match raw {
        "active" => "active",
        "complete" => "complete",
        "blocked" => "blocked",
        "usageLimited" | "budgetLimited" | "usage_limited" => "limited",
        _ => "paused",
    }
}

fn clean(v: &Value, key: &str) -> Option<String> {
    let raw = v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
    Some(crate::sessions::redact_sensitive_text(raw).chars().take(600).collect())
}

/// 两家的目标字段名基本一致，用时一家是秒、一家是毫秒
fn parse(goal: &Value) -> Option<GoalDto> {
    let n = |k: &str| goal.get(k).and_then(Value::as_u64);
    Some(GoalDto {
        objective: clean(goal, "objective")?,
        status: status_of(goal.get("status").and_then(Value::as_str).unwrap_or("")),
        tokens_used: n("tokensUsed"),
        token_budget: n("tokenBudget"),
        seconds: n("timeUsedSeconds").or(n("activeTimeMs").map(|ms| ms / 1000)),
        reason: clean(goal, "lastReason"),
        version: goal.get("goalId").and_then(Value::as_str).map(String::from).zip(n("revision")),
    })
}

fn patch(goal: Option<GoalDto>) -> ChannelEvent {
    ChannelEvent::Extras(ExtrasPatch::Goal(goal))
}

/// Codex 的两条通知；清除那条不带 goal
pub(super) fn codex_event(params: &Value) -> ChannelEvent {
    patch(params.get("goal").and_then(parse))
}

fn fetch(ch: &Channel) -> Result<Option<GoalDto>, String> {
    let r = match agent_of(ch).as_str() {
        "codex" => codex_request(ch, "thread/goal/get", |t| json!({ "threadId": t }))?,
        "qwen" => {
            let sid = acp_session(ch)?;
            let r = acp_call(ch, "qwen/control/session/goal/get", json!({ "sessionId": sid }), CALL_TIMEOUT)?;
            r.get("snapshot").cloned().unwrap_or(Value::Null)
        }
        _ => return Ok(None),
    };
    Ok(r.get("goal").and_then(parse))
}

/// 开好 / 接回一段对话、或 Qwen 说目标变了时问一次。旧版没有这个接口，问不到就当没有
pub(super) fn refresh(ch: &Arc<Channel>) {
    let ch = ch.clone();
    std::thread::spawn(move || {
        if let Ok(goal) = fetch(&ch) {
            feed(&ch, vec![patch(goal)]);
        }
    });
}

/// 设目标 / 暂停 / 继续 / 清除
fn control(ch: &Channel, action: &str, objective: &str) -> Result<(), String> {
    match agent_of(ch).as_str() {
        "codex" => {
            let set = |body: Value| {
                codex_request(ch, "thread/goal/set", |t| {
                    let mut p = json!({ "threadId": t });
                    if let (Some(p), Some(b)) = (p.as_object_mut(), body.as_object()) {
                        p.extend(b.clone());
                    }
                    p
                })
            };
            match action {
                "set" => set(json!({ "objective": objective, "status": "active" }))?,
                "pause" => set(json!({ "status": "paused" }))?,
                "resume" => set(json!({ "status": "active" }))?,
                "clear" => codex_request(ch, "thread/goal/clear", |t| json!({ "threadId": t }))?,
                _ => return Err("不认识的操作".into()),
            };
        }
        "qwen" if matches!(action, "pause" | "resume" | "clear") => {
            // 版本号每轮都在涨，动手前现问一次
            let Some((id, revision)) = fetch(ch)?.and_then(|g| g.version) else { return Err("这段对话现在没有目标".into()) };
            let request = json!({ "action": action, "expectedGoalId": id, "expectedRevision": revision });
            acp_call(ch, "qwen/control/session/goal/control", json!({ "sessionId": acp_session(ch)?, "request": request }), CALL_TIMEOUT)?;
        }
        _ => return Err("这家没有目标功能".into()),
    }
    let goal = fetch(ch)?;
    feed(ch, vec![patch(goal)]);
    Ok(())
}

/// 人点了「停止」：目标还写着进行中的话，下次一说话它又会自己接着做（Codex 0.180 实测），一并暂停
pub(super) fn pause_if_active(ch: &Channel) {
    if ch.tracker.lock().is_ok_and(|t| t.snap.extras.goal.as_ref().is_some_and(|g| g.status == "active")) {
        let _ = control(ch, "pause", "");
    }
}

/// 聊天里打的 `/goal …`（Codex）：`pause` / `resume` / `clear` 是操作，其余当作新目标
pub(super) fn slash(ch: &Channel, rest: &str) -> Result<(), String> {
    match rest.trim() {
        "" => Err("在 /goal 后面写上要做到的事，例如：/goal 把测试全部跑通".into()),
        op @ ("pause" | "resume" | "clear") => control(ch, op, ""),
        objective => control(ch, "set", objective),
    }
}

/// 目标条上的按钮：pause | resume | clear
#[tauri::command]
pub async fn chat_channel_goal(tab_id: String, action: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ch = channel_for_tab(&tab_id).ok_or("实时通道不可用")?;
        control(&ch, &action, "")
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn goal_of(ev: ChannelEvent) -> Option<GoalDto> {
        match ev {
            ChannelEvent::Extras(ExtrasPatch::Goal(g)) => g,
            other => panic!("{other:?}"),
        }
    }

    /// Codex 0.180.0 实录
    #[test]
    fn codex_goal_updates_and_clears() {
        let g = goal_of(codex_event(
            &json!({ "threadId": "t", "goal": { "objective": "写完测试", "status": "active", "tokenBudget": null, "tokensUsed": 9595, "timeUsedSeconds": 2 } }),
        ))
        .unwrap();
        assert_eq!((g.objective.as_str(), g.status, g.tokens_used, g.token_budget, g.seconds), ("写完测试", "active", Some(9595), None, Some(2)));
        assert_eq!(goal_of(codex_event(&json!({ "threadId": "t" }))), None);
        assert_eq!(status_of("budgetLimited"), "limited");
    }

    /// Qwen 0.31.0：用时是毫秒，改状态要带编号与版本
    #[test]
    fn qwen_goal_keeps_id_and_revision() {
        let g = parse(&json!({ "goalId": "g1", "revision": 4, "objective": "整理文献", "status": "usage_limited", "activeTimeMs": 61000, "tokensUsed": 12, "lastReason": "到上限了" })).unwrap();
        assert_eq!((g.status, g.seconds, g.reason.as_deref(), g.version), ("limited", Some(61), Some("到上限了"), Some(("g1".into(), 4))));
        assert!(parse(&json!({ "status": "active" })).is_none());
    }
}
