//! 内置纯只读工具代理引擎（基于 `direct_llm`）：
//! 面向项目助手、只读审稿人、多 AI 研讨、侧边提问等需要查看项目文件或调用 Mesa 内部只读工具的场景。
//!
//! 设计特点：
//! - 零外部 CLI 冷启动、零 `mesa_helper` 子进程握手：所有 Mesa 项目状态工具在同进程 Rust 内存直接调用；
//! - 物理级只读：仅暴露 `read_file` / `glob_files` / `grep_files` 三个文件读工具，所有路径均经 `canonicalize` +
//!   `paths::path_within` 锁定在 `project_root` 与白名单 `extra_dirs` 内，程序本身不存在写文件或执行命令的能力；
//! - 全网关/全模型通用：不挑 CLI，API 密钥与中转网关下的任意对话模型均可获得实时流式出字、即时取消与精准花费统计。

use crate::assistant_mcp::{AssistantProposalsDto, McpSession};
use crate::direct_llm::{
    complete_blocking, ContentPart, DirectTarget, LlmMessage, LlmRequest, LlmUsage, Role, ToolDef,
};
use crate::project_assistant::StreamUpdate;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const MAX_TOOL_ROUNDS: usize = 16;
const READ_DEFAULT_LINES: usize = 250;
const READ_MAX_LINES: usize = 350;
const READ_MAX_BYTES: usize = 24 * 1024;
const GREP_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const GREP_MAX_MATCHES: usize = 60;
const GREP_MAX_BYTES: usize = 16 * 1024;
const GLOB_DEFAULT_LIMIT: usize = 60;
const GLOB_MAX_LIMIT: usize = 150;
const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_HISTORY_MESSAGES: usize = 16;
const MAX_HISTORY_CHARS: usize = 48_000;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".ipynb_checkpoints",
    ".pytest_cache",
    ".mypy_cache",
    ".quarto",
    "dist",
    "build",
];

// ===== 严格只读文件工具 =====

fn canonical_roots(project_root: &Path, extra_dirs: &[String]) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(c) = fs::canonicalize(project_root) {
        roots.push(c);
    }
    for d in extra_dirs {
        let p = Path::new(d);
        if p.is_dir() {
            if let Ok(c) = fs::canonicalize(p) {
                if !roots.iter().any(|r| r == &c) {
                    roots.push(c);
                }
            }
        }
    }
    roots
}

/// 严格校验目标路径落在 `project_root` 或 `extra_dirs` 白名单内（防 `..` 与符号链接越狱）
pub(crate) fn resolve_allowed_path(
    raw: &str,
    project_root: &Path,
    extra_dirs: &[String],
) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".into());
    }
    let candidate = {
        let p = Path::new(trimmed);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            project_root.join(trimmed)
        }
    };
    let canon = fs::canonicalize(&candidate)
        .map_err(|_| format!("找不到文件或目录：{trimmed}"))?;
    let roots = canonical_roots(project_root, extra_dirs);
    let canon_s = canon.to_string_lossy();
    let allowed = roots.iter().any(|root| {
        let r = root.to_string_lossy();
        crate::paths::same_path(&canon_s, &r) || crate::paths::path_within(&canon_s, &r)
    });
    if !allowed {
        return Err(format!("拒绝读取项目目录之外的路径：{trimmed}"));
    }
    Ok(canon)
}

fn display_rel(path: &Path, project_root: &Path) -> String {
    if let Ok(canon_root) = fs::canonicalize(project_root) {
        if let Ok(rel) = path.strip_prefix(&canon_root) {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    if let Ok(rel) = path.strip_prefix(project_root) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    path.to_string_lossy().replace('\\', "/")
}

fn looks_binary(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8192)];
    sample.contains(&0)
}

fn tool_read_file(args: &Value, project_root: &Path, extra_dirs: &[String]) -> Result<String, String> {
    let raw_path = args
        .get("path")
        .or_else(|| args.get("file_path"))
        .and_then(Value::as_str)
        .ok_or("缺少 path 参数")?;
    let target = resolve_allowed_path(raw_path, project_root, extra_dirs)?;
    if target.is_dir() {
        return Err(format!("{} 是目录，请改用 glob_files 列出目录内容", display_rel(&target, project_root)));
    }
    let bytes = fs::read(&target).map_err(|e| format!("读取失败：{e}"))?;
    if looks_binary(&bytes) {
        let ext = target
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp") {
            return Ok(format!(
                "「{}」是图片文件（{} 字节）。若本次对话已附带此图，请直接观察附带的图片内容。",
                display_rel(&target, project_root),
                bytes.len()
            ));
        }
        return Err(format!(
            "「{}」是二进制文件（{} 字节），不支持按纯文本读取",
            display_rel(&target, project_root),
            bytes.len()
        ));
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    let start = args
        .get("start_line")
        .or_else(|| args.get("offset"))
        .and_then(Value::as_u64)
        .map(|n| (n as usize).max(1))
        .unwrap_or(1);
    let max_lines = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, READ_MAX_LINES))
        .unwrap_or(READ_DEFAULT_LINES);
    let end = args
        .get("end_line")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).min(start.saturating_add(READ_MAX_LINES).saturating_sub(1)))
        .unwrap_or_else(|| start.saturating_add(max_lines).saturating_sub(1))
        .min(total);

    if total == 0 {
        return Ok(format!("# {}（空文件）", display_rel(&target, project_root)));
    }
    if start > total {
        return Ok(format!(
            "# {}（共 {total} 行，请求的起始行 {start} 超出文件末尾）",
            display_rel(&target, project_root)
        ));
    }
    let mut out = format!("# {}（第 {start}-{end} 行 / 共 {total} 行）\n", display_rel(&target, project_root));
    let mut truncated = false;
    for (idx, line) in lines[start - 1..end].iter().enumerate() {
        let lineno = start + idx;
        let entry = format!("{lineno:>5} | {line}\n");
        if out.len() + entry.len() > READ_MAX_BYTES {
            truncated = true;
            break;
        }
        out.push_str(&entry);
    }
    if truncated || end < total {
        out.push_str(&format!(
            "…（未读完，如需继续查看请传 start_line={}）\n",
            if truncated { start + out.lines().count().saturating_sub(1) } else { end + 1 }
        ));
    }
    Ok(crate::sessions::redact_sensitive_text(&out))
}

