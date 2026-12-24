//! 原生模式的 ACP 客户端（docs/design-chat-native-mode.md 第 2 期，首家 Kimi Code）。
//!
//! 终端模式下 Kimi 的 TUI 跑在 PTY 里、聊天层旁听；原生模式下没有 TUI：PTY 里起的是 `mesa_helper stdio-bridge -- kimi acp`
//! （stdio_bridge.rs），桥连回这里开的一次性本机监听口，这一侧就是 ACP 客户端，聊天层是这段会话的主人——
//! 发话是 `session/prompt`、停是 `session/cancel`、审批是 `session/request_permission` 的一问一答（带选项编号），不读屏、不按键。
//! 事件归一成旁路同一套 ChannelEvent，前端照旧收 `chat-channel-<标签>` 快照；对话正文照旧读 Kimi 自己写的会话文件。
//!
//! 2026-11-26 Kimi 2.7.3 / 2.8.0 实测（scripts/native-probe/acp_probe.py）：模型取 Mesa 注入的 KIMI_MODEL_*；那两版模式名与终端旗标相反。
//! 2026-12-24 Kimi 2.11.0 重测已改成与终端一致：`yolo` = 敏感操作仍会问（Mesa「帮我批准」），`auto` = 什么都不问（Mesa「完全访问」）；
//! 按会话报的模式说明分辨新旧（kimi_modes_swapped），两边都不能弄反；
//! plan 模式下跑命令仍发审批请求，「只讨论」档由这里直接拒；`session/load` 先把历史逐条回放成 session/update，回放期间不当实时事件。

use super::context_usage;
use super::{
    acp_ext, ask, extras, feed, goal, now_ms, session_options, steer, ApprovalChoiceDto, Channel, ChannelCommandDto, ChannelEvent, ChannelPlanEntryDto, ChannelUsageDto,
    LiveToolDiffDto, NativeConfigDto, Prepared, Replier,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

/// 走 ACP 原生模式的家与实测过的起点版本（2026-11-26 全部经本机真 CLI 探针核实）
const ACP_MIN: &[(&str, (u32, u32, u32))] = &[
    ("kimi", (2, 7, 0)),
    ("agy", (1, 5, 17)),
    ("gemini", (0, 71, 0)),
    ("codebuddy", (2, 186, 0)),
    ("grok", (1, 0, 92)),
    ("cursor", (2026, 11, 0)),
    // 2026-11-30 起 Qwen 原生模式由 Dual Output 改走 ACP（`qwen --acp`，0.28.4 探针实测：停止、全套审批选项、
    // 五档模式原地切换、session/load 都通；代价是不再双客户端，切终端要停下接回）
    ("qwen", (0, 28, 4)),
];
/// 桥连回来的时限（PTY 起进程 + 桥启动，本机约 0.2 秒，stdio-bridge 内部重试上限 5 秒；
/// 须短于前端 NATIVE_RELAUNCH_WAIT_MS = 12s，确保超时回落时首句仍保留在前端待发槽里）
const ACCEPT_TIMEOUT: Duration = Duration::from_secs(10);
/// initialize / session/new|load / set_mode 等回包的时限（load 要回放整段历史，给长一点）
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// initialize 先按这一版发起（ACP v2 preview）；对方回 v1 就按 v1 走，报错就用 v1 重新初始化
const ACP_PREFERRED_VERSION: u64 = 2;
/// 回落版本，也是 Mesa 实测过全部消息形状的一版
const ACP_FALLBACK_VERSION: u64 = 1;

pub(crate) struct AcpPrep {
    pub(super) listener: TcpListener,
    pub(super) token: String,
    pub(super) cwd: String,
    /// 接回的会话 id（Claude 原生模式另用它记启动参数里定下的会话 id）
    pub(super) resume: Option<String>,
    /// 从这段旧会话复制出新会话（与 resume 互斥）
    pub(super) fork: Option<String>,
    /// 开会话后切到的 ACP 模式（按 Mesa 的权限档换算；None = 默认）
    mode: Option<&'static str>,
    /// 「只讨论」档：计划模式里要执行 / 改文件的审批直接拒
    discuss: bool,
    /// Mesa 这次选的模型（启动参数里的 -m）：开会话后核对，对不上就改过来或说一声
    expect_model: Option<String>,
    /// Mesa 这次选的思考档换算成 ACP 的 thinking 开关（on / off）；没选为 None，不核对
    expect_thinking: Option<&'static str>,
    /// Mesa 这次选的思考档原值（小写）：agy 的 thought_level 按它核对
    expect_effort: Option<String>,
    /// 会话级零污染临时 MCP 服务器列表（默认 `[]`；科研项目主对话注入 `mesa_helper assistant-mcp --mode main-chat`）
    pub(super) mcp_servers: Value,
}

#[derive(Default)]
pub(crate) struct AcpState {
    pub(super) session: Option<String>,
    pub(super) agent: String,
    next_id: i64,
    waiters: HashMap<i64, mpsc::Sender<Value>>,
    /// 我们发出的 session/prompt：它的回包 = 这一轮结束
    prompt: Option<i64>,
    /// CodeBuddy 插话用的那次 session/prompt：并进正在跑的一轮时立刻回包，不算结束；赶上那一轮刚好完了，它就是新的一轮
    steer: Option<i64>,
    /// 等 Qwen 来取的插话（steer.rs）
    pub(super) mid_turn: Vec<String>,
    /// 对方案的意见：这一轮结束后当下一句发（acp_ext.rs）
    pub(super) after_turn: Option<String>,
    /// Grok / Cursor 的方案确认还没答的：请求 id 键 → (原 id, 哪一家)
    pub(super) plans: HashMap<String, (Value, acp_ext::PlanVia)>,
    /// Cursor 的待办（它按编号增量改）
    pub(super) todos: Vec<Value>,
    /// 未答的审批：请求 id 键 → (原 id, [(optionId, kind)])
    pending: HashMap<String, (Value, Vec<(String, String)>)>,
    /// session/load 期间回放历史：这些 session/update 不当实时事件
    loading: bool,
    pub(super) discuss: bool,
    /// Kimi 旧版：ACP 的 auto / yolo 与现在的含义相反（kimi_modes_swapped）
    kimi_swapped: bool,
    /// 会话文件找到了没有（新会话第一轮之后才落盘）
    transcript: Option<String>,
    /// initialize 协商出的 ACP 协议版本（0 = 还没协商，按 v1 处理）
    pub(super) protocol: u64,
    /// v2：这一轮还在跑（session/prompt 回包只确认收下，idle 的 state_update 才收这一轮）
    running: bool,
    /// v2：configOptions 里 category = "mode" 那一项的 configId（热切权限用）
    mode_config: Option<String>,
    /// configOptions 里模型那一项的 configId（id/configId == "model" 或 category == "model"）
    model_config: Option<String>,
    /// v1 早期无 configOptions.model，走 `session/set_model`（result.models 存在时）
    has_legacy_models: bool,
    /// 当前会话列出、允许经协议原地热切的模型 id 列表（不含占位符 __kimi_env_model__）
    offered_models: Vec<String>,
    /// 思考档配置项 (configId, 可选原值列表)：thinking / thought_level / reasoning_effort
    effort_config: Option<(String, Vec<String>)>,
    /// 当前会话正在用的模型与思考档原值
    current_model: Option<String>,
    current_effort: Option<String>,
    /// 本会话的工作目录（供白名单校验相对/项目内图片附件）
    cwd: String,
    /// initialize 协商出的图片多模态支持（v1 agentCapabilities.promptCapabilities.image / v2 capabilities.prompt.image）
    supports_image: bool,
    /// 最近一帧用量自带的上下文分类（CodeBuddy）
    pub(super) context: Option<crate::context_breakdown::ContextBreakdownDto>,
}

/// 剥掉 Windows `fs::canonicalize` 可能带入的 `\\?\` 前缀，保证 `session/new` / `session/load` 收到干净路径
pub(crate) fn clean_cwd(cwd: &str) -> String {
    crate::paths::strip_verbatim(PathBuf::from(cwd)).to_string_lossy().into_owned()
}

impl AcpPrep {
    /// 只用到监听口与令牌的桥（Claude 原生模式）：`resume` 记启动参数里定下的会话 id
    pub(super) fn bridge_only(listener: TcpListener, token: String, cwd: &str, resume: Option<String>) -> Self {
        Self {
            listener,
            token,
            cwd: clean_cwd(cwd),
            resume,
            fork: None,
            mode: None,
            discuss: false,
            expect_model: None,
            expect_thinking: None,
            expect_effort: None,
            mcp_servers: json!([]),
        }
    }
}

impl AcpState {
    pub(super) fn request(&mut self, method: &str, params: Value) -> (i64, Value) {
        self.next_id += 1;
        let id = self.next_id;
        (id, json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
    }

    /// 这一轮是否仍在占用 ACP 通道：v2 以 `running`（收到 idle 的 state_update 为止）为准，
    /// 避免 idle 先于 session/prompt 回包到达时误拦队列自动续发；v1 以 `prompt` 回包为准
    fn turn_busy(&self) -> bool {
        if self.protocol >= 2 {
            self.running
        } else {
            self.prompt.is_some()
        }
    }
}

/// 这家这个版本能走 ACP 原生模式
pub(crate) fn supported(agent: &str) -> bool {
    ACP_MIN.iter().any(|(a, min)| *a == agent && super::version_at_least(agent, *min))
}

/// Mesa 的权限档（ask / auto / full / discuss）→ ACP 模式 id 与是否「只讨论」
pub(crate) fn mode_for_tier(agent: &str, tier: &str) -> Option<(&'static str, bool)> {
    match (agent, tier) {
        ("kimi", "discuss") => Some(("plan", true)),
        ("kimi", "ask") => Some(("default", false)),
        ("kimi", "auto") => Some(("yolo", false)),
        ("kimi", "full") => Some(("auto", false)),
        // agy 1.5.18：ACP 无 auto 档，full 仅能起进程时带 --dangerously-skip-permissions（重开切换）
        ("agy", "discuss") => Some(("plan", true)),
        ("agy", "ask") => Some(("default", false)),
        // gemini 0.71.1：ACP 模式 default / autoEdit / yolo / plan（autoEdit 只自动批改文件，不对应 AI 分类器 auto）
        ("gemini", "discuss") => Some(("plan", true)),
        ("gemini", "ask") => Some(("default", false)),
        ("gemini", "full") => Some(("yolo", false)),
        // codebuddy 2.186.0：四档全支持原地热切
        ("codebuddy", "discuss") => Some(("plan", true)),
        ("codebuddy", "ask") => Some(("default", false)),
        ("codebuddy", "auto") => Some(("auto", false)),
        ("codebuddy", "full") => Some(("bypassPermissions", false)),
        // qwen 0.28.4：ACP 模式 plan / default / auto-edit / auto / yolo，四档全部原地热切（auto = AI 分类器，同 Mesa「帮我批准」）
        ("qwen", "discuss") => Some(("plan", true)),
        ("qwen", "ask") => Some(("default", false)),
        ("qwen", "auto") => Some(("auto", false)),
        ("qwen", "full") => Some(("yolo", false)),
        _ => None,
    }
}

/// Kimi 的 `auto` 说明里写着「Run unattended」= 新含义；说明是别的 = 旧版，两个名字对调。没给说明按新的
fn kimi_modes_swapped(opened: &Value) -> bool {
    let auto = opened.pointer("/result/modes/availableModes").and_then(Value::as_array).and_then(|a| a.iter().find(|m| m["id"] == "auto"));
    auto.and_then(|m| m.get("description")).and_then(Value::as_str).is_some_and(|d| !d.to_lowercase().contains("unattended"))
}

fn kimi_mode(mode: &str, swapped: bool) -> &str {
    match mode {
        "auto" if swapped => "yolo",
        "yolo" if swapped => "auto",
        m => m,
    }
}

/// ACP 模式 id → Mesa 的权限档（徽标用）；对不上的（自动改文件一类）返回 None
fn tier_for_mode(agent: &str, mode: &str) -> Option<&'static str> {
    ["discuss", "ask", "auto", "full"].into_iter().find(|t| mode_for_tier(agent, t).is_some_and(|(m, _)| m == mode))
}

/// 会话此刻的模式变了（自己切的、在对话里用命令切的、方案同意后回来的）
fn tier_event(st: &AcpState, mode: &str) -> ChannelEvent {
    let mode = if st.agent == "kimi" { kimi_mode(mode, st.kimi_swapped) } else { mode };
    ChannelEvent::Tier(tier_for_mode(&st.agent, mode))
}

/// 取形如 `--flag <val>` 或 `--flag=<val>` 的值
fn flag_value<'a>(args: &'a [String], names: &[&str]) -> Option<&'a str> {
    for (i, a) in args.iter().enumerate() {
        if names.iter().any(|n| a == n) {
            return args.get(i + 1).map(String::as_str);
        }
        for n in names {
            if let Some(rest) = a.strip_prefix(n).and_then(|s| s.strip_prefix('=')) {
                return Some(rest);
            }
        }
    }
    None
}

/// Mesa 的权限档（启动参数里的终端旗标）→ ACP 模式；只讨论档另记 discuss
pub(crate) fn mode_from_args(agent: &str, args: &[String]) -> (Option<&'static str>, bool) {
    let has = |f: &str| args.iter().any(|a| a == f);
    match agent {
        "kimi" => {
            if has("--plan") {
                (Some("plan"), true)
            } else if has("--auto") {
                (Some("auto"), false)
            } else if has("--yolo") {
                (Some("yolo"), false)
            } else {
                (None, false)
            }
        }
        "agy" => match flag_value(args, &["--mode"]) {
            Some("plan") => (Some("plan"), true),
            _ => (None, false),
        },
        "gemini" => match flag_value(args, &["--approval-mode"]) {
            Some("plan") => (Some("plan"), true),
            Some("yolo") => (Some("yolo"), false),
            Some("default") => (Some("default"), false),
            _ => (None, false),
        },
        "codebuddy" => {
            if has("-y") || has("--dangerously-skip-permissions") {
                return (Some("bypassPermissions"), false);
            }
            match flag_value(args, &["--permission-mode"]) {
                Some("plan") => (Some("plan"), true),
                Some("auto") => (Some("auto"), false),
                Some("bypassPermissions") => (Some("bypassPermissions"), false),
                Some("default") => (Some("default"), false),
                _ => (None, false),
            }
        }
        // grok agent stdio 没有 ACP modes 列表：只讨论档靠宿主拒改写审批，full 靠 --always-approve 启动旗标。
        // 注册表的只读参数是 `--permission-mode dontAsk --sandbox read-only`（agent_specs readonly_args），
        // `grok agent` 两个旗标都不认（1.0.x --help 核实），原先只认 plan 时只讨论档整个失守
        "grok" => {
            let discuss = matches!(flag_value(args, &["--permission-mode"]), Some("plan" | "dontAsk"))
                || flag_value(args, &["--sandbox"]) == Some("read-only");
            (None, discuss)
        }
        "cursor" => {
            if has("--plan") || flag_value(args, &["--mode"]) == Some("plan") {
                (None, true)
            } else {
                (None, false)
            }
        }
        // qwen：权限档全由 --approval-mode 给（agent_specs permission_args / readonly_args），`-y` / `--yolo` 同 yolo
        "qwen" => {
            if has("-y") || has("--yolo") {
                return (Some("yolo"), false);
            }
            match flag_value(args, &["--approval-mode"]) {
                Some("plan") => (Some("plan"), true),
                Some("default") => (Some("default"), false),
                Some("auto-edit") => (Some("auto-edit"), false),
                Some("auto") => (Some("auto"), false),
                Some("yolo") => (Some("yolo"), false),
                _ => (None, false),
            }
        }
        _ => (None, false),
    }
}

/// 按各家 CLI 实测参数语法，构造交给 `mesa_helper stdio-bridge -- ...` 的命令行（纯函数，单测钉住）
pub(crate) fn acp_cli_args(agent: &str, binary: &Path, args: &[String]) -> Vec<String> {
    let mut out = vec!["stdio-bridge".to_string(), "--".to_string(), binary.to_string_lossy().into_owned()];
    let push_pair = |out: &mut Vec<String>, flag: &str, val: Option<&str>| {
        if let Some(v) = val.map(str::trim).filter(|s| !s.is_empty()) {
            out.push(flag.to_string());
            out.push(v.to_string());
        }
    };
    let has = |f: &str| args.iter().any(|a| a == f);
    match agent {
        "kimi" => {
            out.push("acp".into());
        }
        "agy" => {
            out.push("acp".into());
            if has("--dangerously-skip-permissions") {
                out.push("--dangerously-skip-permissions".into());
            }
            if has("--sandbox") {
                out.push("--sandbox".into());
            }
            push_pair(&mut out, "--gemini_dir", flag_value(args, &["--gemini_dir", "--gemini-dir"]));
            push_pair(&mut out, "--app_data_dir", flag_value(args, &["--app_data_dir", "--app-data-dir"]));
            for (i, a) in args.iter().enumerate() {
                if a == "--add-dir" {
                    if let Some(v) = args.get(i + 1) {
                        out.push("--add-dir".into());
                        out.push(v.clone());
                    }
                }
            }
        }
        "gemini" => {
            out.push("--acp".into());
            push_pair(&mut out, "-m", flag_value(args, &["-m", "--model"]));
            push_pair(&mut out, "--approval-mode", flag_value(args, &["--approval-mode"]));
        }
        "codebuddy" => {
            out.push("--acp".into());
            push_pair(&mut out, "--settings", flag_value(args, &["--settings"]));
            push_pair(&mut out, "--model", flag_value(args, &["--model", "-m"]));
            push_pair(&mut out, "--permission-mode", flag_value(args, &["--permission-mode"]));
            // 思考档（agents.rs 按绑定注入 --effort；--help 写明对 ACP 进程同样生效）
            push_pair(&mut out, "--effort", flag_value(args, &["--effort"]));
            if has("-y") || has("--dangerously-skip-permissions") {
                out.push("-y".into());
            }
        }
        "grok" => {
            out.push("agent".into());
            push_pair(&mut out, "-m", flag_value(args, &["-m", "--model"]));
            push_pair(&mut out, "--reasoning-effort", flag_value(args, &["--reasoning-effort", "--effort"]));
            let discuss = mode_from_args("grok", args).1;
            if !discuss
                && (has("--always-approve")
                    || has("--yolo")
                    || flag_value(args, &["--permission-mode"]) == Some("bypassPermissions"))
            {
                out.push("--always-approve".into());
            }
            out.push("--no-leader".into());
            out.push("stdio".into());
        }
        "cursor" => {
            // 全局旗标放在 acp 子命令前（2026-11-28 本机 cursor-agent 实测 --force / --yolo / --auto-review / --plan
            // 带上后 initialize 照常）；Cursor 没有 ACP 模式热切，这几档都靠重开带旗标，原先只传模型和沙箱
            push_pair(&mut out, "--model", flag_value(args, &["--model", "-m"]));
            push_pair(&mut out, "--sandbox", flag_value(args, &["--sandbox"]));
            if has("--plan") || flag_value(args, &["--mode"]) == Some("plan") {
                out.push("--plan".into());
            } else if has("--force") || has("-f") || has("--yolo") {
                out.push("--force".into());
            } else if has("--auto-review") {
                out.push("--auto-review".into());
            }
            out.push("acp".into());
        }
        "qwen" => {
            // `qwen --acp`（0.28.4 实测）：认证方式与权限档照传；接回走 session/load，不传 -r / --session-id；
            // 模型走 Mesa 注入的 OPENAI_MODEL 与系统设置文件，命令行带了 -m 才照传
            out.push("--acp".into());
            push_pair(&mut out, "--auth-type", flag_value(args, &["--auth-type"]));
            push_pair(&mut out, "--approval-mode", flag_value(args, &["--approval-mode"]));
            push_pair(&mut out, "--model", flag_value(args, &["--model", "-m"]));
            if has("-y") || has("--yolo") {
                out.push("--yolo".into());
            }
        }
        _ => {
            out.push("acp".into());
        }
    }
    out
}

