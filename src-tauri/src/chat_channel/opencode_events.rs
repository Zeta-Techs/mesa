//! OpenCode 1.x / 2.x 事件流 → Mesa `ChannelEvent` 映射纯函数（2026-12-24 自 chat_channel.rs 拆出）。

use super::child::{step, Children};
use super::*;

/// OpenCode SSE 事件；只跟 TUI 当前这个会话
#[derive(Default)]
pub(crate) struct OpenCodeState {
    pub(super) session: Option<String>,
    /// part id → 类型（text / reasoning / tool …）：增量事件只带 part id
    parts: HashMap<String, String>,
    /// 主对话正在跑
    busy: bool,
    children: Children,
}

/// 工具到目前为止的输出：命令在 metadata 里一直更新，跑完在 output / error 里。子任务的结果外面包了一层标签，去掉
fn tool_output(state: &Value) -> Option<String> {
    let text = |p: &str| state.pointer(p).and_then(Value::as_str).filter(|s| !s.trim().is_empty());
    let raw = text("/output").or_else(|| text("/error")).or_else(|| text("/metadata/output"))?;
    let inner = raw.split_once("<task_result>").and_then(|(_, r)| r.split_once("</task_result>")).map(|(r, _)| r.trim());
    Some(inner.unwrap_or(raw).to_string())
}

/// 工具条目的状态 → running | completed | failed
fn tool_status(state: &Value) -> Option<&'static str> {
    match state.get("status").and_then(Value::as_str)? {
        "pending" | "running" => Some("running"),
        "completed" => Some("completed"),
        "error" => Some("failed"),
        _ => None,
    }
}

/// 子 Agent 里的一步
fn child_part(part: &Value, row: &str) -> Vec<ChannelEvent> {
    let text = |k: &str| part.get(k).and_then(Value::as_str);
    let state = part.get("state").unwrap_or(&Value::Null);
    let (Some("tool"), Some(call), Some(status)) = (text("type"), text("callID"), tool_status(state)) else {
        return Vec::new();
    };
    let input = state.get("input").filter(|i| i.as_object().is_some_and(|m| !m.is_empty())).cloned();
    let mut out = vec![step(call, row, text("tool").map(String::from), input, status)];
    if let Some(text) = tool_output(state) {
        out.push(ChannelEvent::LiveToolOutput { call_id: call.to_string(), text, replace: true });
    }
    out
}

