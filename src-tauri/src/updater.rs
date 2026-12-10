//! 各 agent CLI 的升级：按安装方式（从二进制真实路径推断）选包管理器命令，
//! 否则用 CLI 自更新命令；命令在 PTY 里跑（brew/curl 对管道会块缓冲，接 PTY 才
//! 有实时输出），spawn_blocking + 参数数组（无 shell），900 秒超时。

use crate::agent_specs::{agent_spec, BrewPackage, UpdateChannel};
use crate::agents;
use portable_pty::{native_pty_system, PtySize};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// 进程内单调毫秒（闲置判超时的统一时间基准，跨线程可比）
fn mono_ms() -> u64 {
    static T0: OnceLock<std::time::Instant> = OnceLock::new();
    let t0 = T0.get_or_init(std::time::Instant::now);
    std::time::Instant::now().duration_since(*t0).as_millis() as u64
}

// 慢网络整包下载可能很久（tap/cask 走 GitHub Release，实测 73KB/s 下 46MB 要 13 分钟），
// 硬上限 30 分钟；真挂死靠闲置判定单独杀（见 IDLE_TIMEOUT）
const TIMEOUT: Duration = Duration::from_secs(1800);
/// 600 秒既无输出、下载也没长才判挂死。brew 7 下 cask 只打一行 `Fetching downloads for:`，之后不出进度
/// （2026-11-03：claude-code 275MB 经代理 143KB/s，10 分钟无输出被判死，其实下到一大半），所以 brew 另看
/// 缓存里 `*.incomplete` 有没有在长（brew_incomplete_bytes），长了就算有动静
const IDLE_TIMEOUT: Duration = Duration::from_secs(600);
/// 下载一直在长时不按 30 分钟截断，放到这个上限
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(3 * 3600);
/// 最近这么久内下载长过，算「还在下」
const DOWNLOAD_RECENT: Duration = Duration::from_secs(60);

/// 超时触发种类：闲置（无输出）优先于硬上限判定
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PtyDeadline {
    Hard,
    Idle,
}

/// 纯判定函数：elapsed = 进程已运行时长，idle = 距最近一次有动静（输出或下载在长）的时长，
/// downloading = 最近 DOWNLOAD_RECENT 内下载长过——那时硬上限放宽到 DOWNLOAD_TIMEOUT
pub(crate) fn pty_deadline_kind(elapsed: Duration, idle: Duration, downloading: bool) -> Option<PtyDeadline> {
    let hard = if downloading { DOWNLOAD_TIMEOUT } else { TIMEOUT };
    if idle >= IDLE_TIMEOUT {
        Some(PtyDeadline::Idle)
    } else if elapsed >= hard {
        Some(PtyDeadline::Hard)
    } else {
        None
    }
}

/// brew 的下载缓存目录（brew_cache_dir 下的 downloads）
fn brew_downloads_dir() -> Option<std::path::PathBuf> {
    Some(brew_cache_dir()?.join("downloads"))
}

/// brew 的缓存根目录：HOMEBREW_CACHE > macOS ~/Library/Caches/Homebrew > XDG 缓存/Homebrew
fn brew_cache_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOMEBREW_CACHE")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            let home = crate::dirs::home_dir()?;
            Some(if cfg!(target_os = "macos") {
                home.join("Library/Caches/Homebrew")
            } else {
                std::env::var_os("XDG_CACHE_HOME")
                    .filter(|v| !v.is_empty())
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(|| home.join(".cache"))
                    .join("Homebrew")
            })
        })
}

/// 本次开跑以来还在写的 `*.incomplete` 总字节数（brew 下到一半的文件）；没有返回 0
fn brew_incomplete_bytes(dir: &std::path::Path, since: std::time::SystemTime) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    rd.flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".incomplete"))
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.modified().is_ok_and(|t| t >= since))
        .map(|m| m.len())
        .sum()
}

/// 下载进度一行：「下载中：已下载 230.1 MB · 143 KB/s」
pub(crate) fn download_progress_line(bytes: u64, bytes_per_sec: u64) -> String {
    let mb = bytes as f64 / 1_048_576.0;
    let rate = if bytes_per_sec >= 1_048_576 {
        format!("{:.1} MB/s", bytes_per_sec as f64 / 1_048_576.0)
    } else {
        format!("{} KB/s", bytes_per_sec / 1024)
    };
    format!("下载中：已下载 {mb:.1} MB · {rate}")
}
/// npm 默认重试/等待可能持续数分钟且几乎没有可见输出；安装和更新使用
/// 明确的网络参数，让失败在约 30 秒内反馈到界面，避免被误认为 Mesa 卡死。
const NPM_FETCH_ARGS: [&str; 5] = [
    "--no-audit",
    "--no-fund",
    "--fetch-retries=0",
    "--fetch-timeout=30000",
    "--loglevel=notice",
];

/// winget 安装/升级/查询的公共参数：精确匹配 ID、固定 winget 源、自动接受协议、
/// 禁用交互（PTY 里 winget 的交互提示无法被 updater_write 应答）
const WINGET_COMMON_ARGS: [&str; 6] = [
    "-e",
    "--source",
    "winget",
    "--accept-source-agreements",
    "--accept-package-agreements",
    "--disable-interactivity",
];

/// winget install/upgrade 的参数列表（action 为 "install" 或 "upgrade"）
pub(crate) fn winget_args(action: &str, id: &str) -> Vec<String> {
    let mut args: Vec<String> = [action, "--id", id].iter().map(|s| s.to_string()).collect();
    args.extend(WINGET_COMMON_ARGS.iter().map(|s| s.to_string()));
    args
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResultDto {
    pub ok: bool,
    pub output: String,
    pub method: String,
    pub version_before: Option<String>,
    pub version_after: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cancelled: bool,
}

/// 更新 / 安装的实时阶段事件（`agent-update-phase-<agent_id>`），供前端区分排队 / 下载 / 核对版本
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePhaseEvent {
    /// "queued" | "running" | "verifying"
    pub phase: String,
    pub method: String,
    pub queue_ahead: Option<u64>,
    pub queue_holder: Option<String>,
    pub batched: bool,
    pub batch_peers: Vec<String>,
}

/// 批量一键更新返回的单家结果条目
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBatchItemDto {
    pub agent_id: String,
    pub result: UpdateResultDto,
}

fn emit_phase(app: &AppHandle, agent_id: &str, ev: &UpdatePhaseEvent) {
    let _ = app.emit(&format!("agent-update-phase-{agent_id}"), ev);
}

/// 安装方式：从二进制真实路径（已解符号链接）推断。
/// Caskroom/Cellar 是 brew 包的实体目录，优先判断——brew formula（如 gemini-cli）
/// 内部也带 node_modules，不能被 npm 规则抢走；homebrew prefix 下的 npm 全局包
/// （/opt/homebrew/lib/node_modules）仍命中 npm 规则
fn detect_method(resolved_path: &str) -> &'static str {
    // Windows 路径大小写不敏感、分隔符是 `\`：统一成小写 + 正斜杠再匹配
    let p = resolved_path.replace('\\', "/").to_lowercase();
    let has = |s: &str| p.contains(s);
    if resolved_path.contains("Caskroom") || resolved_path.contains("Cellar") {
        "brew"
    } else if has("node_modules") {
        "npm"
    } else if has("homebrew") {
        "brew"
    } else if has("uv/tools") || has(".local/share/uv") {
        // 含 Windows 的 %APPDATA%\uv\tools
        "uv"
    } else if resolved_path.contains('\\')
        && (has("/roaming/npm/")
            || has("/nvm4w/")
            || has("/nvm/")
            || has("/volta/")
            || has("/nodejs/")
            || has("/scoop/apps/nodejs")
            || has("/scoop/persist/nodejs"))
    {
        // Windows 的 npm 全局 prefix 下的 .cmd/.exe shim，路径不含 node_modules，须显式识别：
        // 默认 %APPDATA%\npm、nvm-windows（%APPDATA%\nvm\vX、C:\nvm4w\nodejs）、Volta、
        // Node 安装目录本身、scoop 的 nodejs（apps\…\current\bin / persist\…\bin）。
        // npm_for 优先取同目录的 npm，装回的正是这一份。scoop\shims 是 scoop 自管应用，不算 npm。
        // 只认反斜杠路径：unix 上同名目录（如 Debian /usr/share/nodejs）保持原判定
        "npm"
    } else if has("winget") {
        // winget portable：Links\codex.exe 及其 canonicalize 后的 Packages\ 实体路径
        "winget"
    } else {
        "self"
    }
}

struct UpdateCmd {
    method: &'static str,
    program: String,
    args: Vec<String>,
}

fn cmd(method: &'static str, program: String, args: &[&str]) -> UpdateCmd {
    UpdateCmd {
        method,
        program,
        args: args.iter().map(|s| s.to_string()).collect(),
    }
}

/// npm 全局包更新用的 npm：优先与目标二进制同目录的 npm（更新哪家的包装哪家的 npm——
/// 同机多份 node/npm 时，用错 npm 会把包装到另一个 prefix，目标副本纹丝不动），
/// 没有则回落全局解析
fn npm_for(binary_path: &str) -> String {
    if let Some(dir) = std::path::Path::new(binary_path).parent() {
        for name in ["npm", "npm.cmd", "npm.exe"] {
            let p = dir.join(name);
            if p.is_file() {
                return p.to_string_lossy().into_owned();
            }
        }
    }
    agents::resolve_binary("npm")
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "npm".into())
}

/// 升级命令候选（按序尝试，首个成功即止）。
/// 渠道数据全部来自 AgentSpec.packaging：method 精确命中包管理器时优先包管理器，
/// 否则双变体 CLI 先看旧版变体渠道，最后按 update_fallback 顺序展开
fn update_commands(agent_id: &str, method: &str, binary_path: &str) -> Vec<UpdateCmd> {
    update_commands_for(agent_id, method, binary_path, false)
}

/// OpenCode 2.x 换了包名（2026-11-04）：npm `@opencode/cli`（1.x 是 `opencode-ai`），Homebrew 官方源 `opencode`
///（Mesa 装 1.x 用的 anomalyco tap 常规更新不跨大版本），2.x 没有 winget 包。按本机装的大版本选渠道，
/// 别让 2.x 用户一点更新又装回 1.x（两版同命令名、同一个会话库，不能并存）
const OPENCODE_V2_NPM: &str = "@opencode/cli";
const OPENCODE_V2_BREW: &str = "homebrew/core/opencode";

/// 本机装的是不是 OpenCode 2.x：npm 包路径带 `@opencode/cli`，或 `--version` 报 2 以上
fn opencode_v2_install(agent_id: &str, resolved_path: &str, installed: Option<&str>) -> bool {
    agent_id == "opencode"
        && (resolved_path.replace('\\', "/").contains("@opencode/cli")
            || installed
                .and_then(semver_token)
                .and_then(|v| v.split('.').next().and_then(|m| m.parse::<u32>().ok()))
                .is_some_and(|major| major >= 2))
}

/// npm 渠道的包名（OpenCode 2.x 换名）
fn npm_package(agent_id: &str, opencode_v2: bool) -> Option<&'static str> {
    if opencode_v2 {
        return Some(OPENCODE_V2_NPM);
    }
    agent_spec(agent_id)?.packaging.npm_update
}

fn update_commands_for(agent_id: &str, method: &str, binary_path: &str, opencode_v2: bool) -> Vec<UpdateCmd> {
    let npm_cmd = |pkg: &str| {
        let mut args: Vec<String> = ["install", "-g"].iter().map(|s| s.to_string()).collect();
        args.push(format!("{pkg}@latest"));
        args.extend(NPM_FETCH_ARGS.iter().map(|s| s.to_string()));
        UpdateCmd {
            method: "npm",
            program: npm_for(binary_path),
            args,
        }
    };
    let winget_upgrade = |id: &str| UpdateCmd {
        method: "winget",
        program: "winget".into(),
        args: winget_args("upgrade", id),
    };
    let bin = || binary_path.to_string();
    let Some(aspec) = agent_spec(agent_id) else {
        return vec![];
    };
    let p = &aspec.packaging;
    let brew_upgrade = |b: &BrewPackage| {
        if b.cask {
            cmd("brew", "brew".into(), &["upgrade", "--cask", b.name])
        } else {
            cmd("brew", "brew".into(), &["upgrade", b.name])
        }
    };
    let expand = |channel: UpdateChannel| -> Vec<UpdateCmd> {
        match channel {
            UpdateChannel::Brew => p
                .brew_upgrade
                .as_ref()
                .map(brew_upgrade)
                .into_iter()
                .collect(),
            UpdateChannel::Npm => npm_package(agent_id, opencode_v2).map(|pkg| npm_cmd(pkg)).into_iter().collect(),
            // winget 是 Windows 原生渠道：其他平台展开为空候选，不产生噪音报错
            UpdateChannel::Winget => {
                if cfg!(windows) && !opencode_v2 {
                    p.winget.map(|id| winget_upgrade(id)).into_iter().collect()
                } else {
                    vec![]
                }
            }
            UpdateChannel::Uv => {
                p.uv.map(|pkg| cmd("uv", "uv".into(), &["tool", "upgrade", pkg]))
                    .into_iter()
                    .collect()
            }
            UpdateChannel::SelfUpdate => p
                .self_update
                .map(|args| cmd("self", bin(), args))
                .into_iter()
                .collect(),
        }
    };
    match method {
        "brew" if p.brew_upgrade.is_some() => {
            return vec![brew_upgrade(p.brew_upgrade.as_ref().unwrap())];
        }
        "npm" if npm_package(agent_id, opencode_v2).is_some() => {
            return vec![npm_cmd(npm_package(agent_id, opencode_v2).unwrap())];
        }
        "winget" if cfg!(windows) && p.winget.is_some() && !opencode_v2 => {
            return vec![winget_upgrade(p.winget.unwrap())];
        }
        "uv" if p.uv.is_some() => {
            return vec![cmd("uv", "uv".into(), &["tool", "upgrade", p.uv.unwrap()])];
        }
        _ => {}
    }
    // 新旧双变体（kimi）：旧版变体走独立渠道（新版/探测不到按 update_fallback）
    if let Some(variant) = &p.legacy_variant {
        if crate::agent_specs::variant_of(aspec) == Some("legacy") {
            return expand(variant.legacy_channel);
        }
    }
    p.update_fallback.iter().flat_map(|c| expand(*c)).collect()
}

fn version_of(binary: &std::path::Path) -> Option<String> {
    agents::version_with_timeout(binary, agents::VERSION_QUERY_TIMEOUT)
}

/// 配置页「更新」是否应改路由到完整终端：实际将首先执行的更新命令是自更新渠道，
/// 且规格标记其为方向键选择的交互式 TUI（kimi upgrade；配置页行输入无法应答）。
/// 命中时返回预填进终端的自更新命令（裸名，由用户登录 shell 的 PATH 解析）；
/// 本机版本带免确认参数（kimi upgrade -y）时不改路由，配置页直接跑
fn interactive_self_update(agent_id: &str, method: &str, binary_path: &str, installed: Option<&str>) -> Option<String> {
    let aspec = agent_spec(agent_id)?;
    if !aspec.packaging.interactive_tui || unattended_self_update(agent_id, installed).is_some() {
        return None;
    }
    let cmds = update_commands(agent_id, method, binary_path);
    if cmds.first()?.method != "self" {
        return None;
    }
    let args = aspec.packaging.self_update?;
    Some(
        std::iter::once(aspec.binary)
            .chain(args.iter().copied())
            .collect::<Vec<_>>()
            .join(" "),
    )
}

/// 交互式自更新的免确认子命令：本机版本认得出且不低于规格里的 since 才给；版本读不到按老版本处理（走终端）
fn unattended_self_update(agent_id: &str, installed: Option<&str>) -> Option<&'static [&'static str]> {
    let u = agent_spec(agent_id)?.packaging.self_update_unattended.as_ref()?;
    let v = installed?;
    semver_token(v)?;
    (!semver_newer(u.since, v)).then_some(u.args)
}

/// stdout+stderr 合并取尾部 ~30 行
fn tail_lines(s: &str, n: usize) -> String {
    let lines: Vec<&str> = s.trim_end().lines().collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

fn utf8_len(first: u8) -> usize {
    if first < 0x80 {
        1
    } else if first < 0xe0 {
        2
    } else if first < 0xf0 {
        3
    } else {
        4
    }
}

/// 进行中的 run 的 PTY 写入端（每 agent 同时最多一个 run；前端经 updater_write 交互，
/// 例如回答 brew 的 [y/n] 确认；reader 线程也共享它应答终端查询）。run 结束
/// （成功/超时/出错）时务必移除。
type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;
static UPDATER_WRITERS: OnceLock<Mutex<HashMap<String, SharedWriter>>> = OnceLock::new();

fn writers() -> &'static Mutex<HashMap<String, SharedWriter>> {
    UPDATER_WRITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 移除哨兵：无论 run_streaming_pty 从哪条路径返回，writer 都会从 map 里清掉
struct WriterGuard(String);

impl Drop for WriterGuard {
    fn drop(&mut self) {
        writers().lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&self.0);
    }
}

/// 正在运行的 key 集合：writers 要等 spawn 成功才注册，覆盖不了「正在启动」窗口，
/// 故并发互斥单独维护——run_streaming_pty 入口抢占，同 key 并发直接拒绝
static RUNNING_KEYS: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();

fn running_keys() -> &'static Mutex<std::collections::HashSet<String>> {
    RUNNING_KEYS.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

/// 与 WriterGuard 同模式：任何返回路径都释放 key
struct RunGuard(String);

impl Drop for RunGuard {
    fn drop(&mut self) {
        running_keys().lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&self.0);
    }
}

/// 正在排队或运行中的安装 / 更新任务的取消信号（key = agent_id）。
/// 前端点击「取消」时置 true 并唤醒排队条件变量，排队任务立即退出、运行中任务立即杀子进程树。
static CANCEL_TOKENS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn cancel_tokens() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    CANCEL_TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct CancelGuard {
    key: String,
    flag: Arc<AtomicBool>,
}

impl CancelGuard {
    fn register(key: &str) -> Self {
        let flag = Arc::new(AtomicBool::new(false));
        cancel_tokens()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(key.to_string(), flag.clone());
        Self {
            key: key.to_string(),
            flag,
        }
    }

    fn flag(&self) -> Arc<AtomicBool> {
        self.flag.clone()
    }

    fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        let mut map = cancel_tokens()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if map.get(&self.key).is_some_and(|cur| Arc::ptr_eq(cur, &self.flag)) {
            map.remove(&self.key);
        }
    }
}