/// 简单通配符匹配（支持 `*`、`**`、`?`，忽略大小写）
fn wildcard_match(pattern: &str, text: &str) -> bool {
    let pat = pattern.trim().replace('\\', "/").to_ascii_lowercase();
    if pat.is_empty() || pat == "*" || pat == "**" || pat == "**/*" {
        return true;
    }
    let txt = text.replace('\\', "/").to_ascii_lowercase();
    if !pat.contains('*') && !pat.contains('?') {
        return txt.contains(&pat);
    }
    // 把 `**/` 折叠为 `*` 进行轻量分段匹配
    let norm_pat = pat.replace("**/", "*").replace("**", "*");
    let p: Vec<char> = norm_pat.chars().collect();
    let t: Vec<char> = txt.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            star_t = ti;
            pi += 1;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn collect_walk_files(root: &Path, max_visit: usize) -> Vec<(PathBuf, u64, SystemTime)> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(cur) = stack.pop() {
        if out.len() >= max_visit {
            break;
        }
        let Ok(rd) = fs::read_dir(&cur) else {
            continue;
        };
        for entry in rd.flatten() {
            if out.len() >= max_visit {
                break;
            }
            let path = entry.path();
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if SKIP_DIRS.contains(&name_s.as_ref()) {
                    continue;
                }
                if name_s == "local" && cur.file_name().is_some_and(|n| n == ".ccode") {
                    continue;
                }
                stack.push(path);
            } else if meta.is_file() {
                let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                out.push((path, meta.len(), mtime));
            }
        }
    }
    out
}

fn tool_glob_files(args: &Value, project_root: &Path, extra_dirs: &[String]) -> Result<String, String> {
    let dir_raw = args
        .get("dir")
        .or_else(|| args.get("path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let base = match dir_raw {
        Some(d) => resolve_allowed_path(d, project_root, extra_dirs)?,
        None => fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf()),
    };
    let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or("");
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, GLOB_MAX_LIMIT))
        .unwrap_or(GLOB_DEFAULT_LIMIT);

    let mut files = collect_walk_files(&base, 5000);
    files.sort_by(|a, b| b.2.cmp(&a.2));
    let mut matched = Vec::new();
    for (p, size, _) in files {
        let rel = display_rel(&p, project_root);
        if wildcard_match(pattern, &rel) {
            matched.push(format!("{rel} ({size} B)"));
            if matched.len() >= limit {
                break;
            }
        }
    }
    if matched.is_empty() {
        Ok("未找到匹配的文件。".into())
    } else {
        Ok(matched.join("\n"))
    }
}

fn tool_grep_files(args: &Value, project_root: &Path, extra_dirs: &[String]) -> Result<String, String> {
    let query = args
        .get("query")
        .or_else(|| args.get("pattern"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("缺少 query 搜索关键词")?;
    let query_low = query.to_ascii_lowercase();
    let glob = args.get("glob").and_then(Value::as_str).unwrap_or("");
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, GREP_MAX_MATCHES))
        .unwrap_or(GREP_MAX_MATCHES);
    let scope_raw = args
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target = match scope_raw {
        Some(p) => resolve_allowed_path(p, project_root, extra_dirs)?,
        None => fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf()),
    };

    let files: Vec<(PathBuf, u64, SystemTime)> = if target.is_file() {
        let len = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        vec![(target, len, SystemTime::UNIX_EPOCH)]
    } else {
        let mut list = collect_walk_files(&target, 3000);
        list.sort_by(|a, b| b.2.cmp(&a.2));
        list
    };

    let mut hits = Vec::new();
    let mut total_bytes = 0usize;
    'outer: for (p, size, _) in files {
        if size == 0 || size > GREP_MAX_FILE_BYTES {
            continue;
        }
        let rel = display_rel(&p, project_root);
        if !glob.is_empty() && !wildcard_match(glob, &rel) {
            continue;
        }
        let Ok(bytes) = fs::read(&p) else {
            continue;
        };
        if looks_binary(&bytes) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        for (idx, line) in text.lines().enumerate() {
            if line.to_ascii_lowercase().contains(&query_low) {
                let snippet: String = line.trim().chars().take(200).collect();
                let entry = format!("{rel}:{}: {snippet}", idx + 1);
                total_bytes += entry.len() + 1;
                hits.push(entry);
                if hits.len() >= limit || total_bytes >= GREP_MAX_BYTES {
                    break 'outer;
                }
            }
        }
    }
    if hits.is_empty() {
        Ok(format!("未在项目文件中找到「{query}」。"))
    } else {
        Ok(crate::sessions::redact_sensitive_text(&hits.join("\n")))
    }
}

pub(crate) fn file_tool_definitions() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "read_file".into(),
            description: "只读查看项目目录内的文本文件内容（带行号，可指定 start_line / end_line 分段读取）。".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "相对项目根或白名单目录内的文件路径" },
                    "start_line": { "type": "integer", "description": "起始行号（从 1 开始，默认 1）" },
                    "end_line": { "type": "integer", "description": "结束行号（可选，单次最多读 350 行）" }
                },
                "required": ["path"]
            }),
        },
        ToolDef {
            name: "glob_files".into(),
            description: "按路径通配符或关键词只读列出项目目录内的文件（按最近修改时间倒序）。".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "路径通配符或关键词，如 *.md、src/**/*.rs，留空列全部" },
                    "dir": { "type": "string", "description": "可选子目录路径（默认项目根目录）" },
                    "limit": { "type": "integer", "description": "最多返回条数（默认 60）" }
                }
            }),
        },
        ToolDef {
            name: "grep_files".into(),
            description: "在项目目录的文本文件中按关键词搜索匹配行（忽略大小写，返回 文件:行号: 内容）。".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "要搜索的关键词" },
                    "path": { "type": "string", "description": "可选，限定单个文件或子目录" },
                    "glob": { "type": "string", "description": "可选，限定文件名通配符（如 *.md）" },
                    "limit": { "type": "integer", "description": "最多返回匹配条数（默认 60）" }
                },
                "required": ["query"]
            }),
        },
    ]
}

