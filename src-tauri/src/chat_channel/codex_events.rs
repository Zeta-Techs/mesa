//! Codex app-server 通知与服务端请求 → Mesa `ChannelEvent` 映射纯函数。

use super::child::step;
use super::extras::{ExtrasPatch, TaskPatch};
use super::*;

/// 条目 → （工具名, 参数）。名字尽量用会话文件里的那个，做完前后是同一步；不是工具的返回 None
fn item_tool(item: &Value) -> Option<(String, Value)> {
    let get = |k: &str| item.get(k).cloned().unwrap_or(Value::Null);
    let ty = item.get("type").and_then(Value::as_str)?;
    Some(match ty {
        "commandExecution" => ("commandExecution".into(), json!({ "command": get("command") })),
        "fileChange" => ("fileChange".into(), json!({ "changes": get("changes") })),
        "mcpToolCall" | "dynamicToolCall" => (item.get("tool").and_then(Value::as_str).unwrap_or(ty).to_string(), get("arguments")),
        "webSearch" => {
            let action = item.get("action").unwrap_or(&Value::Null);
            let mut input = serde_json::Map::new();
            let query = item.get("query").and_then(Value::as_str).filter(|q| !q.is_empty());
            input.extend(query.map(|q| ("query".to_string(), json!(q))));
            for k in ["url", "pattern"] {
                input.extend(action.get(k).filter(|v| v.is_string()).map(|v| (k.to_string(), v.clone())));
            }
            ("web_search".into(), Value::Object(input))
        }
        "imageGeneration" => ("image_generation".into(), json!({ "prompt": get("revisedPrompt") })),
        "imageView" => ("view_image".into(), json!({ "path": get("path") })),
        "collabAgentToolCall" => {
            let name = match item.get("tool").and_then(Value::as_str)? {
                "spawnAgent" => "spawn_agent",
                "sendInput" => "send_input",
                "resumeAgent" => "resume_agent",
                "wait" => "wait_agent",
                "closeAgent" => "close_agent",
                "sendMessage" => "send_message",
                "followupTask" => "followup_task",
                "interruptAgent" => "interrupt_agent",
                _ => "list_agents",
            };
            let prompt = get("prompt");
            (name.into(), if prompt.is_null() { json!({}) } else { json!({ "message": prompt }) })
        }
        _ => return None,
    })
}

/// 做完的条目：成没成
fn item_status(item: &Value) -> &'static str {
    let failed = item.get("success").and_then(Value::as_bool) == Some(false) || item.get("error").is_some_and(|e| !e.is_null());
    match item.get("status").and_then(Value::as_str) {
        Some("failed") => "failed",
        Some("declined" | "interrupted") => "cancelled",
        _ if failed => "failed",
        _ => "completed",
    }
}

/// 做完的条目带回来的文字
fn item_output(item: &Value) -> Option<String> {
    let texts = |list: Option<&Value>| {
        let parts: Vec<&str> = list?.as_array()?.iter().filter_map(|c| c.get("text").and_then(Value::as_str)).collect();
        (!parts.is_empty()).then(|| parts.join("\n"))
    };
    let said = |p: &str| item.pointer(p).and_then(Value::as_str).map(String::from);
    said("/aggregatedOutput")
        .or_else(|| said("/error/message"))
        .or_else(|| texts(item.pointer("/result/content")))
        .or_else(|| texts(item.get("contentItems")))
        .or_else(|| {
            let results = item.get("results")?.as_array()?;
            let lines: Vec<String> = results
                .iter()
                .filter_map(|r| {
                    let url = r.get("url").and_then(Value::as_str)?;
                    Some(r.get("title").and_then(Value::as_str).map(|t| format!("{t} {url}")).unwrap_or_else(|| url.to_string()))
                })
                .collect();
            Some(lines.join("\n"))
        })
        .filter(|s| !s.trim().is_empty())
}

/// 有些提醒每开一段对话都来一遍、又没法照着做什么，不打扰人
fn is_noise(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    ["is deprecated", "model metadata for", "under-development features"].iter().any(|k| m.contains(k))
}

/// 协作工具与活动条目里出现的子线程：认下来（起它的那次调用、任务名）
fn adopt_children(item: &Value, st: &mut CodexState) {
    let text = |k: &str| item.get(k).and_then(Value::as_str);
    let id = text("id");
    let sender = text("senderThreadId").map(String::from);
    match text("type") {
        Some("collabAgentToolCall") => {
            let spawn = text("tool") == Some("spawnAgent");
            for sid in item.get("receiverThreadIds").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
                if let Some(sid) = sid.as_str() {
                    st.children.adopt(sid, sender.as_deref(), id.filter(|_| spawn), text("prompt").filter(|_| spawn));
                }
            }
        }
        Some("subAgentActivity") if text("kind") == Some("started") => {
            if let Some(sid) = text("agentThreadId") {
                let name = text("agentPath").and_then(|p| p.rsplit('/').next()).filter(|n| !n.is_empty());
                st.children.adopt(sid, None, id, name);
            }
        }
        _ => {}
    }
}

