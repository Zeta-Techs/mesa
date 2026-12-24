//! 会话正文「现在这条线」：把前段接上、把已经撤掉的轮次剔掉，再交给分页与解析（2026-12-24 本机假网关实测各家落盘）。
//!
//! 会话文件只增不改，退回去重说之后，文件里还留着撤掉的那几轮：
//! - Claude Code / CodeBuddy：没有标记，只是下一句的父节点指回了更早处——退回之后、发下一句之前文件里看不出来，
//!   由 Mesa 先遮住（`hide_until_next`），那个 CLI 进程一退就不再遮：它自己接回时也不认得这次退回。
//! - Qwen Code：写一行 `subtype: rewind`，父节点指回更早处。
//! - Codex 0.180 起：退回、分叉都另写一个文件，前面的历史只存引用（`session_meta.history_base`：哪个文件、到第几字节）。
//!   文件名是 `rollout-<时间>-<线程号>[_<段号>].jsonl`，引用里写的是段号（第一段就是线程号）。
//! - Grok 直接改写 `chat_history.jsonl`，不用管。

use super::*;
use std::io::{BufRead, BufReader};

#[derive(Clone, Copy, Debug, PartialEq)]
struct Span {
    /// 0 = 这个文件本身，其余是 Codex 引用的前段
    source: usize,
    from: u64,
    len: u64,
}

pub(super) struct Body {
    pub file: Box<dyn ReadSeek>,
    pub len: u64,
    spans: Vec<Span>,
}

impl Body {
    /// 本文件里的字节位置 → 拼好之后的位置（搜索命中给的是前者）；落在撤掉的那段里就取它后面第一处
    pub fn place(&self, at: u64) -> u64 {
        let mut base = 0;
        for s in &self.spans {
            if s.source == 0 && at < s.from + s.len {
                return base + at.saturating_sub(s.from);
            }
            base += s.len;
        }
        self.len
    }
}

/// 几段拼成一个能随便跳读的正文
struct Joined {
    sources: Vec<Box<dyn ReadSeek>>,
    spans: Vec<Span>,
    len: u64,
    pos: u64,
}

impl Read for Joined {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let mut at = self.pos;
        for s in &self.spans {
            if at < s.len {
                let want = (buf.len() as u64).min(s.len - at) as usize;
                let src = &mut self.sources[s.source];
                src.seek(SeekFrom::Start(s.from + at))?;
                let got = src.read(&mut buf[..want])?;
                self.pos += got as u64;
                return Ok(got);
            }
            at -= s.len;
        }
        Ok(0)
    }
}

impl Seek for Joined {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let at = match to {
            SeekFrom::Start(n) => n as i64,
            SeekFrom::End(n) => self.len as i64 + n,
            SeekFrom::Current(n) => self.pos as i64 + n,
        };
        self.pos = u64::try_from(at).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        Ok(self.pos)
    }
}

pub(super) fn open(agent: &str, path: &Path) -> Result<Body, String> {
    let (file, own_len) = open_session_body(path)?;
    let mut spans = kept(undone(agent, path, own_len), own_len);
    let mut sources = vec![file];
    if agent == "codex" {
        let mut front = Vec::new();
        for (base, end) in codex_bases(path) {
            let Ok((mut f, len)) = open_session_body(&base) else { break };
            // 引用停在换行符前面，拼的时候要带上它，不然两行连成一行
            let mut next = [0u8; 1];
            let end = end.min(len);
            let newline = f.seek(SeekFrom::Start(end)).and_then(|_| f.read(&mut next)).is_ok_and(|n| n == 1 && next[0] == b'\n');
            front.push(Span { source: sources.len(), from: 0, len: end + u64::from(newline) });
            sources.push(f);
        }
        front.reverse();
        front.append(&mut spans);
        spans = front;
    }
    let len = spans.iter().map(|s| s.len).sum();
    let file = match sources.len() {
        1 if spans.len() == 1 && spans[0].from == 0 => sources.remove(0),
        _ => Box::new(Joined { sources, spans: spans.clone(), len, pos: 0 }),
    };
    Ok(Body { file, len, spans })
}

/// 整份正文的行
pub(super) fn lines(agent: &str, path: &Path) -> Option<Vec<String>> {
    let body = open(agent, path).ok()?;
    let mut bytes = Vec::new();
    body.file.take(body.len).read_to_end(&mut bytes).ok()?;
    Some(to_lines(&String::from_utf8_lossy(&bytes)))
}

