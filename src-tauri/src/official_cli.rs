//! 经官方 CLI 取官方账号的登录、套餐与额度（2026-12-01 用户拍板，safety.md「官方订阅令牌红线」）。
//!
//! Mesa 不读、不存、不刷新官方订阅令牌，也不拿令牌直连厂商接口；这里只拉起用户本机未修改的官方 CLI，
//! 由 CLI 用它自己的登录去问它自己的服务（需要时 CLI 自己续期、自己写回），Mesa 只读 CLI 报出来的结果。
//! 本机实测（2026-12-01）：
//! - Claude Code 2.1.326：`claude auth status --json` 报 loggedIn / authMethod / email / subscriptionType / planTier（本地读，不续期）；
//!   `claude -p /usage --output-format json` 是本地命令（`local_command: "usage"`、0 轮、0 token），令牌过期时先续期，
//!   `result` 文字里有「Current session: N% used · resets …」「Current week (all models): N% used · resets …」。
//! - Codex 0.172.0：`codex app-server`（stdio JSON-RPC，协议由 `codex app-server generate-ts` 导出核对）的
//!   `account/read`（邮箱、套餐）、`account/rateLimits/read`（各窗口用量、重置卡明细、此刻是否被卡住）、
//!   `account/rateLimitResetCredit/consume`（用一张重置卡，带幂等键）。
//! - Grok Build 1.0.92 有 `grok usage --json`，但要走 Grok 后台服务，本机没有 Grok 官方登录、输出格式没法实测；
//!   Kimi Code 2.8.0 只有界面里的 `/usage`。这两家实测前不接入，余量卡写「暂不提供」。
//!
//! 硬条件（2026-12-01 用户拍板，沿用 2026-11-26 代为续期的口径）：后台自动查只在设置里配了出网代理时进行
//! （避免从国内出口直连官方）；没配时只有用户点刷新、用重置卡这类显式操作才查一次，走系统环境。
//! 拉起时清掉网关 / API Key 变量（否则 CLI 走 Key 模式、不碰官方登录），Claude 另外不加载任何设置源并关掉 hooks。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime};

const CLI_TIMEOUT: Duration = Duration::from_secs(30);
const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(8);

/// 拉起 Claude Code 时要清掉的变量：任一存在都会让它绕开官方登录
const CLAUDE_STRIP_ENV: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];
const CODEX_STRIP_ENV: &[&str] = &["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"];

/// 这一次能不能拉官方 CLI 去查：配了出网代理 → 带上代理；没配 → 只有用户显式操作（`user_initiated`）才查，走系统环境。
/// 返回 None = 这次不查（后台自动查、又没配代理）
pub(crate) fn outbound_for(user_initiated: bool) -> Option<Vec<(String, String)>> {
    outbound_for_with(crate::settings::official_outbound_env(), user_initiated)
}

fn outbound_for_with(outbound: Vec<(String, String)>, user_initiated: bool) -> Option<Vec<(String, String)>> {
    (!outbound.is_empty() || user_initiated).then_some(outbound)
}

/// 出网代理 + 清掉绕开官方登录的变量；固定在家目录运行（CLI 会按运行目录建项目目录，固定一处不乱留）
fn prepare(cmd: &mut crate::process::BackgroundCommand, outbound: &[(String, String)], strip: &[&str]) {
    for k in strip {
        cmd.env_remove(k);
    }
    for (k, v) in outbound {
        cmd.env(k, v);
    }
    if let Some(home) = crate::dirs::home_dir() {
        cmd.current_dir(home);
    }
}

/// background_command().spawn() 在 Windows 上返回带诊断追踪的 TrackedChild，其他平台是 Child（同 mobile_workbench.rs）
#[cfg(windows)]
type BgChild = crate::process::TrackedChild;
#[cfg(not(windows))]
type BgChild = std::process::Child;

fn wait_child(child: &mut BgChild, timeout: Duration) -> Option<std::process::ExitStatus> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => return Some(st),
            Ok(None) if std::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => return None,
        }
    }
}

// ===== Claude Code =====

/// `claude auth status --json` 里 Mesa 用得到的几项（都不是令牌）
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ClaudeAuth {
    pub logged_in: bool,
    /// 用的是 Claude 订阅登录（`authMethod == "claude.ai"`），不是 API Key / 环境变量里的令牌
    pub subscription: bool,
    pub email: Option<String>,
    pub subscription_type: Option<String>,
    pub plan_tier: Option<String>,
}

