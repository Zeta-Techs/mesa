//! 端到端：真 CLI + 假网关（scripts/e2e-model-routing/gateway.py），跑 Mesa 自己的 prepare / 旁路读取 / 回复，
//! 看快照里会话、回合、审批是否都对得上。临时 HOME（Windows 另设 USERPROFILE / CODEX_HOME）+ 测试配置根，
//! 不碰真实会话目录与 Mesa 配置。三平台同一份（2026-10-20 Windows 补齐：起 CLI 走 process::pty_command 认 .cmd shim、
//! 收尾按进程树杀）。先起假网关并生成计划（见 scripts/e2e-model-routing/README.md「聊天层结构化旁路」），再：
//! `MESA_E2E_REAL_CLI=1 E2E_PLANS=/tmp/e2e-plans.json E2E_AGENT=qwen cargo test --lib e2e_channel -- --ignored --nocapture`

use super::*;
use portable_pty::{native_pty_system, PtySize};

const COPY: &[&str] = &[
    ".claude/settings.json", ".claude.json", ".codex/config.toml", ".grok/config.toml",
    ".qwen/settings.json", ".kimi-code/config.toml", ".config/opencode/opencode.json",
    ".gemini/settings.json", ".gemini/antigravity-cli/settings.json",
    ".codebuddy/settings.json",
];

struct Run {
    done: bool,
    last: ChannelSnapshot,
    statuses: Vec<String>,
    approval: Option<ApprovalDto>,
    answered: Option<String>,
    cleared: Option<(Option<String>, Option<String>, Option<String>)>,
    /// E2E_ARG_PROMPT：启动参数里的首条消息是否原样进了会话
    arg_prompt_ok: Option<bool>,
    /// 快照里出现过的「正在跑的工具」（名字 + 参数，去重按先后）、思考摘要与最长实时思考原文
    activities: Vec<String>,
    thoughts: Vec<String>,
    thinking_live: Option<String>,
}

