//! ACP 标准之外、各家自己加的请求（2026-12-24）：方案写好了等人点头、Cursor 的几个扩展方法、CodeBuddy 提问的答案。
//!
//! 「方案写好了，要不要开工」各家发法不同（除 Gemini、Cursor 外都是本机假网关实测），这里收成同一张方案卡（工具名 ExitPlanMode）：
//! - Kimi 2.11：普通审批，标题 `ExitPlanMode`，正文第一段是「Plan saved to: 路径」加方案全文；有几种做法时每种一个 allow_once；
//! - Qwen 0.31：普通审批，`_meta.toolName = exit_plan_mode`，`rawInput.plan`；
//! - CodeBuddy 2.191：普通审批，参数是空的，方案在 `_meta["codebuddy.ai/plan"]`；
//! - Gemini 0.74：普通审批，只有标题里的方案文件路径（按安装包里的代码写）；
//! - Grok 1.0.116：`_x.ai/exit_plan_mode {planContent}`，回 `approved` / `request_changes` + `feedback` / `abandoned`，
//!   回「不支持」整轮就被取消；
//! - Cursor 2026.12.23：`cursor/create_plan`，不接它就自己当成同意了（本机没登录，按安装包里的代码写）。
//!
//! 对方案的意见：Grok、Cursor 随回包带走；其余几家的审批回包带不了话，拒绝后这一轮就结束，意见当下一句发（`after_turn`）。

use super::acp::{content_text, parse_plan_update, tool_input, write_line, writer_of, CHOICE_PREFIX};
use super::*;

const LEAVE_LABEL: &str = "结束计划模式，先不开工";
const LEAVE_ID: &str = "acp:mesa_leave_plan";

#[derive(Debug, Default, PartialEq)]
pub(super) struct PlanExit {
    text: Option<String>,
    path: Option<String>,
    choices: Vec<ApprovalChoiceDto>,
}

/// 不走 session/request_permission 的方案确认（Grok、Cursor）还没答的
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum PlanVia {
    Grok,
    Cursor,
}

fn choice(id: String, label: &str, kind: &'static str) -> ApprovalChoiceDto {
    ApprovalChoiceDto { id, label: label.to_string(), kind, ..Default::default() }
}

/// 这条审批是不是「方案写好了」
pub(super) fn plan_exit(params: &Value) -> Option<PlanExit> {
    let call = params.get("toolCall")?;
    let meta = |k: &str| call.get("_meta").and_then(|m| m.get(k)).and_then(Value::as_str);
    let title = call.get("title").and_then(Value::as_str).unwrap_or("");
    let gemini = title.strip_prefix("Requesting plan approval for: ");
    let named = [meta("codebuddy.ai/toolName"), meta("toolName"), Some(title)];
    let is_exit = |n: &str| n.replace('_', "").eq_ignore_ascii_case("exitplanmode");
    if gemini.is_none() && !named.into_iter().flatten().any(is_exit) {
        return None;
    }
    let input = tool_input(call);
    let mut plan = PlanExit {
        text: meta("codebuddy.ai/plan").or_else(|| input.get("plan").and_then(Value::as_str)).map(String::from),
        path: meta("codebuddy.ai/planFilePath").or(gemini).map(String::from),
        choices: Vec::new(),
    };
    if let Some(path) = gemini {
        plan.text = read_plan_file(path);
    } else if plan.text.is_none() {
        // Kimi：第二段是「Requesting approval to …」，不是方案
        let body = call.get("content").and_then(|c| c.get(0)).and_then(content_text).unwrap_or_default();
        match body.strip_prefix("Plan saved to: ").and_then(|r| r.split_once('\n')) {
            Some((path, text)) => {
                plan.path = Some(path.trim().to_string());
                plan.text = Some(text.trim_start().to_string());
            }
            None => plan.text = Some(body),
        }
    }
    plan.text = plan.text.filter(|t| !t.trim().is_empty());

    let options = params.get("options").and_then(Value::as_array).cloned().unwrap_or_default();
    let of = |o: &Value, k: &str| o.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    // Qwen 的两个「同意」差在之后用哪档权限，Mesa 自己接着设，不拿来让人挑
    let ways: Vec<&Value> =
        options.iter().filter(|o| o["kind"] == "allow_once" && o["optionId"] != "restore_previous").collect();
    let leave = options.iter().find(|o| {
        let id = of(o, "optionId");
        id == "reject_and_exit_plan" || id == "plan_reject_and_exit"
    });
    if ways.len() > 1 {
        plan.choices.extend(ways.iter().map(|o| choice(format!("{CHOICE_PREFIX}{}", of(o, "optionId")), &of(o, "name"), "allow")));
    } else if leave.is_some() {
        plan.choices.push(choice("allow".into(), "按方案开工", "allow"));
    }
    if let Some(o) = leave {
        plan.choices.push(choice("deny".into(), "先不开工", "deny"));
        plan.choices.push(choice(format!("{CHOICE_PREFIX}{}", of(o, "optionId")), LEAVE_LABEL, "deny"));
    }
    Some(plan)
}