fn assistant_mcp_tool_definitions(include_guide: bool) -> Vec<ToolDef> {
    let raw = crate::assistant_mcp::tool_definitions_for(include_guide);
    let Some(arr) = raw.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let name = item.get("name")?.as_str()?.to_string();
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let input_schema = item
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
            Some(ToolDef {
                name,
                description,
                input_schema,
            })
        })
        .collect()
}

fn encode_image_parts(images: &[String]) -> Vec<ContentPart> {
    use base64::Engine;
    let mut out = Vec::new();
    for path in images.iter().take(4) {
        let p = Path::new(path);
        let mime = match p
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref()
        {
            Some("png") => "image/png",
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("gif") => "image/gif",
            Some("webp") => "image/webp",
            _ => continue,
        };
        let Ok(meta) = fs::metadata(p) else {
            continue;
        };
        if meta.len() == 0 || meta.len() > MAX_IMAGE_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(p) else {
            continue;
        };
        out.push(ContentPart::Image {
            mime_type: mime.into(),
            base64_data: base64::engine::general_purpose::STANDARD.encode(&bytes),
        });
    }
    out
}

fn is_proposal_tool(name: &str) -> bool {
    crate::ai::is_assistant_proposal_tool(name)
        || matches!(
            name,
            "propose_draft_plan" | "propose_kickoff_ready" | "propose_task"
        )
}

fn step_label_for_tool(name: &str, input: &Value, project_root: &Path) -> Option<String> {
    if crate::ai::is_assistant_proposal_tool(name) {
        return None;
    }
    if name == "propose_draft_plan" {
        return Some("整理本步方案卡".into());
    }
    if name == "propose_kickoff_ready" {
        return Some("生成开工卡".into());
    }
    if name == "propose_task" {
        return Some("生成任务提议卡".into());
    }
    let short_path = |raw: &str| {
        let p = Path::new(raw);
        let s = display_rel(p, project_root);
        let chars: Vec<char> = s.chars().collect();
        if chars.len() > 40 {
            format!("…{}", chars[chars.len() - 39..].iter().collect::<String>())
        } else {
            s
        }
    };
    let label = match name {
        "project_overview" => "查看项目总览".into(),
        "group_status" => "查看项目群状态".into(),
        "step_detail" => match input.get("step").and_then(Value::as_u64) {
            Some(n) => format!("查看第 {n} 步详情"),
            None => "查看步骤详情".into(),
        },
        "list_files" | "glob_files" => "浏览项目文件".into(),
        "recent_errors" => "查看近期错误".into(),
        "project_knowledge" => "查看项目知识".into(),
        "recent_consults" => "查看近期研讨".into(),
        "search_guide" | "read_guide" => "查阅使用说明书".into(),
        "consult" => "请专家只读会诊".into(),
        "task_status" => "查看任务状态".into(),
        "read_file" => match input.get("path").and_then(Value::as_str) {
            Some(p) if !p.trim().is_empty() => format!("查看 {}", short_path(p)),
            _ => "查看项目文件".into(),
        },
        "grep_files" => match input.get("query").and_then(Value::as_str) {
            Some(q) if !q.trim().is_empty() => {
                let q_short: String = q.trim().chars().take(24).collect();
                format!("搜索「{q_short}」")
            }
            _ => "搜索项目内容".into(),
        },
        other => format!("调用 {other}"),
    };
    Some(crate::sessions::redact_sensitive_text(&label))
}

// ===== 多轮会话持久缓存（项目助手直连模式用） =====

const DIRECT_SESSION_FILE: &str = "direct-session.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectSessionFile {
    source_id: String,
    model: String,
    #[serde(default)]
    effort: Option<String>,
    messages: Vec<LlmMessage>,
}

pub(crate) fn load_direct_history(
    session_dir: &Path,
    source_id: &str,
    model: &str,
    effort: Option<&str>,
) -> Vec<LlmMessage> {
    let path = session_dir.join(DIRECT_SESSION_FILE);
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(st) = serde_json::from_str::<DirectSessionFile>(&raw) else {
        return Vec::new();
    };
    let norm_eff = effort.map(str::trim).filter(|s| !s.is_empty());
    let stored_eff = st.effort.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if st.source_id == source_id && st.model == model && stored_eff == norm_eff {
        st.messages
    } else {
        Vec::new()
    }
}

pub(crate) fn save_direct_history(
    session_dir: &Path,
    source_id: &str,
    model: &str,
    effort: Option<&str>,
    mut history: Vec<LlmMessage>,
) {
    // 只留最近若干轮纯文字问答，避免上下文无限膨胀
    if history.len() > MAX_HISTORY_MESSAGES {
        let drop = history.len() - MAX_HISTORY_MESSAGES;
        history.drain(..drop);
    }
    let mut total_chars = 0usize;
    let mut keep_rev = Vec::new();
    for m in history.into_iter().rev() {
        let chars: usize = m
            .parts
            .iter()
            .map(|p| match p {
                ContentPart::Text { text } => text.chars().count(),
                _ => 0,
            })
            .sum();
        if !keep_rev.is_empty() && total_chars + chars > MAX_HISTORY_CHARS {
            break;
        }
        total_chars += chars;
        keep_rev.push(m);
    }
    keep_rev.reverse();
    let _ = fs::create_dir_all(session_dir);
    let file = DirectSessionFile {
        source_id: source_id.to_string(),
        model: model.to_string(),
        effort: effort.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        messages: keep_rev,
    };
    if let Ok(bytes) = serde_json::to_vec(&file) {
        let _ = crate::storage::atomic_write(&session_dir.join(DIRECT_SESSION_FILE), &bytes, true);
    }
}