/// 触发指定 agent 的取消信号；若该任务正在包管理器队列里等待，立刻唤醒队列让其退出
pub(crate) fn trigger_cancel(agent_id: &str) -> bool {
    let found = {
        let map = cancel_tokens()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(flag) = map.get(agent_id) {
            flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    };
    if found {
        lanes().1.notify_all();
    }
    found
}

#[tauri::command]
pub async fn cancel_agent_update(agent_id: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || trigger_cancel(&agent_id))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn updater_write(agent_id: String, data: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let w = {
            let map = writers().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            map.get(&agent_id)
                .cloned()
                .ok_or("该 agent 没有正在运行的安装/更新")?
        };
        let mut w = w.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        w.write_all(data.as_bytes())
            .and_then(|_| w.flush())
            .map_err(|e| format!("写入失败: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 剥离 ANSI 转义序列并展开 \r 行重绘：
/// CSI（ESC [ … 最终字节 0x40-0x7E）、OSC（ESC ] … BEL 或 ESC \）、两字节序列；
/// \r 丢弃本行已写内容（\r\n 视为正常换行）。输入必须是合法 UTF-8。
pub(crate) fn strip_ansi(input: &str) -> String {
    collapse_cr(&strip_ansi_keep_cr(input))
}

/// 按终端语义展开 \r：每行只留最后一个 \r 之后的内容（行尾 \r 属于 \r\n，不算重绘）。
/// 流式输出必须对**拼接后**的全文做：进度条/转圈字符常把 \r 放在下一块开头，
/// 逐块展开时上一块已发出的半行撤不回，会一帧帧堆成一大片（winget 实证）。
pub(crate) fn collapse_cr(text: &str) -> String {
    text.split('\n')
        .map(|line| {
            let line = line.trim_end_matches('\r');
            line.rsplit('\r').next().unwrap_or(line)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 只剥 ANSI 转义、保留 \r（交给 collapse_cr 在全文上展开）。
/// 「光标回到第 1 列」（CSI G 无参或参数 1）等价于 \r，换成 \r 保留重绘语义。
pub(crate) fn strip_ansi_keep_cr(input: &str) -> String {
    let b = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            0x1b if i + 1 < b.len() => match b[i + 1] {
                b'[' => {
                    let params_start = i + 2;
                    i += 2;
                    while i < b.len() && !(0x40..=0x7e).contains(&b[i]) {
                        i += 1;
                    }
                    if i < b.len() && b[i] == b'G' {
                        let params = &input[params_start..i];
                        if params.is_empty() || params == "1" || params == "0" {
                            out.push('\r');
                        }
                    }
                    i += (i < b.len()) as usize; // 跳过最终字节
                }
                b']' => {
                    i += 2;
                    while i < b.len() {
                        if b[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if b[i] == 0x1b && i + 1 < b.len() && b[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                b'(' | b')' | b'*' | b'+' => {
                    // 三字节字符集切换序列（如 ESC ( B）：仅当第 3 字节为 ASCII 时一并跳过
                    i += 2;
                    if i < b.len() && b[i] < 0x80 {
                        i += 1;
                    }
                }
                _ => {
                    // 两字节序列：若紧跟多字节 UTF-8 首字节则只跳过 ESC，严禁切进字符中间
                    if b[i + 1] < 0x80 {
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            },
            // 末尾孤立 ESC：半个序列无从解析，原样输出会污染展示文本，直接丢弃
            0x1b => i += 1,
            c => {
                let len = utf8_len(c).min(b.len() - i);
                out.push_str(&input[i..i + len]);
                i += len;
            }
        }
    }
    out
}

/// brew 的环境变量：跳过自动元数据更新；settings.brew_mirror 开启时（默认）注入
/// 国内加速（用户显式设置过的变量不动）。元数据走 TUNA API 镜像（仍有效）；
/// bottle 自 brew 4+ 起是 ghcr.io OCI 件，平铺镜像（TUNA/中科大等）已全部停供
/// （2026-09-19 实测 403/404，HOMEBREW_BOTTLE_DOMAIN 形同虚设——brew 7 只给
/// legacy 平铺镜像 manifest 首试机会，blob 仍回 ghcr）。南大 ghcr 代理按 OCI 语义
/// 改写 ghcr 域名（HOMEBREW_ARTIFACT_DOMAIN）：bottle 实测 6.7MB/s vs ghcr 直连
/// 73KB/s；非 ghcr URL（tap/cask 的 GitHub Release 等）代理 404 后 brew 自动
/// 交错回落原地址，无回归。抽成纯函数便于测试镜像开关。
/// 有代理时 bottle 不走南大（proxy=true）：南大没缓存过的新包要现回源，直连只有 ~210KB/s，
/// 继承来的代理又会把它绕进代理里卡死（2026-11-06 qwen-code 0.26.7 77MB：南大 400 秒没下完，
/// 经代理直连 ghcr 6.5MB/s、整套 fetch 7.5 秒）；CLI 发版勤，碰上的几乎都是新包
pub(crate) fn brew_env_pairs(program: &str, mirror: bool, proxy: bool) -> Vec<(String, String)> {
    // Homebrew 7 起 install 默认询问 [y/n]。诊断页和更新没有输入框，
    // 不设 HOMEBREW_NO_ASK 会停在「安装中」直到闲置超时。
    let mut env = vec![
        ("HOMEBREW_NO_AUTO_UPDATE".to_string(), "1".to_string()),
        ("HOMEBREW_NO_ASK".to_string(), "1".to_string()),
    ];
    if program == "brew" && mirror {
        // formulae.brew.sh 托管在 GitHub Pages，国内拉几十 MB 元数据要几分钟
        if std::env::var_os("HOMEBREW_API_DOMAIN").is_none() {
            env.push((
                "HOMEBREW_API_DOMAIN".to_string(),
                "https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles/api".to_string(),
            ));
        }
        if !proxy && std::env::var_os("HOMEBREW_ARTIFACT_DOMAIN").is_none() {
            env.push((
                "HOMEBREW_ARTIFACT_DOMAIN".to_string(),
                "https://ghcr.nju.edu.cn".to_string(),
            ));
        }
    }
    env
}

/// 在 PTY 里跑命令并流式转发输出（emit 收到剥离 ANSI 后的文本块）。
/// 为什么用 PTY 而不是管道：brew（Ruby）/curl 检测到 stdout 是管道会切到块缓冲，
/// 运行期间一个字节都到不了我们手里；接 PTY 后它们按 TTY 行缓冲，输出实时可见。
/// TERM=dumb 让 brew/npm 放弃彩色和花式重绘，但保留 TTY 行为。
/// 带 30 分钟硬上限 + 10 分钟无输出闲置判定（unix 下杀整个进程组）；reader 在子进程
/// 退出后最多等 1 秒 drain，
/// 其子孙（curl 等）可能持有 slave 导致永远无 EOF，绝不无限 join。
/// reader 同时客串最小终端应答：子进程（实测 npm on Windows ConPTY）会发 DSR 光标
/// 位置查询（ESC[6n）并读 stdin 等回答，无人应答就永久挂起——reader 代答
/// ESC[24;120R（与下方 PtySize 一致）。展示前 strip_ansi 会把查询序列剥掉。
/// brew 安装和诊断页依赖安装若仍打出 `[y/n]`，reader 再写一次 `y`。最多 5 次。
/// 诊断页和 brew 安装没有输入框。输出里仍出现确认问句时自动回答 y。
pub(crate) fn auto_confirm_prompt(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("[y/n]")
        || lower.contains("(y/n)")
        || lower.contains("proceed with the installation")
}

/// 把 dir 排到 PATH 最前（已在其中则原样返回，路径比较走方言层）
pub(crate) fn prepend_path(current: Option<&std::ffi::OsStr>, dir: &std::path::Path) -> std::ffi::OsString {
    let original = current.map(|c| c.to_os_string()).unwrap_or_default();
    let mut parts: Vec<std::path::PathBuf> = current
        .map(|c| std::env::split_paths(c).collect())
        .unwrap_or_default();
    let key = dir.to_string_lossy();
    if parts
        .iter()
        .any(|p| crate::paths::same_path(&p.to_string_lossy(), &key))
    {
        return original;
    }
    parts.insert(0, dir.to_path_buf());
    std::env::join_paths(parts).unwrap_or(original)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PtyOutcome {
    Ok(String),
    Err(String),
    Cancelled(String),
}

fn any_cancelled(flags: &[Arc<AtomicBool>]) -> bool {
    flags.iter().any(|f| f.load(Ordering::SeqCst))
}

fn strip_variant_hint(v: &str) -> String {
    v.trim_end_matches(" (新版)")
        .trim_end_matches(" (旧版)")
        .to_string()
}

/// 同一 key 同时只允许一个 run：入口抢占，并发请求直接拒绝。
/// updater（key=agent_id）与 fonts（key="fonts"）共用本函数。
pub(crate) fn run_streaming_pty<F: Fn(&str) + Send + Sync + 'static>(
    key: &str,
    program: &str,
    args: &[String],
    emit: F,
) -> (bool, String) {
    match run_streaming_pty_inner(key, program, args, &[], emit) {
        PtyOutcome::Ok(out) => (true, out),
        PtyOutcome::Err(out) | PtyOutcome::Cancelled(out) => (false, out),
    }
}

fn run_streaming_pty_inner<F: Fn(&str) + Send + Sync + 'static>(
    key: &str,
    program: &str,
    args: &[String],
    cancel_flags: &[Arc<AtomicBool>],
    emit: F,
) -> PtyOutcome {
    if any_cancelled(cancel_flags) {
        return PtyOutcome::Cancelled("已取消".into());
    }
    {
        let mut set = running_keys().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if !set.insert(key.to_string()) {
            return PtyOutcome::Err("已有正在运行的安装/更新任务，请等待其完成".into());
        }
    }
    let _run_guard = RunGuard(key.to_string());
    // GUI 短 PATH 下 brew/npm 可能不在继承 PATH 里：先解析成绝对路径再 spawn
    // （找不到时保留裸名，沿用原来的「启动失败」报错路径）
    let program_path =
        agents::resolve_binary(program).unwrap_or_else(|| std::path::PathBuf::from(program));
    let pair = match native_pty_system().openpty(PtySize {
        rows: 24,
        cols: 120,
        pixel_width: 0,
        pixel_height: 0,
    }) {
        Ok(p) => p,
        Err(e) => return PtyOutcome::Err(format!("创建 PTY 失败: {e}")),
    };
    let mut cmd = crate::process::pty_command(&program_path, args);
    // 刚装好的工具（一键补齐的 Node.js / Python 等）不在已运行 Mesa 的 PATH 上：把程序所在
    // 目录排到子进程 PATH 最前，npm 安装后脚本里的 `node`（如 opencode-ai 的 postinstall）
    // 才找得到。裸名（没解析到）不动
    if let Some(dir) = program_path.parent().filter(|d| d.is_absolute()) {
        // 以补过新目录的 PATH 为底（pty_command 已设，见 process::child_path），再把程序目录排最前
        let base = crate::process::child_path().or_else(|| std::env::var_os("PATH"));
        cmd.env("PATH", prepend_path(base.as_deref(), dir));
    }
    let mirror = crate::settings::brew_mirror_enabled();
    let mut extra_no_proxy: Vec<&str> = Vec::new();
    for (k, v) in brew_env_pairs(program, mirror, crate::settings::download_proxy_active()) {
        cmd.env(&k, &v);
    }
    // 跳过 npm 每次执行后的自身新版本检查，减少收尾等待与无关输出
    if package_lane(program) == Some("npm") {
        cmd.env("npm_config_update_notifier", "false");
    }
    // 出网代理（设置页「网络」）：下载优先走代理；镜像主机直连（见 download_proxy_env）
    if program == "brew" && mirror {
        extra_no_proxy.extend(["mirrors.tuna.tsinghua.edu.cn", "ghcr.nju.edu.cn"]);
    }
    for (k, v) in crate::settings::download_proxy_env(&extra_no_proxy) {
        cmd.env(&k, &v);
    }
    cmd.env("TERM", "dumb");
    cmd.env_remove("NO_COLOR");
    cmd.env_remove("TERM_PROGRAM_VERSION");
    let mut child = match pair.slave.spawn_command(cmd) {
        Ok(c) => c,
        Err(e) => return PtyOutcome::Err(format!("启动 {program} 失败: {e}")),
    };
    // spawn 已成功：后续任一步失败都必须先杀子进程，否则它脱离管理成为孤儿
    // writer 先取出供交互输入（updater_write），再配置读端
    let writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return PtyOutcome::Err(format!("写入 PTY 失败: {e}"));
        }
    };
    let reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return PtyOutcome::Err(format!("读取 PTY 失败: {e}"));
        }
    };
    // slave 必须立刻 drop：子进程退出后 reader 才能看到 EOF
    drop(pair.slave);
    let writer = Arc::new(Mutex::new(writer));
    writers()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(key.to_string(), writer.clone());
    let _writer_guard = WriterGuard(key.to_string());

    let collected = Arc::new(Mutex::new(String::new()));
    let collected2 = collected.clone();
    let emit = Arc::new(emit);
    let emit2 = emit.clone();
    // 下载进度行用 \r 原地刷新：开着时真输出要先换行，不然接在进度行后面；
    // 进度行第一次出现时，上一块真输出没换行就先换行，不盖掉它（如 `Fetching downloads for:`）
    let progress_open = Arc::new(AtomicBool::new(false));
    let progress_open2 = progress_open.clone();
    let at_line_start = Arc::new(AtomicBool::new(true));
    let at_line_start2 = at_line_start.clone();
    // 最近一次收到子进程输出的时间戳（毫秒，单调时钟基准）：闲置判超时用。
    // 下载活着时 curl 进度条持续出字，该值会一直刷新
    let last_active_ms = Arc::new(AtomicU64::new(mono_ms()));
    let last_active2 = last_active_ms.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut pending: Vec<u8> = Vec::new();
        let mut buf = [0u8; 4096];
        let mut confirms = 0u8;
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    last_active2.store(mono_ms(), Ordering::Relaxed);
                    pending.extend_from_slice(&buf[..n]);
                    let (text, used) = crate::pty::split_utf8(&pending);
                    if used > 0 {
                        // DSR 光标位置查询（ESC[6n）：无人应答子进程会挂住 stdin 读取
                        // （实测 npm on Windows ConPTY），代答当前 PTY 尺寸
                        if text.contains("\u{1b}[6n") {
                            let mut w = writer.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                            let _ = w.write_all(b"\x1b[24;120R");
                            let _ = w.flush();
                        }
                        // \r 保留到拼接后再展开（见 collapse_cr）；前端同样按全文展开
                        let text = strip_ansi_keep_cr(&text);
                        // HOMEBREW_NO_ASK 没盖住时，诊断页仍会停在 [y/n]。代答 y，最多 5 次。
                        if confirms < 5 && auto_confirm_prompt(&collapse_cr(&text)) {
                            confirms += 1;
                            let mut w = writer.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                            let _ = w.write_all(b"y\n");
                            let _ = w.flush();
                        }
                        if !text.is_empty() {
                            if progress_open2.swap(false, Ordering::Relaxed) {
                                emit2("\n");
                            }
                            at_line_start2.store(text.ends_with('\n'), Ordering::Relaxed);
                            emit2(&text);
                            collected2.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push_str(&text);
                        }
                        pending.drain(..used);
                    }
                }
                Err(_) => break,
            }
        }
        if !pending.is_empty() {
            let text = strip_ansi_keep_cr(&String::from_utf8_lossy(&pending));
            if !text.is_empty() {
                if progress_open2.swap(false, Ordering::Relaxed) {
                    emit2("\n");
                }
                emit2(&text);
                collected2.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push_str(&text);
            }
        }
        let _ = done_tx.send(());
    });

    let start = std::time::Instant::now();
    let started_at = std::time::SystemTime::now();
    // brew 下载不出进度：每 5 秒看一眼缓存里下到一半的文件，长了算有动静并刷新进度行
    let downloads_dir = (program_path.file_stem().and_then(|s| s.to_str()) == Some("brew"))
        .then(brew_downloads_dir)
        .flatten();
    let mut last_probe = start;
    let mut last_bytes = 0u64;
    let mut last_growth: Option<std::time::Instant> = None;
    let mut deadline_hit: Option<PtyDeadline> = None;
    let mut cancelled_hit = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) => {
                if any_cancelled(cancel_flags) {
                    if let Some(pid) = child.process_id() {
                        #[cfg(unix)]
                        crate::pty::kill_descendants(pid);
                        crate::pty::kill_process_tree(pid);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    cancelled_hit = true;
                    break None;
                }
                if let Some(dir) = downloads_dir.as_deref() {
                    if last_probe.elapsed() >= Duration::from_secs(5) {
                        let secs = last_probe.elapsed().as_secs_f64();
                        last_probe = std::time::Instant::now();
                        let bytes = brew_incomplete_bytes(dir, started_at - Duration::from_secs(5));
                        if bytes > last_bytes {
                            let rate = ((bytes - last_bytes) as f64 / secs) as u64;
                            last_bytes = bytes;
                            last_growth = Some(std::time::Instant::now());
                            last_active_ms.store(mono_ms(), Ordering::Relaxed);
                            let opened = progress_open.swap(true, Ordering::Relaxed);
                            let lead = if opened {
                                "\r"
                            } else if at_line_start.load(Ordering::Relaxed) {
                                ""
                            } else {
                                "\n"
                            };
                            emit(&format!("{lead}{}", download_progress_line(bytes, rate)));
                        }
                    }
                }
                let idle = Duration::from_millis(
                    mono_ms().saturating_sub(last_active_ms.load(Ordering::Relaxed)),
                );
                let downloading = last_growth.is_some_and(|t| t.elapsed() < DOWNLOAD_RECENT);
                deadline_hit = pty_deadline_kind(start.elapsed(), idle, downloading);
                if deadline_hit.is_some() {
                    // 连子孙一起杀：unix 先杀另起进程组的子孙（brew 拉起的 curl 自成一组，只杀组会留孤儿占着
                    // 下载锁），再杀进程组；Windows 走 taskkill /T——只杀 ConPTY 直接子进程时 npm/node/msiexec
                    // 孙进程照跑，继续锁着 npm 目录
                    if let Some(pid) = child.process_id() {
                        #[cfg(unix)]
                        crate::pty::kill_descendants(pid);
                        crate::pty::kill_process_tree(pid);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return PtyOutcome::Err(format!("等待 {program} 失败: {e}")),
        }
    };
    // 给 reader 最多 400ms 收残余输出，之后放弃该线程（见函数文档）
    let _ = done_rx.recv_timeout(Duration::from_millis(400));
    let tail = tail_lines(&collapse_cr(&collected.lock().unwrap_or_else(std::sync::PoisonError::into_inner)), 30);
    if cancelled_hit {
        return PtyOutcome::Cancelled(if tail.is_empty() {
            "已取消".into()
        } else {
            format!("{tail}\n已取消")
        });
    }
    if let Some(kind) = deadline_hit {
        let mut msg = match kind {
            PtyDeadline::Hard if last_growth.is_some() => format!(
                "命令超时（下载超过 {} 小时仍未完成，多半是网络太慢；可在设置页「网络」换个出网代理再试）",
                DOWNLOAD_TIMEOUT.as_secs() / 3600
            ),
            PtyDeadline::Hard => format!("命令超时（{} 秒）", TIMEOUT.as_secs()),
            PtyDeadline::Idle if last_growth.is_some() => format!(
                "下载已停了 {} 分钟（网络中断或代理断开），已终止；已下的部分会留着，再点更新会接着下",
                IDLE_TIMEOUT.as_secs() / 60
            ),
            PtyDeadline::Idle => {
                format!(
                    "命令 {} 秒无任何输出（进程挂起或网络中断），已终止",
                    IDLE_TIMEOUT.as_secs()
                )
            }
        };
        if !tail.is_empty() {
            msg.push('\n');
            msg.push_str(&tail);
        }
        return PtyOutcome::Err(msg);
    }
    let success = status.as_ref().map(|s| s.success()).unwrap_or(false);
    // 失败却一个字没输出时（如 Windows 的 python 应用商店占位程序），界面只剩「安装失败」，
    // 至少把退出码交代清楚
    if !success && tail.trim().is_empty() {
        let code = status
            .map(|s| s.exit_code().to_string())
            .unwrap_or_else(|| "未知".into());
        return PtyOutcome::Err(format!("{program} 退出码 {code}，没有任何输出"));
    }
    if success {
        PtyOutcome::Ok(tail)
    } else {
        PtyOutcome::Err(tail)
    }
}

/// 要排队的包管理器：按程序名认（npm 常给的是同目录绝对路径，Windows 上带 .cmd / .exe）。
/// 各家自更新、官方脚本、pip 装到哪份 Python 不一定，不排队
fn package_lane(program: &str) -> Option<&'static str> {
    // 两种分隔符都切：Windows 路径在测试机（macOS）上 Path 不认反斜杠
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program).to_lowercase();
    let stem = name.trim_end_matches(".cmd").trim_end_matches(".exe");
    match stem {
        "npm" => Some("npm"),
        "brew" => Some("brew"),
        "winget" => Some("winget"),
        "uv" => Some("uv"),
        _ => None,
    }
}