/// Gemini 只给方案文件的路径：只读 Markdown，超长的不读
fn read_plan_file(path: &str) -> Option<String> {
    let p = Path::new(path.trim());
    let small = std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() <= PLAN_CAP as u64);
    let md = p.extension().is_some_and(|e| e.eq_ignore_ascii_case("md"));
    (small && md).then(|| std::fs::read_to_string(p).ok()).flatten()
}

/// 出一张方案卡，等人点头
pub(super) fn ask_plan(ch: &Channel, key: String, call_id: Option<&str>, plan: PlanExit) {
    let mut events = vec![ChannelEvent::ApprovalAsked {
        request_id: Some(key.clone()),
        call_id: call_id.map(String::from),
        name: Some("ExitPlanMode".into()),
        input: json!({ "plan": plan.text, "planFilePath": plan.path }),
        replyable: true,
        detail: None,
    }];
    if !plan.choices.is_empty() {
        events.push(ChannelEvent::ApprovalChoices { request_id: key, choices: plan.choices });
    }
    feed(ch, events);
}

/// 经 session/request_permission 答完方案之后：同意了就不再是只讨论；有意见的等这一轮结束当下一句发
pub(super) fn plan_answered(ch: &Channel, decision: &str, message: Option<&str>) {
    let Ok(mut st) = ch.acp.lock() else { return };
    match message.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) if decision == "deny" => st.after_turn = Some(m.to_string()),
        _ if decision != "deny" => st.discuss = false,
        _ => {}
    }
}

/// Grok / Cursor 的方案确认按各自形状回；`false` = 不是这两家的，照普通审批答
pub(super) fn reply_plan(ch: &Channel, key: &str, decision: &str, message: Option<&str>) -> Result<bool, String> {
    let Some((id, via)) = ch.acp.lock().map_err(|_| "实时通道已关闭")?.plans.remove(key) else { return Ok(false) };
    let writer = writer_of(ch)?;
    write_line(&writer, &json!({ "jsonrpc": "2.0", "id": id, "result": plan_reply(via, decision, message) }))?;
    if decision != "deny" {
        plan_answered(ch, decision, None);
    }
    feed(ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(key.to_string()) }]);
    Ok(true)
}

fn plan_reply(via: PlanVia, decision: &str, message: Option<&str>) -> Value {
    let said = message.map(str::trim).filter(|m| !m.is_empty());
    match (via, decision) {
        (PlanVia::Grok, LEAVE_ID) => json!({ "outcome": "abandoned" }),
        (PlanVia::Grok, "deny") => json!({ "outcome": "request_changes", "feedback": said }),
        (PlanVia::Grok, _) => json!({ "outcome": "approved" }),
        (PlanVia::Cursor, "deny") => json!({ "outcome": { "outcome": "rejected", "reason": said.unwrap_or("User rejected the plan") } }),
        (PlanVia::Cursor, _) => json!({ "outcome": { "outcome": "accepted" } }),
    }
}

