//! 「同步到它自己的全局指令」：把 Mesa 里的共用指令 + 这家专属内容，写成各家 CLI 自己的全局指令文件里
//! **带标记的一段**（`~/.codex/AGENTS.md`、`~/.claude/CLAUDE.md`……），让客户端和外部终端里的对话也用得上。
//! - 默认关，只有用户在「Agent 指令」页打开开关才写（`safety.md`「CLI 目录只读」白名单 1b）；
//! - 只动标记之间的内容，标记外一字不改；写前备份到 `backups/<agent>-instructions/`，与「设为全局」的还原链分开；
//!   关掉时把这段撤走，文件恢复成写入前的样子；
//! - 标记之间被别处改过（和上次写进去的不一样）绝不覆盖，等用户选留哪份；标记不完整一律不动；
//! - Mesa 自己要不要再附带，由 `covers` **读盘核对**：这条连接实际会读的那份文件里确实是当前内容才不带。

use super::{
    default_store_path, read_store, read_store_in, save_agent_in, validate_agent_id, write_store_in,
    AgentInstructionRecordDto, AgentInstructionStoreDto, EffectiveAgentInstructionDto,
    InstructionDeliveryMode, KNOWN_INSTRUCTION_AGENTS,
};
use crate::global_config::{cli_dir, display_path, relocation_env, transact, TxAction, GLOBAL_CONFIG_MUTEX};
use crate::profiles::Profile;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// 正文里不许出现的标记关键字：出现了就分不清哪段是 Mesa 写的
const MARK_KEY: &str = "mesa:instructions:";
const MARK_START_PREFIX: &str = "<!-- mesa:instructions:start";
const MARK_START: &str =
    "<!-- mesa:instructions:start 这一段由 Mesa 同步，请在 Mesa 的「Agent 指令」里改 -->";