/// pty_spawn 在起进程前调用（原生模式且这家支持、当前连接允许时）：返回 PTY 要起的程序（随包的 mesa_helper）、参数、要加的环境变量与旁路句柄。
/// `allowed` 负责连接级闸门（如 agy 仅对官方 Google 登录开放）。任一步不成就返回 None，调用方照旧按终端模式起
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare(
    agent: &str,
    tab_id: Option<&str>,
    cwd: &str,
    binary: &Path,
    args: &[String],
    resume: Option<&str>,
    fork: Option<&str>,
    effort: Option<&str>,
    allowed: bool,
) -> Option<(PathBuf, Vec<String>, Vec<(String, String)>, Prepared)> {
    if !allowed || !supported(agent) {
        return None;
    }
    let tab = tab_id.map(super::sanitize_tab).filter(|t| !t.is_empty())?;
    let helper = crate::image_gen::find_bundled_helper("stdio-bridge")?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let addr = listener.local_addr().ok()?;
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let (mode, discuss) = mode_from_args(agent, args);
    let expect_model = flag_value(args, &["-m", "--model"])
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(String::from);
    let bridge_args = acp_cli_args(agent, binary, args);
    let env = vec![
        ("CCODE_TAB_ID".to_string(), tab.clone()),
        (crate::stdio_bridge::ADDR_ENV.to_string(), addr.to_string()),
        (crate::stdio_bridge::TOKEN_ENV.to_string(), token.clone()),
    ];
    let prepared = Prepared {
        agent: agent.to_string(),
        tab_id: tab,
        kind: "acp",
        dir: None,
        hooks_log: None,
        qwen_events: None,
        replier: None,
        codex: None,
        opencode: None,
        sidecar: None,
        acp: Some(AcpPrep {
            listener,
            token,
            cwd: clean_cwd(cwd),
            resume: resume.map(String::from),
            fork: fork.map(String::from),
            mode,
            discuss,
            expect_model,
            expect_thinking: thinking_switch(effort),
            expect_effort: effort.map(|e| e.trim().to_lowercase()).filter(|e| !e.is_empty()),
            mcp_servers: json!([]),
        }),
        session: None,
    };
    Some((helper, bridge_args, env, prepared))
}

pub(super) fn write_line(stream: &Mutex<TcpStream>, msg: &Value) -> Result<(), String> {
    let mut s = stream.lock().map_err(|_| "实时通道已关闭")?;
    let mut line = msg.to_string();
    line.push('\n');
    s.write_all(line.as_bytes()).map_err(|e| format!("发不出去：{e}"))
}

pub(super) fn writer_of(ch: &Channel) -> Result<Arc<Mutex<TcpStream>>, String> {
    match ch.replier.lock().map_err(|_| "实时通道已关闭")?.as_ref() {
        Some(Replier::Acp { stream }) => Ok(stream.clone()),
        _ => Err("实时通道已断开".into()),
    }
}

/// 发请求等回包；返回整条回包
pub(super) fn call(ch: &Channel, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
    let writer = writer_of(ch)?;
    let (tx, rx) = mpsc::channel();
    let (id, msg) = {
        let mut st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        let (id, msg) = st.request(method, params);
        st.waiters.insert(id, tx);
        (id, msg)
    };
    let got = write_line(&writer, &msg).and_then(|_| {
        rx.recv_timeout(timeout).map_err(|e| match e {
            mpsc::RecvTimeoutError::Disconnected => format!("{method} 中途断开"),
            mpsc::RecvTimeoutError::Timeout => format!("{method} 没有回应"),
        })
    });
    if let Ok(mut st) = ch.acp.lock() {
        st.waiters.remove(&id);
    }
    got
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OpenErr {
    kind: &'static str,
    reason: String,
}

fn is_auth_error(reply: &Value, err_text: &str) -> bool {
    if reply.pointer("/error/code").and_then(Value::as_i64) == Some(-32000) {
        return true;
    }
    let lower = err_text.to_lowercase();
    lower.contains("auth")
        || lower.contains("unauthenticated")
        || lower.contains("not logged in")
        || lower.contains("login")
}

fn classify_rpc_open_error(reply: &Value, err_text: &str, compat_prefix: &str, compat_suffix: &str) -> OpenErr {
    if is_auth_error(reply, err_text) {
        OpenErr {
            kind: "auth",
            reason: "还没登录：请在终端里登录后再试".into(),
        }
    } else {
        OpenErr {
            kind: "compat",
            reason: format!("{compat_prefix}（{err_text}），{compat_suffix}"),
        }
    }
}

/// initialize 回包怎么处理（纯函数，单测钉住）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InitVerdict {
    /// 协商成了，后续按这一版走
    Use(u64),
    /// 用这一版重新 initialize
    Retry(u64),
    /// 已是回落版本仍报错：原样交给 classify_rpc_open_error
    Fail,
}

/// 规格（v2 initialization.mdx「Version negotiation」）：对方选「不高于请求的最高一版」，并按选定版本的形状回包；
/// 一版都不认才报错（-32022），此时连接仍未初始化，可以换低版本再发。所以：
/// - 成功回包报 2 且是 v2 形状（带 `info`）→ v2；
/// - 其余成功回包一律按 v1 走（v1 家对 v2 请求本就回 1；t3code 记 Antigravity 曾报 2 却回 v1 形状，按形状认；
///   没给版本或给了怪值时沿用写死 v1 时的放行口径）。不重发 initialize：v1 家可能不接受重复初始化（规格 Repeating Initialization），
///   而 Mesa 声明的客户端能力全为 false，按 v2 请求被 v1 家读丢的只有这些；
/// - 报错时还没回落就用 v1 重新初始化，已是 v1 仍报错交给 classify_rpc_open_error
pub(crate) fn negotiate(requested: u64, reply: &Value) -> InitVerdict {
    if reply.get("error").is_some() {
        return if requested > ACP_FALLBACK_VERSION { InitVerdict::Retry(ACP_FALLBACK_VERSION) } else { InitVerdict::Fail };
    }
    let reported = reply.pointer("/result/protocolVersion").and_then(Value::as_u64);
    let v2_shape = reply.pointer("/result/info").is_some_and(Value::is_object);
    if requested >= 2 && reported == Some(2) && v2_shape {
        InitVerdict::Use(2)
    } else {
        InitVerdict::Use(ACP_FALLBACK_VERSION)
    }
}

/// v2 请求按 t3code 的做法同时带 v1 的 clientCapabilities / clientInfo：只认 v1 的家照样读得到自己那几个字段
fn initialize_params(version: u64) -> Value {
    let mut p = json!({
        "protocolVersion": version,
        // elicitation：不声明的话，Kimi / Qwen 的提问会改走普通审批，点「允许」等于替人选了第一项（见 ask.rs）
        "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false, "elicitation": { "form": {} },
            // Kimi 据此把重试、审批复核不可用一类的话单独发（extras::acp_status），不混进正文
            "session": { "notices": {} },
            // CodeBuddy 据此广播终端的开始与退出（后台任务的真实状态，extras.rs）；其余家不认就忽略
            // question：不声明就不给模型提问工具（ask.rs）
            "_meta": { "codebuddy.ai": { "terminalOutput": true, "question": true } } },
        "clientInfo": { "name": "mesa", "title": "Mesa", "version": env!("CARGO_PKG_VERSION") }
    });
    if version >= 2 {
        // v2：info 必填（name + version），capabilities 里不声明终端登录（Mesa 不接）
        p["info"] = json!({ "name": "mesa", "version": env!("CARGO_PKG_VERSION") });
        p["capabilities"] = json!({ "elicitation": { "form": {} } });
    }
    p
}

/// 这家在 initialize 里列了某个登录方式（v1 `authMethods[].id`，v2 改叫 `methodId`）
fn offers_auth(init: &Value, protocol: u64, method: &str) -> bool {
    let key = if protocol >= 2 { "methodId" } else { "id" };
    init.pointer("/result/authMethods")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(|m| m.get(key).and_then(Value::as_str) == Some(method)))
}

/// 登录请求：v1 `authenticate`，v2 改名 `auth/login`（参数同为 methodId）
fn auth_method(protocol: u64) -> &'static str {
    if protocol >= 2 { "auth/login" } else { "authenticate" }
}

/// initialize 协商结果是否声明支持图片多模态块（v1 agentCapabilities.promptCapabilities.image / v2 capabilities.prompt.image）
pub(crate) fn supports_image_prompt(init: &Value, protocol: u64) -> bool {
    if protocol >= 2 {
        init.pointer("/result/capabilities/prompt/image")
            .or_else(|| init.pointer("/result/capabilities/promptCapabilities/image"))
            .or_else(|| init.pointer("/result/agentCapabilities/promptCapabilities/image"))
            .and_then(Value::as_bool)
            == Some(true)
    } else {
        init.pointer("/result/agentCapabilities/promptCapabilities/image")
            .and_then(Value::as_bool)
            == Some(true)
    }
}

/// 能不能接回旧会话：v1 看 `agentCapabilities.loadSession`；v2 去掉了这个标记，
/// `capabilities.session` 在就表示 list / resume / close 是基线能力（迁移清单 Clients 第 2 条）
fn can_resume(init: &Value, protocol: u64) -> bool {
    if protocol >= 2 {
        init.pointer("/result/capabilities/session").is_some_and(Value::is_object)
    } else {
        init.pointer("/result/agentCapabilities/loadSession").and_then(Value::as_bool) == Some(true)
    }
}

/// 接回旧会话：v1 `session/load`（先逐条回放历史）；v2 删掉了 load，改 `session/resume`。
/// Mesa 的正文读这家自己写的会话文件、回放本来就丢掉，所以 v2 不带 replayFrom、不要回放
fn resume_request_with_mcp(protocol: u64, sid: &str, cwd: &str, mcp_servers: &Value) -> (&'static str, Value) {
    if protocol >= 2 {
        ("session/resume", json!({ "sessionId": sid, "cwd": cwd, "mcpServers": mcp_servers }))
    } else {
        ("session/load", json!({ "sessionId": sid, "cwd": cwd, "mcpServers": mcp_servers }))
    }
}

/// 选项值的配置请求：v1 不带 type 即按 id 取值；v2 必须写 `type: "id"`
pub(super) fn config_params(protocol: u64, sid: &str, config_id: &str, value: &str) -> Value {
    let mut p = json!({ "sessionId": sid, "configId": config_id, "value": value });
    if protocol >= 2 {
        p["type"] = json!("id");
    }
    p
}

/// v2 的会话模式不再走 session/set_mode，而是 configOptions 里 category = "mode" 的那一项
fn mode_config_id(opened: &Value) -> Option<String> {
    opened
        .pointer("/result/configOptions")
        .and_then(Value::as_array)?
        .iter()
        .find(|o| o.get("category").and_then(Value::as_str) == Some("mode"))
        .and_then(|o| o.get("configId").or_else(|| o.get("id")))
        .and_then(Value::as_str)
        .map(String::from)
}

/// 切权限模式的请求：v1 `session/set_mode`；v2 只能改 mode 那个配置项，没有就做不到
fn mode_request(protocol: u64, sid: &str, mode: &str, mode_config: Option<&str>) -> Option<(&'static str, Value)> {
    if protocol >= 2 {
        mode_config.map(|id| ("session/set_config_option", config_params(protocol, sid, id, mode)))
    } else {
        Some(("session/set_mode", json!({ "sessionId": sid, "modeId": mode })))
    }
}

/// v2 的审批请求不再带 toolCall，而是必填 title（提示文字）+ 可选 subject：
/// `tool_call` 主体里是工具调用补丁，`command` 主体里是命令与 cwd。这里整理回 v1 形状，后面的判定与审批卡照旧
pub(crate) fn normalize_permission(params: &Value, protocol: u64) -> Value {
    if protocol < 2 {
        return params.clone();
    }
    let title = params.get("title").cloned().unwrap_or(Value::Null);
    let subject = params.get("subject").unwrap_or(&Value::Null);
    let call = match subject.get("type").and_then(Value::as_str) {
        Some("tool_call") => {
            let mut c = subject.get("toolCall").cloned().unwrap_or_else(|| json!({}));
            if c.get("title").and_then(Value::as_str).is_none_or(|t| t.trim().is_empty()) {
                c["title"] = title;
            }
            c
        }
        Some("command") => json!({
            "toolCallId": subject.get("toolCallId").cloned().unwrap_or(Value::Null),
            "kind": "execute",
            "title": title,
            "rawInput": { "command": subject.get("command").cloned().unwrap_or(Value::Null), "cwd": subject.get("cwd").cloned().unwrap_or(Value::Null) },
        }),
        // 没有或认不出的主体：只有提示文字，按规格给通用审批卡
        _ => json!({ "title": title }),
    };
    let mut out = params.clone();
    out["toolCall"] = call;
    out
}

/// v2 的一轮不以 session/prompt 回包结束（回包只确认消息收下了），而以 `state_update` 的 idle 结束；
/// stopReason 为 null 按 end_turn，`error` 按失败并带上 error.message（脱敏）。不是 idle 返回 None
pub(crate) fn idle_end_events(update: &Value) -> Option<Vec<ChannelEvent>> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("state_update")
        || update.get("state").and_then(Value::as_str) != Some("idle")
    {
        return None;
    }
    let stop = update.get("stopReason").and_then(Value::as_str).unwrap_or("end_turn");
    if stop == "error" {
        let msg = update.pointer("/error/message").and_then(Value::as_str).unwrap_or("这一轮出错了");
        return Some(vec![
            ChannelEvent::TurnEnd { reason: Some("failed".into()) },
            ChannelEvent::ErrorDetail(crate::sessions::redact_sensitive_text(msg)),
        ]);
    }
    Some(vec![ChannelEvent::TurnEnd { reason: Some(stop.to_string()) }])
}

pub(super) fn error_text(reply: &Value) -> Option<String> {
    reply.get("error").map(|e| {
        let text = e.get("message").and_then(Value::as_str).unwrap_or("请求被拒绝");
        crate::sessions::redact_sensitive_text(text)
    })
}

/// 旁路线程：等桥连回来、核对令牌，开会话，然后一直读
pub(crate) fn run(ch: Arc<Channel>, prep: AcpPrep) {
    let AcpPrep { listener, token, cwd, resume, fork, mode, discuss, expect_model, expect_thinking, expect_effort, mcp_servers } = prep;
    let Some(stream) = accept(&ch, &listener, &token) else {
        if !ch.stop.load(Ordering::Acquire) {
            let reason = "原生协议启动超时，已自动改用兼容模式继续".to_string();
            feed(
                &ch,
                vec![
                    ChannelEvent::NativeFallback { kind: "compat", reason: reason.clone() },
                    ChannelEvent::Notice(reason),
                ],
            );
            std::thread::sleep(Duration::from_millis(250));
        }
        super::disconnect(&ch);
        return;
    };
    drop(listener);
    let Ok(read_half) = stream.try_clone() else {
        super::disconnect(&ch);
        return;
    };
    let writer = Arc::new(Mutex::new(stream));
    if let Ok(mut r) = ch.replier.lock() {
        *r = Some(Replier::Acp { stream: writer.clone() });
    }
    if let Ok(mut st) = ch.acp.lock() {
        st.discuss = discuss;
        st.agent = ch.tracker.lock().map(|t| t.snap.agent.clone()).unwrap_or_default();
    }
    let reader = {
        let ch = ch.clone();
        let writer = writer.clone();
        std::thread::spawn(move || read_loop(&ch, &writer, read_half))
    };
    match open_session(
        &ch,
        &cwd,
        resume.as_deref(),
        fork.as_deref(),
        mode,
        expect_model.as_deref(),
        expect_thinking,
        expect_effort.as_deref(),
        &mcp_servers,
    ) {
        Ok(()) => {
            context_usage::poll_total(&ch);
            if ch.acp.lock().is_ok_and(|s| s.agent == "qwen") {
                goal::refresh(&ch);
            }
        }
        Err(err) => {
            feed(
                &ch,
                vec![
                    ChannelEvent::NativeFallback { kind: err.kind, reason: err.reason.clone() },
                    ChannelEvent::Notice(err.reason),
                ],
            );
            // 等 flusher（150ms 间隔）把回落快照送达前端，再关连接让桥和 CLI 退出
            std::thread::sleep(Duration::from_millis(250));
            if let Ok(s) = writer.lock() {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
        }
    }
    let _ = reader.join();
    super::disconnect(&ch);
}

pub(super) fn accept(ch: &Channel, listener: &TcpListener, token: &str) -> Option<TcpStream> {
    listener.set_nonblocking(true).ok()?;
    let deadline = Instant::now() + ACCEPT_TIMEOUT;
    while Instant::now() < deadline && !ch.stop.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((stream, peer)) if peer.ip().is_loopback() => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut first = String::new();
                let ok = BufReader::new(stream.try_clone().ok()?).read_line(&mut first).is_ok()
                    && constant_eq(first.trim_end_matches(['\r', '\n']), token);
                let _ = stream.set_read_timeout(None);
                if ok {
                    let _ = stream.set_nodelay(true);
                    return Some(stream);
                }
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(30)),
            Err(_) => return None,
        }
    }
    None
}

fn constant_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// 分叉：把旧会话整段复制成新会话（旧的不动），返回新会话 id 与带配置的那份回包。2026-12-24 本机假网关实测
/// 「另起一个进程分叉」，历史都带过去、原对话接着聊也不串：
/// - 握手里声明了 fork 的（Kimi 2.11、Qwen 0.31、Antigravity）走协议的 `session/fork`，回包就带配置；
/// - Grok 1.0.116 走自家的 `_x.ai/session/fork`，复制完再载入新会话；
/// - CodeBuddy 2.191 走自家的 `_codebuddy.ai/conversations/fork`，只认本连接正开着的会话，要先载入原会话。
fn fork_session(
    ch: &Channel,
    agent: &str,
    init: &Value,
    protocol: u64,
    from: &str,
    cwd: &str,
    mcp_servers: &Value,
) -> Result<(String, Value), String> {
    let ask = |method: &str, params: Value| -> Result<Value, String> {
        let r = call(ch, method, params, CALL_TIMEOUT)?;
        match error_text(&r) {
            Some(e) => Err(e),
            None => Ok(r),
        }
    };
    // 载入时会重放整段历史，那些不是眼下发生的事
    let load = |sid: &str| {
        let loading = |on: bool| {
            if let Ok(mut st) = ch.acp.lock() {
                st.loading = on;
            }
        };
        loading(true);
        let (method, params) = resume_request_with_mcp(protocol, sid, cwd, mcp_servers);
        let r = ask(method, params);
        loading(false);
        r
    };
    let new_id = |r: &Value, key: &str| {
        r.pointer(&format!("/result/{key}")).and_then(Value::as_str).map(String::from).ok_or("没有给出新会话编号".to_string())
    };
    if can_fork(init) {
        let r = ask("session/fork", json!({ "sessionId": from, "cwd": cwd, "mcpServers": mcp_servers }))?;
        return Ok((new_id(&r, "sessionId")?, r));
    }
    let id = match agent {
        "grok" => {
            let params = json!({ "sourceSessionId": from, "sourceCwd": cwd, "newCwd": cwd });
            new_id(&ask("_x.ai/session/fork", params)?, "newSessionId")?
        }
        "codebuddy" => {
            load(from)?;
            new_id(&ask("_codebuddy.ai/conversations/fork", json!({ "sessionId": from }))?, "sessionId")?
        }
        _ => return Err("这一版不支持分叉".into()),
    };
    let r = load(&id)?;
    Ok((id, r))
}

/// 握手里声明了会话分叉（v1 `agentCapabilities.sessionCapabilities.fork`，v2 `capabilities.session.fork`）
fn can_fork(init: &Value) -> bool {
    ["/result/agentCapabilities/sessionCapabilities/fork", "/result/capabilities/session/fork"]
        .iter()
        .any(|p| init.pointer(p).is_some_and(|v| !v.is_null() && v != &json!(false)))
}