/// 一条队：FIFO 双端队列（队头 = 当前持有人）；排队中途取消可直接原地摘除并立即唤醒后续等待者
#[derive(Default)]
struct Lane {
    queue: VecDeque<(u64, String)>,
}

static NEXT_LANE_ID: AtomicU64 = AtomicU64::new(1);
static LANES: OnceLock<(Mutex<HashMap<&'static str, Lane>>, std::sync::Condvar)> = OnceLock::new();

fn lanes() -> &'static (Mutex<HashMap<&'static str, Lane>>, std::sync::Condvar) {
    LANES.get_or_init(|| (Mutex::new(HashMap::new()), std::sync::Condvar::new()))
}

/// 排到队头才返回；Drop 时移出队列并唤醒下一位
struct LaneTurn {
    lane: &'static str,
    id: u64,
}

impl Drop for LaneTurn {
    fn drop(&mut self) {
        let (lock, cv) = lanes();
        let mut map = lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(lane) = map.get_mut(self.lane) {
            lane.queue.retain(|(id, _)| *id != self.id);
        }
        cv.notify_all();
    }
}

fn lane_who(key: &str) -> String {
    if let Some(rest) = key.strip_prefix("batch:") {
        let names: Vec<String> = rest
            .split(',')
            .filter(|s| !s.is_empty())
            .map(lane_who)
            .collect();
        if !names.is_empty() {
            return names.join(" / ");
        }
    }
    agent_spec(key)
        .map(|a| a.display_name.to_string())
        .unwrap_or_else(|| "另一项安装".to_string())
}

/// 排队那一行的字：在等谁、前面还有几个
fn lane_line(lane: &str, holder: Option<&str>, ahead: u64) -> String {
    match holder {
        Some(h) => format!("\r{} 正在用 {lane} 安装 / 更新，排队中：前面还有 {ahead} 个…", lane_who(h)),
        None => format!("\r排队等前面的 {lane} 安装 / 更新：前面还有 {ahead} 个…"),
    }
}

fn lane_acquire_cancellable(
    lane: &'static str,
    key: &str,
    cancel_flags: &[Arc<AtomicBool>],
    mut on_wait: impl FnMut(Option<&str>, u64),
    mut on_enter: impl FnMut(bool),
) -> Option<LaneTurn> {
    let (lock, cv) = lanes();
    let my_id = NEXT_LANE_ID.fetch_add(1, Ordering::Relaxed);
    let mut map = lock.lock().unwrap_or_else(|e| e.into_inner());
    map.entry(lane)
        .or_default()
        .queue
        .push_back((my_id, key.to_string()));
    let mut waited = false;
    let mut last_state: Option<(Option<String>, u64)> = None;
    let mut shown_at = std::time::Instant::now();
    loop {
        if any_cancelled(cancel_flags) {
            if let Some(l) = map.get_mut(lane) {
                l.queue.retain(|(id, _)| *id != my_id);
            }
            cv.notify_all();
            return None;
        }
        let l = map.entry(lane).or_default();
        let pos = l.queue.iter().position(|(id, _)| *id == my_id).unwrap_or(0);
        if pos == 0 {
            drop(map);
            on_enter(waited);
            return Some(LaneTurn { lane, id: my_id });
        }
        let holder = l.queue.front().map(|(_, k)| k.clone());
        let ahead = pos as u64;
        let state = (holder.clone(), ahead);
        if last_state.as_ref() != Some(&state) || shown_at.elapsed() >= LANE_NOTICE_EVERY {
            drop(map);
            on_wait(holder.as_deref(), ahead);
            waited = true;
            last_state = Some(state);
            shown_at = std::time::Instant::now();
            map = lock.lock().unwrap_or_else(|e| e.into_inner());
            continue;
        }
        // 有人装完或中途取消会立刻 notify_all；最多等到该重写提示的时候
        let left = LANE_NOTICE_EVERY.saturating_sub(shown_at.elapsed());
        map = cv.wait_timeout(map, left).unwrap_or_else(|e| e.into_inner()).0;
    }
}

#[cfg(test)]
fn lane_acquire(lane: &'static str, key: &str, say: impl Fn(String)) -> LaneTurn {
    lane_acquire_cancellable(
        lane,
        key,
        &[],
        |holder, ahead| say(lane_line(lane, holder, ahead)),
        |waited| {
            if waited {
                say("\n".to_string());
            }
        },
    )
    .expect("无取消信号时必然排到队头")
}

const LANE_NOTICE_EVERY: Duration = Duration::from_secs(60);

/// Tauri 事件封装：输出块经 `agent-update-output-<agent_id>` 实时推给前端，
/// writer 以 agent_id 为 key 入 UPDATER_WRITERS 供 updater_write 交互
/// （dep_check 的安装也复用本函数，key 形如 "dep-git"）
pub(crate) fn run_streaming(
    app: &AppHandle,
    agent_id: &str,
    program: &str,
    args: &[String],
) -> (bool, String) {
    let method = package_lane(program).unwrap_or("");
    match run_streaming_cancellable(app, agent_id, method, program, args, &[]) {
        PtyOutcome::Ok(out) => (true, out),
        PtyOutcome::Err(out) | PtyOutcome::Cancelled(out) => (false, out),
    }
}

fn run_streaming_cancellable(
    app: &AppHandle,
    agent_id: &str,
    method: &str,
    program: &str,
    args: &[String],
    cancel_flags: &[Arc<AtomicBool>],
) -> PtyOutcome {
    let event = format!("agent-update-output-{agent_id}");
    let app_for_emit = app.clone();
    // 同一个包管理器的安装 / 更新按点的先后一个个跑（配置页可以一口气点好几家）：
    // npm 全局目录没有锁、几家同时装偶发 ENOTEMPTY / EBUSY，brew 同时跑会直接报另一个进程在跑
    let _lane = if let Some(lane) = package_lane(program) {
        let turn = lane_acquire_cancellable(
            lane,
            agent_id,
            cancel_flags,
            |holder, ahead| {
                emit_phase(
                    app,
                    agent_id,
                    &UpdatePhaseEvent {
                        phase: "queued".into(),
                        method: method.to_string(),
                        queue_ahead: Some(ahead),
                        queue_holder: holder.map(lane_who),
                        batched: false,
                        batch_peers: vec![],
                    },
                );
                let _ = app.emit(&event, lane_line(lane, holder, ahead));
            },
            |waited| {
                if waited {
                    let _ = app.emit(&event, "\n");
                }
            },
        );
        match turn {
            Some(t) => Some(t),
            None => return PtyOutcome::Cancelled("已取消排队".into()),
        }
    } else {
        None
    };
    if any_cancelled(cancel_flags) {
        return PtyOutcome::Cancelled("已取消".into());
    }
    emit_phase(
        app,
        agent_id,
        &UpdatePhaseEvent {
            phase: "running".into(),
            method: method.to_string(),
            queue_ahead: None,
            queue_holder: None,
            batched: false,
            batch_peers: vec![],
        },
    );
    // PTY 子进程（尤其是 Windows 下的 npm.cmd）可能在建立网络连接前暂时没有任何
    // stdout。先发一条明确的启动状态，避免前端只能显示「运行中，等待输出…」而被误认为
    // Mesa 没有执行命令。
    let _ = app.emit(
        &event,
        format!("已启动 {program}，正在连接安装源；若网络不可达，稍后会显示失败原因。\n"),
    );
    run_streaming_pty_inner(agent_id, program, args, cancel_flags, move |text| {
        let _ = app_for_emit.emit(&event, text);
    })
}

fn finish_update_result(
    agent_id: &str,
    path: &std::path::Path,
    method_used: &str,
    version_before: Option<String>,
    outcome: PtyOutcome,
    app: &AppHandle,
) -> UpdateResultDto {
    match outcome {
        PtyOutcome::Cancelled(output) => UpdateResultDto {
            ok: false,
            output,
            method: method_used.into(),
            version_before,
            version_after: None,
            cancelled: true,
        },
        PtyOutcome::Err(mut output) => {
            if network_failure(&output) {
                output.push_str("\n\n没连上更新源（网络中断或代理断开），本机版本没有改动。稍后再点一次更新；一直失败就到设置页「网络」检查出网代理是否可用。");
            }
            UpdateResultDto {
                ok: false,
                output,
                method: method_used.into(),
                version_before,
                version_after: None,
                cancelled: false,
            }
        }
        PtyOutcome::Ok(mut output) => {
            emit_phase(
                app,
                agent_id,
                &UpdatePhaseEvent {
                    phase: "verifying".into(),
                    method: method_used.to_string(),
                    queue_ahead: None,
                    queue_holder: None,
                    batched: false,
                    batch_peers: vec![],
                },
            );
            let version_after = version_of(path);
            let mut ok = true;
            // 自更新装不了时可能只打印手动命令、照样退出 0（kimi upgrade -y 碰上它不支持的装法）：
            // 若输出明确说了已是最新（如 agy update 打印 You are already on the latest version），保持 ok = true；
            // 否则版本没变不报成功，附手动更新提示
            if method_used == "self" {
                if let (Some(before), Some(after)) = (&version_before, &version_after) {
                    if before == after && self_update_staged(&output) {
                        output.push_str("\n\n新版已下载好，下次启动该 CLI 时自动换上，到那时列表里的版本号才会变（Windows 上正在运行的程序换不掉，kimi 就是这样）。");
                    } else if before == after && !self_update_already_latest(&output) {
                        ok = false;
                        output.push_str(&format!(
                            "\n\n命令跑完了，版本仍是 {after}。上面要是写着已经是最新，就不用管；否则照上面的提示手动更新。"
                        ));
                    }
                }
            }
            if ok {
                let stored_ver = agents::update_detect_cache_entry(
                    agent_id,
                    Some(path.to_string_lossy().into_owned()),
                    version_after.clone(),
                );
                update_check_cache_entry(agent_id, stored_ver.as_deref());
            }
            UpdateResultDto {
                ok,
                output,
                method: method_used.into(),
                version_before,
                version_after,
                cancelled: false,
            }
        }
    }
}

fn update_agent_sync(app: &AppHandle, agent_id: &str) -> Result<UpdateResultDto, String> {
    let cancel_guard = CancelGuard::register(agent_id);
    let cancel_flag = cancel_guard.flag();
    let binary = agents::binary_for(agent_id).ok_or_else(|| format!("未知 agent: {agent_id}"))?;
    let path = match agents::resolve_binary(binary) {
        Some(p) => p,
        None => {
            return Ok(UpdateResultDto {
                ok: false,
                output: format!("未找到 {binary}，无法更新（请先在「配置」页确认安装）"),
                method: "none".into(),
                version_before: None,
                version_after: None,
                cancelled: false,
            });
        }
    };
    let version_before = agents::cached_detect_entry(agent_id)
        .and_then(|(_, v)| v)
        .map(|v| strip_variant_hint(&v))
        .or_else(|| version_of(&path));
    let resolved = path.canonicalize().unwrap_or_else(|_| path.clone());
    let method = detect_method(&resolved.to_string_lossy());
    let opencode_v2 = opencode_v2_install(agent_id, &resolved.to_string_lossy(), version_before.as_deref());
    let mut cmds = update_commands_for(agent_id, method, &path.to_string_lossy(), opencode_v2);
    if let Some(args) = unattended_self_update(agent_id, version_before.as_deref()) {
        for c in cmds.iter_mut().filter(|c| c.method == "self") {
            c.args = args.iter().map(|a| a.to_string()).collect();
        }
    }
    if cmds.is_empty() {
        return Ok(UpdateResultDto {
            ok: false,
            output: format!("没有适用于 {agent_id}（{method} 安装）的更新方式"),
            method: method.into(),
            version_before,
            version_after: None,
            cancelled: false,
        });
    }

    // brew 升级带 HOMEBREW_NO_AUTO_UPDATE：软件包信息旧了会以为已是最新、什么都不升，先刷新一次（输出同样流到更新面板）
    if cmds[0].program == "brew" && cmds[0].args.first().map(String::as_str) == Some("upgrade") {
        let mut cancelled_in_meta = false;
        refresh_brew_meta_with(BREW_META_TTL_EAGER, || {
            if matches!(
                run_streaming_cancellable(
                    app,
                    agent_id,
                    "brew",
                    "brew",
                    &["update".to_string()],
                    std::slice::from_ref(&cancel_flag),
                ),
                PtyOutcome::Cancelled(_)
            ) {
                cancelled_in_meta = true;
            }
        });
        if cancelled_in_meta || cancel_guard.is_cancelled() {
            return Ok(UpdateResultDto {
                ok: false,
                output: "已取消".into(),
                method: "brew".into(),
                version_before,
                version_after: None,
                cancelled: true,
            });
        }
    }

    let mut method_used = cmds[0].method;
    let mut final_outcome = PtyOutcome::Err(String::new());
    for c in &cmds {
        method_used = c.method;
        let outcome = run_streaming_cancellable(
            app,
            agent_id,
            c.method,
            &c.program,
            &c.args,
            std::slice::from_ref(&cancel_flag),
        );
        let done = matches!(outcome, PtyOutcome::Ok(_) | PtyOutcome::Cancelled(_));
        final_outcome = outcome;
        if done {
            break;
        }
        // 主命令失败：还有候选（fallback）则继续尝试
    }

    Ok(finish_update_result(
        agent_id,
        &path,
        method_used,
        version_before,
        final_outcome,
        app,
    ))
}

/// 更新命令的失败输出是否是连不上更新源（Go 程序的 `Get "https://…": EOF`、npm 的 ECONNRESET、
/// macOS brew 经 curl 的 `Failed to connect` / `Connection reset by peer` / `Operation timed out` 等）。不分大小写
fn network_failure(output: &str) -> bool {
    const MARKERS: [&str; 15] = [
        "econnreset",
        "etimedout",
        "econnrefused",
        "enotfound",
        "eai_again",
        "enetunreach",
        "\": eof",
        "connection reset",
        "i/o timeout",
        "could not resolve host",
        "failed to fetch manifest",
        // brew（curl）：curl: (7) Failed to connect…、(28) Operation timed out…、(35) SSL_ERROR_SYSCALL…
        "failed to connect to",
        "operation timed out",
        "ssl_error_syscall",
        "failed to download resource",
    ];
    let lower = output.to_lowercase();
    MARKERS.iter().any(|m| lower.contains(m))
}

/// 构建结果并经 `agent-update-done-<agent_id>` 推送（前端以事件为准，invoke 返回值兜底）
pub(crate) fn emit_done(
    app: &AppHandle,
    agent_id: &str,
    result: UpdateResultDto,
) -> UpdateResultDto {
    let _ = app.emit(&format!("agent-update-done-{agent_id}"), &result);
    result
}

#[tauri::command]
pub async fn update_agent(app: AppHandle, agent_id: String) -> Result<UpdateResultDto, String> {
    let app2 = app.clone();
    let agent_id2 = agent_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || update_agent_sync(&app2, &agent_id2))
        .await
        .map_err(|e| format!("更新失败: {e}"))??;
    Ok(emit_done(&app, &agent_id, result))
}

// ===== 批量一键更新（同份 npm 合并一次安装并行下载，失败自动回退逐个装） =====