const MARK_END: &str = "<!-- mesa:instructions:end -->";
/// 全局指令文件正常只有几 KB；超过这个大小多半放错了东西，不读不写
const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// Antigravity 单个规则文件上限（官方文档：超出部分截断）
const AGY_RULE_FILE_LIMIT: usize = 24_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InstructionSyncState {
    /// 这家没有可写的全局指令文件
    Unsupported,
    Off,
    Synced,
    /// 开着，但文件里还不是当前内容（上次没写成）
    Pending,
    /// 文件里 Mesa 那段被别处改过
    Edited,
    /// 文件里 Mesa 那段被整段删掉了
    Removed,
    /// 标记不完整、不是文本、读不出来：不敢动
    Broken,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstructionSyncStatusDto {
    pub agent: String,
    pub state: InstructionSyncState,
    /// 文件的显示路径（`~/.codex/AGENTS.md`）；不支持时为空
    pub path: Option<String>,
    pub file_exists: bool,
    /// 用户自己写在这份文件里的内容（Mesa 那段之外，已脱敏，仅展示）
    pub own_text: String,
    /// 文件里 Mesa 那段现在的内容（已脱敏，仅展示）
    pub block_text: Option<String>,
    /// 不支持的原因，或上次没写成的原因
    pub message: Option<String>,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SyncKeep {
    Mesa,
    File,
}

/// 同步没做成：要用户选留哪份，或者真的失败了
#[derive(Debug)]
enum SyncIssue {
    NeedsChoice,
    Failed(String),
}

impl From<String> for SyncIssue {
    fn from(e: String) -> Self {
        Self::Failed(e)
    }
}

/// 读写落点。单测与干跑传临时目录，绝不碰本机真实文件。
pub(crate) struct SyncCtx {
    home: PathBuf,
    backups: PathBuf,
    kimi_legacy: bool,
    isolated: Box<dyn Fn(&str) -> Vec<PathBuf> + Send>,
}

impl SyncCtx {
    pub(crate) fn live() -> Result<Self, String> {
        Ok(Self {
            home: crate::dirs::home_dir().ok_or("无法确定用户主目录")?,
            backups: crate::storage::config_root()
                .ok_or("无法确定配置目录")?
                .join("backups"),
            kimi_legacy: crate::agents::kimi_variant() == Some("legacy"),
            isolated: Box::new(|agent| {
                crate::official_accounts::all_isolated_roots(agent)
                    .into_iter()
                    .map(|(_, root)| root)
                    .collect()
            }),
        })
    }
}

// ===== 各家的全局指令文件 =====

/// 用户级配置目录下的全局指令文件名（2026-12-23 假网关逐家实测确实随请求发出；Antigravity 按官方文档，
/// 它的在 `~/.gemini/config/` 下，见 `main_file`）
fn file_name(agent: &str) -> Option<&'static str> {
    Some(match agent {
        "claude-code" => "CLAUDE.md",
        "codex" | "opencode" | "kimi" | "grok" | "agy" => "AGENTS.md",
        "gemini" => "GEMINI.md",
        "qwen" => "QWEN.md",
        "codebuddy" => "CODEBUDDY.md",
        _ => return None,
    })
}

fn main_file(ctx: &SyncCtx, agent: &str) -> Result<PathBuf, String> {
    if agent == "cursor" {
        return Err("Cursor 的全局规则只能在它自己的设置里改，没有可以写入的文件".into());
    }
    if agent == "kimi" && ctx.kimi_legacy {
        return Err("旧版 Kimi CLI 不读全局指令文件，升级到新版 Kimi Code 后可用".into());
    }
    let name = file_name(agent).ok_or_else(|| format!("未知的 Agent 标识：{agent}"))?;
    Ok(if agent == "agy" {
        ctx.home.join(".gemini").join("config").join(name)
    } else {
        cli_dir(&ctx.home, agent).join(name)
    })
}

/// 隔离目录多账号：各账号目录里的那份（mac / Linux 是链接，Windows 可能是拷贝）
fn isolated_file(agent: &str, root: &Path) -> Option<PathBuf> {
    let name = file_name(agent)?;
    Some(if agent == "gemini" {
        root.join(".gemini").join(name)
    } else {
        root.join(name)
    })
}

/// 这条连接起的 CLI 实际会读的全局指令文件
fn file_for_profile(ctx: &SyncCtx, agent: &str, profile: Option<&Profile>) -> Option<PathBuf> {
    let main = main_file(ctx, agent).ok()?;
    let Some(profile) = profile else {
        return Some(main);
    };
    if let Some(root) = profile.official_isolated_dir() {
        return isolated_file(agent, &root);
    }
    if agent == "agy" {
        return Some(main);
    }
    // 连接自带的环境变量可能把配置目录搬走
    let env = |var: &str| {
        profile
            .extra_env
            .get(var)
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| relocation_env(var))
    };
    crate::agent_specs::agent_config_root_with(agent, &ctx.home, &env)
        .and_then(|dir| Some(dir.join(file_name(agent)?)))
}

// ===== 文件读写 =====

struct Loaded {
    /// 解开链接后的真实路径（dotfiles 用户常把它链到仓库里，直接替换会把链接冲掉）
    real: PathBuf,
    raw: Option<Vec<u8>>,
    text: String,
}

fn load(path: &Path) -> Result<Loaded, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Loaded { real: path.to_path_buf(), raw: None, text: String::new() })
        }
        Err(e) => return Err(format!("读取 {} 失败：{e}", path.display())),
    };
    let real = if meta.file_type().is_symlink() {
        fs::canonicalize(path).map_err(|_| format!("{} 是一个失效的链接", path.display()))?
    } else {
        path.to_path_buf()
    };
    let size = fs::metadata(&real).map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
    if !size.is_file() {
        return Err(format!("{} 不是文件", path.display()));
    }
    if size.len() > MAX_FILE_BYTES {
        return Err(format!("{} 超过 1 MB，Mesa 不改它", path.display()));
    }
    let raw = fs::read(&real).map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
    let text = String::from_utf8(raw.clone())
        .map_err(|_| format!("{} 不是 UTF-8 文本，Mesa 不改它", path.display()))?;
    Ok(Loaded { real, raw: Some(raw), text })
}

