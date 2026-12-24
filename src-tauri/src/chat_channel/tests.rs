use super::*;

#[test]
fn codex_fork_params_and_usage_event_shapes() {
    let p = codex_fork_params("thr-1", "/repo/demo", Some("gpt-5.2"));
    assert_eq!(p["threadId"], "thr-1");
    assert_eq!(p["ephemeral"], true);
    assert_eq!(p["sandbox"], "read-only");
    assert_eq!(p["approvalPolicy"], "never");
    assert_eq!(p["excludeTurns"], true);
    assert_eq!(p["cwd"], "/repo/demo");
    assert_eq!(p["model"], "gpt-5.2");

    let p2 = codex_fork_params("thr-2", "/repo/demo", Some("  "));
    assert!(p2.get("model").is_none());

    let ev = codex_token_usage_event(
        &json!({
            "inputTokens": 1200,
            "cachedInputTokens": 800,
            "cacheWriteInputTokens": 0,
            "outputTokens": 150
        }),
        Some("gpt-5.2"),
        "2026-12-01",
    )
    .expect("应生成用量事件");
    assert_eq!(ev.input, 400);
    assert_eq!(ev.cache_read, 800);
    assert_eq!(ev.output, 150);
    assert_eq!(ev.model, "gpt-5.2");
}

#[test]
fn codex_ephemeral_fork_ask_streams_and_unsubscribes_over_mock_ws() {
    use std::net::TcpListener;
    fn ws_server_text_frame(payload: &[u8]) -> Vec<u8> {
        let mut out = vec![0x81u8];
        let n = payload.len();
        if n < 126 {
            out.push(n as u8);
        } else {
            out.push(126);
            out.extend_from_slice(&(n as u16).to_be_bytes());
        }
        out.extend_from_slice(payload);
        out
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let saw_unsub = Arc::new(AtomicBool::new(false));
    let saw_unsub_bg = saw_unsub.clone();
    let srv = std::thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        let mut head = Vec::new();
        let mut b = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            s.read_exact(&mut b).unwrap();
            head.push(b[0]);
        }
        s.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
            .unwrap();
        let mut s_write = s.try_clone().unwrap();
        let mut send_json = |v: Value| {
            let frame = ws_server_text_frame(v.to_string().as_bytes());
            let _ = s_write.write_all(&frame);
        };
        while let Ok(Some(bytes)) = ws_read_message(&mut s, &mut |_| {}) {
            let msg: Value = serde_json::from_slice(&bytes).unwrap();
            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            let id = msg.get("id").and_then(Value::as_i64);
            match method {
                "initialize" => send_json(json!({ "id": id, "result": {} })),
                "thread/fork" => {
                    assert_eq!(msg.pointer("/params/ephemeral"), Some(&json!(true)));
                    assert_eq!(msg.pointer("/params/sandbox"), Some(&json!("read-only")));
                    assert_eq!(msg.pointer("/params/approvalPolicy"), Some(&json!("never")));
                    send_json(json!({ "id": id, "result": { "thread": { "id": "fork-99", "ephemeral": true } } }));
                }
                "turn/start" => {
                    send_json(json!({ "id": id, "result": { "turn": { "id": "turn-1" } } }));
                    send_json(json!({
                        "method": "item/started",
                        "params": { "threadId": "fork-99", "item": { "type": "commandExecution", "command": "cat src/main.rs" } }
                    }));
                    send_json(json!({
                        "method": "item/agentMessage/delta",
                        "params": { "threadId": "fork-99", "delta": "原会话记住了 " }
                    }));
                    send_json(json!({
                        "method": "item/agentMessage/delta",
                        "params": { "threadId": "fork-99", "delta": "7319。" }
                    }));
                    send_json(json!({
                        "method": "thread/tokenUsage/updated",
                        "params": {
                            "threadId": "fork-99",
                            "turnId": "turn-1",
                            "tokenUsage": { "last": { "inputTokens": 500, "cachedInputTokens": 200, "outputTokens": 40, "reasoningOutputTokens": 0, "totalTokens": 540 } }
                        }
                    }));
                    send_json(json!({
                        "method": "item/completed",
                        "params": { "threadId": "fork-99", "item": { "type": "agentMessage", "text": "原会话记住了 7319。" } }
                    }));
                    send_json(json!({
                        "method": "turn/completed",
                        "params": { "threadId": "fork-99", "turn": { "id": "turn-1", "status": "completed" } }
                    }));
                }
                "thread/unsubscribe" => {
                    if msg.pointer("/params/threadId") == Some(&json!("fork-99")) {
                        saw_unsub_bg.store(true, Ordering::Release);
                    }
                    break;
                }
                _ => {}
            }
        }
    });

    let mut updates = Vec::new();
    let mut cb = |u: crate::project_assistant::StreamUpdate| updates.push(u);
    let ans = codex_ephemeral_fork_ask(
        CodexAsideForkReq {
            port,
            token: "tok".into(),
            thread_id: "main-1".into(),
            cwd: "/repo/demo".into(),
            model: Some("gpt-5.2".into()),
            prompt: "刚才的数是？".into(),
        },
        Arc::new(AtomicBool::new(false)),
        Some(&mut cb),
    )
    .unwrap_or_else(|_| panic!("应成功完成 ephemeral 分叉问答"));
    let _ = srv.join();
    assert_eq!(ans.text, "原会话记住了 7319。");
    assert_eq!(ans.events.len(), 1);
    assert_eq!(ans.events[0].input, 300);
    assert_eq!(ans.events[0].cache_read, 200);
    assert!(updates.iter().any(|u| u.step.as_deref().is_some_and(|s| s.contains("src/main.rs"))));
    assert!(updates.iter().any(|u| u.text.as_deref().is_some_and(|t| t.contains("原会话记住了"))));
    assert!(saw_unsub.load(Ordering::Acquire), "收尾应发送 thread/unsubscribe");
}