/// 撤掉的区间 → 留下的区间
fn kept(mut undone: Vec<(u64, u64)>, len: u64) -> Vec<Span> {
    undone.sort_unstable();
    let mut out = Vec::new();
    let mut at = 0;
    for (from, to) in undone {
        if from.min(len) > at {
            out.push(Span { source: 0, from: at, len: from.min(len) - at });
        }
        at = at.max(to.min(len));
    }
    if at < len || out.is_empty() {
        out.push(Span { source: 0, from: at, len: len - at });
    }
    out
}

// ===== Codex：前段在哪 =====

fn codex_name_matches(path: &Path, id: &str) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let stem = name.strip_suffix(".jsonl.zst").or_else(|| name.strip_suffix(".jsonl")).unwrap_or("");
    stem.strip_suffix(id).is_some_and(|rest| rest.ends_with(['-', '_']))
}

/// 这个文件的历史接在谁后面：(段号, 到第几字节)
fn codex_base_ref(path: &Path) -> Option<(String, u64)> {
    type Refs = HashMap<PathBuf, Option<(String, u64)>>;
    static REFS: OnceLock<Mutex<Refs>> = OnceLock::new();
    let refs = REFS.get_or_init(Default::default);
    if let Some(hit) = refs.lock().ok()?.get(path) {
        return hit.clone();
    }
    // 首行是 session_meta，写完就不再变；还没写完整的不记，下次再读
    let head = read_head_only(path, 256 * 1024)?;
    let meta = serde_json::from_str::<Value>(head.first()?).ok()?;
    let base = meta.pointer("/payload/history_base").and_then(|b| {
        Some((get_str(b, "thread_id")?.to_string(), b.get("end_byte_offset")?.as_u64()?))
    });
    refs.lock().ok()?.insert(path.to_path_buf(), base.clone());
    base
}

/// 段号对应的文件：找到过的记着，对话每次刷新都要问
fn codex_segment(near: &Path, id: &str) -> Option<PathBuf> {
    static FOUND: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    let found = FOUND.get_or_init(Default::default);
    let known = found.lock().ok()?.get(id).filter(|p| p.is_file()).cloned();
    if known.is_some() {
        return known;
    }
    let file = find_codex_segment(near, id)?;
    found.lock().ok()?.insert(id.to_string(), file.clone());
    Some(file)
}

/// 多半就在旁边，否则翻整个 sessions / archived_sessions
fn find_codex_segment(near: &Path, id: &str) -> Option<PathBuf> {
    if !is_uuid_like(id) {
        return None;
    }
    let dir = near.parent()?;
    let beside = fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).find(|p| codex_name_matches(p, id));
    if beside.is_some() {
        return beside;
    }
    let home = near.ancestors().find(|p| p.file_name().is_some_and(|n| n == "sessions" || n == "archived_sessions"))?.parent()?;
    let mut files = Vec::new();
    for root in ["sessions", "archived_sessions"] {
        collect_files(&home.join(root), 5, &mut files);
    }
    files.into_iter().find(|p| codex_name_matches(p, id))
}

/// 一路往前接，近的在前
fn codex_bases(path: &Path) -> Vec<(PathBuf, u64)> {
    let mut out: Vec<(PathBuf, u64)> = Vec::new();
    let mut cur = path.to_path_buf();
    while let Some((id, end)) = codex_base_ref(&cur) {
        let Some(file) = codex_segment(&cur, &id) else { break };
        if file == path || out.len() >= 64 || out.iter().any(|(p, _)| *p == file) {
            break;
        }
        out.push((file.clone(), end));
        cur = file;
    }
    out
}

/// 最早那一段：退回过的对话列表标题要取它的第一句
pub(super) fn codex_first_segment(path: &Path) -> Option<PathBuf> {
    codex_bases(path).pop().map(|(p, _)| p)
}

/// 删 Codex 对话之前：别的对话是从它分出去的，历史只存了引用，删了那边就打不开了
pub(super) fn codex_fork_needs(member_ids: &[String]) -> Result<(), String> {
    let forks: Vec<String> = read_session_forks()
        .into_iter()
        .filter(|(agent, child, parent)| agent == "codex" && member_ids.contains(parent) && !member_ids.contains(child))
        .map(|(_, child, _)| child)
        .collect();
    match codex_member_files(&forks).iter().any(|f| codex_base_ref(f).is_some()) {
        true => Err("有对话是从它分叉出去的，还要用它的历史；先删掉分叉出去的那段，再删这段".into()),
        false => Ok(()),
    }
}