/// 写入（`None` = 删除文件）：与设为全局同一把锁、同一套事务（写前备份、原子替换、失败回滚），备份目录分开
fn store_file(
    ctx: &SyncCtx,
    backup_dir: &str,
    loaded: &Loaded,
    content: Option<String>,
) -> Result<(), String> {
    let _guard = GLOBAL_CONFIG_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let _file_guard = crate::storage::config_lock("global-config")?;
    let disk = match fs::read(&loaded.real) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("读取 {} 失败：{e}", loaded.real.display())),
    };
    if disk != loaded.raw {
        return Err(format!("{} 刚被别的程序改过，请再试一次", loaded.real.display()));
    }
    // 事务按 0600 落盘；原来的权限写完补回去
    #[cfg(unix)]
    let mode = fs::metadata(&loaded.real).ok().map(|m| m.permissions());
    let deleting = content.is_none();
    let action = TxAction {
        tag: loaded
            .real
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "instructions".into()),
        path: loaded.real.clone(),
        content: content.map(String::into_bytes),
    };
    transact(&ctx.backups.join(backup_dir), &ctx.home, &[action], "apply")?;
    #[cfg(unix)]
    if let (Some(mode), false) = (mode, deleting) {
        let _ = fs::set_permissions(&loaded.real, mode);
    }
    #[cfg(not(unix))]
    let _ = deleting;
    Ok(())
}

// ===== 标记段的增、改、撤（纯文本） =====

struct Parts<'a> {
    before: &'a str,
    block: Option<String>,
    after: &'a str,
}

fn lf(text: &str) -> String {
    text.replace("\r\n", "\n").trim_matches('\n').to_string()
}

fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

fn split(text: &str) -> Result<Parts<'_>, String> {
    const BROKEN: &str =
        "文件里 Mesa 那段的开头或结尾标记不完整，Mesa 不敢自动改。请打开文件，把带 mesa:instructions 的两行连同中间内容删掉";
    if !text.contains(MARK_KEY) {
        return Ok(Parts { before: text, block: None, after: "" });
    }
    let mut start = None;
    let mut end = None;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let t = strip_bom(line).trim();
        if t.starts_with(MARK_START_PREFIX) && t.ends_with("-->") {
            // 段落在 BOM 之后开始，BOM 留在段外
            let at = offset + (line.len() - strip_bom(line).len());
            start = Some((at, offset + line.len()));
        } else if t == MARK_END {
            end = Some((offset, offset + line.len()));
        }
        offset += line.len();
    }
    match (start, end) {
        (Some((from, body_from)), Some((body_to, to)))
            if body_from <= body_to && text.matches(MARK_KEY).count() == 2 =>
        {
            Ok(Parts {
                before: &text[..from],
                block: Some(lf(&text[body_from..body_to])),
                after: &text[to..],
            })
        }
        _ => Err(BROKEN.into()),
    }
}

fn eol_of(text: &str) -> &'static str {
    if text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

/// 写入或替换 Mesa 那段；首次写入接在文件末尾，前面固定加两个换行（撤走时照样去掉，才能逐字节还原）
fn with_block(text: &str, body: &str) -> Result<String, String> {
    let parts = split(text)?;
    let eol = eol_of(text);
    let block = format!(
        "{MARK_START}{eol}{}{eol}{MARK_END}{eol}",
        lf(body).replace('\n', eol)
    );
    Ok(if parts.block.is_some() {
        format!("{}{block}{}", parts.before, parts.after)
    } else if strip_bom(text).is_empty() {
        format!("{text}{block}")
    } else {
        format!("{text}{eol}{eol}{block}")
    })
}

fn without_block(text: &str) -> Result<String, String> {
    let parts = split(text)?;
    if parts.block.is_none() {
        return Ok(text.to_string());
    }
    let eol = eol_of(text);
    let before = parts
        .before
        .strip_suffix(&format!("{eol}{eol}"))
        .unwrap_or(parts.before);
    let glued = !parts.after.is_empty() && !strip_bom(before).is_empty() && !before.ends_with('\n');
    Ok(format!("{before}{}{}", if glued { eol } else { "" }, parts.after))
}

fn same(a: &str, b: &str) -> bool {
    lf(a).trim() == lf(b).trim()
}

// ===== 同步 =====