/// 拉起一次、发「跑命令」、按快照答审批，等这一轮走完；clear = 走完再发 /clear 看会话跟随
#[allow(clippy::too_many_arguments)]
fn run_once(
    agent: &str,
    bin: &Path,
    home: &Path,
    work: &Path,
    mut args: Vec<String>,
    env: &[(String, String)],
    env_remove: &[String],
    clear: bool,
    // 假网关见到历史里已有这条工具结果就直接回 done（接回那一轮不再跑命令）：只看回合走完
    need_probe: bool,
) -> Run {
    let cwd = work.to_string_lossy().into_owned();
    // E2E_NATIVE=1 且这家走 ACP（Kimi）：PTY 里起 stdio 桥（要先 cargo build --bin mesa_helper），聊天层直接说协议
    let native_claude = std::env::var("E2E_NATIVE").is_ok() && claude_native::supported(agent);
    let native_acp = std::env::var("E2E_NATIVE").is_ok() && (acp::supported(agent) || native_claude);
    let mut program = bin.to_path_buf();
    let (extra, prepared) = if native_claude {
        let (helper, bridge_args, env, p) = prepare_claude_native(agent, Some("e2e-tab"), &cwd, bin, &args, true, None)
            .expect("原生模式应当接上（找不到 mesa_helper 时先 cargo build --bin mesa_helper）");
        program = helper;
        args = bridge_args;
        (env, Some(p))
    } else if native_acp {
        let resume = args
            .iter()
            .position(|a| matches!(a.as_str(), "-S" | "--session" | "-r" | "--resume" | "--conversation"))
            .and_then(|i| args.get(i + 1).cloned());
        let (helper, bridge_args, env, p) =
            prepare_native(agent, Some("e2e-tab"), &cwd, bin, &args, resume.as_deref(), None, None, true)
                .expect("原生模式应当接上（找不到 mesa_helper 时先 cargo build --bin mesa_helper）");
        program = helper;
        args = bridge_args;
        (env, Some(p))
    } else {
        prepare(agent, Some("e2e-tab"), &cwd, bin, &mut args, env, env_remove)
    };
    let prepared = prepared.expect("这家应当接上旁路");
    // E2E_ARG_PROMPT=1：首条消息照 Mesa 快速开聊的做法放进启动参数（位置参数，必须最后），
    // 带换行、引号、|、%变量%、^——Windows 经 .cmd 包装时这些会被 cmd 拆坏
    let arg_prompt = (std::env::var("E2E_ARG_PROMPT").is_ok()
        && matches!(agent, "claude-code" | "codebuddy"))
    .then(|| "TRIGGER_TOOL 跑一下\n第二行 \"a|b\" 100%PATH% x^2".to_string());
    if let Some(p) = &arg_prompt {
        args.push(p.clone());
    }
    println!("{agent}: 旁路 {}，参数 {:?}", prepared.kind, args);
    let pair = native_pty_system()
        .openpty(PtySize { rows: 40, cols: 120, pixel_width: 0, pixel_height: 0 })
        .unwrap();
    let mut cmd = crate::process::pty_command(&program, &args);
    cmd.cwd(work);
    for (k, _) in std::env::vars() {
        if k.starts_with("CLAUDE_CODE_") || k.starts_with("ANTHROPIC_") || k == "CLAUDECODE"
            || k.to_lowercase().ends_with("_proxy")
        {
            cmd.env_remove(k);
        }
    }
    for k in env_remove {
        cmd.env_remove(k);
    }
    cmd.env("HOME", home);
    cmd.env("NO_PROXY", "127.0.0.1");
    cmd.env("TERM", "xterm-256color");
    cmd.env("GEMINI_CLI_TRUST_WORKSPACE", "true");
    for (k, v) in env.iter().chain(extra.iter()) {
        cmd.env(k, v);
    }
    let mut child = pair.slave.spawn_command(cmd).unwrap();
    #[cfg(windows)]
    let child_pid = child.process_id();
    let mut reader = pair.master.try_clone_reader().unwrap();
    let writer = Arc::new(Mutex::new(pair.master.take_writer().unwrap()));
    let screen = Arc::new(Mutex::new(String::new()));
    let last_out = Arc::new(Mutex::new(Instant::now()));
    // E2E_RAW=<文件>：终端原始输出按时间逐块记下（{"t":毫秒,"d":原文}，审批答完之后另记一行 {"t","mark"}），
    // 用终端模拟器回放就能看到「聊天层答过以后终端里还挂着什么」
    let raw_log: Option<Arc<Mutex<std::fs::File>>> = std::env::var("E2E_RAW")
        .ok()
        .and_then(|p| std::fs::File::create(p).ok())
        .map(|f| Arc::new(Mutex::new(f)));
    let t0 = Instant::now();
    // 程序状态旁路（OSC 7501）：照 pty.rs 读线程答探询、把报告交给旁路
    let program_status = prepared.program_status();
    {
        let (screen, writer, raw_log, last_out) = (screen.clone(), writer.clone(), raw_log.clone(), last_out.clone());
        std::thread::spawn(move || {
            let mut queries = crate::term_query::QueryScanner::new(program_status == Some(StatusSource::Osc7501));
            let mut reports = program_status.map(crate::title_status::StatusScanner::new);
            let (modes, mut mode_scan) = (crate::pty_encode::InputModes::default(), crate::pty_encode::ModeScanner::default());
            let mut buf = [0u8; 8192];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                mode_scan.feed(&modes, &buf[..n], cfg!(windows));
                *last_out.lock().unwrap() = Instant::now();
                let chunk = String::from_utf8_lossy(&buf[..n]).into_owned();
                if let Some(f) = &raw_log {
                    let line = json!({ "t": t0.elapsed().as_millis() as u64, "d": chunk }).to_string();
                    let _ = writeln!(f.lock().unwrap(), "{line}");
                }
                if let Some(reports) = reports.as_mut() {
                    for r in reports.feed(&buf[..n]) {
                        println!("  [状态] {:?} {:?} {:?}", r.state, r.kind, r.msg);
                        program_status_report("e2e-pty", &r);
                    }
                }
                // 终端查询照 Mesa 的口径应答（src/terminal-protocols.ts 的子集；程序状态探询走 term_query）
                let mut w = writer.lock().unwrap();
                if program_status.is_some() {
                    for reply in queries.feed(&buf[..n]) {
                        if reply.starts_with(b"\x1b]7501") {
                            for piece in crate::pty_encode::query_reply_pieces(&reply, modes.win32_input()) {
                                let _ = w.write_all(&piece);
                                std::thread::sleep(Duration::from_millis(2));
                            }
                        }
                    }
                }
                if chunk.contains("\x1b[c") || chunk.contains("\x1b[0c") {
                    let _ = w.write_all(b"\x1b[?1;2c");
                }
                if chunk.contains("\x1b[6n") {
                    let _ = w.write_all(b"\x1b[1;1R");
                }
                for q in ["\x1b]10;?", "\x1b]11;?"] {
                    if chunk.contains(q) {
                        let _ = w.write_all(format!("{}rgb:2828/2c2c/3434\x1b\\", &q[..5]).as_bytes());
                    }
                }
                drop(w);
                let mut s = screen.lock().unwrap();
                s.push_str(&chunk);
                let len = s.len();
                if len > 200_000 {
                    let cut = (len - 100_000..len).find(|i| s.is_char_boundary(*i)).unwrap();
                    s.drain(..cut);
                }
            }
        });
    }
    let snaps: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::default();
    // Windows 上 crate::dirs::home_dir 只认 MESA_SANDBOX_HOME，不认 HOME / USERPROFILE：
    // 在子进程起完后再切换，避免影响前面的 resolve_binary / cli_version，并让 acp / claude_native 的 find_transcript 命中临时 HOME
    #[cfg(windows)]
    struct SandboxGuard(Option<std::ffi::OsString>);
    #[cfg(windows)]
    impl Drop for SandboxGuard {
        fn drop(&mut self) {
            match &self.0 {
                Some(v) => std::env::set_var("MESA_SANDBOX_HOME", v),
                None => std::env::remove_var("MESA_SANDBOX_HOME"),
            }
        }
    }
    #[cfg(windows)]
    let _sandbox = {
        let prev = std::env::var_os("MESA_SANDBOX_HOME");
        std::env::set_var("MESA_SANDBOX_HOME", home);
        SandboxGuard(prev)
    };
    {
        let snaps = snaps.clone();
        start_with_sink("e2e-pty", prepared, Arc::new(move |_tab, s| {
            if let Some(s) = s {
                snaps.lock().unwrap().push(s);
            }
        }));
    }
    let send = |bytes: &[u8]| {
        let mut w = writer.lock().unwrap();
        let _ = w.write_all(bytes);
        let _ = w.flush();
    };
    // 等 CLI 画完再动手：至少 min，之后要有输出且安静 1.5 秒，最多 max。固定等 9 秒在 CI 的慢机器上会把字打进
    // 还没准备好的输入框（2026-10-25：Windows Codex、macOS Grok 同版本时过时不过）；一直在转圈的家到 max 照旧往下走
    let settle = |min: u64, max: u64| {
        let t = Instant::now();
        std::thread::sleep(Duration::from_secs(min));
        while t.elapsed() < Duration::from_secs(max) {
            let quiet = last_out.lock().unwrap().elapsed() >= Duration::from_millis(1500);
            if quiet && !screen.lock().unwrap().is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    };
    settle(9, 45);
    for _ in 0..4 {
        let text = screen.lock().unwrap().clone();
        if text.contains("Make auto mode") {
            send(b"\x1b");
        } else if text.contains("Yes, I accept") {
            send(b"\x1b[B");
            std::thread::sleep(Duration::from_millis(300));
            send(b"\r");
        } else if text.contains("Trust this folder") || text.contains("Trust this project") || text.contains("Do you trust") || text.contains("Trust folder only") {
            send(b"\r");
        } else {
            break;
        }
        screen.lock().unwrap().clear();
        settle(2, 20);
    }
    // E2E_DELETE_SETTINGS=1：模拟网关连接的 --settings 覆盖文件被 60 秒清理删掉，看 hooks 还到不到
    if std::env::var("E2E_DELETE_SETTINGS").is_ok() {
        if let Some(i) = args.iter().position(|a| a == "--settings") {
            let p = Path::new(&args[i + 1]);
            if p.is_file() {
                println!("{agent}: 删掉 --settings 文件 {}", p.display());
                let _ = std::fs::remove_file(p);
            }
        }
    }
    let probe = work.join("mesa_probe.txt");
    let _ = std::fs::remove_file(&probe);
    // E2E_BEFORE="/model e2e-default --reasoning high"：发话前先打几条斜杠命令（| 分隔），核对会话内切换后请求带的模型 / 思考档
    for cmd in std::env::var("E2E_BEFORE").unwrap_or_default().split('|').filter(|c| !c.trim().is_empty()) {
        send(cmd.as_bytes());
        std::thread::sleep(Duration::from_millis(400));
        send(b"\r");
        std::thread::sleep(Duration::from_millis(1500));
    }
    let default_prompt = if agent == "codex" {
        "TRIGGER_TOOL TRIGGER_ESC 跑一下"
    } else {
        "TRIGGER_TOOL 跑一下"
    };
    let prompt_text = std::env::var("E2E_PROMPT").unwrap_or_else(|_| default_prompt.to_string());
    let deny_approval = std::env::var("E2E_DENY").is_ok();
    // 只有发的是 TRIGGER_TOOL 且未刻意拒批时，才要求探针文件落盘（TRIGGER_ASK / TRIGGER_PLAN / 纯思考流不建探针文件）
    let need_probe = need_probe && !deny_approval && (arg_prompt.is_some() || prompt_text.contains("TRIGGER_TOOL"));
    // E2E_NATIVE=1（Codex，docs/design-chat-native-mode.md）：这句经通道发（turn/start）、停止经通道停（turn/interrupt），
    // 一个键都不往终端里敲；终端里的远程 TUI 照样画这一轮
    let native = std::env::var("E2E_NATIVE").is_ok() && (matches!(agent, "codex" | "qwen" | "opencode") || native_acp);
    // 认出对话之前（OpenCode 第一句才建会话）经通道发不了：照前端口径退回打字
    let mut native_sent = false;
    if native && arg_prompt.is_none() {
        let prompt = prompt_text.clone();
        let wait = Instant::now();
        // Claude 原生模式的会话 id 在第一句之后才报：连上就能发
        let ready = |s: ChannelSnapshot| s.session_id.is_some() || (s.kind == "claude-native" && s.connection == Some("connected"));
        while !chat_channel_snapshot("e2e-tab".into()).is_some_and(ready)
            && wait.elapsed() < Duration::from_secs(20)
        {
            std::thread::sleep(Duration::from_millis(200));
        }
        match send_impl("e2e-tab", &prompt) {
            Ok(()) => {
                native_sent = true;
                println!("{agent}: 经通道发出（{} 毫秒认出线程）", wait.elapsed().as_millis());
            }
            Err(e) if native_acp || agent == "codex" => panic!("经通道发起这一轮：{e}"),
            Err(e) => println!("{agent}: 还不能经通道发（{e}），这句照旧打进终端"),
        }
    }
    if !native_sent && arg_prompt.is_none() {
        // E2E_PROMPT：换触发词（如 Codex 去掉 TRIGGER_ESC = 沙箱里直接跑、不走审批）
        let prompt = prompt_text.clone();
        // 输入框画出来了也可能还没接字（2026-10-25/26 Windows Codex 经 --remote 起，屏上停在空输入框、字被吞）：
        // 打完看回显里有没有触发词，4 秒没出现就隔一会再打，最多三次
        let marker = prompt.split_whitespace().next().unwrap_or("").to_string();
        for attempt in 0..3 {
            screen.lock().unwrap().clear();
            send(prompt.as_bytes());
            let typed_at = Instant::now();
            let echoed = loop {
                let shown = crate::updater::strip_ansi_keep_cr(&screen.lock().unwrap());
                if marker.is_empty() || shown.contains(&marker) {
                    break true;
                }
                if typed_at.elapsed() >= Duration::from_secs(4) {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(200));
            };
            if echoed {
                break;
            }
            println!("{agent}: 第 {} 次打字没回显，等输入框就绪再打", attempt + 1);
            settle(2, 10);
        }
        // E2E_SUBMIT_GAP_MS：正文与回车的间隔，照聊天层发送（pty_input 的提交间隔）复现「字留在输入框」
        let gap = std::env::var("E2E_SUBMIT_GAP_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(400);
        std::thread::sleep(Duration::from_millis(gap));
        send(b"\r");
    }
    let started = Instant::now();
    let mut answered = None;
    let mut approval = None;
    let mut done = false;
    // E2E_INTERRUPT_MS：发出后过这么久按 Esc（同聊天层的停止按钮），再过 1.5 秒照前端口径收回合（chat_channel_settle_interrupted）。
    // 配 E2E_PROMPT="TRIGGER_THINK TRIGGER_SLOW 讲一段" 与假网关 E2E_THINK_FILE + E2E_THINK_DELAY：还没出字就打断，Claude 不发 Stop
    let interrupt_ms: Option<u64> = std::env::var("E2E_INTERRUPT_MS").ok().and_then(|v| v.parse().ok());
    let mut esc_at: Option<Instant> = None;
    let mut interrupt_settled = false;
    // E2E_STEER_MS（配 E2E_NATIVE）：发出后过这么久经通道再说一句（回合还在跑 → turn/steer 插进这一轮）
    let steer_ms: Option<u64> = std::env::var("E2E_STEER_MS").ok().and_then(|v| v.parse().ok());
    let mut steered = false;
    while started.elapsed() < Duration::from_secs(60) {
        std::thread::sleep(Duration::from_millis(300));
        // 又插话又停止：先插话再停（慢机器上两个时限可能同时到点）
        if let (Some(ms), None, true) = (interrupt_ms, esc_at, steer_ms.is_none() || steered) {
            if started.elapsed() >= Duration::from_millis(ms) {
                if agent == "opencode" || native {
                    let snap = chat_channel_snapshot("e2e-tab".into()).unwrap_or_default();
                    if let (Some(sid), Some(turn)) = (&snap.session_id, &snap.turn) {
                        if is_open(&snap.turn) {
                            assert!(tauri::async_runtime::block_on(interrupt_impl("e2e-tab", sid, turn.seq + 1)).is_err(), "过期回合不能停止当前任务");
                            tauri::async_runtime::block_on(interrupt_impl("e2e-tab", sid, turn.seq)).expect("官方停止接口");
                            esc_at = Some(Instant::now());
                            interrupt_settled = true;
                            println!("{agent}: 官方接口已确认停止");
                        }
                    }
                } else {
                    send(b"\x1b");
                    esc_at = Some(Instant::now());
                    println!("{agent}: 按了 Esc");
                }
            }
        }
        if let (Some(ms), false, true) = (steer_ms, steered, native) {
            let open = chat_channel_snapshot("e2e-tab".into()).is_some_and(|s| is_open(&s.turn));
            if open && started.elapsed() >= Duration::from_millis(ms) {
                let r = send_impl("e2e-tab", "STEER_MARK 补一句");
                println!("{agent}: 回合中经通道插话 → {r:?}");
                steered = true;
            }
        }
        if let Some(at) = esc_at.filter(|_| !interrupt_settled) {
            if at.elapsed() >= Duration::from_millis(1500) {
                let before = snaps.lock().unwrap().last().cloned().unwrap_or_default();
                let status = before.turn.as_ref().map(|t| t.status).unwrap_or_default();
                let r = chat_channel_settle_interrupted("e2e-tab".into());
                println!("{agent}: Esc 1.5 秒后回合状态 {status}，chat_channel_settle_interrupted → {r}");
                interrupt_settled = true;
            }
        }
        let last = snaps.lock().unwrap().last().cloned();
        let Some(last) = last else { continue };
        if let (Some(a), None) = (&last.approval, &answered) {
            approval = Some(a.clone());
            if a.replyable {
                // E2E_REPLY_DELAY_MS：像人一样看一会儿卡片再点（终端菜单此时已画出）
                if let Some(ms) = std::env::var("E2E_REPLY_DELAY_MS").ok().and_then(|v| v.parse().ok()) {
                    std::thread::sleep(Duration::from_millis(ms));
                }
                let id = a.request_id.clone().unwrap();
                // 原生模式 Claude 的提问表单：每题选第二项（假网关的颜色题即「绿」）
                let answers = a.questions.as_ref().and_then(Value::as_array).map(|qs| {
                    let mut m = serde_json::Map::new();
                    for q in qs {
                        if let (Some(t), Some(o)) = (
                            q.get("question").and_then(Value::as_str),
                            q.pointer("/options/1/label").and_then(Value::as_str),
                        ) {
                            m.insert(t.to_string(), json!(o));
                        }
                    }
                    Value::Object(m)
                });
                let decision = if deny_approval { "deny" } else { "allow" };
                let r = tauri::async_runtime::block_on(reply_impl("e2e-tab", &id, decision, answers.as_ref(), None));
                answered = Some(format!("聊天层回复({decision})（{r:?}）"));
                if let Some(f) = &raw_log {
                    let line = json!({ "t": t0.elapsed().as_millis() as u64, "mark": "answered" }).to_string();
                    let _ = writeln!(f.lock().unwrap(), "{line}");
                }
            } else if started.elapsed() > Duration::from_secs(3) {
                // E2E_ANSWER=esc：不答，在终端按 Esc 取消（Claude 提问表单 / 审批菜单被拒时不发 Stop，看会话文件收尾能不能收掉回合）
                if std::env::var("E2E_ANSWER").as_deref() == Ok("esc") {
                    send(b"\x1b");
                    answered = Some("终端菜单 Esc".into());
                } else {
                    send(b"\r");
                    answered = Some("终端菜单回车".into());
                }
            }
        }
        // 同前端读会话文件时顺带问的那一下（chat_channel_settle_from_transcript）
        if answered.as_deref() == Some("终端菜单 Esc") && settle_from_transcript("e2e-tab", None) {
            println!("{agent}: 会话文件收尾收掉了回合");
        }
        let ran = last.turn.as_ref().is_some_and(|t| t.status == "completed" || t.status == "cancelled");
        // 新进程的状态机从第 0 轮起算：走完一轮就是发的这句（回放的旧轮不算回合）
        // 按 Esc 不答的那一轮不会跑命令，没有探针文件
        let esc = answered.as_deref() == Some("终端菜单 Esc") || interrupt_settled;
        if ran && (!need_probe || esc || probe.exists()) {
            done = true;
            break;
        }
    }
    if native {
        let shown = crate::updater::strip_ansi_keep_cr(&screen.lock().unwrap());
        println!("{agent}: 终端画出了通道发的这一轮：{}", shown.contains("TRIGGER"));
    }
    let mut cleared = None;
    if done && clear {
        let before = snaps.lock().unwrap().last().cloned().unwrap_or_default();
        send(b"/clear");
        std::thread::sleep(Duration::from_millis(400));
        send(b"\r");
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(15) {
            std::thread::sleep(Duration::from_millis(300));
            let last = snaps.lock().unwrap().last().cloned().unwrap_or_default();
            if last.session_seq > before.session_seq {
                cleared = Some((before.transcript_path.clone(), last.transcript_path.clone(), last.session_source.clone()));
                break;
            }
        }
    }
    std::thread::sleep(Duration::from_millis(500));
    let all = snaps.lock().unwrap().clone();
    // 旁路报会话的先后（分叉核对：新会话认出来之前有没有先报原会话、换会话来源是什么）
    let mut sessions_seen: Vec<(Option<String>, Option<String>, u32)> = Vec::new();
    for s in &all {
        let k = (s.session_id.clone(), s.session_source.clone(), s.session_seq);
        if sessions_seen.last() != Some(&k) {
            sessions_seen.push(k);
        }
    }
    println!("{agent}: 旁路报的会话先后 {sessions_seen:?}");
    let mut connections: Vec<&'static str> = all.iter().filter_map(|s| s.connection).collect();
    connections.dedup();
    println!("{agent}: 通道连接先后 {connections:?}");
    let mut statuses: Vec<String> = Vec::new();
    for s in &all {
        let x = s.turn.as_ref().map(|t| t.status.to_string()).unwrap_or("-".into());
        if statuses.last() != Some(&x) {
            statuses.push(x);
        }
    }
    if !done {
        let text = screen.lock().unwrap().clone();
        let tail: String = text.chars().rev().take(1500).collect::<Vec<_>>().into_iter().rev().collect();
        println!("{agent}: 屏幕尾部\n{}", tail.replace('\x1b', "␛"));
    }
    // 会话文件里的旁证：首条消息是否原样到达（E2E_ARG_PROMPT）、Claude 记下的 hook 耗时与整轮用时
    let mut arg_prompt_ok = None;
    let transcript = all
        .iter()
        .find_map(|s| s.transcript_path.clone())
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    for line in transcript.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v.get("subtype").and_then(|x| x.as_str()) {
            Some("stop_hook_summary") => println!("{agent}: Stop hook {}", v["hookInfos"]),
            Some("turn_duration") => println!("{agent}: 整轮用时 {} ms", v["durationMs"]),
            _ => {}
        }
        if let (Some(p), None) = (&arg_prompt, arg_prompt_ok) {
            if v.get("type").and_then(|x| x.as_str()) == Some("user")
                || v.get("role").and_then(|x| x.as_str()) == Some("user")
            {
                // Claude 是字符串，CodeBuddy 是文本块数组
                let content = v.pointer("/message/content").or_else(|| v.get("content"));
                let text = match content {
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(Value::Array(a)) => Some(
                        a.iter()
                            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                            .collect::<Vec<_>>()
                            .join(""),
                    ),
                    _ => None,
                };
                if let Some(text) = text.filter(|t| t.contains("TRIGGER_TOOL")) {
                    arg_prompt_ok = Some(text.contains(p.as_str()));
                    if !text.contains(p.as_str()) {
                        println!("{agent}: 首条消息到达时变成了 {text:?}");
                    }
                }
            }
        }
    }
    close_for_pty("e2e-pty");
    // Windows 上 PTY 子进程常是 cmd / node 包装，只杀顶层会把真 CLI 留下
    #[cfg(windows)]
    if let Some(pid) = child_pid {
        crate::pty::kill_process_tree(pid);
    }
    let _ = child.kill();
    let _ = child.wait();
    let mut activities: Vec<String> = Vec::new();
    let mut thoughts: Vec<String> = Vec::new();
    for s in &all {
        if let Some(a) = &s.activity {
            let line = format!("{} {}", a.name, a.input);
            if !activities.contains(&line) {
                activities.push(line);
            }
        }
        if let Some(t) = s.thinking.as_ref().filter(|t| !t.is_empty()) {
            if !thoughts.contains(t) {
                thoughts.push(t.clone());
            }
        }
    }
    // 原生模式的思考原文（聊天层照终端模式的思考框显示）：取最长的那一截
    let thinking_live = all.iter().filter_map(|s| s.thinking_live.clone()).max_by_key(|t| t.len());
    if let Some(live) = &thinking_live {
        println!("{agent}: 思考原文 {live:?}");
    }
    Run {
        done,
        last: all.last().cloned().unwrap_or_default(),
        statuses,
        approval,
        answered,
        cleared,
        arg_prompt_ok,
        activities,
        thoughts,
        thinking_live,
    }
}

fn report(agent: &str, label: &str, r: &Run) {
    println!("{agent}{label}: 会话 {:?} 文件 {:?}", r.last.session_id, r.last.transcript_path);
    println!("{agent}{label}: 回合状态变化 {:?}", r.statuses);
    println!("{agent}{label}: 审批 {:?}", r.approval.as_ref().map(|a| (a.kind, a.command.clone(), a.replyable)));
    if let Some(a) = r.approval.as_ref().filter(|a| a.plan.is_some() || a.questions.is_some()) {
        println!("{agent}{label}: 审批卡带方案 {} 字、带提问 {}", a.plan.as_deref().map_or(0, |p| p.chars().count()), a.questions.is_some());
    }
    if let Some(plan) = r.approval.as_ref().and_then(|a| a.plan.as_ref()) {
        println!("{agent}{label}: 审批带方案 {plan:?}");
    }
    println!("{agent}{label}: 答法 {:?}；实时文字 {:?}", r.answered, r.last.live_text);
    if r.cleared.is_some() {
        println!("{agent}{label}: /clear 之后 {:?}", r.cleared);
    }
    if r.arg_prompt_ok.is_some() {
        println!("{agent}{label}: 启动参数里的首条消息原样到达 {:?}", r.arg_prompt_ok);
    }
    println!("{agent}{label}: 正在跑的工具 {:?}", r.activities);
    println!("{agent}{label}: 思考摘要 {:?}", r.thoughts);
}