// ===== Claude / CodeBuddy / Qwen：哪几轮撤掉了 =====

#[derive(Deserialize)]
struct Link {
    #[serde(rename = "type")]
    kind: Option<String>,
    subtype: Option<Value>,
    uuid: Option<String>,
    #[serde(rename = "parentUuid")]
    parent_uuid: Option<String>,
    id: Option<Value>,
    #[serde(rename = "parentId")]
    parent_id: Option<Value>,
}

/// 是不是人说的一句（工具结果、支线、CLI 自己塞的不算）
fn is_prompt(agent: &str, v: &Value) -> bool {
    let is = |k: &str| v.get(k).and_then(Value::as_bool) == Some(true);
    match agent {
        "codebuddy" => get_str(v, "type") == Some("message") && get_str(v, "role") == Some("user"),
        "codex" => {
            get_str(v, "type") == Some("response_item")
                && v.pointer("/payload/type").and_then(Value::as_str) == Some("message")
                && v.pointer("/payload/role").and_then(Value::as_str) == Some("user")
        }
        "grok" => {
            get_str(v, "type") == Some("user")
                && (v.get("prompt_index").is_some() || get_str(v, "synthetic_reason") == Some("interjection"))
        }
        // Claude 把途中插进去的话记成附件行；后台通知等也是这种行，由 `said` 筛掉
        "claude-code" if get_str(v, "type") == Some("attachment") => {
            v.pointer("/attachment/type").and_then(Value::as_str) == Some("queued_command")
        }
        _ => {
            get_str(v, "type") == Some("user")
                && !is("isSidechain")
                && !is("isMeta")
                && !is("isCompactSummary")
                && !v
                    .pointer("/message/content")
                    .and_then(Value::as_array)
                    .is_some_and(|a| a.iter().any(|b| get_str(b, "type") == Some("tool_result")))
        }
    }
}

/// 一份文件看到哪了：只往后接着看，几十 MB 的对话不会每次刷新都重读
#[derive(Default)]
struct Scan {
    upto: u64,
    /// `upto` 前面几个字节：文件被改写过（会话瘦身）就从头来
    tail: Vec<u8>,
    /// 条目编号 → 那一行结束的位置
    ends: HashMap<String, u64>,
    prompts: Vec<u64>,
    compacted: bool,
    undone: Vec<(u64, u64)>,
}

impl Scan {
    fn feed(&mut self, agent: &str, line: &[u8], start: u64, end: u64) {
        let Ok(link) = serde_json::from_slice::<Link>(line) else { return };
        let text = |v: Option<Value>| v.and_then(|v| v.as_str().map(String::from));
        let (id, parent) = match agent {
            "codebuddy" => (text(link.id), text(link.parent_id)),
            _ => (link.uuid, link.parent_uuid),
        };
        let kind = link.kind.as_deref().unwrap_or("");
        let subtype = link.subtype.as_ref().and_then(Value::as_str).unwrap_or("");
        self.compacted |= subtype == "compact_boundary" || kind == "summary";
        let prompt = matches!(kind, "user" | "message") && serde_json::from_slice::<Value>(line).is_ok_and(|v| is_prompt(agent, &v));
        let marker = agent == "qwen" && subtype == "rewind";
        // Qwen 有明确标记，其余两家看「这一句接在哪」
        if marker || (prompt && agent != "qwen") {
            let back_to = match &parent {
                Some(p) => self.ends.get(p).copied(),
                // 没有父节点 = 从头说起；压缩过的对话也会这样接、老格式的行没有编号，分不清就不动
                None => (id.is_some() && !self.compacted).then_some(0),
            };
            let first = back_to.and_then(|at| self.prompts.iter().copied().find(|p| *p >= at));
            if let Some(first) = first {
                self.undone.push((first, start));
                self.prompts.retain(|p| *p < first);
            }
        }
        if prompt {
            self.prompts.push(start);
        }
        if let Some(id) = id {
            self.ends.insert(id, end);
        }
    }