pub(crate) fn map_opencode(ev: &Value, st: &mut OpenCodeState) -> Vec<ChannelEvent> {
    let mut out = Vec::new();
    let ty = ev.get("type").and_then(|x| x.as_str()).unwrap_or("");
    let p = ev.get("properties").cloned().unwrap_or(Value::Null);
    let sid = p
        .get("sessionID")
        .and_then(|x| x.as_str())
        .map(String::from)
        .or_else(|| {
            p.get("info")
                .and_then(|i| i.get("id"))
                .and_then(|x| x.as_str())
                .map(String::from)
        });
    if matches!(ty, "session.created" | "tui.session.select") {
        if let Some(id) = sid.clone() {
            // 子会话（task 工具派的子 agent）带 parentID：对话不切过去，它的审批与步骤照收
            if let Some(parent) = p.pointer("/info/parentID").and_then(Value::as_str) {
                let title = p.pointer("/info/title").and_then(Value::as_str).unwrap_or_default();
                let title = title.split(" (@").next().unwrap_or(title);
                st.children.adopt(&id, Some(parent), None, Some(title));
            } else {
                st.session = Some(id.clone());
                out.push(ChannelEvent::Session {
                    id,
                    path: None,
                    source: None,
                });
            }
        }
        return out;
    }
    let child = match (&st.session, &sid) {
        (Some(cur), Some(s)) if cur != s => Some(s.clone()),
        _ => None,
    };
    // 费用按消息报、边跑边更新；子 Agent 的也算进这段对话
    if ty == "message.updated" && p.pointer("/info/role").and_then(Value::as_str) == Some("assistant") {
        let cost = p.pointer("/info/cost").and_then(Value::as_f64).filter(|c| *c > 0.0);
        if let (Some(amount), Some(id)) = (cost, p.pointer("/info/id").and_then(Value::as_str)) {
            out.push(ChannelEvent::Extras(ExtrasPatch::CostPart { id: id.to_string(), amount }));
        }
    }
    if let Some(s) = &child {
        // 接着用旧的子任务时没有 session.created：主对话的 task 工具那一步会带上它的号
        if st.children.get(s).is_none() {
            return out;
        }
        if ty == "message.part.updated" {
            return child_part(&p["part"], &st.children.row(s));
        }
        if !matches!(ty, "question.asked" | "question.replied" | "question.rejected" | "permission.asked" | "permission.replied") {
            return out;
        }
    }
    match (&st.session, &sid) {
        (None, Some(s)) if ty.starts_with("session.") || ty.starts_with("message.") => {
            st.session = Some(s.clone());
            out.push(ChannelEvent::Session {
                id: s.clone(),
                path: None,
                source: None,
            });
        }
        _ => {}
    }
    match ty {
        "session.status" => {
            match p
                .get("status")
                .and_then(|s| s.get("type"))
                .and_then(|x| x.as_str())
            {
                Some("retry") => {
                    let status = &p["status"];
                    let attempt = status.get("attempt").and_then(Value::as_u64).unwrap_or(1);
                    let message = status.get("message").and_then(Value::as_str).unwrap_or("连接暂时不可用");
                    out.push(ChannelEvent::Retrying(format!("正在重试（第 {attempt} 次）：{message}")));
                }
                Some("busy") => {
                    st.busy = true;
                    st.children.main_started();
                    out.push(ChannelEvent::TurnStart);
                }
                Some("idle") => out.push(ChannelEvent::TurnEnd {
                    reason: Some("end_turn".into()),
                }),
                _ => {}
            }
        }
        "session.idle" => {
            st.busy = false;
            out.push(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) });
            out.extend(st.children.main_ended());
        }
        // 自动压缩也只有这一条收尾
        "session.compacted" => {
            out.push(ChannelEvent::StatusLine(None));
            out.push(ChannelEvent::Notice("已压缩上下文".into()));
        }
        "todo.updated" => {
            let list = p.get("todos").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            let entries = list.iter().filter_map(|t| {
                let text = t.get("content").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
                let status = match t.get("status").and_then(Value::as_str) {
                    Some("completed" | "cancelled") => "completed",
                    Some("in_progress") => "in_progress",
                    _ => "pending",
                };
                let priority = t.get("priority").and_then(Value::as_str).map(String::from);
                Some(ChannelPlanEntryDto { text: text.to_string(), status: status.into(), priority })
            });
            out.push(ChannelEvent::Plan(entries.collect()));
        }
        "session.error" => {
            let error = &p["error"];
            let cancelled = error.get("name").and_then(Value::as_str) == Some("MessageAbortedError");
            out.push(ChannelEvent::TurnEnd { reason: Some(if cancelled { "cancelled" } else { "failed" }.into()) });
            if let Some(message) = error.pointer("/data/message").or_else(|| error.get("message")).and_then(Value::as_str) {
                out.push(ChannelEvent::ErrorDetail(message.to_string()));
            }
        }
        "question.asked" => {
            let id = p.get("id").and_then(Value::as_str).map(String::from);
            let asked = ask::from_questions(Value::Null, ask::Shape::OpenCode, &p["questions"]).filter(|_| id.is_some());
            out.push(ChannelEvent::ApprovalAsked {
                request_id: id.clone(), call_id: None, name: Some("question".into()), input: p.clone(),
                replyable: asked.is_some(), detail: None,
            });
            if let (Some(request_id), Some(a)) = (id, asked) {
                out.push(ChannelEvent::ApprovalQuestions { request_id, questions: a.questions });
            }
        }
        "question.replied" | "question.rejected" => {
            if let Some(id) = p.get("requestID").and_then(Value::as_str) {
                out.push(ChannelEvent::ApprovalResolved { request_id: Some(id.into()) });
            }
        }
        "message.part.updated" => {
            let part = p.get("part").cloned().unwrap_or(Value::Null);
            let id = part.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let pty = part.get("type").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let first = !id.is_empty() && !st.parts.contains_key(&id);
            if !id.is_empty() {
                st.parts.insert(id, pty.clone());
            }
            match pty.as_str() {
                "compaction" if first => out.push(ChannelEvent::StatusLine(Some("正在压缩上下文…".into()))),
                "text" if first => out.push(ChannelEvent::TextBreak),
                "reasoning" if first => out.push(ChannelEvent::ThinkingBreak),
                "tool" => {
                    let call = part.get("callID").and_then(|x| x.as_str()).map(String::from);
                    let name = part
                        .get("tool")
                        .and_then(|x| x.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let state = part.get("state").cloned().unwrap_or(Value::Null);
                    if let Some(sub) = state.pointer("/metadata/sessionId").and_then(Value::as_str) {
                        let title = state.get("title").and_then(Value::as_str);
                        st.children.adopt(sub, None, call.as_deref(), title);
                    }
                    let status = tool_status(&state);
                    if status == Some("running") {
                        out.push(ChannelEvent::ToolStart {
                            call_id: call.clone(),
                            name,
                            input: state.get("input").cloned().unwrap_or(Value::Null),
                        });
                    }
                    if let (Some(call_id), Some(text)) = (call.clone(), tool_output(&state)) {
                        out.push(ChannelEvent::LiveToolOutput { call_id, text, replace: true });
                    }
                    if let (Some("failed"), Some(call_id)) = (status, call.clone()) {
                        out.push(ChannelEvent::LiveToolPatch {
                            call_id, parent_id: None, name: None, input: None, status, output_delta: None, diff: None,
                        });
                    }
                    if matches!(status, Some("completed" | "failed")) {
                        out.push(ChannelEvent::ToolEnd { call_id: call });
                    }
                }
                _ => {}
            }
        }
        "message.part.delta" => {
            let part = p.get("partID").and_then(|x| x.as_str()).unwrap_or("");
            let field = p.get("field").and_then(|x| x.as_str()).unwrap_or("text");
            let kind = st.parts.get(part).map(String::as_str).unwrap_or("text");
            if field == "text" {
                if let Some(d) = p.get("delta").and_then(|x| x.as_str()) {
                    match kind {
                        "text" => out.push(ChannelEvent::TextDelta(d.to_string())),
                        "reasoning" => out.push(ChannelEvent::ThinkingDelta(d.to_string())),
                        _ => {}
                    }
                }
            }
        }
        "permission.asked" => {
            let meta = p.get("metadata").cloned().unwrap_or(Value::Null);
            let patterns = p
                .get("patterns")
                .and_then(|x| x.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join("、")
                })
                .filter(|s| !s.is_empty());
            out.push(ChannelEvent::ApprovalAsked {
                request_id: p.get("id").and_then(|x| x.as_str()).map(String::from),
                call_id: p
                    .get("tool")
                    .and_then(|t| t.get("callID"))
                    .and_then(|x| x.as_str())
                    .map(String::from),
                name: p.get("permission").and_then(|x| x.as_str()).map(String::from),
                input: meta,
                replyable: true,
                detail: patterns,
            });
        }
        "permission.replied" => out.push(ChannelEvent::ApprovalResolved {
            request_id: p
                .get("requestID")
                .or_else(|| p.get("permissionID"))
                .and_then(|x| x.as_str())
                .map(String::from),
        }),
        _ => {}
    }
    match child {
        Some(s) if ty.ends_with(".asked") => st.children.ask(&s, st.busy, out),
        _ => {
            settle_children(&mut st.children, &mut out);
            out
        }
    }
}