/// 旁路没报会话文件时，在临时 HOME 里找这段对话：OpenCode 是库路径 + `#` + 会话 id，agy 在 brain/<id>/.system_generated/logs/，其余按 `<会话 id>.jsonl`
fn temp_home_transcript(agent: &str, home: &Path, session_id: Option<&str>) -> Option<String> {
    if agent == "agy" {
        let brain = home.join(".gemini").join("antigravity-cli").join("brain");
        let pick_logs = |dir: &Path| -> Option<PathBuf> {
            let logs = dir.join(".system_generated").join("logs");
            let full = logs.join("transcript_full.jsonl");
            if full.is_file() {
                return Some(full);
            }
            let compact = logs.join("transcript.jsonl");
            compact.is_file().then_some(compact)
        };
        if let Some(sid) = session_id {
            if let Some(p) = pick_logs(&brain.join(sid)) {
                return Some(p.to_string_lossy().into_owned());
            }
        }
        let entries = std::fs::read_dir(&brain).ok()?;
        return entries
            .flatten()
            .filter_map(|e| pick_logs(&e.path()))
            .max_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok())
            .map(|p| p.to_string_lossy().into_owned());
    }
    let sid = session_id?;
    let mut stack = vec![(home.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                if depth < 8 {
                    stack.push((p, depth + 1));
                }
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if agent == "opencode" && name == "opencode.db" {
                return Some(format!("{}#{sid}", p.display()));
            }
            if agent != "opencode" && name == format!("{sid}.jsonl") {
                return Some(p.to_string_lossy().into_owned());
            }
        }
    }
    None
}

/// 程序状态旁路的三家（Grok / Kimi / agy）在 Windows 上金丝雀只抓屏：抓屏留下的临时 HOME 里
/// 只有这一段对话，按 Mesa 的会话根目录布局取这家最新的会话本体（不认会话 id）
fn kept_home_transcript(agent: &str, home: &Path) -> Option<String> {
    fn newest(dir: &Path, depth: usize, want: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
        let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
        let mut stack = vec![(dir.to_path_buf(), 0)];
        while let Some((d, n)) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&d) else { continue };
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    if n < depth {
                        stack.push((p, n + 1));
                    }
                } else if want(&p) {
                    let Ok(t) = std::fs::metadata(&p).and_then(|m| m.modified()) else { continue };
                    if best.as_ref().map_or(true, |(bt, _)| t > *bt) {
                        best = Some((t, p));
                    }
                }
            }
        }
        best.map(|(_, p)| p)
    }
    let roots = crate::sessions::SessionRoots::at(home);
    let named = |name: &'static str| move |p: &Path| p.file_name().is_some_and(|n| n == name);
    let found = match agent {
        "agy" => return temp_home_transcript(agent, home, None),
        // sessions/<encoded-cwd>/<session-id>/updates.jsonl
        "grok" => newest(&roots.grok.join("sessions"), 3, &named("updates.jsonl")),
        // 新版 kimi-code：sessions/…/<sessionDir>/agents/main/wire.jsonl（agents/agent-* 是子 agent）
        "kimi" => newest(&roots.kimi_code.join("sessions"), 6, &|p: &Path| {
            p.file_name().is_some_and(|n| n == "wire.jsonl")
                && p.parent().and_then(|d| d.file_name()).is_some_and(|n| n == "main")
        }),
        _ => None,
    };
    found.map(|p| p.to_string_lossy().into_owned())
}

#[test]
fn kept_home_transcript_finds_grok_kimi_main_and_skips_subagents() {
    let home = std::env::temp_dir().join(format!("ccode-kept-{}", uuid::Uuid::new_v4()));
    let grok = home.join(".grok").join("sessions").join("C%3A%5Cwork").join("s1");
    std::fs::create_dir_all(&grok).unwrap();
    std::fs::write(grok.join("updates.jsonl"), "{}\n").unwrap();
    std::fs::write(grok.join("chat_history.jsonl"), "{}\n").unwrap();
    let kimi = home.join(".kimi-code").join("sessions").join("wd_work").join("session_1").join("agents");
    std::fs::create_dir_all(kimi.join("main")).unwrap();
    std::fs::create_dir_all(kimi.join("agent-x")).unwrap();
    std::fs::write(kimi.join("main").join("wire.jsonl"), "{}\n").unwrap();
    std::fs::write(kimi.join("agent-x").join("wire.jsonl"), "{}\n").unwrap();
    let g = kept_home_transcript("grok", &home).unwrap();
    assert!(g.ends_with("updates.jsonl"), "{g}");
    let k = kept_home_transcript("kimi", &home).unwrap();
    assert!(Path::new(&k).parent().unwrap().ends_with("main"), "{k}");
    assert_eq!(kept_home_transcript("gemini", &home), None);
    let _ = std::fs::remove_dir_all(&home);
}

/// E2E_PARSE_HOME=<抓屏留下的临时 HOME>、E2E_AGENT、E2E_KEEP（CLI 金丝雀，Windows 上的 Grok / Kimi / agy）：
/// 留下会话文件原件与 Mesa 解析器读出的对话，同 e2e_channel 的 E2E_KEEP 产物
#[test]
#[ignore]
fn e2e_parse_kept_home() {
    let agent = std::env::var("E2E_AGENT").expect("E2E_AGENT");
    let home = PathBuf::from(std::env::var("E2E_PARSE_HOME").expect("E2E_PARSE_HOME"));
    let keep = PathBuf::from(std::env::var("E2E_KEEP").expect("E2E_KEEP"));
    std::fs::create_dir_all(&keep).unwrap();
    let path = kept_home_transcript(&agent, &home);
    println!("{agent}: 临时 HOME 里的会话文件 {path:?}");
    if let Some(p) = &path {
        let _ = std::fs::copy(p, keep.join("transcript.jsonl"));
    }
    let parsed = path
        .as_deref()
        .map(|p| crate::sessions::conversation_impl_raw(&agent, p))
        .unwrap_or_default();
    std::fs::write(keep.join("parsed.json"), serde_json::to_string_pretty(&parsed).unwrap()).unwrap();
}

/// E2E_CLEAR=1：走完再发 /clear 看会话跟随；E2E_RESUME=1：停掉后按 Mesa 的恢复参数接回这段对话再跑一轮
#[test]
#[ignore]
fn e2e_channel() {
    let plans: Value = serde_json::from_str(
        &std::fs::read_to_string(std::env::var("E2E_PLANS").expect("E2E_PLANS")).unwrap(),
    )
    .unwrap();
    let agent = std::env::var("E2E_AGENT").expect("E2E_AGENT");
    let plan = &plans[&agent];
    let real_home = crate::dirs::home_dir().unwrap();
    let home = std::env::temp_dir().join(format!("mesa-e2e-{}", uuid::Uuid::new_v4().simple()));
    let work = home.join("work");
    std::fs::create_dir_all(&work).unwrap();
    // E2E_CLEAN_HOME=1（CLI 金丝雀，scripts/cli-canary）：不拷本机配置——用户的 MCP / 插件 / hooks 会改工具清单，
    // 快照要在 CI 和各台机器上可比；只预置「已走完首次引导」，免得停在选主题
    let clean = std::env::var("E2E_CLEAN_HOME").is_ok();
    for rel in COPY.iter().filter(|_| !clean) {
        let src = real_home.join(rel);
        if src.is_file() {
            let dst = home.join(rel);
            std::fs::create_dir_all(dst.parent().unwrap()).unwrap();
            std::fs::copy(&src, &dst).unwrap();
        }
    }
    let cj = home.join(".claude.json");
    if clean {
        std::fs::write(&cj, json!({ "hasCompletedOnboarding": true, "projects": {} }).to_string()).unwrap();
        // Windows 下面会设 CODEX_HOME，Codex 要求它已存在
        std::fs::create_dir_all(home.join(".codex")).unwrap();
    }
    if cj.is_file() {
        let mut d: Value = serde_json::from_str(&std::fs::read_to_string(&cj).unwrap()).unwrap();
        let real = crate::paths::strip_verbatim(std::fs::canonicalize(&work).unwrap());
        for p in [work.clone(), real] {
            let s = p.to_string_lossy().into_owned();
            // Windows 上 Claude 以正斜杠路径作项目键
            for key in [s.clone(), s.replace('\\', "/")] {
                d["projects"][key.as_str()] = json!({ "hasTrustDialogAccepted": true });
            }
        }
        std::fs::write(&cj, d.to_string()).unwrap();
    }
    // 没有用户自己的设置时先选好登录方式，免得停在「用什么登录」（钥匙走环境变量，指向假网关）
    let gemini_settings = home.join(".gemini").join("settings.json");
    if agent == "gemini" && !gemini_settings.exists() {
        std::fs::create_dir_all(gemini_settings.parent().unwrap()).unwrap();
        std::fs::write(&gemini_settings, json!({ "security": { "auth": { "selectedType": "gemini-api-key" } } }).to_string()).unwrap();
    }
    if agent == "agy" {
        let agy_root = home.join(".gemini").join("antigravity-cli");
        let cache_dir = agy_root.join("cache");
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::write(
            cache_dir.join("onboarding.json"),
            json!({
                "onboardingComplete": true,
                "consumerOnboardingComplete": true,
                "enterpriseOnboardingComplete": false,
            })
            .to_string(),
        )
        .unwrap();
        let settings_path = agy_root.join("settings.json");
        let mut settings: Value = std::fs::read_to_string(&settings_path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&crate::mcp::strip_jsonc(&t)).ok())
            .unwrap_or_else(|| json!({}));
        let real = crate::paths::strip_verbatim(std::fs::canonicalize(&work).unwrap());
        let mut trusted: Vec<String> = Vec::new();
        for p in [work.clone(), real] {
            let s = p.to_string_lossy().into_owned();
            for key in [s.clone(), s.replace('\\', "/")] {
                if !trusted.contains(&key) {
                    trusted.push(key);
                }
            }
        }
        settings["trustedWorkspaces"] = json!(trusted);
        std::fs::write(&settings_path, serde_json::to_string_pretty(&settings).unwrap()).unwrap();
    }
    // 状态日志、旁路目录、hook 脚本都落进测试配置根（storage::config_root 的测试接缝，线程局部：
    // prepare 在本线程算好路径交给读取线程）
    let _config = crate::storage::TestConfigRoot::redirect_to(&home.join("mesa-config"));
    // 去掉 --settings 时，拷来的用户 settings.json 里的 env（自己配的网关地址与钥匙）会盖过进程环境变量，
    // 请求打到用户真实的服务上：只留假网关
    if std::env::var("E2E_DROP_SETTINGS").is_ok() {
        let us = home.join(".claude").join("settings.json");
        if let Ok(mut v) = std::fs::read_to_string(&us).map(|t| serde_json::from_str::<Value>(&t).unwrap_or(json!({}))) {
            if let Some(o) = v.as_object_mut() {
                o.remove("env");
            }
            std::fs::write(&us, v.to_string()).unwrap();
        }
    }
    // unix 的 CLI 跟 HOME；Windows 的 Node / Bun 系跟 USERPROFILE，Codex（Rust）只认 CODEX_HOME
    std::env::set_var("HOME", &home);
    let strs = |v: &Value| -> Vec<String> {
        v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
    };
    let tier = std::env::var("E2E_TIER").unwrap_or_else(|_| "ask".into());
    let mut args = if plan["permission"][&tier].is_array() {
        strs(&plan["permission"][&tier])
    } else {
        strs(&plan["args"])
    };
    // E2E_DROP_SETTINGS=1：去掉网关连接的 --settings，模拟官方账号启动（没有覆盖文件，hooks 要另起一份）
    if std::env::var("E2E_DROP_SETTINGS").is_ok() {
        if let Some(i) = args.iter().position(|a| a == "--settings") {
            args.drain(i..(i + 2).min(args.len()));
        }
    }
    let mut env: Vec<(String, String)> = plan["env"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p[0].as_str().unwrap().to_string(), p[1].as_str().unwrap().to_string()))
        .collect();
    // 先出方案档另加的环境（OpenCode 2.x 的 default_agent 与权限都在内联配置里）
    if tier == "discuss" {
        for p in plan["discuss_env"].as_array().into_iter().flatten() {
            let (k, v) = (p[0].as_str().unwrap().to_string(), p[1].as_str().unwrap().to_string());
            env.retain(|(n, _)| *n != k);
            env.push((k, v));
        }
    }
    let home_s = home.to_string_lossy().into_owned();
    env.push(("HOME".into(), home_s.clone()));
    if cfg!(windows) {
        env.push(("USERPROFILE".into(), home_s.clone()));
        env.push(("CODEX_HOME".into(), home.join(".codex").to_string_lossy().into_owned()));
    }
    // 只打本机假网关：Codex 的 app-server 也从这份环境起，代理变量要一并绕开
    env.push(("NO_PROXY".into(), "127.0.0.1".into()));
    env.push(("no_proxy".into(), "127.0.0.1".into()));
    for k in ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "all_proxy"] {
        std::env::remove_var(k);
    }
    // E2E_EXTRA_ENV="K=V;K=V"：金丝雀给个别家补的环境（如 Grok 出站指向不监听的代理，模拟连不上厂商云端）
    for pair in std::env::var("E2E_EXTRA_ENV").unwrap_or_default().split(';') {
        if let Some((k, v)) = pair.split_once('=') {
            env.push((k.to_string(), v.to_string()));
        }
    }
    let env_remove = strs(&plan["env_remove"]);
    let spec = crate::agent_specs::agent_spec(&agent).unwrap();
    let bin = crate::agents::resolve_binary(spec.binary).expect("装了这家 CLI");
    let clear = std::env::var("E2E_CLEAR").is_ok();
    let first = run_once(&agent, &bin, &home, &work, args.clone(), &env, &env_remove, clear, true);
    report(&agent, "", &first);
    let mut resumed = None;
    if first.done && std::env::var("E2E_RESUME").is_ok() {
        let sid = first.last.session_id.clone().expect("有会话 id 才能接回");
        let (prepend, resume) = crate::agents::resume_args(&agent, &sid);
        let mut again = Vec::new();
        if prepend {
            again.extend(resume.iter().cloned());
        }
        again.extend(args.iter().cloned());
        if !prepend {
            again.extend(resume.iter().cloned());
        }
        let r = run_once(&agent, &bin, &home, &work, again, &env, &env_remove, false, false);
        report(&agent, "（接回）", &r);
        resumed = Some((sid, r));
    }
    // E2E_FORK=1：停掉后按 Mesa 的原生分叉参数（agent_specs fork）分出一段新会话再跑一轮，
    // 看新会话 id 不同、带着原会话的全部记录（2026-10-31）
    let mut forked = None;
    if first.done && std::env::var("E2E_FORK").is_ok() {
        // 程序状态旁路（Grok）不报会话 id：临时 HOME 里只有这一段，扫出来
        let newest = |agent: &str, not: Option<&str>| {
            crate::sessions::scan_sessions()
                .sessions
                .into_iter()
                .filter(|m| m.agent == agent && Some(m.session_id.as_str()) != not)
                .max_by(|a, b| a.updated_at.cmp(&b.updated_at))
        };
        let sid = first
            .last
            .session_id
            .clone()
            .or_else(|| newest(&agent, None).map(|m| m.session_id))
            .expect("有会话 id 才能分叉");
        let (prepend, fork, id_ok) = crate::agents::fork_args(&agent, &sid).expect("这家有原生分叉");
        let mut again = Vec::new();
        if prepend {
            again.extend(fork.iter().cloned());
        }
        again.extend(args.iter().cloned());
        if !prepend {
            again.extend(fork.iter().cloned());
        }
        let new_id = id_ok.then(|| uuid::Uuid::new_v4().to_string());
        if let Some(id) = &new_id {
            again.push("--session-id".into());
            again.push(id.clone());
        }
        let r = run_once(&agent, &bin, &home, &work, again, &env, &env_remove, false, false);
        report(&agent, "（分叉）", &r);
        // 有的家旁路不报文件（Qwen / OpenCode）或不报会话（Grok）：按新会话 id 扫，没 id 取原会话以外最新的那段
        let meta = crate::sessions::scan_sessions().sessions.into_iter().find(|m| {
            m.agent == agent && r.last.session_id.as_deref() == Some(m.session_id.as_str())
        });
        let meta = meta.or_else(|| r.last.session_id.is_none().then(|| newest(&agent, Some(&sid))).flatten());
        let path = r.last.transcript_path.clone().or_else(|| meta.as_ref().map(|m| m.file_path.clone()));
        let got = r.last.session_id.clone().or_else(|| meta.as_ref().map(|m| m.session_id.clone()));
        let msgs = path.as_deref().map(|p| crate::sessions::conversation_impl_raw(&agent, p)).unwrap_or_default();
        let users = msgs.iter().filter(|m| m.role == "user").count();
        if let Some(p) = &path {
            let _ = std::fs::copy(p, std::env::temp_dir().join(format!("mesa-fork-{agent}.jsonl")));
        }
        println!("{agent}（分叉）: 新会话 {got:?}，记录里用户消息 {users} 条，文件 {path:?}");
        forked = Some((sid, new_id, users, got, r));
    }
    // E2E_KEEP=<目录>（CLI 金丝雀）：删临时 HOME 前留下会话文件原件、Mesa 解析器读出的对话、旁路走过的状态
    if let Ok(keep) = std::env::var("E2E_KEEP") {
        let keep = Path::new(&keep);
        std::fs::create_dir_all(keep).unwrap();
        // 程序状态旁路（Grok）不报会话文件：临时 HOME 里只有这一段对话，扫一遍取这家最新的那份
        let path = first.last.transcript_path.clone().or_else(|| {
            // Windows 上 crate::dirs::home_dir 不认 HOME / USERPROFILE，Mesa 的扫描看的是本机真实 HOME，
            // 会拿到用户自己最近的一段旧对话（2026-10-25 实测 Qwen / OpenCode）：直接在临时 HOME 里按会话 id 找
            if cfg!(windows) {
                return temp_home_transcript(&agent, &home, first.last.session_id.as_deref());
            }
            crate::sessions::scan_sessions()
                .sessions
                .into_iter()
                .filter(|m| m.agent == agent)
                .max_by(|a, b| a.updated_at.cmp(&b.updated_at))
                .map(|m| m.file_path)
        });
        if let Some(p) = &path {
            let _ = std::fs::copy(p, keep.join("transcript.jsonl"));
        }
        let parsed = path.as_deref().map(|p| crate::sessions::conversation_impl_raw(&agent, p)).unwrap_or_default();
        std::fs::write(keep.join("parsed.json"), serde_json::to_string_pretty(&parsed).unwrap()).unwrap();
        let a = first.approval.as_ref();
        let channel = json!({
            "kind": first.last.kind,
            "sessionId": first.last.session_id.is_some(),
            "transcript": path.is_some(),
            "done": first.done,
            "statuses": first.statuses,
            "approvalKind": a.map(|a| a.kind),
            "approvalTool": a.and_then(|a| a.tool_name.clone()),
            "approvalReplyable": a.map(|a| a.replyable),
            "approvalCommand": a.and_then(|a| a.command.clone()),
            "approvalPlanLen": a.and_then(|a| a.plan.as_deref()).map(|p| p.chars().count()),
            "approvalHasQuestions": a.is_some_and(|a| a.questions.is_some()),
            "thinkingLive": first.thinking_live,
            "answered": first.answered,
        });
        std::fs::write(keep.join("channel.json"), serde_json::to_string_pretty(&channel).unwrap()).unwrap();
    }
    let _ = std::fs::remove_dir_all(&home);
    // 程序状态旁路（OSC 7501）不带会话 id：会话仍按原来的认领找
    if first.last.kind != "program-status" {
        assert!(first.last.session_id.is_some(), "旁路认出会话");
    }
    assert!(first.done, "这一轮走完且命令确实跑了：{:?}", first.statuses);
    if std::env::var("E2E_ARG_PROMPT").is_ok() && matches!(agent.as_str(), "claude-code" | "codebuddy") {
        assert_eq!(first.arg_prompt_ok, Some(true), "启动参数里的首条消息原样到达");
    }
    if clear {
        let (a, b, src) = first.cleared.expect("/clear 后旁路报出新会话");
        assert_ne!(a, b);
        assert_eq!(src.as_deref(), Some("clear"));
    }
    if let Some((sid, r)) = resumed {
        assert!(r.done, "接回后这一轮也走完：{:?}", r.statuses);
        assert_eq!(r.last.session_id.as_deref(), Some(sid.as_str()), "接回的是同一段对话");
    }
    if let Some((sid, new_id, users, got, r)) = forked {
        assert!(r.done, "分叉后这一轮也走完：{:?}", r.statuses);
        let got = got.as_deref();
        assert!(got.is_some_and(|g| g != sid), "分叉是另一段会话：{got:?}");
        if let Some(id) = new_id {
            assert_eq!(got, Some(id.as_str()), "--session-id 定下的就是新会话");
        }
        // Codex（0.163）的分叉 rollout 不抄历史，只在 session_meta 记 forked_from_id 指回原会话（模型照样带着上下文，
        // 假网关见到历史里的工具结果直接回 done）；其余几家把历史抄进新会话文件
        if agent == "codex" {
            let head = std::fs::read_to_string(std::env::temp_dir().join("mesa-fork-codex.jsonl")).unwrap_or_default();
            assert!(head.lines().next().is_some_and(|l| l.contains(&format!("\"forked_from_id\":\"{sid}\""))), "分叉 rollout 指回原会话");
        } else {
            assert!(users >= 2, "新会话带着原会话的记录（用户消息 {users} 条）");
        }
    }
}