#[allow(clippy::too_many_arguments)]
fn open_session(
    ch: &Channel,
    cwd: &str,
    resume: Option<&str>,
    fork: Option<&str>,
    mode: Option<&'static str>,
    expect_model: Option<&str>,
    expect_thinking: Option<&str>,
    expect_effort: Option<&str>,
    mcp_servers: &Value,
) -> Result<(), OpenErr> {
    let compat_err = |prefix: &str, e: String, suffix: &str| OpenErr {
        kind: "compat",
        reason: format!("{prefix}（{e}），{suffix}"),
    };
    // 先按 v2 发起；对方回 v1 就按 v1 走，报错（或回了 Mesa 不认的版本）就用 v1 重新初始化。
    // 超时 / 断开不重试：那是进程没起来，不是版本不合
    let mut version = ACP_PREFERRED_VERSION;
    let (init, protocol) = loop {
        let init = call(ch, "initialize", initialize_params(version), CALL_TIMEOUT)
            .map_err(|e| compat_err("原生协议没连上", e, "已自动改用兼容模式继续"))?;
        match negotiate(version, &init) {
            InitVerdict::Use(v) => break (init, v),
            InitVerdict::Retry(v) => version = v,
            InitVerdict::Fail => {
                let e = error_text(&init).unwrap_or_else(|| "请求被拒绝".into());
                return Err(classify_rpc_open_error(&init, &e, "原生协议没连上", "已自动改用兼容模式继续"));
            }
        }
    };
    let supports_image = supports_image_prompt(&init, protocol);
    if let Ok(mut st) = ch.acp.lock() {
        st.protocol = protocol;
        st.cwd = cwd.to_string();
        st.supports_image = supports_image;
    }
    let agent = ch.acp.lock().map(|s| s.agent.clone()).unwrap_or_default();
    // Cursor ACP 2026.11 实测：session/new 前须先用本机已登录凭证跑一次 authenticate(cursor_login)
    if agent == "cursor" && offers_auth(&init, protocol, "cursor_login") {
        let auth = call(ch, auth_method(protocol), json!({ "methodId": "cursor_login" }), CALL_TIMEOUT)
            .map_err(|e| compat_err("原生协议登录检查失败", e, "已自动改用兼容模式继续"))?;
        if error_text(&auth).is_some() {
            return Err(OpenErr {
                kind: "auth",
                reason: "还没登录：请在终端里登录后再试".into(),
            });
        }
    }
    let can_load = can_resume(&init, protocol);
    let opened: Value;
    let sid = match resume {
        None if fork.is_some() => {
            let (id, r) = fork_session(ch, &agent, &init, protocol, fork.unwrap_or_default(), cwd, mcp_servers)
                .map_err(|e| compat_err("原生模式没能分叉这段对话", e, "已自动改用兼容模式继续"))?;
            opened = r;
            id
        }
        Some(id) if can_load => {
            if let Ok(mut st) = ch.acp.lock() {
                st.loading = true;
            }
            let (method, params) = resume_request_with_mcp(protocol, id, cwd, mcp_servers);
            let r = call(ch, method, params, CALL_TIMEOUT);
            if let Ok(mut st) = ch.acp.lock() {
                st.loading = false;
            }
            let r = r.map_err(|e| compat_err("原生模式没接回这段对话", e, "已自动改用兼容模式接回"))?;
            if let Some(e) = error_text(&r) {
                return Err(classify_rpc_open_error(&r, &e, "原生模式没接回这段对话", "已自动改用兼容模式接回"));
            }
            opened = r;
            id.to_string()
        }
        Some(_) => {
            return Err(OpenErr {
                kind: "compat",
                reason: "这一版不支持在原生模式下接回旧对话，已自动改用兼容模式接回".into(),
            });
        }
        None => {
            let r = call(ch, "session/new", json!({ "cwd": cwd, "mcpServers": mcp_servers }), CALL_TIMEOUT)
                .map_err(|e| compat_err("原生模式没开成会话", e, "已自动改用兼容模式继续"))?;
            if let Some(e) = error_text(&r) {
                return Err(classify_rpc_open_error(&r, &e, "原生模式没开成会话", "已自动改用兼容模式继续"));
            }
            let id = r
                .pointer("/result/sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| OpenErr {
                    kind: "compat",
                    reason: "原生模式没开成会话（没有会话 id），已自动改用兼容模式继续".into(),
                })?
                .to_string();
            opened = r;
            id
        }
    };
    let mode_config = mode_config_id(&opened);
    let mut cfg = extract_native_config(&opened, protocol);
    if let Ok(mut st) = ch.acp.lock() {
        st.session = Some(sid.clone());
        st.mode_config = mode_config.clone();
        st.kimi_swapped = agent == "kimi" && kimi_modes_swapped(&opened);
        apply_acp_config(&mut st, &cfg);
    }
    let path = find_transcript(&agent, &sid);
    if let Ok(mut st) = ch.acp.lock() {
        st.transcript = path.clone();
    }
    let mut open_events = vec![
        ChannelEvent::Connected,
        ChannelEvent::Extras(extras::ExtrasPatch::CanSteer(steer::supported(&agent))),
        ChannelEvent::Session { id: sid.clone(), path, source: resume.map(|_| "resume".to_string()) },
    ];
    if let Some(all) = opened.pointer("/result/configOptions").and_then(Value::as_array) {
        open_events.push(session_options::from_config_options(all));
    }
    if let Some(dto) = cfg.to_dto() {
        open_events.push(ChannelEvent::NativeConfig(dto));
    }
    feed(ch, open_events);
    let swapped = ch.acp.lock().is_ok_and(|s| s.kimi_swapped);
    let started = mode.map(|m| kimi_mode(m, swapped)).or_else(|| opened.pointer("/result/modes/currentModeId").and_then(Value::as_str));
    if let Some(ev) = started.and_then(|m| ch.acp.lock().ok().map(|s| tier_event(&s, m))) {
        feed(ch, vec![ev]);
    }
    if let Some(mode) = mode.map(|m| kimi_mode(m, swapped)) {
        match mode_request(protocol, &sid, mode, mode_config.as_deref()) {
            Some((method, params)) => match call(ch, method, params, CALL_TIMEOUT) {
                Ok(r) => {
                    if let Some(e) = error_text(&r) {
                        feed(ch, vec![ChannelEvent::Notice(format!("没切到对应的权限档：{e}"))]);
                    }
                }
                Err(e) => feed(ch, vec![ChannelEvent::Notice(format!("没切到对应的权限档：{e}"))]),
            },
            None => feed(ch, vec![ChannelEvent::Notice("没切到对应的权限档：这家没给出模式配置项".into())]),
        }
    }
    // 还没换成 configOptions 的家（ACP v1 早期的 models + session/set_model；v2 已删掉这对）：模型照样核对
    if protocol < 2 && !has_config(&opened, "model") {
        match models_check(&opened, expect_model) {
            ModelCheck::Fine => {}
            ModelCheck::Switch(want) => {
                let r = call(ch, "session/set_model", json!({ "sessionId": sid, "modelId": want }), CALL_TIMEOUT);
                if let Some(e) = r.as_ref().err().cloned().or_else(|| r.as_ref().ok().and_then(error_text)) {
                    feed(ch, vec![ChannelEvent::Notice(format!("没能换成 Mesa 选的模型 {want}：{e}"))]);
                } else {
                    cfg.current_model = clean_model_value(&want);
                }
            }
            ModelCheck::Missing { want, current } => {
                feed(ch, vec![ChannelEvent::Notice(format!("这次可选的模型里没有 Mesa 选的 {want}，正在用 {current}"))]);
            }
        }
    }
    // agy 的思考档配置项叫 thought_level（设计稿 §2.3），取值未实测：给了 Mesa 这一档就切，没给不提示
    let agy_level = (agent == "agy").then_some(expect_effort).flatten();
    // qwen 的思考档配置项叫 reasoning_effort（0.28.4：none / default / low / medium / high / xhigh …），同样不提示缺档
    let qwen_level = (agent == "qwen").then(|| qwen_effort(expect_effort)).flatten();
    // 切换模式后核对模型与思考档（设计稿公共件 3）：会话报的当前值不是 Mesa 选的，能改就改过来，改不了就说一声
    for (id, want, what) in [
        ("model", expect_model, "模型"),
        ("thinking", expect_thinking, "思考档"),
        ("thought_level", agy_level, "思考档"),
        ("reasoning_effort", qwen_level, "思考档"),
    ] {
        match config_check(&opened, id, want) {
            ModelCheck::Missing { .. } if id == "thought_level" || id == "reasoning_effort" => {}
            ModelCheck::Fine => {}
            ModelCheck::Switch(want) => {
                match call(ch, "session/set_config_option", config_params(protocol, &sid, id, &want), CALL_TIMEOUT) {
                    Ok(r) => {
                        if let Some(e) = error_text(&r) {
                            feed(ch, vec![ChannelEvent::Notice(format!("没能换成 Mesa 选的{what} {want}：{e}"))]);
                        } else if let Some(arr) = r.pointer("/result/configOptions").and_then(Value::as_array) {
                            cfg.merge_config_options(arr);
                            feed(ch, vec![session_options::from_config_options(arr)]);
                        } else if id == "model" {
                            cfg.current_model = clean_model_value(&want);
                        } else {
                            cfg.current_effort = Some(want.clone());
                        }
                    }
                    Err(e) => feed(ch, vec![ChannelEvent::Notice(format!("没能换成 Mesa 选的{what} {want}：{e}"))]),
                }
            }
            ModelCheck::Missing { want, current } => {
                feed(ch, vec![ChannelEvent::Notice(format!("这次可选的{what}里没有 Mesa 选的 {want}，正在用 {current}"))]);
            }
        }
    }
    if let Ok(mut st) = ch.acp.lock() {
        apply_acp_config(&mut st, &cfg);
    }
    if let Some(dto) = cfg.to_dto() {
        feed(ch, vec![ChannelEvent::NativeConfig(dto)]);
    }
    Ok(())
}

/// Mesa 的思考档 → qwen 的 reasoning_effort 取值（0.28.4：none / default / low / medium / high / xhigh …）；认不出不核对
pub(crate) fn qwen_effort(effort: Option<&str>) -> Option<&'static str> {
    match effort?.trim().to_lowercase().as_str() {
        "off" | "none" | "disabled" => Some("none"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" => Some("xhigh"),
        _ => None,
    }
}

/// qwen 两项「总是允许」都写进 Qwen 的设置（0.28.4 实测没有只管本会话的）：只留写进项目设置的那一项，
/// 写进用户全局设置的那一项不给（范围太大，也不该由聊天卡一键改全局）
const QWEN_ALWAYS_USER: &str = "proceed_always_user";

/// 「总是允许」那一项在卡上怎么说：多数家的 allow_always 只管本会话；qwen 照实写「这个项目里都允许：<规则>」
/// （规则取自选项名「Always Allow in project: echo *」冒号后那段）。没有 allow_always 返回 None
pub(crate) fn always_label(agent: &str, params: &Value) -> Option<String> {
    let opts = params.get("options").and_then(Value::as_array)?;
    let always = opts.iter().filter(|o| o.get("kind").and_then(Value::as_str) == Some("allow_always"));
    if agent == "qwen" {
        let o = always
            .into_iter()
            .find(|o| o.get("optionId").and_then(Value::as_str) != Some(QWEN_ALWAYS_USER))?;
        let rule = o
            .get("name")
            .and_then(Value::as_str)
            .and_then(|n| n.split_once(": ").map(|(_, r)| r.trim()))
            .filter(|r| !r.is_empty());
        return Some(match rule {
            Some(r) => format!("这个项目里都允许：{r}"),
            None => "这个项目里都允许".into(),
        });
    }
    always.into_iter().next().map(|_| "本会话都允许".into())
}

/// 这家审批请求里可选的项（qwen 去掉写全局设置的那一项，见 QWEN_ALWAYS_USER）
fn options_for(agent: &str, params: &Value) -> Vec<(String, String)> {
    let mut opts = permission_options(params);
    if agent == "qwen" {
        // restore_previous：方案开工后回到「之前那档」，之前是哪档由它说了算；一律回到每次问，要放宽由 Mesa 接着设
        opts.retain(|(id, _)| id != QWEN_ALWAYS_USER && id != "restore_previous");
    }
    opts
}

/// Mesa 的思考档（启动选择 / 绑定策略）→ ACP 的 thinking 开关；认不出（如策略占位）不核对
pub(crate) fn thinking_switch(effort: Option<&str>) -> Option<&'static str> {
    match effort?.trim().to_lowercase().as_str() {
        "off" | "none" | "disabled" | "false" | "0" => Some("off"),
        "on" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "enabled" | "true" => Some("on"),
        _ => None,
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum ModelCheck {
    Fine,
    Switch(String),
    Missing { want: String, current: String },
}

/// 过滤 Kimi 经环境变量注入模型时的占位符（不是实际模型名）
fn clean_model_value(v: &str) -> Option<String> {
    let t = v.trim();
    if t.is_empty() || t == "__kimi_env_model__" {
        None
    } else {
        Some(t.to_string())
    }
}

/// 展平 configOptions[].options（兼容扁平选项数组与按 group 分组的 options 嵌套数组）
fn collect_option_values(opt: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let Some(arr) = opt.get("options").and_then(Value::as_array) else { return out };
    for item in arr {
        if let Some(v) = item.get("value").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            if !out.iter().any(|x| x == v) {
                out.push(v.to_string());
            }
        } else if let Some(sub) = item.get("options").and_then(Value::as_array) {
            for s in sub {
                if let Some(v) = s.get("value").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    if !out.iter().any(|x| x == v) {
                        out.push(v.to_string());
                    }
                }
            }
        }
    }
    out
}

#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct AcpConfigInfo {
    pub(crate) mode_config: Option<String>,
    pub(crate) model_config: Option<String>,
    pub(crate) has_legacy_models: bool,
    pub(crate) offered_models: Vec<String>,
    pub(crate) effort_config: Option<(String, Vec<String>)>,
    pub(crate) current_model: Option<String>,
    pub(crate) current_effort: Option<String>,
}

impl AcpConfigInfo {
    pub(crate) fn merge_config_options(&mut self, options: &[Value]) {
        for o in options {
            let Some(cid) = config_id_of(o) else { continue };
            let cat = o.get("category").and_then(Value::as_str).unwrap_or("");
            if cat == "mode" {
                self.mode_config = Some(cid.to_string());
            }
            if cat == "model" || cid == "model" {
                self.model_config = Some(cid.to_string());
                self.current_model = o.get("currentValue").and_then(Value::as_str).and_then(clean_model_value);
                self.offered_models = collect_option_values(o)
                    .into_iter()
                    .filter_map(|v| clean_model_value(&v))
                    .collect();
            } else if cat == "thought_level" || matches!(cid, "thought_level" | "reasoning_effort" | "thinking") {
                let vals = collect_option_values(o);
                self.current_effort = o
                    .get("currentValue")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                self.effort_config = Some((cid.to_string(), vals));
            }
        }
    }

    pub(crate) fn to_dto(&self) -> Option<NativeConfigDto> {
        let can_set_model = (self.model_config.is_some() || self.has_legacy_models) && !self.offered_models.is_empty();
        let (can_set_effort, effort_options) = match &self.effort_config {
            Some((_, opts)) if !opts.is_empty() => (true, opts.clone()),
            _ => (false, Vec::new()),
        };
        if !can_set_model
            && !can_set_effort
            && self.current_model.is_none()
            && self.current_effort.is_none()
        {
            return None;
        }
        Some(NativeConfigDto {
            model: self.current_model.clone(),
            models: self.offered_models.clone(),
            can_set_model,
            effort: self.current_effort.clone(),
            effort_options,
            can_set_effort,
        })
    }
}

/// 从 `session/new` / `session/load` / `session/resume` 回包解析原生模型与思考档配置（纯函数）
pub(crate) fn extract_native_config(opened: &Value, protocol: u64) -> AcpConfigInfo {
    let mut info = AcpConfigInfo::default();
    if let Some(arr) = opened.pointer("/result/configOptions").and_then(Value::as_array) {
        info.merge_config_options(arr);
    }
    if protocol < 2 && info.model_config.is_none() {
        if let Some(models) = opened.pointer("/result/models") {
            info.has_legacy_models = true;
            info.current_model = models
                .get("currentModelId")
                .and_then(Value::as_str)
                .and_then(clean_model_value);
            info.offered_models = models
                .get("availableModels")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("modelId").and_then(Value::as_str).and_then(clean_model_value))
                        .collect()
                })
                .unwrap_or_default();
        }
    }
    info
}

fn apply_acp_config(st: &mut AcpState, info: &AcpConfigInfo) {
    if let Some(m) = &info.mode_config {
        st.mode_config = Some(m.clone());
    }
    st.model_config = info.model_config.clone();
    st.has_legacy_models = info.has_legacy_models;
    st.offered_models = info.offered_models.clone();
    st.effort_config = info.effort_config.clone();
    st.current_model = info.current_model.clone();
    st.current_effort = info.current_effort.clone();
}

fn config_from_state(st: &AcpState) -> AcpConfigInfo {
    AcpConfigInfo {
        mode_config: st.mode_config.clone(),
        model_config: st.model_config.clone(),
        has_legacy_models: st.has_legacy_models,
        offered_models: st.offered_models.clone(),
        effort_config: st.effort_config.clone(),
        current_model: st.current_model.clone(),
        current_effort: st.current_effort.clone(),
    }
}

/// 将 Mesa 的思考档（"" / "off" / "low" / "medium" / "high" / "xhigh" / "max"）映射为 ACP configOption 的可选值（纯函数）
pub(crate) fn resolve_acp_effort_value(config_id: &str, offered: &[String], effort: &str) -> Option<String> {
    let trimmed = effort.trim();
    let find_ci = |target: &str| offered.iter().find(|o| o.eq_ignore_ascii_case(target)).cloned();
    if trimmed.is_empty() {
        return find_ci("default");
    }
    if let Some(hit) = find_ci(trimmed) {
        return Some(hit);
    }
    if config_id == "thinking" {
        if let Some(sw) = thinking_switch(Some(trimmed)) {
            if let Some(hit) = find_ci(sw) {
                return Some(hit);
            }
        }
    }
    if config_id == "reasoning_effort" {
        if let Some(q) = qwen_effort(Some(trimmed)) {
            if let Some(hit) = find_ci(q) {
                return Some(hit);
            }
        }
    }
    match trimmed.to_lowercase().as_str() {
        "off" | "none" | "disabled" => find_ci("none").or_else(|| find_ci("off")),
        _ => None,
    }
}

/// 配置项的编号：v1 叫 `id`，v2 改叫 `configId`
pub(super) fn config_id_of(o: &Value) -> Option<&str> {
    o.get("configId").or_else(|| o.get("id")).and_then(Value::as_str)
}

fn has_config(opened: &Value, id: &str) -> bool {
    opened
        .pointer("/result/configOptions")
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(|o| config_id_of(o) == Some(id)))
}

/// ACP 早期的模型列表（`result.models.currentModelId` / `availableModels[].modelId`）vs Mesa 选的（纯函数）
pub(crate) fn models_check(opened: &Value, want: Option<&str>) -> ModelCheck {
    let (Some(want), Some(models)) = (want, opened.pointer("/result/models")) else {
        return ModelCheck::Fine;
    };
    let current = models.get("currentModelId").and_then(Value::as_str).unwrap_or("");
    if current == want {
        return ModelCheck::Fine;
    }
    let offered = models
        .get("availableModels")
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(|m| m.get("modelId").and_then(Value::as_str) == Some(want)));
    if offered {
        ModelCheck::Switch(want.to_string())
    } else {
        ModelCheck::Missing { want: want.to_string(), current: current.to_string() }
    }
}

/// session/new|load 的回包里 configOptions 的某一项（model / thinking）vs Mesa 选的（纯函数）
pub(crate) fn config_check(opened: &Value, id: &str, want: Option<&str>) -> ModelCheck {
    let Some(want) = want else { return ModelCheck::Fine };
    let Some(opt) = opened
        .pointer("/result/configOptions")
        .and_then(Value::as_array)
        .and_then(|a| a.iter().find(|o| config_id_of(o) == Some(id)))
    else {
        return ModelCheck::Fine;
    };
    let current = opt.get("currentValue").and_then(Value::as_str).unwrap_or("");
    if current == want {
        return ModelCheck::Fine;
    }
    let offered = opt
        .get("options")
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(|o| o.get("value").and_then(Value::as_str) == Some(want)));
    if offered {
        ModelCheck::Switch(want.to_string())
    } else {
        ModelCheck::Missing { want: want.to_string(), current: current.to_string() }
    }
}

