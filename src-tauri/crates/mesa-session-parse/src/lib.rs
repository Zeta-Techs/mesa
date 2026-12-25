//! Mesa 会话解析与跨平台基础子包（零 Tauri 依赖，可独立增量编译与单测）。
//!
//! 包含：
//! - 跨平台基础层：[`dirs`]（沙盒感知家目录）、[`paths`]（Windows verbatim 路径方言归一与文件名校验）、[`util`]（时间/SHA-256/UTF-8 安全截断）；
//! - 会话共享数据模型（[`SessionMetaDto`]、[`ChatMessageDto`]、[`BlockDto`] 等）与窗口化 JSONL / `.jsonl.zst` 流式读取、标题清洗、密钥前缀打码；
//! - 纯逻辑 CLI 会话解析器：[`codebuddy`]、[`cursor`]、[`grok`]。

pub mod codebuddy;
pub mod cursor;
pub mod dirs;
pub mod grok;
pub mod paths;
pub mod util;

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use util::iso_from_unix;

/// 接力抬头（聊天里每段接手对话的第一句、换回时那一句的开头；前端 `chat-relay.ts` 同口径）。
pub const RELAY_HEAD: &str = "〔Mesa 接力";
/// 科研主对话随用户下一句附带的状态增量抬头（后端 `main_chat_receipts.rs` 与前端 `main-chat-followup.ts` 同口径）。
pub const MESA_STATE_HEAD: &str = "〔Mesa 状态〕";

pub const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];