#[test]
fn native_fallback_survives_disconnect_redacts_and_clears_on_turn_start() {
    let mut t = Tracker::new("tab-fb", "kimi", "acp");
    assert!(t.apply(
        ChannelEvent::NativeFallback {
            kind: "compat",
            reason: "失败 sk-live-secret-987654321".into(),
        },
        100,
    ));
    let fb = t.snap.fallback.as_ref().expect("fallback 已写入");
    assert_eq!(fb.kind, "compat");
    assert!(!fb.reason.contains("987654321"), "回落原因必须脱敏");
    // Disconnected 不能清掉 fallback，保证断线后前端仍能收到回落信号
    t.apply(ChannelEvent::Disconnected, 110);
    assert!(t.snap.fallback.is_some());
    let json = serde_json::to_value(outbound(&t.snap)).unwrap();
    assert_eq!(json["fallback"]["kind"], "compat");
    assert!(!json["fallback"]["reason"].as_str().unwrap().contains("987654321"));
    // 新的回合开始会清掉旧 fallback
    t.apply(ChannelEvent::TurnStart, 120);
    assert!(t.snap.fallback.is_none());
}

#[test]
fn codex_boot_request_builds_start_and_resume_with_permission_tiers() {
    let base = CodexHeadlessBoot {
        cwd: "/proj".into(),
        model: Some("gpt-5.4".into()),
        effort: Some("high".into()),
        permission_tier: Some("auto".into()),
        resume_session_id: None,
        fork: false,
    };
    let (method, params, purpose) = codex_boot_request(&base);
    assert_eq!(method, "thread/start");
    assert_eq!(purpose, "boot_start");
    assert_eq!(params["cwd"], "/proj");
    assert_eq!(params["model"], "gpt-5.4");
    assert_eq!(params["approvalPolicy"], "on-request");
    assert_eq!(params["approvalsReviewer"], "auto_review");
    assert_eq!(params["sandbox"], "workspace-write");
    assert_eq!(params["threadSource"], "user");

    // full 权限 + 恢复既有会话
    let resume = CodexHeadlessBoot {
        cwd: "/proj".into(),
        model: None,
        effort: None,
        permission_tier: Some("full".into()),
        resume_session_id: Some("thr-existing".into()),
        fork: false,
    };
    let (method, params, purpose) = codex_boot_request(&resume);
    assert_eq!(method, "thread/resume");
    assert_eq!(purpose, "boot_resume");
    assert_eq!(params["threadId"], "thr-existing");
    assert_eq!(params["approvalPolicy"], "never");
    assert_eq!(params["approvalsReviewer"], "user");
    assert_eq!(params["sandbox"], "danger-full-access");
    assert!(params.get("model").is_none());
    assert!(params.get("threadSource").is_none());

    // discuss 权限（只读）
    let (_, params, _) = codex_boot_request(&CodexHeadlessBoot {
        cwd: "/proj".into(),
        permission_tier: Some("discuss".into()),
        ..Default::default()
    });
    assert_eq!(params["sandbox"], "read-only");
    assert_eq!(params["approvalPolicy"], "on-request");

    // 按本机设置（permission_tier = None）：仅保留默认 workspace-write，不覆写 approvalPolicy
    let (_, params, _) = codex_boot_request(&CodexHeadlessBoot {
        cwd: "/proj".into(),
        ..Default::default()
    });
    assert_eq!(params["sandbox"], "workspace-write");
    assert!(params.get("approvalPolicy").is_none());
    assert!(params.get("approvalsReviewer").is_none());
}

#[test]
fn codex_permission_settings_maps_tiers_and_preserves_writable_roots() {
    let roots = vec!["/repo/papers".to_string()];
    let ask = codex_permission_settings("ask", &roots).unwrap();
    assert_eq!(ask["approvalPolicy"], "on-request");
    assert_eq!(ask["approvalsReviewer"], "user");
    assert_eq!(ask["sandboxPolicy"]["type"], "workspaceWrite");
    assert_eq!(ask["sandboxPolicy"]["writableRoots"][0], "/repo/papers");

    let auto = codex_permission_settings("auto", &[]).unwrap();
    assert_eq!(auto["approvalsReviewer"], "auto_review");
    assert_eq!(auto["sandboxPolicy"]["type"], "workspaceWrite");
    assert!(auto["sandboxPolicy"].get("writableRoots").is_none());

    let full = codex_permission_settings("full", &roots).unwrap();
    assert_eq!(full["approvalPolicy"], "never");
    assert_eq!(full["sandboxPolicy"]["type"], "dangerFullAccess");

    let discuss = codex_permission_settings("discuss", &roots).unwrap();
    assert_eq!(discuss["sandboxPolicy"]["type"], "readOnly");

    assert!(codex_permission_settings("unknown", &[]).is_err());
}

#[test]
fn codex_collaboration_mode_maps_discuss_plan_and_writable_default() {
    let plan = codex_collaboration_mode(Some("discuss"), Some("gpt-5.4"), Some("high")).unwrap();
    assert_eq!(plan["mode"], "plan");
    assert_eq!(plan["settings"]["model"], "gpt-5.4");
    assert_eq!(plan["settings"]["reasoning_effort"], "high");
    assert!(plan["settings"]["developer_instructions"].is_null());

    let off = codex_collaboration_mode(Some("discuss"), Some("gpt-5.4"), Some("off")).unwrap();
    assert_eq!(off["settings"]["reasoning_effort"], "none");

    let def_eff = codex_collaboration_mode(Some("auto"), Some("gpt-5.4"), Some("default")).unwrap();
    assert_eq!(def_eff["mode"], "default");
    assert!(def_eff["settings"]["reasoning_effort"].is_null());

    assert_eq!(
        codex_collaboration_mode(Some("ask"), Some("gpt-5.4"), None).unwrap()["mode"],
        "default"
    );
    assert_eq!(
        codex_collaboration_mode(Some("full"), Some("gpt-5.4"), None).unwrap()["mode"],
        "default"
    );
    assert!(codex_collaboration_mode(None, Some("gpt-5.4"), Some("high")).is_none());
    assert!(codex_collaboration_mode(Some("discuss"), None, Some("high")).is_none());
    assert!(codex_collaboration_mode(Some("discuss"), Some("   "), Some("high")).is_none());

    assert!(codex_rejects_collaboration_mode("unknown field `collaborationMode`"));
    assert!(codex_rejects_collaboration_mode("Invalid params: experimental API disabled"));
    assert!(!codex_rejects_collaboration_mode("thread is busy"));
}