/// 有审批答完了：替子 Agent 开的那一轮该收就收
fn settle_children(children: &mut Children, out: &mut Vec<ChannelEvent>) {
    let done: Vec<String> = out
        .iter()
        .filter_map(|e| match e {
            ChannelEvent::ApprovalResolved { request_id: Some(id) } => Some(id.clone()),
            _ => None,
        })
        .collect();
    for id in done {
        out.extend(children.answered(&id));
    }
}

/// 2.x 的回复地址挂在对话下：子 Agent 的审批把它的对话号一起写进请求号（`ses_x/per_y`），回复时拆开
pub(super) fn split_request<'a>(main: &'a str, request_id: &'a str) -> (&'a str, &'a str) {
    request_id.split_once('/').unwrap_or((main, request_id))
}

/// OpenCode 2.x 事件流状态；只跟 TUI 当前这个会话
#[derive(Default)]
pub(crate) struct OpenCode2State {
    pub(super) session: Option<String>,
    /// 工具调用 id → 名字：`session.tool.called` 不带名字，名字在先到的 `session.tool.input.started` 里
    tool_names: HashMap<String, String>,
    /// 工具调用 id → 参数：2.x 的 permission.asked 只带 action / resources，审批卡的命令与文件从这里补
    tool_inputs: HashMap<String, Value>,
    busy: bool,
    children: Children,
}