// ===== 会话共享 DTO =====

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageDto {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetaDto {
    pub agent: String,
    pub session_id: String,
    pub project_path: String,
    #[serde(default)]
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub file_path: String,
    pub token_usage: Option<TokenUsageDto>,
    pub cli_version: Option<String>,
    pub pinned: bool,
    pub archived: bool,
    pub custom_title: Option<String>,
    pub tags: Vec<String>,
    pub alive: bool,
    pub chain_count: usize,
    pub workspace: Option<String>,
    #[serde(default)]
    pub step_name: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub live: bool,
    #[serde(default = "default_session_source")]
    pub source: String,
    #[serde(default)]
    pub internal: bool,
    #[serde(default)]
    pub handoff_from_agent: Option<String>,
    #[serde(default)]
    pub handoff_from_session: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub task_name: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub forked_from: Option<String>,
    #[serde(default)]
    pub reader: bool,
    #[serde(default)]
    pub reader_pdf: Option<String>,
    #[serde(flatten, default)]
    pub step_meta: SessionStepMeta,
    #[serde(flatten, default)]
    pub relay: SessionRelayMeta,
    #[serde(default)]
    pub title_by_user: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRelayMeta {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub relay_agents: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub relay_segments: Vec<RelaySegmentRef>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelaySegmentRef {
    pub agent: String,
    pub session_id: String,
    pub title: Option<String>,
    pub file_path: String,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionStepMeta {
    #[serde(default)]
    pub step_index: Option<u32>,
    #[serde(default)]
    pub step_role: Option<String>,
    #[serde(default)]
    pub round_kind: Option<String>,
    #[serde(default)]
    pub lane_no: Option<u32>,
    #[serde(default)]
    pub lane_done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockDto {
    pub kind: String,
    pub text: String,
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    /// 工具结果是「已放到后台」时，记录里写着的结局：running（还没有结束的记录）/ completed / failed / stopped。
    /// 会话记录不写这个的家没有
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_status: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageDto {
    pub role: String,
    pub blocks: Vec<BlockDto>,
    pub timestamp: Option<String>,
    pub usage: Option<TokenUsageDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// 本条回复实际使用的模型名（来自会话记录；过滤 `<synthetic>` / 内部占位枚举等）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationPageDto {
    pub messages: Vec<ChatMessageDto>,
    pub cursor: Option<u64>,
}

// ===== 通用小工具 =====

pub fn default_session_source() -> String {
    "cli".into()
}

pub fn get_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

pub fn text_block(text: String) -> BlockDto {
    BlockDto {
        kind: "text".into(),
        text,
        tool_name: None,
        is_error: false,
        call_id: None,
        task_status: None,
    }
}

/// 思考块。空白的不要（有的家只留加密内容，正文是空的）
pub fn thinking_block(text: &str) -> Option<BlockDto> {
    let text = text.trim();
    (!text.is_empty()).then(|| BlockDto {
        kind: "thinking".into(),
        text: text.into(),
        tool_name: None,
        is_error: false,
        call_id: None,
        task_status: None,
    })
}

/// 规范化会话记录里的模型名：去空白与 `mesa/` 前缀，剔除 `<synthetic>`、空值、`None`、
/// 内部枚举占位（`MODEL_*`）及 Mesa 合成的 Kimi 占位别名。
pub fn clean_model_name(raw: Option<&str>) -> Option<String> {
    let raw = raw?.trim();
    let trimmed = raw.strip_prefix("mesa/").unwrap_or(raw).trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("none")
        || trimmed == "<synthetic>"
        || trimmed == "__kimi_env_model__"
        || (trimmed.starts_with("MODEL_")
            && trimmed
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_'))
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn push_tool_result(msgs: &mut Vec<ChatMessageDto>, blocks: Vec<BlockDto>, ts: Option<String>) {
    if let Some(last) = msgs.last_mut() {
        if last.role == "assistant" {
            last.blocks.extend(blocks);
            return;
        }
    }
    msgs.push(ChatMessageDto {
        role: "user".into(),
        blocks,
        timestamp: ts,
        usage: None,
        id: None,
        cwd: None,
        model: None,
    });
}

pub fn stringify_payload(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

pub fn to_lines(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect()
}

pub fn ends_with_question(text: &str) -> bool {
    let t = text.trim_end();
    t.ends_with('?') || t.ends_with('？')
}

pub fn read_json_file(path: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

// ===== 标签剥离、标题提取与密钥打码 =====

pub fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    (0..=h.len() - n.len()).find(|&i| {
        h[i..i + n.len()]
            .iter()
            .zip(n.iter())
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
    })
}

pub fn rewrite_tagged_block(text: &str, open: &str, close: &str, keep_inner: bool) -> String {
    let mut s = text.to_string();
    loop {
        let Some(start) = find_ascii_ci(&s, open) else {
            break;
        };
        let inner_at = start + open.len();
        if let Some(rel) = find_ascii_ci(&s[inner_at..], close) {
            let inner = s[inner_at..inner_at + rel].trim().to_string();
            let after = inner_at + rel + close.len();
            let mid = if keep_inner { inner } else { String::new() };
            s = format!("{}{}{}", &s[..start], mid, &s[after..]);
        } else if keep_inner {
            s = format!("{}{}", &s[..start], &s[inner_at..]);
            break;
        } else {
            s.truncate(start);
            break;
        }
    }
    s
}

pub fn unwrap_prompt_tags(text: &str) -> String {
    let s = rewrite_tagged_block(text, "<user_query>", "</user_query>", true);
    rewrite_tagged_block(&s, "<turn_aborted>", "</turn_aborted>", false)
        .trim()
        .to_string()
}

pub fn unwrap_pasted_content(text: &str) -> String {
    const OPEN: &str = "<pasted_content";
    const CLOSE: &str = "</pasted_content";
    if find_ascii_ci(text, OPEN).is_none() {
        return text.to_string();
    }
    fn tag_end(s: &str, name_end: usize) -> Option<usize> {
        let next = s[name_end..].chars().next()?;
        if next != '>' && !next.is_whitespace() {
            return None;
        }
        let gt = s[name_end..].find('>')?;
        let attrs = &s[name_end..name_end + gt];
        (!attrs.contains('\n') && !attrs.contains('<')).then_some(name_end + gt + 1)
    }
    let mut s = text.to_string();
    let mut from = 0;
    let mut changed = false;
    while let Some(rel) = find_ascii_ci(&s[from..], OPEN) {
        let start = from + rel;
        let Some(open_end) = tag_end(&s, start + OPEN.len()) else {
            from = start + OPEN.len();
            continue;
        };
        let (inner_end, after) = match find_ascii_ci(&s[open_end..], CLOSE)
            .and_then(|r| tag_end(&s, open_end + r + CLOSE.len()).map(|e| (open_end + r, e)))
        {
            Some(pair) => pair,
            None => (s.len(), s.len()),
        };
        let inner = s[open_end..inner_end].trim_matches('\n').to_string();
        s = format!("{}{}{}", &s[..start], inner, &s[after..]);
        from = start + inner.len();
        changed = true;
    }
    if changed {
        s.trim().to_string()
    } else {
        s
    }
}

pub fn clean_block_text(role: &str, text: &str) -> String {
    let t = unwrap_prompt_tags(text);
    if role == "user" {
        unwrap_pasted_content(&t)
    } else {
        t
    }
}

pub fn title_width(text: &str) -> usize {
    text.chars().map(|c| if c.is_ascii() { 1 } else { 2 }).sum()
}

pub fn truncate_title(text: &str) -> String {
    const MAX_WIDTH: usize = 48;
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let t = normalized.trim();
    if title_width(t) <= MAX_WIDTH {
        return t.to_string();
    }
    let mut width = 0;
    let head: String = t
        .chars()
        .take_while(|c| {
            width += title_width(c.encode_utf8(&mut [0; 4]));
            width <= MAX_WIDTH
        })
        .collect();
    format!("{}…", head.trim_end())
}

pub fn is_generic_greeting(text: &str) -> bool {
    let t = text
        .trim()
        .trim_end_matches(['!', '！', '~', '～', '。', '.', '?', '？', '…', '，', ','])
        .trim()
        .to_lowercase();
    matches!(
        t.as_str(),
        "hi" | "hello"
            | "hey"
            | "hiya"
            | "howdy"
            | "hi there"
            | "hello there"
            | "hey there"
            | "你好"
            | "您好"
            | "嗨"
            | "哈喽"
            | "在吗"
            | "在么"
            | "喂"
    )
}

const IMAGE_GEN_DIRECTIVE_HEADS: [&str; 2] = [
    "使用 image-gen 技能出图（出图模型 ",
    "使用 image-gen 技能改图（出图模型 ",
];

pub fn strip_image_gen_directive(text: &str) -> &str {
    let t = text.trim_start();
    if !IMAGE_GEN_DIRECTIVE_HEADS.iter().any(|h| t.starts_with(h)) {
        return text;
    }
    let (first, rest) = t.split_once('\n').unwrap_or((t, ""));
    if first.trim_end().ends_with("）：") {
        rest.trim_start()
    } else {
        text
    }
}

fn strip_before_separator<'a>(text: &'a str, head: &str) -> &'a str {
    if !text.trim_start().starts_with(head) {
        return text;
    }
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        offset += line.len();
        if line.trim() == "----" {
            return text[offset..].trim_start();
        }
    }
    ""
}

const PEER_NOTICE_HEAD: &str = "[Mesa 同项目并行同伴提醒：";
const PEER_NOTICE_END: &str = "[同项目并行同伴提醒结束]";

/// 剥掉发言前附带的同伴提醒（前端 `project-peer-coord.ts` stripPeerNotice 同口径）；没有结束行 = 原文被截断，整段都是提醒
fn strip_peer_notice(text: &str) -> &str {
    if !text.trim_start().starts_with(PEER_NOTICE_HEAD) {
        return text;
    }
    match text.find(PEER_NOTICE_END) {
        Some(at) => text[at + PEER_NOTICE_END.len()..].trim_start(),
        None => "",
    }
}

pub fn strip_project_pack(text: &str) -> &str {
    strip_before_separator(text, "你正在项目「")
}

pub fn strip_mesa_launch_pack(text: &str) -> &str {
    let mut cur = text;
    loop {
        let next = strip_peer_notice(cur);
        let next = strip_before_separator(next, "你正在项目「");
        let next = strip_before_separator(next, RELAY_HEAD);
        let next = strip_before_separator(next, MESA_STATE_HEAD);
        if next.len() == cur.len() {
            break;
        }
        cur = next;
    }
    strip_image_gen_directive(cur)
}

pub fn usable_title(text: &str) -> Option<String> {
    let text = strip_mesa_launch_pack(text);
    let title = truncate_title(&unwrap_pasted_content(&unwrap_prompt_tags(text)));
    let lower = title.trim().to_ascii_lowercase();
    let generic = matches!(
        lower.as_str(),
        "new session"
            | "untitled"
            | "untitled session"
            | "session"
            | "new chat"
            | "新会话"
            | "新对话"
            | "未命名"
            | "未命名会话"
            | "未命名对话"
    );
    if title.is_empty()
        || generic
        || is_generic_greeting(&title)
        || title.starts_with('<')
        || title.starts_with("# AGENTS.md")
        || title.starts_with("The following is the ")
    {
        None
    } else {
        Some(title)
    }
}

pub fn masked_secret(secret: &str) -> String {
    let tail: String = secret
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("[已隐藏密钥 ···{tail}]")
}

pub fn common_secret_token(token: &str) -> Option<String> {
    let start = token
        .char_indices()
        .find(|(_, c)| c.is_ascii_alphanumeric())
        .map(|(i, _)| i)?;
    let end = token
        .char_indices()
        .rev()
        .find(|(_, c)| c.is_ascii_alphanumeric())
        .map(|(i, c)| i + c.len_utf8())?;
    let core = &token[start..end];
    let value = core.rsplit_once('=').map(|(_, v)| v).unwrap_or(core);
    let lower = value.to_ascii_lowercase();
    let known_prefix = lower.starts_with("sk-")
        || lower.starts_with("sk_")
        || lower.starts_with("sk-ant")
        || lower.starts_with("ghp_")
        || lower.starts_with("gho_")
        || lower.starts_with("github_pat_")
        || lower.starts_with("glpat-")
        || lower.starts_with("gsk_")
        || lower.starts_with("xai-")
        || lower.starts_with("xoxb-")
        || lower.starts_with("xoxp-")
        || value.starts_with("AIza")
        || value.starts_with("AKIA")
        || (value.split('.').count() == 3
            && value
                .split('.')
                .take(2)
                .all(|seg| {
                    !seg.is_empty()
                        && seg
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                })
            && value.split('.').nth(1).map(|s| s.chars().count()).unwrap_or(0) >= 12);
    if !known_prefix || value.chars().count() < 12 {
        return None;
    }
    let value_at = core.rfind(value).unwrap_or(0);
    Some(format!(
        "{}{}{}{}",
        &token[..start],
        &core[..value_at],
        masked_secret(value),
        &token[end..]
    ))
}

pub fn redact_sensitive_text_with(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        if secret.chars().count() >= 8 && out.contains(secret) {
            out = out.replace(secret, &masked_secret(secret));
        }
    }
    out.split_inclusive(char::is_whitespace)
        .map(|part| common_secret_token(part).unwrap_or_else(|| part.to_string()))
        .collect()
}

// ===== 文件时间与窗口化读取（含 zstd 流式解码） =====

pub fn now_iso() -> String {
    iso_from_unix(util::now_secs_u64())
}

pub fn mtime_iso(path: &Path) -> Option<String> {
    let m = fs::metadata(path).ok()?.modified().ok()?;
    let secs = m.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs();
    Some(iso_from_unix(secs))
}

pub fn mtime_fresh(path: &Path, within_secs: u64) -> bool {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .map(|e| e.as_secs() <= within_secs)
        .unwrap_or(false)
}

pub fn iso_within_secs(iso: &str, within_secs: u64) -> bool {
    let now = util::now_secs_u64();
    iso >= iso_from_unix(now.saturating_sub(within_secs)).as_str()
}

pub fn maybe_decompress(bytes: &[u8]) -> Vec<u8> {
    if !bytes.starts_with(&ZSTD_MAGIC) {
        return bytes.to_vec();
    }
    let Ok(mut decoder) = zstd::stream::read::Decoder::new(bytes) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut buf = [0u8; 65536];
    loop {
        match decoder.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => out.extend_from_slice(&buf[..n]),
            Err(_) => break,
        }
    }
    out
}

pub fn read_session_bytes(path: &Path) -> Option<Vec<u8>> {
    let raw = fs::read(path).ok()?;
    Some(maybe_decompress(&raw))
}

pub fn align_head(bytes: &[u8]) -> Vec<String> {
    let end = bytes
        .iter()
        .rposition(|&b| b == b'\n')
        .map(|i| i + 1)
        .unwrap_or(0);
    to_lines(&String::from_utf8_lossy(&bytes[..end]))
}

pub fn align_tail(bytes: &[u8]) -> Vec<String> {
    let from = bytes
        .iter()
        .position(|&b| b == b'\n')
        .map(|i| i + 1)
        .unwrap_or(bytes.len());
    to_lines(&String::from_utf8_lossy(&bytes[from..]))
}

pub fn read_head_tail(path: &Path, budget: usize) -> Option<(Vec<String>, Vec<String>)> {
    let mut f = fs::File::open(path).ok()?;
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic).ok()?;
    if magic == ZSTD_MAGIC {
        let f2 = fs::File::open(path).ok()?;
        let mut dec = zstd::stream::read::Decoder::new(f2).ok()?;
        let mut head: Vec<u8> = Vec::with_capacity(budget);
        let mut tail: Vec<u8> = Vec::with_capacity(budget);
        let mut total = 0usize;
        let mut buf = [0u8; 65536];
        loop {
            match dec.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    total += n;
                    let chunk = &buf[..n];
                    if head.len() < budget {
                        let take = (budget - head.len()).min(chunk.len());
                        head.extend_from_slice(&chunk[..take]);
                    }
                    let keep = n.min(budget);
                    let overflow = (tail.len() + keep).saturating_sub(budget);
                    if overflow > 0 {
                        tail.drain(..overflow);
                    }
                    tail.extend_from_slice(&chunk[n - keep..]);
                }
            }
        }
        let tail_v: Vec<u8> = tail;
        if total <= budget {
            return Some((to_lines(&String::from_utf8_lossy(&head)), Vec::new()));
        }
        if total <= budget * 2 {
            let mut all = head;
            all.extend_from_slice(&tail_v[2 * budget - total..]);
            return Some((to_lines(&String::from_utf8_lossy(&all)), Vec::new()));
        }
        Some((align_head(&head), align_tail(&tail_v)))
    } else {
        let len = f.metadata().ok()?.len() as usize;
        if len <= budget * 2 {
            let raw = fs::read(path).ok()?;
            return Some((to_lines(&String::from_utf8_lossy(&raw)), Vec::new()));
        }
        f.seek(SeekFrom::Start(0)).ok()?;
        let mut head = vec![0u8; budget];
        let n = f.read(&mut head).ok()?;
        head.truncate(n);
        f.seek(SeekFrom::Start((len - budget) as u64)).ok()?;
        let mut tail = vec![0u8; budget];
        let n = f.read(&mut tail).ok()?;
        tail.truncate(n);
        Some((align_head(&head), align_tail(&tail)))
    }
}

pub fn read_head_only(path: &Path, budget: usize) -> Option<Vec<String>> {
    let mut f = fs::File::open(path).ok()?;
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic).ok()?;
    if magic != ZSTD_MAGIC {
        let len = f.metadata().ok()?.len() as usize;
        if len <= budget * 2 {
            let raw = fs::read(path).ok()?;
            return Some(to_lines(&String::from_utf8_lossy(&raw)));
        }
        f.seek(SeekFrom::Start(0)).ok()?;
        let mut head = vec![0u8; budget];
        let n = f.read(&mut head).ok()?;
        head.truncate(n);
        return Some(align_head(&head));
    }
    let f2 = fs::File::open(path).ok()?;
    let mut dec = zstd::stream::read::Decoder::new(f2).ok()?;
    let mut head: Vec<u8> = Vec::with_capacity(budget);
    let mut buf = [0u8; 65536];
    loop {
        match dec.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if head.len() < budget {
                    let take = (budget - head.len()).min(n);
                    head.extend_from_slice(&buf[..take]);
                }
                if head.len() >= budget {
                    break;
                }
            }
        }
    }
    Some(align_head(&head))
}

