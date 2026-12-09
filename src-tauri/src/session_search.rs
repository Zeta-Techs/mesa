//! 对话正文搜索：标题/标签之外，按会话里说过的话找。
//!
//! 多关键词按「命中多少 + 落在哪」打分，同分再按更新时间。正文不进前端，
//! 只回脱敏后的一句摘录。源文件只读；抽出的可检索文本存在 app.db 的
//! `session_search_doc`，配 FTS5 trigram 索引（中文不分词也能按子串找）。
//! 用户说的话与 AI 的回复分两列存，供按角色筛。全文索引，不再截前 96KB。

use crate::sessions::{
    self, conversation_impl_raw, is_injected_context_message, parse_session_lines,
    redact_sensitive_text, SessionMetaDto,
};
use rusqlite::{params, Connection, Transaction};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];
/// 每条会话每个角色最多存这么多文字。正常对话远到不了；防的是几百 MB 的归档把库撑爆
const TEXT_CAP: usize = 4 * 1024 * 1024;
/// 建索引时最多解码这么多原始字节（Codex/Grok 归档 zst 可达 GB 级）
const DECODE_CAP: usize = 64 * 1024 * 1024;
/// 搜索时顺手补索引的时间上限；剩下的交给后台线程，结果里报还差几条
const INDEX_BUDGET: Duration = Duration::from_millis(800);
const SNIPPET_RADIUS: usize = 42;
/// 索引表结构版本：不符整表重建（列、抽取口径变了都要 bump）
const SEARCH_INDEX_VER: i64 = 1;

const W_TITLE: u32 = 80;
const W_SUMMARY: u32 = 40;
const W_TAG: u32 = 30;
const W_STEP: u32 = 25;
const W_TASK: u32 = 25;
const W_WORKSPACE: u32 = 20;
const W_PROJECT: u32 = 15;
const W_CONTENT: u32 = 35;
const W_CONTENT_TF: u32 = 4;
const CONTENT_TF_CAP: u32 = 8;
const ALL_TOKENS_BONUS: u32 = 50;
const PHRASE_BONUS: u32 = 40;

static INDEXING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHitDto {
    pub agent: String,
    pub session_id: String,
    pub score: u32,
    pub snippet: Option<String>,
    pub matched_keywords: Vec<String>,
}

/// 一条对话里的一处命中（一条消息算一处）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMatchDto {
    /// jsonl：命中行在（解压后）流中的字节偏移；OpenCode：time_created。交给分页接口 `around`
    pub around: Option<u64>,
    pub timestamp: Option<String>,
    pub role: String,
    pub snippet: Option<String>,
    pub score: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMatchesDto {
    /// 按对话里的先后顺序
    pub matches: Vec<SessionMatchDto>,
    /// 最该先看的那处（整句 > 词最全 > 最早）
    pub best: Option<usize>,
    /// 命中太多只列了前 MAX_MATCHES 处
    pub truncated: bool,
    pub keywords: Vec<String>,
}

const MAX_MATCHES: usize = 300;
/// 「几个词挨得近」的窗口（小写串字节数，约 50 个汉字）
const ANCHOR_WINDOW: usize = 150;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchResultDto {
    pub hits: Vec<SessionSearchHitDto>,
    /// 还没建好索引的对话条数（后台在建）；>0 时结果可能不全，前端过一会儿再搜一次
    pub pending: usize,
}

#[tauri::command]
pub async fn search_sessions(query: String) -> Result<SessionSearchResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || search_impl(&query))
        .await
        .map_err(|e| e.to_string())?
}

/// 内容命中的候选：单字（中文单字）只参与打分，有更长的词时不单独决定谁算命中，
/// 否则「回复超 1500 字」里一个「字」就能把几乎所有对话拉进来
fn driving_tokens(tokens: &[String]) -> Vec<&String> {
    let strong: Vec<&String> = tokens.iter().filter(|t| t.chars().count() >= 2).collect();
    if strong.is_empty() {
        tokens.iter().collect()
    } else {
        strong
    }
}

fn search_impl(query: &str) -> Result<SessionSearchResultDto, String> {
    let pq = parse_query(query);
    let tokens = pq.tokens.clone();
    if tokens.is_empty() {
        return Ok(SessionSearchResultDto {
            hits: Vec::new(),
            pending: 0,
        });
    }
    let phrases = pq.anchor_phrases();
    let sessions = sessions::list_sessions_sync();
    let mut conn = sessions::open_db()?;
    crate::storage::ensure_db_schema_once(&conn, "session_search", ensure_schema)?;
    let pending = if INDEXING.load(Ordering::SeqCst) {
        // 后台在建：不抢写锁，只数还差几条
        count_pending(&conn, &sessions)
    } else {
        let left = refresh_index(&mut conn, &sessions, Some(INDEX_BUDGET));
        if left > 0 {
            spawn_background_index();
        }
        left
    };
    let texts = load_candidate_texts(&conn, &driving_tokens(&tokens), pq.role)?;
    let mut hits = Vec::new();
    for s in sessions.iter().filter(|s| session_passes(s, &pq)) {
        let content = texts
            .get(&(s.agent.clone(), s.session_id.clone()))
            .map(String::as_str)
            .unwrap_or_default();
        let (score, snippet, matched) = score_session(s, content, &tokens, &phrases, &pq.phrases);
        if score == 0 {
            continue;
        }
        // 按角色搜时只认正文命中：标题里有这个词不等于「我说过」
        if pq.role.is_some() && snippet.is_none() {
            continue;
        }
        hits.push((
            s.updated_at.clone().unwrap_or_default(),
            SessionSearchHitDto {
                agent: s.agent.clone(),
                session_id: s.session_id.clone(),
                score,
                snippet,
                matched_keywords: matched,
            },
        ));
    }
    hits.sort_by(|a, b| b.1.score.cmp(&a.1.score).then_with(|| b.0.cmp(&a.0)));
    Ok(SessionSearchResultDto {
        hits: hits.into_iter().map(|(_, h)| h).collect(),
        pending,
    })
}