/// 该写进文件的内容：共用指令（这家带上时）+ 这家专属
fn desired_text(store: &AgentInstructionStoreDto, agent: &str) -> Result<String, String> {
    let rec = store
        .agents
        .get(agent)
        .cloned()
        .unwrap_or_else(|| AgentInstructionRecordDto::empty_for(agent));
    let personal = if rec.inherit_personal { store.personal_default.trim() } else { "" };
    let text = [personal, rec.body.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    if text.contains(MARK_KEY) {
        return Err(format!("指令里不能出现「{MARK_KEY}」，这是 Mesa 用来认自己那段的标记"));
    }
    Ok(text)
}

fn rec_mut<'a>(store: &'a mut AgentInstructionStoreDto, agent: &str) -> &'a mut AgentInstructionRecordDto {
    store
        .agents
        .entry(agent.to_string())
        .or_insert_with(|| AgentInstructionRecordDto::empty_for(agent))
}

/// 把当前内容写进这家的文件并记下写了什么。`force` = 用户选了「用 Mesa 的」
fn push(
    ctx: &SyncCtx,
    store: &mut AgentInstructionStoreDto,
    agent: &str,
    force: bool,
) -> Result<(), SyncIssue> {
    let desired = desired_text(store, agent)?;
    let loaded = load(&main_file(ctx, agent)?)?;
    let parts = split(&loaded.text)?;
    let last = rec_mut(store, agent).synced_block.clone();
    let mut created = rec_mut(store, agent).sync_created_file;
    match &parts.block {
        Some(b) if !desired.is_empty() && same(b, &desired) => {}
        Some(b) if !force && !last.as_deref().is_some_and(|l| same(b, l)) => {
            return Err(SyncIssue::NeedsChoice)
        }
        None if desired.is_empty() => {}
        None if !force && last.is_some() => return Err(SyncIssue::NeedsChoice),
        _ if desired.is_empty() => created = take_out(ctx, agent, &loaded, created)?,
        _ => {
            store_file(ctx, &backup_name(agent), &loaded, Some(with_block(&loaded.text, &desired)?))?;
            created |= loaded.raw.is_none();
        }
    }
    let now = (!desired.is_empty()).then(|| desired.clone());
    update_copies(ctx, agent, last.as_deref(), now.as_deref(), force);
    let rec = rec_mut(store, agent);
    rec.synced_block = now;
    rec.sync_created_file = created;
    Ok(())
}

fn backup_name(agent: &str) -> String {
    format!("{agent}-instructions")
}

/// 撤走 Mesa 那段；文件是 Mesa 建的且没剩别的内容就删掉（空文件会挡住 OpenCode 回落读 Claude 的那份）。
/// 返回「文件仍是 Mesa 建的空壳」标记的新值
fn take_out(ctx: &SyncCtx, agent: &str, loaded: &Loaded, created: bool) -> Result<bool, String> {
    let rest = without_block(&loaded.text)?;
    let drop_file = created && strip_bom(&rest).trim().is_empty();
    store_file(ctx, &backup_name(agent), loaded, (!drop_file).then_some(rest))?;
    Ok(false)
}

/// 隔离账号目录里的拷贝（Windows 上建不了链接时）跟着更新，不然那几个账号一直读旧内容。
/// 只动里面仍是 Mesa 写的那段；没有这段的不加（`covers` 认不到就照旧由 Mesa 附带）
fn update_copies(ctx: &SyncCtx, agent: &str, last: Option<&str>, now: Option<&str>, force: bool) {
    for root in (ctx.isolated)(agent) {
        let Some(path) = isolated_file(agent, &root) else { continue };
        let result = (|| -> Result<(), String> {
            let loaded = load(&path)?;
            let Some(block) = split(&loaded.text)?.block else { return Ok(()) };
            if now.is_some_and(|n| same(&block, n)) {
                return Ok(());
            }
            if !force && !last.is_some_and(|l| same(&block, l)) {
                return Ok(());
            }
            let next = match now {
                Some(n) => Some(with_block(&loaded.text, n)?),
                None => Some(without_block(&loaded.text)?).filter(|t| !strip_bom(t).trim().is_empty()),
            };
            store_file(ctx, &format!("{}/accounts", backup_name(agent)), &loaded, next)
        })();
        if let Err(e) = result {
            eprintln!("[agent-instructions] 更新 {agent} 隔离账号里的全局指令失败：{e}");
        }
    }
}

fn enabled(store: &AgentInstructionStoreDto, agent: &str) -> bool {
    store.agents.get(agent).is_some_and(|r| r.sync_global)
}

