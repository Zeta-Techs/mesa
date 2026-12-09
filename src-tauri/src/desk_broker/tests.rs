use super::*;
use std::sync::mpsc;

fn sample_state(mode: &str, allow_all: bool, max_rounds: usize) -> DeskStateSnapshot {
    DeskStateSnapshot {
        active: true,
        desk_id: "desk-test-1".into(),
        mode: mode.into(),
        allow_all_command: allow_all,
        paused: false,
        round_count: 0,
        max_rounds,
        panes: vec![
            DeskPaneSnapshot {
                tab_id: "t-agy".into(),
                alias: "Agy".into(),
                can_command: true,
                agent_id: "agy".into(),
                model: "gemini-3-pro".into(),
                cwd: String::new(),
                branch: Some("main".into()),
                running: true,
                busy: false,
                awaiting_confirm: false,
                last_reply: "方案初稿已完成".into(),
            },
            DeskPaneSnapshot {
                tab_id: "t-claude".into(),
                alias: "Claude".into(),
                can_command: false,
                agent_id: "claude-code".into(),
                model: "claude-opus-4".into(),
                cwd: String::new(),
                branch: Some("main".into()),
                running: true,
                busy: false,
                awaiting_confirm: false,
                last_reply: "发现边界风险，密钥 sk-ant-api03-1234567890abcdefghijklmnop 绝不回显".into(),
            },
            DeskPaneSnapshot {
                tab_id: "t-codex".into(),
                alias: "Codex".into(),
                can_command: false,
                agent_id: "codex".into(),
                model: "gpt-5.4".into(),
                cwd: String::new(),
                branch: Some("desk/codex".into()),
                running: true,
                busy: false,
                awaiting_confirm: false,
                last_reply: String::new(),
            },
        ],
    }
}

struct TestBroker {
    rt: BrokerRuntime,
    events_rx: mpsc::Receiver<(String, serde_json::Value)>,
    tmp: PathBuf,
}