/// 子 Agent 自己线程上的通知：步骤进右栏，起止当作一个后台任务
fn child_event(method: &str, sid: &str, p: &Value, st: &mut CodexState) -> Vec<ChannelEvent> {
    let row = st.children.row(sid);
    let Some(child) = st.children.get_mut(sid) else { return Vec::new() };
    let task = |child: &child::Child, status, output| {
        ChannelEvent::Extras(ExtrasPatch::Task(TaskPatch {
            id: sid.to_string(),
            tool_use_id: Some(row.clone()),
            kind: Some("agent"),
            title: (!child.title.is_empty()).then(|| crate::sessions::redact_sensitive_text(&child.title)),
            status: Some(status),
            output,
            background: Some(true),
            ..Default::default()
        }))
    };
    let item = p.get("item").unwrap_or(&Value::Null);
    let item_id = item.get("id").or_else(|| p.get("itemId")).and_then(Value::as_str).unwrap_or_default().to_string();
    match method {
        "turn/started" => {
            child.turn = p.pointer("/turn/id").and_then(Value::as_str).map(String::from);
            vec![task(child, "running", None)]
        }
        "turn/completed" => {
            child.turn = None;
            let status = match p.pointer("/turn/status").and_then(Value::as_str) {
                Some("failed") => "failed",
                Some("interrupted") => "cancelled",
                _ => "completed",
            };
            let why = p.pointer("/turn/error/message").and_then(Value::as_str).map(String::from);
            let said = why.or_else(|| child.said.take()).map(|s| redact_cap(&s));
            vec![task(child, status, said)]
        }
        "item/commandExecution/outputDelta" => match p.get("delta").and_then(Value::as_str) {
            Some(d) => vec![ChannelEvent::LiveToolOutput { call_id: item_id, text: d.to_string(), replace: false }],
            None => Vec::new(),
        },
        "item/completed" if item.get("type").and_then(Value::as_str) == Some("agentMessage") => {
            child.said = item.get("text").and_then(Value::as_str).map(String::from);
            Vec::new()
        }
        "item/started" | "item/completed" => {
            adopt_children(item, st);
            let Some((name, input)) = item_tool(item).filter(|_| !item_id.is_empty()) else { return Vec::new() };
            let done = method == "item/completed";
            if name == "fileChange" {
                if done {
                    st.child_changes.remove(&item_id);
                } else {
                    st.child_changes.insert(item_id.clone(), input.clone());
                }
            }
            let mut out = vec![step(&item_id, &row, Some(name), Some(input), if done { item_status(item) } else { "running" })];
            if let Some(text) = item_output(item).filter(|_| done) {
                out.push(ChannelEvent::LiveToolOutput { call_id: item_id, text, replace: true });
            }
            out
        }
        _ => Vec::new(),
    }
}