/// 按会话 id 查找各家 ACP 的会话文件本体（新会话第一轮之后才落盘；与 sessions/*.rs 同一落点）
fn find_transcript(agent: &str, sid: &str) -> Option<String> {
    let roots = crate::sessions::SessionRoots::current()?;
    find_transcript_in(agent, sid, &roots)
}

fn find_transcript_in(agent: &str, sid: &str, roots: &crate::sessions::SessionRoots) -> Option<String> {
    if sid.is_empty() || sid.contains(['/', '\\']) {
        return None;
    }
    match agent {
        // Kimi / Grok 的官方账号可以是隔离目录（KIMI_CODE_HOME / GROK_HOME 指向它，会话落在 <它>/sessions）：一并找
        "kimi" => {
            let mut dirs = vec![roots.kimi_code.join("sessions")];
            for (_, iso) in crate::official_accounts::all_isolated_roots("kimi") {
                dirs.push(iso.join("sessions"));
            }
            for sessions in dirs {
                let Ok(entries) = std::fs::read_dir(&sessions) else { continue };
                for e in entries.flatten() {
                    let p = e.path().join(sid).join("agents").join("main").join("wire.jsonl");
                    if p.is_file() {
                        return Some(p.to_string_lossy().into_owned());
                    }
                }
            }
            None
        }
        "agy" => {
            for root_info in crate::sessions::agy_data_roots(&roots.agy) {
                let root = root_info.root;
                let logs = root.join("brain").join(sid).join(".system_generated").join("logs");
                for name in ["transcript_full.jsonl", "transcript.jsonl"] {
                    let p = logs.join(name);
                    if p.is_file() {
                        return Some(p.to_string_lossy().into_owned());
                    }
                }
                if root.join("conversations").join(format!("{sid}.db")).is_file() {
                    return Some(format!("{}#{sid}", root.join("conversation_summaries.db").to_string_lossy()));
                }
            }
            None
        }
        "gemini" => {
            let short = &sid[..sid.len().min(8)];
            let mut dirs = vec![roots.gemini.join("tmp")];
            for (_, iso) in crate::official_accounts::all_isolated_roots("gemini") {
                dirs.push(iso.join(".gemini").join("tmp"));
            }
            for base in dirs {
                let Ok(slugs) = std::fs::read_dir(&base) else { continue };
                for slug in slugs.flatten() {
                    let Ok(chats) = std::fs::read_dir(slug.path().join("chats")) else { continue };
                    for f in chats.flatten() {
                        let name = f.file_name().to_string_lossy().into_owned();
                        if name.starts_with("session-")
                            && (name.ends_with(&format!("-{short}.jsonl")) || name.ends_with(&format!("-{short}.json")))
                            && f.path().is_file()
                        {
                            return Some(f.path().to_string_lossy().into_owned());
                        }
                    }
                }
            }
            None
        }
        "codebuddy" => {
            let mut dirs = vec![roots.codebuddy.join("projects")];
            for (_, iso) in crate::official_accounts::all_isolated_roots("codebuddy") {
                dirs.push(iso.join("projects"));
            }
            for base in dirs {
                let Ok(slugs) = std::fs::read_dir(&base) else { continue };
                for slug in slugs.flatten() {
                    let p = slug.path().join(format!("{sid}.jsonl"));
                    if p.is_file() {
                        return Some(p.to_string_lossy().into_owned());
                    }
                }
            }
            None
        }
        // qwen：`<root>/projects/<目录 slug>/chats/<sid>.jsonl`（0.28.4 ACP 探针实测，与终端模式同一处）
        "qwen" => {
            let Ok(slugs) = std::fs::read_dir(roots.qwen.join("projects")) else { return None };
            for slug in slugs.flatten() {
                let p = slug.path().join("chats").join(format!("{sid}.jsonl"));
                if p.is_file() {
                    return Some(p.to_string_lossy().into_owned());
                }
            }
            None
        }
        "grok" => {
            let mut dirs = vec![roots.grok.join("sessions")];
            for (_, iso) in crate::official_accounts::all_isolated_roots("grok") {
                dirs.push(iso.join("sessions"));
            }
            for sessions in dirs {
                let Ok(entries) = std::fs::read_dir(&sessions) else { continue };
                for e in entries.flatten() {
                    let p = e.path().join(sid).join("updates.jsonl");
                    if p.is_file() {
                        return Some(p.to_string_lossy().into_owned());
                    }
                }
            }
            None
        }
        "cursor" => {
            let projects = roots.cursor.join("projects");
            for e in std::fs::read_dir(&projects).ok()?.flatten() {
                let p = e.path().join("agent-transcripts").join(sid).join(format!("{sid}.jsonl"));
                if p.is_file() {
                    return Some(p.to_string_lossy().into_owned());
                }
            }
            None
        }
        _ => None,
    }
}

fn read_loop(ch: &Arc<Channel>, writer: &Arc<Mutex<TcpStream>>, stream: TcpStream) {
    // 按字节切行：一行非 UTF-8 杂音（Windows 上 CLI 偶尔漏到 stdout 的本地代码页文字）只跳过这一行，不断开整个会话
    let mut reader = BufReader::new(stream);
    let mut buf = Vec::new();
    while let Some(line) = crate::stdio_bridge::read_line_lossy(&mut reader, &mut buf) {
        if ch.stop.load(Ordering::Acquire) {
            break;
        }
        let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else { continue };
        if std::env::var("MESA_CHANNEL_DEBUG").is_ok() {
            eprintln!("acp← {}", msg.to_string().chars().take(300).collect::<String>());
        }
        handle(ch, writer, &msg);
    }
    // 桥断开时立刻释放所有等待回包的通道，避免 open_session 里的 call 干等 60 秒超时
    if let Ok(mut st) = ch.acp.lock() {
        st.waiters.clear();
    }
}

fn rpc_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn handle(ch: &Arc<Channel>, writer: &Mutex<TcpStream>, msg: &Value) {
    let method = msg.get("method").and_then(Value::as_str);
    let id = msg.get("id");
    match (method, id) {
        // 对我们请求的回包
        (None, Some(id)) => {
            let n = id.as_i64();
            let (waiter, was_prompt, v2, steered) = {
                let Ok(mut st) = ch.acp.lock() else { return };
                let waiter = n.and_then(|n| st.waiters.remove(&n));
                let was_prompt = n.is_some() && (st.prompt == n || (st.steer == n && st.prompt.is_none()));
                if n.is_some() && st.steer == n {
                    st.steer = None;
                }
                let v2 = st.protocol >= 2;
                if was_prompt {
                    st.prompt = None;
                    // v2 的成功回包只表示消息收下了，一轮由 idle 的 state_update 收；报错 = 没收下，这一轮就此结束
                    if v2 && msg.get("error").is_some() {
                        st.running = false;
                    }
                }
                (waiter, was_prompt, v2, st.steer.is_some())
            };
            if let Some(tx) = waiter {
                let _ = tx.send(msg.clone());
            }
            if was_prompt && (!v2 || msg.get("error").is_some()) {
                let mut events = prompt_end_events(msg);
                let revise = ch.acp.lock().ok().and_then(|mut s| s.after_turn.take());
                if revise.is_some() && msg.get("error").is_none() {
                    // CodeBuddy 把「方案先不开工」也报成取消；接着就要带意见再走一轮，不算停下
                    events = vec![ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }];
                }
                let stopped = msg.pointer("/result/stopReason").and_then(Value::as_str) != Some("end_turn");
                if let Some(ev) = refresh_transcript(ch) {
                    events.push(ev);
                }
                if steered {
                    // 插的话没赶上这一轮，自己成了新的一轮
                    events.push(ChannelEvent::TurnStart);
                }
                feed(ch, events);
                match revise {
                    Some(text) => steer::send_next(ch, &text),
                    None => steer::flush_leftover(ch, stopped),
                }
                context_usage::poll_total(ch);
                extras::poll_tasks(ch);
            }
        }
        // 对方的请求：只认审批与提问，别的一律回「不支持」（初始化时也没声明文件 / 终端能力）
        (Some(m), Some(id)) => {
            let p = msg.get("params").unwrap_or(&Value::Null);
            if let Some(ask) = ask::from_acp(m, id, p) {
                let call_id = p.get("toolCallId").or_else(|| p.pointer("/toolCall/toolCallId"));
                let call_id = call_id.and_then(Value::as_str).map(String::from);
                return ask::open(ch, rpc_key(id), call_id, "elicitation", ask);
            }
            if m == "craft/drainMidTurnQueue" {
                let _ = write_line(writer, &json!({ "jsonrpc": "2.0", "id": id, "result": steer::handover(ch) }));
                return;
            }
            if m != "session/request_permission" {
                if acp_ext::request(ch, writer, rpc_key(id), m, id, p) {
                    return;
                }
                let _ = write_line(
                    writer,
                    &json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Mesa 不支持这个请求" } }),
                );
                return;
            }
            let protocol = ch.acp.lock().map(|s| s.protocol).unwrap_or(0);
            let params = normalize_permission(msg.get("params").unwrap_or(&Value::Null), protocol);
            let options = permission_options(&params);
            let discuss = ch.acp.lock().map(|s| s.discuss).unwrap_or(false);
            // 写好方案问要不要开工：只讨论档也要交给人点，不是改动
            let plan = acp_ext::plan_exit(&params);
            if discuss && plan.is_none() && is_mutating(&params) {
                if is_safe_mesa_coord_command(&params) {
                    if let Some(opt) = pick_option(&options, "allow") {
                        let _ = write_line(writer, &selected(id, &opt));
                        return;
                    }
                }
                // 只讨论档：除无副作用的 Mesa 跨栏/看一眼工具外，要执行或改文件的一律拒，不交给人点。
                // 这家没给拒绝项也必须回包（按 ACP 回 cancelled），不然同步等审批结果的 CLI 永远卡在这一轮
                let reply = match pick_option(&options, "deny") {
                    Some(opt) => selected(id, &opt),
                    None => cancelled(id),
                };
                let _ = write_line(writer, &reply);
                feed(ch, vec![ChannelEvent::Notice("只讨论模式下，已拒绝一次要执行或改文件的请求".into())]);
                return;
            }
            let key = rpc_key(id);
            let agent = ch.acp.lock().map(|s| s.agent.clone()).unwrap_or_default();
            let options = options_for(&agent, &params);
            let label = always_label(&agent, &params);
            if let Ok(mut st) = ch.acp.lock() {
                st.pending.insert(key.clone(), (id.clone(), options));
            }
            if let Some(label) = label {
                if let Ok(mut t) = ch.tracker.lock() {
                    t.always_labels.insert(key.clone(), label);
                }
            }
            if let Some(plan) = plan {
                acp_ext::ask_plan(ch, key, params.pointer("/toolCall/toolCallId").and_then(Value::as_str), plan);
                return;
            }
            let choices = permission_choices(&params);
            let mut events = vec![approval_event(&key, &params)];
            if !choices.is_empty() {
                events.push(ChannelEvent::ApprovalChoices { request_id: key, choices });
            }
            feed(ch, events);
        }
        // v2：对方撤回了一条还挂着的审批（如这一轮被取消）——按规格回 cancelled 并收掉审批卡
        (Some("$/cancel_request"), None) => {
            let Some(key) = msg.pointer("/params/requestId").map(rpc_key) else { return };
            if ask::withdraw(ch, &key) {
                feed(ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(key) }]);
                return;
            }
            let Some((rid, _)) = ch.acp.lock().ok().and_then(|mut s| s.pending.remove(&key)) else { return };
            let _ = write_line(writer, &cancelled(&rid));
            feed(ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(key) }]);
        }
        (Some("session/update"), None) => {
            let (loading, v2, ours, running) = match ch.acp.lock() {
                Ok(s) => (s.loading, s.protocol >= 2, s.session.clone(), s.running),
                Err(_) => return,
            };
            if loading {
                return;
            }
            // v2 的子代理在自己的 sessionId 上报进度：不污染主回复/主回合，仅把子代理工具进展记入 live_tools
            let sid = msg.pointer("/params/sessionId").and_then(Value::as_str);
            if v2 && ours.is_some() && sid.is_some() && sid != ours.as_deref() {
                if let (Some(sub_sid), Some(update)) = (sid, msg.pointer("/params/update")) {
                    if let Some(ev) = map_live_tool_patch(update, Some(sub_sid)) {
                        feed(ch, vec![ev]);
                    }
                }
                return;
            }
            if let Some(update) = msg.pointer("/params/update") {
                if update["sessionUpdate"] == "current_mode_update" {
                    if let (Some(m), Ok(s)) = (update["currentModeId"].as_str(), ch.acp.lock()) {
                        let ev = tier_event(&s, m);
                        drop(s);
                        feed(ch, vec![ev]);
                    }
                    return;
                }
                if v2 {
                    if let Some(mut events) = idle_end_events(update) {
                        // 空闲时的后台 idle 不算一轮结束；只收 Mesa 发起、还在跑的那一轮
                        if running {
                            if let Ok(mut st) = ch.acp.lock() {
                                st.running = false;
                                st.prompt = None;
                            }
                            if let Some(ev) = refresh_transcript(ch) {
                                events.push(ev);
                            }
                            feed(ch, events);
                            context_usage::poll_total(ch);
                            extras::poll_tasks(ch);
                        }
                        return;
                    }
                }
                if matches!(
                    update.get("sessionUpdate").and_then(Value::as_str),
                    Some("config_option_update" | "config_options_update")
                ) {
                    if let Some(arr) = update.get("configOptions").and_then(Value::as_array) {
                        let dto = ch.acp.lock().ok().and_then(|mut st| {
                            let mut info = config_from_state(&st);
                            info.merge_config_options(arr);
                            apply_acp_config(&mut st, &info);
                            info.to_dto()
                        });
                        feed(ch, vec![session_options::from_config_options(arr)]);
                        if let Some(dto) = dto {
                            feed(ch, vec![ChannelEvent::NativeConfig(dto)]);
                        }
                    }
                    return;
                }
                context_usage::remember(ch, update);
                // 混在正文里的压缩失败由 acp_status 接走，不再当正文显示
                let status = extras::acp_status(update);
                let is_text = update.get("sessionUpdate").and_then(Value::as_str) == Some("agent_message_chunk");
                let mut events = if is_text && !status.is_empty() { Vec::new() } else { map_update(update) };
                events.extend(status);
                events.extend(extras::acp_update(update));
                if let Some(patch) = map_live_tool_patch(update, None) {
                    events.push(patch);
                }
                if matches!(
                    update.get("sessionUpdate").and_then(Value::as_str),
                    Some("tool_call" | "tool_call_update")
                ) {
                    if let Some(ev) = refresh_transcript(ch) {
                        events.push(ev);
                    }
                }
                feed(ch, events);
            }
        }
        // 标准之外的通知（Grok / Qwen 自己的扩展）：只认这段对话的，载入历史时重放的不算
        (Some(m), None) => {
            let p = msg.get("params").unwrap_or(&Value::Null);
            let ours = ch.acp.lock().is_ok_and(|s| !s.loading && s.session.as_deref() == p.get("sessionId").and_then(Value::as_str));
            if ours && m == "qwen/notify/session/goal-changed" {
                goal::refresh(ch);
            } else if ours {
                feed(ch, extras::acp_notification(m, p));
            }
        }
        _ => {}
    }
}

/// session/prompt 的回包 → 这一轮怎么结束
pub(crate) fn prompt_end_events(msg: &Value) -> Vec<ChannelEvent> {
    if let Some(e) = error_text(msg) {
        return vec![ChannelEvent::TurnEnd { reason: Some("failed".into()) }, ChannelEvent::ErrorDetail(e)];
    }
    let stop = msg.pointer("/result/stopReason").and_then(Value::as_str).unwrap_or("end_turn");
    vec![ChannelEvent::TurnEnd { reason: Some(stop.to_string()) }]
}

/// 新会话第一轮之后会话文件才落盘：找到了就补报一次，前端据此锁定文件读正文
fn refresh_transcript(ch: &Channel) -> Option<ChannelEvent> {
    let (agent, sid, known) = {
        let st = ch.acp.lock().ok()?;
        (st.agent.clone(), st.session.clone()?, st.transcript.is_some())
    };
    if known {
        return None;
    }
    let path = find_transcript(&agent, &sid)?;
    if let Ok(mut st) = ch.acp.lock() {
        st.transcript = Some(path.clone());
    }
    Some(ChannelEvent::Session { id: sid, path: Some(path), source: None })
}

pub(super) fn content_text(v: &Value) -> Option<String> {
    // ContentBlock（{type:text,text}）或 ToolCallContent（{type:content, content:{type:text,text}}）的数组 / 单个
    let one = |x: &Value| -> Option<String> {
        x.get("text")
            .and_then(Value::as_str)
            .or_else(|| x.pointer("/content/text").and_then(Value::as_str))
            .map(String::from)
    };
    match v {
        Value::Array(a) => {
            let parts: Vec<String> = a.iter().filter_map(one).collect();
            (!parts.is_empty()).then(|| parts.join("\n"))
        }
        other => one(other),
    }
}

/// 图片块落成本机文件、给出路径（聊天里照图片显示）；资源链接写成 Markdown 链接
fn media_text(block: &Value) -> Option<String> {
    let block = block.get("content").filter(|c| c.is_object()).unwrap_or(block);
    let of = |k: &str| block.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    match of("type")? {
        "image" => match of("data") {
            Some(data) => crate::clipboard::materialize_inline_image(of("mimeType"), data),
            None => of("uri").map(String::from),
        },
        "resource_link" => {
            let uri = of("uri")?;
            Some(format!("[{}]({uri})", of("title").or_else(|| of("name")).unwrap_or(uri)))
        }
        _ => None,
    }
}

/// 工具参数：有 rawInput 用它；Kimi 不给 rawInput、把参数 JSON 写在 content 文字里；Gemini 把待执行命令直接放在 title 里
pub(super) fn tool_input(call: &Value) -> Value {
    if let Some(raw) = call.get("rawInput").filter(|v| !v.is_null()) {
        return raw.clone();
    }
    if let Some(obj) = content_text(call.get("content").unwrap_or(&Value::Null))
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object)
    {
        return obj;
    }
    if call.get("kind").and_then(Value::as_str) == Some("execute") {
        let title = call.get("title").and_then(Value::as_str).unwrap_or("").trim();
        if !title.is_empty()
            && !matches!(title, "Bash" | "Shell" | "run_shell_command" | "execute" | "tool")
        {
            return json!({ "command": title });
        }
    }
    Value::Null
}