    fn read(&mut self, agent: &str, path: &Path, len: u64) -> std::io::Result<()> {
        let mut file = fs::File::open(path)?;
        if self.upto > 0 {
            let mut now = vec![0u8; self.tail.len()];
            let same = self.upto <= len
                && file.seek(SeekFrom::Start(self.upto - now.len() as u64)).is_ok()
                && file.read_exact(&mut now).is_ok()
                && now == self.tail;
            if !same {
                *self = Scan::default();
            }
        }
        file.seek(SeekFrom::Start(self.upto))?;
        let mut reader = BufReader::new(file.take(len - self.upto));
        let mut line = Vec::new();
        loop {
            line.clear();
            let n = reader.read_until(b'\n', &mut line)? as u64;
            // 没写完的最后一行留到下次
            if n == 0 || line.last() != Some(&b'\n') {
                return Ok(());
            }
            let start = self.upto;
            self.feed(agent, &line, start, start + n);
            self.upto = start + n;
            self.tail = line[line.len().saturating_sub(64)..].to_vec();
        }
    }
}

struct Hidden {
    path: PathBuf,
    range: (u64, u64),
    alive: Box<dyn Fn() -> bool + Send>,
}

fn hidden() -> &'static Mutex<Vec<Hidden>> {
    static H: OnceLock<Mutex<Vec<Hidden>>> = OnceLock::new();
    H.get_or_init(Default::default)
}

/// Claude / CodeBuddy 退回之后、发下一句之前先遮住 `from` 往后已有的内容；`alive` 说那个 CLI 进程还在不在
pub(crate) fn hide_until_next(path: &Path, from: u64, alive: Box<dyn Fn() -> bool + Send>) {
    let to = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if let Ok(mut list) = hidden().lock() {
        list.retain(|h| (h.alive)());
        list.push(Hidden { path: path.to_path_buf(), range: (from, to), alive });
    }
}

fn undone(agent: &str, path: &Path, len: u64) -> Vec<(u64, u64)> {
    if !matches!(agent, "claude-code" | "codebuddy" | "qwen") {
        return Vec::new();
    }
    static SCANS: OnceLock<Mutex<HashMap<PathBuf, Scan>>> = OnceLock::new();
    let scans = SCANS.get_or_init(Default::default);
    // 拿出来再读：读大文件时不占着锁
    let mut scan = scans.lock().ok().and_then(|mut m| m.remove(path)).unwrap_or_default();
    let read = scan.read(agent, path, len);
    let mut out = scan.undone.clone();
    if read.is_ok() {
        if let Ok(mut m) = scans.lock() {
            if m.len() >= 32 {
                m.clear();
            }
            m.insert(path.to_path_buf(), scan);
        }
    }
    if let Ok(mut list) = hidden().lock() {
        list.retain(|h| (h.alive)());
        out.extend(list.iter().filter(|h| crate::paths::same_path(&h.path.to_string_lossy(), &path.to_string_lossy())).map(|h| h.range));
    }
    out
}

// ===== 退回到哪一句 =====

pub(crate) struct PromptRef {
    /// 这家回退时认的编号：Claude 行 uuid、CodeBuddy 条目 id、Qwen promptId、Codex 回合 id、Grok 第几句
    pub key: String,
    /// 在文件里的位置
    pub at: u64,
    /// 生成途中插进去的：和前面那句同一轮，没法单独退
    pub mid_turn: bool,
}

/// 比对用：去掉空白，太长的只看前面
fn squash(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).take(400).collect()
}