pub(crate) fn parse_claude_auth_status(text: &str) -> Option<ClaudeAuth> {
    let v: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let pick = |k: &str| {
        v.get(k)
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Some(ClaudeAuth {
        logged_in: v.get("loggedIn")?.as_bool()?,
        subscription: v.get("authMethod").and_then(|m| m.as_str()) == Some("claude.ai"),
        email: pick("email"),
        subscription_type: pick("subscriptionType"),
        plan_tier: pick("planTier"),
    })
}

/// 阻塞：问 Claude Code 某个配置目录（None = 默认目录）的登录状态。本地读，不联网、不续期，所以不受出网代理条件限制。
/// None = 问不到（没装、超时、输出变了）
pub(crate) fn claude_auth_status(config_dir: Option<&Path>) -> Option<ClaudeAuth> {
    if cfg!(test) {
        return None;
    }
    let text = crate::agents::claude_cli_output(&["auth", "status", "--json"], config_dir, AUTH_STATUS_TIMEOUT)?;
    parse_claude_auth_status(&text)
}

/// 阻塞：用 Claude Code 退出某个隔离配置目录的登录（删隔离号时用；CLI 自己清掉它的登录存储）
pub(crate) fn claude_logout(config_dir: &Path) {
    if cfg!(test) {
        return;
    }
    let _ = crate::agents::claude_cli_output(&["auth", "logout"], Some(config_dir), AUTH_STATUS_TIMEOUT);
}

fn claude_usage_args() -> Vec<&'static str> {
    vec![
        "-p",
        "/usage",
        "--no-session-persistence",
        "--output-format",
        "json",
        "--tools",
        "",
        "--setting-sources",
        "",
        "--settings",
        r#"{"disableAllHooks":true}"#,
        "--strict-mcp-config",
    ]
}

/// `claude -p /usage --output-format json` 的结果：本地命令成功才取 `result` 文字；落到模型回合（会耗额度）或出错都不算
pub(crate) fn claude_usage_result(stdout: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(stdout.trim()).ok()?;
    if v.get("local_command").and_then(|x| x.as_str()) != Some("usage")
        || v.get("is_error").and_then(|x| x.as_bool()) != Some(false)
    {
        return None;
    }
    v.get("result").and_then(|x| x.as_str()).map(str::to_string)
}

/// 阻塞：让 Claude Code 报某个配置目录的订阅用量（`/usage` 的文字）。Err 是给人看的原因
pub(crate) fn claude_usage(config_dir: Option<&Path>, outbound: &[(String, String)]) -> Result<String, String> {
    let bin = crate::agents::resolve_binary("claude").ok_or_else(|| "没找到 Claude Code".to_string())?;
    let mut cmd = crate::process::background_command(&bin);
    prepare(&mut cmd, outbound, CLAUDE_STRIP_ENV);
    if let Some(dir) = config_dir {
        cmd.env("CLAUDE_CONFIG_DIR", dir);
    }
    cmd.args(claude_usage_args())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("启动 Claude Code 失败: {e}"))?;
    let stdout = child.stdout.take();
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut out) = stdout {
            let _ = std::io::Read::read_to_end(&mut out, &mut buf);
        }
        buf
    });
    if wait_child(&mut child, CLI_TIMEOUT).is_none() {
        return Err("Claude Code 查用量超时：检查设置里的出网代理后再刷新".into());
    }
    let out = crate::process::join_with_timeout(reader, Duration::from_secs(2));
    claude_usage_result(&String::from_utf8_lossy(&out))
        .ok_or_else(|| "Claude Code 没报出用量：用一次 Claude Code 或到连接页重新登录后再刷新".into())
}

// ===== Codex app-server =====

/// 一次 `codex app-server` 会话（stdio JSON-RPC）。drop 时关掉进程
pub(crate) struct CodexAppServer {
    child: BgChild,
    stdin: Option<std::process::ChildStdin>,
    lines: std::sync::mpsc::Receiver<String>,
    next_id: i64,
}