/// ACP 的 kind（execute / edit / read …）与标题 → 旁路的工具名（approval_from_tool 按名字认命令 / 改文件）
pub(super) fn tool_name(call: &Value) -> String {
    let meta = call.get("_meta");
    let meta_name = meta
        .and_then(|m| m.get("codebuddy.ai/toolName"))
        .or_else(|| meta.and_then(|m| m.get("x.ai/tool")).and_then(|t| t.get("name")))
        // v2 的 ToolCallUpdate 多了一个机器可读的 name
        .or_else(|| call.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let title = call.get("title").and_then(Value::as_str).unwrap_or("");
    match call.get("kind").and_then(Value::as_str) {
        Some("execute") if title.is_empty() || title.contains(' ') => "Bash".into(),
        Some("edit") if title.is_empty() => "Edit".into(),
        _ if !title.is_empty() => title.to_string(),
        _ if !meta_name.is_empty() => meta_name.to_string(),
        Some(k) => k.to_string(),
        None => "tool".into(),
    }
}

/// 截断 + 脱敏短文本（命令说明、计划条目等）
fn clean_short_text(raw: &str, max: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let redacted = crate::sessions::redact_sensitive_text(trimmed);
    if redacted.len() <= max {
        return Some(redacted);
    }
    let mut end = max;
    while end > 0 && !redacted.is_char_boundary(end) {
        end -= 1;
    }
    Some(redacted[..end].to_string())
}

fn parse_commands_update(update: &Value) -> Vec<ChannelCommandDto> {
    let Some(arr) = update
        .get("availableCommands")
        .or_else(|| update.get("commands"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr.iter().take(120) {
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_start_matches('/').to_string());
        let Some(name) = name.filter(|s| !s.is_empty()) else { continue };
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .and_then(|s| clean_short_text(s, 180));
        let input_hint = item
            .pointer("/input/hint")
            .or_else(|| item.get("inputHint"))
            .and_then(Value::as_str)
            .and_then(|s| clean_short_text(s, 80));
        if !out.iter().any(|c: &ChannelCommandDto| c.name.eq_ignore_ascii_case(&name)) {
            out.push(ChannelCommandDto { name, description, input_hint });
        }
    }
    out
}

pub(super) fn parse_plan_update(update: &Value) -> Vec<ChannelPlanEntryDto> {
    let Some(arr) = update.get("entries").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr.iter().take(60) {
        let text = item
            .get("content")
            .or_else(|| item.get("title"))
            .or_else(|| item.get("text"))
            .and_then(Value::as_str)
            .and_then(|s| clean_short_text(s, 240));
        let Some(text) = text else { continue };
        let raw_status = item.get("status").and_then(Value::as_str).unwrap_or("pending").to_lowercase();
        let status = match raw_status.replace(['-', ' '], "_").as_str() {
            "completed" | "complete" | "done" | "finished" | "success" => "completed",
            "in_progress" | "inprogress" | "active" | "running" | "doing" => "in_progress",
            _ => "pending",
        }
        .to_string();
        let priority = item
            .get("priority")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        out.push(ChannelPlanEntryDto { text, status, priority });
    }
    out
}

fn parse_usage_update(update: &Value) -> Option<ChannelUsageDto> {
    let used = update
        .get("used")
        .or_else(|| update.get("contextUsed"))
        .or_else(|| update.get("usedTokens"))
        .and_then(Value::as_u64)?;
    let size = update
        .get("size")
        .or_else(|| update.get("contextSize"))
        .or_else(|| update.get("windowSize"))
        .and_then(Value::as_u64)
        .filter(|&n| n > 0);
    if used == 0 && size.is_none() {
        return None;
    }
    Some(ChannelUsageDto { used, size })
}

/// 从 ACP `tool_call` / `tool_call_update` 里抽取实时文本输出尾段与结构化文件 diff（纯函数）
fn extract_tool_content(update: &Value) -> (Option<String>, Option<LiveToolDiffDto>) {
    let mut texts: Vec<String> = Vec::new();
    let mut diff: Option<LiveToolDiffDto> = None;
    let items: Vec<&Value> = match update.get("content") {
        Some(Value::Array(arr)) => arr.iter().collect(),
        Some(obj @ Value::Object(_)) => vec![obj],
        _ => Vec::new(),
    };
    for item in items {
        let ty = item.get("type").and_then(Value::as_str).unwrap_or("");
        if ty == "diff" {
            if let Some(raw_path) = item.get("path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                let path = crate::paths::strip_verbatim(PathBuf::from(raw_path))
                    .to_string_lossy()
                    .into_owned();
                let old_text = item.get("oldText").and_then(Value::as_str).map(String::from);
                let new_text = item.get("newText").and_then(Value::as_str).map(String::from);
                diff = Some(LiveToolDiffDto { path, old_text, new_text });
            }
            continue;
        }
        // Kimi 初始 tool_call 会把参数 JSON 塞在 content[0].content.text 里：仅作为输入参数，不当作输出流
        let is_start = update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call");
        if let Some(t) = content_text(item) {
            let trimmed = t.trim();
            if is_start && trimmed.starts_with('{') && serde_json::from_str::<Value>(trimmed).is_ok() {
                continue;
            }
            if !trimmed.is_empty() {
                texts.push(t);
            }
        } else if let Some(t) = media_text(item) {
            texts.push(t);
        }
    }
    if texts.is_empty() {
        if let Some(raw) = update.get("rawOutput") {
            let fallback = raw
                .as_str()
                .map(String::from)
                .or_else(|| {
                    raw.get("stdout")
                        .or_else(|| raw.get("output"))
                        .or_else(|| raw.get("text"))
                        .or_else(|| raw.get("error"))
                        .and_then(Value::as_str)
                        .map(String::from)
                });
            if let Some(s) = fallback.filter(|s| !s.trim().is_empty()) {
                texts.push(s);
            }
        }
    }
    let output = (!texts.is_empty()).then(|| texts.join("\n"));
    (output, diff)
}

/// 从 ACP `tool_call` / `tool_call_update` 提取实时工具时间线补丁（stdout 尾段、结构化 diff、失败/取消状态与子代理进展）
pub(crate) fn map_live_tool_patch(update: &Value, parent_id: Option<&str>) -> Option<ChannelEvent> {
    let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or("");
    if !matches!(kind, "tool_call" | "tool_call_update") {
        return None;
    }
    let call_id = update.get("toolCallId").and_then(Value::as_str).map(String::from)?;
    let raw_status = update.get("status").and_then(Value::as_str);
    let status = match raw_status {
        Some("completed") => Some("completed"),
        Some("failed") => Some("failed"),
        Some("cancelled") => Some("cancelled"),
        Some("pending" | "in_progress" | "paused") => Some("running"),
        _ if kind == "tool_call" => Some("running"),
        _ => None,
    };
    let (output_delta, diff) = extract_tool_content(update);
    let input = tool_input(update);
    let has_input = !input.is_null();
    let has_name = update
        .get("title")
        .or_else(|| update.get("name"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    // 主会话若无流式输出、无 diff、也不是 failed/cancelled 终态，现有 ToolStart/ToolEnd 已够覆盖
    if parent_id.is_none()
        && output_delta.is_none()
        && diff.is_none()
        && !matches!(status, Some("failed" | "cancelled"))
    {
        return None;
    }
    Some(ChannelEvent::LiveToolPatch {
        call_id,
        parent_id: parent_id.map(String::from),
        name: (parent_id.is_some() || has_name).then(|| tool_name(update)),
        input: has_input.then_some(input),
        status,
        output_delta,
        diff,
    })
}

/// session/update → 旁路事件（纯函数）
pub(crate) fn map_update(update: &Value) -> Vec<ChannelEvent> {
    let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or("");
    match kind {
        "agent_message_chunk" => {
            let block = update.get("content").unwrap_or(&Value::Null);
            let text = content_text(block).or_else(|| media_text(block).map(|t| format!("\n\n{t}\n\n")));
            text.map(|t| vec![ChannelEvent::TextDelta(t)]).unwrap_or_default()
        }
        "agent_thought_chunk" => content_text(update.get("content").unwrap_or(&Value::Null))
            .map(|t| vec![ChannelEvent::ThinkingDelta(t)])
            .unwrap_or_default(),
        "available_commands_update" => vec![ChannelEvent::Commands(parse_commands_update(update))],
        "plan" | "plan_update" => vec![ChannelEvent::Plan(parse_plan_update(update))],
        "usage_update" => parse_usage_update(update)
            .map(|u| vec![ChannelEvent::Usage(u)])
            .unwrap_or_default(),
        "tool_call" => vec![ChannelEvent::ToolStart {
            call_id: update.get("toolCallId").and_then(Value::as_str).map(String::from),
            name: tool_name(update),
            input: tool_input(update),
        }],
        // v2 删掉了 tool_call：第一条没见过 toolCallId 的 tool_call_update 即创建，下面的「补到参数就再报一次」同样适用；
        // v2 新增 cancelled 终态（paused 仍算进行中）
        "tool_call_update" => match update.get("status").and_then(Value::as_str) {
            Some("completed" | "failed" | "cancelled") => vec![ChannelEvent::ToolEnd {
                call_id: update.get("toolCallId").and_then(Value::as_str).map(String::from),
            }],
            // ACP 允许先报一个空参的 tool_call、再在 pending / in_progress 的更新里补参数与标题：
            // 补到了就按同一个工具再报一次（旁路按 call_id 合并），活动条与审批卡才拿得到命令 / 路径
            _ => {
                let input = tool_input(update);
                let titled = update
                    .get("title")
                    .and_then(Value::as_str)
                    .is_some_and(|t| !t.trim().is_empty());
                if input.is_null() && !titled {
                    Vec::new()
                } else {
                    vec![ChannelEvent::ToolStart {
                        call_id: update.get("toolCallId").and_then(Value::as_str).map(String::from),
                        name: tool_name(update),
                        input,
                    }]
                }
            }
        },
        _ => Vec::new(),
    }
}

fn permission_options(params: &Value) -> Vec<(String, String)> {
    params
        .get("options")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|o| {
                    Some((o.get("optionId")?.as_str()?.to_string(), o.get("kind")?.as_str()?.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 送回来的精确选项：`acp:<optionId>`
pub(super) const CHOICE_PREFIX: &str = "acp:";

/// 「允许这一次」有好几项 = 其实是让人挑一个（没声明 elicitation 的提问、「按哪种方式开工」）：
/// 只给一个「允许」等于替人选第一项，照原样逐项列出来
fn permission_choices(params: &Value) -> Vec<ApprovalChoiceDto> {
    let list = params.get("options").and_then(Value::as_array).cloned().unwrap_or_default();
    let of = |o: &Value, k: &str| o.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    if list.iter().filter(|o| o["kind"] == "allow_once").count() < 2 {
        return Vec::new();
    }
    list.iter()
        .filter_map(|o| {
            let kind = match o["kind"].as_str()? {
                "allow_once" => "allow",
                "allow_always" => "allow_always",
                _ => "deny",
            };
            let id = of(o, "optionId")?;
            let label = of(o, "name").unwrap_or_else(|| id.clone());
            Some(ApprovalChoiceDto { id: format!("{CHOICE_PREFIX}{id}"), label, kind, ..Default::default() })
        })
        .collect()
}

fn is_mutating(params: &Value) -> bool {
    let call = params.get("toolCall").unwrap_or(&Value::Null);
    match call.get("kind").and_then(Value::as_str) {
        // fail-closed：只明确放行只读工具类别，未知 kind 一律视为可能改动（discuss 档不放行）
        Some("read" | "search" | "fetch" | "think" | "list") => false,
        Some(_) => true,
        // Kimi 等审批请求不带 kind 时按已知只读标题白名单放行，其余一律 fail-closed
        None => !matches!(
            call.get("title").and_then(Value::as_str),
            Some("Read" | "ReadFile" | "ReadMediaFile" | "Glob" | "Grep" | "ListDir" | "Search" | "WebFetch" | "WebSearch")
        ),
    }
}

/// 只讨论档（如多栏协作桌的「只读架构统筹」）唯一允许自动放行的命令白名单：
/// 仅限直接调用 `$MESA_DESK_TOOL desk …` 或 `$MESA_PEEK_TOOL peek|tell …`（兼容前置单引号 heredoc `VAR=$(cat <<'EOF'…EOF)`），
/// 严禁任何未引号包裹的 `&&` / `;` / `|` / 重定向 `>` `<` 或双引号内的 `$(…)` / 反引号命令替换。
fn is_safe_mesa_coord_command(params: &Value) -> bool {
    let call = params.get("toolCall").unwrap_or(&Value::Null);
    if matches!(call.get("kind").and_then(Value::as_str), Some("edit" | "delete" | "move")) {
        return false;
    }
    let input = tool_input(call);
    let cmd = input
        .get("command")
        .or_else(|| input.get("CommandLine"))
        .or_else(|| input.get("cmd"))
        .and_then(Value::as_str)
        .or_else(|| {
            call.get("title")
                .and_then(Value::as_str)
                .filter(|t| !matches!(*t, "Bash" | "Shell" | "Write" | "Edit" | "StrReplaceFile" | "WriteFile"))
        });
    cmd.is_some_and(is_safe_mesa_coord_command_str)
}

fn is_safe_mesa_coord_command_str(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    // 兼容前置单引号无展开 heredoc：`MSG=$(cat <<'EOF'\n...\nEOF\n)\n<单行命令>`
    let invoke_line = if let Some(eq_idx) = trimmed.find("=$(cat <<'") {
        let var_name = &trimmed[..eq_idx];
        if var_name.is_empty() || !var_name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return false;
        }
        let after_open = &trimmed[eq_idx + "=$(cat <<'".len()..];
        let Some(q_end) = after_open.find('\'') else {
            return false;
        };
        let delim = &after_open[..q_end];
        if delim.is_empty() || !delim.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return false;
        }
        let Some(nl) = after_open[q_end + 1..].find('\n') else {
            return false;
        };
        let body_and_rest = &after_open[q_end + 1 + nl + 1..];
        let closing = format!("\n{delim}\n)");
        let closing_alt = format!("\n{delim})");
        let rest = if let Some(pos) = body_and_rest.find(&closing) {
            &body_and_rest[pos + closing.len()..]
        } else if let Some(pos) = body_and_rest.find(&closing_alt) {
            &body_and_rest[pos + closing_alt.len()..]
        } else if let Some(stripped) = body_and_rest.strip_prefix(&format!("{delim}\n)")) {
            stripped
        } else {
            return false;
        };
        rest.trim_start_matches(['\r', '\n', ' ', '\t'])
    } else {
        trimmed
    };

    if invoke_line.is_empty() || invoke_line.contains('\n') || invoke_line.contains('\r') {
        return false;
    }
    // PowerShell 前缀 `& $env:MESA_DESK_TOOL ...` 允许最开头单个 `&`
    let scan = invoke_line
        .strip_prefix('&')
        .map(str::trim_start)
        .filter(|s| s.starts_with("$env:MESA_"))
        .unwrap_or(invoke_line);

    // 扫描引号状态：未闭合引号拒；引号外禁 ; | & > < ` $()；双引号内禁 ` 与 $(
    let bytes = scan.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
                i += 1;
                continue;
            }
            if b == b'`' || (b == b'$' && bytes.get(i + 1) == Some(&b'(')) {
                return false;
            }
            i += 1;
            continue;
        }
        match b {
            b'\\' => {
                i += 2;
                continue;
            }
            b'\'' => in_single = true,
            b'"' => in_double = true,
            b';' | b'|' | b'&' | b'>' | b'<' | b'`' => return false,
            b'$' if bytes.get(i + 1) == Some(&b'(') => return false,
            _ => {}
        }
        i += 1;
    }
    if in_single || in_double {
        return false;
    }

    let mut parts = scan.split_whitespace();
    let prog = parts.next().unwrap_or("").trim_matches(['"', '\'']);
    let sub = parts.next().unwrap_or("").trim_matches(['"', '\'']);
    let is_desk_prog = prog == "$MESA_DESK_TOOL"
        || prog == "${MESA_DESK_TOOL}"
        || prog == "$env:MESA_DESK_TOOL"
        || prog.ends_with("/mesa_helper")
        || prog.ends_with("\\mesa_helper.exe")
        || prog == "mesa_helper"
        || prog == "mesa_helper.exe";
    let is_peek_prog = prog == "$MESA_PEEK_TOOL"
        || prog == "${MESA_PEEK_TOOL}"
        || prog == "$env:MESA_PEEK_TOOL"
        || is_desk_prog;

    (is_desk_prog && sub == "desk") || (is_peek_prog && matches!(sub, "peek" | "tell"))
}

/// 用户点的（allow | allow_always | deny）→ 这家给的选项编号
pub(crate) fn pick_option(options: &[(String, String)], decision: &str) -> Option<String> {
    if let Some(exact) = decision.strip_prefix(CHOICE_PREFIX) {
        return options.iter().find(|(id, _)| id == exact).map(|(id, _)| id.clone());
    }
    let want: &[&str] = match decision {
        "allow" => &["allow_once", "allow_always"],
        "allow_always" => &["allow_always", "allow_once"],
        _ => &["reject_once", "reject_always"],
    };
    want.iter().find_map(|k| options.iter().find(|(_, kind)| kind == k).map(|(id, _)| id.clone()))
}

pub(super) fn selected(id: &Value, option: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": { "outcome": "selected", "optionId": option } } })
}

/// 审批作废（停下这一轮 / 没有可选的拒绝项）：ACP 规定客户端对挂着的 session/request_permission 回 cancelled
fn cancelled(id: &Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": { "outcome": "cancelled" } } })
}

pub(crate) fn approval_event(key: &str, params: &Value) -> ChannelEvent {
    let call = params.get("toolCall").cloned().unwrap_or(Value::Null);
    let input = tool_input(&call);
    // v2 没有主体的审批只给提示文字（title / description，normalize_permission 已把 title 放进 toolCall）
    let detail = content_text(call.get("content").unwrap_or(&Value::Null))
        .or_else(|| params.get("description").and_then(Value::as_str).map(String::from))
        .filter(|_| input.is_null());
    ChannelEvent::ApprovalAsked {
        request_id: Some(key.to_string()),
        call_id: call.get("toolCallId").and_then(Value::as_str).map(String::from),
        // 不带 kind 和参数时（Kimi）由前面 tool_call 登记的工具补
        name: (!input.is_null()).then(|| tool_name(&call)),
        input,
        replyable: true,
        detail,
    }
}

/// 聊天层「等你决定」卡上点了按钮。`message` = 对方案的意见
pub(crate) fn reply(ch: &Channel, request_id: &str, decision: &str, message: Option<&str>) -> Result<(), String> {
    let writer = writer_of(ch)?;
    if acp_ext::reply_plan(ch, request_id, decision, message)? {
        return Ok(());
    }
    let (id, options) = ch
        .acp
        .lock()
        .map_err(|_| "实时通道已关闭")?
        .pending
        .remove(request_id)
        .ok_or("这条请求已经处理过了")?;
    let option = pick_option(&options, decision).ok_or("这一项这家不支持")?;
    write_line(&writer, &selected(&id, &option))?;
    let was_plan = ch.tracker.lock().is_ok_and(|t| t.snap.approval.as_ref().is_some_and(|a| a.tool_name.as_deref() == Some("ExitPlanMode")));
    if was_plan {
        acp_ext::plan_answered(ch, decision, message);
    }
    feed(ch, vec![ChannelEvent::ApprovalResolved { request_id: Some(request_id.to_string()) }]);
    Ok(())
}

/// 原生多模态单图字节上限（10 MB）与单条消息最多附带图数
const PROMPT_IMAGE_MAX_BYTES: u64 = 10 * 1024 * 1024;
const PROMPT_IMAGE_MAX_COUNT: usize = 6;

#[derive(Debug, Clone, PartialEq)]
pub(super) struct PromptImage {
    pub(super) mime: &'static str,
    pub(super) data_b64: String,
}

impl PromptImage {
    /// Codex 与 OpenCode 收 data URL
    pub(super) fn data_url(&self) -> String {
        format!("data:{};base64,{}", self.mime, self.data_b64)
    }
}

/// 仅对光栅图片（PNG / JPEG / GIF / WebP）编码多模态 image 块；SVG 等矢量图跳过走纯路径文本
pub(super) fn image_mime_for_path(path: &str) -> Option<&'static str> {
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// 识别独立一行本地光栅图片路径（与前端 chat-image.ts 同口径）：
/// - 严格跳过 `原图：` / `标注图：` / `图纸：` / `可编辑文件：` 改图与示意图前缀行；
/// - 跳过 http(s) URL 与未加引号的普通句子。
pub(super) fn standalone_image_path_from_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("原图：")
        || trimmed.starts_with("标注图：")
        || trimmed.starts_with("图纸：")
        || trimmed.starts_with("可编辑文件：")
    {
        return None;
    }
    let (unquoted, quoted) = if trimmed.len() > 1 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        (trimmed[1..trimmed.len() - 1].replace("'\\''", "'"), true)
    } else if trimmed.len() > 1 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        (trimmed[1..trimmed.len() - 1].replace("\"\"", "\""), true)
    } else {
        (trimmed.to_string(), false)
    };
    let lower = unquoted.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("file://") {
        return None;
    }
    image_mime_for_path(&unquoted)?;
    let bytes = unquoted.as_bytes();
    let is_abs = unquoted.starts_with('/')
        || unquoted.starts_with('~')
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'));
    let has_sep = unquoted.contains('/') || unquoted.contains('\\');
    if !is_abs && !has_sep {
        return None;
    }
    if !quoted {
        if unquoted.contains(['，', '。', '、', '；', '：', '？', '！', '「', '」', '『', '』', '【', '】', ';', '?', '!'])
            || unquoted.contains(" / ")
            || unquoted.contains(": ")
        {
            return None;
        }
        if !is_abs {
            if let Some(first_seg) = unquoted.split(['/', '\\']).next() {
                if first_seg.chars().any(char::is_whitespace) {
                    return None;
                }
            }
        }
    }
    Some(unquoted)
}