/// 指令保存之后调用：开着同步的重新写一遍。写不成只记原因，不让保存失败
pub(crate) fn resync_in(ctx: &SyncCtx, root: &Path, only: Option<&str>) -> Result<(), String> {
    let mut store = read_store_in(root)?;
    let before = store.clone();
    for agent in KNOWN_INSTRUCTION_AGENTS {
        if only.is_some_and(|o| o.trim() != agent) || !enabled(&store, agent) {
            continue;
        }
        let error = match push(ctx, &mut store, agent, false) {
            Err(SyncIssue::Failed(e)) => Some(e),
            Ok(()) | Err(SyncIssue::NeedsChoice) => None,
        };
        rec_mut(&mut store, agent).sync_error = error;
    }
    if store != before {
        write_store_in(root, &store)?;
    }
    Ok(())
}

pub(crate) fn resync_live(root: &Path, only: Option<&str>) {
    if let Err(e) = SyncCtx::live().and_then(|ctx| resync_in(&ctx, root, only)) {
        eprintln!("[agent-instructions] 同步全局指令失败：{e}");
    }
}

fn clear_sync(rec: &mut AgentInstructionRecordDto) {
    rec.sync_global = false;
    rec.synced_block = None;
    rec.sync_created_file = false;
    rec.sync_error = None;
}

pub(crate) fn set_sync_in(
    ctx: &SyncCtx,
    root: &Path,
    agent: &str,
    on: bool,
) -> Result<AgentInstructionRecordDto, String> {
    let agent = validate_agent_id(agent)?;
    let mut store = read_store_in(root)?;
    if on {
        if rec_mut(&mut store, &agent).require_system_level {
            return Err("「只按系统级发送」开着，和同步不能一起用，请先关掉它".into());
        }
        main_file(ctx, &agent)?;
        rec_mut(&mut store, &agent).sync_global = true;
        match push(ctx, &mut store, &agent, false) {
            Ok(()) | Err(SyncIssue::NeedsChoice) => rec_mut(&mut store, &agent).sync_error = None,
            Err(SyncIssue::Failed(e)) => return Err(e),
        }
    } else if enabled(&store, &agent) {
        let rec = rec_mut(&mut store, &agent);
        let (last, created) = (rec.synced_block.clone(), rec.sync_created_file);
        // 没写成过就没有东西要撤，文件里就算有一段也不是这次写的
        if let Some(last) = last {
            let loaded = load(&main_file(ctx, &agent)?)?;
            if let Some(block) = split(&loaded.text)?.block {
                if !same(&block, &last) {
                    return Err("文件里 Mesa 那段在别处改过，请先选留哪份，再关掉同步".into());
                }
                take_out(ctx, &agent, &loaded, created)?;
            }
            update_copies(ctx, &agent, Some(&last), None, false);
        }
        clear_sync(rec_mut(&mut store, &agent));
    }
    write_store_in(root, &store)?;
    Ok(rec_mut(&mut store, &agent).clone())
}

/// 文件里那段被改过时，按用户选的来：`Mesa` = 写回 Mesa 的；`File` = 把文件里的收进 Mesa（整段删掉的就关掉同步）
pub(crate) fn resolve_in(
    ctx: &SyncCtx,
    root: &Path,
    agent: &str,
    keep: SyncKeep,
) -> Result<AgentInstructionRecordDto, String> {
    let agent = validate_agent_id(agent)?;
    let mut store = read_store_in(root)?;
    if !enabled(&store, &agent) {
        return Err("这家没有打开同步".into());
    }
    if keep == SyncKeep::File {
        let block = split(&load(&main_file(ctx, &agent)?)?.text)?.block;
        let Some(text) = block else {
            clear_sync(rec_mut(&mut store, &agent));
            write_store_in(root, &store)?;
            return Ok(rec_mut(&mut store, &agent).clone());
        };
        // 开头还是共用指令的，继续带上共用、只收后面那截；不然整段算这家专属，不再带共用
        let personal = store.personal_default.trim().to_string();
        let rec = rec_mut(&mut store, &agent);
        let rest = (rec.inherit_personal && !personal.is_empty())
            .then(|| text.trim().strip_prefix(personal.as_str()))
            .flatten()
            .filter(|r| r.is_empty() || r.starts_with("\n\n"))
            .map(|r| r.trim().to_string());
        let inherit = rest.is_some() || (rec.inherit_personal && personal.is_empty());
        let body = rest.unwrap_or_else(|| text.clone());
        save_agent_in(root, &agent, &body, inherit, false, Some("从全局指令文件收回"))?;
        store = read_store_in(root)?;
        rec_mut(&mut store, &agent).synced_block = Some(text);
    }
    match push(ctx, &mut store, &agent, keep == SyncKeep::Mesa) {
        Ok(()) => {}
        Err(SyncIssue::NeedsChoice) => return Err("文件刚又被改过，请再选一次".into()),
        Err(SyncIssue::Failed(e)) => return Err(e),
    }
    rec_mut(&mut store, &agent).sync_error = None;
    write_store_in(root, &store)?;
    Ok(rec_mut(&mut store, &agent).clone())
}