/// 打开一条搜索结果时现定位：列出这段对话里所有命中的消息和各自的位置。
/// 只认 Mesa 列出过的对话文件（含被并进接续链的成员），不按前端给的路径随便读
#[tauri::command]
pub async fn locate_session_matches(
    agent: String,
    file_path: String,
    query: String,
) -> Result<SessionMatchesDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scan = sessions::cached_scan();
        let known = scan
            .sessions
            .iter()
            .chain(&scan.hidden_members)
            .any(|s| s.agent == agent && crate::paths::same_path(&s.file_path, &file_path));
        if !known {
            return Err("找不到这条对话".to_string());
        }
        Ok(locate_all(&agent, &file_path, &query))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn phrase_of(query: &str) -> Option<String> {
    let t = query.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.split_whitespace().count() >= 2 {
        Some(t.to_lowercase())
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RoleFilter {
    User,
    Ai,
}

/// 搜索框语法（与前端 parseSearchQuery 同口径）：
/// `"整句"` / `“整句”` / `「整句」` 必须原样出现；`agent:` / `来自:` 只看某家；
/// `role:` / `角色:` 只搜我说的（我/用户/user）或 AI 的回复（ai/回复/助手）；
/// `after:` / `从:`、`before:` / `到:` 按对话更新日期（本地时区，可写到年/月/日）。
/// 认不出的 `x:y` 当普通词
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct ParsedQuery {
    /// 小写：普通词 + 引号整句
    pub(crate) tokens: Vec<String>,
    /// 引号里的整句（小写），必须出现
    pub(crate) phrases: Vec<String>,
    /// 引号与筛选之外的原文，用来算「整句原样出现」加分
    pub(crate) free: String,
    pub(crate) agents: Vec<String>,
    pub(crate) role: Option<RoleFilter>,
    pub(crate) after: Option<String>,
    pub(crate) before: Option<String>,
}

impl ParsedQuery {
    /// 锚点/加分用的整句：引号里的在前，再是整段普通词
    fn anchor_phrases(&self) -> Vec<String> {
        let mut out = self.phrases.clone();
        out.extend(phrase_of(&self.free));
        out
    }
}

fn split_query(q: &str) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut chars = q.chars().peekable();
    while let Some(c) = chars.next() {
        let close = match c {
            '"' => Some('"'),
            '“' => Some('”'),
            '「' => Some('」'),
            _ => None,
        };
        if let Some(close) = close {
            if !cur.is_empty() {
                out.push((std::mem::take(&mut cur), false));
            }
            let mut quoted = String::new();
            for d in chars.by_ref() {
                if d == close {
                    break;
                }
                quoted.push(d);
            }
            out.push((quoted, true));
        } else if c.is_whitespace() {
            if !cur.is_empty() {
                out.push((std::mem::take(&mut cur), false));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        out.push((cur, false));
    }
    out
}

pub(crate) fn norm_agent(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '_'))
        .collect()
}

fn norm_date(v: &str) -> Option<String> {
    let parts: Vec<&str> = v.split(['-', '/', '.']).collect();
    if parts.is_empty() || parts.len() > 3 || parts[0].len() != 4 {
        return None;
    }
    let mut out = Vec::new();
    for (i, p) in parts.iter().enumerate() {
        // u32::parse 认前导 `+`，前端只认纯数字
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let n: u32 = p.parse().ok()?;
        let ok = match i {
            0 => (1970..=2100).contains(&n),
            1 => (1..=12).contains(&n),
            _ => (1..=31).contains(&n),
        };
        if !ok {
            return None;
        }
        out.push(if i == 0 { format!("{n}") } else { format!("{n:02}") });
    }
    Some(out.join("-"))
}

fn apply_filter(pq: &mut ParsedQuery, piece: &str) -> bool {
    let Some((k, v)) = piece.split_once([':', '：']) else {
        return false;
    };
    let v = v.trim();
    if v.is_empty() {
        return false;
    }
    match k.to_lowercase().as_str() {
        "agent" | "来自" => {
            let a = norm_agent(v);
            if a.is_empty() {
                return false;
            }
            pq.agents.push(a);
            true
        }
        "role" | "角色" => {
            pq.role = match v.to_lowercase().as_str() {
                "user" | "me" | "我" | "用户" | "你" => Some(RoleFilter::User),
                "ai" | "assistant" | "助手" | "回复" | "模型" => Some(RoleFilter::Ai),
                _ => return false,
            };
            true
        }
        "after" | "从" => norm_date(v).map(|d| pq.after = Some(d)).is_some(),
        "before" | "到" => norm_date(v).map(|d| pq.before = Some(d)).is_some(),
        _ => false,
    }
}

pub(crate) fn parse_query(query: &str) -> ParsedQuery {
    let mut pq = ParsedQuery::default();
    let mut seen = HashSet::new();
    let mut free = Vec::new();
    for (piece, quoted) in split_query(query) {
        if quoted {
            let p = piece.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
            if !p.is_empty() && seen.insert(p.clone()) {
                pq.phrases.push(p.clone());
                pq.tokens.push(p);
            }
            continue;
        }
        if apply_filter(&mut pq, &piece) {
            continue;
        }
        free.push(piece.clone());
        let trimmed = trim_punct(&piece);
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_lowercase();
        if keep_token(&lower) && seen.insert(lower.clone()) {
            pq.tokens.push(lower);
        }
    }
    pq.free = free.join(" ");
    pq
}

#[cfg(test)]
pub(crate) fn tokenize(query: &str) -> Vec<String> {
    parse_query(query).tokens
}

fn local_day(iso: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|d| d.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
}

/// agent / 日期筛选（与正文无关，先筛掉）
fn session_passes(s: &SessionMetaDto, pq: &ParsedQuery) -> bool {
    if !pq.agents.is_empty() {
        let id = norm_agent(&s.agent);
        if !pq.agents.iter().any(|a| id.starts_with(a.as_str())) {
            return false;
        }
    }
    if pq.after.is_some() || pq.before.is_some() {
        let Some(day) = s.updated_at.as_deref().and_then(local_day) else {
            return false;
        };
        if let Some(a) = &pq.after {
            if day[..a.len().min(day.len())] < *a.as_str() {
                return false;
            }
        }
        if let Some(b) = &pq.before {
            if day[..b.len().min(day.len())] > *b.as_str() {
                return false;
            }
        }
    }
    true
}

fn keep_token(t: &str) -> bool {
    if t.chars().any(is_cjk) {
        return true;
    }
    t.chars().count() >= 2
}

fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{3400}'..='\u{4dbf}'
            | '\u{4e00}'..='\u{9fff}'
            | '\u{f900}'..='\u{faff}'
            | '\u{3040}'..='\u{30ff}'
            | '\u{ac00}'..='\u{d7af}'
    )
}

fn is_trim_punct(c: char) -> bool {
    c.is_ascii_punctuation()
        || matches!(
            c,
            '，' | '。'
                | '；'
                | '：'
                | '！'
                | '？'
                | '、'
                | '“'
                | '”'
                | '‘'
                | '’'
                | '（'
                | '）'
                | '【'
                | '】'
                | '《'
                | '》'
        )
}

fn trim_punct(s: &str) -> &str {
    s.trim_matches(is_trim_punct)
}