/// 从待发消息里安全提取白名单内的光栅图片并 base64 编码：
/// - `使用 image-gen 技能` 开头的出图指令一律不升级为图片块（避免非看图模型报错且保留原技能路径口径）；
/// - 复用 `pdf::read_whitelisted_sync` 白名单与 10 MB 上限，读不到/越权/超限静默跳过，仍按纯文本发送。
pub(super) fn extract_prompt_images(text: &str, cwd: Option<&str>) -> Vec<PromptImage> {
    if text.trim_start().starts_with("使用 image-gen 技能") {
        return Vec::new();
    }
    use base64::Engine;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in text.lines() {
        if out.len() >= PROMPT_IMAGE_MAX_COUNT {
            break;
        }
        let Some(raw) = standalone_image_path_from_line(line) else { continue };
        let Some(mime) = image_mime_for_path(&raw) else { continue };
        let resolved = if Path::new(&raw).is_absolute() || raw.starts_with('~') {
            raw
        } else if let Some(base) = cwd.filter(|s| !s.trim().is_empty()) {
            Path::new(base).join(&raw).to_string_lossy().into_owned()
        } else {
            continue;
        };
        if !seen.insert(resolved.clone()) {
            continue;
        }
        let Ok((bytes, _)) = crate::pdf::read_whitelisted_sync(
            &resolved,
            cwd,
            PROMPT_IMAGE_MAX_BYTES,
            |mb| format!("图片超过上限（{mb:.1} MB）"),
        ) else {
            continue;
        };
        let data_b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        out.push(PromptImage { mime, data_b64 });
    }
    out
}

/// 构造 ACP `session/prompt` 的 `prompt` 块数组（保留原始文本路径 + 附带原生 image 块）
pub(crate) fn build_acp_prompt_blocks(text: &str, images: &[PromptImage]) -> Value {
    let mut blocks: Vec<Value> = images
        .iter()
        .map(|img| json!({ "type": "image", "mimeType": img.mime, "data": img.data_b64 }))
        .collect();
    blocks.push(json!({ "type": "text", "text": text }));
    Value::Array(blocks)
}

/// 要发的这句话连同里面的图。读盘与 base64 编码在锁外执行，避免持锁阻塞读线程
pub(super) fn prompt_blocks(ch: &Channel, text: &str) -> Value {
    let (supports_image, cwd) = ch.acp.lock().map(|st| (st.supports_image, st.cwd.clone())).unwrap_or_default();
    let images = if supports_image {
        extract_prompt_images(text, (!cwd.is_empty()).then_some(cwd.as_str()))
    } else {
        Vec::new()
    };
    build_acp_prompt_blocks(text, &images)
}

/// 把一句话并进正在跑的这一轮（CodeBuddy）：回包怎么算见 `AcpState::steer`
pub(super) fn prompt_into_turn(ch: &Channel, sid: &str, prompt: Value) -> Result<(), String> {
    let writer = writer_of(ch)?;
    let msg = {
        let mut st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        let (id, msg) = st.request("session/prompt", json!({ "sessionId": sid, "prompt": prompt }));
        st.steer = Some(id);
        msg
    };
    write_line(&writer, &msg)
}

/// 原生模式发一句：session/prompt 的回包要等这一轮结束才到，这里不等，先开回合
pub(crate) fn send(ch: &Channel, text: &str) -> Result<(), String> {
    let writer = writer_of(ch)?;
    {
        let st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        if st.session.is_none() {
            return Err("还没开好这段对话，稍等一下再发".into());
        }
        if st.turn_busy() {
            drop(st);
            return steer::send(ch, text);
        }
    }
    let prompt_blocks = prompt_blocks(ch, text);
    let msg = {
        let mut st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        let sid = st.session.clone().ok_or("还没开好这段对话，稍等一下再发")?;
        if st.turn_busy() {
            return Err("这一轮还没结束，等它结束或先停止再发".into());
        }
        let (id, msg) = st.request("session/prompt", json!({ "sessionId": sid, "prompt": prompt_blocks }));
        st.prompt = Some(id);
        // v2：idle 的 state_update 可能先于回包到，发出前就记上「在跑」
        st.running = st.protocol >= 2;
        msg
    };
    if let Err(e) = write_line(&writer, &msg) {
        if let Ok(mut st) = ch.acp.lock() {
            st.prompt = None;
            st.running = false;
        }
        return Err(e);
    }
    feed(ch, vec![ChannelEvent::TurnStart]);
    Ok(())
}

/// 原生模式会话内热切权限（不重启进程、不打断后台任务）：2026-11-26 Kimi 2.8.0 实测 session/set_mode 四档均立即生效
pub(crate) fn set_permission(ch: &Channel, tier: &str) -> Result<(), String> {
    let (agent, sid, protocol, mode_config, swapped) = {
        let st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        let sid = st.session.clone().ok_or("还没开好这段对话，稍等一下再切换")?;
        (st.agent.clone(), sid, st.protocol, st.mode_config.clone(), st.kimi_swapped)
    };
    let (mode, discuss) = mode_for_tier(&agent, tier).ok_or("这一档需要重新启动进程才能切换")?;
    let mode = kimi_mode(mode, swapped);
    let (method, params) =
        mode_request(protocol, &sid, mode, mode_config.as_deref()).ok_or("这一档需要重新启动进程才能切换")?;
    let r = call(ch, method, params, Duration::from_secs(10))?;
    if let Some(e) = error_text(&r) {
        return Err(format!("没能切换权限：{e}"));
    }
    if let Ok(mut st) = ch.acp.lock() {
        st.discuss = discuss;
    }
    // Qwen、Gemini 切完不通知，自己记一笔
    if let Some(ev) = ch.acp.lock().ok().map(|s| tier_event(&s, mode)) {
        feed(ch, vec![ev]);
    }
    Ok(())
}

/// 原生模式会话内热切模型（不重启进程）：优先走 `session/set_config_option`，v1 早期家回落 `session/set_model`
pub(crate) fn set_model(ch: &Channel, model: &str) -> Result<String, String> {
    let want = model.trim();
    if want.is_empty() {
        return Err("模型名不能为空".into());
    }
    let (sid, protocol, model_config, has_legacy_models, offered_models) = {
        let st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        let sid = st.session.clone().ok_or("还没开好这段对话，稍等一下再切换")?;
        (
            sid,
            st.protocol,
            st.model_config.clone(),
            st.has_legacy_models,
            st.offered_models.clone(),
        )
    };
    let target = if offered_models.is_empty() {
        return Err("当前原生会话未提供可原地切换的模型列表，需要重新启动进程".into());
    } else {
        offered_models
            .iter()
            .find(|m| m.eq_ignore_ascii_case(want))
            .cloned()
            .ok_or("当前原生会话可选模型里没有这一项，需要重新启动进程切换")?
    };
    let (method, params) = if let Some(cfg_id) = model_config {
        ("session/set_config_option", config_params(protocol, &sid, &cfg_id, &target))
    } else if protocol < 2 && has_legacy_models {
        ("session/set_model", json!({ "sessionId": sid, "modelId": target }))
    } else {
        return Err("当前原生会话不支持原地切换模型，需要重新启动进程".into());
    };
    let r = call(ch, method, params, Duration::from_secs(10))?;
    if let Some(e) = error_text(&r) {
        return Err(format!("没能切换模型：{e}"));
    }
    let dto = ch.acp.lock().ok().and_then(|mut st| {
        let mut info = config_from_state(&st);
        if let Some(arr) = r.pointer("/result/configOptions").and_then(Value::as_array) {
            info.merge_config_options(arr);
        } else {
            info.current_model = clean_model_value(&target);
        }
        apply_acp_config(&mut st, &info);
        info.to_dto()
    });
    if let Some(all) = r.pointer("/result/configOptions").and_then(Value::as_array) {
        feed(ch, vec![session_options::from_config_options(all)]);
    }
    if let Some(dto) = dto {
        feed(ch, vec![ChannelEvent::NativeConfig(dto)]);
    }
    Ok(target)
}

/// 原生模式会话内热切思考档（不重启进程）：走 `session/set_config_option`（thinking / thought_level / reasoning_effort）
pub(crate) fn set_effort(ch: &Channel, effort: &str) -> Result<String, String> {
    let (sid, protocol, effort_config) = {
        let st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        let sid = st.session.clone().ok_or("还没开好这段对话，稍等一下再切换")?;
        (sid, st.protocol, st.effort_config.clone())
    };
    let (cfg_id, offered) = effort_config.ok_or("当前原生会话不支持原地切换思考档，需要重新启动进程")?;
    let mapped = resolve_acp_effort_value(&cfg_id, &offered, effort)
        .ok_or("当前原生会话不支持这一思考档，需要重新启动进程")?;
    let r = call(
        ch,
        "session/set_config_option",
        config_params(protocol, &sid, &cfg_id, &mapped),
        Duration::from_secs(10),
    )?;
    if let Some(e) = error_text(&r) {
        return Err(format!("没能切换思考档：{e}"));
    }
    let dto = ch.acp.lock().ok().and_then(|mut st| {
        let mut info = config_from_state(&st);
        if let Some(arr) = r.pointer("/result/configOptions").and_then(Value::as_array) {
            info.merge_config_options(arr);
        } else {
            info.current_effort = Some(mapped.clone());
        }
        apply_acp_config(&mut st, &info);
        info.to_dto()
    });
    if let Some(all) = r.pointer("/result/configOptions").and_then(Value::as_array) {
        feed(ch, vec![session_options::from_config_options(all)]);
    }
    if let Some(dto) = dto {
        feed(ch, vec![ChannelEvent::NativeConfig(dto)]);
    }
    Ok(mapped)
}