impl CodexAppServer {
    /// 阻塞：拉起 app-server 并完成 initialize 握手
    pub(crate) fn start(codex_home: Option<&Path>, outbound: &[(String, String)]) -> Result<Self, String> {
        let bin = crate::agents::resolve_binary("codex").ok_or_else(|| "没找到 Codex CLI".to_string())?;
        let mut cmd = crate::process::background_command(&bin);
        prepare(&mut cmd, outbound, CODEX_STRIP_ENV);
        if let Some(dir) = codex_home {
            cmd.env("CODEX_HOME", dir);
        }
        cmd.arg("app-server")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());
        let mut child = cmd.spawn().map_err(|e| format!("启动 Codex 失败: {e}"))?;
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        if let Some(out) = child.stdout.take() {
            std::thread::spawn(move || {
                for line in BufReader::new(out).lines() {
                    let Ok(line) = line else { break };
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            });
        }
        let stdin = child.stdin.take();
        let mut server = Self { child, stdin, lines: rx, next_id: 1 };
        server.request(
            "initialize",
            serde_json::json!({"clientInfo": {"name": "mesa", "title": null, "version": env!("CARGO_PKG_VERSION")}}),
        )?;
        server.send(&serde_json::json!({"jsonrpc": "2.0", "method": "initialized"}))?;
        Ok(server)
    }

    fn send(&mut self, frame: &serde_json::Value) -> Result<(), String> {
        let stdin = self.stdin.as_mut().ok_or_else(|| "Codex 已退出".to_string())?;
        stdin
            .write_all(format!("{frame}\n").as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|_| "Codex 已退出".to_string())
    }

    /// 阻塞：发一条请求，等同 id 的应答（中间的通知跳过）；应答带 error 时返回其 message
    pub(crate) fn request(&mut self, method: &str, params: serde_json::Value) -> Result<serde_json::Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&serde_json::json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
        let deadline = std::time::Instant::now() + CLI_TIMEOUT;
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let line = self
                .lines
                .recv_timeout(left)
                .map_err(|_| "Codex 没有应答：检查设置里的出网代理后再试".to_string())?;
            if let Some(reply) = codex_reply(&line, id) {
                return reply;
            }
        }
    }
}