#[derive(Debug, Clone, PartialEq, Eq)]
struct BatchNpmCandidate {
    agent_id: String,
    binary_path: String,
    npm_program: String,
    npm_package: String,
    version_before: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum BatchPlanItem {
    MergedNpm {
        npm_program: String,
        members: Vec<BatchNpmCandidate>,
    },
    Single(String),
}

/// 纯规划函数：把同一份 npm（经路径方言归一）上的 ≥2 个 Agent 合并成一次 `npm install -g pkg1@latest pkg2@latest…`；
/// 单个 npm、brew、自更新等保持独立条目
fn plan_batch_updates(
    agent_ids: &[String],
    probe: impl Fn(&str) -> Option<BatchNpmCandidate>,
) -> Vec<BatchPlanItem> {
    let mut seen = std::collections::HashSet::new();
    let mut npm_groups: Vec<(String, String, Vec<BatchNpmCandidate>)> = Vec::new();
    let mut singles: Vec<String> = Vec::new();
    for raw in agent_ids {
        if !seen.insert(raw.clone()) {
            continue;
        }
        if let Some(cand) = probe(raw) {
            let key = crate::paths::path_key(&cand.npm_program);
            if let Some((_, _, members)) = npm_groups.iter_mut().find(|(k, _, _)| *k == key) {
                members.push(cand);
            } else {
                npm_groups.push((key, cand.npm_program.clone(), vec![cand]));
            }
        } else {
            singles.push(raw.clone());
        }
    }
    let mut plan = Vec::new();
    for (_, npm_program, members) in npm_groups {
        if members.len() >= 2 {
            plan.push(BatchPlanItem::MergedNpm { npm_program, members });
        } else if let Some(only) = members.into_iter().next() {
            plan.push(BatchPlanItem::Single(only.agent_id));
        }
    }
    for id in singles {
        plan.push(BatchPlanItem::Single(id));
    }
    plan
}

fn probe_batch_npm_candidate(agent_id: &str) -> Option<BatchNpmCandidate> {
    let binary = agents::binary_for(agent_id)?;
    let path = agents::resolve_binary(binary)?;
    let path_str = path.to_string_lossy().into_owned();
    let version_before = agents::cached_detect_entry(agent_id)
        .and_then(|(_, v)| v)
        .map(|v| strip_variant_hint(&v))
        .or_else(|| version_of(&path));
    let resolved = path.canonicalize().unwrap_or_else(|_| path.clone());
    let method = detect_method(&resolved.to_string_lossy());
    let opencode_v2 = opencode_v2_install(agent_id, &resolved.to_string_lossy(), version_before.as_deref());
    let cmds = update_commands_for(agent_id, method, &path_str, opencode_v2);
    if cmds.len() != 1 || cmds[0].method != "npm" {
        return None;
    }
    let pkg = npm_package(agent_id, opencode_v2)?;
    Some(BatchNpmCandidate {
        agent_id: agent_id.to_string(),
        binary_path: path_str,
        npm_program: cmds[0].program.clone(),
        npm_package: pkg.to_string(),
        version_before,
    })
}

/// 合并 npm 任务因部分取消或非网络错误中断时：已取消项立即落盘，其余未取消项逐个安全兜底
fn finish_batch_fallback(
    app: &AppHandle,
    members: Vec<BatchNpmCandidate>,
    guards: Vec<CancelGuard>,
    cancel_output: &str,
    fallback_note: &str,
) -> Vec<UpdateBatchItemDto> {
    let mut results = Vec::new();
    let mut remaining = Vec::new();
    for (m, g) in members.into_iter().zip(guards) {
        let cancelled = g.is_cancelled();
        drop(g);
        if cancelled {
            let res = emit_done(
                app,
                &m.agent_id,
                UpdateResultDto {
                    ok: false,
                    output: cancel_output.to_string(),
                    method: "npm".into(),
                    version_before: m.version_before,
                    version_after: None,
                    cancelled: true,
                },
            );
            results.push(UpdateBatchItemDto {
                agent_id: m.agent_id,
                result: res,
            });
        } else {
            if !fallback_note.is_empty() {
                let _ = app.emit(&format!("agent-update-output-{}", m.agent_id), fallback_note);
            }
            remaining.push(m.agent_id);
        }
    }
    for id in remaining {
        let res = update_agent_sync(app, &id).unwrap_or_else(|e| UpdateResultDto {
            ok: false,
            output: e,
            method: "npm".into(),
            version_before: None,
            version_after: None,
            cancelled: false,
        });
        let res = emit_done(app, &id, res);
        results.push(UpdateBatchItemDto {
            agent_id: id,
            result: res,
        });
    }
    results
}

fn run_merged_npm_batch(
    app: &AppHandle,
    npm_program: &str,
    members: Vec<BatchNpmCandidate>,
) -> Vec<UpdateBatchItemDto> {
    let guards: Vec<CancelGuard> = members
        .iter()
        .map(|m| CancelGuard::register(&m.agent_id))
        .collect();
    let flags: Vec<Arc<AtomicBool>> = guards.iter().map(CancelGuard::flag).collect();
    let peer_names: Vec<String> = members.iter().map(|m| lane_who(&m.agent_id)).collect();
    let group_key = format!(
        "batch:{}",
        members
            .iter()
            .map(|m| m.agent_id.as_str())
            .collect::<Vec<_>>()
            .join(",")
    );

    let lane_turn = lane_acquire_cancellable(
        "npm",
        &group_key,
        &flags,
        |holder, ahead| {
            let line = lane_line("npm", holder, ahead);
            for (m, g) in members.iter().zip(&guards) {
                if g.is_cancelled() {
                    continue;
                }
                emit_phase(
                    app,
                    &m.agent_id,
                    &UpdatePhaseEvent {
                        phase: "queued".into(),
                        method: "npm".into(),
                        queue_ahead: Some(ahead),
                        queue_holder: holder.map(lane_who),
                        batched: true,
                        batch_peers: peer_names.clone(),
                    },
                );
                let _ = app.emit(&format!("agent-update-output-{}", m.agent_id), line.clone());
            }
        },
        |waited| {
            if waited {
                for (m, g) in members.iter().zip(&guards) {
                    if !g.is_cancelled() {
                        let _ = app.emit(&format!("agent-update-output-{}", m.agent_id), "\n");
                    }
                }
            }
        },
    );

    let Some(lane_turn) = lane_turn else {
        return finish_batch_fallback(app, members, guards, "已取消排队", "");
    };

    let mut args: Vec<String> = vec!["install".into(), "-g".into()];
    for m in &members {
        args.push(format!("{}@latest", m.npm_package));
    }
    args.extend(NPM_FETCH_ARGS.iter().map(|s| s.to_string()));

    let start_line = format!(
        "已启动 {npm_program}，正在合并并行更新 {}…\n",
        peer_names.join("、")
    );
    for m in &members {
        emit_phase(
            app,
            &m.agent_id,
            &UpdatePhaseEvent {
                phase: "running".into(),
                method: "npm".into(),
                queue_ahead: None,
                queue_holder: None,
                batched: true,
                batch_peers: peer_names.clone(),
            },
        );
        let _ = app.emit(&format!("agent-update-output-{}", m.agent_id), start_line.clone());
    }

    let app_for_emit = app.clone();
    let targets: Vec<(String, Arc<AtomicBool>)> = members
        .iter()
        .zip(&flags)
        .map(|(m, f)| (format!("agent-update-output-{}", m.agent_id), f.clone()))
        .collect();
    let outcome = run_streaming_pty_inner(
        &group_key,
        npm_program,
        &args,
        &flags,
        move |text| {
            for (ev, flag) in &targets {
                if !flag.load(Ordering::SeqCst) {
                    let _ = app_for_emit.emit(ev, text);
                }
            }
        },
    );
    drop(lane_turn);

    match outcome {
        PtyOutcome::Ok(out) => {
            drop(guards);
            // 合并安装成功：并行核对每家新版本并原地更新单点缓存
            let handles: Vec<_> = members
                .into_iter()
                .map(|m| {
                    let app2 = app.clone();
                    let out2 = out.clone();
                    std::thread::spawn(move || {
                        let path = std::path::PathBuf::from(&m.binary_path);
                        let res = finish_update_result(
                            &m.agent_id,
                            &path,
                            "npm",
                            m.version_before,
                            PtyOutcome::Ok(out2),
                            &app2,
                        );
                        let res = emit_done(&app2, &m.agent_id, res);
                        UpdateBatchItemDto {
                            agent_id: m.agent_id,
                            result: res,
                        }
                    })
                })
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        }
        PtyOutcome::Cancelled(out) => finish_batch_fallback(
            app,
            members,
            guards,
            &out,
            "\n同组中有一项被取消，自动改为单独继续更新本项…\n",
        ),
        PtyOutcome::Err(err_out) => {
            if network_failure(&err_out) {
                drop(guards);
                return members
                    .into_iter()
                    .map(|m| {
                        let path = std::path::PathBuf::from(&m.binary_path);
                        let res = finish_update_result(
                            &m.agent_id,
                            &path,
                            "npm",
                            m.version_before,
                            PtyOutcome::Err(err_out.clone()),
                            app,
                        );
                        let res = emit_done(app, &m.agent_id, res);
                        UpdateBatchItemDto {
                            agent_id: m.agent_id,
                            result: res,
                        }
                    })
                    .collect();
            }
            finish_batch_fallback(
                app,
                members,
                guards,
                "已取消",
                "\n合并安装未通过，自动改为逐个更新…\n",
            )
        }
    }
}

#[tauri::command]
pub async fn update_agents_batch(
    app: AppHandle,
    agent_ids: Vec<String>,
) -> Result<Vec<UpdateBatchItemDto>, String> {
    if agent_ids.is_empty() {
        return Ok(vec![]);
    }
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let plan = plan_batch_updates(&agent_ids, probe_batch_npm_candidate);
        let handles: Vec<_> = plan
            .into_iter()
            .map(|item| {
                let app3 = app2.clone();
                std::thread::spawn(move || match item {
                    BatchPlanItem::MergedNpm { npm_program, members } => {
                        run_merged_npm_batch(&app3, &npm_program, members)
                    }
                    BatchPlanItem::Single(id) => {
                        let res = update_agent_sync(&app3, &id).unwrap_or_else(|e| UpdateResultDto {
                            ok: false,
                            output: e,
                            method: "none".into(),
                            version_before: None,
                            version_after: None,
                            cancelled: false,
                        });
                        let res = emit_done(&app3, &id, res);
                        vec![UpdateBatchItemDto { agent_id: id, result: res }]
                    }
                })
            })
            .collect();
        let mut all = Vec::new();
        for h in handles {
            if let Ok(items) = h.join() {
                all.extend(items);
            }
        }
        all
    })
    .await
    .map_err(|e| format!("批量更新失败: {e}"))
}

// ===== 安装（agent 未安装时） =====

/// 一个候选安装方式：tool 是执行它所需的 PATH 工具（"script" 需要 bash+curl）
struct InstallSpec {
    tool: &'static str,
    method: &'static str,
    program: String,
    args: Vec<String>,
}

fn spec(tool: &'static str, method: &'static str, program: &str, args: &[&str]) -> InstallSpec {
    InstallSpec {
        tool,
        method,
        program: program.into(),
        args: args.iter().map(|s| s.to_string()).collect(),
    }
}

/// 全部候选，渠道来自 AgentSpec.packaging，固定按 brew > npm > winget > uv > 官方脚本
/// 优先级排序（winget 仅 Windows 出现；脚本兜底，仅无其他方式时用）
fn install_specs(agent_id: &str) -> Vec<InstallSpec> {
    let Some(aspec) = agent_spec(agent_id) else {
        return vec![];
    };
    let p = &aspec.packaging;
    let mut out = Vec::new();
    if let Some(b) = &p.brew_install {
        if b.cask {
            out.push(spec("brew", "brew", "brew", &["install", "--cask", b.name]));
        } else {
            out.push(spec("brew", "brew", "brew", &["install", b.name]));
        }
    }
    if let Some(pkg) = p.npm_install {
        let mut args: Vec<String> = ["install", "-g", pkg]
            .iter()
            .map(|s| s.to_string())
            .collect();
        args.extend(NPM_FETCH_ARGS.iter().map(|s| s.to_string()));
        out.push(InstallSpec {
            tool: "npm",
            method: "npm",
            program: "npm".into(),
            args,
        });
    }
    // winget 仅 Windows：无 Node.js 的机器也有原生渠道可装（如 codex 的 OpenAI.Codex）
    if cfg!(windows) {
        if let Some(id) = p.winget {
            out.push(InstallSpec {
                tool: "winget",
                method: "winget",
                program: "winget".into(),
                args: winget_args("install", id),
            });
        }
    }
    if let Some(pkg) = p.uv {
        // kimi 的 uv 包装的是旧版 kimi-cli（Python）
        out.push(spec("uv", "uv", "uv", &["tool", "install", pkg]));
    }
    // 脚本渠道：Windows 上有官方 PowerShell 安装器（如 Cursor）就只用它；没有的仍可在 Git Bash 里跑
    // bash 脚本（Claude Code 的 install.sh 在 MINGW 下装到 ~/.local/bin）
    match (cfg!(windows), p.install_script_win, p.install_script) {
        (true, Some(script), _) => out.push(spec(
            "script",
            "script",
            "powershell",
            &["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
        )),
        (_, _, Some(script)) => out.push(spec("script", "script", "bash", &["-c", script])),
        _ => {}
    }
    out
}

/// 按工具可用性挑第一个候选；available 可注入以便测试
fn pick_install(agent_id: &str, available: &dyn Fn(&str) -> bool) -> Option<InstallSpec> {
    install_specs(agent_id).into_iter().find(|s| match s.tool {
        "script" if s.program == "powershell" => available("powershell"),
        "script" => available("bash") && available("curl"),
        tool => available(tool),
    })
}

/// 展示用：选中的安装方式描述（UI 在确认框里先亮出来）
fn install_method_for(agent_id: &str) -> Option<String> {
    let available = |tool: &str| agents::resolve_binary(tool).is_some();
    let s = pick_install(agent_id, &available)?;
    Some(format!("{}: {} {}", s.method, s.program, s.args.join(" ")))
}

#[tauri::command]
pub async fn install_method_preview(agent_id: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || install_method_for(&agent_id))
        .await
        .ok()
        .flatten()
}

fn install_agent_sync(app: &AppHandle, agent_id: &str) -> Result<UpdateResultDto, String> {
    let cancel_guard = CancelGuard::register(agent_id);
    let cancel_flag = cancel_guard.flag();
    let binary = agents::binary_for(agent_id).ok_or_else(|| format!("未知 agent: {agent_id}"))?;
    if agents::resolve_binary(binary).is_some() {
        return Ok(UpdateResultDto {
            ok: false,
            output: format!("{binary} 已安装，无需重复安装（要升级请用「更新」）"),
            method: "none".into(),
            version_before: None,
            version_after: None,
            cancelled: false,
        });
    }
    let available = |tool: &str| agents::resolve_binary(tool).is_some();
    let Some(s) = pick_install(agent_id, &available) else {
        let tools = if cfg!(windows) {
            "npm / winget / uv / curl"
        } else {
            "brew / npm / uv / curl"
        };
        return Ok(UpdateResultDto {
            ok: false,
            output: format!("未找到可用的安装工具（{tools} 均不可用）"),
            method: "none".into(),
            version_before: None,
            version_after: None,
            cancelled: false,
        });
    };
    let outcome = run_streaming_cancellable(
        app,
        agent_id,
        s.method,
        &s.program,
        &s.args,
        std::slice::from_ref(&cancel_flag),
    );
    match outcome {
        PtyOutcome::Cancelled(output) => Ok(UpdateResultDto {
            ok: false,
            output,
            method: s.method.into(),
            version_before: None,
            version_after: None,
            cancelled: true,
        }),
        PtyOutcome::Err(output) => Ok(UpdateResultDto {
            ok: false,
            output,
            method: s.method.into(),
            version_before: None,
            version_after: None,
            cancelled: false,
        }),
        PtyOutcome::Ok(output) => {
            emit_phase(
                app,
                agent_id,
                &UpdatePhaseEvent {
                    phase: "verifying".into(),
                    method: s.method.to_string(),
                    queue_ahead: None,
                    queue_holder: None,
                    batched: false,
                    batch_peers: vec![],
                },
            );
            let new_path = agents::resolve_binary(binary);
            let version_after = new_path.as_deref().and_then(version_of);
            let stored_ver = agents::update_detect_cache_entry(
                agent_id,
                new_path.map(|p| p.to_string_lossy().into_owned()),
                version_after.clone(),
            );
            update_check_cache_entry(agent_id, stored_ver.as_deref());
            Ok(UpdateResultDto {
                ok: true,
                output,
                method: s.method.into(),
                version_before: None,
                version_after,
                cancelled: false,
            })
        }
    }
}

#[tauri::command]
pub async fn install_agent(app: AppHandle, agent_id: String) -> Result<UpdateResultDto, String> {
    let app2 = app.clone();
    let agent_id2 = agent_id.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || install_agent_sync(&app2, &agent_id2))
            .await
            .map_err(|e| format!("安装失败: {e}"))??;
    Ok(emit_done(&app, &agent_id, result))
}

// ===== 更新检查（配置页组头「新版/已更新」状态） =====

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUpdateInfoDto {
    pub id: String,
    pub installed: Option<String>,
    /// 查不到最新版（自更新渠道无轻量查询口 / 网络失败）→ None，UI 回退普通「更新」按钮
    pub latest: Option<String>,
    pub outdated: bool,
    /// brew 渠道滞后提示：上游 npm 已比 brew 最新版更新时的上游版本号；
    /// 仅 brew 安装且规格表有 npm 包名时查，查询失败静默为 None（UI 不显示）
    pub upstream_note: Option<String>,
    /// 上游 npm 包名（upstream_note 配套，供 UI 给出可复制的 npm 安装命令）
    pub upstream_package: Option<String>,
    /// 渠道切换一体命令（brew 卸载 + npm 安装），upstream_note 配套
    pub upstream_command: Option<String>,
    /// 本次更新将走交互式 TUI 自更新（kimi upgrade 方向键选择界面）：
    /// 配置页行输入无法应答，前端改在完整终端执行 interactive_update_command
    pub interactive_tui: bool,
    /// 交互式自更新的终端预填命令（interactive_tui 为 true 时必有值）
    pub interactive_update_command: Option<String>,
}

/// 提取首个 x.y.z 形式版本串用于相等比较（--version 输出常带产品名尾巴，如
/// "2.1.212 (Claude Code)"）
fn semver_token(s: &str) -> Option<String> {
    for tok in s.split(|c: char| !(c.is_ascii_digit() || c == '.')) {
        let t = tok.trim_matches('.');
        if t.contains('.') && t.split('.').all(|p| !p.is_empty()) {
            return Some(t.to_string());
        }
    }
    None
}

/// 纯版本号比较：a 是否严格比 b 新。按 . 分段数值比较，短侧缺段按 0；
/// 任一侧提取不到 x.y.z 形式版本串时判不新（失败静默，不拿垃圾数据吓用户）
fn semver_newer(a: &str, b: &str) -> bool {
    let (Some(a), Some(b)) = (semver_token(a), semver_token(b)) else {
        return false;
    };
    let parse = |v: &str| -> Option<Vec<u64>> { v.split('.').map(|p| p.parse().ok()).collect() };
    let (Some(pa), Some(pb)) = (parse(&a), parse(&b)) else {
        return false;
    };
    for i in 0..pa.len().max(pb.len()) {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// 远端版本严格新于本机版本时才算有新版：上游渠道回退（如本机已装 2.6.1、CDN 回退到 2.5.3）或装了预发布高版本时，不得按 `!=` 误报新版
fn is_outdated(installed: Option<&str>, latest: Option<&str>) -> bool {
    match (installed, latest) {
        (Some(i), Some(l)) => semver_newer(l, i),
        _ => false,
    }
}

const DEFAULT_NPM_REGISTRY: &str = "https://registry.npmjs.org";

/// 解析某 npm 包应查询的 registry 基地址：
/// 优先级 `scoped :registry`（~/.npmrc） > `NPM_CONFIG_REGISTRY` 环境变量 > `~/.npmrc` 顶层 `registry` > 官方源。
/// 绝不读取 `~/.npmrc` 里的令牌字段（私有源返回 401/403 时自动回退到本机 `npm view`）。
fn resolve_npm_registry(npmrc: &str, pkg: &str, env_registry: Option<&str>) -> String {
    let scope_key = pkg
        .starts_with('@')
        .then(|| pkg.split('/').next().map(|s| format!("{s}:registry")))
        .flatten();
    let mut scoped_reg: Option<String> = None;
    let mut default_reg: Option<String> = None;
    for raw_line in npmrc.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim().trim_matches('"').trim_matches('\'').trim();
        if !val.starts_with("http://") && !val.starts_with("https://") {
            continue;
        }
        if scope_key.as_deref().is_some_and(|sk| key.eq_ignore_ascii_case(sk)) {
            scoped_reg = Some(val.trim_end_matches('/').to_string());
        } else if key.eq_ignore_ascii_case("registry") {
            default_reg = Some(val.trim_end_matches('/').to_string());
        }
    }
    if let Some(s) = scoped_reg {
        return s;
    }
    if let Some(env_r) = env_registry
        .map(str::trim)
        .filter(|v| v.starts_with("http://") || v.starts_with("https://"))
    {
        return env_r.trim_end_matches('/').to_string();
    }
    default_reg.unwrap_or_else(|| DEFAULT_NPM_REGISTRY.to_string())
}

fn npm_dist_tags_url(base_url: &str, pkg: &str) -> String {
    let encoded = pkg.replace('/', "%2F");
    format!("{}/-/package/{encoded}/dist-tags", base_url.trim_end_matches('/'))
}

fn npm_packument_url(base_url: &str, pkg: &str) -> String {
    let encoded = pkg.replace('/', "%2F");
    format!("{}/{encoded}", base_url.trim_end_matches('/'))
}

/// 兼容 `/-/package/<pkg>/dist-tags`（顶层 `latest`）与精简 packument（`dist-tags.latest`）两种 JSON
fn parse_npm_latest_json(body: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let ver = json
        .get("latest")
        .and_then(|v| v.as_str())
        .or_else(|| json.get("dist-tags").and_then(|d| d.get("latest")).and_then(|v| v.as_str()))?
        .trim();
    (!ver.is_empty()).then(|| ver.to_string())
}

/// 国内常见 npm 镜像不强走设置里的海外出网代理（沿用进程环境或直连）
fn is_domestic_npm_registry(base_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base_url) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    [
        "npmmirror.com",
        "taobao.org",
        "tuna.tsinghua.edu.cn",
        "ustc.edu.cn",
        "huaweicloud.com",
        "mirrors.cloud.tencent.com",
    ]
    .iter()
    .any(|d| lower == *d || lower.ends_with(&format!(".{d}")))
}

fn read_user_npmrc() -> String {
    crate::dirs::home_dir()
        .map(|h| h.join(".npmrc"))
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default()
}

/// 私有源（401/403/407）回落用：走本机 `npm view` 复用用户的 `.npmrc` 凭证
fn npm_latest_cli(pkg: &str) -> Option<String> {
    let npm = agents::resolve_binary("npm")?;
    let mut cmd = crate::process::background_command(npm);
    cmd.args([
        "view",
        pkg,
        "version",
        "--fetch-retries=0",
        "--fetch-timeout=8000",
    ]);
    for (k, v) in crate::settings::download_proxy_env(&[]) {
        cmd.env(k, v);
    }
    let out = capture_ok(&mut cmd, Duration::from_secs(20))?;
    let v = String::from_utf8_lossy(&out).trim().to_string();
    (!v.is_empty()).then_some(v)
}