/// 停下这一轮：session/cancel 是通知，回合由 session/prompt 的回包（stopReason = cancelled）收
pub(crate) fn cancel(ch: &Channel) -> Result<(), String> {
    let writer = writer_of(ch)?;
    let (sid, protocol) = {
        let st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        (st.session.clone().ok_or("还没开好这段对话")?, st.protocol)
    };
    write_line(&writer, &json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": sid } }))?;
    ask::cancel_all(ch);
    let plans = acp_ext::cancel_plans(ch);
    feed(ch, plans);
    // v2 改由对方用 $/cancel_request 撤回挂着的审批（迁移清单 Clients 第 14 条），客户端不再逐条回 cancelled
    if protocol >= 2 {
        return Ok(());
    }
    // 挂着的审批随之作废：ACP 要求客户端对每个未答的 session/request_permission 回 cancelled——
    // 只在本地清掉的话，同步等审批结果的 CLI 不会结束这一轮，session/prompt 的回包永远不来、标签一直「进行中」
    let stale: Vec<(String, Value)> = ch
        .acp
        .lock()
        .map(|mut s| s.pending.drain().map(|(k, (id, _))| (k, id)).collect())
        .unwrap_or_default();
    for (_, id) in &stale {
        let _ = write_line(&writer, &cancelled(id));
    }
    feed(ch, stale.into_iter().map(|(k, _)| ChannelEvent::ApprovalResolved { request_id: Some(k) }).collect());
    let _ = now_ms;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 没声明 elicitation 的提问（旧版 Kimi / Qwen）：几个选项都是 allow_once，逐项列出来，不能只给一个「允许」
    #[test]
    fn several_allow_once_options_are_listed_one_by_one() {
        let p = json!({ "options": [
            { "optionId": "a", "name": "Red", "kind": "allow_once" }, { "optionId": "b", "name": "Green", "kind": "allow_once" },
            { "optionId": "x", "name": "Skip", "kind": "reject_once" }] });
        let choices = permission_choices(&p);
        assert_eq!(choices.iter().map(|c| (c.id.as_str(), c.label.as_str(), c.kind)).collect::<Vec<_>>(),
            [("acp:a", "Red", "allow"), ("acp:b", "Green", "allow"), ("acp:x", "Skip", "deny")]);
        assert_eq!(pick_option(&permission_options(&p), "acp:b").as_deref(), Some("b"));
        assert!(pick_option(&permission_options(&p), "acp:zz").is_none());
        // 平常的审批（允许一次 / 总是 / 拒绝）不走这条，按钮照旧
        assert!(permission_choices(&json!({ "options": [
            { "optionId": "1", "kind": "allow_once" }, { "optionId": "2", "kind": "allow_always" }, { "optionId": "3", "kind": "reject_once" }] })).is_empty());
    }

    #[test]
    fn qwen_rides_acp_with_modes_args_honest_always_and_transcript() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // 权限档：agent_specs 的 --approval-mode 照映到 ACP 模式，四档都能原地热切
        assert_eq!(mode_from_args("qwen", &a(&["--auth-type", "openai", "--approval-mode", "plan"])), (Some("plan"), true));
        assert_eq!(mode_from_args("qwen", &a(&["--approval-mode", "default"])), (Some("default"), false));
        assert_eq!(mode_from_args("qwen", &a(&["--approval-mode", "auto"])), (Some("auto"), false));
        assert_eq!(mode_from_args("qwen", &a(&["--approval-mode", "yolo"])), (Some("yolo"), false));
        assert_eq!(mode_from_args("qwen", &a(&["-y"])), (Some("yolo"), false));
        assert_eq!(mode_from_args("qwen", &a(&["--auth-type", "openai"])), (None, false));
        assert_eq!(mode_for_tier("qwen", "discuss"), Some(("plan", true)));
        assert_eq!(mode_for_tier("qwen", "ask"), Some(("default", false)));
        assert_eq!(mode_for_tier("qwen", "auto"), Some(("auto", false)));
        assert_eq!(mode_for_tier("qwen", "full"), Some(("yolo", false)));
        // 命令行：--acp + 认证方式 + 权限档；接回走 session/load，-r / --session-id 不进
        let bin = Path::new("qwen");
        assert_eq!(
            acp_cli_args("qwen", bin, &a(&["--auth-type", "openai", "--approval-mode", "default", "-r", "sid-1", "--session-id", "x"])),
            a(&["stdio-bridge", "--", "qwen", "--acp", "--auth-type", "openai", "--approval-mode", "default"])
        );
        // 思考档：reasoning_effort 的取值
        assert_eq!(qwen_effort(Some("off")), Some("none"));
        assert_eq!(qwen_effort(Some("High")), Some("high"));
        assert_eq!(qwen_effort(Some("max")), None);
        // 「总是允许」：qwen 两项都写设置——只留写项目设置那一项，卡上照实写范围；别家仍是「本会话都允许」
        let params = json!({ "options": [
            { "optionId": "proceed_always_project", "name": "Always Allow in project: echo *", "kind": "allow_always" },
            { "optionId": "proceed_always_user", "name": "Always Allow for user: echo *", "kind": "allow_always" },
            { "optionId": "proceed_once", "name": "Allow", "kind": "allow_once" },
            { "optionId": "cancel", "name": "Reject", "kind": "reject_once" }
        ] });
        assert_eq!(always_label("qwen", &params).as_deref(), Some("这个项目里都允许：echo *"));
        assert_eq!(always_label("kimi", &params).as_deref(), Some("本会话都允许"));
        let opts = options_for("qwen", &params);
        assert!(!opts.iter().any(|(id, _)| id == "proceed_always_user"), "写全局设置的那一项不给");
        assert_eq!(pick_option(&opts, "allow_always").as_deref(), Some("proceed_always_project"));
        assert_eq!(pick_option(&opts, "allow").as_deref(), Some("proceed_once"));
        assert_eq!(pick_option(&opts, "deny").as_deref(), Some("cancel"));
        assert_eq!(options_for("kimi", &params).len(), 4);
        let only_once = json!({ "options": [{ "optionId": "proceed_once", "name": "Allow", "kind": "allow_once" }] });
        assert_eq!(always_label("qwen", &only_once), None);
        // 会话文件：<root>/projects/<slug>/chats/<sid>.jsonl
        let root = std::env::temp_dir().join(format!("ccode-acp-qwen-{}", uuid::Uuid::new_v4()));
        let chats = root.join(".qwen").join("projects").join("c--work").join("chats");
        std::fs::create_dir_all(&chats).unwrap();
        std::fs::write(chats.join("q-sid-1.jsonl"), "{}\n").unwrap();
        let roots = crate::sessions::SessionRoots::at(&root);
        assert!(find_transcript_in("qwen", "q-sid-1", &roots).is_some_and(|p| p.ends_with("q-sid-1.jsonl")));
        assert!(find_transcript_in("qwen", "nope", &roots).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn initialize_negotiates_v2_and_falls_back_to_v1() {
        // v1 形状的回包（2026-11-28 本机六家对 v2 请求都这样回）
        let v1 = |v: Value| json!({ "jsonrpc": "2.0", "id": 1, "result": { "protocolVersion": v, "agentCapabilities": { "loadSession": true } } });
        let v2 = json!({ "id": 1, "result": { "protocolVersion": 2, "info": { "name": "x", "version": "1" }, "capabilities": { "session": {} } } });
        // 先按 v2 发起：同时带 v2 的 info / capabilities 与 v1 的 clientInfo / clientCapabilities
        let p = initialize_params(ACP_PREFERRED_VERSION);
        assert_eq!(p["protocolVersion"], json!(2));
        assert_eq!(p["info"]["name"], json!("mesa"));
        assert!(p["capabilities"].is_object() && p["clientCapabilities"]["terminal"] == json!(false));
        // 回落的 v1 请求与原先写死 v1 时一字不差（不带 v2 字段）
        let p1 = initialize_params(ACP_FALLBACK_VERSION);
        assert_eq!(p1["protocolVersion"], json!(1));
        assert!(p1.get("info").is_none() && p1.get("capabilities").is_none());
        // 对方认 v2：按 v2 走
        assert_eq!(negotiate(2, &v2), InitVerdict::Use(2));
        // 对方回 v1：按 v1 走，不重发 initialize（v1 家可能不接受重复初始化）
        assert_eq!(negotiate(2, &v1(json!(1))), InitVerdict::Use(1));
        // 报 2 却是 v1 形状（t3code 记的 Antigravity 旧行为）：按形状认 v1
        assert_eq!(negotiate(2, &v1(json!(2))), InitVerdict::Use(1));
        // 对方拒绝 v2（-32022 / -32602）：用 v1 重新初始化
        let unsupported = json!({ "id": 1, "error": { "code": -32022, "message": "Unsupported protocol version", "data": { "requested": 2, "supported": [1] } } });
        let invalid = json!({ "id": 1, "error": { "code": -32602, "message": "Invalid params: protocolVersion" } });
        assert_eq!(negotiate(2, &unsupported), InitVerdict::Retry(1));
        assert_eq!(negotiate(2, &invalid), InitVerdict::Retry(1));
        // 回落后的 v1 仍报错：交给 classify_rpc_open_error，不再无限重试
        assert_eq!(negotiate(1, &invalid), InitVerdict::Fail);
        // 没报版本或报了怪值：沿用写死 v1 时的放行口径，按 v1 走
        assert_eq!(negotiate(2, &json!({ "id": 1, "result": {} })), InitVerdict::Use(1));
        assert_eq!(negotiate(2, &v1(json!("2"))), InitVerdict::Use(1));
        assert_eq!(negotiate(1, &json!({ "id": 1, "result": {} })), InitVerdict::Use(1));
        // 认证错误在 v2 上也先回落；v1 再报才按认证错误归类
        let auth = json!({ "id": 1, "error": { "code": -32000, "message": "Authentication required" } });
        assert_eq!(negotiate(2, &auth), InitVerdict::Retry(1));
        assert_eq!(negotiate(1, &auth), InitVerdict::Fail);
        assert_eq!(classify_rpc_open_error(&auth, "Authentication required", "a", "b").kind, "auth");
    }

    #[test]
    fn v2_requests_use_renamed_methods_and_fields() {
        // 登录：v1 authenticate + authMethods[].id；v2 auth/login + methodId
        let i1 = json!({ "result": { "authMethods": [{ "id": "cursor_login" }] } });
        let i2 = json!({ "result": { "authMethods": [{ "methodId": "cursor_login", "name": "Cursor" }] } });
        assert!(offers_auth(&i1, 1, "cursor_login") && !offers_auth(&i1, 2, "cursor_login"));
        assert!(offers_auth(&i2, 2, "cursor_login") && !offers_auth(&i2, 1, "cursor_login"));
        assert_eq!((auth_method(1), auth_method(2)), ("authenticate", "auth/login"));
        // 分叉：Kimi / Qwen / Antigravity 在握手里声明，Grok 没有（走自家方法）
        assert!(can_fork(&json!({ "result": { "agentCapabilities": { "sessionCapabilities": { "close": {}, "fork": {} } } } })));
        assert!(!can_fork(&json!({ "result": { "agentCapabilities": { "sessionCapabilities": { "resume": {}, "close": {} } } } })));
        // 接回：v1 看 loadSession 用 session/load；v2 看 capabilities.session 用 session/resume
        assert!(can_resume(&json!({ "result": { "agentCapabilities": { "loadSession": true } } }), 1));
        assert!(!can_resume(&json!({ "result": { "agentCapabilities": { "loadSession": true } } }), 2));
        assert!(can_resume(&json!({ "result": { "capabilities": { "session": {} } } }), 2));
        assert!(!can_resume(&json!({ "result": { "capabilities": {} } }), 2));
        for (protocol, method) in [(1, "session/load"), (2, "session/resume")] {
            for mcp_servers in [json!([]), json!([{ "name": "fixture", "command": "fixture" }])] {
                let (actual, params) = resume_request_with_mcp(protocol, "s", "/w", &mcp_servers);
                assert_eq!(actual, method);
                assert_eq!(params, json!({ "sessionId": "s", "cwd": "/w", "mcpServers": mcp_servers }));
            }
        }
        // set_config_option：v2 必须带 type
        assert!(config_params(1, "s", "model", "m").get("type").is_none());
        assert_eq!(config_params(2, "s", "model", "m")["type"], json!("id"));
        // 模式：v1 set_mode；v2 改 category = mode 的配置项，没有就做不到
        let opened = json!({ "result": { "configOptions": [
            { "configId": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "a", "options": [{ "value": "a", "name": "A" }] },
            { "configId": "approval", "name": "Mode", "category": "mode", "type": "select", "currentValue": "default", "options": [{ "value": "plan", "name": "Plan" }] }
        ] } });
        assert_eq!(mode_config_id(&opened).as_deref(), Some("approval"));
        assert_eq!(mode_request(1, "s", "plan", None).unwrap(), ("session/set_mode", json!({ "sessionId": "s", "modeId": "plan" })));
        assert_eq!(
            mode_request(2, "s", "plan", Some("approval")).unwrap(),
            ("session/set_config_option", json!({ "sessionId": "s", "configId": "approval", "value": "plan", "type": "id" }))
        );
        assert!(mode_request(2, "s", "plan", None).is_none());
        // v2 的配置项编号叫 configId：模型核对照样认得
        assert!(has_config(&opened, "model"));
        assert_eq!(config_check(&opened, "model", Some("a")), ModelCheck::Fine);
    }

    #[test]
    fn v2_turn_end_permissions_and_tool_updates_normalize_to_v1_shape() {
        // 一轮由 idle 的 state_update 收；running / 非 state_update 不算
        let idle = |stop: Value| json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": stop });
        assert_eq!(idle_end_events(&idle(json!("end_turn"))), Some(vec![ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }]));
        assert_eq!(idle_end_events(&idle(Value::Null)), Some(vec![ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }]));
        assert_eq!(idle_end_events(&idle(json!("cancelled"))), Some(vec![ChannelEvent::TurnEnd { reason: Some("cancelled".into()) }]));
        let failed = json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "error", "error": { "code": -32603, "message": "boom" } });
        assert_eq!(
            idle_end_events(&failed),
            Some(vec![ChannelEvent::TurnEnd { reason: Some("failed".into()) }, ChannelEvent::ErrorDetail("boom".into())])
        );
        assert_eq!(idle_end_events(&json!({ "sessionUpdate": "state_update", "state": "running" })), None);
        assert_eq!(idle_end_events(&json!({ "sessionUpdate": "agent_message_chunk" })), None);
        // 审批：v1 原样；v2 的 command 主体整理成 execute 工具调用，只讨论档照样拦
        let v1p = json!({ "toolCall": { "toolCallId": "t", "kind": "edit" }, "options": [] });
        assert_eq!(normalize_permission(&v1p, 1), v1p);
        let cmd = json!({ "sessionId": "s", "title": "Run this script?", "subject": { "type": "command", "command": "rm -rf build", "cwd": "/w", "toolCallId": "t1" }, "options": [{ "optionId": "y", "kind": "allow_once" }] });
        let n = normalize_permission(&cmd, 2);
        assert!(is_mutating(&n));
        match approval_event("k", &n) {
            ChannelEvent::ApprovalAsked { call_id, input, .. } => {
                assert_eq!(call_id.as_deref(), Some("t1"));
                assert_eq!(input["command"], json!("rm -rf build"));
            }
            other => panic!("{other:?}"),
        }
        // tool_call 主体：工具调用补丁照用，缺标题时补上提示文字
        let tc = json!({ "title": "Edit file?", "subject": { "type": "tool_call", "toolCall": { "toolCallId": "t2", "kind": "edit" } }, "options": [] });
        let n = normalize_permission(&tc, 2);
        assert_eq!(n["toolCall"]["toolCallId"], json!("t2"));
        assert_eq!(n["toolCall"]["title"], json!("Edit file?"));
        assert!(is_mutating(&n));
        // 没有主体：只有提示文字，给通用审批卡
        let bare = json!({ "title": "Allow network?", "description": "需要联网", "options": [] });
        match approval_event("k", &normalize_permission(&bare, 2)) {
            ChannelEvent::ApprovalAsked { detail, input, .. } => {
                assert!(input.is_null());
                assert_eq!(detail.as_deref(), Some("需要联网"));
            }
            other => panic!("{other:?}"),
        }
        // v2 只有 tool_call_update：首条即创建，cancelled 是终态
        let first = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t3", "title": "Reading configuration file", "kind": "read", "status": "pending" });
        assert!(matches!(map_update(&first).as_slice(), [ChannelEvent::ToolStart { .. }]));
        let gone = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t3", "status": "cancelled" });
        assert_eq!(map_update(&gone), vec![ChannelEvent::ToolEnd { call_id: Some("t3".into()) }]);
    }

    #[test]
    fn kimi_tiers_map_to_acp_modes_with_crossed_names() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(mode_from_args("kimi", &a(&["-m", "x"])), (None, false));
        // 终端 --yolo（Ask When Needed）= ACP auto；终端 --auto（Never Ask）= ACP yolo
        assert_eq!(mode_from_args("kimi", &a(&["-m", "x", "--yolo"])), (Some("yolo"), false));
        assert_eq!(mode_from_args("kimi", &a(&["-m", "x", "--auto"])), (Some("auto"), false));
        assert_eq!(mode_from_args("kimi", &a(&["-m", "x", "--plan"])), (Some("plan"), true));
        assert_eq!(mode_from_args("claude-code", &a(&["--plan"])), (None, false));
        assert_eq!(mode_for_tier("kimi", "ask"), Some(("default", false)));
        // 帮我批准 = yolo（敏感操作仍会问），完全访问 = auto（什么都不问）；弄反等于替人放开权限
        assert_eq!(mode_for_tier("kimi", "auto"), Some(("yolo", false)));
        assert_eq!(mode_for_tier("kimi", "full"), Some(("auto", false)));
        let modes = |d: &str| json!({ "result": { "modes": { "availableModes": [{ "id": "auto", "description": d }] } } });
        assert!(!kimi_modes_swapped(&modes("Run unattended, including sensitive operations, while honoring explicit deny rules.")));
        assert!(kimi_modes_swapped(&modes("Approve routine operations automatically.")));
        assert!(!kimi_modes_swapped(&json!({ "result": {} })));
        assert_eq!((kimi_mode("auto", true), kimi_mode("yolo", true), kimi_mode("plan", true), kimi_mode("auto", false)), ("yolo", "auto", "plan", "auto"));
        assert_eq!((tier_for_mode("kimi", "auto"), tier_for_mode("qwen", "auto-edit"), tier_for_mode("codebuddy", "bypassPermissions")), (Some("full"), None, Some("full")));
        assert_eq!(mode_for_tier("kimi", "discuss"), Some(("plan", true)));
        assert_eq!(mode_for_tier("claude-code", "ask"), None);
        // agy：ask / discuss 支持原地热切；full 须带 --dangerously-skip-permissions 重开，无 auto
        assert_eq!(mode_for_tier("agy", "ask"), Some(("default", false)));
        assert_eq!(mode_for_tier("agy", "discuss"), Some(("plan", true)));
        assert_eq!(mode_for_tier("agy", "auto"), None);
        assert_eq!(mode_for_tier("agy", "full"), None);
        assert_eq!(mode_from_args("agy", &a(&["--mode", "plan"])), (Some("plan"), true));
        // gemini：ask / full / discuss
        assert_eq!(mode_for_tier("gemini", "ask"), Some(("default", false)));
        assert_eq!(mode_for_tier("gemini", "full"), Some(("yolo", false)));
        assert_eq!(mode_for_tier("gemini", "discuss"), Some(("plan", true)));
        assert_eq!(mode_for_tier("gemini", "auto"), None);
        assert_eq!(mode_from_args("gemini", &a(&["--approval-mode", "yolo"])), (Some("yolo"), false));
        // codebuddy：四档全支持
        assert_eq!(mode_for_tier("codebuddy", "ask"), Some(("default", false)));
        assert_eq!(mode_for_tier("codebuddy", "auto"), Some(("auto", false)));
        assert_eq!(mode_for_tier("codebuddy", "full"), Some(("bypassPermissions", false)));
        assert_eq!(mode_for_tier("codebuddy", "discuss"), Some(("plan", true)));
        assert_eq!(mode_from_args("codebuddy", &a(&["--permission-mode", "auto"])), (Some("auto"), false));
        // grok / cursor：无 ACP modes 列表，但只讨论档由宿主拒改写审批
        assert_eq!(mode_from_args("grok", &a(&["--permission-mode", "plan"])), (None, true));
        assert_eq!(mode_from_args("cursor", &a(&["--plan"])), (None, true));
        // grok 注册表的只读参数是 dontAsk + read-only 沙箱：原先只认 plan，只讨论档整个失守
        let grok_readonly: Vec<String> = crate::agent_specs::agent_spec("grok")
            .unwrap()
            .readonly_args
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(mode_from_args("grok", &grok_readonly), (None, true));
        assert_eq!(mode_from_args("grok", &a(&["--permission-mode", "default"])), (None, false));
    }

    #[test]
    fn discuss_allows_only_safe_mesa_desk_and_peek_commands() {
        assert!(is_safe_mesa_coord_command_str("\"$MESA_DESK_TOOL\" desk list"));
        assert!(is_safe_mesa_coord_command_str(
            "\"$MESA_DESK_TOOL\" desk send Codex \"请修改 src/a.ts && 跑检查\" --scope src/a.ts --verify 'npm test'"
        ));
        assert!(is_safe_mesa_coord_command_str("& $env:MESA_DESK_TOOL desk read Claude"));
        assert!(is_safe_mesa_coord_command_str("\"$MESA_PEEK_TOOL\" peek changes --worker Codex"));
        assert!(is_safe_mesa_coord_command_str(
            "MSG=$(cat <<'EOF'\n### 方案\n1. 修改 $(不会展开)\nEOF\n)\n\"$MESA_DESK_TOOL\" desk send Claude \"$MSG\""
        ));
        // 越权拼接、重定向、未加单引号 heredoc、双引号命令替换与非协调命令一律硬拦
        assert!(!is_safe_mesa_coord_command_str("\"$MESA_DESK_TOOL\" desk list && rm -rf /tmp/x"));
        assert!(!is_safe_mesa_coord_command_str("\"$MESA_DESK_TOOL\" desk list; touch a.txt"));
        assert!(!is_safe_mesa_coord_command_str("\"$MESA_DESK_TOOL\" desk list > out.txt"));
        assert!(!is_safe_mesa_coord_command_str("\"$MESA_DESK_TOOL\" desk send Claude \"$(touch pwn)\""));
        assert!(!is_safe_mesa_coord_command_str("MSG=$(cat <<EOF\n$(touch pwn)\nEOF\n)\n\"$MESA_DESK_TOOL\" desk send Claude \"$MSG\""));
        assert!(!is_safe_mesa_coord_command_str("npm test"));
        assert!(!is_safe_mesa_coord_command(&json!({
            "toolCall": { "kind": "edit", "title": "\"$MESA_DESK_TOOL\" desk list" }
        })));
        assert!(is_safe_mesa_coord_command(&json!({
            "toolCall": { "kind": "execute", "rawInput": { "CommandLine": "\"$MESA_DESK_TOOL\" desk list" } }
        })));
    }

    #[test]
    fn acp_cli_args_keep_permission_and_effort_flags() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let bin = Path::new("/c");
        let base = |rest: &[&str]| {
            let mut v = a(&["stdio-bridge", "--", "/c"]);
            v.extend(a(rest));
            v
        };
        // Cursor：完全访问 / 帮我批准 / 只讨论都靠重开带旗标（没有 ACP 模式热切），旗标放在 acp 前
        assert_eq!(acp_cli_args("cursor", bin, &a(&["--model", "m", "--force"])), base(&["--model", "m", "--force", "acp"]));
        assert_eq!(acp_cli_args("cursor", bin, &a(&["--auto-review"])), base(&["--auto-review", "acp"]));
        assert_eq!(acp_cli_args("cursor", bin, &a(&["--plan"])), base(&["--plan", "acp"]));
        // CodeBuddy：思考档 --effort 带进 ACP 进程
        assert_eq!(
            acp_cli_args("codebuddy", bin, &a(&["--model", "m1", "--effort", "high"])),
            base(&["--acp", "--model", "m1", "--effort", "high"]),
        );
        // Grok 只讨论：不能因为别的参数顺手带上 --always-approve
        let out = acp_cli_args("grok", bin, &a(&["--permission-mode", "dontAsk", "--sandbox", "read-only", "--yolo"]));
        assert!(!out.iter().any(|x| x == "--always-approve"), "{out:?}");
    }

    #[test]
    fn stale_approvals_answer_cancelled_and_late_tool_params_are_reported() {
        assert_eq!(cancelled(&json!(7))["result"]["outcome"]["outcome"], "cancelled");
        assert_eq!(cancelled(&json!("r-1"))["id"], "r-1");
        // 先报空参、再在 in_progress 里补参数：按同一个工具再报一次
        let ev = map_update(&json!({"sessionUpdate":"tool_call_update","toolCallId":"t9","status":"in_progress",
            "kind":"execute","rawInput":{"command":"rm -rf build"}}));
        assert!(matches!(&ev[..], [ChannelEvent::ToolStart { call_id, name, input }]
            if call_id.as_deref() == Some("t9") && name == "Bash" && input["command"] == "rm -rf build"));
        // 只补标题（Gemini 的命令在标题里）
        let ev = map_update(&json!({"sessionUpdate":"tool_call_update","toolCallId":"t9","kind":"execute","title":"npm test"}));
        assert!(matches!(&ev[..], [ChannelEvent::ToolStart { input, .. }] if input["command"] == "npm test"));
    }

    #[test]
    fn early_acp_models_list_is_checked_too() {
        let opened = json!({"result":{"models":{"currentModelId":"a","availableModels":[{"modelId":"a"},{"modelId":"b"}]}}});
        assert!(!has_config(&opened, "model"));
        assert_eq!(models_check(&opened, Some("b")), ModelCheck::Switch("b".into()));
        assert_eq!(models_check(&opened, Some("a")), ModelCheck::Fine);
        assert_eq!(models_check(&opened, Some("z")), ModelCheck::Missing { want: "z".into(), current: "a".into() });
        assert_eq!(models_check(&json!({"result":{}}), Some("b")), ModelCheck::Fine);
        // agy 的思考档配置项 thought_level 照 configOptions 核对
        let agy = json!({"result":{"configOptions":[{"id":"thought_level","currentValue":"low","options":[{"value":"low"},{"value":"high"}]}]}});
        assert!(has_config(&agy, "thought_level"));
        assert_eq!(config_check(&agy, "thought_level", Some("high")), ModelCheck::Switch("high".into()));
    }

    #[test]
    fn acp_cli_args_build_exact_per_agent_commands() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let bin = Path::new("/usr/local/bin/cli");
        assert_eq!(acp_cli_args("kimi", bin, &a(&["-m", "x"])), a(&["stdio-bridge", "--", "/usr/local/bin/cli", "acp"]));
        assert_eq!(
            acp_cli_args("agy", bin, &a(&["--settings", "/s.json", "--dangerously-skip-permissions", "--gemini_dir=/g"])),
            a(&["stdio-bridge", "--", "/usr/local/bin/cli", "acp", "--dangerously-skip-permissions", "--gemini_dir", "/g"]),
        );
        assert_eq!(
            acp_cli_args("agy", bin, &a(&["--app_data_dir=antigravity", "--conversation", "desk-1"])),
            a(&["stdio-bridge", "--", "/usr/local/bin/cli", "acp", "--app_data_dir", "antigravity"]),
        );
        assert_eq!(
            acp_cli_args("gemini", bin, &a(&["-m", "g3", "--approval-mode", "plan"])),
            a(&["stdio-bridge", "--", "/usr/local/bin/cli", "--acp", "-m", "g3", "--approval-mode", "plan"]),
        );
        assert_eq!(
            acp_cli_args("codebuddy", bin, &a(&["--settings", "/c.json", "--model", "m1", "-r", "old"])),
            a(&["stdio-bridge", "--", "/usr/local/bin/cli", "--acp", "--settings", "/c.json", "--model", "m1"]),
        );
        assert_eq!(
            acp_cli_args("grok", bin, &a(&["-m", "g1", "--effort", "high", "--permission-mode", "bypassPermissions"])),
            a(&["stdio-bridge", "--", "/usr/local/bin/cli", "agent", "-m", "g1", "--reasoning-effort", "high", "--always-approve", "--no-leader", "stdio"]),
        );
        assert_eq!(
            acp_cli_args("cursor", bin, &a(&["--model", "sonnet-4"])),
            a(&["stdio-bridge", "--", "/usr/local/bin/cli", "--model", "sonnet-4", "acp"]),
        );
    }

    #[test]
    fn gemini_and_codebuddy_approval_payloads_extract_command_and_name() {
        // Gemini：kind=execute 且无 rawInput，待执行命令在 title 里
        match approval_event("g1", &json!({"toolCall":{"toolCallId":"t1","kind":"execute","title":"echo mesa > a.txt"}})) {
            ChannelEvent::ApprovalAsked { name, input, .. } => {
                assert_eq!(name.as_deref(), Some("Bash"));
                assert_eq!(input["command"], "echo mesa > a.txt");
            }
            other => panic!("{other:?}"),
        }
        // CodeBuddy：工具名在 _meta["codebuddy.ai/toolName"]，参数在 rawInput
        match approval_event("c1", &json!({"toolCall":{"toolCallId":"t2","rawInput":{"command":"ls"},"_meta":{"codebuddy.ai/toolName":"Bash"}}})) {
            ChannelEvent::ApprovalAsked { name, input, .. } => {
                assert_eq!(name.as_deref(), Some("Bash"));
                assert_eq!(input["command"], "ls");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn session_updates_map_to_channel_events() {
        let ev = map_update(&json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"第一段"}}));
        assert!(matches!(&ev[..], [ChannelEvent::TextDelta(t)] if t == "第一段"));
        let ev = map_update(&json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"想一下"}}));
        assert!(matches!(&ev[..], [ChannelEvent::ThinkingDelta(t)] if t == "想一下"));
        // Kimi：kind execute、参数 JSON 写在 content 文字里
        let ev = map_update(&json!({"sessionUpdate":"tool_call","toolCallId":"0:c1","title":"Bash","kind":"execute","status":"pending",
            "content":[{"type":"content","content":{"type":"text","text":"{\"command\": \"echo mesa > a.txt\"}"}}]}));
        match &ev[..] {
            [ChannelEvent::ToolStart { call_id, name, input }] => {
                assert_eq!(call_id.as_deref(), Some("0:c1"));
                assert_eq!(name, "Bash");
                assert_eq!(input["command"], "echo mesa > a.txt");
            }
            other => panic!("{other:?}"),
        }
        // agy：rawInput、标题是命令本身
        let ev = map_update(&json!({"sessionUpdate":"tool_call","toolCallId":"t2","title":"echo mesa > a.txt","kind":"execute",
            "rawInput":{"CommandLine":"echo mesa > a.txt"}}));
        assert!(matches!(&ev[..], [ChannelEvent::ToolStart { name, input, .. }] if name == "Bash" && input["CommandLine"] == "echo mesa > a.txt"));
        assert!(matches!(&map_update(&json!({"sessionUpdate":"tool_call_update","toolCallId":"0:c1","status":"completed"}))[..],
            [ChannelEvent::ToolEnd { call_id }] if call_id.as_deref() == Some("0:c1")));
        assert!(map_update(&json!({"sessionUpdate":"tool_call_update","toolCallId":"0:c1","status":"in_progress"})).is_empty());
        assert!(map_update(&json!({"sessionUpdate":"usage_update"})).is_empty());
    }

    #[test]
    fn permission_choice_maps_to_option_ids_and_discuss_blocks_mutations() {
        let kimi = permission_options(&json!({"options":[
            {"optionId":"approve_once","kind":"allow_once"},{"optionId":"approve_always","kind":"allow_always"},{"optionId":"reject","kind":"reject_once"}]}));
        assert_eq!(pick_option(&kimi, "allow").as_deref(), Some("approve_once"));
        assert_eq!(pick_option(&kimi, "allow_always").as_deref(), Some("approve_always"));
        assert_eq!(pick_option(&kimi, "deny").as_deref(), Some("reject"));
        // agy 没有「总是允许」：退回允许一次
        let agy = permission_options(&json!({"options":[{"optionId":"allow","kind":"allow_once"},{"optionId":"deny","kind":"reject_once"}]}));
        assert_eq!(pick_option(&agy, "allow_always").as_deref(), Some("allow"));
        assert!(is_mutating(&json!({"toolCall":{"title":"Bash"}})));
        assert!(is_mutating(&json!({"toolCall":{"kind":"edit","title":"改 a.txt"}})));
        assert!(!is_mutating(&json!({"toolCall":{"kind":"read","title":"读 a.txt"}})));
        // 审批不带参数（Kimi）：不硬给名字，由前面 tool_call 登记的工具补；说明文字留作 detail
        match approval_event("7", &json!({"toolCall":{"toolCallId":"0:c1","title":"Bash",
            "content":[{"type":"content","content":{"type":"text","text":"Requesting approval to Running: echo mesa"}}]}})) {
            ChannelEvent::ApprovalAsked { request_id, call_id, name, replyable, detail, .. } => {
                assert_eq!(request_id.as_deref(), Some("7"));
                assert_eq!(call_id.as_deref(), Some("0:c1"));
                assert_eq!(name, None);
                assert!(replyable);
                assert_eq!(detail.as_deref(), Some("Requesting approval to Running: echo mesa"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn model_check_switches_or_reports_when_session_model_differs() {
        let opened = |cur: &str| json!({"result":{"configOptions":[{"id":"model","currentValue":cur,
            "options":[{"value":"__kimi_env_model__"},{"value":"kimi-k3"}]}]}});
        assert_eq!(config_check(&opened("__kimi_env_model__"), "model", Some("__kimi_env_model__")), ModelCheck::Fine);
        assert_eq!(config_check(&opened("kimi-k3"), "model", Some("__kimi_env_model__")), ModelCheck::Switch("__kimi_env_model__".into()));
        assert_eq!(
            config_check(&opened("kimi-k3"), "model", Some("gpt-x")),
            ModelCheck::Missing { want: "gpt-x".into(), current: "kimi-k3".into() }
        );
        assert_eq!(config_check(&opened("kimi-k3"), "model", None), ModelCheck::Fine, "没选模型不核对");
        assert_eq!(config_check(&json!({"result":{}}), "model", Some("x")), ModelCheck::Fine, "不报模型的家不核对");
        // 思考档：Kimi 的 thinking 开关只有 on / off
        let thinking = json!({"result":{"configOptions":[{"id":"thinking","currentValue":"on","options":[{"value":"off"},{"value":"on"}]}]}});
        assert_eq!(config_check(&thinking, "thinking", thinking_switch(Some("off"))), ModelCheck::Switch("off".into()));
        assert_eq!(config_check(&thinking, "thinking", thinking_switch(Some("high"))), ModelCheck::Fine);
        assert_eq!(thinking_switch(Some("inject")), None, "策略占位不核对");
        assert_eq!(thinking_switch(None), None);
    }

    #[test]
    fn prompt_reply_ends_turn_with_stop_reason_or_redacted_error() {
        assert!(matches!(&prompt_end_events(&json!({"id":3,"result":{"stopReason":"cancelled"}}))[..],
            [ChannelEvent::TurnEnd { reason }] if reason.as_deref() == Some("cancelled")));
        let ev = prompt_end_events(&json!({"id":3,"error":{"code":-32603,"message":"upstream 401 sk-live-secret-987654321"}}));
        assert!(matches!(&ev[0], ChannelEvent::TurnEnd { reason } if reason.as_deref() == Some("failed")));
        assert!(matches!(&ev[1], ChannelEvent::ErrorDetail(m) if !m.contains("987654321")));
        assert!(constant_eq("abc", "abc") && !constant_eq("abc", "abd") && !constant_eq("abc", "ab"));
    }

    #[test]
    fn clean_cwd_strips_windows_verbatim_prefix() {
        assert_eq!(clean_cwd(r"\\?\C:\Users\demo\work"), r"C:\Users\demo\work");
        assert_eq!(clean_cwd(r"\\?\UNC\server\share\repo"), r"\\server\share\repo");
        assert_eq!(clean_cwd(r"C:\Users\demo\work"), r"C:\Users\demo\work");
    }

    #[test]
    fn find_transcript_in_locates_all_acp_agents_under_roots() {
        let root = std::env::temp_dir().join(format!("ccode-acp-ft-{}", uuid::Uuid::new_v4()));
        let kimi = root.join(".kimi-code").join("sessions").join("wd_work_1").join("session_k1").join("agents").join("main");
        std::fs::create_dir_all(&kimi).unwrap();
        std::fs::write(kimi.join("wire.jsonl"), "{}\n").unwrap();
        let gemini = root.join(".gemini").join("tmp").join("slug-1").join("chats");
        std::fs::create_dir_all(&gemini).unwrap();
        std::fs::write(gemini.join("session-2026-11-27-86e4e151.json"), "{}\n").unwrap();
        let cb = root.join(".codebuddy").join("projects").join("c-Users-work");
        std::fs::create_dir_all(&cb).unwrap();
        std::fs::write(cb.join("cb-sid-1.jsonl"), "{}\n").unwrap();
        let grok = root.join(".grok").join("sessions").join("C%3A%5Cwork").join("grk-1");
        std::fs::create_dir_all(&grok).unwrap();
        std::fs::write(grok.join("updates.jsonl"), "{}\n").unwrap();
        let roots = crate::sessions::SessionRoots::at(&root);
        assert!(find_transcript_in("kimi", "session_k1", &roots).is_some_and(|p| p.ends_with("wire.jsonl")));
        assert!(find_transcript_in("gemini", "86e4e151-197b-4686", &roots).is_some_and(|p| p.ends_with("86e4e151.json")));
        assert!(find_transcript_in("codebuddy", "cb-sid-1", &roots).is_some_and(|p| p.ends_with("cb-sid-1.jsonl")));
        assert!(find_transcript_in("grok", "grk-1", &roots).is_some_and(|p| p.ends_with("updates.jsonl")));
        assert!(find_transcript_in("kimi", "nope", &roots).is_none());
        assert!(find_transcript_in("grok", "nope", &roots).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn classify_rpc_open_error_distinguishes_auth_from_compat() {
        let auth_code = json!({"error":{"code":-32000,"message":"failed"}});
        let r = classify_rpc_open_error(&auth_code, "failed", "原生模式没开成会话", "已自动改用兼容模式继续");
        assert_eq!(r.kind, "auth");
        assert!(r.reason.contains("终端里登录"));

        let auth_msg = json!({"error":{"code":-32603,"message":"Unauthenticated user"}});
        let r = classify_rpc_open_error(&auth_msg, "Unauthenticated user", "原生模式没开成会话", "已自动改用兼容模式继续");
        assert_eq!(r.kind, "auth");

        let compat = json!({"error":{"code":-32601,"message":"method not found"}});
        let r = classify_rpc_open_error(&compat, "method not found", "原生协议没连上", "已自动改用兼容模式继续");
        assert_eq!(r.kind, "compat");
        assert!(r.reason.contains("兼容模式"));
    }

    #[test]
    fn turn_busy_follows_v2_running_and_v1_prompt() {
        let mut v1 = AcpState { protocol: 1, ..Default::default() };
        assert!(!v1.turn_busy());
        v1.prompt = Some(1);
        assert!(v1.turn_busy());
        v1.prompt = None;
        assert!(!v1.turn_busy());

        let mut v2 = AcpState { protocol: 2, prompt: Some(2), running: true, ..Default::default() };
        assert!(v2.turn_busy());
        // v2：state_update(idle) 先于 session/prompt 回包到达时，running 已置 false，不得误拦紧接的排队续发
        v2.running = false;
        assert!(!v2.turn_busy());
    }

    #[test]
    fn extract_native_config_parses_v1_v2_config_options_and_legacy_models() {
        // v1 configOptions（扁平 + 过滤 __kimi_env_model__ 占位符）
        let kimi = json!({
            "result": {
                "configOptions": [
                    { "id": "model", "currentValue": "__kimi_env_model__", "options": [{ "value": "__kimi_env_model__" }, { "value": "kimi-k2.5" }] },
                    { "id": "thinking", "currentValue": "on", "options": [{ "value": "off" }, { "value": "on" }] }
                ]
            }
        });
        let info = extract_native_config(&kimi, 1);
        let dto = info.to_dto().expect("应产出 NativeConfigDto");
        assert_eq!(dto.model, None, "占位符 __kimi_env_model__ 不应污染当前模型");
        assert_eq!(dto.models, vec!["kimi-k2.5"]);
        assert!(dto.can_set_model);
        assert_eq!(dto.effort.as_deref(), Some("on"));
        assert_eq!(dto.effort_options, vec!["off", "on"]);
        assert!(dto.can_set_effort);

        // v2 configOptions（configId + category + 分组 options）
        let v2 = json!({
            "result": {
                "configOptions": [
                    { "configId": "mode_opt", "category": "mode", "currentValue": "default", "options": [{ "value": "default" }] },
                    {
                        "configId": "mdl",
                        "category": "model",
                        "currentValue": "gemini-2.5-pro",
                        "options": [
                            { "group": "pro", "options": [{ "value": "gemini-2.5-pro" }, { "value": "gemini-2.5-flash" }] }
                        ]
                    },
                    { "configId": "reasoning_effort", "category": "thought_level", "currentValue": "medium", "options": [{ "value": "none" }, { "value": "low" }, { "value": "medium" }, { "value": "high" }] }
                ]
            }
        });
        let info2 = extract_native_config(&v2, 2);
        assert_eq!(info2.mode_config.as_deref(), Some("mode_opt"));
        assert_eq!(info2.model_config.as_deref(), Some("mdl"));
        let dto2 = info2.to_dto().unwrap();
        assert_eq!(dto2.model.as_deref(), Some("gemini-2.5-pro"));
        assert_eq!(dto2.models, vec!["gemini-2.5-pro", "gemini-2.5-flash"]);
        assert_eq!(dto2.effort.as_deref(), Some("medium"));
        assert!(dto2.can_set_effort);

        // v1 早期 result.models（无 configOptions.model 时回落 session/set_model）
        let legacy = json!({
            "result": {
                "models": {
                    "currentModelId": "grok-4",
                    "availableModels": [{ "modelId": "grok-4" }, { "modelId": "grok-4-fast" }]
                }
            }
        });
        let info3 = extract_native_config(&legacy, 1);
        assert!(info3.has_legacy_models);
        let dto3 = info3.to_dto().unwrap();
        assert_eq!(dto3.model.as_deref(), Some("grok-4"));
        assert_eq!(dto3.models, vec!["grok-4", "grok-4-fast"]);
        assert!(dto3.can_set_model);
        assert!(!dto3.can_set_effort);
        // v2 不认旧 result.models
        assert!(extract_native_config(&legacy, 2).to_dto().is_none());
    }

    #[test]
    fn resolve_acp_effort_value_maps_thinking_qwen_and_direct_levels() {
        let on_off = vec!["off".into(), "on".into()];
        assert_eq!(resolve_acp_effort_value("thinking", &on_off, "high").as_deref(), Some("on"));
        assert_eq!(resolve_acp_effort_value("thinking", &on_off, "off").as_deref(), Some("off"));
        assert_eq!(resolve_acp_effort_value("thinking", &on_off, "").as_deref(), None);

        let qwen = vec!["none".into(), "default".into(), "low".into(), "medium".into(), "high".into()];
        assert_eq!(resolve_acp_effort_value("reasoning_effort", &qwen, "off").as_deref(), Some("none"));
        assert_eq!(resolve_acp_effort_value("reasoning_effort", &qwen, "High").as_deref(), Some("high"));
        assert_eq!(resolve_acp_effort_value("reasoning_effort", &qwen, "").as_deref(), Some("default"));
        assert_eq!(resolve_acp_effort_value("reasoning_effort", &qwen, "max"), None);
    }

    #[test]
    fn map_update_parses_commands_plan_and_usage_updates() {
        let cmds = map_update(&json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                { "name": "review", "description": "Code review sk-live-secret-123456789", "input": { "hint": "branch" } },
                { "name": "/compact", "description": "Compact context" },
                { "name": "REVIEW", "description": "duplicate ignored" }
            ]
        }));
        match &cmds[..] {
            [ChannelEvent::Commands(list)] => {
                assert_eq!(list.len(), 2);
                assert_eq!(list[0].name, "review");
                assert!(!list[0].description.as_deref().unwrap_or("").contains("123456789"));
                assert_eq!(list[0].input_hint.as_deref(), Some("branch"));
                assert_eq!(list[1].name, "compact");
            }
            other => panic!("unexpected commands events: {other:?}"),
        }

        let plan = map_update(&json!({
            "sessionUpdate": "plan_update",
            "entries": [
                { "content": "读取代码", "status": "completed", "priority": "high" },
                { "title": "运行测试", "status": "in-progress" },
                { "text": "提交补丁", "status": "todo" }
            ]
        }));
        match &plan[..] {
            [ChannelEvent::Plan(entries)] => {
                assert_eq!(entries.len(), 3);
                assert_eq!(entries[0].status, "completed");
                assert_eq!(entries[1].text, "运行测试");
                assert_eq!(entries[1].status, "in_progress");
                assert_eq!(entries[2].status, "pending");
            }
            other => panic!("unexpected plan events: {other:?}"),
        }

        let usage = map_update(&json!({
            "sessionUpdate": "usage_update",
            "used": 42000,
            "size": 200000
        }));
        assert_eq!(usage, vec![ChannelEvent::Usage(ChannelUsageDto { used: 42000, size: Some(200000) })]);
    }

    #[test]
    fn map_live_tool_patch_extracts_streaming_output_diff_and_subagent_parent() {
        // 含结构化 diff 与文本输出的工具更新
        let patch = map_live_tool_patch(
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-1",
                "status": "in_progress",
                "title": "Edit src/app.ts",
                "content": [
                    { "type": "content", "content": { "type": "text", "text": "applying edit..." } },
                    { "type": "diff", "path": "src/app.ts", "oldText": "const a = 1;", "newText": "const a = 2;" }
                ]
            }),
            None,
        )
        .expect("应产出 LiveToolPatch");
        match patch {
            ChannelEvent::LiveToolPatch { call_id, parent_id, status, output_delta, diff, .. } => {
                assert_eq!(call_id, "tc-1");
                assert_eq!(parent_id, None);
                assert_eq!(status, Some("running"));
                assert_eq!(output_delta.as_deref(), Some("applying edit..."));
                let d = diff.expect("应提取 diff");
                assert_eq!(d.path, "src/app.ts");
                assert_eq!(d.old_text.as_deref(), Some("const a = 1;"));
                assert_eq!(d.new_text.as_deref(), Some("const a = 2;"));
            }
            other => panic!("unexpected patch: {other:?}"),
        }

        // Kimi 初始 tool_call 的 JSON 参数 content 不当作输出流
        let kimi_start = map_live_tool_patch(
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "k1",
                "title": "Bash",
                "kind": "execute",
                "content": [{ "type": "content", "content": { "type": "text", "text": "{\"command\":\"ls\"}" } }]
            }),
            None,
        );
        assert!(kimi_start.is_none());

        // v2 子代理工具调用携带 parent_id
        let sub = map_live_tool_patch(
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "sub-c1",
                "status": "in_progress",
                "kind": "read",
                "title": "Read README.md"
            }),
            Some("sub-session-9"),
        )
        .expect("子代理工具进展应产出 LiveToolPatch");
        assert!(matches!(
            sub,
            ChannelEvent::LiveToolPatch { call_id, parent_id, .. }
                if call_id == "sub-c1" && parent_id.as_deref() == Some("sub-session-9")
        ));
    }

    #[test]
    fn multimodal_image_blocks_respect_capabilities_whitelist_and_exclusions() {
        // 1. initialize 协商图片能力（v1 & v2）
        let init_v1 = json!({ "result": { "agentCapabilities": { "promptCapabilities": { "image": true } } } });
        let init_v1_no = json!({ "result": { "agentCapabilities": { "promptCapabilities": { "image": false } } } });
        let init_v2 = json!({ "result": { "capabilities": { "prompt": { "image": true } } } });
        assert!(supports_image_prompt(&init_v1, 1));
        assert!(!supports_image_prompt(&init_v1_no, 1));
        assert!(supports_image_prompt(&init_v2, 2));

        // 2. 行识别：跳过改图前缀、URL、SVG 与自然语言句子
        assert_eq!(standalone_image_path_from_line("原图：/tmp/a.png"), None);
        assert_eq!(standalone_image_path_from_line("标注图：/tmp/b.png"), None);
        assert_eq!(standalone_image_path_from_line("https://example.com/a.png"), None);
        assert_eq!(standalone_image_path_from_line("/tmp/diagram.svg"), None);
        assert_eq!(standalone_image_path_from_line("请看 figures/a.png，然后修图"), None);
        assert_eq!(standalone_image_path_from_line("'figures/a b.png'").as_deref(), Some("figures/a b.png"));

        // 3. 真实临时目录白名单抽图与 image-gen 排除
        let dir = std::env::temp_dir().join(format!("ccode-acp-img-{}", uuid::Uuid::new_v4()));
        let outside = std::env::temp_dir().join(format!("ccode-acp-outside-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("figs")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let ok_img = dir.join("figs").join("shot.png");
        let outside_img = outside.join("secret.png");
        std::fs::write(&ok_img, b"\x89PNG\r\n\x1a\nfake").unwrap();
        std::fs::write(&outside_img, b"\x89PNG\r\n\x1a\nno").unwrap();

        let cwd = dir.to_string_lossy().into_owned();
        let prompt = format!(
            "figs/shot.png\n{}\n原图：{}\n请描述这张图",
            outside_img.display(),
            ok_img.display()
        );
        let imgs = extract_prompt_images(&prompt, Some(&cwd));
        assert_eq!(imgs.len(), 1, "只编码白名单内普通图片，越权路径与原图前缀均跳过");
        assert_eq!(imgs[0].mime, "image/png");
        assert!(!imgs[0].data_b64.is_empty());

        let blocks = build_acp_prompt_blocks(&prompt, &imgs);
        assert_eq!(blocks[0]["type"], "image");
        assert_eq!(blocks[0]["mimeType"], "image/png");
        assert_eq!(blocks[1]["type"], "text");
        assert_eq!(blocks[1]["text"], prompt);

        // 出图模式指令一律不升级为图片块
        let gen_msg = format!(
            "使用 image-gen 技能出图（出图模型 gpt-image-1，用 $MESA_IMAGE_TOOL 出图工具）：\nfigs/shot.png\n重画一张"
        );
        assert!(extract_prompt_images(&gen_msg, Some(&cwd)).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }
}