#[test]
fn codex_request_user_input_maps_native_questions_and_formats_rpc_reply() {
    let mut st = CodexState::default();
    st.thread = Some("thr-1".into());
    let mut t = Tracker::new("t1", "codex", "codex");
    let req = json!({
        "id": 42,
        "method": "item/tool/requestUserInput",
        "params": {
            "threadId": "thr-1",
            "turnId": "turn-1",
            "itemId": "item-1",
            "isBlocking": true,
            "questions": [
                {
                    "id": "lang_choice",
                    "header": "语言",
                    "question": "用哪种语言写脚本？Bearer sk-live-secret-123456",
                    "isOther": false,
                    "isSecret": false,
                    "options": [
                        { "label": "Python", "description": "跨平台脚本" },
                        { "label": "Node.js", "description": "直接复用前端环境" }
                    ]
                },
                {
                    "id": "api_token",
                    "header": "密钥",
                    "question": "可选 webhook token",
                    "isOther": true,
                    "isSecret": true,
                    "options": null
                }
            ]
        }
    });
    for ev in map_codex(&req, &mut st).0 {
        t.apply(ev, 1);
    }
    assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
    let a = t.snap.approval.as_ref().unwrap();
    assert!(a.replyable, "带有效题目的 Codex requestUserInput 应为原生可回复提问卡");
    assert_eq!(a.request_id.as_deref(), Some("42"));
    assert_eq!(a.tool_name.as_deref(), Some("requestUserInput"));
    let qs = a.questions.as_ref().and_then(Value::as_array).expect("questions 应已写入快照");
    assert_eq!(qs.len(), 2);
    assert_eq!(qs[0]["id"], "lang_choice");
    assert_eq!(qs[0]["isOther"], false);
    assert_eq!(qs[1]["id"], "api_token");
    assert_eq!(qs[1]["isSecret"], true);
    assert_eq!(qs[1]["options"], json!([]));

    // 出站脱敏：题目正文中的敏感串被脱敏，同时保留 question.id 原值
    let out = outbound(&t.snap);
    let out_qs = out.approval.as_ref().unwrap().questions.as_ref().unwrap().as_array().unwrap();
    assert_eq!(out_qs[0]["id"], "lang_choice");
    assert!(!out_qs[0]["question"].as_str().unwrap().contains("sk-live-secret-123456"));

    let pending = st.pending.get("42").expect("pending 应登记该请求");
    // 按 id 映射答案
    let by_id = codex_request_user_input_result(
        pending,
        "allow",
        Some(&json!({ "lang_choice": "Python", "api_token": "tok_abc" })),
    );
    assert_eq!(
        by_id,
        json!({
            "answers": {
                "lang_choice": { "answers": ["Python"] },
                "api_token": { "answers": ["tok_abc"] }
            }
        })
    );
    // 兼容按题目文本作键回退，空答案忽略
    let by_question = codex_request_user_input_result(
        pending,
        "allow",
        Some(&json!({
            "用哪种语言写脚本？Bearer sk-live-secret-123456": "Node.js",
            "api_token": "   "
        })),
    );
    assert_eq!(
        by_question,
        json!({ "answers": { "lang_choice": { "answers": ["Node.js"] } } })
    );
    // 取消 / 跳过回空 answers
    assert_eq!(codex_request_user_input_result(pending, "deny", None), json!({ "answers": {} }));

    // 结案后 native_questions 应清掉
    for ev in map_codex(&json!({"method":"serverRequest/resolved","params":{"threadId":"thr-1","requestId":42}}), &mut st).0 {
        t.apply(ev, 2);
    }
    assert!(t.snap.approval.is_none());
    assert!(t.native_questions.is_empty());
}

#[test]
fn codex_attach_args_handles_rollout_resume_and_zero_turn_fresh_attach() {
    let cfg = CodexLazyTuiConfig {
        binary: PathBuf::from("codex"),
        cwd: "/proj".into(),
        port: 43210,
        tui_base_args: vec![
            "-c".into(),
            "check_for_update_on_startup=false".into(),
            "-c".into(),
            "model_reasoning_effort=\"medium\"".into(),
            "-s".into(),
            "workspace-write".into(),
            "-a".into(),
            "on-request".into(),
            "-m".into(),
            "gpt-5.2".into(),
        ],
        env: vec![],
        env_remove: vec![],
    };

    // 1) 已有 rollout：走 resume <tid> --remote，剔除权限/沙箱与旧模型，并按最新热切思考档对齐 TUI 底栏
    let resumed = codex_attach_args(&cfg, Some("thr-1"), true, Some("gpt-5.4"), Some("high"), Some("full"));
    assert_eq!(
        resumed,
        vec![
            "resume",
            "thr-1",
            "--remote",
            "ws://127.0.0.1:43210",
            "--remote-auth-token-env",
            "CCODE_CODEX_TOKEN",
            "-c",
            "check_for_update_on_startup=false",
            "-c",
            "model_reasoning_effort=\"high\"",
        ]
    );

    // 2) 0 轮空白线程（has_rollout = false）：不带 resume，按热切后的模型 / 权限 / 思考档启动 TUI
    let fresh = codex_attach_args(&cfg, Some("thr-0"), false, Some("gpt-5.4"), Some("off"), Some("auto"));
    assert_eq!(
        fresh,
        vec![
            "--remote",
            "ws://127.0.0.1:43210",
            "--remote-auth-token-env",
            "CCODE_CODEX_TOKEN",
            "-c",
            "check_for_update_on_startup=false",
            "-m",
            "gpt-5.4",
            "-s",
            "workspace-write",
            "--approve-for-me",
            "-c",
            "model_reasoning_effort=\"none\"",
        ]
    );

    // 3) 思考档切回 default 时清掉旧 model_reasoning_effort，不再注入覆写
    let cleared = codex_attach_args(&cfg, Some("thr-1"), true, None, Some("default"), None);
    assert!(!cleared.iter().any(|a| a.contains("model_reasoning_effort")));
}

#[test]
fn map_codex_headless_boot_takeover_and_fallback() {
    // 1) 无头新开：initialize 回包发出 thread/start；并发早到的 thread/started 不得冲掉 boot_start
    let mut st = CodexState {
        boot: Some(CodexHeadlessBoot {
            cwd: "/proj".into(),
            model: Some("gpt-5.4".into()),
            effort: Some("high".into()),
            permission_tier: Some("ask".into()),
            resume_session_id: None,
        fork: false,
        }),
        ..Default::default()
    };
    let init_req = st.call("initialize", json!({}), "initialize");
    let init_id = init_req["id"].as_i64().unwrap();
    let (evs, send) = map_codex(&json!({ "id": init_id, "result": {} }), &mut st);
    assert!(evs.is_empty());
    assert_eq!(send.len(), 1);
    assert_eq!(send[0]["method"], "thread/start");
    assert!(st.boot_pending);
    let boot_id = send[0]["id"].as_i64().unwrap();

    // 早到的 thread/started 通知在 boot_pending 期间必须忽略，不得清空 calls
    let (early_evs, early_send) = map_codex(
        &json!({ "method": "thread/started", "params": { "thread": { "id": "thr-new", "threadSource": "user" } } }),
        &mut st,
    );
    assert!(early_evs.is_empty());
    assert!(early_send.is_empty());
    assert!(st.calls.contains_key(&boot_id));

    // boot_start 回包：绑定线程、标记 subscribed=true / has_rollout=false、发出 Session + NativeConfig
    let (evs, send) = map_codex(
        &json!({
            "id": boot_id,
            "result": {
                "thread": { "id": "thr-new", "path": "/tmp/rollout-new.jsonl" },
                "model": "gpt-5.4",
                "reasoningEffort": "high",
            }
        }),
        &mut st,
    );
    assert!(send.is_empty());
    assert!(!st.boot_pending);
    assert_eq!(st.thread.as_deref(), Some("thr-new"));
    assert!(st.joined && st.subscribed && !st.has_rollout);
    assert!(evs.iter().any(|e| matches!(e, ChannelEvent::Session { id, .. } if id == "thr-new")));
    assert!(evs.iter().any(|e| matches!(
        e,
        ChannelEvent::NativeConfig(cfg)
            if cfg.can_set_model && cfg.can_set_effort && cfg.model.as_deref() == Some("gpt-5.4") && cfg.effort.as_deref() == Some("high")
    )));

    // 2) 0 轮按需挂 TUI 接管：awaiting_tui_takeover=true 时允许切到 TUI 新建的主线程（哪怕无 threadSource）
    st.awaiting_tui_takeover = true;
    let (evs, send) = map_codex(
        &json!({ "method": "thread/started", "params": { "thread": { "id": "thr-tui" } } }),
        &mut st,
    );
    assert!(!st.awaiting_tui_takeover);
    assert_eq!(st.thread.as_deref(), Some("thr-tui"));
    assert!(evs.iter().any(|e| matches!(e, ChannelEvent::Session { id, .. } if id == "thr-tui")));
    assert_eq!(send.len(), 1);
    assert_eq!(send[0]["method"], "thread/resume");

    // 3) turn/started 置位 has_rollout = true
    let _ = map_codex(
        &json!({ "method": "turn/started", "params": { "threadId": "thr-tui", "turn": { "id": "t1" } } }),
        &mut st,
    );
    assert!(st.has_rollout);

    // 4) boot_resume 失败触发 NativeFallback(compat)
    let mut st_err = CodexState {
        boot: Some(CodexHeadlessBoot {
            cwd: "/proj".into(),
            resume_session_id: Some("thr-missing".into()),
        fork: false,
            ..Default::default()
        }),
        ..Default::default()
    };
    let init_req = st_err.call("initialize", json!({}), "initialize");
    let (_, send) = map_codex(&json!({ "id": init_req["id"], "result": {} }), &mut st_err);
    assert_eq!(send[0]["method"], "thread/resume");
    let (evs, _) = map_codex(
        &json!({ "id": send[0]["id"], "error": { "code": -32600, "message": "no rollout found" } }),
        &mut st_err,
    );
    assert!(evs.iter().any(|e| matches!(
        e,
        ChannelEvent::NativeFallback { kind: "compat", reason } if reason.contains("no rollout found")
    )));

    // 5) boot_resume 回包缺 thread.id 同样触发 NativeFallback(compat)，不静默挂死
    let mut st_empty = CodexState {
        boot: Some(CodexHeadlessBoot {
            cwd: "/proj".into(),
            resume_session_id: Some("thr-empty".into()),
        fork: false,
            ..Default::default()
        }),
        ..Default::default()
    };
    let init_req = st_empty.call("initialize", json!({}), "initialize");
    let (_, send) = map_codex(&json!({ "id": init_req["id"], "result": {} }), &mut st_empty);
    let (evs, _) = map_codex(&json!({ "id": send[0]["id"], "result": {} }), &mut st_empty);
    assert!(evs.iter().any(|e| matches!(e, ChannelEvent::NativeFallback { kind: "compat", .. })));
}