impl TestBroker {
    fn start(state: DeskStateSnapshot) -> Self {
        let tmp = std::env::temp_dir().join(format!("mesa-desk-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let disc = tmp.join("desk-broker.json");
        let (tx, rx) = mpsc::channel();
        let emitter: EventEmitter = Arc::new(move |ev, val| {
            let _ = tx.send((ev.to_string(), val));
        });
        let rt = start_broker_with(emitter, Some(disc)).expect("start test desk broker");
        rt.inner.lock().unwrap().state = state;
        Self {
            rt,
            events_rx: rx,
            tmp,
        }
    }
}

impl Drop for TestBroker {
    fn drop(&mut self) {
        let _ = stop_all_in(&self.rt.inner, "test teardown");
        self.rt.stop.store(true, Ordering::Release);
        self.rt.server.unblock();
        let _ = fs::remove_dir_all(&self.tmp);
    }
}

#[test]
fn loopback_auth_list_read_and_redaction() {
    let tb = TestBroker::start(sample_state("confirm", false, 6));
    // 令牌错误返回 401
    let (status, _) = loopback_http_json(tb.rt.port, "wrong-token", "GET", "/list", Some("t-agy"), None, None, 5).unwrap();
    assert_eq!(status, 401);

    // 正确令牌查 /list
    let (status, list) = loopback_http_json(tb.rt.port, &tb.rt.token, "GET", "/list", Some("t-agy"), None, None, 5).unwrap();
    assert_eq!(status, 200);
    assert_eq!(list["ok"], true);
    let panes = list["panes"].as_array().unwrap();
    assert_eq!(panes.len(), 3);
    assert_eq!(panes[0]["isMe"], true);
    assert_eq!(panes[0]["canCommand"], true);
    assert_eq!(panes[1]["canCommand"], false);

    // /read 自动脱敏密钥
    let (status, read) = loopback_http_json(tb.rt.port, &tb.rt.token, "GET", "/read?target=Claude", Some("t-agy"), None, None, 5).unwrap();
    assert_eq!(status, 200);
    assert_eq!(read["alias"], "Claude");
    let reply = read["lastReply"].as_str().unwrap();
    assert!(reply.contains("边界风险"));
    assert!(!reply.contains("1234567890abcdefghijklmnop"));
}

#[test]
fn commander_permission_and_self_send_guardrails() {
    let tb = TestBroker::start(sample_state("auto", false, 6));
    let body = serde_json::to_vec(&SendRequestBody {
        target: "Codex".into(),
        message: "帮我改一下".into(),
        wait: false,
        notify_on_finish: false,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();

    // Claude 未开指挥权，在 allow_all=false 时必须 403 拦截
    let (status, res) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-claude"), None, Some(&body), 5).unwrap();
    assert_eq!(status, 403);
    assert!(res["error"].as_str().unwrap().contains("未开启跨栏指挥权"));

    // Agy 不能发给自己
    let self_body = serde_json::to_vec(&SendRequestBody {
        target: "Agy".into(),
        message: "自言自语".into(),
        wait: false,
        notify_on_finish: false,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();
    let (status, _) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&self_body), 5).unwrap();
    assert_eq!(status, 400);

    // 顶条切「全员互发」后，Claude 立刻可发给 Codex
    tb.rt.inner.lock().unwrap().state.allow_all_command = true;
    let (status, res) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-claude"), None, Some(&body), 5).unwrap();
    assert_eq!(status, 200);
    assert_eq!(res["ok"], true);
}

#[test]
fn confirm_mode_wait_approve_and_complete_roundtrip() {
    let tb = TestBroker::start(sample_state("confirm", false, 6));
    let port = tb.rt.port;
    let token = tb.rt.token.clone();

    let caller = std::thread::spawn(move || {
        let body = serde_json::to_vec(&SendRequestBody {
            target: "Codex".into(),
            message: "按方案实现功能并跑测试".into(),
            wait: true,
            notify_on_finish: false,
            batch: None,
            timeout_secs: Some(30),
        })
        .unwrap();
        loopback_http_json(port, &token, "POST", "/send", Some("t-agy"), None, Some(&body), 35).unwrap()
    });

    // 1. 先收到待放行事件（未自动发给目标）
    let (ev1, p1) = tb.events_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(ev1, "desk:delivery-pending");
    let delivery_id = p1["deliveryId"].as_str().unwrap().to_string();
    assert_eq!(p1["targetTabId"], "t-codex");

    // 2. 用户点放行并微调一句
    approve_delivery_in(&tb.rt.inner, &delivery_id, Some("按方案实现功能并只跑单元测试".into())).unwrap();
    let (ev2, p2) = tb.events_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(ev2, "desk:deliver");
    assert_eq!(p2["message"], "按方案实现功能并只跑单元测试");

    // 3. Codex 跑完回合，前端回传结果（含密钥确保脱敏）
    complete_delivery_in(
        &tb.rt.inner,
        &delivery_id,
        "全部 12 项单测已通过，测试 token=sk-proj-SECRETVALUE12345678901234".into(),
        None,
    )
    .unwrap();

    // 4. Agy 侧同步拿到回复
    let (status, res) = caller.join().unwrap();
    assert_eq!(status, 200);
    assert_eq!(res["ok"], true);
    assert_eq!(res["roundCount"], 1);
    let reply = res["reply"].as_str().unwrap();
    assert!(reply.contains("全部 12 项单测已通过"));
    assert!(!reply.contains("SECRETVALUE12345678901234"));
}

#[test]
fn reject_rolls_back_round_and_round_cap_plus_pause_block_further_sends() {
    let tb = TestBroker::start(sample_state("confirm", false, 1));
    let port = tb.rt.port;
    let token = tb.rt.token.clone();

    // 1. 发起并被用户拒绝：不消耗轮次
    let c1 = std::thread::spawn(move || {
        let body = serde_json::to_vec(&SendRequestBody {
            target: "Claude".into(),
            message: "看看方案".into(),
            wait: true,
            notify_on_finish: false,
            batch: None,
            timeout_secs: Some(15),
        })
        .unwrap();
        loopback_http_json(port, &token, "POST", "/send", Some("t-agy"), None, Some(&body), 20).unwrap()
    });
    let (_, p1) = tb.events_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    reject_delivery_in(&tb.rt.inner, p1["deliveryId"].as_str().unwrap(), None).unwrap();
    let (s1, r1) = c1.join().unwrap();
    assert_eq!(s1, 409);
    assert_eq!(r1["status"], "rejected");
    assert_eq!(tb.rt.inner.lock().unwrap().state.round_count, 0);

    // 2. 切自动档跑满 max_rounds=1 后，第 2 次必须 429 拦截
    tb.rt.inner.lock().unwrap().state.mode = "auto".into();
    let body = serde_json::to_vec(&SendRequestBody {
        target: "Claude".into(),
        message: "第一轮".into(),
        wait: false,
        notify_on_finish: false,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();
    let (s2, _) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&body), 5).unwrap();
    assert_eq!(s2, 200);
    let (s3, r3) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&body), 5).unwrap();
    assert_eq!(s3, 429);
    assert!(r3["error"].as_str().unwrap().contains("跨栏互发上限"));

    // 3. 扩容轮次但总暂停：必须 409 拦截
    tb.rt.inner.lock().unwrap().state.max_rounds = 6;
    let _ = stop_all_in(&tb.rt.inner, "暂停");
    let (s4, r4) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&body), 5).unwrap();
    assert_eq!(s4, 409);
    assert!(r4["error"].as_str().unwrap().contains("已暂停"));
}