// ===== 状态与「要不要再附带」 =====

/// Codex 同目录有 `AGENTS.override.md` 时只读它，不读 `AGENTS.md`
fn overridden(agent: &str, path: &Path) -> bool {
    agent == "codex"
        && fs::read_to_string(path.with_file_name("AGENTS.override.md"))
            .is_ok_and(|t| !t.trim().is_empty())
}

pub(crate) fn status_in(
    ctx: &SyncCtx,
    store: &AgentInstructionStoreDto,
    agent: &str,
) -> InstructionSyncStatusDto {
    let mut dto = InstructionSyncStatusDto {
        agent: agent.to_string(),
        state: InstructionSyncState::Off,
        path: None,
        file_exists: false,
        own_text: String::new(),
        block_text: None,
        message: None,
        notes: Vec::new(),
    };
    let path = match main_file(ctx, agent) {
        Ok(p) => p,
        Err(reason) => {
            dto.state = InstructionSyncState::Unsupported;
            dto.message = Some(reason);
            return dto;
        }
    };
    dto.path = Some(display_path(&ctx.home, &path));
    let on = enabled(store, agent);
    let rec = store.agents.get(agent);
    let read = load(&path).and_then(|loaded| {
        dto.file_exists = loaded.raw.is_some();
        let parts = split(&loaded.text)?;
        let own = [strip_bom(parts.before).trim(), parts.after.trim()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        Ok((own, parts.block, loaded.text.len()))
    });
    let (own, block, size) = match read {
        Ok(v) => v,
        Err(e) => {
            dto.state = if on { InstructionSyncState::Broken } else { InstructionSyncState::Off };
            dto.message = Some(e);
            return dto;
        }
    };
    if on {
        let last = rec.and_then(|r| r.synced_block.as_deref());
        dto.message = rec.and_then(|r| r.sync_error.clone());
        dto.state = match (desired_text(store, agent), &block) {
            (Ok(want), Some(b)) if !want.is_empty() && same(b, &want) => InstructionSyncState::Synced,
            (Ok(want), None) if want.is_empty() => InstructionSyncState::Synced,
            (_, Some(b)) if last.is_some_and(|l| same(b, l)) => InstructionSyncState::Pending,
            (_, Some(_)) => InstructionSyncState::Edited,
            (_, None) if last.is_some() => InstructionSyncState::Removed,
            (_, None) => InstructionSyncState::Pending,
        };
        if dto.state == InstructionSyncState::Synced {
            dto.message = None;
        }
    }
    dto.notes = notes_for(ctx, store, agent, &path, dto.file_exists, size);
    dto.own_text = crate::sessions::redact_sensitive_text(&own);
    dto.block_text = block.map(|b| crate::sessions::redact_sensitive_text(&b));
    dto
}

fn notes_for(
    ctx: &SyncCtx,
    store: &AgentInstructionStoreDto,
    agent: &str,
    path: &Path,
    exists: bool,
    size: usize,
) -> Vec<String> {
    let mut notes = Vec::new();
    if overridden(agent, path) {
        notes.push("同目录有 AGENTS.override.md，Codex 只读那一份，同步进来的内容在 Codex App 里不会生效".into());
    }
    if agent == "opencode"
        && !exists
        && main_file(ctx, "claude-code").is_ok_and(|p| p.is_file())
    {
        notes.push("OpenCode 现在借用 Claude Code 的全局指令；打开同步会给它建一份自己的，之后就不再读 Claude Code 那份".into());
    }
    let borrowed = match agent {
        "agy" => Some(("gemini", "Antigravity 也会读 Gemini CLI 的全局指令，两家都开同步时共用指令会读到两遍")),
        "grok" => Some(("claude-code", "Grok 也会读 Claude Code 的全局指令，两家都开同步时共用指令会读到两遍")),
        _ => None,
    };
    if let Some((other, note)) = borrowed {
        if enabled(store, other) {
            notes.push(note.into());
        }
    }
    if agent == "agy" && size > AGY_RULE_FILE_LIMIT {
        notes.push("这份文件超过 24 KB，Antigravity 会截断后面的内容".into());
    }
    notes
}

/// 这条连接起的 CLI 会从自己的全局指令文件里读到当前内容，Mesa 不必再附带。读盘核对，拿不准一律算没有
pub(crate) fn covers_in(
    ctx: &SyncCtx,
    store: &AgentInstructionStoreDto,
    agent: &str,
    profile: Option<&Profile>,
) -> bool {
    if !enabled(store, agent) {
        return false;
    }
    let Ok(want) = desired_text(store, agent) else { return false };
    let Some(path) = file_for_profile(ctx, agent, profile) else { return false };
    if want.is_empty() || overridden(agent, &path) {
        return false;
    }
    load(&path)
        .and_then(|loaded| Ok(split(&loaded.text)?.block))
        .is_ok_and(|block| block.is_some_and(|b| same(&b, &want)))
}

pub(crate) fn covers_live(
    store: &AgentInstructionStoreDto,
    agent: &str,
    profile_id: Option<&str>,
) -> bool {
    if !enabled(store, agent) {
        return false;
    }
    let profile = match profile_id.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        // 查不到这条连接就不知道它的配置目录，照旧附带
        Some(id) => match crate::profiles::ProfileStore::new().and_then(|s| s.get(id)) {
            Ok(p) => Some(p),
            Err(_) => return false,
        },
    };
    SyncCtx::live().is_ok_and(|ctx| covers_in(&ctx, store, agent, profile.as_ref()))
}