fn project_base(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

fn haystack_meta(s: &SessionMetaDto) -> (String, String, String, String) {
    let title = format!(
        "{} {}",
        s.custom_title.as_deref().unwrap_or(""),
        s.title.as_deref().unwrap_or("")
    )
    .to_lowercase();
    let summary = s.summary.as_deref().unwrap_or("").to_lowercase();
    let tags = s.tags.join("\n").to_lowercase();
    let rest = format!(
        "{}\n{}\n{}\n{}\n{}",
        s.workspace.as_deref().unwrap_or(""),
        s.step_name.as_deref().unwrap_or(""),
        s.task_name.as_deref().unwrap_or(""),
        s.project_path,
        project_base(&s.project_path)
    )
    .to_lowercase();
    (title, summary, tags, rest)
}

fn score_session(
    s: &SessionMetaDto,
    content: &str,
    tokens: &[String],
    phrases: &[String],
    required: &[String],
) -> (u32, Option<String>, Vec<String>) {
    let (title, summary, tags, rest) = haystack_meta(s);
    let content_l = content.to_lowercase();
    // 引号整句：正文或标题/摘要里必须原样出现
    if required
        .iter()
        .any(|p| !content_l.contains(p.as_str()) && !title.contains(p.as_str()) && !summary.contains(p.as_str()))
    {
        return (0, None, Vec::new());
    }
    let mut score = 0u32;
    let mut matched = Vec::new();
    let mut all_hit = true;
    for tok in tokens {
        let mut hit = false;
        if title.contains(tok) {
            score = score.saturating_add(W_TITLE);
            hit = true;
        }
        if summary.contains(tok) {
            score = score.saturating_add(W_SUMMARY);
            hit = true;
        }
        if tags.contains(tok) {
            score = score.saturating_add(W_TAG);
            hit = true;
        }
        if rest.contains(tok) {
            if s.step_name
                .as_deref()
                .is_some_and(|v| v.to_lowercase().contains(tok))
            {
                score = score.saturating_add(W_STEP);
            } else if s
                .task_name
                .as_deref()
                .is_some_and(|v| v.to_lowercase().contains(tok))
            {
                score = score.saturating_add(W_TASK);
            } else if s
                .workspace
                .as_deref()
                .is_some_and(|v| v.to_lowercase().contains(tok))
            {
                score = score.saturating_add(W_WORKSPACE);
            } else {
                score = score.saturating_add(W_PROJECT);
            }
            hit = true;
        }
        let n = count_matches(&content_l, tok);
        if n > 0 {
            score = score.saturating_add(W_CONTENT);
            let extra = (n.saturating_sub(1) as u32).min(CONTENT_TF_CAP);
            score = score.saturating_add(extra.saturating_mul(W_CONTENT_TF));
            hit = true;
        }
        if hit {
            matched.push(tok.clone());
        } else {
            all_hit = false;
        }
    }
    if all_hit && tokens.len() > 1 {
        score = score.saturating_add(ALL_TOKENS_BONUS);
    }
    if phrases
        .iter()
        .any(|p| title.contains(p.as_str()) || summary.contains(p.as_str()) || content_l.contains(p.as_str()))
    {
        score = score.saturating_add(PHRASE_BONUS);
    }
    let snippet = if matched.iter().any(|t| content_l.contains(t.as_str())) {
        snippet_around(content, &matched, phrases).map(|s| redact_sensitive_text(&s))
    } else {
        None
    };
    (score, snippet, matched)
}

fn count_matches(hay: &str, needle: &str) -> usize {
    if needle.is_empty() {
        return 0;
    }
    hay.matches(needle).count()
}

/// 命中锚点（小写串字节下标）：整句原样出现处 > 驱动词挨得最近、种类最全处 > 任一词第一次出现
fn best_anchor(lower: &str, tokens: &[String], phrases: &[String]) -> Option<usize> {
    if let Some(i) = phrases.iter().find_map(|p| lower.find(p.as_str())) {
        return Some(i);
    }
    let driving = driving_tokens(tokens);
    let mut occ: Vec<(usize, usize)> = Vec::new();
    for (ti, t) in driving.iter().enumerate() {
        occ.extend(lower.match_indices(t.as_str()).take(400).map(|(i, _)| (i, ti)));
    }
    if occ.is_empty() {
        return tokens.iter().filter_map(|t| lower.find(t.as_str())).min();
    }
    occ.sort_unstable();
    // 双指针滑窗：以每处出现为窗口起点，数窗内不同驱动词的种数；种数多者胜，同数取最早
    let mut counts = vec![0usize; driving.len()];
    let (mut distinct, mut r) = (0usize, 0usize);
    let mut best = (0usize, occ[0].0);
    for l in 0..occ.len() {
        while r < occ.len() && occ[r].0 < occ[l].0 + ANCHOR_WINDOW {
            if counts[occ[r].1] == 0 {
                distinct += 1;
            }
            counts[occ[r].1] += 1;
            r += 1;
        }
        if distinct > best.0 {
            best = (distinct, occ[l].0);
        }
        counts[occ[l].1] -= 1;
        if counts[occ[l].1] == 0 {
            distinct -= 1;
        }
    }
    Some(best.1)
}

fn snippet_around(text: &str, tokens: &[String], phrases: &[String]) -> Option<String> {
    let lower = text.to_lowercase();
    let at = best_anchor(&lower, tokens, phrases)?;
    snippet_at(text, at)
}

/// 以小写串字节下标 `at` 为中心截一句摘录
fn snippet_at(text: &str, at: usize) -> Option<String> {
    let chars: Vec<char> = text.chars().collect();
    let char_at = orig_char_index(text, at);
    let start = char_at.saturating_sub(SNIPPET_RADIUS);
    let end = (char_at + SNIPPET_RADIUS + 8).min(chars.len());
    let mut s: String = chars[start..end].iter().collect();
    s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if start > 0 {
        s = format!("…{s}");
    }
    if end < chars.len() {
        s.push('…');
    }
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// 小写串里的字节下标 → 原文字符下标。部分字符小写后 UTF-8 长度会变（İ、K 开尔文号、Ω 欧姆号），
/// 直接拿去切原文会落在字符中间而 panic，整个搜索命令随之失败。
fn orig_char_index(text: &str, lower_byte: usize) -> usize {
    let mut acc = 0usize;
    for (i, c) in text.chars().enumerate() {
        if acc >= lower_byte {
            return i;
        }
        acc += c.to_lowercase().map(char::len_utf8).sum::<usize>();
    }
    text.chars().count()
}

fn ensure_schema(conn: &Connection) -> Result<(), String> {
    let err = |e: rusqlite::Error| format!("初始化会话搜索索引失败: {e}");
    conn.execute_batch("CREATE TABLE IF NOT EXISTS session_search_ver(ver INTEGER NOT NULL);")
        .map_err(err)?;
    let ver: Option<i64> = conn
        .query_row("SELECT ver FROM session_search_ver", [], |r| r.get(0))
        .ok();
    if ver == Some(SEARCH_INDEX_VER) {
        return Ok(());
    }
    // 版本不符（含首次）：整表重建。旧版 session_search_text 只存前 96KB、不分角色，一并丢掉
    conn.execute_batch(
        "DROP TRIGGER IF EXISTS session_search_doc_ai;
         DROP TRIGGER IF EXISTS session_search_doc_ad;
         DROP TRIGGER IF EXISTS session_search_doc_au;
         DROP TABLE IF EXISTS session_search_fts;
         DROP TABLE IF EXISTS session_search_doc;
         DROP TABLE IF EXISTS session_search_text;
         CREATE TABLE session_search_doc(
            id INTEGER PRIMARY KEY,
            agent TEXT NOT NULL,
            session_id TEXT NOT NULL,
            file_path TEXT NOT NULL,
            mtime_ms INTEGER NOT NULL,
            size INTEGER NOT NULL,
            user_text TEXT NOT NULL,
            ai_text TEXT NOT NULL,
            UNIQUE(agent, session_id)
         );
         CREATE VIRTUAL TABLE session_search_fts USING fts5(
            user_text, ai_text,
            content='session_search_doc', content_rowid='id',
            tokenize='trigram', detail='column'
         );
         CREATE TRIGGER session_search_doc_ai AFTER INSERT ON session_search_doc BEGIN
            INSERT INTO session_search_fts(rowid, user_text, ai_text)
            VALUES (new.id, new.user_text, new.ai_text);
         END;
         CREATE TRIGGER session_search_doc_ad AFTER DELETE ON session_search_doc BEGIN
            INSERT INTO session_search_fts(session_search_fts, rowid, user_text, ai_text)
            VALUES ('delete', old.id, old.user_text, old.ai_text);
         END;
         CREATE TRIGGER session_search_doc_au AFTER UPDATE ON session_search_doc BEGIN
            INSERT INTO session_search_fts(session_search_fts, rowid, user_text, ai_text)
            VALUES ('delete', old.id, old.user_text, old.ai_text);
            INSERT INTO session_search_fts(rowid, user_text, ai_text)
            VALUES (new.id, new.user_text, new.ai_text);
         END;
         DELETE FROM session_search_ver;",
    )
    .map_err(err)?;
    conn.execute(
        "INSERT INTO session_search_ver(ver) VALUES (?1)",
        params![SEARCH_INDEX_VER],
    )
    .map_err(err)?;
    Ok(())
}

pub(crate) fn forget_in_tx(tx: &Transaction<'_>, agent: &str, session_id: &str) {
    if ensure_schema(tx).is_err() {
        return;
    }
    let _ = tx.execute(
        "DELETE FROM session_search_doc WHERE agent=?1 AND session_id=?2",
        params![agent, session_id],
    );
}

fn is_stale(
    existing: &HashMap<(String, String), (String, i64, u64)>,
    s: &SessionMetaDto,
) -> bool {
    let (mtime, size) = source_stamp(s);
    existing
        .get(&(s.agent.clone(), s.session_id.clone()))
        .map(|(p, m, n)| p != &s.file_path || *m != mtime || *n != size)
        .unwrap_or(true)
}

fn count_pending(conn: &Connection, sessions: &[SessionMetaDto]) -> usize {
    let existing = load_stamps(conn);
    sessions.iter().filter(|s| is_stale(&existing, s)).count()
}

/// 清理已消失会话的索引行并在后台整理 FTS5 分片（不收窄搜索范围，保留全部仍在列表中的对话）。
/// 关键防线：`live` 为空时直接跳过，防止扫描偶发失败或目录暂不可达误清空整张索引表。
pub(crate) fn prune_orphans_in(
    conn: &Connection,
    live: &HashSet<(String, String)>,
    optimize_fts: bool,
) -> Result<usize, String> {
    if live.is_empty() {
        return Ok(0);
    }
    let existing = load_stamps(conn);
    let orphans: Vec<(String, String)> = existing
        .keys()
        .filter(|k| !live.contains(*k))
        .cloned()
        .collect();
    if orphans.is_empty() {
        return Ok(0);
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    for (agent, sid) in &orphans {
        tx.execute(
            "DELETE FROM session_search_doc WHERE agent=?1 AND session_id=?2",
            params![agent, sid],
        )
        .map_err(|e| e.to_string())?;
    }
    if optimize_fts {
        let _ = tx.execute_batch("INSERT INTO session_search_fts(session_search_fts) VALUES('optimize');");
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(orphans.len())
}

/// 补齐过期/缺失的索引；`budget` 为 None 时做完为止。返回还没做的条数。
/// 列表里已经没有的会话（删了、并进接续链）顺手清掉；列表为空时跳过防误删
fn refresh_index(
    conn: &mut Connection,
    sessions: &[SessionMetaDto],
    budget: Option<Duration>,
) -> usize {
    let live: HashSet<(String, String)> = sessions
        .iter()
        .map(|s| (s.agent.clone(), s.session_id.clone()))
        .collect();
    let _ = prune_orphans_in(conn, &live, budget.is_none());
    let existing = load_stamps(conn);
    let start = Instant::now();
    let mut left = 0usize;
    for s in sessions {
        if !is_stale(&existing, s) {
            continue;
        }
        if budget.is_some_and(|b| start.elapsed() > b) {
            left += 1;
            continue;
        }
        let (mtime, size) = source_stamp(s);
        let (user_text, ai_text) = extract_session_text(s);
        let _ = conn.execute(
            "INSERT INTO session_search_doc(agent, session_id, file_path, mtime_ms, size, user_text, ai_text)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(agent, session_id) DO UPDATE SET
               file_path=excluded.file_path,
               mtime_ms=excluded.mtime_ms,
               size=excluded.size,
               user_text=excluded.user_text,
               ai_text=excluded.ai_text",
            params![s.agent, s.session_id, s.file_path, mtime, size as i64, user_text, ai_text],
        );
    }
    left
}

/// 第一次全量建（或大批会话变了）要几十秒：放后台做完，搜索只报还差几条
fn spawn_background_index() {
    if INDEXING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| {
        let run = || -> Result<(), String> {
            let sessions = sessions::list_sessions_sync();
            let mut conn = sessions::open_db()?;
            crate::storage::ensure_db_schema_once(&conn, "session_search", ensure_schema)?;
            refresh_index(&mut conn, &sessions, None);
            Ok(())
        };
        let _ = std::panic::catch_unwind(run);
        INDEXING.store(false, Ordering::SeqCst);
    });
}

const LAST_PRUNE_KEY: &str = "session_search_last_prune_at";
const PRUNE_INTERVAL_SECS: i64 = 24 * 3600;

/// 启动后台每日至多一次：清理已被 CLI/批量删除移走的孤儿全文索引行并整理 FTS5 分片（不缩搜索范围）。
/// 未建过搜索表时零开销秒退；正在建索引时不抢写锁直接跳过。
pub(crate) fn prune_orphans_at_startup() {
    // 避开冷启动首轮扫描高峰，15 秒后再跑可直接复用 SCAN_CACHE
    std::thread::sleep(Duration::from_secs(15));
    let due = crate::usage::kv_get(LAST_PRUNE_KEY)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(&s).ok())
        .is_none_or(|t| {
            chrono::Utc::now()
                .signed_duration_since(t.with_timezone(&chrono::Utc))
                .num_seconds()
                >= PRUNE_INTERVAL_SECS
        });
    if !due {
        return;
    }
    if INDEXING.swap(true, Ordering::SeqCst) {
        return;
    }
    let run = || -> Result<(), String> {
        let conn = sessions::open_db()?;
        let _ = conn.busy_timeout(Duration::from_millis(5000));
        let has_table: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_search_doc')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if !has_table {
            return Ok(());
        }
        let sessions = sessions::list_sessions_sync();
        if sessions.is_empty() {
            return Ok(());
        }
        let live: HashSet<(String, String)> = sessions
            .iter()
            .map(|s| (s.agent.clone(), s.session_id.clone()))
            .collect();
        let deleted = prune_orphans_in(&conn, &live, true)?;
        crate::usage::kv_set(LAST_PRUNE_KEY, &sessions::now_iso());
        if deleted > 0 {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            if deleted >= 50 {
                // VACUUM 需独占写锁；若当时有并发读占锁则安全跳过，已删页留在 freelist 可复用
                let _ = conn.execute_batch("VACUUM;");
            }
            crate::logbuf::record(
                "info",
                "session_search",
                &format!("已清理 {deleted} 条已删会话的孤儿全文索引并整理 FTS5 分片"),
            );
        }
        Ok(())
    };
    if let Ok(Err(e)) = std::panic::catch_unwind(run) {
        crate::logbuf::record("warn", "session_search", &format!("清理孤儿全文索引失败：{e}"));
    }
    INDEXING.store(false, Ordering::SeqCst);
}

fn load_stamps(conn: &Connection) -> HashMap<(String, String), (String, i64, u64)> {
    let mut out = HashMap::new();
    let Ok(mut stmt) = conn
        .prepare("SELECT agent, session_id, file_path, mtime_ms, size FROM session_search_doc")
    else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, i64>(4)? as u64,
        ))
    }) else {
        return out;
    };
    for row in rows.flatten() {
        out.insert((row.0, row.1), (row.2, row.3, row.4));
    }
    out
}