/// 真机端到端验真（Windows ConPTY + 真实 codex CLI + 本地假网关）：
/// 1) 0 轮无头启动 → WS 热切模型 / 思考档 / 权限 → 0 轮按需挂全新 TUI（不带 resume）成功接管新主线程；
/// 2) 有回合无头启动 → 经通道发首句触发命令审批 → 结构化 `codex:0` 批准走完首轮 →
///    WS 热切模型 / 思考档 / 权限 + `/compact` → 同服务按需晚挂 `codex resume <tid> --remote` →
///    晚挂后发第二句由 TUI 同步画出并完整收尾；
/// 3) 无头接回已有对话（默认权限 `None`）→ `session_id` 出现瞬间立刻发首句零竞态跑完第三轮
#[test]
#[ignore]
fn e2e_codex_headless_lazy_tui() {
    let plans: Value = serde_json::from_str(
        &std::fs::read_to_string(std::env::var("E2E_PLANS").expect("E2E_PLANS")).unwrap(),
    )
    .unwrap();
    let plan = &plans["codex"];
    let home = std::env::temp_dir().join(format!("mesa-e2e-lazy-{}", uuid::Uuid::new_v4().simple()));
    let work = home.join("work");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::create_dir_all(home.join(".codex")).unwrap();

    let strs = |v: &Value| -> Vec<String> {
        v.as_array()
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default()
    };
    let args = strs(&plan["args"]);
    let mut base_env: Vec<(String, String)> = plan["env"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let k = p.get(0)?.as_str()?;
                    let v = p.get(1)?.as_str()?;
                    Some((k.to_string(), v.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();
    assert!(
        base_env.iter().any(|(k, _)| k == "CODEX_API_KEY" || k == "OPENAI_API_KEY"),
        "launch plan env 应包含本地假网关密钥：{:?}",
        plan["env"]
    );
    let home_s = home.to_string_lossy().into_owned();
    base_env.push(("HOME".into(), home_s.clone()));
    base_env.push(("USERPROFILE".into(), home_s.clone()));
    base_env.push(("CODEX_HOME".into(), home.join(".codex").to_string_lossy().into_owned()));
    let env_remove = strs(&plan["env_remove"]);
    let bin = crate::agents::resolve_binary("codex").expect("本机已装 codex");
    let work_s = work.to_string_lossy().into_owned();

    let spawn_lazy_tui = |cfg: &CodexLazyTuiConfig, tui_args: &[String]| {
        let mut cmd = crate::process::pty_command(&cfg.binary, tui_args);
        for (k, v) in &cfg.env {
            cmd.env(k, v);
        }
        for k in &cfg.env_remove {
            cmd.env_remove(k);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "Mesa");
        cmd.cwd(&cfg.cwd);
        let pair = portable_pty::native_pty_system()
            .openpty(portable_pty::PtySize { rows: 36, cols: 120, pixel_width: 0, pixel_height: 0 })
            .expect("openpty");
        let child = pair.slave.spawn_command(cmd).expect("spawn codex TUI");
        let mut reader = pair.master.try_clone_reader().expect("reader");
        let writer = Arc::new(Mutex::new(pair.master.take_writer().expect("writer")));
        let screen = Arc::new(Mutex::new(String::new()));
        let screen_bg = screen.clone();
        let writer_bg = writer.clone();
        std::thread::spawn(move || {
            let mut queries = crate::term_query::QueryScanner::with_headless_dsr(false, true);
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                for reply in queries.feed(&buf[..n]) {
                    if let Ok(mut w) = writer_bg.lock() {
                        let _ = w.write_all(&reply);
                        let _ = w.flush();
                    }
                }
                screen_bg.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
        (child, pair.master, screen)
    };

    // ===== Phase 1：0 轮无头启动 → 热切 → 0 轮按需挂全新 TUI 接管 =====
    let (prepared0, _pid0, attach_cfg0) = prepare_codex_headless(
        Some("e2e-lazy-0"),
        &work_s,
        &bin,
        &args,
        &base_env,
        &base_env,
        &env_remove,
        Some("ask"),
        None,
        false,
    )
    .expect("Phase 1 应成功启动无头 Codex app-server");
    let snaps0: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
    let snaps0_bg = snaps0.clone();
    start_with_sink(
        "e2e-lazy-pty-0",
        prepared0,
        Arc::new(move |_, s| {
            if let Some(s) = s {
                snaps0_bg.lock().unwrap().push(s);
            }
        }),
    );
    let t0 = Instant::now();
    let tid0 = loop {
        assert!(t0.elapsed() < Duration::from_secs(15), "Phase 1 超时未绑定线程");
        let cur = snaps0.lock().unwrap().last().cloned();
        if let Some(s) = cur {
            if s.connection == Some("connected") && s.session_id.is_some() && s.native_config.is_some() {
                break s.session_id.unwrap();
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let st0 = codex_thread_attach_state("e2e-lazy-pty-0").expect("应查得到 attach 状态");
    assert!(!st0.has_rollout, "0 轮线程尚未落 rollout");
    assert_eq!(set_model_impl("e2e-lazy-0", "e2e-default").as_deref(), Ok("e2e-default"));
    assert_eq!(set_effort_impl("e2e-lazy-0", "high").as_deref(), Ok("high"));
    assert!(set_permission_impl("e2e-lazy-0", "ask").is_ok());

    let st0 = codex_thread_attach_state("e2e-lazy-pty-0").unwrap();
    let tui_args0 = codex_attach_args(
        &attach_cfg0,
        st0.thread_id.as_deref(),
        st0.has_rollout,
        st0.current_model.as_deref(),
        st0.current_effort.as_deref(),
        st0.current_permission.as_deref(),
    );
    assert_ne!(tui_args0.first().map(String::as_str), Some("resume"), "0 轮按需挂 TUI 不得带 resume");
    set_codex_tui_takeover("e2e-lazy-pty-0", true);
    let (mut child0, _master0, screen0) = spawn_lazy_tui(&attach_cfg0, &tui_args0);
    let t1 = Instant::now();
    let took_over = loop {
        if t1.elapsed() >= Duration::from_secs(20) {
            break None;
        }
        let cur = snaps0.lock().unwrap().last().cloned();
        if let Some(id) = cur.and_then(|s| s.session_id).filter(|id| id != &tid0) {
            break Some(id);
        }
        std::thread::sleep(Duration::from_millis(150));
    };
    let pid_tui0 = child0.process_id();
    close_for_pty("e2e-lazy-pty-0");
    if let Some(pid) = pid_tui0 {
        crate::pty::kill_process_tree(pid);
    }
    let _ = child0.kill();
    let _ = child0.wait();
    let scr0 = crate::updater::strip_ansi_keep_cr(&screen0.lock().unwrap());
    assert!(
        took_over.is_some(),
        "0 轮按需挂全新 TUI 后通道应接管 TUI 新主线程（旧={tid0}），屏幕尾部: {:?}",
        scr0.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>()
    );
    println!("Phase 1 通过：0 轮无头启动 + 热切 + 按需挂 TUI 接管 ({tid0} -> {})", took_over.unwrap());

    // ===== Phase 2：无头跑首轮（带审批） → 热切 + /compact → 晚挂 resume TUI + 第二轮同步 =====
    let (prepared1, _pid1, attach_cfg1) = prepare_codex_headless(
        Some("e2e-lazy-1"),
        &work_s,
        &bin,
        &args,
        &base_env,
        &base_env,
        &env_remove,
        Some("ask"),
        None,
        false,
    )
    .expect("Phase 2 应成功启动无头 Codex app-server");
    let snaps1: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
    let snaps1_bg = snaps1.clone();
    start_with_sink(
        "e2e-lazy-pty-1",
        prepared1,
        Arc::new(move |_, s| {
            if let Some(s) = s {
                snaps1_bg.lock().unwrap().push(s);
            }
        }),
    );
    let t2 = Instant::now();
    let tid1 = loop {
        assert!(t2.elapsed() < Duration::from_secs(15), "Phase 2 超时未绑定线程");
        let cur = snaps1.lock().unwrap().last().cloned();
        if let Some(s) = cur {
            if s.connection == Some("connected") && s.session_id.is_some() {
                break s.session_id.unwrap();
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    send_impl("e2e-lazy-1", "TRIGGER_TOOL TRIGGER_ESC 跑一下").expect("无头首轮 turn/start 应成功");
    let probe = work.join("mesa_probe.txt");
    let mut approved = false;
    let t3 = Instant::now();
    while t3.elapsed() < Duration::from_secs(40) {
        let last = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
        if !approved {
            if let Some(a) = last.approval.as_ref().filter(|a| a.replyable && a.request_id.is_some()) {
                assert!(!a.choices.is_empty(), "无头 Codex 审批应携带结构化 choices");
                let choice_id = a.choices[0].id.clone();
                tauri::async_runtime::block_on(reply_impl(
                    "e2e-lazy-1",
                    a.request_id.as_deref().unwrap(),
                    &choice_id,
                    None,
                    None,
                ))
                .expect("结构化 codex:0 批准应成功");
                approved = true;
                println!("Phase 2：无头审批已用 {} 批准（共 {} 项）", choice_id, a.choices.len());
            }
        }
        if last.turn.as_ref().is_some_and(|t| matches!(t.status, "completed" | "failed" | "cancelled")) {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    let last1 = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
    assert!(approved, "无头首轮应弹出结构化命令审批卡并完成批准");
    assert_eq!(last1.turn.as_ref().map(|t| t.status), Some("completed"), "首轮应完成: {:?}", last1.turn);
    assert!(probe.exists(), "批准后命令应真实执行生成探针文件");

    // 仍处于无头态：WS 热切模型 / 思考档 / 权限 + /compact
    assert_eq!(set_model_impl("e2e-lazy-1", "e2e-default").as_deref(), Ok("e2e-default"));
    assert_eq!(set_effort_impl("e2e-lazy-1", "high").as_deref(), Ok("high"));
    assert!(set_permission_impl("e2e-lazy-1", "auto").is_ok());
    send_impl("e2e-lazy-1", "/compact").expect("无头 /compact 应经 thread/compact/start 成功");
    // 等压缩回合（若服务端发起）收尾，再晚挂 TUI
    std::thread::sleep(Duration::from_millis(400));
    let tc = Instant::now();
    while tc.elapsed() < Duration::from_secs(10) {
        let open = snaps1
            .lock()
            .unwrap()
            .last()
            .and_then(|s| s.turn.as_ref())
            .is_some_and(|t| matches!(t.status, "running" | "waiting"));
        if !open {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    // 晚挂 TUI 到同一个 app-server 的同一线程 tid1
    let st1 = codex_thread_attach_state("e2e-lazy-pty-1").unwrap();
    assert!(st1.has_rollout, "跑过首轮后 has_rollout 应为 true");
    let tui_args1 = codex_attach_args(
        &attach_cfg1,
        st1.thread_id.as_deref(),
        st1.has_rollout,
        st1.current_model.as_deref(),
        st1.current_effort.as_deref(),
        st1.current_permission.as_deref(),
    );
    assert_eq!(tui_args1[0], "resume");
    assert_eq!(tui_args1[1], tid1);
    let (mut child1, _master1, screen1) = spawn_lazy_tui(&attach_cfg1, &tui_args1);
    // 等 TUI 连上并画出历史（约 2 秒），再发第二轮验证双端同步
    std::thread::sleep(Duration::from_secs(3));
    let prev_seq = snaps1.lock().unwrap().last().and_then(|s| s.turn.as_ref().map(|t| t.seq)).unwrap_or(0);
    send_impl("e2e-lazy-1", "SECOND_TURN_AFTER_LAZY_ATTACH").expect("晚挂 TUI 后经通道发第二轮应成功");
    let t4 = Instant::now();
    while t4.elapsed() < Duration::from_secs(25) {
        let last = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
        if last.turn.as_ref().is_some_and(|t| t.seq > prev_seq && t.status == "completed") {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    std::thread::sleep(Duration::from_millis(800));
    let last2 = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
    let scr1 = crate::updater::strip_ansi_keep_cr(&screen1.lock().unwrap());
    let pid_tui1 = child1.process_id();
    close_for_pty("e2e-lazy-pty-1");
    if let Some(pid) = pid_tui1 {
        crate::pty::kill_process_tree(pid);
    }
    let _ = child1.kill();
    let _ = child1.wait();

    assert!(
        last2.turn.as_ref().is_some_and(|t| t.seq > prev_seq && t.status == "completed"),
        "晚挂 TUI 后第二轮应完成：{:?}",
        last2.turn
    );
    assert!(
        scr1.contains("SECOND_TURN_AFTER_LAZY_ATTACH") || scr1.contains("TRIGGER_TOOL"),
        "晚挂 TUI 应同步画出会话内容，屏幕尾部: {:?}",
        scr1.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>()
    );
    println!("Phase 2 通过：无头首轮审批 + 热切 + /compact + 晚挂 resume TUI 双端同步全绿！");

    // ===== Phase 3：无头接回已有对话（permission_tier=None，复现 2026-12-01 首句竞态）=====
    let (prepared2, _pid2, _attach_cfg2) = prepare_codex_headless(
        Some("e2e-lazy-2"),
        &work_s,
        &bin,
        &args,
        &base_env,
        &base_env,
        &env_remove,
        None,
        Some(&tid1),
        false,
    )
    .expect("Phase 3 应成功启动无头接回 Codex app-server");
    assert!(
        prepared2.session.is_none(),
        "无头接回不得提前暴露 session，须等 boot_resume 真正绑定 st.thread"
    );
    let snaps2: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
    let snaps2_bg = snaps2.clone();
    start_with_sink(
        "e2e-lazy-pty-2",
        prepared2,
        Arc::new(move |_, s| {
            if let Some(s) = s {
                snaps2_bg.lock().unwrap().push(s);
            }
        }),
    );
    let t5 = Instant::now();
    let resumed_tid = loop {
        assert!(t5.elapsed() < Duration::from_secs(15), "Phase 3 无头接回超时未绑定线程");
        let cur = snaps2.lock().unwrap().last().cloned();
        if let Some(s) = cur {
            if s.connection == Some("connected") && s.session_id.is_some() {
                break s.session_id.unwrap();
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(resumed_tid, tid1, "无头接回绑定的线程应与原会话一致");
    // session_id 刚出现的一瞬间立刻发消息，绝不得撞上「还没认出这段对话」
    send_impl("e2e-lazy-2", "THIRD_TURN_AFTER_HEADLESS_RESUME")
        .expect("无头接回一出现 session_id 立即发首句应直接成功");
    let t6 = Instant::now();
    while t6.elapsed() < Duration::from_secs(25) {
        let last = snaps2.lock().unwrap().last().cloned().unwrap_or_default();
        if last.turn.as_ref().is_some_and(|t| t.status == "completed") {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let last3 = snaps2.lock().unwrap().last().cloned().unwrap_or_default();
    let st2 = codex_thread_attach_state("e2e-lazy-pty-2").unwrap();
    close_for_pty("e2e-lazy-pty-2");
    let _ = std::fs::remove_dir_all(&home);
    assert!(st2.has_rollout, "无头接回已有对话后 has_rollout 应为 true");
    assert_eq!(
        last3.turn.as_ref().map(|t| t.status),
        Some("completed"),
        "Phase 3 无头接回首轮应完成：{:?}",
        last3.turn
    );
    println!("Phase 3 通过：无头接回已有对话 ({resumed_tid}) 立即发首句零竞态全绿！");
}

#[test]
fn opencode_headless_config_and_attach_args_cover_v1_and_v2() {
    let base_env = vec![(
        "OPENCODE_CONFIG_CONTENT".to_string(),
        json!({
            "provider": {
                "ccode-oc": {
                    "models": {
                        "e2e-default": { "name": "default" },
                        "e2e-picked": { "name": "picked" }
                    }
                }
            },
            "model": "ccode-oc/e2e-default"
        })
        .to_string(),
    )];
    let (pid, mid, models) = opencode_parse_inline_config(&base_env);
    assert_eq!(pid.as_deref(), Some("ccode-oc"));
    assert_eq!(mid.as_deref(), Some("e2e-default"));
    assert!(models.iter().any(|m| m == "e2e-default"));
    assert!(models.iter().any(|m| m == "e2e-picked"));

    // full 权限折进 OPENCODE_CONFIG_CONTENT 的 permission: {"*": "allow"}
    let full_env = opencode_headless_server_env(&base_env, false, Some("full"));
    let full_cfg: Value = serde_json::from_str(
        &full_env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").unwrap().1,
    )
    .unwrap();
    assert_eq!(full_cfg["permission"]["*"], "allow");

    // discuss 补齐 default_agent=plan
    let plan_env = opencode_headless_server_env(&base_env, true, None);
    let plan_cfg: Value = serde_json::from_str(
        &plan_env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").unwrap().1,
    )
    .unwrap();
    assert_eq!(plan_cfg["default_agent"], "plan");

    // 1.x attach 参数：opencode attach <url> --dir <cwd> --session <sid>
    let cfg1 = OpenCodeLazyTuiConfig {
        binary: PathBuf::from("opencode"),
        cwd: "/proj".into(),
        is_v2: false,
        server_url: "http://127.0.0.1:18100".into(),
        tui_base_args: vec!["--auto".into(), "--session".into(), "old".into()],
        env: vec![],
        env_remove: vec![],
    };
    assert_eq!(
        opencode_attach_args(&cfg1, Some("ses_live")),
        vec!["attach", "http://127.0.0.1:18100", "--dir", "/proj", "--session", "ses_live"]
    );

    // 2.x attach 参数：剥掉冲突的 --standalone / --auto / --port / 旧 --session / --prompt，拼 --server 与最新 --session
    let cfg2 = OpenCodeLazyTuiConfig {
        binary: PathBuf::from("opencode"),
        cwd: "/proj".into(),
        is_v2: true,
        server_url: "http://127.0.0.1:18200".into(),
        tui_base_args: vec![
            "--standalone".into(),
            "--auto".into(),
            "--session".into(),
            "old".into(),
            "--prompt".into(),
            "hi".into(),
            "--pure".into(),
        ],
        env: vec![],
        env_remove: vec![],
    };
    assert_eq!(
        opencode_attach_args(&cfg2, Some("ses_v2")),
        vec!["--pure", "--server", "http://127.0.0.1:18200", "--session", "ses_v2"]
    );
}

#[test]
fn opencode_prompt_request_with_runtime_handles_model_agent_and_compact() {
    let rt = OpenCodeRuntime {
        provider_id: Some("ccode-oc".into()),
        model_id: Some("e2e-picked".into()),
        available_models: vec!["e2e-default".into(), "e2e-picked".into()],
        discuss: true,
        ..Default::default()
    };
    let r1 = Replier::OpenCode { port: 18001, password: "p1".into() };
    let (u1, _, b1) = opencode_prompt_request_with_runtime(&r1, "ses_1", "分析一下", &[], &rt).unwrap();
    assert_eq!(u1.as_str(), "http://127.0.0.1:18001/session/ses_1/prompt_async");
    assert_eq!(b1["model"], json!({ "providerID": "ccode-oc", "modelID": "e2e-picked" }));
    assert_eq!(b1["agent"], "plan");

    let (uc1, _, bc1) = opencode_prompt_request_with_runtime(&r1, "ses_1", "/compact", &[], &rt).unwrap();
    assert_eq!(uc1.as_str(), "http://127.0.0.1:18001/session/ses_1/summarize");
    assert_eq!(bc1, json!({ "providerID": "ccode-oc", "modelID": "e2e-picked" }));

    let r2 = Replier::OpenCode2 { base: "http://127.0.0.1:18002".into(), password: "p2".into() };
    let (uc2, _, bc2) = opencode_prompt_request_with_runtime(&r2, "ses_2", "/compact", &[], &rt).unwrap();
    assert_eq!(uc2.as_str(), "http://127.0.0.1:18002/api/session/ses_2/compact");
    assert_eq!(bc2, json!({}));
}

/// 真机端到端验真（Windows ConPTY + 真实 opencode CLI + 本地假网关）：
/// 1) 无头启动 opencode serve → POST /session → 首句触发 bash 审批 → 聊天通道批准生成探针文件 →
///    协议内原地热切模型 + `/compact` → 同服务按需晚挂 `opencode attach` 并经通道发第二轮同步验证；
/// 2) 无头接回已有会话 → `session_id` 出现瞬间立刻发首句零竞态跑完第三轮
#[test]
#[ignore]
fn e2e_opencode_headless_lazy_tui() {
    let plans: Value = serde_json::from_str(
        &std::fs::read_to_string(std::env::var("E2E_PLANS").expect("E2E_PLANS")).unwrap(),
    )
    .unwrap();
    let plan = &plans["opencode"];
    let home = std::env::temp_dir().join(format!("mesa-e2e-oc-lazy-{}", uuid::Uuid::new_v4().simple()));
    let work = home.join("work");
    std::fs::create_dir_all(&work).unwrap();

    let strs = |v: &Value| -> Vec<String> {
        v.as_array()
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default()
    };
    let args = strs(&plan["args"]);
    let mut base_env: Vec<(String, String)> = plan["env"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let k = p.get(0)?.as_str()?;
                    let v = p.get(1)?.as_str()?;
                    Some((k.to_string(), v.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();
    // 开启 bash: ask，验证无头模式下真实弹出 permission.asked 并经 HTTP 通道批准执行
    if let Some((_, val)) = base_env.iter_mut().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT") {
        let mut cfg: Value = serde_json::from_str(val).unwrap();
        cfg["permission"] = json!({ "bash": "ask" });
        *val = cfg.to_string();
    }
    let home_s = home.to_string_lossy().into_owned();
    base_env.push(("HOME".into(), home_s.clone()));
    base_env.push(("USERPROFILE".into(), home_s.clone()));
    base_env.push(("XDG_DATA_HOME".into(), home.join("data").to_string_lossy().into_owned()));
    base_env.push(("XDG_CONFIG_HOME".into(), home.join("config").to_string_lossy().into_owned()));
    base_env.push(("XDG_CACHE_HOME".into(), home.join("cache").to_string_lossy().into_owned()));
    base_env.push(("XDG_STATE_HOME".into(), home.join("state").to_string_lossy().into_owned()));
    let env_remove = strs(&plan["env_remove"]);
    let bin = crate::agents::resolve_binary("opencode").expect("本机已装 opencode");
    let work_s = work.to_string_lossy().into_owned();

    // ===== Phase 1：无头新开 → 首轮审批 → 热切模型 + /compact → 晚挂 opencode attach + 第二轮 =====
    let (prepared1, _pid1, attach_cfg1) = prepare_opencode_headless(
        Some("e2e-oc-1"),
        &work_s,
        &bin,
        &args,
        &base_env,
        &base_env,
        &env_remove,
        false,
        None,
        None,
        false,
    )
    .expect("Phase 1 应成功启动无头 opencode serve");
    assert!(prepared1.session.is_none(), "无头新开不得提前暴露 session");
    let snaps1: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
    let snaps1_bg = snaps1.clone();
    start_with_sink(
        "e2e-oc-pty-1",
        prepared1,
        Arc::new(move |_, s| {
            if let Some(s) = s {
                snaps1_bg.lock().unwrap().push(s);
            }
        }),
    );
    let t0 = Instant::now();
    let sid1 = loop {
        assert!(t0.elapsed() < Duration::from_secs(20), "Phase 1 无头 OpenCode 超时未建会话");
        let cur = snaps1.lock().unwrap().last().cloned();
        if let Some(s) = cur {
            if s.connection == Some("connected") && s.session_id.is_some() && s.native_config.is_some() {
                break s.session_id.unwrap();
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    send_impl("e2e-oc-1", "TRIGGER_TOOL 跑一下").expect("无头 OpenCode 首轮发话应成功");
    let probe = work.join("mesa_probe.txt");
    let mut approved = false;
    let t1 = Instant::now();
    while t1.elapsed() < Duration::from_secs(40) {
        let last = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
        if !approved {
            if let Some(a) = last.approval.as_ref().filter(|a| a.replyable && a.request_id.is_some()) {
                tauri::async_runtime::block_on(reply_impl(
                    "e2e-oc-1",
                    a.request_id.as_deref().unwrap(),
                    "allow",
                    None,
                    None,
                ))
                .expect("OpenCode 无头审批批准应成功");
                approved = true;
                println!("OpenCode Phase 1：无头审批已批准 ({})", a.request_id.as_deref().unwrap_or(""));
            }
        }
        if last.turn.as_ref().is_some_and(|t| matches!(t.status, "completed" | "failed" | "cancelled")) {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    let last1 = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
    assert!(approved, "无头 OpenCode 首轮应弹出 bash 审批并批准");
    assert_eq!(last1.turn.as_ref().map(|t| t.status), Some("completed"), "首轮应完成: {:?}", last1.turn);
    assert!(probe.exists(), "批准后命令应真实执行生成 mesa_probe.txt");

    // 协议内原地热切模型 + /compact
    assert_eq!(set_model_impl("e2e-oc-1", "e2e-picked").as_deref(), Ok("e2e-picked"));
    send_impl("e2e-oc-1", "/compact").expect("无头 OpenCode /compact 应经 /summarize 成功");
    std::thread::sleep(Duration::from_millis(400));
    let tc = Instant::now();
    while tc.elapsed() < Duration::from_secs(15) {
        let open = snaps1
            .lock()
            .unwrap()
            .last()
            .and_then(|s| s.turn.as_ref())
            .is_some_and(|t| matches!(t.status, "running" | "waiting"));
        if !open {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    // 按需晚挂 TUI（Windows ConPTY）并经通道发第二轮
    let cur_sid = opencode_session_id("e2e-oc-pty-1").expect("应查得到 OpenCode 会话 id");
    assert_eq!(cur_sid, sid1);
    let tui_args = opencode_attach_args(&attach_cfg1, Some(&cur_sid));
    let mut cmd = crate::process::pty_command(&attach_cfg1.binary, &tui_args);
    for (k, v) in &attach_cfg1.env {
        cmd.env(k, v);
    }
    for k in &attach_cfg1.env_remove {
        cmd.env_remove(k);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Mesa");
    cmd.cwd(&attach_cfg1.cwd);
    let pair = portable_pty::native_pty_system()
        .openpty(portable_pty::PtySize { rows: 36, cols: 120, pixel_width: 0, pixel_height: 0 })
        .expect("openpty");
    let mut child = pair.slave.spawn_command(cmd).expect("spawn opencode attach");
    let mut reader = pair.master.try_clone_reader().expect("reader");
    let writer = Arc::new(Mutex::new(pair.master.take_writer().expect("writer")));
    let screen = Arc::new(Mutex::new(String::new()));
    let screen_bg = screen.clone();
    let writer_bg = writer.clone();
    std::thread::spawn(move || {
        let mut queries = crate::term_query::QueryScanner::with_headless_dsr(false, true);
        let mut buf = [0u8; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            for reply in queries.feed(&buf[..n]) {
                if let Ok(mut w) = writer_bg.lock() {
                    let _ = w.write_all(&reply);
                    let _ = w.flush();
                }
            }
            screen_bg.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
        }
    });
    std::thread::sleep(Duration::from_secs(3));
    let prev_seq = snaps1.lock().unwrap().last().and_then(|s| s.turn.as_ref().map(|t| t.seq)).unwrap_or(0);
    send_impl("e2e-oc-1", "SECOND_TURN_OC_LAZY").expect("晚挂 TUI 后第二轮应成功");
    let t2 = Instant::now();
    while t2.elapsed() < Duration::from_secs(25) {
        let last = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
        if last.turn.as_ref().is_some_and(|t| t.seq > prev_seq && t.status == "completed") {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    std::thread::sleep(Duration::from_millis(600));
    let last2 = snaps1.lock().unwrap().last().cloned().unwrap_or_default();
    let scr = crate::updater::strip_ansi_keep_cr(&screen.lock().unwrap());
    let tui_pid = child.process_id();
    close_for_pty("e2e-oc-pty-1");
    if let Some(pid) = tui_pid {
        crate::pty::kill_process_tree(pid);
    }
    let _ = child.kill();
    let _ = child.wait();
    assert!(
        last2.turn.as_ref().is_some_and(|t| t.seq > prev_seq && t.status == "completed"),
        "OpenCode 晚挂 TUI 后第二轮应完成：{:?}",
        last2.turn
    );
    assert!(
        !scr.trim().is_empty(),
        "晚挂 opencode attach 应在 ConPTY 里画出界面"
    );
    println!("OpenCode Phase 1 通过：无头审批 + 模型热切 + /compact + 晚挂 attach 第二轮全绿！");

    // ===== Phase 2：无头接回已有会话 → session_id 出现瞬间立刻发首句零竞态 =====
    let (prepared2, _pid2, _attach_cfg2) = prepare_opencode_headless(
        Some("e2e-oc-2"),
        &work_s,
        &bin,
        &args,
        &base_env,
        &base_env,
        &env_remove,
        false,
        None,
        Some(&sid1),
        false,
    )
    .expect("Phase 2 应成功启动无头接回 opencode serve");
    assert!(prepared2.session.is_none(), "无头接回不得提前暴露 session");
    let snaps2: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
    let snaps2_bg = snaps2.clone();
    start_with_sink(
        "e2e-oc-pty-2",
        prepared2,
        Arc::new(move |_, s| {
            if let Some(s) = s {
                snaps2_bg.lock().unwrap().push(s);
            }
        }),
    );
    let t3 = Instant::now();
    let resumed_sid = loop {
        assert!(t3.elapsed() < Duration::from_secs(20), "Phase 2 无头接回超时未绑定会话");
        let cur = snaps2.lock().unwrap().last().cloned();
        if let Some(s) = cur {
            if s.connection == Some("connected") && s.session_id.is_some() {
                break s.session_id.unwrap();
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(resumed_sid, sid1, "无头接回的会话编号应与原会话一致");
    send_impl("e2e-oc-2", "THIRD_TURN_OC_RESUME").expect("无头接回首句应零竞态成功");
    let t4 = Instant::now();
    while t4.elapsed() < Duration::from_secs(25) {
        let last = snaps2.lock().unwrap().last().cloned().unwrap_or_default();
        if last.turn.as_ref().is_some_and(|t| t.status == "completed") {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let last3 = snaps2.lock().unwrap().last().cloned().unwrap_or_default();
    close_for_pty("e2e-oc-pty-2");
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(
        last3.turn.as_ref().map(|t| t.status),
        Some("completed"),
        "OpenCode Phase 2 无头接回首轮应完成：{:?}",
        last3.turn
    );
    println!("OpenCode Phase 2 通过：无头接回已有对话 ({resumed_sid}) 立即发首句零竞态全绿！");
}

/// 端到端实测本机真实 `codex app-server`：
/// 1) 「先出方案」（`discuss`）首轮自动带 `collaborationMode: plan`，真实解锁 `request_user_input` 工具；
/// 2) 假 Responses 网关触发 `request_user_input` → Mesa 快照出现 `replyable=true` 且带结构化 `questions` 的原生提问卡；
/// 3) 调 `reply_impl` 按 `question.id` 回传答案 → 卡片立即结案（不闪兜底卡），Codex 收到 `function_call_output` 完成本轮；
/// 4) 调 `set_permission_impl("auto")` 切出「先出方案」→ 第二轮回落 `default` 模式（不再携带 `request_user_input` 工具）。
/// 请求里有没有这个工具：平铺的给 `Some("")`，收在工具组里的给组名（Codex 0.180 把提问工具收进 `message_user` 组）
fn codex_tool_namespace(body: &Value, name: &str) -> Option<String> {
    let named = |t: &Value| t.get("name").and_then(Value::as_str) == Some(name);
    body.get("tools")?.as_array()?.iter().find_map(|t| {
        if named(t) {
            return Some(String::new());
        }
        let inner = t.get("tools")?.as_array()?;
        inner.iter().any(named).then(|| t["name"].as_str().unwrap_or_default().to_string())
    })
}

#[test]
#[ignore]
fn e2e_codex_plan_mode_and_request_user_input() {
    let bin = crate::agents::resolve_binary("codex").expect("本机已装 codex");
    let home = std::env::temp_dir().join(format!("mesa-e2e-plan-ask-{}", uuid::Uuid::new_v4().simple()));
    let work = home.join("work");
    let codex_home = home.join(".codex");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::create_dir_all(&codex_home).unwrap();

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind mock responses");
    let port = listener.local_addr().unwrap().port();
    let stop_srv = Arc::new(AtomicBool::new(false));
    let stop_bg = stop_srv.clone();
    let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let bodies_bg = seen_bodies.clone();
    let _ = listener.set_nonblocking(true);

    let srv_handle = std::thread::spawn(move || {
        let read_http = |s: &mut TcpStream| -> Option<(String, Vec<u8>)> {
            let _ = s.set_nonblocking(false);
            let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
            let mut buf = Vec::new();
            let mut tmp = [0u8; 4096];
            let header_end = loop {
                let n = s.read(&mut tmp).ok()?;
                if n == 0 { return None; }
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
            let mut content_len: Option<usize> = None;
            let mut chunked = false;
            for line in head.lines().skip(1) {
                if let Some((k, v)) = line.split_once(':') {
                    if k.eq_ignore_ascii_case("content-length") {
                        content_len = v.trim().parse().ok();
                    } else if k.eq_ignore_ascii_case("transfer-encoding")
                        && v.to_ascii_lowercase().contains("chunked")
                    {
                        chunked = true;
                    }
                }
            }
            let mut rest = buf.split_off(header_end);
            if let Some(len) = content_len {
                while rest.len() < len {
                    let n = s.read(&mut tmp).ok()?;
                    if n == 0 { break; }
                    rest.extend_from_slice(&tmp[..n]);
                }
                rest.truncate(len);
                return Some((head, rest));
            }
            if chunked {
                let mut decoded = Vec::new();
                let mut pos = 0usize;
                loop {
                    while !rest[pos..].windows(2).any(|w| w == b"\r\n") {
                        let n = s.read(&mut tmp).ok()?;
                        if n == 0 { return Some((head, decoded)); }
                        rest.extend_from_slice(&tmp[..n]);
                    }
                    let crlf = rest[pos..].windows(2).position(|w| w == b"\r\n").unwrap();
                    let size_hex = String::from_utf8_lossy(&rest[pos..pos + crlf]);
                    let size = usize::from_str_radix(size_hex.split(';').next().unwrap_or("").trim(), 16).ok()?;
                    pos += crlf + 2;
                    if size == 0 {
                        break;
                    }
                    while rest.len() < pos + size + 2 {
                        let n = s.read(&mut tmp).ok()?;
                        if n == 0 { break; }
                        rest.extend_from_slice(&tmp[..n]);
                    }
                    decoded.extend_from_slice(&rest[pos..pos + size]);
                    pos += size + 2;
                }
                return Some((head, decoded));
            }
            Some((head, rest))
        };
        while !stop_bg.load(Ordering::Acquire) {
            let Ok((mut stream, _)) = listener.accept() else {
                std::thread::sleep(Duration::from_millis(20));
                continue;
            };
            let Some((head, raw_body)) = read_http(&mut stream) else { continue };
            let req_line = head.lines().next().unwrap_or("");
            if req_line.starts_with("GET ") {
                let body = json!({"object":"list","data":[{"id":"e2e-plan-model","object":"model","owned_by":"e2e"}]}).to_string();
                let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                continue;
            }
            let body: Value = serde_json::from_slice(&raw_body).unwrap_or(Value::Null);
            let raw_str = String::from_utf8_lossy(&raw_body).into_owned();
            let model = body.get("model").and_then(Value::as_str).unwrap_or("e2e-plan-model").to_string();
            let ask_ns = codex_tool_namespace(&body, "request_user_input");
            let has_tool_output = raw_str.contains("\"function_call_output\"");
            bodies_bg.lock().unwrap().push(body.clone());

            let mut sse = String::new();
            let mut push_ev = |name: &str, data: Value| {
                sse.push_str(&format!("event: {name}\ndata: {}\n\n", data));
            };
            let base_resp = json!({
                "id": "resp_e2e_plan",
                "object": "response",
                "created_at": 1700000000,
                "status": "in_progress",
                "model": model,
                "output": []
            });
            push_ev("response.created", json!({ "type": "response.created", "response": base_resp }));

            let item = if ask_ns.is_some() && !has_tool_output && raw_str.contains("ASK_NOW") {
                let args_str = json!({
                    "questions": [{
                        "id": "q_fmt",
                        "header": "格式",
                        "question": "周报希望输出哪种格式？",
                        "options": [
                            { "label": "Markdown", "description": "纯文本格式" },
                            { "label": "HTML", "description": "带样式网页" }
                        ]
                    }]
                })
                .to_string();
                let mut item = json!({
                    "id": "fc_ask_1",
                    "type": "function_call",
                    "status": "completed",
                    "call_id": "call_ask_1",
                    "name": "request_user_input",
                    "arguments": args_str
                });
                if let Some(ns) = ask_ns.as_deref().filter(|n| !n.is_empty()) {
                    item["namespace"] = json!(ns);
                }
                push_ev("response.output_item.added", json!({
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": { "id": "fc_ask_1", "type": "function_call", "status": "in_progress", "call_id": "call_ask_1", "name": "request_user_input", "arguments": "" }
                }));
                push_ev("response.function_call_arguments.delta", json!({
                    "type": "response.function_call_arguments.delta",
                    "item_id": "fc_ask_1",
                    "output_index": 0,
                    "delta": args_str
                }));
                push_ev("response.function_call_arguments.done", json!({
                    "type": "response.function_call_arguments.done",
                    "item_id": "fc_ask_1",
                    "output_index": 0,
                    "arguments": args_str
                }));
                push_ev("response.output_item.done", json!({ "type": "response.output_item.done", "output_index": 0, "item": item }));
                item
            } else {
                let text = if has_tool_output {
                    "已收到你的选择，这是整理好的周报方案。"
                } else {
                    "已切回执行模式并开始实施。"
                };
                let item = json!({
                    "id": "msg_plan_1",
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "content": [{ "type": "output_text", "text": text, "annotations": [] }]
                });
                push_ev("response.output_item.added", json!({
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": { "id": "msg_plan_1", "type": "message", "role": "assistant", "status": "in_progress", "content": [] }
                }));
                push_ev("response.output_text.delta", json!({
                    "type": "response.output_text.delta",
                    "item_id": "msg_plan_1",
                    "output_index": 0,
                    "content_index": 0,
                    "delta": text
                }));
                push_ev("response.output_text.done", json!({
                    "type": "response.output_text.done",
                    "item_id": "msg_plan_1",
                    "output_index": 0,
                    "content_index": 0,
                    "text": text
                }));
                push_ev("response.output_item.done", json!({ "type": "response.output_item.done", "output_index": 0, "item": item }));
                item
            };
            push_ev(
                "response.completed",
                json!({
                    "type": "response.completed",
                    "response": {
                        "id": "resp_e2e_plan",
                        "object": "response",
                        "created_at": 1700000000,
                        "status": "completed",
                        "model": model,
                        "output": [item],
                        "usage": {
                            "input_tokens": 10,
                            "output_tokens": 5,
                            "total_tokens": 15,
                            "input_tokens_details": { "cached_tokens": 0 },
                            "output_tokens_details": { "reasoning_tokens": 0 }
                        }
                    }
                }),
            );
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-cache\r\nconnection: close\r\n\r\n{sse}"
            );
        }
    });

    let config_toml = format!(
        "model = \"e2e-plan-model\"\nmodel_provider = \"mesa_mock\"\n[model_providers.mesa_mock]\nname = \"mesa_mock\"\nbase_url = \"http://127.0.0.1:{port}/v1\"\nenv_key = \"OPENAI_API_KEY\"\nwire_api = \"responses\"\n"
    );
    std::fs::write(codex_home.join("config.toml"), config_toml).unwrap();

    let home_s = home.to_string_lossy().into_owned();
    let work_s = work.to_string_lossy().into_owned();
    let env = vec![
        ("OPENAI_API_KEY".into(), "sk-e2e-mock-key".into()),
        ("CODEX_API_KEY".into(), "sk-e2e-mock-key".into()),
        ("HOME".into(), home_s.clone()),
        ("USERPROFILE".into(), home_s),
        ("CODEX_HOME".into(), codex_home.to_string_lossy().into_owned()),
    ];
    let args = vec!["-m".into(), "e2e-plan-model".into()];
    let (prepared, _pid, _attach_cfg) = prepare_codex_headless(
        Some("e2e-plan-ask"),
        &work_s,
        &bin,
        &args,
        &env,
        &env,
        &[],
        Some("discuss"),
        None,
        false,
    )
    .expect("应成功启动无头 Codex（discuss 档）");
    let snaps: Arc<Mutex<Vec<ChannelSnapshot>>> = Arc::new(Mutex::new(Vec::new()));
    let snaps_bg = snaps.clone();
    start_with_sink(
        "e2e-plan-ask-pty",
        prepared,
        Arc::new(move |_, s| {
            if let Some(s) = s {
                snaps_bg.lock().unwrap().push(s);
            }
        }),
    );

    // 等待线程绑定完成
    let t0 = Instant::now();
    loop {
        assert!(t0.elapsed() < Duration::from_secs(15), "超时未绑定线程");
        let cur = snaps.lock().unwrap().last().cloned();
        if cur.as_ref().is_some_and(|s| s.connection == Some("connected") && s.session_id.is_some()) {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    // Turn 1（先出方案）：应自动进入 Plan 模式解锁 request_user_input 并弹出原生提问卡
    send_impl("e2e-plan-ask", "ASK_NOW 请先用提问工具确认周报格式").expect("Plan 首轮 turn/start 应成功");
    let mut answered_ask = false;
    let mut saw_unreplyable_flash = false;
    let t1 = Instant::now();
    while t1.elapsed() < Duration::from_secs(25) {
        let last = snaps.lock().unwrap().last().cloned().unwrap_or_default();
        if !answered_ask {
            if let Some(a) = last.approval.as_ref() {
                if a.tool_name.as_deref() == Some("requestUserInput") {
                    assert!(a.replyable, "Codex requestUserInput 应为 replyable=true: {a:?}");
                    let qs = a.questions.as_ref().and_then(Value::as_array).expect("应携带结构化 questions");
                    assert_eq!(qs.len(), 1);
                    assert_eq!(qs[0]["id"], "q_fmt");
                    let rid = a.request_id.as_deref().unwrap().to_string();
                    tauri::async_runtime::block_on(reply_impl(
                        "e2e-plan-ask",
                        &rid,
                        "allow",
                        Some(&json!({ "q_fmt": "Markdown" })),
                        None,
                    ))
                    .expect("回复 requestUserInput 应成功");
                    answered_ask = true;
                }
            }
        } else if last.approval.as_ref().is_some_and(|a| !a.replyable) {
            saw_unreplyable_flash = true;
        }
        if last.turn.as_ref().is_some_and(|t| matches!(t.status, "completed" | "failed" | "cancelled")) {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    let turn1 = snaps.lock().unwrap().last().cloned().unwrap_or_default();
    assert!(answered_ask, "应收到原生 requestUserInput 提问卡并完成回传");
    assert!(!saw_unreplyable_flash, "回复提问卡后不得闪现 replyable=false 兜底态");
    assert_eq!(turn1.turn.as_ref().map(|t| t.status), Some("completed"), "Plan 首轮应完成: {:?}", turn1.turn);

    // 切出先出方案（按方案开工 → auto），验证第二轮退出 Plan 模式
    set_permission_impl("e2e-plan-ask", "auto").expect("切出 discuss 到 auto 应成功");
    let prev_seq = turn1.turn.as_ref().map(|t| t.seq).unwrap_or(0);
    send_impl("e2e-plan-ask", "按上面的方案开始实施。").expect("切出后第二轮应成功");
    let t2 = Instant::now();
    while t2.elapsed() < Duration::from_secs(20) {
        let last = snaps.lock().unwrap().last().cloned().unwrap_or_default();
        if last.turn.as_ref().is_some_and(|t| t.seq > prev_seq && matches!(t.status, "completed" | "failed" | "cancelled")) {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    let turn2 = snaps.lock().unwrap().last().cloned().unwrap_or_default();
    close_for_pty("e2e-plan-ask-pty");
    stop_srv.store(true, Ordering::Release);
    let _ = srv_handle.join();
    let _ = std::fs::remove_dir_all(&home);

    assert_eq!(turn2.turn.as_ref().map(|t| t.status), Some("completed"), "切出 Plan 后第二轮应完成: {:?}", turn2.turn);

    let bodies = seen_bodies.lock().unwrap();
    assert!(bodies.len() >= 3, "应至少发出 3 次模型请求（提问、答复后出方案、切出 Plan 后实施），实际 {}", bodies.len());
    assert!(codex_tool_namespace(&bodies[0], "request_user_input").is_some(), "先出方案首轮应进入 Plan 模式并暴露 request_user_input 工具");
    let req2_str = bodies[1].to_string();
    assert!(req2_str.contains("Markdown"), "第二轮请求应带回用户选中的 Markdown 答案: {req2_str}");
    let last_req = bodies.last().unwrap();
    let dev_texts = |b: &Value| -> Vec<String> {
        b.get("input")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|m| m.get("role").and_then(Value::as_str) == Some("developer"))
                    .map(|m| m.to_string())
                    .collect()
            })
            .unwrap_or_default()
    };
    let req0_devs = dev_texts(&bodies[0]).join("\n");
    let last_devs = dev_texts(last_req);
    let last_dev = last_devs.last().cloned().unwrap_or_default();
    assert!(
        req0_devs.contains("Plan Mode"),
        "先出方案首轮应注入 Codex 内置 Plan Mode 协作指令：{req0_devs}"
    );
    assert!(
        last_dev.contains("Default mode") || last_dev.contains("Default Mode"),
        "切出先出方案后应注入 Codex 内置 Default mode 协作指令，实际最新 developer 消息：{last_dev}"
    );
    println!("Codex Plan 模式 + requestUserInput 原生提问卡端到端实测全绿！（共 {} 次模型请求）", bodies.len());
}