#[test]
fn busy_target_collision_guardrail_and_history_events() {
    let mut st = sample_state("auto", false, 6);
    st.panes[1].busy = true;
    st.panes[2].awaiting_confirm = true;
    let tb = TestBroker::start(st);

    // 1. 目标栏正忙：直接 409 拒收且不涨轮次
    let busy_body = serde_json::to_vec(&SendRequestBody {
        target: "Claude".into(),
        message: "顺便看看".into(),
        wait: false,
        notify_on_finish: false,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();
    let (s1, r1) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&busy_body), 5).unwrap();
    assert_eq!(s1, 409);
    assert!(r1["error"].as_str().unwrap().contains("正在处理上一轮"));
    assert_eq!(tb.rt.inner.lock().unwrap().state.round_count, 0);

    // 2. 目标栏正等你批准工具审批：直接 409 拒收
    let confirm_body = serde_json::to_vec(&SendRequestBody {
        target: "Codex".into(),
        message: "顺便改改".into(),
        wait: false,
        notify_on_finish: false,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();
    let (s2, r2) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&confirm_body), 5).unwrap();
    assert_eq!(s2, 409);
    assert!(r2["error"].as_str().unwrap().contains("等待用户批准"));

    // 3. 目标恢复空闲后，fire-and-forget 发出不残留 deliveries 且推送脱敏历史事件
    tb.rt.inner.lock().unwrap().state.panes[1].busy = false;
    let ok_body = serde_json::to_vec(&SendRequestBody {
        target: "Claude".into(),
        message: "分析方案，密匙 sk-ant-api03-999999999999999999999999".into(),
        wait: false,
        notify_on_finish: false,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();
    let (s3, _) = loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&ok_body), 5).unwrap();
    assert_eq!(s3, 200);
    assert!(tb.rt.inner.lock().unwrap().deliveries.is_empty());

    let mut saw_history = false;
    while let Ok((ev, val)) = tb.events_rx.recv_timeout(Duration::from_millis(300)) {
        if ev == "desk:history-entry" {
            saw_history = true;
            assert_eq!(val["status"], "dispatched");
            assert!(!val["messagePreview"].as_str().unwrap().contains("999999999999999999999999"));
        }
    }
    assert!(saw_history, "应推送 desk:history-entry 事件");
}