/// 停下这一轮：还挂着的方案确认按作废回
pub(super) fn cancel_plans(ch: &Channel) -> Vec<ChannelEvent> {
    let Some((stale, writer)) = ch.acp.lock().ok().map(|mut s| {
        s.after_turn = None;
        std::mem::take(&mut s.plans)
    }).zip(writer_of(ch).ok()) else {
        return Vec::new();
    };
    let done = |(key, (id, via)): (String, (Value, PlanVia))| {
        let body = match via {
            PlanVia::Grok => json!({ "outcome": "cancelled" }),
            PlanVia::Cursor => json!({ "outcome": { "outcome": "cancelled" } }),
        };
        let _ = write_line(&writer, &json!({ "jsonrpc": "2.0", "id": id, "result": body }));
        ChannelEvent::ApprovalResolved { request_id: Some(key) }
    };
    stale.into_iter().map(done).collect()
}

/// CodeBuddy 提问的答案：先用它自己的方法带着答案解开等待，再把那条审批收掉（顺序不能反，光收审批会一直卡住）
pub(super) fn resolve_codebuddy(ch: &Channel, ask: &Value, body: Value) -> Result<(), String> {
    let writer = writer_of(ch)?;
    let option = if body["decision"] == "allow" { "allow" } else { "reject" };
    let mut params = json!({ "sessionId": ask["session"], "toolCallId": ask["call"] });
    if let (Some(p), Value::Object(b)) = (params.as_object_mut(), body) {
        p.extend(b);
    }
    let msg = ch.acp.lock().map_err(|_| "实时通道已关闭")?.request("_codebuddy.ai/resolveInterruption", params).1;
    write_line(&writer, &msg)?;
    write_line(&writer, &acp::selected(&ask["rpc"], option))
}