/// FTS5 字符串字面量：整体加双引号，内部双引号写两遍
fn fts_quote(t: &str) -> String {
    format!("\"{}\"", t.replace('"', "\"\""))
}

/// detail=column 不支持多三元组短语（查询直接报错）：长词拆成全部三元组 AND 起来
fn fts_trigram_query(t: &str) -> String {
    let chars: Vec<char> = t.chars().collect();
    let mut seen = HashSet::new();
    chars
        .windows(3)
        .map(|w| w.iter().collect::<String>())
        .filter(|g| seen.insert(g.clone()))
        .map(|g| fts_quote(&g))
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn like_pattern(t: &str) -> String {
    let mut out = String::from("%");
    for c in t.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// 正文里出现过任一驱动词的会话 → 它的全文（用户 + 回复）。三字以上走 trigram 索引，
/// 一两个字的词 trigram 用不上，退回 LIKE 扫表（SQLite 里做，不进 Rust 内存）。
/// 索引是 detail=column（不存位置，体积约省一半）：长词 MATCH 退化成「三元组都在同一列」，
/// 可能多召回，打分时按原文逐个核对，多召回的不算命中
fn load_candidate_texts(
    conn: &Connection,
    tokens: &[&String],
    role: Option<RoleFilter>,
) -> Result<HashMap<(String, String), String>, String> {
    let (col_filter, like_sql, text_sql) = match role {
        None => (
            "",
            "SELECT id FROM session_search_doc
             WHERE user_text LIKE ?1 ESCAPE '\\' OR ai_text LIKE ?1 ESCAPE '\\'",
            "SELECT agent, session_id, user_text || char(10) || ai_text FROM session_search_doc WHERE id=?1",
        ),
        Some(RoleFilter::User) => (
            "user_text : ",
            "SELECT id FROM session_search_doc WHERE user_text LIKE ?1 ESCAPE '\\'",
            "SELECT agent, session_id, user_text FROM session_search_doc WHERE id=?1",
        ),
        Some(RoleFilter::Ai) => (
            "ai_text : ",
            "SELECT id FROM session_search_doc WHERE ai_text LIKE ?1 ESCAPE '\\'",
            "SELECT agent, session_id, ai_text FROM session_search_doc WHERE id=?1",
        ),
    };
    let err = |e: rusqlite::Error| format!("读取会话搜索索引失败: {e}");
    let mut ids: HashSet<i64> = HashSet::new();
    for tok in tokens {
        let rows: Vec<i64> = if tok.chars().count() >= 3 {
            let mut stmt = conn
                .prepare_cached("SELECT rowid FROM session_search_fts WHERE session_search_fts MATCH ?1")
                .map_err(err)?;
            let q = format!("{col_filter}({})", fts_trigram_query(tok));
            let r = stmt
                .query_map(params![q], |r| r.get(0))
                .map_err(err)?
                .collect::<Result<_, _>>()
                .map_err(err)?;
            r
        } else {
            let mut stmt = conn.prepare_cached(like_sql).map_err(err)?;
            let r = stmt
                .query_map(params![like_pattern(tok)], |r| r.get(0))
                .map_err(err)?
                .collect::<Result<_, _>>()
                .map_err(err)?;
            r
        };
        ids.extend(rows);
    }
    let mut out = HashMap::with_capacity(ids.len());
    let mut stmt = conn.prepare_cached(text_sql).map_err(err)?;
    for id in ids {
        let row = stmt.query_row(params![id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        });
        if let Ok((agent, sid, text)) = row {
            out.insert((agent, sid), text);
        }
    }
    Ok(out)
}

fn source_stamp(s: &SessionMetaDto) -> (i64, u64) {
    if s.agent == "opencode" || (s.agent == "agy" && s.file_path.contains('#')) {
        let ms = s.updated_at.as_deref().and_then(iso_to_ms).unwrap_or(0);
        return (ms, 0);
    }
    let path = Path::new(&s.file_path);
    match path.metadata() {
        Ok(m) => {
            let ms = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            (ms, m.len())
        }
        Err(_) => (0, 0),
    }
}

fn iso_to_ms(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// （用户说的话, AI 的回复），各自脱敏、各自封顶
fn extract_session_text(s: &SessionMetaDto) -> (String, String) {
    let msgs = if s.agent == "opencode" || (s.agent == "agy" && s.file_path.contains('#')) {
        conversation_impl_raw(&s.agent, &s.file_path)
    } else {
        // Claude 分叉行只索引分出来之后的部分：分叉前那段原会话里也有，别两边都命中
        let own = if s.agent == "claude-code" && s.forked_from.is_some() {
            Some(s.session_id.as_str())
        } else {
            None
        };
        jsonl_messages(&s.agent, Path::new(&s.file_path), DECODE_CAP, own)
    };
    let (user, ai) = messages_to_texts(&msgs);
    (redact_sensitive_text(&user), redact_sensitive_text(&ai))
}

fn message_text(m: &sessions::ChatMessageDto) -> Option<String> {
    if m.role != "user" && m.role != "assistant" {
        return None;
    }
    let parts: Vec<&str> = m
        .blocks
        .iter()
        .filter(|b| b.kind == "text")
        .map(|b| b.text.trim())
        .filter(|t| !t.is_empty() && !is_injected_context_message(t))
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

/// 一条消息的命中分：整句原样出现最重，其次驱动词种数，再次单字种数和出现次数
fn message_score(lower: &str, tokens: &[String], phrases: &[String]) -> u32 {
    let driving = driving_tokens(tokens);
    let mut score = 0u32;
    if phrases.iter().any(|p| lower.contains(p.as_str())) {
        score += 1000;
    }
    let mut tf = 0usize;
    for t in tokens {
        let n = count_matches(lower, t);
        if n == 0 {
            continue;
        }
        tf += n;
        score += if driving.contains(&t) { 40 } else { 5 };
    }
    if score == 0 {
        return 0;
    }
    score + tf.min(10) as u32
}

/// 消息是否算一处命中：有引号整句时出现任一整句才算；否则有驱动词才算（单字有更长的词时不单独算）
fn message_hits(lower: &str, pq: &ParsedQuery) -> bool {
    if !pq.phrases.is_empty() {
        return pq.phrases.iter().any(|p| lower.contains(p.as_str()));
    }
    driving_tokens(&pq.tokens)
        .iter()
        .any(|t| lower.contains(t.as_str()))
}

fn locate_all(agent: &str, file_path: &str, query: &str) -> SessionMatchesDto {
    let pq = parse_query(query);
    let mut out = SessionMatchesDto {
        matches: Vec::new(),
        best: None,
        truncated: false,
        keywords: pq.tokens.clone(),
    };
    if pq.tokens.is_empty() {
        return out;
    }
    let found = if agent == "opencode" || (agent == "agy" && file_path.contains('#')) {
        locate_in_messages(&conversation_impl_raw(agent, file_path), &pq)
    } else {
        locate_jsonl(agent, Path::new(file_path), &pq)
    };
    out.truncated = found.len() > MAX_MATCHES;
    out.matches = found.into_iter().take(MAX_MATCHES).collect();
    let mut best: Option<(usize, u32)> = None;
    for (i, m) in out.matches.iter().enumerate() {
        if best.map_or(true, |(_, s)| m.score > s) {
            best = Some((i, m.score));
        }
    }
    out.best = best.map(|(i, _)| i);
    out
}

fn match_of(m: &sessions::ChatMessageDto, pq: &ParsedQuery) -> Option<(SessionMatchDto, String)> {
    match (pq.role, m.role.as_str()) {
        (Some(RoleFilter::User), r) if r != "user" => return None,
        (Some(RoleFilter::Ai), r) if r != "assistant" => return None,
        _ => {}
    }
    let text = message_text(m)?;
    let lower = text.to_lowercase();
    if !message_hits(&lower, pq) {
        return None;
    }
    let phrases = pq.anchor_phrases();
    let snippet = best_anchor(&lower, &pq.tokens, &phrases)
        .and_then(|at| snippet_at(&text, at))
        .map(|s| redact_sensitive_text(&s));
    Some((
        SessionMatchDto {
            around: None,
            timestamp: m.timestamp.clone(),
            role: m.role.clone(),
            snippet,
            score: message_score(&lower, &pq.tokens, &phrases),
        },
        text,
    ))
}

fn locate_in_messages(msgs: &[sessions::ChatMessageDto], pq: &ParsedQuery) -> Vec<SessionMatchDto> {
    let mut out = Vec::new();
    for m in msgs {
        if let Some((mut hit, _)) = match_of(m, pq) {
            hit.around = m
                .timestamp
                .as_deref()
                .and_then(iso_to_ms)
                .map(|ms| ms as u64);
            out.push(hit);
            if out.len() > MAX_MATCHES {
                break;
            }
        }
    }
    out
}

fn locate_jsonl(agent: &str, path: &Path, pq: &ParsedQuery) -> Vec<SessionMatchDto> {
    let Some(iter) = jsonl_lines_with_offset(path) else {
        return Vec::new();
    };
    let mut items: Vec<(u64, String)> = Vec::new();
    let mut decoded = 0usize;
    for (offset, line) in iter {
        decoded = decoded.saturating_add(line.len());
        items.push((offset, line));
        if decoded >= DECODE_CAP {
            break;
        }
    }
    if items.is_empty() {
        return Vec::new();
    }
    // kimi 等把一条 assistant 拆成 step.begin + 多条 content.part；单行 parse 会丢掉正文，只能整段解析
    let lines: Vec<String> = items.iter().map(|(_, l)| l.clone()).collect();
    let msgs = parse_session_lines(agent, &lines);
    let mut out = Vec::new();
    // 消息与行同序：从上一处的下一行往后找，整段对话一共扫一遍；
    // 找不到再退回上一处那行（个别解析器一行出多条消息）
    let mut prev: Option<usize> = None;
    for m in &msgs {
        let Some((mut hit, text)) = match_of(m, pq) else {
            continue;
        };
        let from = prev.map_or(0, |p| p + 1);
        let idx = line_of_message(&items, from, &text, &pq.tokens)
            .or_else(|| prev.and_then(|p| line_of_message(&items, p, &text, &pq.tokens)))
            .unwrap_or(from)
            .min(items.len() - 1);
        prev = Some(idx);
        hit.around = Some(items[idx].0);
        out.push(hit);
        if out.len() > MAX_MATCHES {
            break;
        }
    }
    out
}

/// 从命中消息里取一段不易撞车的原文，在 `from` 之后的行里找它所在的那一行
fn line_of_message(
    items: &[(u64, String)],
    from: usize,
    text: &str,
    tokens: &[String],
) -> Option<usize> {
    let needle = text_needle(text, tokens);
    if let Some(n) = needle.as_deref().filter(|n| n.chars().count() >= 2) {
        if let Some(i) = (from..items.len()).find(|&i| line_has_fragment(&items[i].1, n)) {
            return Some(i);
        }
    }
    (from..items.len()).find(|&i| {
        let lower = items[i].1.to_lowercase();
        tokens.iter().any(|t| lower.contains(t.as_str()))
    })
}

fn text_needle(text: &str, tokens: &[String]) -> Option<String> {
    let lower = text.to_lowercase();
    for t in tokens {
        let Some(byte_at) = lower.find(t.as_str()) else {
            continue;
        };
        let char_at = orig_char_index(text, byte_at);
        let tok_len = t.chars().count();
        let n: String = text
            .chars()
            .skip(char_at)
            .take(tok_len + 24)
            .take_while(|c| *c != '\n')
            .collect();
        if n.chars().count() >= 2 {
            return Some(n);
        }
    }
    None
}

fn line_has_fragment(line: &str, fragment: &str) -> bool {
    if line.contains(fragment) {
        return true;
    }
    if let Ok(escaped) = serde_json::to_string(fragment) {
        let inner = escaped.trim_matches('"');
        if inner.len() >= 2 && line.contains(inner) {
            return true;
        }
    }
    line.to_lowercase().contains(&fragment.to_lowercase())
}

fn jsonl_lines_with_offset(path: &Path) -> Option<LineOffsetIter> {
    let mut file = File::open(path).ok()?;
    let mut magic = [0u8; 4];
    let n = file.read(&mut magic).ok()?;
    file.seek(SeekFrom::Start(0)).ok()?;
    let boxed: Box<dyn BufRead> = if n == 4 && magic == ZSTD_MAGIC {
        let dec = zstd::stream::read::Decoder::new(file).ok()?;
        Box::new(BufReader::new(dec))
    } else {
        Box::new(BufReader::new(file))
    };
    Some(LineOffsetIter {
        reader: boxed,
        offset: 0,
    })
}

struct LineOffsetIter {
    reader: Box<dyn BufRead>,
    offset: u64,
}

impl Iterator for LineOffsetIter {
    type Item = (u64, String);
    fn next(&mut self) -> Option<Self::Item> {
        let mut buf = Vec::new();
        let n = self.reader.read_until(b'\n', &mut buf).ok()?;
        if n == 0 {
            return None;
        }
        let start = self.offset;
        self.offset += n as u64;
        while buf.last().is_some_and(|b| *b == b'\n' || *b == b'\r') {
            buf.pop();
        }
        Some((start, String::from_utf8_lossy(&buf).into_owned()))
    }
}

/// 读 jsonl 解析成消息，最多解码 `cap` 字节；`own` 给定时只留这个 sessionId 的行（没有 sessionId 的行照留）
fn jsonl_messages(
    agent: &str,
    path: &Path,
    cap: usize,
    own: Option<&str>,
) -> Vec<sessions::ChatMessageDto> {
    let Some(reader) = jsonl_line_reader(path) else {
        return Vec::new();
    };
    let mut lines = Vec::new();
    let mut decoded = 0usize;
    for line in reader {
        decoded = decoded.saturating_add(line.len());
        let keep = match own {
            Some(own) => serde_json::from_str::<serde_json::Value>(&line)
                .ok()
                .and_then(|v| v.get("sessionId").and_then(|x| x.as_str()).map(|x| x == own))
                .unwrap_or(true),
            None => true,
        };
        if keep {
            lines.push(line);
        }
        if decoded >= cap {
            break;
        }
    }
    parse_session_lines(agent, &lines)
}

#[cfg(test)]
fn extract_jsonl_text(agent: &str, path: &Path) -> String {
    let (user, ai) = messages_to_texts(&jsonl_messages(agent, path, DECODE_CAP, None));
    format!("{user}\n{ai}")
}

fn jsonl_line_reader(path: &Path) -> Option<impl Iterator<Item = String>> {
    let mut file = File::open(path).ok()?;
    let mut magic = [0u8; 4];
    let n = file.read(&mut magic).ok()?;
    file.seek(SeekFrom::Start(0)).ok()?;
    let boxed: Box<dyn BufRead> = if n == 4 && magic == ZSTD_MAGIC {
        let dec = zstd::stream::read::Decoder::new(file).ok()?;
        Box::new(BufReader::new(dec))
    } else {
        Box::new(BufReader::new(file))
    };
    Some(boxed.split(b'\n').map_while(Result::ok).map(|bytes| {
        let s = String::from_utf8_lossy(&bytes);
        s.trim_end_matches('\r').to_string()
    }))
}

fn messages_to_texts(msgs: &[sessions::ChatMessageDto]) -> (String, String) {
    let (mut user, mut ai) = (String::new(), String::new());
    for m in msgs {
        let out = match m.role.as_str() {
            "user" => &mut user,
            "assistant" => &mut ai,
            _ => continue,
        };
        if out.len() >= TEXT_CAP {
            continue;
        }
        for b in &m.blocks {
            if b.kind != "text" {
                continue;
            }
            let t = b.text.trim();
            if t.is_empty() || is_injected_context_message(t) {
                continue;
            }
            out.push_str(t);
            out.push('\n');
        }
    }
    (cap_text(user), cap_text(ai))
}

fn cap_text(mut s: String) -> String {
    if s.len() > TEXT_CAP {
        let mut end = TEXT_CAP;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(title: &str, summary: &str, path: &str) -> SessionMetaDto {
        SessionMetaDto {
            agent: "claude-code".into(),
            session_id: "s1".into(),
            project_path: path.into(),
            cwd: Some(path.into()),
            title: Some(title.into()),
            created_at: None,
            updated_at: Some("2026-09-01T00:00:00Z".into()),
            file_path: "/tmp/s.jsonl".into(),
            token_usage: None,
            cli_version: None,
            pinned: false,
            archived: false,
            custom_title: None,
            tags: vec!["实验".into()],
            alive: true,
            chain_count: 1,
            workspace: None,
            step_name: Some("结果分析".into()),
            summary: Some(summary.into()),
            live: false,
            source: "cli".into(),
            internal: false,
            handoff_from_agent: None,
            handoff_from_session: None,
            task_id: None,
            task_name: None,
            provider: None,
            profile_id: None,
            forked_from: None,
            reader: false,
            reader_pdf: None,
            step_meta: Default::default(),
            relay: Default::default(),
            title_by_user: false,
        }
    }

    #[test]
    fn tokenize_splits_and_drops_short_ascii() {
        assert_eq!(
            tokenize("  消融  transformer,  a  IF  "),
            vec!["消融", "transformer", "if"]
        );
        assert_eq!(tokenize("酶"), vec!["酶"]);
        assert!(tokenize("   ，，  ").is_empty());
    }

    #[test]
    fn more_keywords_rank_higher_than_recency_tiebreak_only() {
        let a = meta("消融", "", "/p/alpha");
        let b = meta("别的", "", "/p/beta");
        let tokens = tokenize("消融 方差");
        let ph = vec!["消融 方差".to_string()];
        let (sa, _, ma) = score_session(&a, "我们做了消融实验，看方差变化", &tokens, &ph, &[]);
        let (sb, _, mb) = score_session(&b, "随便聊聊天气", &tokens, &ph, &[]);
        assert!(sa > sb, "{sa} vs {sb}");
        assert!(ma.contains(&"消融".to_string()));
        assert!(mb.is_empty() || !mb.contains(&"消融".to_string()) || sb < sa);
    }

    #[test]
    fn all_tokens_outscore_single_token() {
        let s = meta("笔记", "", "/p/x");
        let both = tokenize("消融 方差");
        let ph = vec!["消融 方差".to_string()];
        let (full, _, _) = score_session(&s, "消融实验的方差分析", &both, &ph, &[]);
        let (one, _, _) = score_session(&s, "只提了消融", &both, &ph, &[]);
        assert!(full > one, "{full} vs {one}");
    }

    #[test]
    fn title_beats_content_for_same_token() {
        let titled = meta("消融实验", "", "/p/x");
        let body = meta("闲聊", "", "/p/x");
        let tokens = tokenize("消融");
        let (st, _, _) = score_session(&titled, "没有这个词", &tokens, &[], &[]);
        let (sc, _, _) = score_session(&body, "正文里写了消融", &tokens, &[], &[]);
        assert!(st > sc, "标题命中应重于仅正文, {st} vs {sc}");
    }

    #[test]
    fn snippet_centers_on_keyword() {
        let text = "前面垫一些无关的话，然后说到消融实验设计，后面还有别的。";
        let sn = snippet_around(text, &["消融".into()], &[]).unwrap();
        assert!(sn.contains("消融"));
    }

    #[test]
    fn anchor_prefers_phrase_then_densest_window_over_first_single_char() {
        // 旧版取「任一词第一次出现」：开头一个「字」就把摘录和跳转带偏
        let text = format!(
            "开头随便说个字。{}后来要求整段回复超过 1500 字，并且分三节。",
            "中间垫话。".repeat(80)
        );
        let toks = tokenize("回复超 1500 字");
        let sn = snippet_around(&text, &toks, &parse_query("回复超 1500 字").anchor_phrases()).unwrap();
        assert!(sn.contains("回复超过 1500 字"), "{sn}");
        // 整句原样出现时锚在整句
        let lower = "abc 消融 xxx 方差 ... 消融方差分析".to_lowercase();
        let toks = tokenize("消融方差");
        assert_eq!(
            best_anchor(&lower, &toks, &[]),
            lower.find("消融方差")
        );
    }

    #[test]
    fn locate_lists_every_hit_in_order_and_picks_best() {
        let dir = std::env::temp_dir().join(format!("ccode-ss-all-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s.jsonl");
        let line = |role: &str, ts: &str, text: &str| {
            if role == "user" {
                format!(r#"{{"type":"user","timestamp":"{ts}","message":{{"role":"user","content":"{text}"}}}}"#)
            } else {
                format!(r#"{{"type":"assistant","timestamp":"{ts}","message":{{"content":[{{"type":"text","text":"{text}"}}]}}}}"#)
            }
        };
        let content = [
            line("user", "2026-10-01T00:00:01Z", "先聊别的"),
            line("assistant", "2026-10-01T00:00:02Z", "提到一次消融"),
            line("user", "2026-10-01T00:00:03Z", "消融实验的方差怎么算"),
            line("assistant", "2026-10-01T00:00:04Z", "只说方差"),
        ]
        .join("\n")
            + "\n";
        std::fs::write(&file, &content).unwrap();
        let r = locate_all("claude-code", &file.to_string_lossy(), "消融 方差");
        assert_eq!(r.matches.len(), 3, "每条命中的消息都列出来");
        let ts: Vec<_> = r.matches.iter().map(|m| m.timestamp.clone().unwrap()).collect();
        assert!(ts.windows(2).all(|w| w[0] < w[1]), "按对话先后顺序");
        assert_eq!(r.best, Some(1), "两个词都有的那条最先看");
        let offs: Vec<u64> = r.matches.iter().map(|m| m.around.unwrap()).collect();
        assert!(offs.windows(2).all(|w| w[0] < w[1]), "每处各自定位到自己的行");
        assert!(r.matches[1].snippet.as_deref().unwrap().contains("消融实验的方差"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn snippet_survives_case_folding_that_changes_byte_length() {
        // İ 小写后多一个字节、K（开尔文号）少两个：命中位置不得错切到「字」中间
        let text = format!("{}回复超 1500 字的说明", "İK".repeat(30));
        let sn = snippet_around(&text, &["字".into()], &[]).unwrap();
        assert!(sn.contains("1500 字"), "{sn}");
    }

    fn indexed_conn(files: &[(&str, &str)]) -> (Connection, Vec<SessionMetaDto>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("ccode-ss-idx-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut metas = Vec::new();
        for (id, body) in files {
            let f = dir.join(format!("{id}.jsonl"));
            std::fs::write(&f, body).unwrap();
            let mut m = meta("t", "", "/p/x");
            m.session_id = (*id).into();
            m.file_path = f.to_string_lossy().into_owned();
            metas.push(m);
        }
        let mut conn = Connection::open_in_memory().unwrap();
        ensure_schema(&conn).unwrap();
        assert_eq!(refresh_index(&mut conn, &metas, None), 0);
        (conn, metas, dir)
    }

    fn user_line(text: &str) -> String {
        format!(r#"{{"type":"user","message":{{"role":"user","content":"{text}"}}}}"#) + "\n"
    }

    #[test]
    fn fts_index_finds_short_long_and_ascii_tokens() {
        let (conn, _, dir) = indexed_conn(&[
            ("s1", &user_line("我们做了消融实验，回复超过 1500 字，调 web_search 参数")),
            ("s2", &user_line("随便聊聊天气")),
        ]);
        for tok in ["消融", "消融实验", "1500", "web_search", "回复超过 1500 字"] {
            let t = tok.to_string();
            let hits = load_candidate_texts(&conn, &[&t], None).unwrap();
            assert!(
                hits.contains_key(&("claude-code".to_string(), "s1".to_string())),
                "{tok} 应命中 s1"
            );
            assert!(!hits.contains_key(&("claude-code".to_string(), "s2".to_string())));
        }
        let none = "量子纠缠".to_string();
        assert!(load_candidate_texts(&conn, &[&none], None).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn index_has_no_96kb_cap_and_drops_vanished_sessions() {
        // 旧版只存前 96KB：长对话后半段搜不到
        let mut body = user_line(&"前面的话".repeat(40_000));
        body.push_str(&user_line("最后才提到的关键词"));
        let (mut conn, metas, dir) = indexed_conn(&[("long", &body), ("gone", &user_line("x"))]);
        let t = "最后才提到".to_string();
        assert_eq!(load_candidate_texts(&conn, &[&t], None).unwrap().len(), 1);
        // 列表里没有了（删除、并进接续链）的对话，索引行随之清掉
        let keep: Vec<SessionMetaDto> = metas.into_iter().filter(|m| m.session_id == "long").collect();
        refresh_index(&mut conn, &keep, None);
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_search_doc", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn single_char_tokens_do_not_drive_candidates_when_longer_exist() {
        let toks = tokenize("回复超 1500 字");
        let driving: Vec<&String> = driving_tokens(&toks);
        assert_eq!(driving, vec!["回复超", "1500"]);
        let only = tokenize("酶");
        assert_eq!(driving_tokens(&only), vec!["酶"], "全是单字时单字照样驱动");
    }

    /// 与前端 parseSearchQuery 共读 tests/fixtures/session-search-query.json，改语法先改夹具
    #[test]
    fn parse_query_matches_shared_fixture() {
        let doc: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/session-search-query.json")).unwrap();
        let mut failures = Vec::new();
        for c in doc["cases"].as_array().unwrap() {
            let q = c["query"].as_str().unwrap();
            let e = &c["expect"];
            let strs = |k: &str| -> Vec<String> {
                e[k].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect()
            };
            let pq = parse_query(q);
            let role = pq.role.map(|r| match r {
                RoleFilter::User => "user",
                RoleFilter::Ai => "ai",
            });
            let got = (&pq.tokens, &pq.phrases, &pq.agents, role, pq.after.as_deref(), pq.before.as_deref());
            let want = (
                &strs("tokens"),
                &strs("phrases"),
                &strs("agents"),
                e["role"].as_str(),
                e["after"].as_str(),
                e["before"].as_str(),
            );
            if got != want {
                failures.push(format!("{q:?}\n  实际 {got:?}\n  夹具 {want:?}"));
            }
        }
        assert!(failures.is_empty(), "与夹具不一致：\n{}", failures.join("\n"));
    }

    #[test]
    fn free_text_excludes_quotes_and_filters() {
        let pq = parse_query(r#"agent:Claude 角色：我 after:2026-10 "回复 超过" 「1500 字」 消融 http://x.y"#);
        assert_eq!(pq.free, "消融 http://x.y", "认不出的 x:y 当普通词");
    }

    #[test]
    fn filters_and_required_phrase_apply() {
        let mut s = meta("t", "", "/p/x");
        s.agent = "codex".into();
        s.updated_at = Some("2026-10-15T04:00:00Z".into());
        assert!(session_passes(&s, &parse_query("agent:codex x")));
        assert!(!session_passes(&s, &parse_query("agent:claude x")));
        assert!(session_passes(&s, &parse_query("after:2026-10 before:2026-10 x")));
        assert!(!session_passes(&s, &parse_query("after:2026-11 x")));
        assert!(!session_passes(&s, &parse_query("before:2026-09 x")));
        // 引号整句必须原样出现
        let pq = parse_query(r#""消融实验" 方差"#);
        let (hit, _, _) = score_session(&s, "做了消融实验，看方差", &pq.tokens, &pq.anchor_phrases(), &pq.phrases);
        let (miss, _, _) = score_session(&s, "消融 和 实验 分开说，看方差", &pq.tokens, &pq.anchor_phrases(), &pq.phrases);
        assert!(hit > 0);
        assert_eq!(miss, 0);
    }

    #[test]
    fn role_filter_limits_candidates_and_locate() {
        let body = user_line("我问的是消融实验")
            + r#"{"type":"assistant","message":{"content":[{"type":"text","text":"回复里也说消融实验"}]}}"#
            + "\n";
        let (conn, metas, dir) = indexed_conn(&[("s1", &body)]);
        let t = "消融实验".to_string();
        let user = load_candidate_texts(&conn, &[&t], Some(RoleFilter::User)).unwrap();
        assert!(user.values().all(|v| !v.contains("回复里")), "只取用户那一列");
        let r = locate_all("claude-code", &metas[0].file_path, "消融实验 role:ai");
        assert_eq!(r.matches.len(), 1);
        assert_eq!(r.matches[0].role, "assistant");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn trigram_query_ands_all_trigrams() {
        assert_eq!(fts_trigram_query("1500"), r#""150" AND "500""#);
        assert_eq!(fts_trigram_query("回复超"), r#""回复超""#);
        assert_eq!(fts_trigram_query(r#"a"bc"#), r#""a""b" AND """bc""#);
    }

    #[test]
    fn extract_jsonl_keeps_user_and_assistant_text() {
        let dir = std::env::temp_dir().join(format!("ccode-ss-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s.jsonl");
        std::fs::write(
            &file,
            concat!(
                r#"{"type":"user","message":{"role":"user","content":"帮我看看消融实验"}}"#,
                "\n",
                r#"{"type":"assistant","message":{"content":[{"type":"text","text":"可以对比去掉模块后的方差"}]}}"#,
                "\n",
                r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"不该进索引"}]}}"#,
                "\n",
            ),
        )
        .unwrap();
        let text = extract_jsonl_text("claude-code", &file);
        assert!(text.contains("消融实验"));
        assert!(text.contains("方差"));
        assert!(!text.contains("不该进索引"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn locate_jsonl_points_at_matching_line() {
        let dir = std::env::temp_dir().join(format!("ccode-ss-loc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s.jsonl");
        let pad = format!(
            "{}\n",
            r#"{"type":"user","message":{"role":"user","content":"前面垫话"}}"#
        )
        .repeat(20);
        let hit = r#"{"type":"user","timestamp":"2026-09-02T01:00:00Z","message":{"role":"user","content":"帮我看看消融实验"}}"#;
        let content = format!("{pad}{hit}\n");
        std::fs::write(&file, &content).unwrap();
        let expect = content.find(hit).unwrap() as u64;
        let found = locate_jsonl("claude-code", &file, &parse_query("消融"));
        assert_eq!(found.len(), 1);
        let loc = &found[0];
        assert_eq!(loc.around, Some(expect));
        assert_eq!(loc.role, "user");
        assert_eq!(loc.timestamp.as_deref(), Some("2026-09-02T01:00:00Z"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn locate_jsonl_kimi_loop_events_needs_full_parse() {
        let dir = std::env::temp_dir().join(format!("ccode-ss-kimi-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("wire.jsonl");
        let lines = [
            r#"{"type":"metadata","protocol_version":"1.4","created_at":1785307071000}"#,
            r#"{"type":"turn.prompt","input":[{"type":"text","text":"跑一下测试"}],"origin":{"kind":"user"},"time":1785307072000}"#,
            r#"{"type":"context.append_loop_event","event":{"type":"step.begin","step":1},"time":1785307072100}"#,
            r#"{"type":"context.append_loop_event","event":{"type":"content.part","part":{"type":"think","think":"先想"}},"time":1785307072200}"#,
            r#"{"type":"context.append_loop_event","event":{"type":"content.part","part":{"type":"text","text":"我来跑 web_search 参数"}},"time":1785307072300}"#,
            r#"{"type":"context.append_loop_event","event":{"type":"step.end","usage":{"inputOther":500,"output":60}},"time":1785307072600}"#,
        ];
        let mut content = String::new();
        let mut hit_at = 0u64;
        for (i, line) in lines.iter().enumerate() {
            if i == 4 {
                hit_at = content.len() as u64;
            }
            content.push_str(line);
            content.push('\n');
        }
        std::fs::write(&file, &content).unwrap();
        let found = locate_jsonl("kimi", &file, &parse_query("web"));
        let loc = found.first().expect("kimi 流式正文应能定位");
        assert_eq!(loc.around, Some(hit_at));
        assert_eq!(loc.role, "assistant");
        assert!(loc.timestamp.is_some());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn prune_orphans_removes_deleted_sessions_optimizes_fts_and_preserves_live() {
        let (conn, _metas, dir) = indexed_conn(&[
            ("live-1", &user_line("消融实验第一轮")),
            ("live-2", &user_line("催化剂稳定性评估")),
            ("orphan-1", &user_line("已删除会话里的消融实验")),
        ]);
        let live: HashSet<(String, String)> = [
            ("claude-code".into(), "live-1".into()),
            ("claude-code".into(), "live-2".into()),
        ]
        .into_iter()
        .collect();
        let deleted = prune_orphans_in(&conn, &live, true).unwrap();
        assert_eq!(deleted, 1);

        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_search_doc", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 2, "存活会话必须原样保留");

        let kw = "消融实验".to_string();
        let hits = load_candidate_texts(&conn, &[&kw], None).unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits.contains_key(&("claude-code".into(), "live-1".into())));

        // FTS5 完整性自检必须通过
        conn.execute_batch("INSERT INTO session_search_fts(session_search_fts) VALUES('integrity-check');")
            .unwrap();
        // 再次调用零删除
        assert_eq!(prune_orphans_in(&conn, &live, true).unwrap(), 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn prune_orphans_skips_when_live_set_is_empty() {
        let (mut conn, _metas, dir) = indexed_conn(&[
            ("s1", &user_line("重要文献检索")),
            ("s2", &user_line("实验数据对比")),
        ]);
        let empty: HashSet<(String, String)> = HashSet::new();
        assert_eq!(prune_orphans_in(&conn, &empty, true).unwrap(), 0);
        assert_eq!(refresh_index(&mut conn, &[], None), 0);
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_search_doc", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 2, "扫描返回空集合时绝不能清空已有全文索引");
        std::fs::remove_dir_all(&dir).ok();
    }
}