/// 界面上的那一句在会话文件里是哪一条；返回它和它之后的每一句。`later_same` = 后面还有几句一模一样的
pub(crate) fn prompts_from(
    agent: &str,
    path: &Path,
    text: &str,
    message_id: Option<&str>,
    later_same: usize,
) -> Result<Vec<PromptRef>, String> {
    let path = if agent == "grok" { path.with_file_name("chat_history.jsonl") } else { path.to_path_buf() };
    let body = open(agent, &path)?;
    let spans = body.spans.clone();
    let physical = |at: u64| {
        let mut left = at;
        for s in &spans {
            if left < s.len {
                return s.from + left;
            }
            left -= s.len;
        }
        at
    };
    let mut reader = BufReader::new(body.file.take(body.len));
    let (mut at, mut turn) = (0u64, String::new());
    let mut list: Vec<PromptRef> = Vec::new();
    let mut hits = Vec::new();
    let mut by_id = None;
    let want = squash(text);
    let mut raw = Vec::new();
    loop {
        raw.clear();
        let n = reader.read_until(b'\n', &mut raw).map_err(|e| format!("读取会话失败: {e}"))? as u64;
        if n == 0 {
            break;
        }
        let start = at;
        at += n;
        let Ok(v) = serde_json::from_slice::<Value>(&raw) else { continue };
        if agent == "codex" {
            if let Some(t) = v.pointer("/payload/turn_id").and_then(Value::as_str) {
                turn = t.to_string();
            }
        }
        if !is_prompt(agent, &v) {
            continue;
        }
        let Some((said, id)) = said(agent, &raw) else { continue };
        let key = match agent {
            "claude-code" if get_str(&v, "type") == Some("attachment") => None,
            "claude-code" => get_str(&v, "uuid").map(String::from),
            "codebuddy" => get_str(&v, "id").map(String::from),
            "qwen" => get_str(&v, "promptId").map(String::from),
            "grok" => v.get("prompt_index").and_then(Value::as_u64).map(|n| n.to_string()),
            _ => v
                .pointer("/payload/internal_chat_message_metadata_passthrough/turn_id")
                .and_then(Value::as_str)
                .map(String::from)
                .or((!turn.is_empty()).then(|| turn.clone())),
        };
        // Claude、Qwen、Grok 途中插进去的话没有能用的编号，归到它所在的那一轮
        let Some(key) = key.or_else(|| list.last().map(|p| p.key.clone())) else { continue };
        if squash(&said) == want {
            hits.push(list.len());
        }
        if message_id.is_some() && id.as_deref() == message_id {
            by_id = Some(list.len());
        }
        let mid_turn = list.iter().any(|p| p.key == key);
        list.push(PromptRef { key, at: physical(start), mid_turn });
    }
    let by_text = || hits.len().checked_sub(later_same + 1).map(|i| hits[i]);
    match by_id.or_else(by_text) {
        Some(i) => Ok(list.split_off(i)),
        None => Err("在会话记录里没对上这一句，对话没有改动".into()),
    }
}