/// 各家自己的请求；`false` = 不认识，回「不支持」
pub(super) fn request(ch: &Channel, writer: &Mutex<TcpStream>, key: String, method: &str, id: &Value, p: &Value) -> bool {
    let call_id = p.get("toolCallId").and_then(Value::as_str);
    let text = |k: &str| p.get(k).and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(String::from);
    let via = match method {
        "_x.ai/exit_plan_mode" | "x.ai/exit_plan_mode" => PlanVia::Grok,
        "cursor/create_plan" => PlanVia::Cursor,
        "cursor/update_todos" => {
            let entries = ch.acp.lock().map(|mut s| merge_todos(&mut s.todos, p)).unwrap_or_default();
            feed(ch, vec![ChannelEvent::Plan(entries)]);
            let _ = write_line(writer, &json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
            return true;
        }
        "cursor/task" | "cursor/generate_image" => {
            if let (Some(call), Some(file)) = (call_id, text("filePath")) {
                feed(ch, vec![ChannelEvent::LiveToolOutput { call_id: call.into(), text: file, replace: true }]);
            }
            let _ = write_line(writer, &json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
            return true;
        }
        _ => return false,
    };
    let mut plan = PlanExit { text: text("planContent").or_else(|| text("plan")).or_else(|| text("overview")), ..Default::default() };
    if via == PlanVia::Grok {
        plan.choices = vec![
            choice("allow".into(), "按方案开工", "allow"),
            choice("deny".into(), "先不开工", "deny"),
            choice(LEAVE_ID.into(), LEAVE_LABEL, "deny"),
        ];
    }
    if let Ok(mut st) = ch.acp.lock() {
        st.plans.insert(key.clone(), (id.clone(), via));
    }
    ask_plan(ch, key, call_id, plan);
    true
}

/// Cursor 的待办：`merge` 时按编号改，其余整张换
fn merge_todos(kept: &mut Vec<Value>, p: &Value) -> Vec<ChannelPlanEntryDto> {
    let new = p.get("todos").and_then(Value::as_array).cloned().unwrap_or_default();
    if p.get("merge").and_then(Value::as_bool) != Some(true) {
        kept.clear();
    }
    for t in new {
        match kept.iter_mut().find(|k| k.get("id").is_some() && k.get("id") == t.get("id")) {
            Some(old) => *old = t,
            None => kept.push(t),
        }
    }
    parse_plan_update(&json!({ "entries": kept }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(p: &PlanExit) -> Vec<&str> {
        p.choices.iter().map(|c| c.id.as_str()).collect()
    }

    /// 样本取自四家实录
    #[test]
    fn every_cli_plan_exit_becomes_one_plan_card() {
        let kimi = plan_exit(&json!({ "options": [
                { "optionId": "plan_approve", "name": "Approve", "kind": "allow_once" }, { "optionId": "plan_revise", "name": "Revise", "kind": "reject_once" },
                { "optionId": "plan_reject_and_exit", "name": "Reject and Exit", "kind": "reject_once" }],
            "toolCall": { "toolCallId": "0:c2", "title": "ExitPlanMode", "content": [
                { "type": "content", "content": { "type": "text", "text": "Plan saved to: C:\\p\\a.md\n\n# 方案\n1. 做甲\n" } },
                { "type": "content", "content": { "type": "text", "text": "Requesting approval to Presenting plan and exiting plan mode" } }] } })).unwrap();
        assert_eq!((kimi.text.as_deref(), kimi.path.as_deref()), (Some("# 方案\n1. 做甲\n"), Some("C:\\p\\a.md")));
        assert_eq!(ids(&kimi), ["allow", "deny", "acp:plan_reject_and_exit"]);

        let codebuddy = plan_exit(&json!({ "options": [{ "kind": "allow_once", "optionId": "allow" }, { "kind": "reject_once", "optionId": "reject" }],
            "toolCall": { "toolCallId": "c2", "rawInput": {}, "_meta": { "codebuddy.ai/toolName": "ExitPlanMode", "codebuddy.ai/plan": "# 甲", "codebuddy.ai/planFilePath": "a.md" } } })).unwrap();
        assert_eq!((codebuddy.text.as_deref(), codebuddy.path.as_deref()), (Some("# 甲"), Some("a.md")));

        // Qwen 的两个「同意」只差权限，不让人挑
        let qwen = plan_exit(&json!({ "options": [{ "optionId": "restore_previous", "kind": "allow_once" }, { "optionId": "proceed_once", "kind": "allow_once" }, { "optionId": "cancel", "kind": "reject_once" }],
            "toolCall": { "title": "Plan:", "kind": "switch_mode", "rawInput": { "plan": "# 乙" }, "_meta": { "toolName": "exit_plan_mode" } } })).unwrap();
        assert_eq!((qwen.text.as_deref(), qwen.choices.len()), (Some("# 乙"), 0));

        assert!(plan_exit(&json!({ "toolCall": { "title": "Bash", "rawInput": { "command": "ls" } } })).is_none());
    }

    #[test]
    fn several_approaches_are_listed() {
        let p = plan_exit(&json!({ "options": [{ "optionId": "a", "name": "甲", "kind": "allow_once" }, { "optionId": "b", "name": "乙", "kind": "allow_once" }, { "optionId": "r", "kind": "reject_once" }],
            "toolCall": { "title": "ExitPlanMode", "content": [{ "content": { "text": "# 方案" } }] } })).unwrap();
        assert_eq!(ids(&p), ["acp:a", "acp:b"]);
    }

    #[test]
    fn plan_feedback_goes_back_in_each_shape() {
        assert_eq!(plan_reply(PlanVia::Grok, "deny", Some("改成乙")), json!({ "outcome": "request_changes", "feedback": "改成乙" }));
        assert_eq!(plan_reply(PlanVia::Grok, "allow", None)["outcome"], "approved");
        assert_eq!(plan_reply(PlanVia::Grok, LEAVE_ID, None)["outcome"], "abandoned");
        assert_eq!(plan_reply(PlanVia::Cursor, "deny", Some("改")), json!({ "outcome": { "outcome": "rejected", "reason": "改" } }));
        assert_eq!(plan_reply(PlanVia::Cursor, "allow", None)["outcome"]["outcome"], "accepted");
    }

    #[test]
    fn cursor_todos_merge_by_id() {
        let mut kept = Vec::new();
        merge_todos(&mut kept, &json!({ "todos": [{ "id": "1", "content": "甲", "status": "in_progress" }, { "id": "2", "content": "乙", "status": "pending" }] }));
        let now = merge_todos(&mut kept, &json!({ "merge": true, "todos": [{ "id": "1", "content": "甲", "status": "completed" }] }));
        assert_eq!(now.iter().map(|e| (e.text.as_str(), e.status.as_str())).collect::<Vec<_>>(), [("甲", "completed"), ("乙", "pending")]);
        assert_eq!(merge_todos(&mut kept, &json!({ "todos": [] })).len(), 0);
    }
}