/// 已同步的不再附带：只剩这条连接单独追加的内容（前端 `buildLocalInstructionPreview` 的 `syncedGlobally` 同口径）
pub(crate) fn settle(eff: &mut EffectiveAgentInstructionDto) {
    if eff.personal_segment.is_none() && eff.agent_segment.is_none() {
        return;
    }
    eff.combined_text = eff.connection_segment.clone().unwrap_or_default();
    if eff.combined_text.is_empty() && eff.delivery.mode != InstructionDeliveryMode::Unverified {
        eff.delivery.mode = InstructionDeliveryMode::CliManaged;
        eff.delivery.mode_label = InstructionDeliveryMode::CliManaged.label().to_string();
        eff.delivery.mesa_sent_layer = "已同步到这家自己的全局指令，Mesa 不再重复附带".into();
        eff.delivery.wire_accepted_as = "由 CLI 自行读取全局指令文件".into();
    }
}

// ===== Tauri 命令 =====

fn store_root() -> Result<PathBuf, String> {
    Ok(default_store_path()?.parent().ok_or("无效配置目录")?.to_path_buf())
}

#[tauri::command]
pub async fn get_instruction_sync_status() -> Result<Vec<InstructionSyncStatusDto>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let ctx = SyncCtx::live()?;
        let store = read_store()?;
        Ok(KNOWN_INSTRUCTION_AGENTS
            .iter()
            .map(|agent| status_in(&ctx, &store, agent))
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_instruction_sync(
    agent: String,
    enabled: bool,
) -> Result<AgentInstructionRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::storage::config_lock("agent-instructions")?;
        set_sync_in(&SyncCtx::live()?, &store_root()?, &agent, enabled)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn resolve_instruction_sync(
    agent: String,
    keep: SyncKeep,
) -> Result<AgentInstructionRecordDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::storage::config_lock("agent-instructions")?;
        resolve_in(&SyncCtx::live()?, &store_root()?, &agent, keep)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 首句附带前问一声：这条连接的 CLI 是不是已经能从自己的全局指令里读到
#[tauri::command]
pub async fn instruction_sync_covers(
    agent: String,
    profile_id: Option<String>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(covers_live(&read_store()?, &agent, profile_id.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "global_sync_tests.rs"]
mod tests;
