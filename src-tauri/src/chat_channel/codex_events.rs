//! Codex app-server 通知与服务端请求 → Mesa `ChannelEvent` 映射纯函数。

use super::*;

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
            if !ours(st, &params) {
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
                        input: Value::Null,
                        replyable: true,
                        detail: reason,
                    });
                    if !choices.is_empty() {
                        out.push(ChannelEvent::ApprovalChoices { request_id: key, choices });
                    }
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
                    out.push(ChannelEvent::ApprovalResolved {
                        request_id: Some(key),
                    });
                }
            }
            _ if !ours(st, &params) => {}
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
                match ty {
                    "agentMessage" | "plan" if started => out.push(ChannelEvent::TextBreak),
                    "reasoning" if started => out.push(ChannelEvent::ThinkingBreak),
                    "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" => {
                        if started {
                            let (name, input) = match ty {
                                "commandExecution" => (
                                    "commandExecution".to_string(),
                                    json!({ "command": item.get("command").cloned().unwrap_or(Value::Null) }),
                                ),
                                "fileChange" => (
                                    "fileChange".to_string(),
                                    json!({ "changes": item.get("changes").cloned().unwrap_or(Value::Null) }),
                                ),
                                _ => (
                                    item.get("tool")
                                        .and_then(|x| x.as_str())
                                        .unwrap_or(ty)
                                        .to_string(),
                                    item.get("arguments").cloned().unwrap_or(Value::Null),
                                ),
                            };
                            out.push(ChannelEvent::ToolStart {
                                call_id: id,
                                name,
                                input,
                            });
                        } else {
                            out.push(ChannelEvent::ToolEnd { call_id: id });
                        }
                    }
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