/// 轻量直查 npm registry（复用长连接，不启动 Node.js 子进程；仅私有源鉴权失败时回落 `npm view`）
async fn npm_latest_fast(pkg: &'static str, npmrc: &str) -> Option<String> {
    let env_reg = std::env::var("NPM_CONFIG_REGISTRY")
        .ok()
        .or_else(|| std::env::var("npm_config_registry").ok());
    let base = resolve_npm_registry(npmrc, pkg, env_reg.as_deref());
    let route = if is_domestic_npm_registry(&base) {
        crate::net::Route::ProcessEnv
    } else {
        crate::net::Route::Outbound
    };
    let client = crate::net::client(route, Some(Duration::from_secs(8))).ok()?;
    let url = npm_dist_tags_url(&base, pkg);
    match client.get(&url).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status == 200 {
                if let Ok(text) = resp.text().await {
                    if let Some(v) = parse_npm_latest_json(&text) {
                        return Some(v);
                    }
                }
            } else if matches!(status, 401 | 403 | 407) {
                return tauri::async_runtime::spawn_blocking(move || npm_latest_cli(pkg))
                    .await
                    .ok()
                    .flatten();
            } else if matches!(status, 404 | 405 | 501) {
                // 个别精简镜像不实现 /-/package/.../dist-tags，回退到 npm 同款精简 packument 接口
                let fallback_url = npm_packument_url(&base, pkg);
                if let Ok(r2) = client
                    .get(&fallback_url)
                    .header("Accept", "application/vnd.npm.install-v1+json")
                    .send()
                    .await
                {
                    let s2 = r2.status().as_u16();
                    if s2 == 200 {
                        if let Ok(text) = r2.text().await {
                            return parse_npm_latest_json(&text);
                        }
                    } else if matches!(s2, 401 | 403 | 407) {
                        return tauri::async_runtime::spawn_blocking(move || npm_latest_cli(pkg))
                            .await
                            .ok()
                            .flatten();
                    }
                }
            }
            None
        }
        Err(_) => None,
    }
}

/// 最新版查询的有界执行：超时杀树、非零退出或超时一律 None（查询失败只让 UI 回落普通「更新」按钮）
fn capture_ok(cmd: &mut crate::process::BackgroundCommand, timeout: Duration) -> Option<Vec<u8>> {
    let out = crate::process::capture_command(cmd, timeout, 1024 * 1024).ok()?;
    (!out.timed_out && out.status.is_some_and(|s| s.success())).then_some(out.stdout)
}