/// 这一行里人说的话（与界面上同一套解析、脱敏）和消息编号
fn said(agent: &str, raw: &[u8]) -> Option<(String, Option<String>)> {
    let line = [String::from_utf8_lossy(raw).trim_end().to_string()];
    let mut msgs = match agent {
        "grok" => mesa_session_parse::grok::parse_grok_history(&line),
        _ => parse_session_lines(agent, &line),
    };
    redact_conversation(&mut msgs);
    let m = msgs.into_iter().find(|m| m.role == "user")?;
    let text = m.blocks.iter().filter(|b| b.kind == "text").map(|b| b.text.as_str()).collect::<Vec<_>>().join("\n");
    Some((text, m.id))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("ccode-body-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Tmp(dir)
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write(dir: &Path, name: &str, lines: &[Value]) -> PathBuf {
        let p = dir.join(name);
        fs::write(&p, lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
        p
    }

    fn texts(agent: &str, path: &Path) -> Vec<String> {
        parse_session_lines(agent, &lines(agent, path).unwrap())
            .iter()
            .map(|m| m.blocks.iter().map(|b| b.text.as_str()).collect::<String>())
            .collect()
    }

    fn claude(kind: &str, id: &str, parent: Option<&str>, text: &str) -> Value {
        let content = if kind == "user" { json(text) } else { serde_json::json!([{ "type": "text", "text": text }]) };
        serde_json::json!({ "parentUuid": parent, "isSidechain": false, "type": kind, "uuid": id,
            "message": { "role": kind, "content": content }, "timestamp": "2026-12-24T02:47:45.887Z" })
    }

    fn json(text: &str) -> Value {
        Value::String(text.into())
    }

    /// Claude 2.1.357 实录：退回后再说的那句，父节点指回更早处，撤掉的几行还在文件里
    #[test]
    fn claude_drops_undone_turns_by_parent() {
        let dir = Tmp::new();
        let mut rows = vec![
            claude("user", "u1", None, "第一句"),
            claude("assistant", "a1", Some("u1"), "答一"),
            claude("user", "u2", Some("a1"), "第二句"),
            claude("assistant", "a2", Some("u2"), "答二"),
        ];
        let p = write(dir.0.as_path(), "s.jsonl", &rows);
        assert_eq!(texts("claude-code", &p), ["第一句", "答一", "第二句", "答二"]);
        rows.push(claude("user", "u3", Some("a1"), "换个说法"));
        rows.push(claude("assistant", "a3", Some("u3"), "答三"));
        // 同一个文件接着写：从上次看到的地方往后看
        write(dir.0.as_path(), "s.jsonl", &rows);
        assert_eq!(texts("claude-code", &p), ["第一句", "答一", "换个说法", "答三"]);
        // 退到第一句：没有父节点
        rows.push(claude("user", "u4", None, "重来"));
        write(dir.0.as_path(), "s.jsonl", &rows);
        assert_eq!(texts("claude-code", &p), ["重来"]);
        // 文件被改写成别的内容：从头看
        write(dir.0.as_path(), "s.jsonl", &rows[..2]);
        assert_eq!(texts("claude-code", &p), ["第一句", "答一"]);
    }

    /// 并行工具、压缩后接着说都不是退回
    #[test]
    fn claude_keeps_tool_results_and_compacted_turns() {
        let dir = Tmp::new();
        let tool = |id: &str, parent: &str| {
            serde_json::json!({ "parentUuid": parent, "type": "user", "uuid": id, "message": { "role": "user",
                "content": [{ "type": "tool_result", "tool_use_id": id, "content": "ok" }] } })
        };
        let rows = [
            claude("user", "u1", None, "一"),
            claude("assistant", "a1", Some("u1"), "甲"),
            claude("assistant", "a2", Some("a1"), "乙"),
            tool("t1", "a1"),
            tool("t2", "a2"),
            serde_json::json!({ "type": "system", "subtype": "compact_boundary", "uuid": "c", "parentUuid": null }),
            claude("user", "u2", None, "二"),
        ];
        let p = write(dir.0.as_path(), "s.jsonl", &rows);
        assert_eq!(undone("claude-code", &p, fs::metadata(&p).unwrap().len()), []);
    }

    /// CodeBuddy 2.191.5、Qwen 0.31.0 实录的形状
    #[test]
    fn codebuddy_and_qwen_drop_undone_turns() {
        let dir = Tmp::new();
        let cb = |id: &str, parent: Option<&str>, role: &str, text: &str| {
            let kind = if role == "user" { "input_text" } else { "output_text" };
            serde_json::json!({ "id": id, "parentId": parent, "timestamp": 1798084796531i64, "type": "message", "role": role,
                "content": [{ "type": kind, "text": text }] })
        };
        let rows = [cb("1", None, "user", "一"), cb("2", Some("1"), "assistant", "甲"), cb("3", Some("2"), "user", "二"),
            cb("4", Some("3"), "assistant", "乙"), cb("5", Some("2"), "user", "三")];
        assert_eq!(texts("codebuddy", &write(dir.0.as_path(), "c.jsonl", &rows)), ["一", "甲", "三"]);
        let q = |id: &str, parent: Option<&str>, kind: &str, text: &str| {
            let role = if kind == "user" { "user" } else { "model" };
            serde_json::json!({ "uuid": id, "parentUuid": parent, "type": kind, "timestamp": "2026-12-24T03:59:56.311Z",
                "message": { "role": role, "parts": [{ "text": text }] }, "promptId": format!("p{id}") })
        };
        let rows = [q("1", None, "user", "一"), q("2", Some("1"), "assistant", "甲"), q("3", Some("2"), "user", "二"),
            q("4", Some("3"), "assistant", "乙"),
            serde_json::json!({ "uuid": "5", "parentUuid": "2", "type": "system", "subtype": "rewind", "systemPayload": { "truncatedCount": 2 } }),
            serde_json::json!({ "uuid": "6", "parentUuid": "5", "type": "system", "subtype": "x" }),
            q("7", Some("6"), "user", "三")];
        assert_eq!(texts("qwen", &write(dir.0.as_path(), "q.jsonl", &rows)), ["一", "甲", "三"]);
    }

    fn codex_line(text: &str, turn: &str) -> Value {
        serde_json::json!({ "timestamp": "2026-12-24T04:00:31.746Z", "type": "response_item", "payload": { "type": "message", "id": format!("m{text}"),
            "role": "user", "content": [{ "type": "input_text", "text": text }],
            "internal_chat_message_metadata_passthrough": { "turn_id": turn } } })
    }

    /// Codex 0.180.0 实录：连退两次再分叉，每段都只存「接在哪个文件的第几字节后面」
    #[test]
    fn codex_joins_segments_across_reverts_and_forks() {
        let dir = Tmp::new();
        let day = dir.0.join("sessions/2026/12/24");
        let next_day = dir.0.join("sessions/2026/12/25");
        fs::create_dir_all(&day).unwrap();
        fs::create_dir_all(&next_day).unwrap();
        let ids = ["01a2a635-2655-7e53-9640-7d51f5756897", "01a2a635-29bd-7171-8f60-a894f40b681e", "01a2a635-2cdb-7293-a926-1a4fa56baa61"];
        let meta = |id: &str, base: Option<(&str, u64)>| {
            let base = base.map(|(t, n)| serde_json::json!({ "thread_id": t, "end_byte_offset": n }));
            serde_json::json!({ "type": "session_meta", "payload": { "id": id, "cwd": "/w", "history_base": base } })
        };
        // 引用停在换行符前面
        let end_of = |rows: &[Value]| rows.iter().map(|l| l.to_string().len() as u64 + 1).sum::<u64>() - 1;
        let first = [meta(ids[0], None), codex_line("一", "t1"), codex_line("二", "t2")];
        write(&day, &format!("rollout-2026-12-24T12-00-30-{}.jsonl", ids[0]), &first);
        let second = [meta(ids[0], Some((ids[0], end_of(&first[..2])))), codex_line("三", "t3"), codex_line("四", "t4")];
        let p2 = write(&day, &format!("rollout-2026-12-24T12-00-31-{}_{}.jsonl", ids[0], ids[1]), &second);
        assert_eq!(texts("codex", &p2), ["一", "三", "四"]);
        // 分叉写在第二天的目录里
        let third = [meta(ids[2], Some((ids[1], end_of(&second[..2])))), codex_line("五", "t5")];
        let p3 = write(&next_day, &format!("rollout-2026-12-25T00-00-32-{}.jsonl", ids[2]), &third);
        assert_eq!(texts("codex", &p3), ["一", "三", "五"]);
        assert!(codex_name_matches(&codex_first_segment(&p3).unwrap(), ids[0]));

        // 搜索命中的位置是本文件里的，要挪到拼好之后的位置
        let body = open("codex", &p2).unwrap();
        assert_eq!(body.place(0), end_of(&first[..2]) + 1);
        assert_eq!(body.len, end_of(&first[..2]) + 1 + end_of(&second) + 1);

        // 退回到哪一句：同样的话按「后面还有几句一样的」认
        let list = prompts_from("codex", &p2, " 三 ", None, 0).unwrap();
        assert_eq!(list.iter().map(|p| p.key.as_str()).collect::<Vec<_>>(), ["t3", "t4"]);
        assert!(prompts_from("codex", &p2, "二", None, 0).is_err());
    }

    /// 同一轮里插进去的话不能单独退；同文的几句分得开；Grok 从 chat_history 认
    #[test]
    fn prompt_lookup_handles_steered_and_repeated_lines() {
        let dir = Tmp::new();
        let p = write(dir.0.as_path(), "a.jsonl", &[codex_line("好", "t1"), codex_line("插一句", "t1"), codex_line("好", "t2")]);
        assert!(prompts_from("codex", &p, "插一句", None, 0).unwrap()[0].mid_turn);
        assert_eq!(prompts_from("codex", &p, "好", None, 0).unwrap()[0].key, "t2");
        assert_eq!(prompts_from("codex", &p, "好", None, 1).unwrap()[0].key, "t1");
        let grok = |n: u64, t: &str| serde_json::json!({ "type": "user", "prompt_index": n, "content": [{ "type": "text", "text": format!("<user_query>\n{t}\n</user_query>") }] });
        let mut added = grok(0, "补一句");
        added.as_object_mut().unwrap().remove("prompt_index");
        added["synthetic_reason"] = json("interjection");
        write(dir.0.as_path(), "chat_history.jsonl", &[grok(0, "一"), grok(1, "二"), added]);
        let updates = dir.0.join("updates.jsonl");
        let found = prompts_from("grok", &updates, "二", None, 0).unwrap();
        assert_eq!((found[0].key.as_str(), found[0].mid_turn), ("1", false));
        let steered = prompts_from("grok", &updates, "补一句", None, 0).unwrap();
        assert_eq!((steered[0].key.as_str(), steered[0].mid_turn), ("1", true));
        let queued = |id: &str, kind: &str, t: &str| serde_json::json!({ "type": "attachment", "uuid": id,
            "attachment": { "type": "queued_command", "prompt": t, "commandMode": "prompt", "origin": { "kind": kind } } });
        let rows = [claude("user", "u1", None, "一"), queued("q1", "human", "补一句"), queued("q2", "peer", "别处来的"), claude("user", "u2", Some("u1"), "二")];
        let p = write(dir.0.as_path(), "claude.jsonl", &rows);
        let found = prompts_from("claude-code", &p, "补一句", Some("q1"), 0).unwrap();
        assert_eq!(found.iter().map(|p| (p.key.as_str(), p.mid_turn)).collect::<Vec<_>>(), [("u1", true), ("u2", false)]);
    }

    /// 拿真实会话核对（只读、只报数量）：剔没剔错、界面上每一句提问在文件里对不对得上。
    /// 默认看本机家目录；`MESA_SESSION_HOMES` 给一个文件夹时，把它下面每个子文件夹当一个家目录
    #[test]
    #[ignore]
    fn real_sessions_line_up() {
        let homes: Vec<PathBuf> = match std::env::var_os("MESA_SESSION_HOMES") {
            Some(dir) => fs::read_dir(dir).unwrap().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect(),
            None => vec![crate::dirs::home_dir().unwrap()],
        };
        let roots = [("claude-code", ".claude/projects"), ("codebuddy", ".codebuddy/projects"), ("qwen", ".qwen/projects"), ("codex", ".codex/sessions"), ("grok", ".grok/sessions")];
        for (agent, dir) in roots {
            let mut files = Vec::new();
            homes.iter().for_each(|h| collect_files(&h.join(dir), 6, &mut files));
            files.retain(|p| p.extension().is_some_and(|e| e == "jsonl") && (agent != "grok" || p.ends_with("updates.jsonl")));
            let (mut cut, mut joined, mut found, mut lost) = (0, 0, 0, HashMap::<String, usize>::new());
            for p in &files {
                let Ok(body) = open(agent, p) else { continue };
                cut += usize::from(body.spans.iter().filter(|s| s.source == 0).map(|s| s.len).sum::<u64>() < fs::metadata(p).unwrap().len());
                joined += usize::from(body.spans.iter().any(|s| s.source > 0));
                let msgs = conversation_impl(agent, &p.to_string_lossy());
                let said = |m: &ChatMessageDto| m.blocks.iter().filter(|b| b.kind == "text").map(|b| b.text.as_str()).collect::<Vec<_>>().join("\n");
                let asked = msgs.iter().enumerate().filter(|(_, m)| m.role == "user" && m.blocks.iter().all(|b| b.kind == "text"));
                // 每份只看最后几句：每查一句都要重读整份文件
                for (i, m) in asked.rev().take(5) {
                    let later = msgs[i + 1..].iter().filter(|x| x.role == "user" && squash(&said(x)) == squash(&said(m))).count();
                    match prompts_from(agent, p, &said(m), m.id.as_deref(), later) {
                        Ok(_) => found += 1,
                        Err(e) => *lost.entry(e).or_default() += 1,
                    }
                }
            }
            println!("{agent}：{} 份，剔掉过 {cut} 份，接了前段 {joined} 份；提问对上 {found} 句，对不上 {lost:?}", files.len());
        }
    }

    /// 退回之后、发下一句之前先遮住；进程没了就不再遮
    #[test]
    fn hides_tail_while_process_lives() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let dir = Tmp::new();
        let rows = [claude("user", "u1", None, "一"), claude("assistant", "a1", Some("u1"), "甲"), claude("user", "u2", Some("a1"), "二")];
        let p = write(dir.0.as_path(), "h.jsonl", &rows);
        let at = prompts_from("claude-code", &p, "二", Some("u2"), 0).unwrap()[0].at;
        let alive = std::sync::Arc::new(AtomicBool::new(true));
        let flag = alive.clone();
        hide_until_next(&p, at, Box::new(move || flag.load(Ordering::Acquire)));
        assert_eq!(texts("claude-code", &p), ["一", "甲"]);
        alive.store(false, Ordering::Release);
        assert_eq!(texts("claude-code", &p), ["一", "甲", "二"]);
    }
}