#[test]
fn fast_git_branch_reads_standard_and_worktree_gitdir() {
    let root = std::env::temp_dir().join(format!("mesa-desk-git-{}", uuid::Uuid::new_v4()));
    let repo = root.join("repo");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::write(repo.join(".git").join("HEAD"), "ref: refs/heads/feat/collab-desk\n").unwrap();
    let sub = repo.join("nested").join("dir");
    fs::create_dir_all(&sub).unwrap();
    assert_eq!(fast_git_branch(&sub.to_string_lossy()).as_deref(), Some("feat/collab-desk"));

    // worktree 形式的 .git 指针文件
    let wt = root.join("wt");
    let wt_git = root.join("wt-gitdir");
    fs::create_dir_all(&wt).unwrap();
    fs::create_dir_all(&wt_git).unwrap();
    fs::write(wt_git.join("HEAD"), "ref: refs/heads/desk/codex-01\n").unwrap();
    fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_git.display())).unwrap();
    assert_eq!(fast_git_branch(&wt.to_string_lossy()).as_deref(), Some("desk/codex-01"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn async_send_returns_immediately_and_emits_reply_ready_on_complete() {
    let tb = TestBroker::start(sample_state("auto", false, 20));
    let body = serde_json::to_vec(&SendRequestBody {
        target: "Claude".into(),
        message: "评估接口性能瓶颈".into(),
        wait: false,
        notify_on_finish: true,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();
    let (status, res) =
        loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&body), 5).unwrap();
    assert_eq!(status, 200);
    assert_eq!(res["ok"], true);
    assert_eq!(res["status"], "dispatched");
    assert_eq!(res["notifyOnFinish"], true);
    let delivery_id = res["deliveryId"].as_str().unwrap().to_string();

    let (ev1, p1) = tb.events_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(ev1, "desk:deliver");
    assert_eq!(p1["notifyOnFinish"], true);

    complete_delivery_in(
        &tb.rt.inner,
        &delivery_id,
        "发现两处锁竞争，密钥 sk-ant-api03-SECRET999999999999999999 不外泄".into(),
        None,
    )
    .unwrap();

    let mut saw_reply = false;
    let mut saw_history = false;
    while let Ok((ev, val)) = tb.events_rx.recv_timeout(Duration::from_millis(300)) {
        if ev == "desk:reply-ready" {
            saw_reply = true;
            assert_eq!(val["toTabId"], "t-agy");
            let items = val["items"].as_array().unwrap();
            assert_eq!(items.len(), 1);
            assert_eq!(items[0]["targetAlias"], "Claude");
            assert_eq!(items[0]["ok"], true);
            let txt = items[0]["reply"].as_str().unwrap();
            assert!(txt.contains("发现两处锁竞争"));
            assert!(!txt.contains("SECRET999999999999999999"));
        } else if ev == "desk:history-entry" {
            saw_history = true;
            assert_eq!(val["status"], "completed");
        }
    }
    assert!(saw_reply, "异步完工应推送 desk:reply-ready");
    assert!(saw_history, "异步完工应记录 desk:history-entry");
}

#[test]
fn async_batch_aggregates_parallel_deliveries_into_single_reply_ready() {
    let tb = TestBroker::start(sample_state("auto", false, 20));
    let send_one = |target: &str, msg: &str| {
        let body = serde_json::to_vec(&SendRequestBody {
            target: target.into(),
            message: msg.into(),
            wait: false,
            notify_on_finish: true,
            batch: Some("wave-1".into()),
            timeout_secs: Some(10),
        })
        .unwrap();
        let (st, res) =
            loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&body), 5)
                .unwrap();
        assert_eq!(st, 200);
        res["deliveryId"].as_str().unwrap().to_string()
    };
    let id1 = send_one("Claude", "只读审查架构");
    let id2 = send_one("Codex", "在分支写单测");
    // 消耗两条 desk:deliver
    let _ = tb.events_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let _ = tb.events_rx.recv_timeout(Duration::from_secs(2)).unwrap();

    // 第一个先完成：暂存进批次缓冲，暂不触发 desk:reply-ready
    complete_delivery_in(&tb.rt.inner, &id1, "Claude 审查完成".into(), None).unwrap();
    while let Ok((ev, _)) = tb.events_rx.recv_timeout(Duration::from_millis(120)) {
        assert_ne!(ev, "desk:reply-ready", "同批尚有在途任务时不应提前唤醒指挥栏");
    }

    // 第二个完成：合并两条回信一次推送 desk:reply-ready
    complete_delivery_in(&tb.rt.inner, &id2, "Codex 单测全绿".into(), None).unwrap();
    let mut ready_payload = None;
    while let Ok((ev, val)) = tb.events_rx.recv_timeout(Duration::from_millis(300)) {
        if ev == "desk:reply-ready" {
            ready_payload = Some(val);
        }
    }
    let val = ready_payload.expect("批次全完后应合并推送一次 desk:reply-ready");
    assert_eq!(val["batch"], "wave-1");
    let items = val["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["targetAlias"], "Claude");
    assert_eq!(items[1]["targetAlias"], "Codex");
}

#[test]
fn async_reject_notifies_commander_via_reply_ready() {
    let tb = TestBroker::start(sample_state("confirm", false, 20));
    let body = serde_json::to_vec(&SendRequestBody {
        target: "Claude".into(),
        message: "先审这个".into(),
        wait: false,
        notify_on_finish: true,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();
    let (st, res) =
        loopback_http_json(tb.rt.port, &tb.rt.token, "POST", "/send", Some("t-agy"), None, Some(&body), 5).unwrap();
    assert_eq!(st, 200);
    assert_eq!(res["status"], "pending_approval");
    let delivery_id = res["deliveryId"].as_str().unwrap().to_string();
    let _ = tb.events_rx.recv_timeout(Duration::from_secs(2)).unwrap();

    reject_delivery_in(&tb.rt.inner, &delivery_id, Some("先别问 Claude".into())).unwrap();
    let mut saw_rejected_reply = false;
    while let Ok((ev, val)) = tb.events_rx.recv_timeout(Duration::from_millis(300)) {
        if ev == "desk:reply-ready" {
            saw_rejected_reply = true;
            assert_eq!(val["items"][0]["status"], "rejected");
            assert_eq!(val["items"][0]["ok"], false);
            assert!(val["items"][0]["error"].as_str().unwrap().contains("先别问 Claude"));
        }
    }
    assert!(saw_rejected_reply, "异步派发被拒绝也应回信通知指挥栏");
}

#[test]
fn parse_git_numstat_sums_text_and_ignores_binary_dashes() {
    let sample = "12\t3\tsrc/a.ts\n-\t-\tassets/logo.png\n5\t8\tsrc/b.rs\n";
    let st = support::parse_git_numstat(sample);
    assert_eq!(st, DeskPaneGitStat { add: 17, del: 11 });
}

#[test]
fn sync_state_cleans_orphaned_deliveries_when_pane_leaves_or_desk_changes() {
    let tb = TestBroker::start(sample_state("auto", false, 20));
    let body = serde_json::to_vec(&SendRequestBody {
        target: "Claude".into(),
        message: "帮我查一下日志".into(),
        wait: false,
        notify_on_finish: true,
        batch: None,
        timeout_secs: Some(10),
    })
    .unwrap();
    let (st, _) = loopback_http_json(
        tb.rt.port,
        &tb.rt.token,
        "POST",
        "/send",
        Some("t-agy"),
        None,
        Some(&body),
        5,
    )
    .unwrap();
    assert_eq!(st, 200);
    let _ = tb.events_rx.recv_timeout(Duration::from_secs(2)).unwrap();

    // Claude 栏离桌（仅剩 Agy 与 Codex）：旧指令必须立即按出错清掉并回信给指挥栏，不再永久堵死
    let mut reduced = sample_state("auto", false, 20);
    reduced.panes.retain(|p| p.tab_id != "t-claude");
    sync_state_in(&tb.rt.inner, reduced);

    let mut saw_error_reply = false;
    while let Ok((ev, val)) = tb.events_rx.recv_timeout(Duration::from_millis(300)) {
        if ev == "desk:reply-ready" {
            saw_error_reply = true;
            assert_eq!(val["items"][0]["ok"], false);
            assert_eq!(val["items"][0]["status"], "error");
            assert!(val["items"][0]["error"].as_str().unwrap().contains("离开协作桌"));
        }
    }
    assert!(saw_error_reply, "目标栏离桌后应通知指挥栏旧指令已取消");

    // 同 deskId 再次挂回 t-claude 后，可以立即重新派发不再报 409 已有待处理指令
    let restored = sample_state("auto", false, 20);
    sync_state_in(&tb.rt.inner, restored);
    let (st2, _) = loopback_http_json(
        tb.rt.port,
        &tb.rt.token,
        "POST",
        "/send",
        Some("t-agy"),
        None,
        Some(&body),
        5,
    )
    .unwrap();
    assert_eq!(st2, 200, "清掉孤儿指令后重新派发不应被 409 拦截");

    // 换新 deskId 重开桌：全部旧指令同样被清掉
    let mut new_desk = sample_state("auto", false, 20);
    new_desk.desk_id = "desk-new-2".into();
    sync_state_in(&tb.rt.inner, new_desk);
    assert!(
        tb.rt.inner.lock().unwrap().deliveries.is_empty(),
        "重开桌生成新 deskId 时必须清空旧桌待处理指令"
    );
}

#[test]
fn wait_timeout_converts_delivery_to_async_auto_reply_instead_of_dropping() {
    let tb = TestBroker::start(sample_state("auto", false, 20));
    let port = tb.rt.port;
    let tok = tb.rt.token.clone();
    // 最小等待超时下限为 5 秒
    let body = serde_json::to_vec(&SendRequestBody {
        target: "Claude".into(),
        message: "长耗时深度分析".into(),
        wait: true,
        notify_on_finish: false,
        batch: None,
        timeout_secs: Some(5),
    })
    .unwrap();
    let (st, res) = loopback_http_json(port, &tok, "POST", "/send", Some("t-agy"), None, Some(&body), 12).unwrap();
    assert_eq!(st, 504);
    assert_eq!(res["status"], "timeout");
    assert_eq!(res["autoNotifyFallback"], true);

    let (ev, payload) = tb.events_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(ev, "desk:deliver");
    let delivery_id = payload["deliveryId"].as_str().unwrap().to_string();

    // 模拟对方在超时后完成，结果必须仍经 desk:reply-ready 自动送回指挥栏
    complete_delivery_in(&tb.rt.inner, &delivery_id, "晚到的完整分析结论".into(), None).unwrap();
    let mut saw_late_reply = false;
    while let Ok((e, v)) = tb.events_rx.recv_timeout(Duration::from_millis(300)) {
        if e == "desk:reply-ready" {
            saw_late_reply = true;
            assert_eq!(v["toTabId"], "t-agy");
            assert_eq!(v["items"][0]["ok"], true);
            assert_eq!(v["items"][0]["reply"], "晚到的完整分析结论");
        }
    }
    assert!(saw_late_reply, "--wait 超时后对方晚到完工也应通过 desk:reply-ready 自动送回");
}

#[test]
fn git_changes_summary_since_excludes_preexisting_and_captures_staged_and_committed() {
    let dir = std::env::temp_dir().join(format!(
        "mesa-desk-git-delta-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    let run_git = |args: &[&str]| {
        let out = crate::process::background_command("git")
            .current_dir(&dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&["init", "-q"]);
    run_git(&["config", "user.email", "test@mesa.local"]);
    run_git(&["config", "user.name", "Mesa Test"]);
    fs::write(dir.join("base.txt"), "hello\n").unwrap();
    run_git(&["add", "base.txt"]);
    run_git(&["commit", "-q", "-m", "initial"]);

    // 派发前工作区里已有一个用户自己的脏文件
    fs::write(dir.join("preexisting.txt"), "user dirty work\n").unwrap();
    let cwd = dir.to_string_lossy().into_owned();
    let base = support::capture_git_baseline(&cwd).expect("应能采集到 Git 基线");

    // 1. 什么都没动时，摘要必须为空（绝不把 preexisting.txt 算到本轮头上）
    assert_eq!(support::git_changes_summary_since(&cwd, Some(&base)), "");

    // 2. 本轮新增并暂存一个文件 staged.txt：必须报出且仍不包含 preexisting.txt
    fs::write(dir.join("staged.txt"), "new feature\nline 2\n").unwrap();
    run_git(&["add", "staged.txt"]);
    let s1 = support::git_changes_summary_since(&cwd, Some(&base));
    assert!(s1.contains("staged.txt"), "应包含已暂存文件：{s1}");
    assert!(!s1.contains("preexisting.txt"), "不应把派发前原有脏文件算入本轮：{s1}");

    // 3. 本轮自己把 staged.txt 提交掉（工作树除 preexisting 外全干净）：仍应报出新增提交与 diff stat
    run_git(&["commit", "-q", "-m", "feat: add staged file"]);
    let s2 = support::git_changes_summary_since(&cwd, Some(&base));
    assert!(s2.contains("新增提交"), "应汇报本轮新增提交：{s2}");
    assert!(s2.contains("feat: add staged file"), "应包含提交标题：{s2}");
    assert!(s2.contains("staged.txt"), "应包含提交改动统计：{s2}");
    assert!(!s2.contains("preexisting.txt"), "提交后仍不应混入派发前原有脏文件：{s2}");

    let _ = fs::remove_dir_all(&dir);
}