/// 有字节上限的 HTTP 文本拉取（供脚本/清单版本查询复用，避免起 curl 子进程）
async fn fetch_text_capped(url: &str, timeout: Duration, max_bytes: usize) -> Option<String> {
    let client = crate::net::client(crate::net::Route::Outbound, Some(timeout)).ok()?;
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    if resp.content_length().is_some_and(|n| n as usize > max_bytes) {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() > max_bytes {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// 从官方安装脚本正文提取当前版本。cursor 的脚本把版本烙在下载地址里
/// （downloads.cursor.com/lab/<年.月.日-哈希>/）；其他脚本渠道出现时按各家形态另写
/// 解析，不做通用猜测。取不到返回 None（UI 回退普通「更新」按钮，升级不受影响）。
fn install_script_version(body: &str) -> Option<String> {
    const ANCHOR: &str = "downloads.cursor.com/lab/";
    let start = body.find(ANCHOR)? + ANCHOR.len();
    let version: String = body[start..]
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
        .collect();
    // 年.月.日-哈希 形态：至少两个点、带一个连接号、数字开头，滤掉空串与残片
    (version.matches('.').count() >= 2
        && version.contains('-')
        && version.starts_with(|c: char| c.is_ascii_digit()))
    .then_some(version)
}

/// 安装脚本 URL 兼作最新版查询口：直接走复用 HTTP 客户端拉取脚本正文提取版本（失败静默 None）
async fn script_latest_fast(url: &str) -> Option<String> {
    let body = fetch_text_capped(url, Duration::from_secs(10), 262_144).await?;
    install_script_version(&body)
}

/// 自更新只把新版下载到暂存区、下次启动才换上（kimi 原生安装：`applies on the next start`）
fn self_update_staged(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    lower.contains("applies on the next start") || lower.contains("restart the cli to use the new version")
}

/// 自更新命令退出 0 且版本未变时，判断输出是否明确表示「已是最新版本」（如 agy / claude / grok / cursor 自更新）。
/// 仅匹配明确的已最新短语；只打印手动安装命令（如 kimi upgrade -y 遇不支持装法）返回 false。
fn self_update_already_latest(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    [
        "already on the latest",
        "already up to date",
        "already up-to-date",
        "already at the latest",
        "already the latest",
        "is up to date",
        "no update available",
        "no updates available",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
        || output.contains("已是最新")
        || output.contains("已经是最新")
}

/// 自更新渠道最新版查询口（kimi CDN `/latest` 纯版本号，或 agy 发布清单 JSON `{"version": "x.y.z"}`）；
/// 提取不到合法版本号就当没查到
async fn plain_latest_fast(url: &str) -> Option<String> {
    let body = fetch_text_capped(url, Duration::from_secs(10), 4096).await?;
    plain_version(&body)
}

fn plain_version(body: &str) -> Option<String> {
    let v = body.trim();
    if v.starts_with('{') {
        let json: serde_json::Value = serde_json::from_str(v).ok()?;
        let ver = json.get("version")?.as_str()?.trim();
        let bare = ver.trim_start_matches('v');
        return (semver_token(ver).as_deref() == Some(bare)).then(|| bare.to_string());
    }
    let bare = v.trim_start_matches('v');
    (semver_token(v).as_deref() == Some(bare)).then(|| bare.to_string())
}

// ===== brew 软件包信息（元数据）节流刷新 =====
// Mesa 跑 brew 一律带 HOMEBREW_NO_AUTO_UPDATE（brew_env_pairs），brew info / upgrade 只认本机缓存的
// 软件包信息；用户自己不跑 brew 时这份信息会停在几天前：查不出新版、点「更新」也升不动
// （2026-11-25：claude-code 缓存停在 11-24，终端 brew upgrade 自动刷新后才发现 2.1.326）。
// 所以查新版 / 升级前先刷新一次，按时间节流，免得每次进连接页都拉一遍。

/// 平时（打开连接页的自动检查）：软件包信息 6 小时内刷新过就不再刷
const BREW_META_TTL: Duration = Duration::from_secs(6 * 3600);
/// 用户手动「重新检查」与点「更新」：10 分钟内刷新过才跳过
const BREW_META_TTL_EAGER: Duration = Duration::from_secs(10 * 60);
const BREW_META_REFRESH_TIMEOUT: Duration = Duration::from_secs(120);

/// 本进程上次尝试刷新的时间；锁同时把并发的几路 brew 查询串成一次刷新
static BREW_META_ATTEMPT: Mutex<Option<std::time::Instant>> = Mutex::new(None);

/// 本机软件包信息多久前刷新过：取 API 缓存里 brew update 会重写的清单文件里最新的修改时间。
/// 没有这些文件（git tap 模式 / 从未刷新过）→ None，按过期处理
fn brew_meta_age() -> Option<Duration> {
    let api = brew_cache_dir()?.join("api");
    ["formula_names.txt", "cask_names.txt", "formula.jws.json", "cask.jws.json"]
        .iter()
        .filter_map(|name| std::fs::metadata(api.join(name)).ok()?.modified().ok())
        .max()
        .and_then(|t| t.elapsed().ok())
}

/// 要不要刷新：软件包信息与本进程上次尝试都不在 ttl 内才刷（尝试失败也记时间，网络不通时不反复重试）
pub(crate) fn brew_meta_needs_refresh(
    meta_age: Option<Duration>,
    attempt_age: Option<Duration>,
    ttl: Duration,
) -> bool {
    let fresh = |age: Option<Duration>| age.is_some_and(|a| a < ttl);
    !fresh(meta_age) && !fresh(attempt_age)
}

/// 需要时刷新软件包信息。run 负责真正执行 brew update（检查走后台有界执行，升级走 PTY 流式输出）
fn refresh_brew_meta_with(ttl: Duration, run: impl FnOnce()) {
    let mut attempt = BREW_META_ATTEMPT.lock().unwrap_or_else(|e| e.into_inner());
    if !brew_meta_needs_refresh(brew_meta_age(), attempt.map(|t| t.elapsed()), ttl) {
        return;
    }
    run();
    *attempt = Some(std::time::Instant::now());
}

/// 后台静默刷新（查新版用）：超时杀树，失败静默，照旧用本机已有的信息查
fn refresh_brew_meta(ttl: Duration) {
    refresh_brew_meta_with(ttl, || {
        let Some(brew) = agents::resolve_binary("brew") else { return };
        let mut c = crate::process::background_command(brew);
        c.args(["update", "--quiet"]);
        for (k, v) in brew_env_pairs(
            "brew",
            crate::settings::brew_mirror_enabled(),
            crate::settings::download_proxy_active(),
        ) {
            c.env(k, v);
        }
        for (k, v) in
            crate::settings::download_proxy_env(&["mirrors.tuna.tsinghua.edu.cn", "ghcr.nju.edu.cn"])
        {
            c.env(k, v);
        }
        let _ = capture_ok(&mut c, BREW_META_REFRESH_TIMEOUT);
    });
}

fn brew_info_cmd(brew: &std::path::Path, cask: bool, pkgs: &[&str]) -> crate::process::BackgroundCommand {
    let mut c = crate::process::background_command(brew);
    c.args(["info", "--json=v2"]);
    c.arg(if cask { "--cask" } else { "--formula" });
    for p in pkgs {
        c.arg(p);
    }
    for (k, v) in brew_env_pairs(
        "brew",
        crate::settings::brew_mirror_enabled(),
        crate::settings::download_proxy_active(),
    ) {
        c.env(k, v);
    }
    for (k, v) in
        crate::settings::download_proxy_env(&["mirrors.tuna.tsinghua.edu.cn", "ghcr.nju.edu.cn"])
    {
        c.env(k, v);
    }
    c
}

/// 从 `brew info --json=v2` 输出解析批量版本号，匹配 name/full_name（formula）或 token/full_token（cask）
fn parse_brew_info_versions(out: &[u8], cask: bool, pkgs: &[&str]) -> HashMap<(String, bool), String> {
    let mut map = HashMap::new();
    let Ok(json) = serde_json::from_slice::<serde_json::Value>(out) else {
        return map;
    };
    let arr_key = if cask { "casks" } else { "formulae" };
    let Some(items) = json.get(arr_key).and_then(|v| v.as_array()) else {
        return map;
    };
    for &req in pkgs {
        let short = req.rsplit('/').next().unwrap_or(req);
        let found = items.iter().find_map(|item| {
            let (id1, id2, ver) = if cask {
                (
                    item.get("token").and_then(|v| v.as_str()),
                    item.get("full_token").and_then(|v| v.as_str()),
                    item.get("version").and_then(|v| v.as_str()),
                )
            } else {
                (
                    item.get("name").and_then(|v| v.as_str()),
                    item.get("full_name").and_then(|v| v.as_str()),
                    item.get("versions")
                        .and_then(|v| v.get("stable"))
                        .and_then(|v| v.as_str()),
                )
            };
            let matched = id1 == Some(req)
                || id2 == Some(req)
                || id1 == Some(short)
                || id2.is_some_and(|f| f.rsplit('/').next() == Some(short));
            matched.then(|| ver.map(str::to_string)).flatten()
        });
        if let Some(v) = found {
            map.insert((req.to_string(), cask), v);
        }
    }
    map
}

/// 批量查 brew 最新版：formula 与 cask 各自合并成单次 `brew info --json=v2`（省掉多次 Ruby 冷启动）；
/// 批量调用若因个别包失败而整体非零退出，自动逐个兜底
fn brew_latest_batch(
    formulae: &[&str],
    casks: &[&str],
    meta_ttl: Duration,
) -> HashMap<(String, bool), String> {
    let mut out = HashMap::new();
    if formulae.is_empty() && casks.is_empty() {
        return out;
    }
    refresh_brew_meta(meta_ttl);
    let Some(brew) = agents::resolve_binary("brew") else {
        return out;
    };
    for (cask, group) in [(false, formulae), (true, casks)] {
        if group.is_empty() {
            continue;
        }
        let mut cmd = brew_info_cmd(&brew, cask, group);
        if let Some(raw) = capture_ok(&mut cmd, Duration::from_secs(30)) {
            out.extend(parse_brew_info_versions(&raw, cask, group));
        } else if group.len() > 1 {
            for &pkg in group {
                let mut single = brew_info_cmd(&brew, cask, &[pkg]);
                if let Some(raw) = capture_ok(&mut single, Duration::from_secs(30)) {
                    out.extend(parse_brew_info_versions(&raw, cask, &[pkg]));
                }
            }
        }
    }
    out
}

/// winget show 输出是本地化的（中文「版本:」/英文「Version:」）：逐行找版本标签行取
/// x.y.z；解析不到不瞎猜（None → UI 回落普通「更新」按钮，升级本身不受影响）
fn winget_show_version(output: &str) -> Option<String> {
    output
        .lines()
        .filter(|l| {
            let lower = l.to_lowercase();
            lower.contains("version") || l.contains("版本")
        })
        .find_map(semver_token)
}

fn winget_latest(id: &str) -> Option<String> {
    let winget = agents::resolve_binary("winget")?;
    let mut c = crate::process::background_command(winget);
    c.args(winget_show_args(id));
    // 首次查询可能要先刷新源索引，给足余量但必须有界
    let out = capture_ok(&mut c, Duration::from_secs(45))?;
    winget_show_version(&String::from_utf8_lossy(&out))
}

/// `--accept-package-agreements` 只属于 install/upgrade，`show` 带上会被拒（最新版恒未知）
fn winget_show_args(id: &str) -> Vec<&str> {
    let mut args = vec!["show", "--id", id];
    args.extend(
        WINGET_COMMON_ARGS
            .iter()
            .copied()
            .filter(|a| *a != "--accept-package-agreements"),
    );
    args
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LatestSource {
    Brew { name: &'static str, cask: bool },
    Npm(&'static str),
    Winget(&'static str),
    Plain(&'static str),
    Script(&'static str),
}

/// 实际执行升级的首选渠道：官方脚本把独立二进制装进 `/opt/homebrew/bin/agy` 等目录时，
/// `detect_method` 会因路径含 `homebrew` 判为 `"brew"`，但该 CLI 无 brew 包、实际升级走 `"self"`，
/// 最新版查询口与 brew 上游滞后提示必须与 `update_commands_for` 首选渠道对齐。
fn effective_update_method<'a>(
    agent_id: &str,
    detected_method: &'a str,
    opencode_v2: bool,
) -> &'a str {
    update_commands_for(agent_id, detected_method, "", opencode_v2)
        .first()
        .map(|c| c.method)
        .unwrap_or(detected_method)
}

/// 最新版查询口与实际升级渠道对齐（包管理器装的查包管理器，自更新渠道查各自的轻量清单）；
/// brew 查询名单独声明（brew_latest）：opencode 1.x 升级用 tap 短名，brew info 会命中歧义，走下方 npm_update。
fn latest_source(agent_id: &str, detected_method: &str, opencode_v2: bool) -> Option<LatestSource> {
    let p = &agent_spec(agent_id)?.packaging;
    let method = effective_update_method(agent_id, detected_method, opencode_v2);
    if opencode_v2 {
        return Some(if method == "brew" {
            LatestSource::Brew {
                name: OPENCODE_V2_BREW,
                cask: false,
            }
        } else {
            LatestSource::Npm(OPENCODE_V2_NPM)
        });
    }
    if method == "brew" {
        if let Some(b) = &p.brew_latest {
            return Some(LatestSource::Brew {
                name: b.name,
                cask: b.cask,
            });
        }
    }
    if method == "npm" {
        if let Some(pkg) = p.npm_update {
            return Some(LatestSource::Npm(pkg));
        }
    }
    if method == "winget" {
        if let Some(id) = p.winget {
            return Some(LatestSource::Winget(id));
        }
    }
    // 自更新渠道有自己的查询口（kimi / agy）：只认它，查不到就不提示，不退回 npm（会和自更新对不上）
    if method == "self" {
        if let Some(url) = p.self_update_latest {
            return Some(LatestSource::Plain(url));
        }
    }
    // 有 npm 包名即可作为 latest 查询口：自更新渠道（claude / opencode / grok）本身没有轻量查询口，
    // 但 npm registry 与自更新渠道同版本发布，自装方式也据此得到 latest 提示
    if let Some(pkg) = p.npm_update {
        return Some(LatestSource::Npm(pkg));
    }
    // 安装脚本渠道（cursor）：脚本正文烙着当前版本，URL 本身就是查询口。
    // 版本比较按 semver_token 收敛到「年.月.日」层级——同日重打包（哈希变、日期不变）
    // 不提示新版，跨日发布正常提示。
    if let Some(url) = p.script_latest {
        return Some(LatestSource::Script(url));
    }
    None
}

/// 与 DETECT_CACHE 同模式：按进程缓存，TTL 2 分钟；
/// 单个 CLI 更新成功后由 `update_check_cache_entry` 原地刷新那一条，不再整表清空引发 10 家重扫；
/// 用户手动「重新检查」或终端交互更新回来传 `force=true` 强制整表重查。
const CHECK_CACHE_TTL: Duration = Duration::from_secs(120);
static CHECK_CACHE: std::sync::Mutex<Option<(std::time::Instant, Vec<AgentUpdateInfoDto>)>> =
    std::sync::Mutex::new(None);

/// 缓存代号：每次失效或单条更新 +1。进行中的旧检查回来时代号已变，旧结果不得回写缓存
static CHECK_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn invalidate_check_cache() {
    let mut cache = CHECK_CACHE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    CHECK_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    *cache = None;
}

/// 单个 CLI 更新/安装完成后原地更新它在 CHECK_CACHE 里的 `installed` 与 `outdated`，保留其余 9 家缓存
fn update_check_cache_entry(agent_id: &str, installed: Option<&str>) {
    let mut cache = CHECK_CACHE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    CHECK_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let Some((ts, list)) = cache.as_mut() else {
        return;
    };
    if ts.elapsed() >= CHECK_CACHE_TTL {
        *cache = None;
        return;
    }
    if let Some(item) = list.iter_mut().find(|i| i.id == agent_id) {
        item.installed = installed.map(str::to_string);
        item.outdated = is_outdated(item.installed.as_deref(), item.latest.as_deref());
    }
}

/// 检查结束时写缓存：开跑后缓存被失效过就丢弃这次结果
fn store_check_cache(started_gen: u64, out: &[AgentUpdateInfoDto]) {
    let mut cache = CHECK_CACHE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if CHECK_GEN.load(std::sync::atomic::Ordering::SeqCst) == started_gen {
        *cache = Some((std::time::Instant::now(), out.to_vec()));
    }
}

struct AgentCheckPrep {
    id: &'static str,
    installed: Option<String>,
    effective_method: &'static str,
    source: Option<LatestSource>,
    brew_upstream_npm: Option<&'static str>,
    interactive_update_command: Option<String>,
}

/// 全部已装 Agent 并行轻量查新版：
/// - 复用 `detect_agents()` 缓存，不重复跑 10 次 `--version`
/// - npm / 清单 / 脚本渠道全部走复用 HTTP/2 连接池（零 Node.js / curl 子进程启动）
/// - brew 渠道按 formula / cask 各合并成单次 `brew info --json=v2`
#[tauri::command]
pub async fn check_agent_updates(force: Option<bool>) -> Vec<AgentUpdateInfoDto> {
    if force == Some(true) {
        invalidate_check_cache();
        agents::invalidate_detect_cache();
    }
    let started_gen = {
        let cache = CHECK_CACHE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((ts, cached)) = &*cache {
            if ts.elapsed() < CHECK_CACHE_TTL {
                return cached.clone();
            }
        }
        CHECK_GEN.load(std::sync::atomic::Ordering::SeqCst)
    };
    let brew_meta_ttl = if force == Some(true) { BREW_META_TTL_EAGER } else { BREW_META_TTL };
    let detected = agents::detect_agents().await;
    let detected_map: HashMap<String, (Option<String>, Option<String>)> = detected
        .into_iter()
        .map(|d| (d.id, (d.binary_path, d.version)))
        .collect();

    // 1. 纯本地轻量准备（canonicalize + 渠道判定），零外部网络与子进程
    let preps: Vec<AgentCheckPrep> = crate::agent_specs::all_agent_specs()
        .iter()
        .map(|spec| {
            let Some((Some(path_str), installed)) = detected_map.get(spec.id) else {
                return AgentCheckPrep {
                    id: spec.id,
                    installed: None,
                    effective_method: "",
                    source: None,
                    brew_upstream_npm: None,
                    interactive_update_command: None,
                };
            };
            let path = std::path::PathBuf::from(path_str);
            let resolved = path.canonicalize().unwrap_or(path);
            let method = detect_method(&resolved.to_string_lossy());
            let clean_ver = installed.as_deref().map(strip_variant_hint);
            let opencode_v2 =
                opencode_v2_install(spec.id, &resolved.to_string_lossy(), clean_ver.as_deref());
            let effective_method = effective_update_method(spec.id, method, opencode_v2);
            let source = latest_source(spec.id, method, opencode_v2);
            let interactive_update_command =
                interactive_self_update(spec.id, method, path_str, clean_ver.as_deref());
            let brew_upstream_npm =
                (effective_method == "brew").then(|| npm_package(spec.id, opencode_v2)).flatten();
            AgentCheckPrep {
                id: spec.id,
                installed: installed.clone(),
                effective_method,
                source,
                brew_upstream_npm,
                interactive_update_command,
            }
        })
        .collect();

    // 2. 按源去重并收集批量查询任务
    let mut npm_pkgs: Vec<&'static str> = Vec::new();
    let mut brew_formulae: Vec<&'static str> = Vec::new();
    let mut brew_casks: Vec<&'static str> = Vec::new();
    let mut plain_urls: Vec<&'static str> = Vec::new();
    let mut script_urls: Vec<&'static str> = Vec::new();
    let mut winget_ids: Vec<&'static str> = Vec::new();
    let push_uniq = |vec: &mut Vec<&'static str>, val: &'static str| {
        if !vec.contains(&val) {
            vec.push(val);
        }
    };
    for p in &preps {
        match p.source {
            Some(LatestSource::Npm(pkg)) => push_uniq(&mut npm_pkgs, pkg),
            Some(LatestSource::Brew { name, cask: false }) => push_uniq(&mut brew_formulae, name),
            Some(LatestSource::Brew { name, cask: true }) => push_uniq(&mut brew_casks, name),
            Some(LatestSource::Plain(url)) => push_uniq(&mut plain_urls, url),
            Some(LatestSource::Script(url)) => push_uniq(&mut script_urls, url),
            Some(LatestSource::Winget(id)) => push_uniq(&mut winget_ids, id),
            None => {}
        }
        if let Some(pkg) = p.brew_upstream_npm {
            push_uniq(&mut npm_pkgs, pkg);
        }
    }

    // 3. 并发执行所有远端查询（HTTP 复用连接池 + brew 合并调用 + winget 后台）
    let npmrc = Arc::new(if npm_pkgs.is_empty() {
        String::new()
    } else {
        read_user_npmrc()
    });
    let npm_handles: Vec<_> = npm_pkgs
        .into_iter()
        .map(|pkg| {
            let rc = npmrc.clone();
            tauri::async_runtime::spawn(async move { (pkg, npm_latest_fast(pkg, &rc).await) })
        })
        .collect();
    let plain_handles: Vec<_> = plain_urls
        .into_iter()
        .map(|url| tauri::async_runtime::spawn(async move { (url, plain_latest_fast(url).await) }))
        .collect();
    let script_handles: Vec<_> = script_urls
        .into_iter()
        .map(|url| tauri::async_runtime::spawn(async move { (url, script_latest_fast(url).await) }))
        .collect();
    let brew_handle = tauri::async_runtime::spawn_blocking(move || {
        brew_latest_batch(&brew_formulae, &brew_casks, brew_meta_ttl)
    });
    let winget_handles: Vec<_> = winget_ids
        .into_iter()
        .map(|id| tauri::async_runtime::spawn_blocking(move || (id, winget_latest(id))))
        .collect();

    let mut npm_results: HashMap<&'static str, String> = HashMap::new();
    for h in npm_handles {
        if let Ok((pkg, Some(v))) = h.await {
            npm_results.insert(pkg, v);
        }
    }
    let mut plain_results: HashMap<&'static str, String> = HashMap::new();
    for h in plain_handles {
        if let Ok((url, Some(v))) = h.await {
            plain_results.insert(url, v);
        }
    }
    let mut script_results: HashMap<&'static str, String> = HashMap::new();
    for h in script_handles {
        if let Ok((url, Some(v))) = h.await {
            script_results.insert(url, v);
        }
    }
    let brew_results = brew_handle.await.unwrap_or_default();
    let mut winget_results: HashMap<&'static str, String> = HashMap::new();
    for h in winget_handles {
        if let Ok((id, Some(v))) = h.await {
            winget_results.insert(id, v);
        }
    }

    // 4. 组装结果
    let out: Vec<AgentUpdateInfoDto> = preps
        .into_iter()
        .map(|p| {
            let latest = match p.source {
                Some(LatestSource::Npm(pkg)) => npm_results.get(pkg).cloned(),
                Some(LatestSource::Brew { name, cask }) => {
                    brew_results.get(&(name.to_string(), cask)).cloned()
                }
                Some(LatestSource::Plain(url)) => plain_results.get(url).cloned(),
                Some(LatestSource::Script(url)) => script_results.get(url).cloned(),
                Some(LatestSource::Winget(id)) => winget_results.get(id).cloned(),
                None => None,
            };
            let mut upstream_note = None;
            let mut upstream_package = None;
            let mut upstream_command = None;
            if p.effective_method == "brew" {
                if let (Some(brew_v), Some(pkg)) = (latest.as_deref(), p.brew_upstream_npm) {
                    if let Some(npm_v) = npm_results.get(pkg) {
                        if semver_newer(npm_v, brew_v) {
                            upstream_note = Some(npm_v.clone());
                            upstream_package = Some(pkg.to_string());
                            let brew = agent_spec(p.id)
                                .and_then(|s| {
                                    s.packaging
                                        .brew_upgrade
                                        .as_ref()
                                        .or(s.packaging.brew_install.as_ref())
                                })
                                .map(|b| {
                                    if b.cask {
                                        format!("brew uninstall --cask {}", b.name)
                                    } else {
                                        format!("brew uninstall {}", b.name)
                                    }
                                })
                                .unwrap_or_default();
                            if !brew.is_empty() {
                                upstream_command =
                                    Some(format!("{brew} && npm i -g {pkg}@latest"));
                            }
                        }
                    }
                }
            }
            let outdated = is_outdated(p.installed.as_deref(), latest.as_deref());
            AgentUpdateInfoDto {
                id: p.id.into(),
                installed: p.installed,
                latest,
                outdated,
                upstream_note,
                upstream_package,
                upstream_command,
                interactive_tui: p.interactive_update_command.is_some(),
                interactive_update_command: p.interactive_update_command,
            }
        })
        .collect();
    store_check_cache(started_gen, &out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_lane_by_program_name() {
        assert_eq!(package_lane("/Users/u/.local/bin/npm"), Some("npm"));
        assert_eq!(package_lane(r"C:\Program Files\nodejs\npm.cmd"), Some("npm"));
        assert_eq!(package_lane("brew"), Some("brew"));
        assert_eq!(package_lane("winget"), Some("winget"));
        assert_eq!(package_lane("uv"), Some("uv"));
        // 自更新、脚本、pip 不排队
        assert_eq!(package_lane("/Users/u/.local/bin/cursor-agent"), None);
        assert_eq!(package_lane("/bin/sh"), None);
        assert_eq!(package_lane("pip3"), None);
    }

    #[test]
    fn lane_runs_one_at_a_time_in_click_order() {
        // 测试专用的队名，不和真实 npm / brew 队互相等
        const LANE: &str = "test-lane-order";
        let order = Arc::new(Mutex::new(Vec::new()));
        let said = Arc::new(Mutex::new(Vec::new()));
        let first = lane_acquire(LANE, "codex", |_| {});
        let mut handles = Vec::new();
        for (i, key) in ["gemini", "qwen"].into_iter().enumerate() {
            let (order, said) = (order.clone(), said.clone());
            handles.push(std::thread::spawn(move || {
                let _turn = lane_acquire(LANE, key, |m| said.lock().unwrap().push(m));
                order.lock().unwrap().push(key);
            }));
            // 等这一个进队再起下一个，入队顺序就是点的先后
            while lanes().0.lock().unwrap().get(LANE).map(|l| l.queue.len()).unwrap_or(0) < i + 2 {
                std::thread::yield_now();
            }
        }
        assert!(order.lock().unwrap().is_empty(), "前一个没装完，后面的不能开始");
        drop(first);
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(*order.lock().unwrap(), vec!["gemini", "qwen"]);
        let said = said.lock().unwrap();
        assert!(said.iter().any(|m| m.contains("Codex") && m.contains("排队")), "{said:?}");
    }

    #[test]
    fn lane_notice_counts_down_as_queue_moves() {
        // 2026-12-04 用户：排队时一直显示「前面 4 个」——提示原先只在开始排队和每分钟写一次
        const LANE: &str = "test-lane-countdown";
        {
            let (lock, _) = lanes();
            lock.lock().unwrap().insert(
                LANE,
                Lane {
                    queue: VecDeque::from([
                        (10_001, "codex".into()),
                        (10_002, "gemini".into()),
                        (10_003, "qwen".into()),
                    ]),
                },
            );
        }
        let said = Arc::new(Mutex::new(Vec::<String>::new()));
        let s2 = said.clone();
        let waiter = std::thread::spawn(move || {
            let _t = lane_acquire(LANE, "grok", |m| s2.lock().unwrap().push(m));
        });
        let wait_said = |n: usize| {
            for _ in 0..2000 {
                if said.lock().unwrap().len() >= n {
                    return;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            panic!("没等到第 {n} 条提示：{:?}", said.lock().unwrap());
        };
        let pop_front = || {
            let (lock, cv) = lanes();
            let mut map = lock.lock().unwrap();
            map.get_mut(LANE).unwrap().queue.pop_front();
            cv.notify_all();
        };
        wait_said(1);
        pop_front(); // codex 完成 → gemini 上场
        wait_said(2);
        pop_front(); // gemini 完成 → qwen 上场
        wait_said(3);
        pop_front(); // qwen 完成 → 轮到 grok
        waiter.join().unwrap();
        let said = said.lock().unwrap();
        let counts: Vec<&str> = said.iter().filter_map(|m| m.split("前面还有 ").nth(1)).collect();
        assert_eq!(counts, vec!["3 个…", "2 个…", "1 个…"], "{said:?}");
        assert!(said.iter().all(|m| m == "\n" || m.starts_with('\r')), "排队提示原地改写：{said:?}");
        assert_eq!(said.last().map(String::as_str), Some("\n"), "轮到时换行，安装输出另起一行");
    }

    #[test]
    fn lane_cancel_removes_middle_waiter_without_blocking_tail() {
        const LANE: &str = "test-lane-cancel-middle";
        let first = lane_acquire(LANE, "codex", |_| {});
        let cancel_mid = Arc::new(AtomicBool::new(false));
        let cancel_mid2 = cancel_mid.clone();
        let mid_handle = std::thread::spawn(move || {
            lane_acquire_cancellable(LANE, "gemini", &[cancel_mid2], |_, _| {}, |_| {}).is_some()
        });
        while lanes().0.lock().unwrap().get(LANE).map(|l| l.queue.len()).unwrap_or(0) < 2 {
            std::thread::yield_now();
        }
        let tail_aheads = Arc::new(Mutex::new(Vec::<u64>::new()));
        let ta2 = tail_aheads.clone();
        let tail_handle = std::thread::spawn(move || {
            let _t = lane_acquire_cancellable(
                LANE,
                "qwen",
                &[],
                |_, ahead| ta2.lock().unwrap().push(ahead),
                |_| {},
            )
            .unwrap();
        });
        while lanes().0.lock().unwrap().get(LANE).map(|l| l.queue.len()).unwrap_or(0) < 3 {
            std::thread::yield_now();
        }
        // 中间的 gemini 取消：应立刻返回 None，且队尾 qwen 不被卡死
        cancel_mid.store(true, Ordering::SeqCst);
        lanes().1.notify_all();
        assert_eq!(mid_handle.join().unwrap(), false, "被取消的排队者应直接退出");
        drop(first);
        tail_handle.join().unwrap();
        assert!(tail_aheads.lock().unwrap().contains(&1), "中间退出后队尾应前移到 ahead=1");
    }

    #[cfg(unix)]
    #[test]
    fn pty_cancel_kills_running_process_promptly() {
        let key = "test-pty-cancel";
        let guard = CancelGuard::register(key);
        let flag = guard.flag();
        let handle = std::thread::spawn(move || {
            run_streaming_pty_inner(
                key,
                "bash",
                &["-c".into(), "echo started; sleep 30".into()],
                &[flag],
                |_| {},
            )
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !writers().lock().unwrap().contains_key(key) {
            assert!(std::time::Instant::now() < deadline, "子进程未启动");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(trigger_cancel(key));
        let outcome = handle.join().unwrap();
        assert!(matches!(outcome, PtyOutcome::Cancelled(_)), "取消应返回 Cancelled：{outcome:?}");
    }

    #[test]
    fn npm_registry_resolution_and_json_parsing() {
        let npmrc = r#"
# comment
registry=https://registry.npmmirror.com/
@openai:registry=https://npm.internal.example/
//registry.npmjs.org/:_authToken=secret-should-be-ignored
"#;
        assert_eq!(
            resolve_npm_registry(npmrc, "@openai/codex", None),
            "https://npm.internal.example"
        );
        assert_eq!(
            resolve_npm_registry(npmrc, "@google/gemini-cli", None),
            "https://registry.npmmirror.com"
        );
        // 环境变量覆盖顶层 registry，但 scoped :registry 仍优先
        assert_eq!(
            resolve_npm_registry(npmrc, "@google/gemini-cli", Some("https://registry.npmjs.org/")),
            "https://registry.npmjs.org"
        );
        assert_eq!(
            resolve_npm_registry(npmrc, "@openai/codex", Some("https://registry.npmjs.org/")),
            "https://npm.internal.example"
        );
        assert_eq!(
            npm_dist_tags_url("https://registry.npmjs.org/", "@openai/codex"),
            "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags"
        );
        assert_eq!(
            npm_packument_url("https://registry.npmjs.org", "@openai/codex"),
            "https://registry.npmjs.org/@openai%2Fcodex"
        );
        assert_eq!(
            parse_npm_latest_json(r#"{"latest":"0.175.0","alpha":"0.176.0-alpha.1"}"#).as_deref(),
            Some("0.175.0")
        );
        assert_eq!(
            parse_npm_latest_json(r#"{"name":"@openai/codex","dist-tags":{"latest":"0.175.0"}}"#).as_deref(),
            Some("0.175.0")
        );
        assert!(is_domestic_npm_registry("https://registry.npmmirror.com"));
        assert!(!is_domestic_npm_registry("https://registry.npmjs.org"));
    }

    #[test]
    fn parse_brew_info_versions_handles_batch_formulae_and_casks() {
        let formulae_json = br#"{"formulae":[
            {"name":"gemini-cli","full_name":"gemini-cli","versions":{"stable":"0.68.0"}},
            {"name":"opencode","full_name":"homebrew/core/opencode","versions":{"stable":"2.3.0"}}
        ]}"#;
        let f = parse_brew_info_versions(formulae_json, false, &["gemini-cli", "homebrew/core/opencode"]);
        assert_eq!(f.get(&("gemini-cli".into(), false)).map(String::as_str), Some("0.68.0"));
        assert_eq!(f.get(&("homebrew/core/opencode".into(), false)).map(String::as_str), Some("2.3.0"));

        let casks_json = br#"{"casks":[
            {"token":"claude-code","full_token":"homebrew/cask/claude-code","version":"2.1.330"},
            {"token":"codex","full_token":"codex","version":"0.175.0"}
        ]}"#;
        let c = parse_brew_info_versions(casks_json, true, &["claude-code", "codex"]);
        assert_eq!(c.get(&("claude-code".into(), true)).map(String::as_str), Some("2.1.330"));
        assert_eq!(c.get(&("codex".into(), true)).map(String::as_str), Some("0.175.0"));
    }

    #[test]
    fn plan_batch_updates_merges_shared_npm_and_keeps_others_separate() {
        let ids: Vec<String> = ["codex", "gemini", "qwen", "claude-code", "codex"]
            .into_iter()
            .map(String::from)
            .collect();
        let plan = plan_batch_updates(&ids, |id| match id {
            "codex" => Some(BatchNpmCandidate {
                agent_id: "codex".into(),
                binary_path: "/u/.local/bin/codex".into(),
                npm_program: "/u/.local/bin/npm".into(),
                npm_package: "@openai/codex".into(),
                version_before: Some("0.174.0".into()),
            }),
            "gemini" => Some(BatchNpmCandidate {
                agent_id: "gemini".into(),
                binary_path: "/u/.local/bin/gemini".into(),
                npm_program: "/u/.local/bin/npm".into(),
                npm_package: "@google/gemini-cli".into(),
                version_before: Some("0.66.0".into()),
            }),
            "qwen" => Some(BatchNpmCandidate {
                agent_id: "qwen".into(),
                binary_path: "/opt/other/bin/qwen".into(),
                npm_program: "/opt/other/bin/npm".into(),
                npm_package: "@qwen-code/qwen-code".into(),
                version_before: Some("0.26.0".into()),
            }),
            _ => None,
        });
        assert_eq!(plan.len(), 3, "{plan:?}");
        assert!(matches!(
            &plan[0],
            BatchPlanItem::MergedNpm { npm_program, members }
                if npm_program == "/u/.local/bin/npm" && members.len() == 2
        ));
        assert_eq!(plan[1], BatchPlanItem::Single("qwen".into()));
        assert_eq!(plan[2], BatchPlanItem::Single("claude-code".into()));
    }

    #[test]
    fn update_check_cache_entry_updates_single_agent_in_place() {
        invalidate_check_cache();
        let g = CHECK_GEN.load(std::sync::atomic::Ordering::SeqCst);
        store_check_cache(
            g,
            &[
                AgentUpdateInfoDto {
                    id: "codex".into(),
                    installed: Some("0.174.0".into()),
                    latest: Some("0.175.0".into()),
                    outdated: true,
                    upstream_note: None,
                    upstream_package: None,
                    upstream_command: None,
                    interactive_tui: false,
                    interactive_update_command: None,
                },
                AgentUpdateInfoDto {
                    id: "gemini".into(),
                    installed: Some("0.66.0".into()),
                    latest: Some("0.68.0".into()),
                    outdated: true,
                    upstream_note: None,
                    upstream_package: None,
                    upstream_command: None,
                    interactive_tui: false,
                    interactive_update_command: None,
                },
            ],
        );
        update_check_cache_entry("codex", Some("0.175.0"));
        let snap = CHECK_CACHE.lock().unwrap().as_ref().unwrap().1.clone();
        assert_eq!(snap[0].installed.as_deref(), Some("0.175.0"));
        assert!(!snap[0].outdated);
        assert_eq!(snap[1].installed.as_deref(), Some("0.66.0"));
        assert!(snap[1].outdated, "未更新的 gemini 缓存条目不得被误清");
        invalidate_check_cache();
    }

    #[test]
    fn brew_meta_refresh_throttles_on_meta_age_and_attempts() {
        let ttl = Duration::from_secs(600);
        let old = Some(Duration::from_secs(9 * 24 * 3600));
        let recent = Some(Duration::from_secs(60));
        // 软件包信息几天没刷、本进程也没试过 → 刷
        assert!(brew_meta_needs_refresh(old, None, ttl));
        // 找不到缓存清单（git tap / 从未刷新）→ 刷
        assert!(brew_meta_needs_refresh(None, None, ttl));
        // 用户刚在终端跑过 brew（信息是新的）→ 不刷
        assert!(!brew_meta_needs_refresh(recent, None, ttl));
        // 刚试过一次（哪怕失败、清单没更新）→ 不再反复刷
        assert!(!brew_meta_needs_refresh(old, recent, ttl));
        assert!(!brew_meta_needs_refresh(None, recent, ttl));
        // 上次尝试也过期了 → 再刷
        assert!(brew_meta_needs_refresh(old, Some(Duration::from_secs(601)), ttl));
    }

    #[test]
    fn network_failure_detects_agy_manifest_eof_and_npm_errors() {
        let agy = "Error: failed to check for updates: failed to fetch manifest: Get \"https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json\": EOF";
        assert!(network_failure(agy));
        assert!(network_failure("npm error code ECONNRESET"));
        // macOS brew 经 curl 拉包 / 刷新软件包信息
        assert!(network_failure("curl: (56) Recv failure: Connection reset by peer"));
        assert!(network_failure("curl: (7) Failed to connect to ghcr.io port 443 after 75003 ms: Couldn't connect to server"));
        assert!(network_failure("curl: (28) Operation timed out after 15000 milliseconds with 0 bytes received"));
        assert!(network_failure("curl: (35) LibreSSL SSL_connect: SSL_ERROR_SYSCALL in connection to ghcr.io:443"));
        assert!(network_failure("Error: claude-code: Failed to download resource \"claude-code\""));
        assert!(!network_failure("Error: Cask 'claude-code' is not installed."));
        assert!(!network_failure("npm error code EBUSY: resource busy or locked"));
        assert!(!network_failure("命令跑完了，版本仍是 1.0.0"));
    }

    #[test]
    fn stale_check_result_is_not_written_back_after_invalidation() {
        invalidate_check_cache();
        let started = CHECK_GEN.load(std::sync::atomic::Ordering::SeqCst);
        // 检查进行中某家更新完成 → 失效；这次检查的旧结果不得回写
        invalidate_check_cache();
        store_check_cache(started, &[]);
        assert!(CHECK_CACHE.lock().unwrap().is_none());
        // 无失效时正常写入
        let now = CHECK_GEN.load(std::sync::atomic::Ordering::SeqCst);
        store_check_cache(now, &[]);
        assert!(CHECK_CACHE.lock().unwrap().is_some());
        invalidate_check_cache();
    }

    #[test]
    fn semver_token_extracts_first_version_like_token() {
        assert_eq!(
            semver_token("2.1.212 (Claude Code)"),
            Some("2.1.212".into())
        );
        assert_eq!(semver_token("0.31.1"), Some("0.31.1".into()));
        assert_eq!(semver_token("v0.46.0-beta"), Some("0.46.0".into()));
        // 没有 x.y 形式 → None
        assert_eq!(semver_token("unknown"), None);
        assert_eq!(semver_token(""), None);
    }

    #[test]
    fn semver_newer_compares_numeric_segments() {
        // 上游新于渠道 → true（gemini 案例：npm 0.53 vs brew 0.46）
        assert!(semver_newer("0.53.0", "0.46.0"));
        assert!(semver_newer("1.0.0", "0.99.9"));
        assert!(semver_newer("0.46.1", "0.46.0"));
        // 段数不同：短侧缺段按 0
        assert!(semver_newer("0.46.0.1", "0.46.0"));
        assert!(!semver_newer("0.46", "0.46.0.1"));
        // 同版 / 更旧 → false
        assert!(!semver_newer("0.46.0", "0.46.0"));
        assert!(!semver_newer("0.45.9", "0.46.0"));
        // 带噪音的 --version 输出先走 semver_token 提取
        assert!(semver_newer("0.53.0 (gemini-cli)", "v0.46.0-beta"));
        // 提取不到版本串 → 判不新（静默）
        assert!(!semver_newer("unknown", "0.46.0"));
        assert!(!semver_newer("0.53.0", ""));
    }

    #[test]
    fn is_outdated_requires_latest_strictly_newer_than_installed() {
        // Kimi 实证：本机已装 2.6.1，CDN stable 回退到 2.5.3 → 不得误报有新版
        assert!(!is_outdated(Some("2.6.1"), Some("2.5.3")));
        assert!(!is_outdated(Some("2.7.0-canary.20261113"), Some("2.5.3")));
        assert!(!is_outdated(Some("2.5.3"), Some("2.5.3")));
        assert!(is_outdated(Some("2.5.3"), Some("2.6.1")));
        // Cursor 年.月.日-哈希：跨日变新提示，同日重打包或回退不提示
        assert!(is_outdated(Some("2026.10.01-e373342"), Some("2026.10.02-aaa111")));
        assert!(!is_outdated(Some("2026.10.01-e373342"), Some("2026.10.01-bbb222")));
        assert!(!is_outdated(Some("2026.10.02-aaa111"), Some("2026.10.01-e373342")));
        assert!(!is_outdated(Some("2.6.1"), None));
        assert!(!is_outdated(None, Some("2.6.1")));
    }

    #[test]
    fn latest_source_aligns_with_effective_update_channel_when_installed_in_homebrew_bin() {
        // 实机踩坑：官方脚本把独立二进制装在 `/opt/homebrew/bin/agy` 时，detect_method 因路径含 homebrew 判为 "brew"，
        // 但 agy / kimi 无 brew 包、实际升级走 "self"，必须按有效渠道走各自的 self_update_latest，不能漏成 None 或误查 npm
        assert_eq!(detect_method("/opt/homebrew/bin/agy"), "brew");
        assert_eq!(effective_update_method("agy", "brew", false), "self");
        assert!(matches!(
            latest_source("agy", detect_method("/opt/homebrew/bin/agy"), false),
            Some(LatestSource::Plain(url)) if url.contains("antigravity-cli-auto-updater")
        ));
        assert_eq!(
            latest_source("kimi", detect_method("/opt/homebrew/bin/kimi"), false),
            Some(LatestSource::Plain("https://code.kimi.com/kimi-code/latest"))
        );
        // 真正有 brew 包的 CLI 仍查 brew_latest
        assert_eq!(
            latest_source("claude-code", "brew", false),
            Some(LatestSource::Brew {
                name: "claude-code",
                cask: true
            })
        );
    }

    #[test]
    fn npm_for_prefers_same_dir_as_target_binary() {
        // 与目标二进制同目录有 npm → 用它（更新哪家的包装哪家的 npm）
        let base = std::env::temp_dir().join(format!("ccode-test-{}", uuid::Uuid::new_v4()));
        let bin = base.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("npm"), "x").unwrap();
        let target = bin.join("codex").to_string_lossy().into_owned();
        let got = npm_for(&target);
        assert_eq!(got, bin.join("npm").to_string_lossy());
        // 同目录没有 npm → 回落全局解析（结果非空即可）
        std::fs::remove_file(bin.join("npm")).unwrap();
        assert!(!npm_for(&target).is_empty());
        std::fs::remove_dir_all(&base).ok();
    }

    /// 实机冒烟（需本机装有 Node，CI 跳过）：完整走 resolve_binary 找 npm.cmd →
    /// pty_command 深化为 node 直启 → ConPTY 拉起 → 收输出。手动跑：
    /// cargo test --lib -- --ignored npm_via_pty_smoke
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn npm_via_pty_smoke() {
        let (ok, out) =
            run_streaming_pty("test-npm-smoke", "npm", &["--version".to_string()], |_| {});
        assert!(ok, "npm --version 经 PTY 失败：{out}");
        assert!(
            out.trim()
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit()),
            "输出不像版本号：{out}"
        );
    }

    #[test]
    fn opencode_v2_updates_stay_on_v2_packages() {
        assert!(opencode_v2_install("opencode", "/usr/local/lib/node_modules/@opencode/cli/bin/opencode.exe", None));
        assert!(opencode_v2_install("opencode", "/opt/homebrew/Cellar/opencode/2.2.5/bin/opencode", Some("opencode v2.2.5")));
        assert!(!opencode_v2_install("opencode", "/opt/homebrew/Cellar/opencode/1.19.5/bin/opencode", Some("1.19.5")));
        assert!(!opencode_v2_install("codex", "/x/@opencode/cli/bin/codex", Some("2.0.0")), "只管 OpenCode");
        let cmds = update_commands_for("opencode", "npm", "/usr/local/bin/opencode", true);
        assert_eq!(cmds[0].args[2], "@opencode/cli@latest", "2.x 不能被 npm 更新装回 opencode-ai（1.x）");
        let cmds = update_commands_for("opencode", "self", "/usr/local/bin/opencode", true);
        assert!(cmds.iter().all(|c| c.method != "npm" || c.args[2] == "@opencode/cli@latest"));
        assert!(cmds.iter().all(|c| c.method != "winget"), "2.x 没有 winget 包");
        let cmds = update_commands("opencode", "npm", "/usr/local/bin/opencode");
        assert_eq!(cmds[0].args[2], "opencode-ai@latest", "1.x 照旧");
    }

    #[test]
    fn opencode_brew_method_uses_brew_upgrade_not_self_tui() {
        let cmds = update_commands("opencode", "brew", "/opt/homebrew/bin/opencode");
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].program, "brew");
        assert_eq!(cmds[0].args, vec!["upgrade", "opencode"]);
    }

    #[test]
    fn cursor_without_packaging_manager_falls_back_to_self_update() {
        // cursor 无 brew/npm 官方包：无论 method 探测成什么，更新都走非交互自更新 cursor-agent update
        for method in ["self", "unknown", "npm"] {
            let cmds = update_commands("cursor", method, "/Users/x/.local/bin/cursor-agent");
            assert_eq!(cmds.len(), 1, "method={method} 应只有自更新一个候选");
            assert_eq!(cmds[0].method, "self");
            assert_eq!(cmds[0].args, vec!["update"]);
        }
        // 非交互自更新不得路由到完整终端（interactive_tui=false）
        assert_eq!(
            interactive_self_update("cursor", "self", "/Users/x/.local/bin/cursor-agent", None),
            None
        );
    }

    #[test]
    fn cursor_install_script_latest_extracts_version() {
        // 官方安装脚本正文（2026-10-10 实抓节选）：版本烙在 downloads.cursor.com/lab/<版本>/ 下载地址里
        let body = r#"FINAL_DIR="$HOME/.local/share/cursor-agent/versions/2026.10.01-e373342"
DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.10.01-e373342/${OS}/${ARCH}/agent-cli-package.tar.gz""#;
        assert_eq!(
            install_script_version(body).as_deref(),
            Some("2026.10.01-e373342")
        );
        // 无锚点 / 残片不猜
        assert_eq!(install_script_version("echo install"), None);
        assert_eq!(
            install_script_version("downloads.cursor.com/lab//agent-cli"),
            None
        );
        assert_eq!(
            install_script_version("downloads.cursor.com/lab/latest/agent-cli"),
            None
        );
        // 版本比较按 semver_token 收敛到「年.月.日」：同日重打包不提示，跨日提示
        assert_eq!(
            semver_token("2026.10.01-e373342").as_deref(),
            Some("2026.10.01")
        );
        assert_ne!(
            semver_token("2026.10.02-aaa111"),
            semver_token("2026.10.01-e373342")
        );
    }

    #[test]
    fn grok_update_channels_self_then_npm() {
        // grok 有 npm 官方包（@xai-official/grok）+ 非交互自更新（grok update）；
        // 自装/未知渠道时回落链是 self → npm
        let cmds = update_commands("grok", "self", "/Users/x/.grok/bin/grok");
        assert_eq!(cmds.len(), 2, "grok 自装渠道应给 self + npm 两个候选");
        assert_eq!(cmds[0].method, "self");
        assert_eq!(cmds[0].args, vec!["update"]);
        assert_eq!(cmds[1].method, "npm");
        // npm 安装命中时直接走 npm 更新
        let cmds = update_commands("grok", "npm", "/Users/x/.npm-global/bin/grok");
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].method, "npm");
        // 非交互自更新不得路由到完整终端（interactive_tui=false）
        assert_eq!(
            interactive_self_update("grok", "self", "/Users/x/.grok/bin/grok", None),
            None
        );
    }

    #[test]
    fn interactive_self_update_routes_tui_self_update_only() {
        // kimi 自装（~/.kimi-code/bin）：唯一更新渠道是交互 TUI 自更新，给出终端预填命令
        assert_eq!(
            interactive_self_update("kimi", "self", "/Users/x/.kimi-code/bin/kimi", None),
            Some("kimi upgrade".into())
        );
        // 0.43.0 起有 upgrade -y：配置页直接跑，不再路由；更老的照旧开终端
        assert_eq!(
            interactive_self_update("kimi", "self", "/Users/x/.kimi-code/bin/kimi", Some("2.5.1")),
            None
        );
        assert_eq!(
            interactive_self_update("kimi", "self", "/Users/x/.kimi-code/bin/kimi", Some("0.42.0")),
            Some("kimi upgrade".into())
        );
        assert_eq!(unattended_self_update("kimi", Some("0.43.0")), Some(&["upgrade", "-y"][..]));
        assert_eq!(unattended_self_update("kimi", Some("unknown")), None);
        assert_eq!(unattended_self_update("opencode", Some("9.9.9")), None);
        // kimi 旧版 uv 变体走 uv tool upgrade（非交互），不路由
        assert_eq!(
            interactive_self_update("kimi", "uv", "/Users/x/.local/share/uv/tools/kimi-cli/bin/kimi", None),
            None
        );
        // opencode 仅「非 brew/npm 安装」命中交互 TUI；brew/npm 渠道行为不变
        assert_eq!(
            interactive_self_update("opencode", "self", "/usr/local/bin/opencode", None),
            Some("opencode upgrade".into())
        );
        assert_eq!(
            interactive_self_update("opencode", "brew", "/opt/homebrew/bin/opencode", None),
            None
        );
        assert_eq!(
            interactive_self_update("opencode", "npm", "/Users/x/.local/lib/node_modules/opencode-ai/bin/opencode", None),
            None
        );
        // claude update 是普通非交互命令，未标 interactive_tui，不路由
        assert_eq!(
            interactive_self_update("claude-code", "self", "/usr/local/bin/claude", None),
            None
        );
        // 未知 agent → None
        assert_eq!(interactive_self_update("nope", "self", "/x", None), None);
    }

    #[test]
    fn plain_version_accepts_bare_semver_and_manifest_json() {
        assert_eq!(plain_version("2.5.1\n").as_deref(), Some("2.5.1"));
        assert_eq!(plain_version("v2.5.1").as_deref(), Some("2.5.1"));
        // Antigravity CLI 官方发布清单 JSON
        assert_eq!(
            plain_version(r#"{"version":"1.5.8","url":"https://storage.googleapis.com/x.tar.gz","sha512":"abc"}"#)
                .as_deref(),
            Some("1.5.8")
        );
        assert_eq!(plain_version(r#"{"version":"latest"}"#), None);
        assert_eq!(plain_version(r#"{"url":"https://x"}"#), None);
        // 跳转页、报错页不当版本
        assert_eq!(plain_version("<html><title>302 Found</title></html>"), None);
        assert_eq!(plain_version(""), None);
    }

    #[test]
    fn agy_self_update_channel_and_already_latest_detection() {
        let cmds = update_commands("agy", "self", "/Users/x/.local/bin/agy");
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].method, "self");
        assert_eq!(cmds[0].args, vec!["update"]);
        assert!(
            agent_spec("agy").unwrap().packaging.self_update_latest.is_some(),
            "agy 须配置自更新清单查询口，避免已最新时右上角仍常驻更新按钮"
        );
        assert!(self_update_already_latest(
            "⟳ Checking for updates... (current version 1.5.8)\n✓ You are already on the latest version."
        ));
        assert!(self_update_already_latest("claude is already up to date (2.1.212)"));
        assert!(!self_update_already_latest(
            "Cannot auto-upgrade npm installation. Please run: npm i -g @moonshot-ai/kimi-code"
        ));
        let staged = "Kimi Code 2.5.3 is already downloaded; it applies on the next start.\nUpdated @moonshot-ai/kimi-code to 2.5.3. Restart the CLI to use the new version.";
        assert!(self_update_staged(staged));
        assert!(!self_update_already_latest(staged));
        assert!(!self_update_staged("claude is already up to date (2.1.212)"));
    }

    #[test]
    fn brew_mirror_toggle_controls_mirror_domains() {
        let on = brew_env_pairs("brew", true, false);
        assert!(on.iter().any(|(k, _)| k == "HOMEBREW_API_DOMAIN"));
        // bottle 走 ghcr 代理（HOMEBREW_ARTIFACT_DOMAIN），不再注入已停供的平铺镜像
        assert!(on.iter().any(|(k, _)| k == "HOMEBREW_ARTIFACT_DOMAIN"));
        assert!(!on.iter().any(|(k, _)| k == "HOMEBREW_BOTTLE_DOMAIN"));
        // 有代理时 bottle 经代理直连 ghcr，不走南大；元数据照旧走 TUNA
        let proxied = brew_env_pairs("brew", true, true);
        assert!(proxied.iter().any(|(k, _)| k == "HOMEBREW_API_DOMAIN"));
        assert!(!proxied.iter().any(|(k, _)| k == "HOMEBREW_ARTIFACT_DOMAIN"));
        let off = brew_env_pairs("brew", false, false);
        assert!(
            !off.iter().any(|(k, _)| k == "HOMEBREW_API_DOMAIN"),
            "镜像关闭时不注入镜像域名"
        );
        assert!(!off.iter().any(|(k, _)| k == "HOMEBREW_ARTIFACT_DOMAIN"));
        // NO_AUTO_UPDATE 与 NO_ASK 无论开关都保留；非 brew 命令不注入镜像
        assert!(off.iter().any(|(k, _)| k == "HOMEBREW_NO_AUTO_UPDATE"));
        assert!(off.iter().any(|(k, _)| k == "HOMEBREW_NO_ASK"));
    }

    #[test]
    fn auto_confirm_answers_yes_no_prompts_only() {
        assert!(auto_confirm_prompt(
            "Do you want to proceed with the installation? [y/n]"
        ));
        assert!(auto_confirm_prompt("Proceed (Y/n)?"));
        assert!(!auto_confirm_prompt("Downloaded bottle manifests"));
        assert!(!auto_confirm_prompt("synonym"));
        assert!(!brew_env_pairs("npm", true, false)
            .iter()
            .any(|(k, _)| k == "HOMEBREW_API_DOMAIN"));
    }

    #[test]
    fn pty_deadline_idle_wins_and_slow_download_survives() {
        use std::time::Duration as D;
        // 慢下载：持续有输出（闲置远小于阈值）→ 即使逼近硬上限也不杀
        assert_eq!(pty_deadline_kind(D::from_secs(1750), D::from_secs(30), false), None);
        // 闲置达标 → 优先判闲置（报「无输出」而非笼统超时）
        assert_eq!(pty_deadline_kind(D::from_secs(60), D::from_secs(600), false), Some(PtyDeadline::Idle));
        // 硬上限：一直有输出但跑满 30 分钟
        assert_eq!(pty_deadline_kind(D::from_secs(1800), D::from_secs(5), false), Some(PtyDeadline::Hard));
        // 双达标 → 闲置优先
        assert_eq!(pty_deadline_kind(D::from_secs(1800), D::from_secs(700), false), Some(PtyDeadline::Idle));
        // 下载还在长：30 分钟不截断，放到 3 小时；下载停住照样按闲置判死
        assert_eq!(pty_deadline_kind(D::from_secs(1900), D::from_secs(5), true), None);
        assert_eq!(pty_deadline_kind(D::from_secs(3 * 3600), D::from_secs(5), true), Some(PtyDeadline::Hard));
        assert_eq!(pty_deadline_kind(D::from_secs(1900), D::from_secs(600), true), Some(PtyDeadline::Idle));
    }

    #[test]
    fn brew_incomplete_bytes_counts_only_files_written_this_run() {
        let dir = std::env::temp_dir().join(format!("ccode-brew-dl-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let since = std::time::SystemTime::now() - Duration::from_secs(1);
        std::fs::write(dir.join("abc--claude.incomplete"), vec![0u8; 3000]).unwrap();
        std::fs::write(dir.join("abc--claude"), vec![0u8; 9000]).unwrap(); // 下完的不算
        assert_eq!(brew_incomplete_bytes(&dir, since), 3000);
        // 本次开跑之前就搁着的半截文件（上次留下、没在写）不算
        assert_eq!(brew_incomplete_bytes(&dir, std::time::SystemTime::now() + Duration::from_secs(60)), 0);
        assert_eq!(brew_incomplete_bytes(&dir.join("nope"), since), 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn download_progress_line_formats_size_and_rate() {
        assert_eq!(download_progress_line(241_281_024, 146_000), "下载中：已下载 230.1 MB · 142 KB/s");
        assert_eq!(download_progress_line(10 * 1_048_576, 3 * 1_048_576), "下载中：已下载 10.0 MB · 3.0 MB/s");
    }

    #[test]
    fn method_detection_from_resolved_path() {
        assert_eq!(
            detect_method("/opt/homebrew/Caskroom/claude-code/2.1.212/claude"),
            "brew"
        );
        // brew formula 内部也带 node_modules：Cellar 规则优先，正确判为 brew
        assert_eq!(
            detect_method("/opt/homebrew/Cellar/gemini-cli/0.46.0/libexec/lib/node_modules/@google/gemini-cli/bundle/gemini.js"),
            "brew"
        );
        assert_eq!(
            detect_method("/Users/x/.local/lib/node_modules/@openai/codex/bin/codex.js"),
            "npm"
        );
        // homebrew prefix 的 npm 全局包仍是 npm
        assert_eq!(
            detect_method("/opt/homebrew/lib/node_modules/qwen-code/bin/qwen"),
            "npm"
        );
        assert_eq!(
            detect_method("/opt/homebrew/Caskroom/codex/0.1.0/codex"),
            "brew"
        );
        assert_eq!(
            detect_method("/Users/x/.local/share/uv/tools/kimi-cli/bin/kimi"),
            "uv"
        );
        assert_eq!(
            detect_method("/Users/x/.local/uv/tools/kimi/bin/kimi"),
            "uv"
        );
        assert_eq!(detect_method("/Users/x/.kimi-code/bin/kimi"), "self");
        assert_eq!(detect_method("/usr/local/bin/opencode"), "self");
        // winget portable：Links shim 与 canonicalize 后的 Packages 实体路径
        assert_eq!(
            detect_method(r"C:\Users\x\AppData\Local\Microsoft\WinGet\Links\codex.exe"),
            "winget"
        );
        assert_eq!(
            detect_method(
                r"C:\Users\x\AppData\Local\Microsoft\WinGet\Packages\OpenAI.Codex_x\codex.exe"
            ),
            "winget"
        );
        // Windows npm 全局 prefix 下的 .cmd shim（路径不含 node_modules）
        assert_eq!(
            detect_method(r"C:\Users\x\AppData\Roaming\npm\codex.cmd"),
            "npm"
        );
    }

    /// Windows 的各家安装位置：分隔符/大小写归一后识别，scoop 自管应用与官方原生安装仍算 self
    #[test]
    fn detects_windows_install_locations() {
        let cases = [
            (r"C:\Users\x\AppData\Roaming\uv\tools\kimi-cli\Scripts\kimi.exe", "uv"),
            (r"\\?\C:\Users\x\APPDATA\ROAMING\NPM\codex.cmd", "npm"),
            (r"C:\Users\x\AppData\Roaming\nvm\v22.11.0\codex.cmd", "npm"),
            (r"C:\nvm4w\nodejs\gemini.cmd", "npm"),
            (r"C:\Users\x\AppData\Local\Volta\bin\qwen.exe", "npm"),
            (r"C:\Program Files\nodejs\opencode.cmd", "npm"),
            (r"C:\Users\x\scoop\apps\nodejs-lts\current\bin\codex.cmd", "npm"),
            (r"C:\Users\x\scoop\persist\nodejs\bin\codex.cmd", "npm"),
            (r"C:\Users\x\scoop\shims\gh.exe", "self"),
            (r"C:\Users\x\.local\bin\claude.exe", "self"),
        ];
        for (path, want) in cases {
            assert_eq!(detect_method(path), want, "{path}");
        }
        // unix 上同名目录不受 Windows 规则影响
        assert_eq!(detect_method("/usr/share/nodejs/foo/bin/foo"), "self");
    }

    #[test]
    fn install_selection_follows_brew_npm_uv_script_priority() {
        let all = |_: &str| true;
        assert_eq!(pick_install("codex", &all).unwrap().method, "brew");
        let no_brew = |t: &str| t != "brew";
        assert_eq!(pick_install("codex", &no_brew).unwrap().method, "npm");
        // 只剩脚本工具时 claude 走官方脚本
        let only_script = |t: &str| matches!(t, "bash" | "curl");
        let s = pick_install("claude-code", &only_script).unwrap();
        assert_eq!(s.method, "script");
        assert_eq!(s.program, "bash");
        // 脚本也需要 bash+curl，全无 → None
        let nothing = |_: &str| false;
        assert!(pick_install("claude-code", &nothing).is_none());
        // kimi 优先级 npm > uv > script（script 是新版官方安装，uv 是旧版 kimi-cli）
        assert_eq!(pick_install("kimi", &all).unwrap().method, "npm");
        let only_uv = |t: &str| t == "uv";
        let u = pick_install("kimi", &only_uv).unwrap();
        assert_eq!(
            (u.method, u.args.join(" ")),
            ("uv", "tool install kimi-cli".to_string())
        );
        assert_eq!(pick_install("kimi", &only_script).unwrap().method, "script");
        // 未知 agent → None
        assert!(pick_install("nope", &all).is_none());
        // winget 渠道仅 Windows 出现：无 brew/npm 时 codex 回落 winget，离开 Windows 不出现
        #[cfg(windows)]
        {
            let no_brew_npm = |t: &str| !matches!(t, "brew" | "npm");
            assert_eq!(
                pick_install("codex", &no_brew_npm).unwrap().method,
                "winget"
            );
        }
        #[cfg(not(windows))]
        {
            let no_brew_npm = |t: &str| !matches!(t, "brew" | "npm");
            assert!(pick_install("codex", &no_brew_npm).is_none());
        }
        #[cfg(windows)]
        {
            // Windows 上 Cursor 走官方 PowerShell 安装器；curl|bash 脚本不得出现在 Windows 上
            let all = |_: &str| true;
            let s = pick_install("cursor", &all).expect("Windows 上 Cursor 有官方安装器");
            assert_eq!(s.program, "powershell");
            assert!(s.args.iter().any(|a| a.contains("cursor.com/install?win32=true")), "{:?}", s.args);
            let no_ps = |t: &str| t != "powershell";
            assert!(pick_install("cursor", &no_ps).is_none(), "Cursor 的 bash 脚本不认 MINGW，不得回落");
        }
        #[cfg(not(windows))]
        {
            let s = pick_install("cursor", &|_: &str| true).unwrap();
            assert_eq!(s.program, "bash");
        }
    }

    #[test]
    fn winget_show_version_parses_localized_output() {
        // 中文输出（本机实测格式）
        let zh = "已找到 Codex CLI [OpenAI.Codex]\n版本: 0.146.1\n发布者: OpenAI, Inc.\n";
        assert_eq!(winget_show_version(zh).as_deref(), Some("0.146.1"));
        // 英文输出
        let en = "Found Codex CLI [OpenAI.Codex]\nVersion: 0.146.1\nPublisher: OpenAI, Inc.\n";
        assert_eq!(winget_show_version(en).as_deref(), Some("0.146.1"));
        // 无版本标签行 → None（不拿别的数字瞎猜）
        assert_eq!(
            winget_show_version("Found Codex CLI [OpenAI.Codex]\nPublisher: OpenAI"),
            None
        );
    }

    /// show 不得带 install 专属的协议参数；源协议与禁交互保留，install/upgrade 照旧全带
    #[test]
    fn winget_show_omits_package_agreements() {
        let show = winget_show_args("OpenAI.Codex");
        assert_eq!(&show[..3], ["show", "--id", "OpenAI.Codex"]);
        assert!(!show.contains(&"--accept-package-agreements"));
        assert!(show.contains(&"--accept-source-agreements"));
        assert!(show.contains(&"--disable-interactivity"));
        assert!(winget_args("upgrade", "OpenAI.Codex")
            .iter()
            .any(|a| a == "--accept-package-agreements"));
    }

    /// winget 渠道的安装/更新/fallback 全链路（仅 Windows 有这些候选）
    #[cfg(windows)]
    #[test]
    fn winget_channels_for_codex_on_windows() {
        // 安装候选：brew > npm > winget（codex 无 uv/script）
        let specs = install_specs("codex");
        let methods: Vec<&str> = specs.iter().map(|s| s.method).collect();
        assert_eq!(methods, vec!["brew", "npm", "winget"]);
        let w = &specs[2];
        assert_eq!(w.program, "winget");
        assert_eq!(w.args[0], "install");
        assert!(w.args.join(" ").contains("--id OpenAI.Codex"));
        // winget 装的走 winget upgrade 更新
        let cmds = update_commands(
            "codex",
            "winget",
            r"C:\Users\x\AppData\Local\Microsoft\WinGet\Links\codex.exe",
        );
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].method, "winget");
        assert_eq!(cmds[0].args[0], "upgrade");
        assert!(cmds[0].args.join(" ").contains("--id OpenAI.Codex"));
        // 自装/未知渠道：fallback 链 npm → winget
        let cmds = update_commands("codex", "self", r"C:\Tools\codex.exe");
        let ms: Vec<&str> = cmds.iter().map(|c| c.method).collect();
        assert_eq!(ms, vec!["npm", "winget"]);
    }

    /// 五家有官方 winget 包的 agent（2026-08-27 实机核实 winget 仓库），包 ID 防写错
    #[cfg(windows)]
    #[test]
    fn winget_channels_registered_for_five_agents() {
        for (id, pkg) in [
            ("claude-code", "Anthropic.ClaudeCode"),
            ("codex", "OpenAI.Codex"),
            ("opencode", "SST.opencode"),
            ("kimi", "MoonshotAI.KimiCodeCLI"),
            ("grok", "xAI.GrokBuild"),
        ] {
            let specs = install_specs(id);
            let w = specs
                .iter()
                .find(|s| s.method == "winget")
                .unwrap_or_else(|| panic!("{id} 缺 winget 渠道"));
            assert!(
                w.args.join(" ").contains(&format!("--id {pkg}")),
                "{id} winget 包 ID 不符"
            );
        }
        // gemini/qwen/codebuddy/cursor/agy 无官方 winget 包，不出现废渠道
        for id in ["gemini", "qwen", "codebuddy", "cursor", "agy"] {
            assert!(
                install_specs(id).iter().all(|s| s.method != "winget"),
                "{id} 不应有 winget 渠道"
            );
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn winget_channels_absent_off_windows() {
        // 非 Windows：安装候选无 winget，fallback 链里的 winget 展开为空（无噪音报错）
        assert!(install_specs("codex").iter().all(|s| s.method != "winget"));
        let cmds = update_commands("codex", "self", "/usr/local/bin/codex");
        let ms: Vec<&str> = cmds.iter().map(|c| c.method).collect();
        assert_eq!(ms, vec!["npm"]);
    }

    #[test]
    fn strip_ansi_handles_csi_osc_and_cr() {
        // CSI 颜色
        assert_eq!(strip_ansi("\x1b[1;31mred\x1b[0m"), "red");
        // CSI 带参数的光标移动
        assert_eq!(strip_ansi("a\x1b[2Kb"), "ab");
        // OSC（BEL 结尾）
        assert_eq!(strip_ansi("\x1b]8;;http://x\x07link\x1b]8;;\x07"), "link");
        // OSC（ESC \ 结尾）
        assert_eq!(strip_ansi("\x1b]0;title\x1b\\rest"), "rest");
        // \r 行重绘：只保留最后一段
        assert_eq!(strip_ansi("progress 10%\rprogress 20%\n"), "progress 20%\n");
        // \r\n 是正常换行，不截断
        assert_eq!(strip_ansi("a\r\nb"), "a\nb");
        // 多字节字符不受剥离影响
        assert_eq!(strip_ansi("中\x1b[1m文"), "中文");
        // 末尾孤立 ESC 丢弃（半个序列无从解析，原样输出会污染文本）
        assert_eq!(strip_ansi("abc\x1b"), "abc");
        assert_eq!(strip_ansi("abc\x1b["), "abc");
        // 纯文本原样
        assert_eq!(strip_ansi("plain text\n"), "plain text\n");
        // 光标回第 1 列等价于 \r
        assert_eq!(strip_ansi("old line\x1b[1Gnew"), "new");
        assert_eq!(strip_ansi("old\x1b[Gnew"), "new");
        // 其他列的 CHA 只剥离不重绘
        assert_eq!(strip_ansi("ab\x1b[5Gc"), "abc");
    }

    /// 刚装好的 Node.js 不在 Mesa 的 PATH 上：子进程 PATH 前插程序目录，且不重复
    #[test]
    fn prepend_path_puts_tool_dir_first_once() {
        let tool = std::env::temp_dir().join("ccode-prepend-test");
        let other = std::env::temp_dir().join("ccode-other");
        let current = std::env::join_paths([other.clone()]).unwrap();
        let out = prepend_path(Some(&current), &tool);
        let parts: Vec<_> = std::env::split_paths(&out).collect();
        assert_eq!(parts, vec![tool.clone(), other.clone()]);
        // 已在 PATH 里就不重复
        assert_eq!(prepend_path(Some(&out), &tool), out);
        // 原来没有 PATH 也能用
        let only: Vec<_> = std::env::split_paths(&prepend_path(None, &tool)).collect();
        assert_eq!(only, vec![tool]);
    }

    /// 进度条跨块重绘：逐块各自展开会把每一帧都堆下来（winget 实证），
    /// 必须保留 \r 拼完再展开
    #[test]
    fn carriage_returns_collapse_across_chunks() {
        let chunks = ["  -", "\r  \\", "\r  |", "\r 1024 KB / 3.62 MB", "\r 3.62 MB / 3.62 MB\r\n", "done\n"];
        let joined: String = chunks.iter().map(|c| strip_ansi_keep_cr(c)).collect();
        assert_eq!(collapse_cr(&joined), " 3.62 MB / 3.62 MB\ndone\n");
        // \r 与 \n 被拆在两块里也算正常换行
        let split: String = ["line\r", "\nnext"].iter().map(|c| strip_ansi_keep_cr(c)).collect();
        assert_eq!(collapse_cr(&split), "line\nnext");
        // 逐块展开（旧做法）确实会堆帧——钉住这条回归的成因
        let per_chunk: String = chunks.iter().map(|c| strip_ansi(c)).collect();
        assert!(per_chunk.contains("  -"), "{per_chunk}");
    }

    /// 冒烟测试：验证 PTY 流式输出——3 行各自间隔 1s 到达，而非退出时一次性到齐。
    /// 这正是修复前管道块缓冲的症状（"运行中，等待输出…" 卡住不动）。
    #[cfg(unix)]
    #[test]
    fn pty_streaming_delivers_lines_incrementally() {
        let chunks: Arc<Mutex<Vec<(std::time::Instant, String)>>> =
            Arc::new(Mutex::new(Vec::new()));
        let c = chunks.clone();
        let (ok, _tail) = run_streaming_pty(
            "test-streaming",
            "bash",
            &[
                "-c".into(),
                "for i in 1 2 3; do echo line$i; sleep 1; done".into(),
            ],
            move |t| {
                c.lock()
                    .unwrap()
                    .push((std::time::Instant::now(), t.to_string()));
            },
        );
        assert!(ok);
        let chunks = chunks.lock().unwrap();
        let joined: String = chunks.iter().map(|(_, t)| t.as_str()).collect();
        for i in 1..=3 {
            assert!(joined.contains(&format!("line{i}")), "缺 line{i}: {joined}");
        }
        let at = |needle: &str| {
            chunks
                .iter()
                .find(|(_, t)| t.contains(needle))
                .map(|(t, _)| *t)
                .unwrap()
        };
        let gap = at("line3").duration_since(at("line1"));
        assert!(
            gap >= Duration::from_millis(1500),
            "line3 与 line1 到达间隔仅 {gap:?}，输出不是流式的"
        );
    }

    /// 交互测试：run 中途经 writers map 写入（模拟 brew [y/n] 确认），
    /// 子进程读到输入并把回显行吐出来；run 结束后 writer 已从 map 移除。
    #[cfg(unix)]
    #[test]
    fn pty_run_is_interactive_via_writers_map() {
        let chunks: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let c = chunks.clone();
        let key = "test-interactive".to_string();
        let key2 = key.clone();
        let handle = std::thread::spawn(move || {
            run_streaming_pty(
                &key2,
                "bash",
                &["-c".into(), "read x; echo got-$x".into()],
                move |t| {
                    c.lock().unwrap().push_str(t);
                },
            )
        });
        // 等 writer 就绪（最多 5s）
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if writers().lock().unwrap().contains_key(&key) {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "writer 未注册进 map");
            std::thread::sleep(Duration::from_millis(50));
        }
        {
            let map = writers().lock().unwrap();
            let w = map.get(&key).unwrap();
            let mut g = w.lock().unwrap();
            g.write_all(b"hello\n").unwrap();
            g.flush().unwrap();
        }
        let (ok, _tail) = handle.join().unwrap();
        assert!(ok);
        let out = chunks.lock().unwrap().clone();
        assert!(out.contains("got-hello"), "子进程未读到输入，输出: {out}");
        assert!(
            !writers().lock().unwrap().contains_key(&key),
            "run 结束后 writer 应从 map 移除"
        );
    }

    /// 并发互斥：同 key 的第二个 run 入口即拒绝；第一个 run 结束后 key 释放可再跑
    #[cfg(unix)]
    #[test]
    fn concurrent_run_with_same_key_is_rejected() {
        let chunks: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let c = chunks.clone();
        let key = "test-concurrency".to_string();
        let key2 = key.clone();
        let handle = std::thread::spawn(move || {
            run_streaming_pty(
                &key2,
                "bash",
                &["-c".into(), "read x; echo done-$x".into()],
                move |t| {
                    c.lock().unwrap().push_str(t);
                },
            )
        });
        // 等第一个 run 跑起来（writer 注册说明已抢占 key；最多 5s 防挂死兜底）
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if writers().lock().unwrap().contains_key(&key) {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "第一个 run 未启动");
            std::thread::sleep(Duration::from_millis(50));
        }
        // 同 key 并发：立即拒绝
        let (ok, msg) = run_streaming_pty(
            &key,
            "bash",
            &["-c".into(), "echo should-not-run".into()],
            |_| {},
        );
        assert!(!ok);
        assert!(msg.contains("正在运行"), "应提示已有运行中的任务: {msg}");
        // 放行第一个 run
        {
            let map = writers().lock().unwrap();
            let w = map.get(&key).unwrap();
            let mut g = w.lock().unwrap();
            g.write_all(b"go\n").unwrap();
            g.flush().unwrap();
        }
        let (ok1, _) = handle.join().unwrap();
        assert!(ok1);
        // 第一个 run 结束后 key 已释放：同 key 可再次运行
        let (ok2, _) = run_streaming_pty(&key, "bash", &["-c".into(), "true".into()], |_| {});
        assert!(ok2);
    }

    #[test]
    fn strip_ansi_preserves_utf8_boundaries_after_bare_esc() {
        assert_eq!(strip_ansi("\x1b中文进度"), "中文进度");
        assert_eq!(strip_ansi("\x1b(B更新成功"), "更新成功");
    }
}