#[cfg(unix)]
#[test]
fn prune_kills_recorded_server_of_dead_owner_only_when_start_time_matches() {
    use std::os::unix::process::CommandExt;
    let root_dir = std::env::temp_dir().join(format!("cc-prune-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&root_dir).unwrap();
    let root = &root_dir;
    let spawn = || {
        let mut cmd = std::process::Command::new("sleep");
        cmd.arg("30").process_group(0);
        cmd.spawn().unwrap()
    };
    // 主人不在（目录名开头不是进程号）、记录对得上：结束并删目录
    let mut orphan = spawn();
    let gone = root.join("nopid-tab-aaaa");
    std::fs::create_dir_all(&gone).unwrap();
    record_server_pid(&gone, orphan.id());
    // 记录的启动时间对不上（进程号被复用）：不碰
    let mut other = spawn();
    let reused = root.join("nopid-tab-bbbb");
    std::fs::create_dir_all(&reused).unwrap();
    std::fs::write(reused.join(SERVER_PID_FILE), format!("{} 1", other.id())).unwrap();
    prune_channel_dirs(root);
    assert!(!orphan.wait().unwrap().success(), "记录对得上的服务被结束");
    assert!(other.try_wait().unwrap().is_none(), "启动时间对不上的不碰");
    assert!(!gone.exists() && !reused.exists());
    let _ = other.kill();
    let _ = other.wait();
    assert_eq!(parse_server_pid("123 456\n"), Some((123, 456)));
    assert_eq!(parse_server_pid("123"), None);
    let _ = std::fs::remove_dir_all(root);
}

fn tracker() -> Tracker {
    Tracker::new("tab-1", "claude-code", "hooks")
}

fn rec(line: &str) -> crate::hooks::HookRecord {
    crate::hooks::parse_log_records(line).into_iter().next().unwrap()
}

fn ps(state: crate::program_status::State, kind: Option<crate::program_status::BlockedKind>, msg: Option<&str>) -> crate::program_status::Report {
    crate::program_status::Report { state, kind, msg: msg.map(str::to_string) }
}

/// 把一串程序状态报告喂给 program-status 旁路（与 program_status_report 同一套：先按「这一轮开着没有」映射再应用）
fn feed_ps(t: &mut Tracker, reports: &[crate::program_status::Report]) {
    for (i, r) in reports.iter().enumerate() {
        for ev in map_program_status(r, is_open(&t.snap.turn)) {
            t.apply(ev, i as i64);
        }
    }
}

#[test]
fn final_failure_overrides_early_idle_and_preserves_redacted_error() {
    let mut st = CodexState::default();
    st.thread = Some("s".into());
    let mut t = tracker();
    t.apply(ChannelEvent::TurnStart, 1);
    for msg in [
        json!({"method":"thread/status/changed","params":{"threadId":"s","status":{"type":"idle"}}}),
        json!({"method":"turn/completed","params":{"threadId":"s","turn":{"status":"failed","error":{"message":"Bearer sk-live-secret-987654"}}}}),
        json!({"method":"thread/status/changed","params":{"threadId":"s","status":{"type":"idle"}}}),
    ] { for ev in map_codex(&msg, &mut st).0 { t.apply(ev, 2); } }
    let turn = t.snap.turn.as_ref().unwrap();
    assert_eq!(turn.status, "failed");
    assert!(!turn.error.as_ref().unwrap().contains("sk-live-secret-987654"));
    t.apply(ChannelEvent::TurnStart, 3);
    assert!(t.snap.turn.as_ref().unwrap().error.is_none());
}

#[test]
fn retry_and_question_events_keep_truthful_waiting_state() {
    let mut st = OpenCodeState::default();
    let mut t = tracker();
    for ev in map_opencode(&json!({"type":"session.status","properties":{"sessionID":"s","status":{"type":"retry","attempt":2,"message":"rate limited"}}}), &mut st) { t.apply(ev, 1); }
    assert!(t.snap.retry.as_ref().unwrap().contains("第 2 次"));
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
    for ev in map_opencode(&json!({"type":"question.asked","properties":{"sessionID":"s","id":"q","questions":[{"question":"选择哪种？","options":[{"label":"A"},{"label":"B"}]}]}}), &mut st) { t.apply(ev, 2); }
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
    let a = t.snap.approval.as_ref().unwrap();
    assert!(a.replyable && a.questions.is_some(), "题目齐全就能在聊天里答");
    assert!(a.detail.as_ref().unwrap().contains("选择哪种？"));
    for ev in map_opencode(&json!({"type":"question.replied","properties":{"sessionID":"s","requestID":"other"}}), &mut st) { t.apply(ev, 3); }
    assert!(t.snap.approval.is_some());
    for ev in map_opencode(&json!({"type":"question.replied","properties":{"sessionID":"s","requestID":"q"}}), &mut st) { t.apply(ev, 4); }
    assert!(t.snap.approval.is_none());
    for ev in map_opencode(&json!({"type":"session.error","properties":{"sessionID":"s","error":{"name":"APIError","data":{"message":"quota exceeded"}}}}), &mut st) { t.apply(ev, 5); }
    assert_eq!(t.snap.turn.as_ref().unwrap().error.as_deref(), Some("quota exceeded"));
    assert!(t.snap.retry.is_none());
}

#[test]
fn codex_blocking_input_and_mcp_forms_wait_without_fabricated_approval_choices() {
    // (方法, 能不能在聊天里答)：题目没给 id 的 requestUserInput 拼不出回包，仍去终端答；MCP 弹问照表单答
    for (method, replyable) in [("item/tool/requestUserInput", false), ("mcpServer/elicitation/request", true)] {
        let mut st = CodexState::default();
        st.thread = Some("s".into());
        let mut t = tracker();
        let req = json!({"id":9,"method":method,"params":{"threadId":"s","itemId":"i","isBlocking":true,
            "message":"请补充信息", "questions":[{"question":"选择哪种？"}],
            "requestedSchema":{"type":"object","properties":{"name":{"type":"string"}},"required":["name"]}}});
        for ev in map_codex(&req, &mut st).0 { t.apply(ev, 1); }
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        let a = t.snap.approval.as_ref().unwrap();
        assert_eq!(a.replyable, replyable);
        assert!(a.choices.is_empty());
        assert_eq!((a.questions.is_some(), st.asks.len()), (replyable, usize::from(replyable)));
        for ev in map_codex(&json!({"method":"serverRequest/resolved","params":{"threadId":"s","requestId":9}}), &mut st).0 { t.apply(ev, 2); }
        assert!(t.snap.approval.is_none() && st.asks.is_empty());
    }
    let mut st = CodexState::default();
    st.thread = Some("s".into());
    assert!(map_codex(&json!({"id":10,"method":"item/tool/requestUserInput","params":{"threadId":"s","isBlocking":false}}), &mut st).0.is_empty());
    let events = map_codex(&json!({"method":"error","params":{"threadId":"s","willRetry":true,"error":{"message":"busy"}}}), &mut st).0;
    assert!(matches!(&events[0], ChannelEvent::Retrying(message) if message.contains("busy")));
}

/// Codex 0.180.0 实录：用不用某个 MCP 工具也走弹问请求，按审批画、回包带要记多久
#[test]
fn codex_mcp_tool_approval_is_a_choice_card_not_a_form() {
    let mut st = CodexState::default();
    st.thread = Some("s".into());
    let mut t = tracker();
    let req = json!({"id":4,"method":"mcpServer/elicitation/request","params":{"threadId":"s","serverName":"fake","mode":"form",
        "_meta":{"codex_approval_kind":"mcp_tool_call","persist":["session","always"],"tool_name":"ask","tool_description":"ask user","tool_params":{"q":"x"}},
        "message":"Allow the fake MCP server to run tool \"ask\"?","requestedSchema":{"type":"object","properties":{}}}});
    for ev in map_codex(&req, &mut st).0 { t.apply(ev, 1); }
    let a = t.snap.approval.clone().unwrap();
    assert_eq!((a.tool_name.as_deref(), a.replyable, a.questions.is_none()), (Some("mcp__fake__ask"), true, true));
    assert_eq!(a.choices.iter().map(|c| c.label.as_str()).collect::<Vec<_>>(), ["允许", "本会话都允许", "以后都允许", "拒绝"]);
    let pending = st.pending.values().next().unwrap();
    assert_eq!(codex_resolve_decision(pending, "codex:1").unwrap(), json!({"action":"accept","content":{},"_meta":{"persist":"session"}}));
    assert_eq!(codex_resolve_decision(pending, "allow").unwrap(), json!({"action":"accept","content":{},"_meta":null}));
    assert_eq!(codex_resolve_decision(pending, "deny").unwrap(), json!({"action":"decline"}));
}

#[test]
fn codex_follows_user_thread_without_following_title_or_child_threads() {
    let mut st = CodexState::default();
    let started = |id: &str, source: &str, ephemeral: bool, parent: Value| json!({
        "method":"thread/started", "params":{"thread":{"id":id,"threadSource":source,
        "ephemeral":ephemeral,"parentThreadId":parent}}
    });
    let (_, first) = map_codex(&started("a", "user", false, Value::Null), &mut st);
    assert_eq!(st.thread.as_deref(), Some("a"));
    assert!(map_codex(&started("title", "thread_title", true, Value::Null), &mut st).0.is_empty());
    assert!(map_codex(&started("child", "user", false, json!("a")), &mut st).0.is_empty());
    st.pending.insert(
        "old".into(),
        CodexPendingApproval {
            rpc_id: json!(1),
            method: "item/fileChange/requestApproval".into(),
            options: Vec::new(),
            question_keys: Vec::new(),
        },
    );
    let (events, _) = map_codex(&started("b", "user", false, Value::Null), &mut st);
    assert!(matches!(&events[0], ChannelEvent::Session { id, .. } if id == "b"));
    assert!(st.pending.is_empty());
    assert!(!st.subscribed);
    let (late, _) = map_codex(&json!({"id":first[0]["id"],"result":{"thread":{"id":"a","path":"/old"}}}), &mut st);
    assert!(late.is_empty(), "旧订阅响应不能把旧路径绑给新线程");
    assert!(map_codex(&started("b", "user", false, Value::Null), &mut st).1.is_empty(), "resume 重播不重复订阅");
}

#[test]
fn codex_mcp_receipts_belong_to_the_active_thread_and_clear_on_disconnect() {
    let mut st = CodexState::default();
    let mut tracker = Tracker::new("tab", "codex", "codex");
    let event = |thread: Value, env: Value, status: &str| json!({
        "method": "mcpServer/startupStatus/updated",
        "params": {"threadId": thread, "environmentId": env, "name": "fixture", "status": status}
    });
    let (events, _) = map_codex(&json!({
        "method":"thread/started", "params":{"thread":{"id":"active","threadSource":"user"}}
    }), &mut st);
    for event in events { tracker.apply(event, 1); }
    tracker.apply(ChannelEvent::Connected, 1);
    for ignored in [
        event(Value::Null, Value::Null, "ready"),
        event(json!("different"), Value::Null, "ready"),
        event(json!("active"), json!("alternate-environment"), "ready"),
    ] {
        assert!(map_codex(&ignored, &mut st).0.is_empty());
    }
    for status in ["starting", "ready", "failed"] {
        let (events, _) = map_codex(&event(json!("active"), Value::Null, status), &mut st);
        assert_eq!(events.len(), 1);
        for event in events { assert!(tracker.apply(event, 2)); }
        assert_eq!(tracker.snap.mcp_startup.get("fixture").copied(), Some(status));
    }
    tracker.apply(ChannelEvent::Disconnected, 3);
    assert!(tracker.snap.mcp_startup.is_empty());
}

#[test]
fn switching_session_drops_previous_path_and_turn() {
    let mut t = tracker();
    t.apply(ChannelEvent::Session { id: "a".into(), path: Some("/a".into()), source: None }, 1);
    t.apply(ChannelEvent::TextDelta("old".into()), 2);
    t.apply(ChannelEvent::Session { id: "b".into(), path: None, source: None }, 3);
    assert_eq!(t.snap.session_id.as_deref(), Some("b"));
    assert!(t.snap.transcript_path.is_none());
    assert!(t.snap.turn.is_none());
    assert!(t.snap.live_text.is_none());
    assert_eq!(t.snap.session_seq, 1);
}

fn test_channel(tab: &str) -> Arc<Channel> {
    Arc::new(Channel {
        tab_id: tab.into(),
        ui_tab: Mutex::new(tab.into()),
        stop: AtomicBool::new(false),
        tracker: Mutex::new(Tracker::new(tab, "codex", "codex")),
        dirty: AtomicBool::new(false),
        replier: Mutex::new(None),
        codex: Mutex::new(CodexState::default()),
        opencode: Mutex::new(OpenCodeRuntime::default()),
        acp: Mutex::new(acp::AcpState::default()),
        claude: Mutex::new(claude_native::ClaudeState::default()),
        asks: Mutex::default(),
        polling: AtomicBool::new(false),
        sidecar_pid: Mutex::new(None),
        dir: None,
    })
}

/// 重启接回：旧旁路晚一拍退出，不能在新旁路已登记时再向同一标签发 None 盖掉新快照
#[test]
fn replaced_channel_must_not_clear_the_new_snapshot() {
    let (old, new, other_tab) = (test_channel("sup-tab"), test_channel("sup-tab"), test_channel("sup-other"));
    let key = |s: &str| format!("sup-pty-{s}");
    assert!(!superseded(&old), "没有新旁路：正常关闭照发 None");
    registry().lock().unwrap().insert(key("new"), new.clone());
    registry().lock().unwrap().insert(key("other"), other_tab.clone());
    assert!(superseded(&old), "同一标签已有新旁路");
    assert!(!superseded(&new), "新旁路自己不算被顶替");
    assert!(!superseded(&other_tab), "别的标签不相干");
    registry().lock().unwrap().remove(&key("new"));
    registry().lock().unwrap().remove(&key("other"));
}

/// 别的标签接回活进程：通道改归新标签（按新标签号查得到、快照推给它），hooks 过滤用的启动标签号不变
#[test]
fn adopting_tab_takes_over_a_live_channel() {
    let ch = test_channel("adopt-old");
    ch.tracker.lock().unwrap().snap.connection = Some("connected");
    registry().lock().unwrap().insert("adopt-pty".into(), ch.clone());
    assert!(channel_for_tab("adopt-new").is_none(), "接管前按新标签号查不到——即原生模式一直「还没连上」");
    let snap = adopt_for_tab("adopt-pty", "adopt-new").expect("接管后回当前快照");
    assert_eq!(snap.connection, Some("connected"));
    assert!(channel_for_tab("adopt-new").is_some_and(|c| Arc::ptr_eq(&c, &ch)));
    assert!(channel_for_tab("adopt-old").is_none());
    assert_eq!(ch.tab_id, "adopt-old", "进程环境里的标签号不跟着改");
    assert!(ch.dirty.load(Ordering::Acquire), "接管后要给新标签补推一帧");
    assert!(adopt_for_tab("adopt-missing", "adopt-new").is_none());
    registry().lock().unwrap().remove("adopt-pty");
}

/// ACP 的 tool_call_update 补参数：同一 call_id 再报一次合并进去，名字 / 参数缺哪半沿用先前的，审批卡跟着补上命令
#[test]
fn repeated_tool_start_merges_late_params_into_same_tool() {
    let mut t = Tracker::new("t", "kimi", "acp");
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(ChannelEvent::ToolStart { call_id: Some("c1".into()), name: "Bash".into(), input: Value::Null }, 2);
    t.apply(
        ChannelEvent::ApprovalAsked {
            request_id: Some("r1".into()),
            call_id: Some("c1".into()),
            name: None,
            input: Value::Null,
            replyable: true,
            detail: None,
        },
        3,
    );
    t.apply(ChannelEvent::ToolStart { call_id: Some("c1".into()), name: "tool".into(), input: json!({"command":"npm test"}) }, 4);
    assert_eq!(t.tools.get("c1"), Some(&("Bash".to_string(), json!({"command":"npm test"}))));
    let a = t.snap.approval.clone().expect("审批卡还在");
    assert_eq!(a.request_id.as_deref(), Some("r1"), "补参数不换掉请求号");
    assert!(serde_json::to_string(&a).unwrap().contains("npm test"), "卡上补上了命令：{a:?}");
}

#[test]
fn disconnect_withdraws_stale_authority_without_finishing_the_turn() {
    let mut t = Tracker::new("t", "codex", "codex");
    t.apply(ChannelEvent::Session { id: "s".into(), path: Some("/s".into()), source: None }, 1);
    t.apply(ChannelEvent::Connected, 2);
    t.apply(ChannelEvent::ToolStart { call_id: Some("c".into()), name: "shell".into(), input: json!({}) }, 3);
    t.apply(ChannelEvent::ApprovalAsked { request_id: Some("r".into()), call_id: Some("c".into()), name: Some("shell".into()), input: json!({}), replyable: true, detail: None }, 4);
    t.apply(ChannelEvent::Disconnected, 5);
    assert_eq!(t.snap.connection, Some("disconnected"));
    assert_eq!(t.snap.session_id.as_deref(), Some("s"));
    assert!(t.snap.turn.is_none());
    assert!(t.snap.approval.is_none());
    assert!(t.snap.activity.is_none());
    assert!(t.snap.live_text.is_none());
    assert!(t.queued.is_empty());
}

/// Windows 上只有两家的 OSC 7501 接得通、不查版本；别的平台照版本表
#[test]
fn osc_status_on_windows_is_limited_to_the_two_that_answer() {
    let never = |_| -> bool { panic!("Windows 上不该去查版本") };
    for agent in ["agy", "kimi"] {
        assert!(reports_osc_status(agent, true, never), "{agent}");
    }
    assert!(!reports_osc_status("grok", true, never), "Grok 在 Windows 上不问也不报，改读标题");
    assert!(!reports_osc_status("gemini", true, never));
    let at = |v: (u32, u32, u32)| move |min| v >= min;
    assert!(reports_osc_status("grok", false, at((1, 0, 60))));
    assert!(!reports_osc_status("grok", false, at((1, 0, 59))));
    assert!(!reports_osc_status("gemini", false, at((9, 0, 0))), "Gemini 哪个平台都只有标题");
    assert_eq!(program_status_env("kimi", true), Some(("PI_PROGRAM_STATUS".into(), "1".into())));
    assert_eq!(program_status_env("kimi", false), None);
    assert_eq!(program_status_env("agy", true), None);
}

#[test]
fn program_status_turn_lifecycle() {
    use crate::program_status::{BlockedKind::*, State::*};
    let mut t = Tracker::new("tab-1", "grok", "program-status");
    // 启动时的信任菜单 / 空闲：不开回合（启动不转圈，信任菜单交给读屏）
    feed_ps(&mut t, &[ps(Blocked, Some(Permission), Some("Trust this folder?")), ps(Idle, None, None)]);
    assert!(t.snap.turn.is_none());
    assert!(t.snap.approval.is_none());
    // 干活：开一轮，msg 是现状一句
    feed_ps(&mut t, &[ps(Working, None, Some("Waiting for response…"))]);
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
    assert_eq!(t.snap.status_line.as_deref(), Some("Waiting for response…"));
    feed_ps(&mut t, &[ps(Working, None, Some("Connection failed | Retrying (1/15)"))]);
    assert_eq!(t.snap.turn.as_ref().unwrap().seq, 1, "同一轮里的进度不另开一轮");
    assert_eq!(t.snap.status_line.as_deref(), Some("Connection failed | Retrying (1/15)"));
    // 卡住要批准 → 等确认，卡上只有 msg；答完回到干活
    feed_ps(&mut t, &[ps(Blocked, Some(Permission), Some("approve Write: notes.md"))]);
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
    let a = t.snap.approval.clone().unwrap();
    assert!(!a.replyable);
    assert_eq!(a.detail.as_deref(), Some("approve Write: notes.md"));
    feed_ps(&mut t, &[ps(Working, None, None)]);
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
    assert!(t.snap.approval.is_none());
    // 完成：收这一轮、清掉现状；之后的 idle 不再动
    feed_ps(&mut t, &[ps(Done, None, Some("Turn complete in 19s.")), ps(Idle, None, None)]);
    let turn = t.snap.turn.clone().unwrap();
    assert_eq!(turn.status, "completed");
    assert!(t.snap.status_line.is_none());
    // 下一轮出错
    feed_ps(&mut t, &[ps(Working, None, None), ps(Error, None, Some("boom"))]);
    let turn = t.snap.turn.clone().unwrap();
    assert_eq!((turn.seq, turn.status), (2, "failed"));
}

#[test]
fn hooks_turn_lifecycle_with_approval_detail() {
    let mut t = tracker();
    let lines = [
        r#"1792430325 tab-1 {"session_id":"s1","transcript_path":"/p/s1.jsonl","hook_event_name":"SessionStart","source":"startup"}"#,
        r#"1792430340 tab-1 {"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"跑一下"}"#,
        r#"1792430340 tab-1 {"session_id":"s1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"echo mesa > mesa_probe.txt","description":"写一个探针文件"},"tool_use_id":"toolu_1"}"#,
        r#"1792430346 tab-1 {"session_id":"s1","hook_event_name":"Notification","message":"Claude needs your permission","notification_type":"permission_prompt"}"#,
    ];
    for (i, l) in lines.iter().enumerate() {
        for ev in map_hook(&rec(l)) {
            t.apply(ev, i as i64);
        }
    }
    assert_eq!(t.snap.session_id.as_deref(), Some("s1"));
    assert_eq!(t.snap.transcript_path.as_deref(), Some("/p/s1.jsonl"));
    let turn = t.snap.turn.clone().unwrap();
    assert_eq!(turn.status, "awaiting_approval");
    let a = t.snap.approval.clone().unwrap();
    assert_eq!(a.kind, "execute");
    assert_eq!(a.command.as_deref(), Some("echo mesa > mesa_probe.txt"));
    assert_eq!(a.detail.as_deref(), Some("写一个探针文件"));
    assert!(!a.replyable, "Claude 的审批只能在终端菜单里答");
    // 批准后工具结束 → 回到运行中；Stop → 完成
    for l in [
        r#"1792430348 tab-1 {"session_id":"s1","hook_event_name":"PostToolUse","tool_name":"Bash","tool_use_id":"toolu_1"}"#,
    ] {
        for ev in map_hook(&rec(l)) {
            t.apply(ev, 10);
        }
    }
    assert!(t.snap.approval.is_none());
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
    for ev in map_hook(&rec(r#"1792430349 tab-1 {"session_id":"s1","hook_event_name":"Stop","stop_hook_active":false}"#)) {
        t.apply(ev, 11);
    }
    let turn = t.snap.turn.clone().unwrap();
    assert_eq!(turn.status, "completed");
    assert_eq!(turn.ended_at, Some(11));
    // 重复的结束不再改动
    assert!(!t.apply(ChannelEvent::TurnEnd { reason: None }, 12));
}

/// 2026-11-09 hooks 日志实证（Claude 2.1.311）：一轮进行中又发一句，UserPromptSubmit 在排进队时就到；
/// 上一轮的 Stop 之后它当新一轮处理，不再发 UserPromptSubmit。第一个收尾不认，交给会话文件核对后再收
#[test]
fn hooks_queued_prompt_keeps_turn_open_past_first_stop() {
    let mut t = tracker();
    let feed_line = |t: &mut Tracker, l: &str, now: i64| {
        for ev in map_hook(&rec(l)) {
            t.apply(ev, now);
        }
    };
    feed_line(&mut t, r#"1794210600 tab-1 {"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"做检索"}"#, 1);
    feed_line(&mut t, r#"1794210686 tab-1 {"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"我在 Mesa 里答了"}"#, 2);
    feed_line(&mut t, r#"1794210695 tab-1 {"session_id":"s1","hook_event_name":"Stop","stop_hook_active":false}"#, 3);
    let turn = t.snap.turn.clone().unwrap();
    assert_eq!((turn.seq, turn.status), (1, "running"), "排着的那句接着处理，这一轮不收");
    // 会话文件核对说收尾了（chat_channel_settle_from_transcript）→ 收
    t.apply(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }, 4);
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
    // 没排过的轮次照常一个 Stop 就收
    feed_line(&mut t, r#"1794210800 tab-1 {"session_id":"s1","hook_event_name":"UserPromptSubmit","prompt":"下一句"}"#, 5);
    feed_line(&mut t, r#"1794210810 tab-1 {"session_id":"s1","hook_event_name":"Stop","stop_hook_active":false}"#, 6);
    let turn = t.snap.turn.clone().unwrap();
    assert_eq!((turn.seq, turn.status), (2, "completed"));
}

/// 带请求 id 的审批（Codex / Qwen / OpenCode）：同一回复里并行的另一个工具开始、结束都不撤卡，
/// 只认「已处理」或它自己那个工具结束；第二张审批排在第一张后面（2026-10-21 用户 Codex 实录：
/// 跑命令要提权的同时调了 MCP，MCP 一结束卡就没了，读屏又出一张英文的）
#[test]
fn id_approvals_survive_parallel_tools_and_queue() {
    let mut t = Tracker::new("tab-1", "codex", "codex");
    let tool = |id: &str, cmd: &str| ChannelEvent::ToolStart {
        call_id: Some(id.into()),
        name: "commandExecution".into(),
        input: json!({ "command": cmd }),
    };
    let ask = |req: &str, call: &str, cmd: &str| ChannelEvent::ApprovalAsked {
        request_id: Some(req.into()),
        call_id: Some(call.into()),
        name: Some("commandExecution".into()),
        input: json!({ "command": cmd }),
        replyable: true,
        detail: None,
    };
    t.apply(ChannelEvent::TurnStart, 0);
    t.apply(tool("c1", "curl a"), 1);
    t.apply(ask("r1", "c1", "curl a"), 2);
    // 并行的 MCP 调用开始又结束：卡还在
    t.apply(ChannelEvent::ToolStart { call_id: Some("m1".into()), name: "js".into(), input: json!({}) }, 3);
    t.apply(ChannelEvent::ToolEnd { call_id: Some("m1".into()) }, 4);
    assert_eq!(t.snap.approval.as_ref().unwrap().request_id.as_deref(), Some("r1"));
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
    // 第二个要批准的排在后面，不顶掉第一张
    t.apply(tool("c2", "curl b"), 5);
    t.apply(ask("r2", "c2", "curl b"), 6);
    assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("curl a"));
    // 第一张答完，换上第二张
    t.apply(ChannelEvent::ApprovalResolved { request_id: Some("r1".into()) }, 7);
    assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("curl b"));
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
    // 「已处理」丢了：它自己那个工具结束也算答过
    t.apply(ChannelEvent::ToolEnd { call_id: Some("c2".into()) }, 8);
    assert!(t.snap.approval.is_none());
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
}

#[test]
fn clear_switches_session_and_bumps_seq() {
    let mut t = tracker();
    t.apply(
        ChannelEvent::Session { id: "a".into(), path: Some("/a.jsonl".into()), source: Some("startup".into()) },
        0,
    );
    assert_eq!(t.snap.session_seq, 0);
    t.apply(
        ChannelEvent::Session { id: "b".into(), path: Some("/b.jsonl".into()), source: Some("clear".into()) },
        1,
    );
    assert_eq!(t.snap.session_seq, 1);
    assert_eq!(t.snap.transcript_path.as_deref(), Some("/b.jsonl"));
    assert_eq!(t.snap.session_source.as_deref(), Some("clear"));
    // 同一会话再报一次（compact）不算换
    t.apply(
        ChannelEvent::Session { id: "b".into(), path: Some("/b.jsonl".into()), source: Some("compact".into()) },
        2,
    );
    assert_eq!(t.snap.session_seq, 1);
}

#[test]
fn idle_notification_is_not_an_approval() {
    let r = rec(r#"1 tab-1 {"session_id":"s","hook_event_name":"Notification","message":"Claude is waiting for your input","notification_type":"idle_prompt"}"#);
    assert!(map_hook(&r).is_empty());
}

#[test]
fn grok_shutdown_stop_is_ignored() {
    let r = rec(r#"1 tab-1 {"sessionId":"s","hookEventName":"stop","reason":"shutdown"}"#);
    assert!(map_hook(&r).is_empty());
    let r = rec(r#"1 tab-1 {"sessionId":"s","hookEventName":"stop","reason":"end_turn"}"#);
    assert_eq!(map_hook(&r).len(), 1);
}

#[test]
fn late_deltas_after_turn_end_do_not_reopen_a_turn() {
    let mut t = Tracker::new("tab-q", "qwen", "qwen");
    t.apply(ChannelEvent::TurnStart, 1_000);
    t.apply(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }, 2_000);
    let ended = t.snap.turn.as_ref().unwrap().ended_at;
    // 1 秒内晚到的尾巴：不开新回合
    t.apply(ChannelEvent::ThinkingDelta("想".into()), 2_300);
    t.apply(ChannelEvent::TextDelta("尾".into()), 2_400);
    assert_eq!(t.snap.turn.as_ref().unwrap().ended_at, ended);
    assert!(t.snap.live_text.is_none());
    // 之后（或有自己的开始事件）照常开新一轮
    t.apply(ChannelEvent::TextDelta("新".into()), 4_000);
    assert!(t.snap.turn.as_ref().unwrap().ended_at.is_none());
}

#[test]
fn qwen_empty_reply_ends_the_turn_only_with_an_explicit_stop() {
    let mut t = Tracker::new("tab-q", "qwen", "qwen");
    for (i, e) in [
        json!({"type":"user","message":{"role":"user","content":"hi"}}),
        // 没有 stop_reason 的空快照：不当结束
        json!({"type":"assistant","message":{"content":[]}}),
    ]
    .iter()
    .enumerate()
    {
        for ev in map_qwen(e) {
            t.apply(ev, i as i64);
        }
    }
    assert!(t.snap.turn.as_ref().unwrap().ended_at.is_none());
    for ev in map_qwen(&json!({"type":"assistant","message":{"stop_reason":"end_turn","content":[]}})) {
        t.apply(ev, 5);
    }
    assert!(t.snap.turn.as_ref().unwrap().ended_at.is_some());
}

#[test]
fn qwen_control_response_without_request_id_keeps_the_card() {
    let ask = json!({"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"run_shell_command","tool_use_id":"c1","input":{"command":"ls"}}});
    let mut t = Tracker::new("tab-q", "qwen", "qwen");
    for ev in map_qwen(&ask) {
        t.apply(ev, 1);
    }
    assert!(t.snap.approval.is_some());
    // 缺号 / 别的请求的回执不撤这张卡
    for e in [
        json!({"type":"control_response","response":{"subtype":"success","response":{}}}),
        json!({"type":"control_response","response":{"subtype":"success","request_id":"other"}}),
    ] {
        for ev in map_qwen(&e) {
            t.apply(ev, 2);
        }
    }
    assert_eq!(t.snap.approval.as_ref().and_then(|a| a.request_id.as_deref()), Some("r1"));
    for ev in map_qwen(&json!({"type":"control_response","response":{"subtype":"success","request_id":"r1"}})) {
        t.apply(ev, 3);
    }
    assert!(t.snap.approval.is_none());
}

#[test]
fn qwen_dual_output_sequence() {
    // 2026-10-20 本机 Qwen 0.25.2 实录的事件顺序（channel-probe.py dual）
    let events = [
        json!({"type":"system","subtype":"session_start","session_id":"q1","data":{"session_id":"q1","protocol_version":2}}),
        json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":"TRIGGER_TOOL 跑一下"}]}}),
        json!({"type":"stream_event","event":{"type":"message_start"}}),
        json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好的"}}}),
        json!({"type":"assistant","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"call_probe","name":"run_shell_command","input":{"command":"echo mesa > mesa_probe.txt"}}]}}),
        json!({"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"run_shell_command","tool_use_id":"call_probe","input":{"command":"echo mesa > mesa_probe.txt","description":"写一个探针文件"},"permission_suggestions":[{"type":"allow","label":"Allow Command","description":"Execute: echo mesa > mesa_probe.txt"}]}}),
    ];
    let mut t = Tracker::new("tab-q", "qwen", "qwen");
    for (i, e) in events.iter().enumerate() {
        for ev in map_qwen(e) {
            t.apply(ev, i as i64);
        }
    }
    assert_eq!(t.snap.session_id.as_deref(), Some("q1"));
    assert_eq!(t.snap.live_text.as_deref(), Some("好的"));
    let a = t.snap.approval.clone().unwrap();
    assert!(a.replyable);
    assert_eq!(a.request_id.as_deref(), Some("r1"));
    assert_eq!(a.command.as_deref(), Some("echo mesa > mesa_probe.txt"));
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
    for e in [
        json!({"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{"allowed":true}}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"call_probe","content":"ok"}]}}),
        json!({"type":"stream_event","event":{"type":"message_start"}}),
        json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"done"}}}),
        json!({"type":"assistant","message":{"stop_reason":null,"content":[{"type":"text","text":"done"}]}}),
    ] {
        for ev in map_qwen(&e) {
            t.apply(ev, 20);
        }
    }
    assert!(t.snap.approval.is_none());
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
    assert_eq!(t.snap.live_text.as_deref(), Some("好的\n\ndone"));
}

#[test]
fn opencode_permission_and_idle() {
    let mut st = OpenCodeState::default();
    let mut t = Tracker::new("tab-o", "opencode", "opencode");
    // 2026-10-20 本机 OpenCode 1.19.3 实录（channel-probe.py opencode，OPENCODE_ASK=1）
    let events = [
        json!({"type":"session.created","properties":{"sessionID":"ses_1","info":{"id":"ses_1"}}}),
        json!({"type":"session.status","properties":{"sessionID":"ses_1","status":{"type":"busy"}}}),
        json!({"type":"message.part.updated","properties":{"sessionID":"ses_1","part":{"id":"prt_1","type":"text"},"time":1}}),
        json!({"type":"message.part.delta","properties":{"sessionID":"ses_1","messageID":"msg_1","partID":"prt_1","field":"text","delta":"你好"}}),
        json!({"type":"permission.asked","properties":{"id":"per_1","sessionID":"ses_1","permission":"bash","patterns":["echo mesa > mesa_probe.txt"],"metadata":{"command":"echo mesa > mesa_probe.txt"},"always":["echo *"],"tool":{"messageID":"msg_1","callID":"call_probe"}}}),
    ];
    for e in &events {
        for ev in map_opencode(e, &mut st) {
            t.apply(ev, 1);
        }
    }
    assert_eq!(t.snap.session_id.as_deref(), Some("ses_1"));
    assert_eq!(t.snap.live_text.as_deref(), Some("你好"));
    let a = t.snap.approval.clone().unwrap();
    assert_eq!(a.request_id.as_deref(), Some("per_1"));
    assert_eq!(a.command.as_deref(), Some("echo mesa > mesa_probe.txt"));
    assert!(a.replyable);
    for e in [
        json!({"type":"permission.replied","properties":{"sessionID":"ses_1","requestID":"per_1","reply":"once"}}),
        json!({"type":"session.idle","properties":{"sessionID":"ses_1"}}),
    ] {
        for ev in map_opencode(&e, &mut st) {
            t.apply(ev, 2);
        }
    }
    assert!(t.snap.approval.is_none());
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
    // 别的会话的事件不跟
    let other = json!({"type":"session.status","properties":{"sessionID":"ses_2","status":{"type":"busy"}}});
    assert!(map_opencode(&other, &mut st).is_empty());
}

#[test]
fn opencode2_events_drive_tracker() {
    let mut st = OpenCode2State::default();
    let mut t = Tracker::new("tab-o2", "opencode", "opencode");
    // 2026-11-04 本机 OpenCode 2.2.5 实录（channel-probe.py opencode2，DISCUSS=1），帧 {id, type, data}
    let run = |t: &mut Tracker, st: &mut OpenCode2State, events: &[Value], now: i64| {
        for e in events {
            for ev in map_opencode2(e, st) {
                t.apply(ev, now);
            }
        }
    };
    run(&mut t, &mut st, &[
        json!({"id":"evt_0","type":"server.connected","data":{}}),
        json!({"type":"session.created","data":{"sessionID":"ses_1","agent":"plan","model":{"id":"m","providerID":"ccode"}}}),
        json!({"type":"session.execution.started","data":{"sessionID":"ses_1"}}),
        json!({"type":"session.reasoning.started","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","ordinal":0}}),
        json!({"type":"session.reasoning.delta","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","ordinal":0,"delta":"先看看"}}),
        json!({"type":"session.tool.input.started","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","id":"call_probe","name":"shell"}}),
        json!({"type":"session.tool.called","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","id":"call_probe","input":{"command":"echo mesa > mesa_probe.txt"},"executed":false}}),
        json!({"type":"permission.asked","data":{"id":"per_1","sessionID":"ses_1","action":"shell","resources":["echo mesa > mesa_probe.txt"],"save":["echo *"],"source":{"type":"tool","messageID":"msg_1","id":"call_probe"}}}),
    ], 1);
    assert_eq!(t.snap.session_id.as_deref(), Some("ses_1"));
    let a = t.snap.approval.clone().unwrap();
    assert_eq!(a.request_id.as_deref(), Some("per_1"));
    assert_eq!(a.kind, "execute");
    assert_eq!(a.command.as_deref(), Some("echo mesa > mesa_probe.txt"), "命令从这次工具调用的参数补");
    assert!(a.replyable);
    run(&mut t, &mut st, &[
        json!({"type":"permission.replied","data":{"sessionID":"ses_1","requestID":"per_1","reply":"once"}}),
        json!({"type":"session.tool.success","data":{"sessionID":"ses_1","id":"call_probe","content":[{"type":"text","text":"(no output)"}]}}),
        json!({"type":"session.text.started","data":{"sessionID":"ses_1","assistantMessageID":"msg_2","ordinal":0}}),
        json!({"type":"session.text.delta","data":{"sessionID":"ses_1","assistantMessageID":"msg_2","ordinal":0,"delta":"done"}}),
    ], 2);
    assert!(t.snap.approval.is_none());
    assert_eq!(t.snap.live_text.as_deref(), Some("done"));
    run(&mut t, &mut st, &[json!({"type":"session.execution.succeeded","data":{"sessionID":"ses_1"}})], 3);
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
    // 别的会话（子 agent）不跟；子会话的 created 不抢当前会话
    assert!(map_opencode2(&json!({"type":"session.execution.started","data":{"sessionID":"ses_2"}}), &mut st).is_empty());
    assert!(map_opencode2(&json!({"type":"session.created","data":{"sessionID":"ses_3","parentID":"ses_1"}}), &mut st).is_empty());
    // 失败：收回合 + 原因
    let evs = map_opencode2(&json!({"type":"session.execution.failed","data":{"sessionID":"ses_1","error":{"type":"api","message":"quota exceeded"}}}), &mut st);
    assert!(matches!(&evs[0], ChannelEvent::TurnEnd { reason: Some(r) } if r == "failed"));
    assert!(matches!(&evs[1], ChannelEvent::ErrorDetail(m) if m == "quota exceeded"));
    // 接着聊旧对话：没有 created，从第一条会话事件认出
    let mut fresh = OpenCode2State::default();
    let evs = map_opencode2(&json!({"type":"session.execution.started","data":{"sessionID":"ses_9"}}), &mut fresh);
    assert!(matches!(&evs[0], ChannelEvent::Session { id, .. } if id == "ses_9"));
}

/// 起过的后台任务按工具参数数（原生模式切换前的确认框用）
#[test]
fn counts_background_launches_from_tool_inputs() {
    let mut t = Tracker::new("tab-k", "kimi", "acp");
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(ChannelEvent::ToolStart { call_id: Some("a".into()), name: "Bash".into(), input: json!({"command":"npm run dev","run_in_background":true}) }, 2);
    t.apply(ChannelEvent::ToolStart { call_id: Some("b".into()), name: "Bash".into(), input: json!({"command":"ls"}) }, 3);
    t.apply(ChannelEvent::ToolStart { call_id: Some("c".into()), name: "Agent".into(), input: json!({"prompt":"x","run_in_background":true}) }, 4);
    t.apply(ChannelEvent::ToolStart { call_id: Some("d".into()), name: "Monitor".into(), input: json!({}) }, 5);
    // 同一个调用再报一次不重复数
    t.apply(ChannelEvent::ToolStart { call_id: Some("a".into()), name: "Bash".into(), input: json!({"command":"npm run dev","run_in_background":true}) }, 6);
    assert_eq!(t.snap.background_started, 3);
}

/// OpenCode 1.x（/session/<id>/prompt_async）与 2.x（/api/session/<id>/prompt）原生发话请求形状
#[test]
fn opencode_prompt_request_matches_v1_and_v2_openapi() {
    let r1 = Replier::OpenCode { port: 18001, password: "p1".into() };
    let (u1, pw1, b1) = opencode_prompt_request(&r1, "ses_1", "你好").unwrap();
    assert_eq!(u1.as_str(), "http://127.0.0.1:18001/session/ses_1/prompt_async");
    assert_eq!(pw1, "p1");
    assert_eq!(b1, json!({ "parts": [{ "type": "text", "text": "你好" }] }));

    let r2 = Replier::OpenCode2 { base: "http://127.0.0.1:18002".into(), password: "p2".into() };
    let (u2, pw2, b2) = opencode_prompt_request(&r2, "ses_2", "继续检查").unwrap();
    assert_eq!(u2.as_str(), "http://127.0.0.1:18002/api/session/ses_2/prompt");
    assert_eq!(pw2, "p2");
    assert_eq!(b2, json!({ "text": "继续检查" }));

    // 带图的话把图一起交给模型，路径照旧留在文字里
    let img = [acp::PromptImage { mime: "image/png", data_b64: "AAAA".into() }];
    let text = "C:/a.png\n看看这张";
    let rt = OpenCodeRuntime::default();
    let (_, _, b1) = opencode_prompt_request_with_runtime(&r1, "ses_1", text, &img, &rt).unwrap();
    let (_, _, b2) = opencode_prompt_request_with_runtime(&r2, "ses_2", text, &img, &rt).unwrap();
    assert_eq!((b1["parts"][0]["text"].as_str(), b1["parts"][1]["mime"].as_str()), (Some(text), Some("image/png")));
    assert_eq!(b1["parts"][1]["url"], "data:image/png;base64,AAAA");
    assert_eq!(b2["files"][0]["uri"], "data:image/png;base64,AAAA");
}

/// 关标签 / 切换模式时 close_channel 也要主动断开原生模式的 ACP / Claude 连接，立即唤醒读线程
#[test]
fn close_channel_shuts_down_acp_stream() {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let client = TcpStream::connect(addr).unwrap();
    let (mut server, _) = listener.accept().unwrap();
    server.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let ch = test_channel("tab-close-acp");
    {
        let mut t = ch.tracker.lock().unwrap();
        t.snap.agent = "kimi".into();
        t.snap.kind = "acp";
    }
    *ch.replier.lock().unwrap() = Some(Replier::Acp { stream: Arc::new(Mutex::new(client)) });
    registry().lock().unwrap().insert("pty-close-acp".into(), ch);
    let _ = close_channel("pty-close-acp");
    let mut buf = [0u8; 16];
    assert_eq!(server.read(&mut buf).unwrap(), 0, "原生连接应当立刻收到 EOF");
}

/// Claude 原生模式首句还没报出 session_id 时，前端传空 session_id 也能经通道停止当前回合
#[test]
fn claude_native_interrupt_allowed_before_session_id() {
    use std::io::BufRead;
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let client = TcpStream::connect(addr).unwrap();
    let (server, _) = listener.accept().unwrap();
    server.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let ch = test_channel("tab-claude-stop");
    {
        let mut t = ch.tracker.lock().unwrap();
        t.snap.agent = "claude-code".into();
        t.snap.kind = "claude-native";
        t.snap.connection = Some("connected");
        t.apply(ChannelEvent::TurnStart, 1);
        assert!(t.snap.session_id.is_none());
    }
    *ch.replier.lock().unwrap() = Some(Replier::Acp { stream: Arc::new(Mutex::new(client)) });
    registry().lock().unwrap().insert("pty-claude-stop".into(), ch);
    // 过期的回合号仍要拒绝
    assert!(tauri::async_runtime::block_on(interrupt_impl("tab-claude-stop", "", 99)).is_err());
    tauri::async_runtime::block_on(interrupt_impl("tab-claude-stop", "", 1)).unwrap();
    let mut line = String::new();
    std::io::BufReader::new(server).read_line(&mut line).unwrap();
    let v: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(v["type"], "control_request");
    assert_eq!(v["request"]["subtype"], "interrupt");
    let _ = close_channel("pty-claude-stop");
}

/// 原生模式没有终端可读：思考原文由协议的思考增量另留一份（只留最近的），正文一写就清；终端模式的家不留
#[test]
fn native_runtime_keeps_live_thinking_tail_until_text_starts() {
    let mut t = Tracker::new("tab-k", "kimi", "acp");
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(ChannelEvent::ThinkingDelta("先看一下".into()), 2);
    t.apply(ChannelEvent::ThinkingDelta("目录结构。".into()), 3);
    assert_eq!(t.snap.thinking_live.as_deref(), Some("先看一下目录结构。"));
    // 很长的思考只留最近的，且不切坏字
    t.apply(ChannelEvent::ThinkingDelta("想".repeat(THINKING_LIVE_CAP)), 4);
    let live = t.snap.thinking_live.clone().unwrap();
    assert!(live.len() <= THINKING_LIVE_CAP && live.ends_with('想'));
    t.apply(ChannelEvent::TextDelta("好的".into()), 5);
    assert_eq!(t.snap.thinking_live, None, "正文开始写就让位");
    // Codex 等结构化思考通道同样实时写入 thinking_live（含第三方模型原始推理与多段摘要），避免被 48 字单行状态截断
    let mut c = Tracker::new("tab-c", "codex", "codex");
    c.apply(ChannelEvent::TurnStart, 1);
    c.apply(ChannelEvent::ThinkingDelta("**规划**\n先查入口。".into()), 2);
    c.apply(ChannelEvent::ThinkingPartBreak, 3);
    c.apply(ChannelEvent::ThinkingDelta("**验证**\n再跑单测。".into()), 4);
    assert_eq!(c.snap.thinking_live.as_deref(), Some("**规划**\n先查入口。\n\n**验证**\n再跑单测。"));
    assert_eq!(c.snap.thinking.as_deref(), Some("**验证**\n再跑单测。"));
    c.apply(ChannelEvent::TextDelta("完成了".into()), 5);
    assert_eq!(c.snap.thinking_live, None, "Codex 开始写正文后思考流让位");
}

/// 全流式通道统一 96 KB 预览窗口，且超限裁头时保持 Markdown 围栏/公式起手行不断裂
#[test]
fn native_live_text_keeps_larger_window() {
    let mut t = Tracker::new("tab-long", "claude-code", "claude-native");
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(ChannelEvent::TextDelta("a".repeat(40_000)), 2);
    assert_eq!(t.snap.live_text.as_deref().map(str::len), Some(40_000));
    // Codex / Qwen / OpenCode 同样享受 96 KB 窗口，不再被 24 KB 截头
    let mut q = Tracker::new("tab-q", "qwen", "qwen");
    q.apply(ChannelEvent::TurnStart, 1);
    q.apply(ChannelEvent::TextDelta("b".repeat(40_000)), 2);
    assert_eq!(q.snap.live_text.as_deref().map(str::len), Some(40_000));
    // 超过上限从代码块中间裁切：补回原围栏语言起手行，避免代码/正文内外反转
    let mut s = format!("前言行\n\n```python\n{}", "print(1234567890)\n".repeat(40));
    trim_live_markdown_head(&mut s, 120);
    assert!(s.len() <= 120, "trimmed len={}", s.len());
    assert!(s.starts_with("```python\n"), "应补回原代码块起手行，实际：{s}");
    assert!(s.ends_with("print(1234567890)\n"));
    // 若裁切点落在已闭合代码块之后，不误补围栏
    let mut closed = format!("```python\nold()\n```\n\n{}", "正文说明行。\n".repeat(20));
    trim_live_markdown_head(&mut closed, 80);
    assert!(closed.len() <= 80);
    assert!(!closed.starts_with("```"), "闭合后的正文不应误补围栏，实际：{closed}");
    // 超长单行兜底按字符边界截断
    let mut one_line = "中".repeat(50);
    trim_live_markdown_head(&mut one_line, 30);
    assert!(one_line.len() <= 30 && one_line.ends_with('中'));
}

#[test]
fn concurrent_tools_populate_activities_and_clear_individually() {
    let mut t = Tracker::new("tab-par", "claude-code", "claude-native");
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(ChannelEvent::ToolStart { call_id: Some("c1".into()), name: "Read".into(), input: json!({"file_path": "/w/a.ts"}) }, 2);
    t.apply(ChannelEvent::ToolStart { call_id: Some("c2".into()), name: "Read".into(), input: json!({"file_path": "/w/b.ts"}) }, 3);
    t.apply(ChannelEvent::ToolStart { call_id: Some("c3".into()), name: "Grep".into(), input: json!({"pattern": "foo"}) }, 4);
    assert_eq!(t.snap.activities.len(), 3);
    assert_eq!(t.snap.activity.as_ref().map(|a| a.name.as_str()), Some("Grep"));
    t.apply(ChannelEvent::ToolEnd { call_id: Some("c2".into()) }, 5);
    assert_eq!(t.snap.activities.len(), 2);
    t.apply(ChannelEvent::TextDelta("好了".into()), 6);
    assert!(t.snap.activities.is_empty());
    assert!(t.snap.activity.is_none());
}

/// 原生模式：经通道发起 / 停止时要知道当前回合 id，且我们请求的回包要原样交给等着的那一方
#[test]
fn codex_native_tracks_turn_id_and_routes_replies_to_waiters() {
    let mut st = CodexState::default();
    map_codex(&json!({"method":"thread/started","params":{"thread":{"id":"th1","threadSource":"user"}}}), &mut st);
    map_codex(&json!({"method":"turn/started","params":{"threadId":"th1","turn":{"id":"u1"}}}), &mut st);
    assert_eq!(st.turn.as_deref(), Some("u1"));
    // 别的线程的回合不算
    map_codex(&json!({"method":"turn/started","params":{"threadId":"th9","turn":{"id":"x"}}}), &mut st);
    assert_eq!(st.turn.as_deref(), Some("u1"));
    map_codex(&json!({"method":"turn/completed","params":{"threadId":"th1","turn":{"id":"u1","status":"interrupted"}}}), &mut st);
    assert_eq!(st.turn, None);

    let (tx, rx) = std::sync::mpsc::channel();
    let msg = st.call("turn/start", json!({"threadId":"th1"}), "native");
    let id = msg["id"].as_i64().unwrap();
    st.waiters.insert(id, tx);
    map_codex(&json!({"id": id, "result": {"turn": {"id": "u2"}}}), &mut st);
    let got = rx.try_recv().expect("回包交给等着的一方");
    assert_eq!(codex_reply_result(got).unwrap()["turn"]["id"], "u2");
    assert!(st.waiters.is_empty() && !st.calls.contains_key(&id));
    // 出错时用 CLI 的原话，密钥脱敏
    let err = codex_reply_result(json!({"id":3,"error":{"code":-32600,"message":"bad token sk-live-secret-987654321"}})).unwrap_err();
    assert!(err.starts_with("bad token") && !err.contains("987654321"), "{err}");
}

#[test]
fn codex_join_approval_and_turn_end() {
    let mut st = CodexState::default();
    let mut t = Tracker::new("tab-c", "codex", "codex");
    let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
        let (evs, send) = map_codex(&msg, st);
        for ev in evs {
            t.apply(ev, 1);
        }
        send
    };
    let send = apply(
        json!({"method":"thread/started","params":{"thread":{"id":"th1","path":"/r/rollout.jsonl","parentThreadId":null}}}),
        &mut st,
        &mut t,
    );
    assert_eq!(send.len(), 1);
    assert_eq!(send[0]["method"], "thread/resume");
    assert_eq!(t.snap.transcript_path.as_deref(), Some("/r/rollout.jsonl"));
    // 子 agent 的线程不跟
    apply(json!({"method":"thread/started","params":{"thread":{"id":"th2","parentThreadId":"th1"}}}), &mut st, &mut t);
    assert_eq!(t.snap.session_id.as_deref(), Some("th1"));
    apply(json!({"method":"turn/started","params":{"threadId":"th1","turn":{"id":"u1","status":"inProgress"}}}), &mut st, &mut t);
    apply(json!({"method":"item/started","params":{"threadId":"th1","turnId":"u1","item":{"type":"fileChange","id":"it1","changes":[{"path":"/w/a.txt","kind":"add","diff":"+hello"}]}}}), &mut st, &mut t);
    apply(json!({"id":7,"method":"item/fileChange/requestApproval","params":{"threadId":"th1","turnId":"u1","itemId":"it1","startedAtMs":1}}), &mut st, &mut t);
    let a = t.snap.approval.clone().unwrap();
    assert_eq!(a.request_id.as_deref(), Some("7"));
    assert_eq!(a.kind, "edit");
    assert_eq!(a.path.as_deref(), Some("/w/a.txt"));
    assert_eq!(a.diff.as_deref(), Some("+hello"), "只改一个文件不带路径行");
    assert!(st.pending.contains_key("7"));
    apply(json!({"method":"serverRequest/resolved","params":{"threadId":"th1","requestId":7}}), &mut st, &mut t);
    assert!(t.snap.approval.is_none());
    apply(json!({"method":"item/agentMessage/delta","params":{"threadId":"th1","turnId":"u1","itemId":"m1","delta":"done"}}), &mut st, &mut t);
    apply(json!({"method":"turn/completed","params":{"threadId":"th1","turn":{"id":"u1","status":"completed"}}}), &mut st, &mut t);
    let turn = t.snap.turn.clone().unwrap();
    assert_eq!(turn.status, "completed");
    assert_eq!(turn.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(t.snap.live_text.as_deref(), Some("done"));
}

#[test]
fn codex_plan_updates_and_plan_delta() {
    let mut st = CodexState::default();
    let mut t = Tracker::new("tab-cp", "codex", "codex");
    let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
        let (evs, _send) = map_codex(&msg, st);
        for ev in evs {
            t.apply(ev, 1);
        }
    };
    apply(
        json!({"method":"thread/started","params":{"thread":{"id":"thp","path":"/r/p.jsonl","parentThreadId":null}}}),
        &mut st,
        &mut t,
    );
    apply(
        json!({"method":"turn/started","params":{"threadId":"thp","turn":{"id":"u1","status":"inProgress"}}}),
        &mut st,
        &mut t,
    );
    apply(
        json!({"method":"turn/plan/updated","params":{"threadId":"thp","turnId":"u1","explanation":"分两步","plan":[{"step":"梳理结构","status":"completed"},{"step":"写代码","status":"inProgress"},{"step":"跑测试","status":"pending"}]}}),
        &mut st,
        &mut t,
    );
    assert_eq!(t.snap.plan.len(), 3);
    assert_eq!(t.snap.plan[0].text, "梳理结构");
    assert_eq!(t.snap.plan[0].status, "completed");
    assert_eq!(t.snap.plan[1].status, "in_progress");
    assert_eq!(t.snap.plan[2].status, "pending");

    apply(
        json!({"method":"item/started","params":{"threadId":"thp","turnId":"u1","item":{"type":"plan","id":"p1","text":""}}}),
        &mut st,
        &mut t,
    );
    apply(
        json!({"method":"item/plan/delta","params":{"threadId":"thp","turnId":"u1","itemId":"p1","delta":"## 实现方案\n第一步"}}),
        &mut st,
        &mut t,
    );
    assert_eq!(t.snap.live_text.as_deref(), Some("## 实现方案\n第一步"));
}

#[test]
fn codex_file_change_marks_whole_file_add_and_delete() {
    // app-server FileUpdateChange：kind 是 {type}，新建 / 删除的 diff 是文件原文
    let a = approval_from_tool(
        "fileChange",
        &json!({"changes":[
            {"path":"/w/a.txt","kind":{"type":"add"},"diff":"apple\nbanana\n"},
            {"path":"/w/b.txt","kind":{"type":"delete"},"diff":"old\n"},
            {"path":"/w/c.txt","kind":{"type":"update","move_path":null},"diff":"@@ -1 +1 @@\n-x\n+y\n"},
        ]}),
    );
    assert_eq!(
        a.diff.as_deref(),
        Some("*** /w/a.txt\n+apple\n+banana\n*** /w/b.txt\n-old\n*** /w/c.txt\n@@ -1 +1 @@\n-x\n+y\n")
    );
    // 已带符号的不再补
    assert_eq!(mark_whole_file("+hello", '+'), "+hello");
    assert_eq!(mark_whole_file("", '+'), "");
}

#[test]
fn codex_execpolicy_prefix_unwraps_shells_and_redacts() {
    assert_eq!(
        format_codex_execpolicy_prefix(&[
            "D:\\PowerShell-7.6.7-win-x64\\pwsh.exe".into(),
            "-Command".into(),
            "echo mesa > mesa_probe.txt".into(),
        ]),
        "echo mesa > mesa_probe.txt"
    );
    assert_eq!(
        format_codex_execpolicy_prefix(&[
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe".into(),
            "-NoProfile".into(),
            "-ExecutionPolicy".into(),
            "Bypass".into(),
            "-Command".into(),
            "Get-ChildItem src".into(),
        ]),
        "Get-ChildItem src"
    );
    assert_eq!(
        format_codex_execpolicy_prefix(&["/bin/zsh".into(), "-lc".into(), "cargo test --lib".into()]),
        "cargo test --lib"
    );
    assert_eq!(
        format_codex_execpolicy_prefix(&["cmd.exe".into(), "/d".into(), "/c".into(), "dir /b".into()]),
        "dir /b"
    );
    assert_eq!(
        format_codex_execpolicy_prefix(&["git".into(), "status".into()]),
        "git status"
    );
    // 含密钥的命令前缀出站前必须脱敏
    let redacted = format_codex_execpolicy_prefix(&[
        "curl".into(),
        "-H".into(),
        "Authorization: Bearer sk-1234567890abcdefghij123456".into(),
    ]);
    assert!(!redacted.contains("sk-1234567890abcdefghij123456"), "{redacted}");
}

#[test]
fn codex_command_approval_maps_available_decisions_and_resolves_exact_payload() {
    let mut st = CodexState::default();
    let mut t = Tracker::new("tab-c", "codex", "codex");
    let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
        let (evs, _) = map_codex(&msg, st);
        for ev in evs {
            t.apply(ev, 1);
        }
    };
    apply(json!({"method":"thread/started","params":{"thread":{"id":"th1"}}}), &mut st, &mut t);
    // 2026-12-01 Windows Codex 0.172.0 实录载荷
    let amendment = json!({
        "acceptWithExecpolicyAmendment": {
            "execpolicy_amendment": [
                "D:\\PowerShell-7.6.7-win-x64\\pwsh.exe",
                "-Command",
                "echo mesa > mesa_probe.txt"
            ]
        }
    });
    apply(
        json!({
            "id": 0,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "kind": "command",
                "threadId": "th1",
                "turnId": "u1",
                "itemId": "call_1",
                "startedAtMs": 1,
                "reason": "写一个探针文件，可以吗？",
                "command": "\"D:\\\\PowerShell-7.6.7-win-x64\\\\pwsh.exe\" -Command 'echo mesa > mesa_probe.txt'",
                "proposedExecpolicyAmendment": ["D:\\PowerShell-7.6.7-win-x64\\pwsh.exe", "-Command", "echo mesa > mesa_probe.txt"],
                "availableDecisions": ["accept", amendment, "cancel"]
            }
        }),
        &mut st,
        &mut t,
    );
    let a = t.snap.approval.clone().unwrap();
    assert_eq!(a.kind, "execute");
    assert_eq!(a.detail.as_deref(), Some("写一个探针文件，可以吗？"));
    assert_eq!(a.choices.len(), 3);
    assert_eq!((a.choices[0].id.as_str(), a.choices[0].kind, a.choices[0].primary), ("codex:0", "allow", true));
    assert_eq!((a.choices[1].id.as_str(), a.choices[1].kind, a.choices[1].persistent), ("codex:1", "allow_always", true));
    assert_eq!(a.choices[1].label, "同类命令不再问：echo mesa > mesa_probe.txt");
    assert!(a.choices[1].title.as_deref().unwrap().contains("Codex 本机规则"));
    assert_eq!((a.choices[2].id.as_str(), a.choices[2].kind, a.choices[2].label.as_str()), ("codex:2", "deny", "拒绝"));

    let pending = st.pending.get("0").unwrap();
    assert_eq!(codex_resolve_decision(pending, "codex:0").unwrap(), json!("accept"));
    assert_eq!(codex_resolve_decision(pending, "codex:1").unwrap(), amendment);
    assert_eq!(codex_resolve_decision(pending, "codex:2").unwrap(), json!("cancel"));
    // 工作台快捷批准/拒绝仍兼容 allow / allow_always / deny
    assert_eq!(codex_resolve_decision(pending, "allow").unwrap(), json!("accept"));
    assert_eq!(codex_resolve_decision(pending, "allow_always").unwrap(), amendment);
    assert_eq!(codex_resolve_decision(pending, "deny").unwrap(), json!("cancel"));
}

#[test]
fn codex_network_approval_maps_allow_deny_rules_and_keeps_generic_deny_non_persistent() {
    let mut st = CodexState::default();
    let mut t = Tracker::new("tab-c", "codex", "codex");
    let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
        let (evs, _) = map_codex(&msg, st);
        for ev in evs {
            t.apply(ev, 1);
        }
    };
    apply(json!({"method":"thread/started","params":{"thread":{"id":"th1"}}}), &mut st, &mut t);
    let net_allow = json!({ "applyNetworkPolicyAmendment": { "network_policy_amendment": { "host": "api.example.com", "action": "allow" } } });
    let net_deny = json!({ "applyNetworkPolicyAmendment": { "network_policy_amendment": { "host": "api.example.com", "action": "deny" } } });
    apply(
        json!({
            "id": 9,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "kind": "command",
                "threadId": "th1",
                "turnId": "u1",
                "itemId": "call_net",
                "startedAtMs": 1,
                "command": "curl https://api.example.com/data",
                "networkApprovalContext": { "host": "api.example.com", "protocol": "https" },
                "availableDecisions": ["accept", "acceptForSession", net_allow, net_deny, "decline", "cancel"]
            }
        }),
        &mut st,
        &mut t,
    );
    let a = t.snap.approval.clone().unwrap();
    assert_eq!(a.kind, "fetch");
    assert_eq!(a.command.as_deref(), Some("curl https://api.example.com/data"));
    assert_eq!(a.detail.as_deref(), Some("访问 https://api.example.com"));
    assert_eq!(a.choices.len(), 6);
    assert_eq!(a.choices[1].label, "本会话都允许");
    assert_eq!(a.choices[2].label, "始终允许访问 api.example.com");
    assert_eq!((a.choices[3].label.as_str(), a.choices[3].kind, a.choices[3].persistent), ("始终禁止访问 api.example.com", "deny", true));
    assert_eq!(a.choices[4].label, "拒绝，让它换个办法");
    assert_eq!(a.choices[5].label, "拒绝并停下这一轮");

    let pending = st.pending.get("9").unwrap();
    assert_eq!(codex_resolve_decision(pending, "codex:2").unwrap(), net_allow);
    assert_eq!(codex_resolve_decision(pending, "codex:3").unwrap(), net_deny);
    // 通用 "deny"（如工作台快捷拒绝）绝不能误选持久化网络禁止规则，必须选非持久的 decline
    assert_eq!(codex_resolve_decision(pending, "deny").unwrap(), json!("decline"));
}

#[test]
fn codex_approval_synthesizes_without_available_decisions_and_falls_back_on_unknown() {
    let (choices, opts) = codex_command_approval_choices(&json!({
        "proposedExecpolicyAmendment": ["git", "status"],
        "proposedNetworkPolicyAmendments": [
            { "host": "pypi.org", "action": "allow" },
            { "host": "bad.test", "action": "deny" }
        ]
    }));
    assert_eq!(choices.len(), 5);
    assert_eq!(choices[1].label, "同类命令不再问：git status");
    assert_eq!(choices[2].label, "始终允许访问 pypi.org");
    assert_eq!(choices[3].label, "拒绝");
    assert_eq!(choices[4].label, "始终禁止访问 bad.test");
    assert_eq!(opts.len(), 5);

    // 遇到未知决策变体时放弃结构化选项，让前端退回终端菜单，绝不悄悄漏掉选项
    let (unknown_choices, _) = codex_command_approval_choices(&json!({
        "availableDecisions": ["accept", { "futureUnknownPolicy": {} }, "cancel"]
    }));
    assert!(unknown_choices.is_empty());

    // fileChange 带 grantRoot 时提供目录范围说明
    let (fc, _) = codex_file_change_approval_choices(&json!({ "grantRoot": "/repo/sub" }));
    assert_eq!(fc.len(), 3);
    assert_eq!(fc[1].label, "本会话允许改此目录");
    assert!(fc[1].title.as_deref().unwrap().contains("/repo/sub"));
}

#[test]
fn codex_joins_resumed_thread_from_loaded_list() {
    let mut st = CodexState::default();
    let ask = st.call("thread/loaded/list", json!({}), "loaded");
    let id = ask["id"].clone();
    let (evs, send) = map_codex(&json!({"id": id, "result": {"data": ["th9"], "nextCursor": null}}), &mut st);
    assert!(matches!(&evs[0], ChannelEvent::Session { id, .. } if id == "th9"));
    assert_eq!(send[0]["method"], "thread/resume");
    assert!(st.joined);
}

/// 新线程第一条消息前没有 rollout，resume 报错；线程转为 active 时再订一次（2026-10-20 端到端实测）
#[test]
fn codex_resubscribes_when_thread_becomes_active() {
    let mut st = CodexState::default();
    let (_, send) = map_codex(&json!({"method":"thread/started","params":{"thread":{"id":"th1"}}}), &mut st);
    let rid = send[0]["id"].clone();
    map_codex(&json!({"id": rid, "error": {"code": -32600, "message": "no rollout found for thread id th1"}}), &mut st);
    assert!(!st.subscribed);
    let (evs, send) = map_codex(
        &json!({"method":"thread/status/changed","params":{"threadId":"th1","status":{"type":"active","activeFlags":[]}}}),
        &mut st,
    );
    assert_eq!(evs, vec![ChannelEvent::TurnStart]);
    assert_eq!(send[0]["method"], "thread/resume");
    let rid = send[0]["id"].clone();
    map_codex(&json!({"id": rid, "result": {"thread": {"id": "th1", "path": "/r/x.jsonl"}}}), &mut st);
    assert!(st.subscribed);
    let (_, send) = map_codex(
        &json!({"method":"thread/status/changed","params":{"threadId":"th1","status":{"type":"active"}}}),
        &mut st,
    );
    assert!(send.is_empty(), "订上了就不再重复订");
    let (evs, _) = map_codex(
        &json!({"method":"thread/status/changed","params":{"threadId":"th1","status":{"type":"idle"}}}),
        &mut st,
    );
    assert!(matches!(evs[0], ChannelEvent::TurnEnd { .. }));
}

#[test]
fn codebuddy_repl_tool_shows_code() {
    let a = approval_from_tool("REPL", &json!({"code": "return await Bash({ command: \"ls\" })"}));
    assert_eq!(a.kind, "execute");
    assert!(a.command.unwrap().contains("Bash"));
}

#[test]
fn split_codex_args_routes_config_to_server() {
    let args: Vec<String> = [
        "resume", "abc", "-c", "model_provider=\"ccode\"", "-m", "gpt", "--no-daemon", "--enable", "x", "-s",
        "workspace-write",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let (server, tui) = split_codex_args(&args, 4242);
    // 恢复时权限参数改成 app-server 配置（远程 TUI 恢复时拒收）
    assert_eq!(
        server,
        vec!["-c", "model_provider=\"ccode\"", "--enable", "x", "-c", "sandbox_mode=\"workspace-write\""]
    );
    assert_eq!(
        tui,
        vec![
            "resume",
            "abc",
            "--remote",
            "ws://127.0.0.1:4242",
            "--remote-auth-token-env",
            "CCODE_CODEX_TOKEN",
            "-m",
            "gpt",
        ]
    );
    // 新开会话照旧让 TUI 带权限参数（端到端验过）
    let fresh: Vec<String> = ["-s", "workspace-write", "-a", "on-request"].iter().map(|s| s.to_string()).collect();
    let (server, tui) = split_codex_args(&fresh, 1);
    assert!(server.is_empty());
    assert!(tui.ends_with(&fresh));
    let full: Vec<String> = ["resume", "x", "--dangerously-bypass-approvals-and-sandbox"].iter().map(|s| s.to_string()).collect();
    let (server, _) = split_codex_args(&full, 1);
    assert_eq!(server, vec!["-c", "approval_policy=\"never\"", "-c", "sandbox_mode=\"danger-full-access\""]);
    let (_, tui) = split_codex_args(&["-m".to_string(), "x".to_string()], 1);
    assert_eq!(tui[0], "--remote");
}

#[test]
fn split_codex_args_keeps_update_prompt_switch_on_tui() {
    // 远程 TUI 按本地配置弹更新提示：开关只给 app-server 关不掉，新开与恢复都得留在 TUI 上
    for head in [&[][..], &["resume", "abc"][..]] {
        let args: Vec<String> = head
            .iter()
            .chain(["-c", "model_provider=\"ccode\"", "-c", "check_for_update_on_startup=false", "-m", "gpt"].iter())
            .map(|s| s.to_string())
            .collect();
        let (server, tui) = split_codex_args(&args, 1);
        assert_eq!(server, vec!["-c", "model_provider=\"ccode\""], "{head:?}");
        assert!(
            tui.windows(2).any(|w| w[0] == "-c" && w[1] == "check_for_update_on_startup=false"),
            "{head:?}: {tui:?}"
        );
    }
}

#[test]
fn split_codex_args_gives_effort_to_both_sides() {
    // 远程 TUI 不知道思考档时底栏画 default，聊天芯片跟着显示「默认」：两边都要有
    for head in [&[][..], &["resume", "abc"][..]] {
        let args: Vec<String> = head
            .iter()
            .chain(["-c", "model_reasoning_effort=\"medium\"", "-m", "glm"].iter())
            .map(|s| s.to_string())
            .collect();
        let (server, tui) = split_codex_args(&args, 1);
        assert_eq!(server, vec!["-c", "model_reasoning_effort=\"medium\""], "{head:?}");
        assert!(
            tui.windows(2).any(|w| w[0] == "-c" && w[1] == "model_reasoning_effort=\"medium\""),
            "{head:?}: {tui:?}"
        );
    }
}

#[test]
fn merge_settings_hooks_inline_and_missing() {
    let hooks = json!({"hooks": {"Stop": []}});
    let mut args = vec!["--model".to_string(), "x".to_string()];
    assert!(merge_settings_hooks(&mut args, &hooks));
    assert_eq!(args[0], "--settings");
    assert_eq!(serde_json::from_str::<Value>(&args[1]).unwrap(), hooks);
    let mut args = vec!["--settings".to_string(), r#"{"env":{"A":"1"}}"#.to_string()];
    assert!(merge_settings_hooks(&mut args, &hooks));
    let v: Value = serde_json::from_str(&args[1]).unwrap();
    assert_eq!(v["env"]["A"], "1");
    assert!(v["hooks"]["Stop"].is_array());
}

#[test]
fn merge_settings_hooks_rewrites_override_file() {
    let dir = std::env::temp_dir().join(format!("cc-chan-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("claude-settings.json");
    std::fs::write(&f, r#"{"env":{"ANTHROPIC_AUTH_TOKEN":"k"}}"#).unwrap();
    let mut args = vec!["--settings".to_string(), f.to_string_lossy().into_owned()];
    assert!(merge_settings_hooks(&mut args, &json!({"hooks": {"Stop": []}})));
    assert_eq!(args[1], f.to_string_lossy());
    let v: Value = serde_json::from_str(&std::fs::read_to_string(&f).unwrap()).unwrap();
    assert_eq!(v["env"]["ANTHROPIC_AUTH_TOKEN"], "k");
    assert!(v["hooks"].is_object());
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn ws_frame_roundtrip_unmasks_and_joins_fragments() {
    // 客户端帧带掩码，按服务端视角解回原文
    let frame = ws_encode_text(br#"{"a":1}"#);
    let mut pongs = 0;
    let got = ws_read_message(&mut &frame[..], &mut |_| pongs += 1).unwrap().unwrap();
    assert_eq!(got, br#"{"a":1}"#);
    // 服务端分片（不带掩码）+ 中间夹一个 ping
    let mut data = vec![0x01, 3];
    data.extend_from_slice(b"abc");
    data.extend_from_slice(&[0x89, 0]);
    data.extend_from_slice(&[0x80, 2]);
    data.extend_from_slice(b"de");
    let got = ws_read_message(&mut &data[..], &mut |_| pongs += 1).unwrap().unwrap();
    assert_eq!(got, b"abcde");
    assert_eq!(pongs, 1);
    // 长度 126 档
    let long = vec![b'x'; 300];
    let frame = ws_encode_text(&long);
    let got = ws_read_message(&mut &frame[..], &mut |_| {}).unwrap().unwrap();
    assert_eq!(got.len(), 300);
}

#[test]
fn approval_from_tool_shapes() {
    let a = approval_from_tool(
        "Edit",
        &json!({"file_path":"/w/a.rs","old_string":"x","new_string":"y"}),
    );
    assert_eq!((a.kind, a.path.as_deref(), a.old_text.as_deref(), a.new_text.as_deref()), ("edit", Some("/w/a.rs"), Some("x"), Some("y")));
    let a = approval_from_tool("run_shell_command", &json!({"command":"ls"}));
    assert_eq!(a.kind, "execute");
    let a = approval_from_tool(
        "ExitPlanMode",
        &json!({"plan":"# 方案\n\n1. 写探针","planFilePath":"/h/.claude/plans/a.md"}),
    );
    assert_eq!((a.kind, a.plan.as_deref(), a.path.as_deref(), a.detail.as_deref()), ("other", Some("# 方案\n\n1. 写探针"), Some("/h/.claude/plans/a.md"), None));
    let a = approval_from_tool("mcp__srv__tool", &json!({"q":"x"}));
    assert_eq!(a.kind, "other");
    assert!(a.detail.unwrap().contains("\"q\""));
    let long = "z".repeat(PREVIEW_CAP + 10);
    let a = approval_from_tool("Bash", &json!({ "command": long }));
    assert!(a.command.unwrap().contains("后面还有"));
}

fn tool(id: &str, name: &str, input: Value) -> ChannelEvent {
    ChannelEvent::ToolStart { call_id: Some(id.into()), name: name.into(), input }
}

fn end(id: &str) -> ChannelEvent {
    ChannelEvent::ToolEnd { call_id: Some(id.into()) }
}

#[test]
fn activity_follows_running_tools() {
    let mut t = tracker();
    t.apply(ChannelEvent::TurnStart, 1);
    assert!(t.snap.activity.is_none());
    t.apply(tool("a", "Bash", json!({"command":"npm test","description":"跑测试"})), 2);
    let a = t.snap.activity.clone().unwrap();
    assert_eq!((a.name.as_str(), a.started_at), ("Bash", 2));
    assert_eq!(serde_json::from_str::<Value>(&a.input).unwrap()["command"], "npm test");
    // 并行：取最近开始的；它结束了回到前一个
    t.apply(tool("b", "Read", json!({"file_path":"/w/a.rs"})), 3);
    assert_eq!(t.snap.activity.as_ref().unwrap().name, "Read");
    t.apply(end("b"), 4);
    assert_eq!(t.snap.activity.as_ref().unwrap().name, "Bash");
    t.apply(end("a"), 5);
    assert!(t.snap.activity.is_none());
    // 开始写回复：没结束事件的工具也不再算在跑
    t.apply(tool("c", "Grep", json!({"pattern":"x"})), 6);
    t.apply(ChannelEvent::TextDelta("好了".into()), 7);
    assert!(t.snap.activity.is_none());
    t.apply(tool("d", "Bash", json!({"command":"ls"})), 8);
    t.apply(ChannelEvent::TurnEnd { reason: None }, 9);
    assert!(t.snap.activity.is_none(), "一轮结束清空");
}

#[test]
fn activity_ignores_late_start_after_end_in_async_hooks() {
    // Windows 上 Claude 的 hooks 在后台跑，结束可能比开始先到
    let mut t = tracker();
    t.async_hooks = true;
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(end("x"), 2);
    t.apply(tool("x", "Bash", json!({"command":"echo hi"})), 3);
    assert!(t.snap.activity.is_none());
    t.apply(tool("y", "Edit", json!({"file_path":"/w/b.rs","old_string":"a","new_string":"b"})), 4);
    assert_eq!(t.snap.activity.as_ref().unwrap().name, "Edit");
}

#[test]
fn activity_input_is_slimmed_and_redacted() {
    let long = "x".repeat(ACTIVITY_STR_CAP + 50);
    let input = slim_input(&json!({
        "command": format!("curl -H 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123' {long}"),
        "nested": {"deep": {"deeper": {"deepest": "gone"}}},
    }));
    let v: Value = serde_json::from_str(&input).unwrap();
    let cmd = v["command"].as_str().unwrap();
    assert!(!cmd.contains("sk-abcdefghijklmnopqrstuvwxyz0123"), "{cmd}");
    assert!(cmd.ends_with('…') && cmd.chars().count() <= ACTIVITY_STR_CAP + 1);
    assert!(v["nested"]["deep"]["deeper"].is_null(), "限深");
    assert_eq!(slim_input(&Value::Null), "");
}

#[test]
fn thinking_from_codex_reasoning_summary() {
    let mut st = CodexState::default();
    let mut t = Tracker::new("tab-c", "codex", "codex");
    let apply = |msg: Value, st: &mut CodexState, t: &mut Tracker| {
        for ev in map_codex(&msg, st).0 {
            t.apply(ev, 1);
        }
    };
    apply(json!({"method":"thread/started","params":{"thread":{"id":"th1","path":"/r/x.jsonl","parentThreadId":null}}}), &mut st, &mut t);
    apply(json!({"method":"turn/started","params":{"threadId":"th1","turn":{"id":"u1"}}}), &mut st, &mut t);
    let reason = |m: &str, extra: Value| {
        let mut p = json!({"threadId":"th1","turnId":"u1","itemId":"r1","summaryIndex":0});
        if let (Some(o), Some(e)) = (p.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        json!({"method": m, "params": p})
    };
    apply(json!({"method":"item/started","params":{"threadId":"th1","turnId":"u1","item":{"type":"reasoning","id":"r1","summary":[],"content":[]}}}), &mut st, &mut t);
    apply(reason("item/reasoning/summaryPartAdded", json!({})), &mut st, &mut t);
    apply(reason("item/reasoning/summaryTextDelta", json!({"delta":"**规划修复步骤**\n\n先看"})), &mut st, &mut t);
    apply(reason("item/reasoning/summaryTextDelta", json!({"delta":"调用方"})), &mut st, &mut t);
    // 有摘要的条目，原始推理增量不再拼进来
    apply(reason("item/reasoning/textDelta", json!({"delta":"raw"})), &mut st, &mut t);
    assert_eq!(t.snap.thinking.as_deref(), Some("**规划修复步骤**\n\n先看调用方"));
    // 新的一段摘要：单行摘要切到新段，实时思考原文以空行衔接不截断前段
    apply(reason("item/reasoning/summaryPartAdded", json!({"summaryIndex":1})), &mut st, &mut t);
    assert!(t.snap.thinking.is_none());
    apply(reason("item/reasoning/summaryTextDelta", json!({"delta":"**跑测试**"})), &mut st, &mut t);
    assert_eq!(t.snap.thinking_live.as_deref(), Some("**规划修复步骤**\n\n先看调用方\n\n**跑测试**"));
    // 动手了：思考不再是「现在」
    apply(json!({"method":"item/started","params":{"threadId":"th1","turnId":"u1","item":{"type":"commandExecution","id":"c1","command":"/bin/zsh -lc 'npm test'"}}}), &mut st, &mut t);
    assert!(t.snap.thinking.is_none());
    assert!(t.snap.thinking_live.is_none());
    let a = t.snap.activity.clone().unwrap();
    assert_eq!(a.name, "commandExecution");
    assert!(a.input.contains("npm test"));
    // 没有摘要的模型：原始推理兜底并实时写入 thinking_live
    apply(json!({"method":"item/started","params":{"threadId":"th1","turnId":"u1","item":{"type":"reasoning","id":"r2","summary":[],"content":[]}}}), &mut st, &mut t);
    apply(json!({"method":"item/reasoning/textDelta","params":{"threadId":"th1","turnId":"u1","itemId":"r2","delta":"想一想","contentIndex":0}}), &mut st, &mut t);
    assert_eq!(t.snap.thinking.as_deref(), Some("想一想"));
    assert_eq!(t.snap.thinking_live.as_deref(), Some("想一想"));
}

#[test]
fn thinking_from_qwen_and_opencode() {
    let mut t = Tracker::new("tab-q", "qwen", "qwen");
    let ev = |delta: Value| json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":delta}});
    for e in [
        json!({"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}),
        ev(json!({"type":"thinking_delta","thinking":"先看目录"})),
    ] {
        for x in map_qwen(&e) {
            t.apply(x, 1);
        }
    }
    assert_eq!(t.snap.thinking.as_deref(), Some("先看目录"));
    for x in map_qwen(&ev(json!({"type":"text_delta","text":"好的"}))) {
        t.apply(x, 2);
    }
    assert!(t.snap.thinking.is_none(), "开始写回复就清掉");

    let mut st = OpenCodeState::default();
    let mut t = Tracker::new("tab-o", "opencode", "opencode");
    let part = json!({"type":"message.part.updated","properties":{"sessionID":"ses_1","part":{"id":"p1","type":"reasoning","sessionID":"ses_1"}}});
    let delta = json!({"type":"message.part.delta","properties":{"sessionID":"ses_1","messageID":"m1","partID":"p1","field":"text","delta":"想想怎么改"}});
    for e in [part, delta] {
        for x in map_opencode(&e, &mut st) {
            t.apply(x, 1);
        }
    }
    assert_eq!(t.snap.thinking.as_deref(), Some("想想怎么改"));
    assert!(t.snap.live_text.is_none(), "思考不进实时正文");
}

#[test]
fn thinking_is_capped() {
    let mut t = tracker();
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(ChannelEvent::ThinkingDelta("想".repeat(THINKING_CAP)), 2);
    t.apply(ChannelEvent::ThinkingDelta("更多".into()), 3);
    let th = t.snap.thinking.clone().unwrap();
    assert!(th.len() <= THINKING_CAP && !th.contains("更多"));
}

fn notification() -> ChannelEvent {
    ChannelEvent::ApprovalAsked {
        request_id: None,
        call_id: None,
        name: None,
        input: Value::Null,
        replyable: false,
        detail: Some("Claude needs your permission to use Bash".into()),
    }
}

fn permission_request(name: &str, input: Value) -> ChannelEvent {
    ChannelEvent::ApprovalAsked {
        request_id: None,
        call_id: None,
        name: Some(name.into()),
        input,
        replyable: false,
        detail: None,
    }
}

/// Windows 上 Claude 的 hooks 后台跑（每个约一秒才落日志）：「等批准」先于它那个工具的 PreToolUse 到、
/// 上一个工具的 PostToolUse 晚到，卡片仍要显示对的命令、不被晚到的结束撤掉
#[test]
fn async_hooks_tolerate_out_of_order_approval() {
    let mut t = tracker();
    t.async_hooks = true;
    let read = json!({"file_path": "/w/a.rs"});
    let bash = json!({"command": "echo mesa > mesa_probe.txt"});
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(tool("A", "Read", read.clone()), 2);
    t.apply(notification(), 3);
    let a = t.snap.approval.clone().unwrap();
    assert_eq!(a.command, None, "不拿上一个工具（读文件）充数");
    assert_eq!(a.detail.as_deref(), Some("Claude needs your permission to use Bash"));
    t.apply(end("A"), 4);
    assert!(t.snap.approval.is_some(), "晚到的上一个工具结束不撤卡");
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
    t.apply(tool("B", "Bash", bash.clone()), 5);
    assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("echo mesa > mesa_probe.txt"));
    t.apply(permission_request("Bash", bash.clone()), 6);
    assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("echo mesa > mesa_probe.txt"));
    t.apply(end("B"), 7);
    assert!(t.snap.approval.is_none(), "对上的工具结束 = 答完");
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
    t.apply(ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }, 8);
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
}

/// 结束事件比开始事件先到：PermissionRequest 给了内容，PostToolUse 先到不算（还对不上），PreToolUse 晚到时对上 → 答完
#[test]
fn async_hooks_tool_end_before_start() {
    let mut t = tracker();
    t.async_hooks = true;
    let bash = json!({"command": "ls"});
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(permission_request("Bash", bash.clone()), 2);
    assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("ls"));
    t.apply(notification(), 3);
    assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("ls"), "一句话的提示不覆盖已有内容");
    t.apply(end("B"), 4);
    assert!(t.snap.approval.is_some());
    t.apply(tool("B", "Bash", bash), 5);
    assert!(t.snap.approval.is_none());
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "running");
    // 另一个不相干的工具开始不会凭空出卡
    t.apply(tool("C", "Read", json!({"file_path": "/x"})), 6);
    assert!(t.snap.approval.is_none());
}

/// 同步 hooks（macOS / Linux 与其余家）照旧：等批准时用上一个工具补内容
#[test]
fn sync_hooks_keep_last_tool_fallback() {
    let mut t = tracker();
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(tool("B", "Bash", json!({"command": "ls"})), 2);
    t.apply(notification(), 3);
    assert_eq!(t.snap.approval.as_ref().unwrap().command.as_deref(), Some("ls"));
    t.apply(end("B"), 4);
    assert!(t.snap.approval.is_none());
}

#[test]
fn session_path_drops_windows_verbatim_prefix() {
    let mut t = tracker();
    t.apply(
        ChannelEvent::Session { id: "a".into(), path: Some(r"\\?\C:\Users\x\.codex\r.jsonl".into()), source: None },
        0,
    );
    assert_eq!(t.snap.transcript_path.as_deref(), Some(r"C:\Users\x\.codex\r.jsonl"));
    t.apply(ChannelEvent::Session { id: "a".into(), path: Some("/Users/x/r.jsonl".into()), source: None }, 1);
    assert_eq!(t.snap.transcript_path.as_deref(), Some("/Users/x/r.jsonl"), "POSIX 路径原样");
}

#[test]
fn live_text_resets_each_turn() {
    let mut t = tracker();
    t.apply(ChannelEvent::TurnStart, 1);
    t.apply(ChannelEvent::TextDelta("一".into()), 1);
    t.apply(ChannelEvent::TurnEnd { reason: None }, 2);
    t.apply(ChannelEvent::TurnStart, 3);
    assert!(t.snap.live_text.is_none());
    assert_eq!(t.snap.turn.as_ref().unwrap().seq, 2);
}

#[test]
fn agy_preinvocation_and_hybrid_osc7501_approval_roundtrip() {
    let mut t = Tracker::new("tab-agy", "agy", "hooks");
    for ev in map_hook(&rec(
        r#"1792430340 tab-agy {"session_id":"550e8400-e29b-41d4-a716-446655440000","hook_event_name":"PreInvocation"}"#,
    )) {
        t.apply(ev, 10);
    }
    assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("running"));
    t.apply(
        ChannelEvent::ToolStart {
            call_id: Some("call-1".into()),
            name: "run_command".into(),
            input: json!({
                "CommandLine": "echo mesa > mesa_probe.txt",
                "toolSummary": "写探针",
            }),
        },
        20,
    );
    let blocked = crate::program_status::Report {
        state: crate::program_status::State::Blocked,
        kind: None,
        msg: Some("Waiting for approval".into()),
    };
    for ev in map_agy_hooks_program_status(&blocked, &t.snap.turn) {
        t.apply(ev, 30);
    }
    assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("awaiting_approval"));
    assert_eq!(
        t.snap.approval.as_ref().and_then(|a| a.command.as_deref()),
        Some("echo mesa > mesa_probe.txt")
    );
    let working = crate::program_status::Report {
        state: crate::program_status::State::Working,
        kind: None,
        msg: Some("Running command".into()),
    };
    for ev in map_agy_hooks_program_status(&working, &t.snap.turn) {
        t.apply(ev, 40);
    }
    assert!(t.snap.approval.is_none());
    assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("running"));

    // OSC 7501 报 Idle / Done 时也能直接收掉已开的 agy hooks 回合（防漏发 Stop 永久转圈）
    let idle = crate::program_status::Report {
        state: crate::program_status::State::Idle,
        kind: None,
        msg: None,
    };
    for ev in map_agy_hooks_program_status(&idle, &t.snap.turn) {
        t.apply(ev, 50);
    }
    assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("completed"));
    assert!(t.snap.turn.as_ref().and_then(|x| x.ended_at).is_some());
}

#[test]
fn agy_real_hook_envelope_locks_session_and_maps_tool_call() {
    let mut t = Tracker::new("tab-agy-real", "agy", "hooks");
    let lines = [
        r#"1795512445 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"SessionStart","transcriptPath":"/u/.gemini/antigravity-cli/brain/6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4/.system_generated/logs/transcript_full.jsonl"}"#,
        r#"1795512445 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"PreInvocation","transcriptPath":"/u/.gemini/antigravity-cli/brain/6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4/.system_generated/logs/transcript_full.jsonl"}"#,
        r#"1795512446 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"PreToolUse","toolCall":{"id":"tc-1","name":"run_command","args":{"CommandLine":"echo ok"}}}"#,
    ];
    for (i, line) in lines.iter().enumerate() {
        for ev in map_hook(&rec(line)) {
            t.apply(ev, (i as i64 + 1) * 10);
        }
    }
    assert_eq!(
        t.snap.session_id.as_deref(),
        Some("6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4")
    );
    assert_eq!(
        t.snap.transcript_path.as_deref(),
        Some("/u/.gemini/antigravity-cli/brain/6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4/.system_generated/logs/transcript_full.jsonl")
    );
    assert_eq!(t.snap.session_seq, 0, "首次 SessionStart 锁定会话，不触发换会话");
    assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("running"));
    assert_eq!(
        t.snap.activity.as_ref().map(|a| a.name.as_str()),
        Some("run_command")
    );

    for ev in map_hook(&rec(
        r#"1795512447 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"PostToolUse","toolCall":{"id":"tc-1","name":"run_command","args":{"CommandLine":"echo ok"}}}"#,
    )) {
        t.apply(ev, 40);
    }
    assert!(t.snap.activity.is_none());

    for ev in map_hook(&rec(
        r#"1795512452 tab-agy-real {"conversationId":"6f4ac1c4-afd5-4faf-8270-39b2c5a3b7b4","hookEventName":"Stop","terminationReason":"NO_TOOL_CALL","fullyIdle":true}"#,
    )) {
        t.apply(ev, 50);
    }
    assert_eq!(t.snap.turn.as_ref().map(|x| x.status), Some("completed"));
}

#[test]
fn streaming_fast_paths_preserve_exact_change_detection() {
    // 非结构化通道（hooks）：thinking 达到 THINKING_CAP 后再吐思考增量不再标记变更
    let mut hooks = Tracker::new("tab-fast-h", "claude-code", "hooks");
    assert!(!hooks.apply(ChannelEvent::TextDelta(String::new()), 10));
    assert!(!hooks.apply(ChannelEvent::TextBreak, 11));
    assert!(hooks.apply(ChannelEvent::ThinkingDelta("a".repeat(THINKING_CAP)), 12));
    assert!(!hooks.apply(ChannelEvent::ThinkingDelta("overflow".into()), 13));
    assert!(hooks.apply(ChannelEvent::ThinkingPartBreak, 14));
    assert!(!hooks.apply(ChannelEvent::ThinkingPartBreak, 15));

    // 结构化通道（acp）：LiveToolPatch 相同补丁返回 false，正文增量清掉思考与工具活动
    let mut acp = Tracker::new("tab-fast-a", "agy", "acp");
    assert!(acp.apply(ChannelEvent::ThinkingDelta("先想".into()), 100));
    assert_eq!(acp.snap.thinking_live.as_deref(), Some("先想"));
    let patch = ChannelEvent::LiveToolPatch {
        call_id: "c1".into(),
        parent_id: None,
        name: Some("read_file".into()),
        input: Some(serde_json::json!({"path": "a.rs"})),
        status: Some("running"),
        output_delta: None,
        diff: None,
    };
    assert!(acp.apply(patch.clone(), 105));
    assert!(!acp.apply(patch, 106), "重复无差异 LiveToolPatch 不应触发无效推送");
    assert!(acp.apply(ChannelEvent::TextDelta("正文开始".into()), 110));
    assert_eq!(acp.snap.live_text.as_deref(), Some("正文开始"));
    assert!(acp.snap.thinking.is_none());
    assert!(acp.snap.thinking_live.is_none());
    assert!(acp.snap.activity.is_none());
    assert!(acp.snap.activities.is_empty());

    // 回合刚收尾 1 秒内的晚到增量被 straggler 拦下
    assert!(acp.apply(ChannelEvent::TurnEnd { reason: None }, 200));
    assert!(!acp.apply(ChannelEvent::TextDelta("晚到".into()), 300));
    assert!(!acp.apply(ChannelEvent::ThinkingDelta("晚到思考".into()), 300));
    assert_eq!(acp.snap.live_text.as_deref(), Some("正文开始"));
}

/// OpenCode 1.x 启动中途换实例，撞上的那次请求永远没有应答：到点放弃，再连一次就接上
#[test]
fn opencode_event_stream_gives_up_on_a_silent_request_and_reconnects() {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}/event", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (silent, _) = listener.accept().unwrap();
        let (mut ok, _) = listener.accept().unwrap();
        let mut buf = [0u8; 2048];
        let _ = ok.read(&mut buf);
        ok.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {}\n\n").unwrap();
        drop(silent);
    });
    let client = crate::net::client(crate::net::Route::Loopback, None).unwrap();
    tauri::async_runtime::block_on(async {
        assert!(open_event_stream(&client, &url, "pw", 300).await.is_none());
        assert!(open_event_stream(&client, &url, "pw", 10_000).await.is_some());
    });
    server.join().unwrap();
}