/// OpenCode 2.x `/api/event` 的一帧 → 聊天层事件（2.2.5 实录与 `schema/src/session-event.ts`，2026-11-04）。
/// 帧是 `{id, type, data}`；会话事件的 data 带 sessionID，表单（question 工具）在 `data.form.sessionID`
pub(crate) fn map_opencode2(ev: &Value, st: &mut OpenCode2State) -> Vec<ChannelEvent> {
    let mut out = Vec::new();
    let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
    let d = ev.get("data").cloned().unwrap_or(Value::Null);
    let sid = d
        .get("sessionID")
        .or_else(|| d.pointer("/form/sessionID"))
        .and_then(Value::as_str)
        .map(String::from);
    if ty == "session.created" {
        // 子 agent 的会话带 parentID：对话不切过去，它的审批与步骤照收
        let parent = d.get("parentID").and_then(Value::as_str);
        if let (Some(id), Some(parent)) = (&sid, parent) {
            st.children.adopt(id, Some(parent), None, d.get("title").and_then(Value::as_str));
        } else if let Some(id) = sid {
            st.session = Some(id.clone());
            out.push(ChannelEvent::Session { id, path: None, source: None });
        }
        return out;
    }
    let child = match (&st.session, &sid) {
        (Some(cur), Some(s)) if cur != s => Some(s.clone()),
        _ => None,
    };
    if let Some(s) = &child {
        let known = st.children.get(s).is_some();
        if !known || !(ty.starts_with("session.tool.") || ty.starts_with("permission.") || ty.starts_with("form.")) {
            return out;
        }
    }
    match (&st.session, &sid) {
        // 接着聊旧对话时没有 session.created：从第一条带会话的执行 / 消息事件认出来
        (None, Some(s)) if ty.starts_with("session.") => {
            st.session = Some(s.clone());
            out.push(ChannelEvent::Session { id: s.clone(), path: None, source: None });
        }
        _ => {}
    }
    let str_of = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(String::from);
    let request = |id: Option<String>| match &child {
        Some(s) => id.map(|id| format!("{s}/{id}")),
        None => id,
    };
    match ty {
        "session.execution.started" => {
            st.busy = true;
            st.children.main_started();
            out.push(ChannelEvent::TurnStart);
        }
        "session.execution.succeeded" => {
            st.busy = false;
            out.push(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) });
            out.extend(st.children.main_ended());
        }
        "session.execution.interrupted" => {
            st.busy = false;
            out.push(ChannelEvent::TurnEnd { reason: Some("cancelled".into()) });
        }
        "session.execution.failed" => {
            st.busy = false;
            out.push(ChannelEvent::TurnEnd { reason: Some("failed".into()) });
            if let Some(message) = d.pointer("/error/message").and_then(Value::as_str) {
                out.push(ChannelEvent::ErrorDetail(message.to_string()));
            }
        }
        "session.retry.scheduled" => {
            let attempt = d.get("attempt").and_then(Value::as_u64).unwrap_or(1);
            let message = d.pointer("/error/message").and_then(Value::as_str).unwrap_or("连接暂时不可用");
            out.push(ChannelEvent::Retrying(format!("正在重试（第 {attempt} 次）：{message}")));
        }
        "session.text.started" => out.push(ChannelEvent::TextBreak),
        "session.text.delta" => {
            if let Some(t) = str_of(&d, "delta") {
                out.push(ChannelEvent::TextDelta(t));
            }
        }
        "session.reasoning.started" => out.push(ChannelEvent::ThinkingBreak),
        "session.reasoning.delta" => {
            if let Some(t) = str_of(&d, "delta") {
                out.push(ChannelEvent::ThinkingDelta(t));
            }
        }
        "session.tool.input.started" => {
            if let (Some(id), Some(name)) = (str_of(&d, "id"), str_of(&d, "name")) {
                st.tool_names.insert(id, name);
            }
        }
        "session.tool.called" => {
            let call = str_of(&d, "id");
            let name = call.as_ref().and_then(|c| st.tool_names.get(c).cloned()).unwrap_or_default();
            let input = d.get("input").cloned().unwrap_or(Value::Null);
            if let Some(c) = &call {
                st.tool_inputs.insert(c.clone(), input.clone());
            }
            match (&child, &call) {
                (Some(s), Some(c)) => out.push(step(c, &st.children.row(s), Some(name), Some(input), "running")),
                _ => out.push(ChannelEvent::ToolStart { call_id: call, name, input }),
            }
        }
        "session.tool.success" | "session.tool.failed" => {
            let call = str_of(&d, "id");
            if let Some(c) = &call {
                st.tool_names.remove(c);
                st.tool_inputs.remove(c);
            }
            let status = if ty.ends_with("failed") { "failed" } else { "completed" };
            match (&child, call) {
                (Some(s), Some(c)) => out.push(step(&c, &st.children.row(s), None, None, status)),
                (_, call) => {
                    if let (Some(call_id), "failed") = (call.clone(), status) {
                        out.push(ChannelEvent::LiveToolPatch {
                            call_id, parent_id: None, name: None, input: None, status: Some(status), output_delta: None, diff: None,
                        });
                    }
                    out.push(ChannelEvent::ToolEnd { call_id: call });
                }
            }
        }
        "permission.asked" => {
            let resources: Vec<&str> = d
                .get("resources")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let call = d.pointer("/source/id").and_then(Value::as_str).map(String::from);
            let action = str_of(&d, "action");
            // 卡片要的命令 / 文件：先取这次工具调用的参数，没对上（子 agent、MCP）再按 action 用 resources 拼
            let input = call
                .as_ref()
                .and_then(|c| st.tool_inputs.get(c).cloned())
                .unwrap_or_else(|| match (action.as_deref(), resources.first()) {
                    (Some("shell"), Some(_)) => json!({ "command": resources.join(" ") }),
                    (Some("edit" | "read" | "external_directory"), Some(path)) => json!({ "filePath": path }),
                    _ => d.clone(),
                });
            out.push(ChannelEvent::ApprovalAsked {
                request_id: request(str_of(&d, "id")),
                call_id: call,
                name: action,
                input,
                replyable: true,
                detail: Some(resources.join("、")).filter(|s| !s.is_empty()),
            });
        }
        "permission.replied" => out.push(ChannelEvent::ApprovalResolved { request_id: request(str_of(&d, "requestID")) }),
        // question 工具在 2.x 是表单：聊天层只提示，回答在终端里做（同 1.x question.asked）
        "form.created" => out.push(ChannelEvent::ApprovalAsked {
            request_id: request(d.pointer("/form/id").and_then(Value::as_str).map(String::from)),
            call_id: None,
            name: Some("question".into()),
            input: d.get("form").cloned().unwrap_or(Value::Null),
            replyable: false,
            detail: d.pointer("/form/title").and_then(Value::as_str).map(String::from),
        }),
        "form.replied" | "form.cancelled" => {
            if let Some(id) = request(str_of(&d, "id")) {
                out.push(ChannelEvent::ApprovalResolved { request_id: Some(id) });
            }
        }
        _ => {}
    }
    match child {
        Some(s) if ty == "permission.asked" || ty == "form.created" => st.children.ask(&s, st.busy, out),
        _ => {
            settle_children(&mut st.children, &mut out);
            out
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(ty: &str, p: Value) -> Value {
        json!({ "type": ty, "properties": p })
    }

    fn tool(sid: &str, name: &str, call: &str, state: Value) -> Value {
        ev("message.part.updated", json!({ "sessionID": sid, "part": { "type": "tool", "id": call, "tool": name, "callID": call, "state": state } }))
    }

    /// 1.19.6 实录：task 工具派出的子 Agent 在自己的会话里跑命令、要审批
    #[test]
    fn child_session_approval_and_steps_reach_the_main_chat() {
        let mut st = OpenCodeState::default();
        let mut t = Tracker::new("t", "opencode", "opencode");
        let mut play = |evs: &[Value]| {
            for e in evs {
                for x in map_opencode(e, &mut st) {
                    t.apply(x, 5);
                }
            }
            t.snap.clone()
        };
        let input = json!({ "command": "python a.py" });
        let s = play(&[
            ev("session.created", json!({ "sessionID": "main", "info": { "id": "main" } })),
            ev("session.status", json!({ "sessionID": "main", "status": { "type": "busy" } })),
            tool("main", "task", "c1", json!({ "status": "pending", "input": {} })),
            ev("session.created", json!({ "sessionID": "sub", "info": { "id": "sub", "parentID": "main", "title": "查文献 (@general subagent)" } })),
            tool("main", "task", "c1", json!({ "status": "running", "title": "查文献", "metadata": { "sessionId": "sub" }, "input": { "description": "查文献" } })),
            ev("session.status", json!({ "sessionID": "sub", "status": { "type": "busy" } })),
            tool("sub", "bash", "x1", json!({ "status": "running", "input": input })),
            ev("permission.asked", json!({ "id": "per_1", "sessionID": "sub", "permission": "bash", "patterns": ["python a.py"], "metadata": input, "tool": { "callID": "x1" } })),
        ]);
        assert_eq!(s.session_id.as_deref(), Some("main"));
        let a = s.approval.unwrap();
        assert_eq!((a.request_id.as_deref(), a.command.as_deref(), a.origin.as_deref()), (Some("per_1"), Some("python a.py"), Some("子 Agent「查文献」")));
        let s = play(&[
            ev("permission.replied", json!({ "sessionID": "sub", "requestID": "per_1" })),
            tool("sub", "bash", "x1", json!({ "status": "running", "input": input, "metadata": { "output": "0\r\n" } })),
            tool("sub", "bash", "x1", json!({ "status": "running", "input": input, "metadata": { "output": "0\r\n1\r\n" } })),
            ev("session.idle", json!({ "sessionID": "sub" })),
        ]);
        assert!(s.approval.is_none());
        assert_eq!(s.turn.unwrap().status, "running", "子 Agent 结束不等于这一轮结束");
        let step = s.live_tools.iter().find(|x| x.call_id == "x1").unwrap();
        assert_eq!((step.parent_id.as_deref(), step.output_tail.as_deref()), (Some("c1"), Some("0\r\n1\r\n")));
        let s = play(&[tool("main", "task", "c1", json!({ "status": "completed", "input": {}, "output": "<task id=\"sub\">\n<task_result>\n三篇\n</task_result>\n</task>" }))]);
        assert_eq!(s.live_tools.iter().find(|x| x.call_id == "c1").unwrap().output_tail.as_deref(), Some("三篇"));
        assert!(play(&[ev("permission.asked", json!({ "id": "p", "sessionID": "别的", "permission": "bash" }))]).approval.is_none(), "不认识的对话不管");
    }

    #[test]
    fn todos_compaction_and_failed_tools_show() {
        let mut st = OpenCodeState { session: Some("s".into()), ..Default::default() };
        let mut t = Tracker::new("t", "opencode", "opencode");
        for e in [
            ev("session.status", json!({ "sessionID": "s", "status": { "type": "busy" } })),
            ev("todo.updated", json!({ "sessionID": "s", "todos": [{ "content": "查文献", "status": "in_progress", "priority": "high" }, { "content": "", "status": "pending" }] })),
            tool("s", "webfetch", "w", json!({ "status": "running", "input": { "url": "https://a" } })),
            tool("s", "webfetch", "w", json!({ "status": "error", "input": {}, "error": "404" })),
            ev("message.part.updated", json!({ "sessionID": "s", "part": { "type": "compaction", "id": "k", "auto": true } })),
        ] {
            map_opencode(&e, &mut st).into_iter().for_each(|x| { t.apply(x, 1); });
        }
        assert_eq!(t.snap.plan.iter().map(|p| (p.text.as_str(), p.status.as_str())).collect::<Vec<_>>(), [("查文献", "in_progress")]);
        let w = &t.snap.live_tools[0];
        assert_eq!((w.status.as_str(), w.output_tail.as_deref()), ("failed", Some("404")));
        assert_eq!(t.snap.status_line.as_deref(), Some("正在压缩上下文…"));
        map_opencode(&ev("session.compacted", json!({ "sessionID": "s" })), &mut st).into_iter().for_each(|x| { t.apply(x, 2); });
        assert!(t.snap.status_line.is_none() && t.snap.notice.is_some());
    }

    /// 2.x 按同样的规则接（本机没有 2.x，形状来自官方 schema）：回复要带子 Agent 自己的对话号
    #[test]
    fn v2_child_requests_carry_their_session() {
        let mut st = OpenCode2State { session: Some("main".into()), ..Default::default() };
        let d = |ty: &str, data: Value| json!({ "type": ty, "data": data });
        assert!(map_opencode2(&d("session.created", json!({ "sessionID": "sub", "parentID": "main", "title": "查文献" })), &mut st).is_empty());
        map_opencode2(&d("session.execution.started", json!({ "sessionID": "main" })), &mut st);
        let asked = map_opencode2(&d("permission.asked", json!({ "sessionID": "sub", "id": "per_1", "action": "shell", "resources": ["ls"] })), &mut st);
        assert!(matches!(&asked[0], ChannelEvent::ApprovalAsked { request_id: Some(id), .. } if id == "sub/per_1"));
        assert!(matches!(&asked[1], ChannelEvent::ApprovalOrigin { from, .. } if from == "子 Agent「查文献」"));
        let done = map_opencode2(&d("permission.replied", json!({ "sessionID": "sub", "requestID": "per_1" })), &mut st);
        assert_eq!(done, [ChannelEvent::ApprovalResolved { request_id: Some("sub/per_1".into()) }]);
        assert_eq!((split_request("main", "sub/per_1"), split_request("main", "per_2")), (("sub", "per_1"), ("main", "per_2")));
    }
}