pub(crate) fn clear_direct_history(session_dir: &Path) {
    let _ = fs::remove_file(session_dir.join(DIRECT_SESSION_FILE));
}

// ===== 通用只读代理执行循环 =====

pub(crate) struct DirectAgentResult {
    pub text: String,
    pub cost_usd: Option<f64>,
    pub proposals: Option<AssistantProposalsDto>,
}

#[allow(clippy::too_many_arguments)]
fn run_agent_loop(
    target: &DirectTarget,
    reuse_key: &str,
    project_root: &Path,
    extra_dirs: &[String],
    system_prompt: String,
    prior_history: Vec<LlmMessage>,
    user_text: String,
    images: &[String],
    mut mcp: Option<McpSession>,
    extra_tools: Vec<ToolDef>,
    mut extra_handler: Option<&mut (dyn FnMut(&str, &Value) -> Result<String, String> + '_)>,
    total_timeout: Duration,
    idle_timeout: Duration,
    mut on_update: Option<&mut (dyn FnMut(StreamUpdate) + '_)>,
    on_run_started: impl FnOnce(&str),
) -> Result<(DirectAgentResult, Vec<LlmMessage>), String> {
    let root_text = project_root.to_string_lossy().into_owned();
    let run = crate::runs::open_headless_with_root(
        Some(&root_text),
        &target.usage_agent,
        &target.source_id,
        &root_text,
        reuse_key,
        false,
        "discuss",
    )?;
    if let Err(error) =
        crate::runs::claim_start(&run.id).and_then(|_| crate::runs::mark_started(&run.id))
    {
        let _ = crate::runs::close_run_with_result(
            &run.id,
            None,
            "failed",
            None,
            Some("直连只读代理 Run 登记失败"),
        );
        return Err(error);
    }
    let handle = match crate::process::register_capture_handle(&run.id) {
        Ok(h) => h,
        Err(error) => {
            let _ = crate::runs::close_run_with_result(
                &run.id,
                None,
                "failed",
                None,
                Some("直连只读代理取消句柄登记失败"),
            );
            return Err(error);
        }
    };
    on_run_started(&run.id);

    let mut tools = file_tool_definitions();
    if let Some(ref m) = mcp {
        tools.extend(assistant_mcp_tool_definitions(m.include_guide()));
    }
    tools.extend(extra_tools);

    let mut messages = prior_history.clone();
    let mut user_parts = Vec::new();
    let image_parts = if target.supports_images && !images.is_empty() {
        encode_image_parts(images)
    } else {
        Vec::new()
    };
    let image_count = image_parts.len();
    user_parts.extend(image_parts);
    let user_msg_text = if image_count > 0 {
        format!(
            "用户随问题附带了 {image_count} 张图片，请直接结合图片内容核对并回答。\n\n{user_text}"
        )
    } else {
        user_text.clone()
    };
    user_parts.push(ContentPart::Text {
        text: user_msg_text,
    });
    messages.push(LlmMessage {
        role: Role::User,
        parts: user_parts,
    });

    let mut total_usage = LlmUsage::default();
    let mut final_model = target.model.clone();
    let mut answer_segments: Vec<String> = Vec::new();
    let mut loop_err: Option<String> = None;
    let started = std::time::Instant::now();

    for round in 0..=MAX_TOOL_ROUNDS {
        if handle.is_cancelled() || crate::process::shutting_down() {
            loop_err = Some("任务已取消".into());
            break;
        }
        let remaining = total_timeout.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            loop_err = Some(format!("AI 调用超时（{}s）", total_timeout.as_secs()));
            break;
        }
        let allow_tools = round < MAX_TOOL_ROUNDS;
        let round_tools = if allow_tools { tools.clone() } else { Vec::new() };
        if !allow_tools {
            messages.push(LlmMessage::user_text(
                "已达到单轮工具查看上限，请立刻基于目前收集到的信息给出清晰、完整的最终中文回答。",
            ));
        }

        let req = LlmRequest {
            system: Some(system_prompt.clone()),
            messages: messages.clone(),
            tools: round_tools,
            stream: on_update.is_some(),
            max_tokens_override: None,
            total_timeout: remaining,
            idle_timeout: idle_timeout.min(remaining),
        };

        let mut round_text = String::new();
        let streaming = on_update.is_some();
        let prefix = if answer_segments.is_empty() {
            String::new()
        } else {
            format!("{}\n\n", answer_segments.join("\n\n"))
        };
        let secrets = crate::profiles::stored_secrets();
        let mut last_emit: Option<std::time::Instant> = None;
        let mut on_delta = |delta: &str| {
            let was_empty = round_text.is_empty();
            round_text.push_str(delta);
            let due = was_empty
                || last_emit.is_none_or(|t| t.elapsed() >= Duration::from_millis(80));
            if due {
                last_emit = Some(std::time::Instant::now());
                if let Some(cb) = on_update.as_deref_mut() {
                    let shown = if prefix.is_empty() {
                        round_text.clone()
                    } else {
                        format!("{prefix}{round_text}")
                    };
                    let safe = crate::sessions::redact_sensitive_text_with(&shown, &secrets);
                    cb(StreamUpdate {
                        text: Some(safe),
                        step: None,
                                    thinking_tokens: None,
                                    rate_limit: None,
                    });
                }
            }
        };
        let delta_opt: Option<&mut dyn FnMut(&str)> = if streaming {
            Some(&mut on_delta)
        } else {
            None
        };

        let resp = match complete_blocking(target, req, Some(&handle), delta_opt) {
            Ok(r) => r,
            Err(e) => {
                loop_err = Some(e);
                break;
            }
        };
        total_usage.add(&resp.usage);
        if !resp.model.trim().is_empty() {
            final_model = resp.model.clone();
        }

        if resp.tool_calls.is_empty() {
            let t = resp.text.trim();
            if !t.is_empty() && answer_segments.last().map(String::as_str) != Some(t) {
                answer_segments.push(t.to_string());
            }
            break;
        }

        // 若本轮调用了非提议类的只读工具，把先前的过渡句清掉；只调提议工具时保留已写正文
        let has_readonly_tool = resp
            .tool_calls
            .iter()
            .any(|tc| !is_proposal_tool(&tc.name));
        if has_readonly_tool {
            answer_segments.clear();
        } else {
            let t = resp.text.trim();
            if !t.is_empty() && answer_segments.last().map(String::as_str) != Some(t) {
                answer_segments.push(t.to_string());
            }
        }

        let mut assistant_parts = Vec::new();
        if !resp.text.is_empty() {
            assistant_parts.push(ContentPart::Text {
                text: resp.text.clone(),
            });
        }
        for tc in &resp.tool_calls {
            assistant_parts.push(ContentPart::ToolUse {
                id: tc.id.clone(),
                name: tc.name.clone(),
                input: tc.input.clone(),
            });
        }
        messages.push(LlmMessage {
            role: Role::Assistant,
            parts: assistant_parts,
        });

        let mut tool_results = Vec::new();
        for tc in &resp.tool_calls {
            if handle.is_cancelled() || crate::process::shutting_down() {
                loop_err = Some("任务已取消".into());
                break;
            }
            if let Some(step_text) = step_label_for_tool(&tc.name, &tc.input, project_root) {
                if let Some(cb) = on_update.as_deref_mut() {
                    cb(StreamUpdate {
                        text: None,
                        step: Some(step_text),
                                    thinking_tokens: None,
                                    rate_limit: None,
                    });
                }
            }
            let exec_res = match tc.name.as_str() {
                "read_file" => tool_read_file(&tc.input, project_root, extra_dirs),
                "glob_files" => tool_glob_files(&tc.input, project_root, extra_dirs),
                "grep_files" => tool_grep_files(&tc.input, project_root, extra_dirs),
                other => {
                    if let Some(handler) = extra_handler.as_deref_mut() {
                        handler(other, &tc.input)
                    } else if let Some(session) = mcp.as_mut() {
                        session.call_tool(other, &tc.input)
                    } else {
                        Err(format!("未知的只读工具：{other}"))
                    }
                }
            };
            let (content, is_error) = match exec_res {
                Ok(text) => (text, false),
                Err(err) => (format!("错误：{err}"), true),
            };
            tool_results.push(ContentPart::ToolResult {
                tool_use_id: tc.id.clone(),
                name: tc.name.clone(),
                content,
                is_error,
            });
            handle.touch();
        }
        if loop_err.is_some() {
            break;
        }
        messages.push(LlmMessage {
            role: Role::Tool,
            parts: tool_results,
        });
    }

    drop(handle);

    let today = crate::usage::today_local();
    let events = total_usage.to_usage_events(&final_model, &today);
    let cost_usd = crate::usage::events_cost_usd(&events);
    if !events.is_empty() {
        if let Err(e) = crate::usage::record_ephemeral_usage(
            &target.usage_agent,
            &format!("ephemeral-{}", run.id),
            &root_text,
            false,
            &events,
        ) {
            eprintln!("[direct_agent] {e}");
        }
    }

    let final_res = match loop_err {
        Some(err) => Err(err),
        None => {
            let text = answer_segments.join("\n\n").trim().to_string();
            if text.is_empty() {
                Err("AI 返回为空（无文本输出）".into())
            } else {
                let extra_cost = mcp.as_ref().map_or(0.0, McpSession::sub_cost_usd);
                let total_cost_usd = match (cost_usd, extra_cost > 0.0) {
                    (Some(c), true) => Some(c + extra_cost),
                    (Some(c), false) => Some(c),
                    (None, true) => Some(extra_cost),
                    (None, false) => None,
                };
                let proposals = mcp
                    .map(McpSession::into_proposals)
                    .filter(|p| !p.is_empty());
                let mut next_history = prior_history;
                next_history.push(LlmMessage::user_text(
                    crate::sessions::redact_sensitive_text(&user_text),
                ));
                next_history.push(LlmMessage::assistant_text(
                    crate::sessions::redact_sensitive_text(&text),
                ));
                Ok((
                    DirectAgentResult {
                        text,
                        cost_usd: total_cost_usd,
                        proposals,
                    },
                    next_history,
                ))
            }
        }
    };

    let status = if final_res.is_ok() {
        "completed"
    } else if final_res.as_ref().err().is_some_and(|e| e.contains("已取消")) {
        "stopped"
    } else {
        "failed"
    };
    let close_reason = final_res
        .as_ref()
        .err()
        .map(|e| crate::runs::format_close_reason("直连只读代理执行失败", e));
    let _ = crate::runs::close_run_with_result(
        &run.id,
        None,
        status,
        None,
        close_reason.as_deref(),
    );
    final_res
}

/// 把 `StreamUpdate` 封装为 `StreamState::handle_line` 兼容的通用行，便于复用 `on_line` 的调用方透明展示步骤与流式正文
pub(crate) fn stream_update_compat_line(u: &StreamUpdate) -> String {
    json!({
        "type": "mesa_direct_update",
        "text": u.text,
        "step": u.step,
    })
    .to_string()
}

/// 项目助手直连只读 Agent 入口（同进程调用 `McpSession` + 3 个只读文件工具，带多轮历史持久化）
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_direct_project_assistant(
    target: &DirectTarget,
    project_root: &Path,
    extra_dirs: &[String],
    session_dir: &Path,
    system_prompt: String,
    user_prompt: String,
    effort: Option<&str>,
    images: &[String],
    include_guide: bool,
    on_update: Option<&mut (dyn FnMut(StreamUpdate) + '_)>,
    on_run_started: impl FnOnce(&str),
) -> Result<DirectAgentResult, String> {
    let prior = load_direct_history(session_dir, &target.source_id, &target.model, effort);
    let mcp = McpSession::new_with_options(
        project_root.to_string_lossy().into_owned(),
        None,
        include_guide,
    );
    let sys = format!(
        "{system_prompt}\n\n补充说明：当前工具均直接可用，读取文件请用 `read_file`、列文件用 `glob_files` / `list_files`、搜内容用 `grep_files`，项目工具直接按原名调用（如 `project_overview`、`step_detail`、`propose_work_order` 等）。"
    );
    let (res, next_history) = run_agent_loop(
        target,
        "headless:ai-prompt:project-assistant-direct",
        project_root,
        extra_dirs,
        sys,
        prior,
        user_prompt,
        images,
        Some(mcp),
        Vec::new(),
        None,
        Duration::from_secs(600),
        Duration::from_secs(240),
        on_update,
        on_run_started,
    )?;
    save_direct_history(session_dir, &target.source_id, &target.model, effort, next_history);
    Ok(res)
}

fn owner_dm_proposal_tool_definitions() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "propose_draft_plan".into(),
            description: "当用户要求修改/补充本步任务书草稿、敲定待拍板项或商定执行方案时调用；前端会自动把内容写入任务书草稿并提供一键撤销。请仅在明确要改任务书或定方案时调用，additions 须保留原有未删要点并合并新改动（普通闲聊或仅询进度勿调用）。".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "summary": { "type": "string", "description": "一句话概括本套方案" },
                    "decisions": {
                        "type": "array",
                        "description": "待拍板问题的建议答案列表",
                        "items": {
                            "type": "object",
                            "properties": {
                                "q": { "type": "string", "description": "待拍板问题原文" },
                                "answer": { "type": "string", "description": "建议选定的答案" }
                            },
                            "required": ["q", "answer"]
                        }
                    },
                    "additions": { "type": "string", "description": "要补充写进任务书草稿的具体做法与边界" }
                },
                "required": ["summary"]
            }),
        },
        ToolDef {
            name: "propose_kickoff_ready".into(),
            description: "仅当本步尚未开工、前提已商定齐备且用户准备启动执行时调用，生成一张开工确认卡（不会自动开工）。".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "summary": { "type": "string", "description": "一句话说明开工后要做的事" }
                },
                "required": ["summary"]
            }),
        },
        ToolDef {
            name: "propose_task".into(),
            description: "当对话中明确需要执行一项具体任务并交由用户确认开工或加入待办时调用，生成一张任务提议卡。".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "简短任务标题" },
                    "task": { "type": "string", "description": "具体做法与要求" },
                    "doneCriteria": { "type": "string", "description": "验收标准（可选）" }
                },
                "required": ["title", "task"]
            }),
        },
    ]
}