pub fn collect_files(dir: &Path, max_depth: usize, out: &mut Vec<PathBuf>) {
    if max_depth == 0 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            collect_files(&p, max_depth - 1, out);
        } else {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            if name.ends_with(".jsonl") || name.ends_with(".jsonl.zst") {
                out.push(p);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codebuddy_cursor_and_grok_parsers_roundtrip_without_tauri() {
        let cb = vec![
            r#"{"type":"message","role":"user","content":[{"type":"input_text","text":"帮我核对表 2 统计显著性"}],"sessionId":"s-cb","cwd":"/proj","timestamp":1733702400000}"#.to_string(),
            r#"{"type":"function_call","callId":"c1","name":"read_file","arguments":"{\"path\":\"a.csv\"}","timestamp":1733702401000}"#.to_string(),
            r#"{"type":"function_call_result","callId":"c1","status":"completed","output":{"type":"text","text":"ok"},"timestamp":1733702402000}"#.to_string(),
            r#"{"type":"message","role":"assistant","content":[{"type":"output_text","text":"p < 0.01 已核实"}],"timestamp":1733702403000}"#.to_string(),
        ];
        let cb_msgs = codebuddy::parse_codebuddy(&cb);
        assert_eq!(cb_msgs.len(), 3);
        assert_eq!(cb_msgs[1].blocks.len(), 2);

        let cur = vec![
            r#"{"type":"user_message","text":"检查引用格式","timestamp":1733702400}"#.to_string(),
            r#"{"type":"assistant_message","content":[{"text":"全部闭环"}],"timestamp":1733702405}"#.to_string(),
        ];
        let cur_msgs = cursor::parse_cursor(&cur);
        assert_eq!(cur_msgs.len(), 2);

        let gk = vec![
            r#"{"timestamp":1733702400,"method":"session/update","params":{"update":{"sessionUpdate":"user_message_chunk","content":{"text":"<user_query>润色摘要</user_query>"}}}}"#.to_string(),
            r#"{"timestamp":1733702402,"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"请问保留缩写吗？"}}}}"#.to_string(),
        ];
        let gk_msgs = grok::parse_grok(&gk);
        assert_eq!(gk_msgs.len(), 2);
        assert_eq!(gk_msgs[0].blocks[0].text, "润色摘要");
        assert_eq!(grok::grok_tail_state(&gk), "confirm");
    }

    #[test]
    fn codebuddy_and_grok_keep_thinking_beside_the_step_it_led_to() {
        let kinds = |msgs: &[ChatMessageDto]| -> Vec<(String, String)> {
            msgs.iter()
                .flat_map(|m| m.blocks.iter().map(|b| (b.kind.clone(), b.text.clone())))
                .collect()
        };
        let pair = |k: &str, t: &str| (k.to_string(), t.to_string());

        let cb = vec![
            r#"{"type":"reasoning","id":"r1","content":[],"rawContent":[{"type":"reasoning_text","text":"先看表 2"}],"timestamp":1733702400500}"#.to_string(),
            r#"{"type":"reasoning","id":"r2","content":[],"rawContent":[],"timestamp":1733702400600}"#.to_string(),
            r#"{"type":"message","role":"assistant","content":[{"type":"output_text","text":"看完了"}],"timestamp":1733702403000}"#.to_string(),
        ];
        assert_eq!(kinds(&codebuddy::parse_codebuddy(&cb)), vec![pair("thinking", "先看表 2"), pair("text", "看完了")]);

        // 完整历史：思考排在它引出的调用前面，工具结果仍并进发起调用的那条
        let history = vec![
            r#"{"type":"user","prompt_index":0,"content":"润色"}"#.to_string(),
            r#"{"type":"reasoning","id":"","summary":[{"type":"summary_text","text":"先读原文"}]}"#.to_string(),
            r#"{"type":"assistant","content":"","tool_calls":[{"id":"t1","name":"read_file","arguments":"{}"}]}"#.to_string(),
            r#"{"type":"tool_result","tool_call_id":"t1","content":"原文"}"#.to_string(),
            r#"{"type":"reasoning","id":"","summary":[],"encrypted_content":"x"}"#.to_string(),
        ];
        let msgs = grok::parse_grok_history(&history);
        assert_eq!(
            kinds(&msgs),
            vec![pair("text", "润色"), pair("thinking", "先读原文"), pair("tool_use", "{}"), pair("tool_result", "原文")]
        );
        assert_eq!(msgs[2].blocks.len(), 2);

        // 事件流：思考的碎片自成一段，不和后面的正文拼在一起
        let up = |kind: &str, text: &str| {
            format!(r#"{{"timestamp":1,"method":"session/update","params":{{"update":{{"sessionUpdate":"{kind}","content":{{"text":"{text}"}}}}}}}}"#)
        };
        let gk = vec![
            up("agent_thought_chunk", "想"),
            up("agent_thought_chunk", "一下"),
            up("agent_message_chunk", "好"),
            up("agent_message_chunk", "了"),
        ];
        assert_eq!(kinds(&grok::parse_grok(&gk)), vec![pair("thinking", "想一下"), pair("text", "好了")]);
    }

    #[test]
    fn redaction_and_title_extraction_preserve_contracts() {
        let masked = redact_sensitive_text_with(
            "KEY=sk-proj-1234567890abcdef custom=mysecret9999",
            &["mysecret9999".to_string()],
        );
        assert!(!masked.contains("1234567890abcdef"));
        assert!(!masked.contains("mysecret9999"));
        assert_eq!(usable_title("你好！"), None);
        assert_eq!(
            usable_title("你正在项目「综述」工作\n----\n整理近五年外延综述大纲"),
            Some("整理近五年外延综述大纲".to_string())
        );
    }
}