impl Drop for CodexAppServer {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// `account/read` 的结果 → (邮箱, 套餐原值)；不是 ChatGPT 登录返回 None
pub(crate) fn parse_codex_account(result: &serde_json::Value) -> Option<(Option<String>, Option<String>)> {
    let acc = result.get("account").filter(|a| a.is_object())?;
    if acc.get("type").and_then(|t| t.as_str()) != Some("chatgpt") {
        return None;
    }
    let pick = |k: &str| {
        acc.get(k)
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Some((pick("email"), pick("planType")))
}

type CodexIdentity = (Option<String>, Option<String>);
static CODEX_IDENTITY: LazyLock<Mutex<HashMap<PathBuf, (SystemTime, CodexIdentity)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 阻塞：某个 `CODEX_HOME` 当前 ChatGPT 登录的 (邮箱, 套餐原值)，给连接页显示用。问 app-server 的 `account/read`
/// （不带 refreshToken：只读本机登录、不续期；2026-12-01 实测把代理指向不通的端口照常应答、没有外连，所以不受出网代理条件限制）。
/// 按 `auth.json` 修改时间缓存：登录不变不重拉进程。没登录 / 问不到返回 None
pub(crate) fn codex_identity(codex_home: &Path) -> Option<CodexIdentity> {
    if cfg!(test) {
        return None;
    }
    let mtime = std::fs::metadata(codex_home.join("auth.json")).and_then(|m| m.modified()).ok()?;
    if let Some((at, id)) = CODEX_IDENTITY.lock().unwrap_or_else(|e| e.into_inner()).get(codex_home) {
        if *at == mtime {
            return Some(id.clone());
        }
    }
    let outbound = crate::settings::official_outbound_env();
    let mut server = CodexAppServer::start(Some(codex_home), &outbound).ok()?;
    let id = parse_codex_account(&server.request("account/read", serde_json::json!({})).ok()?)?;
    CODEX_IDENTITY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(codex_home.to_path_buf(), (mtime, id.clone()));
    Some(id)
}

/// app-server 的一行输出若是 `id` 的应答，返回 Ok(result) 或 Err(error.message)；别的行返回 None
pub(crate) fn codex_reply(line: &str, id: i64) -> Option<Result<serde_json::Value, String>> {
    let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if v.get("id").and_then(|x| x.as_i64()) != Some(id) {
        return None;
    }
    if let Some(err) = v.get("error") {
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("Codex 返回了错误")
            .to_string();
        return Some(Err(msg));
    }
    Some(Ok(v.get("result").cloned().unwrap_or(serde_json::Value::Null)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_query_needs_proxy_unless_user_initiated() {
        let proxy = vec![("HTTPS_PROXY".to_string(), "http://127.0.0.1:7897".to_string())];
        assert_eq!(outbound_for_with(proxy.clone(), false), Some(proxy.clone()));
        assert_eq!(outbound_for_with(proxy.clone(), true), Some(proxy));
        // 没配代理：后台不查，用户点刷新才查（走系统环境）
        assert_eq!(outbound_for_with(Vec::new(), false), None);
        assert_eq!(outbound_for_with(Vec::new(), true), Some(Vec::new()));
    }

    #[test]
    fn claude_usage_args_stay_local_and_isolated() {
        let args = claude_usage_args();
        assert_eq!(&args[..2], &["-p", "/usage"]);
        for flag in ["--no-session-persistence", "--setting-sources", "--strict-mcp-config"] {
            assert!(args.contains(&flag), "缺 {flag}");
        }
        let settings = args[args.iter().position(|a| *a == "--settings").unwrap() + 1];
        assert_eq!(serde_json::from_str::<serde_json::Value>(settings).unwrap()["disableAllHooks"], true);
    }

    #[test]
    fn claude_usage_must_be_local_command() {
        assert_eq!(
            claude_usage_result(r#"{"is_error":false,"num_turns":0,"local_command":"usage","result":"Current session: 1% used"}"#)
                .as_deref(),
            Some("Current session: 1% used")
        );
        // 落到模型回合（没有 local_command）不算：那会耗额度
        assert_eq!(claude_usage_result(r#"{"is_error":false,"num_turns":1,"result":"hi"}"#), None);
        assert_eq!(claude_usage_result(r#"{"is_error":true,"local_command":"usage"}"#), None);
        assert_eq!(claude_usage_result("not json"), None);
    }

    #[test]
    fn claude_auth_status_keeps_only_non_secret_fields() {
        // 2.1.326 本机实测的形状（值已替换）
        let a = parse_claude_auth_status(
            r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"a@b.test",
                "orgName":"x","subscriptionType":"pro","planTier":"pro","loginExpiresAt":"2026-12-13T03:00:26.147Z"}"#,
        )
        .unwrap();
        assert!(a.logged_in && a.subscription);
        assert_eq!(a.email.as_deref(), Some("a@b.test"));
        assert_eq!(a.subscription_type.as_deref(), Some("pro"));
        // 环境变量里的令牌顶上来时不算订阅登录
        let t = parse_claude_auth_status(r#"{"loggedIn":true,"authMethod":"oauth_token"}"#).unwrap();
        assert!(t.logged_in && !t.subscription);
        assert!(!parse_claude_auth_status(r#"{"loggedIn":false}"#).unwrap().logged_in);
        assert_eq!(parse_claude_auth_status("{}"), None);
    }

    #[test]
    fn codex_reply_matches_id_and_surfaces_errors() {
        assert!(codex_reply(r#"{"method":"account/updated","params":{}}"#, 2).is_none());
        assert!(codex_reply(r#"{"id":1,"result":{}}"#, 2).is_none());
        assert_eq!(
            codex_reply(r#"{"id":2,"result":{"account":{"type":"chatgpt"}}}"#, 2).unwrap().unwrap()["account"]["type"],
            "chatgpt"
        );
        assert_eq!(
            codex_reply(r#"{"id":3,"error":{"code":-1,"message":"not logged in"}}"#, 3).unwrap().unwrap_err(),
            "not logged in"
        );
    }

    #[test]
    fn codex_account_identity_only_for_chatgpt_login() {
        let r = serde_json::json!({"account": {"type": "chatgpt", "email": "u@x.test", "planType": "plus", "workspaceName": null}});
        assert_eq!(parse_codex_account(&r), Some((Some("u@x.test".into()), Some("plus".into()))));
        assert_eq!(parse_codex_account(&serde_json::json!({"account": {"type": "apiKey"}})), None);
        assert_eq!(parse_codex_account(&serde_json::json!({"account": null})), None);
    }

    #[test]
    fn strip_lists_cover_gateway_keys() {
        assert!(CLAUDE_STRIP_ENV.contains(&"ANTHROPIC_BASE_URL"));
        assert!(CLAUDE_STRIP_ENV.contains(&"ANTHROPIC_API_KEY"));
        assert!(CODEX_STRIP_ENV.contains(&"OPENAI_API_KEY"));
    }
}