/// 负责人私聊专属直连只读多轮引擎：
/// - 零 CLI 启动、零命令行分叉；
/// - 挂载只读文件工具（工作副本 + 项目根）与真实结构化出卡工具（不靠正则猜括号）；
/// - 吃入结构化多轮历史（私聊 + 群内 @ + 历史轮次摘要），保证同一负责人记忆贯通。
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_direct_owner_dm(
    target: &DirectTarget,
    work_root: &Path,
    extra_dirs: &[String],
    system_prompt: String,
    prior_history: Vec<LlmMessage>,
    user_question: String,
    allow_proposals: bool,
    on_update: Option<&mut (dyn FnMut(StreamUpdate) + '_)>,
    on_run_started: impl FnOnce(&str),
) -> Result<(DirectAgentResult, crate::project_group::OwnerDmProposalsDto), String> {
    let mut proposals = crate::project_group::OwnerDmProposalsDto::default();
    let extra_tools = if allow_proposals {
        owner_dm_proposal_tool_definitions()
    } else {
        Vec::new()
    };
    let mut handler = |name: &str, input: &Value| -> Result<String, String> {
        let redact = |s: &str| crate::sessions::redact_sensitive_text(s.trim());
        match name {
            "propose_draft_plan" => {
                let summary = input
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(redact)
                    .unwrap_or_default();
                let additions = input
                    .get("additions")
                    .and_then(Value::as_str)
                    .map(redact)
                    .unwrap_or_default();
                let decisions = input
                    .get("decisions")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| {
                                let q = item.get("q").and_then(Value::as_str).map(redact)?;
                                let a = item.get("answer").and_then(Value::as_str).map(redact)?;
                                if q.is_empty() || a.is_empty() {
                                    None
                                } else {
                                    Some(crate::project_group::OwnerDmDecisionProposalDto {
                                        q,
                                        answer: a,
                                    })
                                }
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                if summary.is_empty() && additions.is_empty() && decisions.is_empty() {
                    return Err("方案卡至少需要 summary / additions / decisions 之一".into());
                }
                proposals.draft_plan = Some(crate::project_group::OwnerDmDraftPlanDto {
                    summary: if summary.is_empty() {
                        "本步商定方案".into()
                    } else {
                        summary
                    },
                    decisions,
                    additions,
                });
                Ok("已生成「方案卡」供用户确认写进任务书草稿（不会自动写文件）；请用简明文字补充给用户。".into())
            }
            "propose_kickoff_ready" => {
                let summary = input
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(redact)
                    .unwrap_or_default();
                if summary.is_empty() {
                    return Err("开工卡需要 summary".into());
                }
                proposals.kickoff_ready =
                    Some(crate::project_group::OwnerDmKickoffReadyDto { summary });
                Ok("已生成「开工卡」供用户确认开工；请用简明文字补充说明。".into())
            }
            "propose_task" => {
                let title = input
                    .get("title")
                    .and_then(Value::as_str)
                    .map(redact)
                    .unwrap_or_default();
                let task = input
                    .get("task")
                    .and_then(Value::as_str)
                    .map(redact)
                    .unwrap_or_default();
                let done_criteria = input
                    .get("doneCriteria")
                    .and_then(Value::as_str)
                    .map(redact)
                    .unwrap_or_default();
                if title.is_empty() || task.is_empty() {
                    return Err("任务提议卡需要 title 和 task".into());
                }
                proposals.proposed_task = Some(crate::project_group::OwnerDmProposeTaskDto {
                    title,
                    task,
                    done_criteria,
                });
                Ok("已生成「任务提议卡」供用户确认执行；请用简明文字补充说明。".into())
            }
            other => Err(format!("未知工具：{other}")),
        }
    };
    let handler_opt: Option<&mut (dyn FnMut(&str, &Value) -> Result<String, String> + '_)> =
        if allow_proposals {
            Some(&mut handler)
        } else {
            None
        };
    let (res, _) = run_agent_loop(
        target,
        "headless:ai-prompt:owner-dm-direct",
        work_root,
        extra_dirs,
        system_prompt,
        prior_history,
        user_question,
        &[],
        None,
        extra_tools,
        handler_opt,
        Duration::from_secs(300),
        Duration::from_secs(120),
        on_update,
        on_run_started,
    )?;
    Ok((res, proposals))
}

/// 通用只读查文件代理入口（供 `ai_inspect_readonly`：审稿人 / 研讨 / 侧边提问 / 跨厂商会诊复用）
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_direct_readonly_inspect(
    target: &DirectTarget,
    project_root: &Path,
    extra_dirs: &[String],
    prompt: String,
    images: &[String],
    total_timeout: Duration,
    idle_timeout: Duration,
    on_update: Option<&mut (dyn FnMut(StreamUpdate) + '_)>,
    on_run_started: impl FnOnce(&str),
) -> Result<(String, Option<f64>), String> {
    let root_s = project_root.to_string_lossy();
    let extra_note = if extra_dirs.is_empty() {
        String::new()
    } else {
        format!("\n允许只读查看的额外目录：\n{}", extra_dirs.join("\n"))
    };
    let system_prompt = format!(
        "你处于严格只读核查模式，当前工作目录：{root_s}。{extra_note}\n\
        你可以调用 `read_file`、`glob_files`、`grep_files` 只读核对项目文件内容；不要修改文件，也不要假装执行了命令。\n\
        请先完成所有必要的文件读取，最后再一次性输出清晰、准确的中文回答。"
    );
    let (res, _) = run_agent_loop(
        target,
        "headless:ai-prompt:direct-inspect",
        project_root,
        extra_dirs,
        system_prompt,
        Vec::new(),
        prompt,
        images,
        None,
        Vec::new(),
        None,
        total_timeout,
        idle_timeout,
        on_update,
        on_run_started,
    )?;
    Ok((res.text, res.cost_usd))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::direct_llm::WireKind;

    struct TmpDir(PathBuf);
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn tmp_dir(tag: &str) -> TmpDir {
        let p = std::env::temp_dir().join(format!("mesa-direct-agent-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&p).unwrap();
        TmpDir(p)
    }

    #[test]
    fn readonly_file_tools_enforce_path_jail_and_read_grep_glob() {
        let root = tmp_dir("jail");
        let outside = tmp_dir("outside");
        fs::create_dir_all(root.0.join("src")).unwrap();
        fs::write(root.0.join("src/hello.md"), "第一行\n关键词 ALPHA 在这里\n第三行\n").unwrap();
        fs::write(outside.0.join("secret.txt"), "top secret").unwrap();

        // 正常读取
        let content = tool_read_file(&json!({ "path": "src/hello.md" }), &root.0, &[]).unwrap();
        assert!(content.contains("关键词 ALPHA"));
        assert!(content.contains("2 |"));

        // 越狱路径必须拒收
        let outside_str = outside.0.join("secret.txt").to_string_lossy().into_owned();
        assert!(tool_read_file(&json!({ "path": outside_str }), &root.0, &[]).is_err());
        assert!(tool_read_file(&json!({ "path": "../outside/secret.txt" }), &root.0, &[]).is_err());

        // extra_dirs 明确放行的目录可读
        let extra = vec![outside.0.to_string_lossy().into_owned()];
        let ok_extra = tool_read_file(&json!({ "path": outside.0.join("secret.txt").to_string_lossy() }), &root.0, &extra).unwrap();
        assert!(ok_extra.contains("top secret"));

        // glob 与 grep
        let listed = tool_glob_files(&json!({ "pattern": "*.md" }), &root.0, &[]).unwrap();
        assert!(listed.contains("src/hello.md"));
        let hits = tool_grep_files(&json!({ "query": "alpha" }), &root.0, &[]).unwrap();
        assert!(hits.contains("src/hello.md:2:"));
    }

    #[test]
    fn multi_turn_tool_loop_reads_file_streams_steps_and_returns_answer() {
        let root = tmp_dir("loop");
        fs::write(root.0.join("notes.txt"), "实验温度：37.5 C\n").unwrap();

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let base_url = format!("http://{addr}");
        let srv_handle = std::thread::spawn(move || {
            // 第 1 轮：返回工具调用 read_file("notes.txt")
            let mut req1 = server.recv().unwrap();
            let mut b1 = String::new();
            let _ = req1.as_reader().read_to_string(&mut b1);
            let h1 = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream"[..]).unwrap();
            let sse1 = concat!(
                "data: {\"choices\":[{\"delta\":{\"content\":\"我先读一下文件\",\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\\\"notes.txt\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":40,\"completion_tokens\":10}}\n\n",
                "data: [DONE]\n\n"
            );
            let _ = req1.respond(tiny_http::Response::from_string(sse1).with_header(h1));

            // 第 2 轮：核对客户端把文件内容带回来了，然后输出终局答案
            let mut req2 = server.recv().unwrap();
            let mut b2 = String::new();
            let _ = req2.as_reader().read_to_string(&mut b2);
            assert!(b2.contains("37.5 C"), "第二轮必须携带 read_file 返回的文件内容");
            let h2 = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream"[..]).unwrap();
            let sse2 = concat!(
                "data: {\"choices\":[{\"delta\":{\"content\":\"文档里记录的温度是 37.5 C。\"},\"finish_reason\":\"stop\"}]}\n\n",
                "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":90,\"completion_tokens\":15}}\n\n",
                "data: [DONE]\n\n"
            );
            let _ = req2.respond(tiny_http::Response::from_string(sse2).with_header(h2));
        });

        let target = DirectTarget {
            source_id: "gw:mock".into(),
            display_name: "测试".into(),
            usage_agent: "direct-api".into(),
            wire: WireKind::OpenAiChat,
            base_url,
            model: "gpt-4o-mini".into(),
            api_key: Some("sk-test".into()),
            no_auth: false,
            anthropic_bearer: false,
            headers: Vec::new(),
            temperature: None,
            top_p: None,
            max_output_tokens: None,
            reasoning_effort: None,
            timeout_secs: None,
            supports_images: false,
        };

        let mut steps = Vec::new();
        let mut texts = Vec::new();
        let mut on_up = |u: StreamUpdate| {
            if let Some(s) = u.step {
                steps.push(s);
            }
            if let Some(t) = u.text {
                texts.push(t);
            }
        };
        let (ans, _) = run_direct_readonly_inspect(
            &target,
            &root.0,
            &[],
            "查一下实验温度是多少".into(),
            &[],
            Duration::from_secs(15),
            Duration::from_secs(15),
            Some(&mut on_up),
            |_| {},
        )
        .unwrap();
        srv_handle.join().unwrap();
        assert_eq!(ans, "文档里记录的温度是 37.5 C。");
        assert!(steps.iter().any(|s| s.contains("notes.txt")));
        assert!(texts.iter().any(|t| t.contains("37.5 C")));
    }

    #[test]
    fn owner_dm_tool_loop_reads_file_and_emits_structured_draft_plan() {
        let root = tmp_dir("owner-dm");
        fs::write(root.0.join("brief.md"), "检索范围：2020-2026 英文综述\n").unwrap();

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let base_url = format!("http://{addr}");
        let srv_handle = std::thread::spawn(move || {
            // 第 1 轮：调用 read_file 与 propose_draft_plan
            let mut req1 = server.recv().unwrap();
            let mut b1 = String::new();
            let _ = req1.as_reader().read_to_string(&mut b1);
            assert!(b1.contains("propose_draft_plan"), "请求应声明结构化方案卡工具");
            let h1 = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream"[..]).unwrap();
            let sse1 = concat!(
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\\\"brief.md\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                "data: [DONE]\n\n"
            );
            let _ = req1.respond(tiny_http::Response::from_string(sse1).with_header(h1));

            // 第 2 轮：调用 propose_draft_plan
            let mut req2 = server.recv().unwrap();
            let mut b2 = String::new();
            let _ = req2.as_reader().read_to_string(&mut b2);
            assert!(b2.contains("2020-2026"));
            let h2 = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream"[..]).unwrap();
            let sse2 = concat!(
                "data: {\"choices\":[{\"delta\":{\"content\":\"我按简报整理了一版方案，确认后可直接写入任务书。\",\"tool_calls\":[{\"index\":0,\"id\":\"c2\",\"function\":{\"name\":\"propose_draft_plan\",\"arguments\":\"{\\\"summary\\\":\\\"2020-2026 英文综述检索方案\\\",\\\"decisions\\\":[{\\\"q\\\":\\\"年份范围\\\",\\\"answer\\\":\\\"2020-2026\\\"}],\\\"additions\\\":\\\"优先 Web of Science 与 Scopus\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                "data: [DONE]\n\n"
            );
            let _ = req2.respond(tiny_http::Response::from_string(sse2).with_header(h2));

            // 第 3 轮：结束文字
            let mut req3 = server.recv().unwrap();
            let mut b3 = String::new();
            let _ = req3.as_reader().read_to_string(&mut b3);
            assert!(b3.contains("方案卡"));
            let h3 = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream"[..]).unwrap();
            let sse3 = concat!(
                "data: {\"choices\":[{\"delta\":{\"content\":\"请核对下方方案卡。\"},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n"
            );
            let _ = req3.respond(tiny_http::Response::from_string(sse3).with_header(h3));
        });

        let target = DirectTarget {
            source_id: "gw:mock".into(),
            display_name: "测试".into(),
            usage_agent: "direct-api".into(),
            wire: WireKind::OpenAiChat,
            base_url,
            model: "gpt-4o-mini".into(),
            api_key: Some("sk-test".into()),
            no_auth: false,
            anthropic_bearer: false,
            headers: Vec::new(),
            temperature: None,
            top_p: None,
            max_output_tokens: None,
            reasoning_effort: None,
            timeout_secs: None,
            supports_images: false,
        };
        let mut steps = Vec::new();
        let mut on_up = |u: StreamUpdate| {
            if let Some(s) = u.step {
                steps.push(s);
            }
        };
        let (res, props) = run_direct_owner_dm(
            &target,
            &root.0,
            &[],
            "你是文献检索负责人".into(),
            Vec::new(),
            "帮我定一下检索方案".into(),
            true,
            Some(&mut on_up),
            |_| {},
        )
        .unwrap();
        srv_handle.join().unwrap();
        assert!(res.text.contains("整理了一版方案"));
        assert!(steps.iter().any(|s| s.contains("方案卡")));
        let plan = props.draft_plan.expect("应返回结构化方案卡");
        assert_eq!(plan.summary, "2020-2026 英文综述检索方案");
        assert_eq!(plan.decisions.len(), 1);
        assert_eq!(plan.decisions[0].answer, "2020-2026");
        assert!(plan.additions.contains("Web of Science"));
    }
}