/// 返回（事件，要发出去的消息）
pub(crate) fn map_codex(msg: &Value, st: &mut CodexState) -> (Vec<ChannelEvent>, Vec<Value>) {
    let mut out = Vec::new();
    let mut send = Vec::new();
    let method = msg.get("method").and_then(|x| x.as_str());
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let thread_of = |p: &Value| {
        p.get("threadId")
            .and_then(|x| x.as_str())
            .map(String::from)
    };
    let ours = |st: &CodexState, p: &Value| match (&st.thread, thread_of(p)) {
        (Some(t), Some(x)) => *t == x,
        (Some(_), None) => true,
        (None, _) => false,
    };
    let join = |st: &mut CodexState, id: String, path: Option<String>, out: &mut Vec<ChannelEvent>, send: &mut Vec<Value>| {
        st.calls.clear();
        st.pending.clear();
        st.asks.clear();
        st.summarized.clear();
        st.subscribed = false;
        st.plan_mode_applied = false;
        st.turn = None;
        st.thread = Some(id.clone());
        st.joined = true;
        out.push(ChannelEvent::Session {
            id: id.clone(),
            path,
            source: None,
        });
        send.push(st.call("thread/resume", json!({ "threadId": id }), "resume"));
    };
    match (method, msg.get("id")) {
        // 对我们请求的响应
        (None, Some(id)) => {
            if let Some(tx) = id.as_i64().and_then(|n| st.waiters.remove(&n)) {
                let _ = tx.send(msg.clone());
            }
            let purpose = id.as_i64().and_then(|n| st.calls.remove(&n));
            if purpose == Some("initialize") {
                if let Some(boot) = st.boot.take() {
                    let (boot_method, boot_params, boot_purpose) = codex_boot_request(&boot);
                    st.boot_pending = true;
                    send.push(st.call(boot_method, boot_params, boot_purpose));
                }
            }
            if matches!(purpose, Some("boot_start" | "boot_resume")) {
                st.boot_pending = false;
                if let Some(err) = msg.get("error") {
                    let detail = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Codex 服务初始化会话失败");
                    out.push(ChannelEvent::NativeFallback {
                        kind: "compat",
                        reason: format!("Codex 无头连接失败（{detail}），已改用终端模式重开"),
                    });
                } else if let Some(res) = msg.get("result") {
                    let tid = res
                        .pointer("/thread/id")
                        .and_then(Value::as_str)
                        .map(String::from);
                    let path = res
                        .pointer("/thread/path")
                        .and_then(Value::as_str)
                        .map(String::from);
                    let model = res
                        .get("model")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    let effort = res
                        .get("reasoningEffort")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    if let Some(tid) = tid {
                        st.thread = Some(tid.clone());
                        st.joined = true;
                        st.subscribed = true;
                        st.plan_mode_applied = false;
                        // 分叉出来的线程一建好就有记录文件（0.180 实测），普通新线程要等第一句
                        st.has_rollout = purpose == Some("boot_resume") || path.as_deref().is_some_and(|p| Path::new(p).is_file());
                        st.awaiting_tui_takeover = false;
                        if model.is_some() {
                            st.current_model = model;
                        }
                        if effort.is_some() {
                            st.current_effort = effort;
                        }
                        st.catalog.fast = res.get("serviceTier").and_then(Value::as_str) == Some("priority");
                        out.push(ChannelEvent::Session {
                            id: tid,
                            path,
                            source: Some(
                                if purpose == Some("boot_resume") {
                                    "resume"
                                } else {
                                    "startup"
                                }
                                .into(),
                            ),
                        });
                        out.push(ChannelEvent::NativeConfig(codex_native_config(st)));
                    } else {
                        out.push(ChannelEvent::NativeFallback {
                            kind: "compat",
                            reason: "Codex 服务未返回有效线程编号，已改用终端模式重开".into(),
                        });
                    }
                }
            }
            if purpose == Some("loaded") && st.thread.is_none() {
                let first = msg
                    .get("result")
                    .and_then(|r| r.get("data"))
                    .and_then(|d| d.as_array())
                    .and_then(|a| a.first())
                    .and_then(|x| x.as_str().map(String::from).or_else(|| {
                        x.get("id").and_then(|i| i.as_str()).map(String::from)
                    }));
                if let Some(t) = first {
                    join(st, t, None, &mut out, &mut send);
                }
            }
            if purpose == Some("resume") {
                let ok = msg.get("error").is_none();
                st.subscribed = ok;
                if ok {
                    st.has_rollout = true;
                }
                let result = msg.get("result");
                let path = result
                    .and_then(|r| r.get("thread"))
                    .and_then(|t| t.get("path"))
                    .and_then(|x| x.as_str())
                    .map(String::from);
                if let (Some(path), Some(id)) = (path, st.thread.clone()) {
                    out.push(ChannelEvent::Session {
                        id,
                        path: Some(path),
                        source: None,
                    });
                }
                if ok {
                    if let Some(m) = result
                        .and_then(|r| r.get("model"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        st.current_model = Some(m.to_string());
                    }
                    if let Some(e) = result
                        .and_then(|r| r.get("reasoningEffort"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        st.current_effort = Some(e.to_string());
                    }
                    out.push(ChannelEvent::NativeConfig(codex_native_config(st)));
                }
            }
        }
        // 服务端请求（审批）
        (Some(m), Some(id)) => {
            // 不是主对话的就是子 Agent 要的（别的线程不会发到这条连接上来）
            let from = thread_of(&params).filter(|t| st.thread.as_ref().is_some_and(|main| main != t));
            if from.is_none() && !ours(st, &params) {
                return (out, send);
            }
            let key = rpc_id_key(id);
            let item = params.get("itemId").and_then(|x| x.as_str()).map(String::from);
            let reason = params.get("reason").and_then(|x| x.as_str()).map(String::from);
            match m {
                "item/tool/requestUserInput" if params.get("isBlocking").and_then(Value::as_bool) != Some(false) => {
                    if let Some((questions, question_keys)) = codex_request_user_input_questions(&params) {
                        st.pending.insert(
                            key.clone(),
                            CodexPendingApproval {
                                rpc_id: id.clone(),
                                method: m.to_string(),
                                options: Vec::new(),
                                question_keys,
                            },
                        );
                        out.push(ChannelEvent::ApprovalAsked {
                            request_id: Some(key.clone()),
                            call_id: item,
                            name: Some("requestUserInput".into()),
                            input: params.clone(),
                            replyable: true,
                            detail: None,
                        });
                        out.push(ChannelEvent::ApprovalQuestions {
                            request_id: key,
                            questions,
                        });
                    } else {
                        st.pending.insert(
                            key.clone(),
                            CodexPendingApproval {
                                rpc_id: id.clone(),
                                method: m.to_string(),
                                options: Vec::new(),
                                question_keys: Vec::new(),
                            },
                        );
                        out.push(ChannelEvent::ApprovalAsked {
                            request_id: Some(key),
                            call_id: item,
                            name: Some("requestUserInput".into()),
                            input: params.clone(),
                            replyable: false,
                            detail: None,
                        });
                    }
                }
                "mcpServer/elicitation/request" => {
                    if let Some((name, input, choices, options)) = codex_mcp_tool_approval(&params) {
                        let (rpc_id, method) = (id.clone(), m.to_string());
                        st.pending.insert(
                            key.clone(),
                            CodexPendingApproval { rpc_id, method, options, question_keys: Vec::new() },
                        );
                        let detail = params.pointer("/_meta/tool_description").and_then(Value::as_str).map(String::from);
                        out.push(ChannelEvent::ApprovalAsked {
                            request_id: Some(key.clone()), call_id: item, name: Some(name), input, replyable: true, detail,
                        });
                        out.push(ChannelEvent::ApprovalChoices { request_id: key, choices });
                    } else {
                        let asked = ask::from_mcp(id.clone(), ask::Shape::Codex, &params);
                        st.asks.insert(key.clone(), asked.pending);
                        out.push(ChannelEvent::ApprovalAsked {
                            request_id: Some(key.clone()), call_id: item, name: Some("elicitation".into()),
                            input: json!({ "message": asked.message }), replyable: true, detail: None,
                        });
                        out.push(ChannelEvent::ApprovalQuestions { request_id: key, questions: asked.questions });
                    }
                }
                "item/commandExecution/requestApproval" => {
                    let (choices, options) = codex_command_approval_choices(&params);
                    st.pending.insert(
                        key.clone(),
                        CodexPendingApproval {
                            rpc_id: id.clone(),
                            method: m.to_string(),
                            options,
                            question_keys: Vec::new(),
                        },
                    );
                    let detail = codex_network_detail(&params, reason.clone()).or(reason);
                    let mut input = json!({ "command": params.get("command").cloned().unwrap_or(Value::Null) });
                    if let Some(net) = params.get("networkApprovalContext").filter(|v| !v.is_null()) {
                        input["networkApprovalContext"] = net.clone();
                    }
                    // 先发 ApprovalAsked（可能触发 ensure_running → start_turn 清空旧表），再附 ApprovalChoices
                    out.push(ChannelEvent::ApprovalAsked {
                        request_id: Some(key.clone()),
                        call_id: item,
                        name: Some("commandExecution".into()),
                        input,
                        replyable: true,
                        detail,
                    });
                    if !choices.is_empty() {
                        out.push(ChannelEvent::ApprovalChoices { request_id: key, choices });
                    }
                }
                "item/fileChange/requestApproval" => {
                    let change = item.as_ref().and_then(|i| st.child_changes.get(i)).cloned().unwrap_or(Value::Null);
                    let (choices, options) = codex_file_change_approval_choices(&params);
                    st.pending.insert(
                        key.clone(),
                        CodexPendingApproval {
                            rpc_id: id.clone(),
                            method: m.to_string(),
                            options,
                            question_keys: Vec::new(),
                        },
                    );
                    out.push(ChannelEvent::ApprovalAsked {
                        request_id: Some(key.clone()),
                        call_id: item,
                        name: Some("fileChange".into()),
                        input: change,
                        replyable: true,
                        detail: reason,
                    });
                    if !choices.is_empty() {
                        out.push(ChannelEvent::ApprovalChoices { request_id: key, choices });
                    }
                }
                "item/permissions/requestApproval" => {
                    let (detail, choices, options) = codex_permission_grant(&params);
                    let (rpc_id, method) = (id.clone(), m.to_string());
                    st.pending.insert(key.clone(), CodexPendingApproval { rpc_id, method, options, question_keys: Vec::new() });
                    out.push(ChannelEvent::ApprovalAsked {
                        request_id: Some(key.clone()), call_id: item, name: Some("request_permissions".into()),
                        input: json!({}), replyable: true, detail: Some(detail),
                    });
                    out.push(ChannelEvent::ApprovalChoices { request_id: key, choices });
                }
                m if m.ends_with("requestApproval") || m.ends_with("Approval") => {
                    st.pending.insert(
                        key.clone(),
                        CodexPendingApproval {
                            rpc_id: id.clone(),
                            method: m.to_string(),
                            options: Vec::new(),
                            question_keys: Vec::new(),
                        },
                    );
                    out.push(ChannelEvent::ApprovalAsked {
                        request_id: Some(key),
                        call_id: item,
                        name: None,
                        input: Value::Null,
                        replyable: false,
                        detail: reason,
                    })
                }
                _ => {}
            }
            if let Some(sid) = from.filter(|_| !out.is_empty()) {
                out = st.children.ask(&sid, st.turn.is_some(), out);
            }
        }
        // 通知
        (Some(m), None) => match m {
            "thread/started" => {
                if st.boot_pending {
                    return (out, send);
                }
                let thread = params.get("thread").cloned().unwrap_or(Value::Null);
                let id = thread.get("id").and_then(|x| x.as_str()).map(String::from);
                let is_child = thread.get("parentThreadId").is_some_and(|x| !x.is_null())
                    || thread.get("source").and_then(|s| s.get("subAgent")).is_some();
                let ephemeral = thread.get("ephemeral").and_then(Value::as_bool) == Some(true);
                let source = thread.get("threadSource").and_then(Value::as_str);
                // 私有服务还会发起 thread_title 等后台线程；只跟用户在 TUI 打开的对话。
                // 老版本不报 threadSource 时仅允许初次绑定或 0 轮按需挂 TUI 接管，不能凭一个新根线程猜用户换了对话。
                let foreground = source == Some("user")
                    || (source.is_none() && (st.thread.is_none() || st.awaiting_tui_takeover));
                if let Some(id) = id.filter(|id| !is_child && !ephemeral && foreground && st.thread.as_ref() != Some(id)) {
                    let path = thread.get("path").and_then(|x| x.as_str()).map(String::from);
                    st.awaiting_tui_takeover = false;
                    st.has_rollout = false;
                    join(st, id, path, &mut out, &mut send);
                }
            }
            "serverRequest/resolved" => {
                if let Some(id) = params.get("requestId") {
                    let key = rpc_id_key(id);
                    st.pending.remove(&key);
                    st.asks.remove(&key);
                    out.push(ChannelEvent::ApprovalResolved { request_id: Some(key.clone()) });
                    out.extend(st.children.answered(&key));
                }
            }
            // 配置里写错了什么：不带线程号
            "configWarning" => {
                if let Some(text) = params.get("summary").and_then(Value::as_str).filter(|t| !is_noise(t)) {
                    out.push(ChannelEvent::Notice(redact_cap(&format!("Codex 配置提醒：{text}"))));
                }
            }
            _ if !ours(st, &params) => {
                if let Some(sid) = thread_of(&params) {
                    out = child_event(m, &sid, &params, st);
                }
            }
            "mcpServer/startupStatus/updated" => {
                if thread_of(&params).is_some()
                    && params.get("environmentId").is_none_or(Value::is_null)
                {
                    let status = match params.get("status").and_then(Value::as_str) {
                        Some("starting") => "starting",
                        Some("ready") => "ready",
                        Some("failed") => "failed",
                        Some("cancelled") => "cancelled",
                        _ => return (out, send),
                    };
                    if let Some(name) = params.get("name").and_then(Value::as_str)
                        .filter(|name| !name.trim().is_empty() && name.len() <= 128)
                    {
                        out.push(ChannelEvent::McpStartup { name: crate::sessions::redact_sensitive_text(name), status });
                    }
                }
            }
            "thread/status/changed" => {
                // 订阅前也会广播：用它补回合边界，并在线程开始干活时（rollout 已落盘）再订一次
                match params
                    .get("status")
                    .and_then(|s| s.get("type"))
                    .and_then(|x| x.as_str())
                {
                    Some("active") => {
                        st.has_rollout = true;
                        out.push(ChannelEvent::TurnStart);
                        if !st.subscribed {
                            if let Some(id) = st.thread.clone() {
                                send.push(st.call("thread/resume", json!({ "threadId": id }), "resume"));
                            }
                        }
                    }
                    Some("idle") => out.push(ChannelEvent::TurnEnd {
                        reason: Some("end_turn".into()),
                    }),
                    _ => {}
                }
            }
            "error" => {
                let message = params.pointer("/error/message").and_then(Value::as_str).unwrap_or("这次请求失败");
                if params.get("willRetry").and_then(Value::as_bool) == Some(true) {
                    out.push(ChannelEvent::Retrying(format!("正在重试：{message}")));
                } else {
                    out.push(ChannelEvent::TurnEnd { reason: Some("failed".into()) });
                    out.push(ChannelEvent::ErrorDetail(message.to_string()));
                }
            }
            "turn/started" => {
                st.has_rollout = true;
                st.turn = params.pointer("/turn/id").and_then(Value::as_str).map(String::from);
                st.children.main_started();
                out.push(ChannelEvent::TurnStart);
            }
            "turn/completed" => {
                st.turn = None;
                let status = params
                    .get("turn")
                    .and_then(|t| t.get("status"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("completed");
                out.push(ChannelEvent::TurnEnd {
                    reason: Some(if status == "completed" {
                        "end_turn".into()
                    } else {
                        status.to_string()
                    }),
                });
                if let Some(message) = params.pointer("/turn/error/message").and_then(Value::as_str) {
                    out.push(ChannelEvent::ErrorDetail(message.to_string()));
                }
                out.extend(st.children.main_ended());
            }
            "warning" | "guardianWarning" => {
                if let Some(text) = params.get("message").and_then(Value::as_str).filter(|t| !is_noise(t)) {
                    out.push(ChannelEvent::Notice(redact_cap(&format!("Codex 提醒：{text}"))));
                }
            }
            "model/rerouted" => {
                let name = |k: &str| params.get(k).and_then(Value::as_str).unwrap_or("另一个模型").to_string();
                out.push(ChannelEvent::Notice(format!("这一轮 {} 临时换成了 {}", name("fromModel"), name("toModel"))));
            }
            // 「帮我批准」档由 Codex 自己审：没放行的要让人知道
            "item/autoApprovalReview/completed" => {
                let status = params.pointer("/review/status").and_then(Value::as_str).unwrap_or("");
                if matches!(status, "denied" | "timedOut" | "aborted") {
                    let what = ["/action/command", "/action/program", "/action/target", "/action/toolName"]
                        .iter()
                        .find_map(|p| params.pointer(p).and_then(Value::as_str))
                        .map(|c| format!("：{}", c.chars().take(120).collect::<String>()))
                        .unwrap_or_default();
                    let why = params.pointer("/review/rationale").and_then(Value::as_str).map(|r| format!("（{r}）")).unwrap_or_default();
                    let head = if status == "denied" { "自动审查没有放行" } else { "自动审查没有结果，这一步没执行" };
                    out.push(ChannelEvent::Notice(redact_cap(&format!("{head}{what}{why}"))));
                }
            }
            "hook/completed" => {
                let status = params.pointer("/run/status").and_then(Value::as_str).unwrap_or("");
                if matches!(status, "failed" | "blocked") {
                    let event = params.pointer("/run/eventName").and_then(Value::as_str).unwrap_or("");
                    let why = params.pointer("/run/statusMessage").and_then(Value::as_str).map(|r| format!("：{r}")).unwrap_or_default();
                    let head = if status == "blocked" { "拦下了这一步" } else { "运行失败" };
                    out.push(ChannelEvent::Notice(redact_cap(&format!("钩子 {event} {head}{why}"))));
                }
            }
            "item/commandExecution/outputDelta" => {
                if let (Some(id), Some(d)) = (params.get("itemId").and_then(Value::as_str), params.get("delta").and_then(Value::as_str)) {
                    out.push(ChannelEvent::LiveToolOutput { call_id: id.into(), text: d.into(), replace: false });
                }
            }
            "item/mcpToolCall/progress" => {
                if let (Some(id), Some(d)) = (params.get("itemId").and_then(Value::as_str), params.get("message").and_then(Value::as_str)) {
                    out.push(ChannelEvent::LiveToolOutput { call_id: id.into(), text: format!("{d}\n"), replace: false });
                }
            }
            // 边写补丁边报改到哪了
            "item/fileChange/patchUpdated" => {
                if let (Some(id), Some(changes)) = (params.get("itemId").and_then(Value::as_str), params.get("changes")) {
                    out.push(ChannelEvent::ToolStart { call_id: Some(id.into()), name: "fileChange".into(), input: json!({ "changes": changes }) });
                }
            }
            "item/agentMessage/delta" | "item/plan/delta" => {
                if let Some(d) = params.get("delta").and_then(|x| x.as_str()) {
                    out.push(ChannelEvent::TextDelta(d.to_string()));
                }
            }
            // 用量以会话文件为准；这里主要拿它报的窗口（官方账号的模型窗口只有它说得准）
            "thread/tokenUsage/updated" => {
                let used = params.pointer("/tokenUsage/last/inputTokens").and_then(Value::as_u64);
                let size = params.pointer("/tokenUsage/modelContextWindow").and_then(Value::as_u64).filter(|n| *n > 0);
                if let Some(used) = used.filter(|n| *n > 0 || size.is_some()) {
                    out.push(ChannelEvent::Usage(ChannelUsageDto { used, size }));
                }
            }
            "account/rateLimits/updated" => out.extend(extras::quota(crate::official_quota::codex_pushed_windows(&params))),
            "thread/goal/updated" | "thread/goal/cleared" => out.push(goal::codex_event(&params)),
            "turn/plan/updated" => {
                if let Some(arr) = params.get("plan").and_then(Value::as_array) {
                    let entries: Vec<ChannelPlanEntryDto> = arr
                        .iter()
                        .filter_map(|step| {
                            let text = step.get("step").and_then(Value::as_str)?.trim();
                            if text.is_empty() {
                                return None;
                            }
                            let status = match step.get("status").and_then(Value::as_str) {
                                Some("completed") => "completed",
                                Some("inProgress") | Some("in_progress") => "in_progress",
                                _ => "pending",
                            };
                            Some(ChannelPlanEntryDto {
                                text: text.to_string(),
                                status: status.to_string(),
                                priority: None,
                            })
                        })
                        .collect();
                    out.push(ChannelEvent::Plan(entries));
                }
            }
            // 推理摘要（`**小标题**` + 一段话；一个推理条目可分几段，每段开头先报 summaryPartAdded）。
            // 摘要没开（或模型不给）时只有原始推理增量（第三方模型经网关常见），拿它兜底
            "item/reasoning/summaryPartAdded" => out.push(ChannelEvent::ThinkingPartBreak),
            "item/reasoning/summaryTextDelta" => {
                if let Some(id) = params.get("itemId").and_then(|x| x.as_str()) {
                    st.summarized.insert(id.to_string());
                }
                if let Some(d) = params.get("delta").and_then(|x| x.as_str()) {
                    out.push(ChannelEvent::ThinkingDelta(d.to_string()));
                }
            }
            "item/reasoning/textDelta" => {
                let summarized = params
                    .get("itemId")
                    .and_then(|x| x.as_str())
                    .is_some_and(|id| st.summarized.contains(id));
                if let (false, Some(d)) = (summarized, params.get("delta").and_then(|x| x.as_str())) {
                    out.push(ChannelEvent::ThinkingDelta(d.to_string()));
                }
            }
            "item/started" | "item/completed" => {
                let item = params.get("item").cloned().unwrap_or(Value::Null);
                let id = item.get("id").and_then(|x| x.as_str()).map(String::from);
                let ty = item.get("type").and_then(|x| x.as_str()).unwrap_or("");
                let started = m == "item/started";
                adopt_children(&item, st);
                if let Some((name, input)) = item_tool(&item) {
                    // 图片查看等只报「做完」、没报「开始」：补上开始，不然这一步看不见
                    out.push(ChannelEvent::ToolStart { call_id: id.clone(), name, input });
                    if started {
                        return (out, send);
                    }
                    if let Some(call_id) = id.clone() {
                        if let Some(text) = item_output(&item) {
                            out.push(ChannelEvent::LiveToolOutput { call_id: call_id.clone(), text, replace: true });
                        }
                        let status = item_status(&item);
                        if status != "completed" {
                            out.push(ChannelEvent::LiveToolPatch {
                                call_id, parent_id: None, name: None, input: None, status: Some(status), output_delta: None, diff: None,
                            });
                        }
                    }
                    out.push(ChannelEvent::ToolEnd { call_id: id });
                    return (out, send);
                }
                match ty {
                    "agentMessage" | "plan" if started => out.push(ChannelEvent::TextBreak),
                    "reasoning" if started => out.push(ChannelEvent::ThinkingBreak),
                    "contextCompaction" if started => {
                        out.push(ChannelEvent::StatusLine(Some("正在压缩上下文…".into())));
                    }
                    "contextCompaction" => {
                        out.push(ChannelEvent::StatusLine(None));
                        out.push(ChannelEvent::Notice("已压缩上下文".into()));
                    }
                    _ => {}
                }
            }
            _ => {}
        },
        (None, None) => {}
    }
    (out, send)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn joined() -> (CodexState, Tracker) {
        let mut st = CodexState { thread: Some("main".into()), ..Default::default() };
        let mut t = Tracker::new("t", "codex", "codex");
        play(&mut st, &mut t, 1, &[json!({ "method": "turn/started", "params": { "threadId": "main", "turn": { "id": "u1" } } })]);
        (st, t)
    }

    fn play(st: &mut CodexState, t: &mut Tracker, now: i64, msgs: &[Value]) {
        for m in msgs {
            for ev in map_codex(m, st).0 {
                t.apply(ev, now);
            }
        }
    }

    fn item(thread: &str, phase: &str, item: Value) -> Value {
        json!({ "method": format!("item/{phase}"), "params": { "threadId": thread, "item": item } })
    }

    /// 0.180.0 实录：主对话先结束，子 Agent 才来要审批、跑命令（退出码 3）、交结果
    #[test]
    fn child_thread_asks_runs_and_reports_on_its_own_row() {
        let (mut st, mut t) = joined();
        let spawn = |status: &str, to: Value| json!({ "type": "collabAgentToolCall", "id": "c1", "tool": "spawnAgent", "status": status,
            "senderThreadId": "main", "receiverThreadIds": to, "prompt": "查三篇文献", "agentsStates": {} });
        play(&mut st, &mut t, 2, &[
            item("main", "started", spawn("inProgress", json!([]))),
            item("main", "completed", spawn("completed", json!(["sub"]))),
            json!({ "method": "turn/started", "params": { "threadId": "sub", "turn": { "id": "u2" } } }),
            json!({ "method": "thread/status/changed", "params": { "threadId": "main", "status": { "type": "idle" } } }),
            json!({ "method": "turn/completed", "params": { "threadId": "main", "turn": { "id": "u1", "status": "completed" } } }),
        ]);
        let spawned = t.snap.live_tools.iter().find(|x| x.call_id == "c1").unwrap();
        assert_eq!((spawned.name.as_str(), spawned.status.as_str()), ("spawn_agent", "completed"));
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
        let task = &t.snap.extras.tasks[0];
        assert_eq!((task.id.as_str(), task.tool_use_id.as_deref(), task.kind, task.status, task.title.as_str()), ("sub", Some("c1"), "agent", "running", "查三篇文献"));

        let cmd = |status: &str, out: Value| json!({ "type": "commandExecution", "id": "x1", "command": "python a.py", "status": status, "aggregatedOutput": out });
        play(&mut st, &mut t, 9_000, &[
            item("sub", "started", cmd("inProgress", Value::Null)),
            json!({ "method": "item/commandExecution/requestApproval", "id": 0, "params": { "threadId": "sub", "turnId": "u2", "itemId": "x1", "command": "python a.py" } }),
        ]);
        let a = t.snap.approval.clone().unwrap();
        assert_eq!((a.request_id.as_deref(), a.replyable, a.command.as_deref(), a.origin.as_deref()), (Some("0"), true, Some("python a.py"), Some("子 Agent「查三篇文献」")));
        assert_eq!(st.children.waiting(), Some("sub"));
        assert!(st.pending.contains_key("0"), "能从聊天里答");

        play(&mut st, &mut t, 9_100, &[json!({ "method": "serverRequest/resolved", "params": { "threadId": "sub", "requestId": 0 } })]);
        assert!(t.snap.approval.is_none());
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed", "替它开的那一轮要收掉");

        play(&mut st, &mut t, 9_200, &[
            json!({ "method": "item/commandExecution/outputDelta", "params": { "threadId": "sub", "itemId": "x1", "delta": "0\r\n" } }),
            json!({ "method": "item/commandExecution/outputDelta", "params": { "threadId": "sub", "itemId": "x1", "delta": "1\r\n" } }),
        ]);
        let live = |t: &Tracker| t.snap.live_tools.iter().find(|x| x.call_id == "x1").cloned().unwrap();
        assert_eq!((live(&t).parent_id.as_deref(), live(&t).output_tail.as_deref()), (Some("c1"), Some("0\r\n1\r\n")));
        play(&mut st, &mut t, 9_300, &[
            item("sub", "completed", cmd("failed", json!("0\r\n1\r\n2\r\n"))),
            item("sub", "completed", json!({ "type": "agentMessage", "id": "m", "text": "找到三篇" })),
            json!({ "method": "turn/completed", "params": { "threadId": "sub", "turn": { "id": "u2", "status": "completed" } } }),
        ]);
        assert_eq!((live(&t).status.as_str(), live(&t).output_tail.as_deref()), ("failed", Some("0\r\n1\r\n2\r\n")));
        let task = &t.snap.extras.tasks[0];
        assert_eq!((task.status, task.output.as_deref()), ("completed", Some("找到三篇")));
        assert!(t.snap.live_text.is_none(), "子 Agent 的话不进主对话");
    }

    /// 子 Agent 改文件的审批请求里不带内容，要从它前一步补；不能拿主对话最近那个工具充数
    #[test]
    fn child_file_change_shows_its_own_diff() {
        let (mut st, mut t) = joined();
        play(&mut st, &mut t, 2, &[
            item("main", "started", json!({ "type": "commandExecution", "id": "m1", "command": "ls" })),
            item("main", "started", json!({ "type": "subAgentActivity", "id": "c1", "kind": "started", "agentThreadId": "sub", "agentPath": "/root/writer" })),
            item("sub", "started", json!({ "type": "fileChange", "id": "f1", "status": "inProgress", "changes": [{ "path": "a.txt", "kind": { "type": "update" }, "diff": "@@ -1 +1 @@\n-a\n+b" }] })),
            json!({ "method": "item/fileChange/requestApproval", "id": 7, "params": { "threadId": "sub", "itemId": "f1" } }),
        ]);
        let a = t.snap.approval.as_ref().unwrap();
        assert_eq!((a.path.as_deref(), a.origin.as_deref()), (Some("a.txt"), Some("子 Agent「writer」")));
        assert!(a.diff.as_deref().is_some_and(|d| d.contains("+b")));
    }

    #[test]
    fn web_search_images_and_failures_are_steps_too() {
        let (mut st, mut t) = joined();
        play(&mut st, &mut t, 2, &[
            item("main", "started", json!({ "type": "webSearch", "id": "w1", "query": "mesa", "action": { "type": "search", "query": "mesa" }, "results": null })),
            item("main", "completed", json!({ "type": "webSearch", "id": "w1", "query": "mesa", "action": { "type": "openPage", "url": "https://a.b" }, "results": null })),
            item("main", "completed", json!({ "type": "imageView", "id": "v1", "path": "C:/a.png" })),
            item("main", "completed", json!({ "type": "imageGeneration", "id": "g1", "status": "completed", "revisedPrompt": "a dot", "result": "AAAA" })),
            item("main", "started", json!({ "type": "mcpToolCall", "id": "p1", "tool": "lookup", "arguments": { "q": 1 }, "status": "inProgress" })),
            json!({ "method": "item/mcpToolCall/progress", "params": { "threadId": "main", "itemId": "p1", "message": "50%" } }),
        ]);
        let get = |t: &Tracker, id: &str| t.snap.live_tools.iter().find(|x| x.call_id == id).cloned().unwrap();
        assert_eq!((get(&t, "w1").name.as_str(), get(&t, "w1").status.as_str()), ("web_search", "completed"));
        assert!(get(&t, "w1").input.contains("https://a.b"));
        assert_eq!(get(&t, "v1").name, "view_image");
        assert!(!get(&t, "g1").input.contains("AAAA"), "图片内容不进快照");
        assert_eq!(get(&t, "p1").output_tail.as_deref(), Some("50%\n"));
        play(&mut st, &mut t, 3, &[item("main", "completed", json!({ "type": "mcpToolCall", "id": "p1", "tool": "lookup", "arguments": { "q": 1 }, "status": "failed", "error": { "message": "连不上" } }))]);
        assert_eq!((get(&t, "p1").status.as_str(), get(&t, "p1").output_tail.as_deref()), ("failed", Some("连不上")));
    }

    #[test]
    fn extra_permissions_are_answered_with_the_whole_body() {
        let (mut st, mut t) = joined();
        play(&mut st, &mut t, 2, &[json!({ "method": "item/permissions/requestApproval", "id": 3, "params": { "threadId": "main", "itemId": "i", "reason": "要下载",
            "permissions": { "network": { "enabled": true }, "fileSystem": { "read": null, "write": ["D:/out"] } } } })]);
        let a = t.snap.approval.as_ref().unwrap();
        assert!(a.replyable);
        assert_eq!(a.detail.as_deref(), Some("要下载\n访问网络\n写入 D:/out"));
        let body = |d: &str| codex_resolve_decision(&st.pending["3"], d).unwrap();
        assert_eq!(body("allow")["scope"], "turn");
        assert_eq!(body("allow_always")["permissions"]["fileSystem"]["write"][0], "D:/out");
        assert_eq!(body("deny"), json!({ "permissions": {}, "scope": "turn" }));
    }

    #[test]
    fn notices_say_what_changed_and_skip_the_noise() {
        let (mut st, _) = joined();
        let mut said = |m: Value| map_codex(&m, &mut st).0.into_iter().find_map(|e| match e { ChannelEvent::Notice(t) => Some(t), _ => None });
        assert_eq!(said(json!({ "method": "warning", "params": { "threadId": "main", "message": "Model metadata for `x` not found." } })), None);
        assert_eq!(said(json!({ "method": "configWarning", "params": { "summary": "`[features].collab` is deprecated." } })), None);
        assert!(said(json!({ "method": "warning", "params": { "threadId": "main", "message": "Long threads can be less accurate" } })).unwrap().contains("Long threads"));
        assert_eq!(said(json!({ "method": "model/rerouted", "params": { "threadId": "main", "fromModel": "a", "toModel": "b", "reason": "x" } })).unwrap(), "这一轮 a 临时换成了 b");
        let review = json!({ "method": "item/autoApprovalReview/completed", "params": { "threadId": "main", "review": { "status": "denied", "rationale": "会删文件" }, "action": { "type": "command", "command": "rm -rf x" } } });
        assert_eq!(said(review).unwrap(), "自动审查没有放行：rm -rf x（会删文件）");
    }
}
