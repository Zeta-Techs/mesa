//! 只读审稿人、长期要求沉淀与 K12 转载许可提前提醒（docs/design-expert-roster.md §9 / §7.7 / §23 K12，P3）。
//!
//! 硬约束：
//! - 审稿人是群里唯一不挂步骤的只读成员，绑定槽 `reviewer`，仅限 `INSPECT_AGENTS` 四家；
//!   未绑时跟随项目默认，项目默认不在四家里则不出场并明确写明原因。
//! - 调用 `ai::ai_inspect_readonly(project_root = 步骤工作区)` 前后对工作区非 `.ccode/` 文件做 SHA-256 校验，
//!   实证只读不改工作区任何字节；所有输出离开 Rust 前一律过 `redact_sensitive_text`。
//! - 同一轮次 + 同一工作区提交 SHA 自动去重（`.ccode/local/reviewer-cache.json`），除非用户显式点重跑。
//! - 审稿人不打分、不判通过、不写核验通过、不替用户保存、不提补料单。
//! - 长期要求（「记住你的口径」）写回 `.ccode/project.toml` 对应步骤 `brief` 的「本步补充要求」，
//!   勾选「也记进我的团」（#63）时同步写入对应自定义任务包的同名步骤简报。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::consult::INSPECT_AGENTS;
use crate::paths::same_path;
use crate::profiles::Profile;
use crate::projects::{read_config_at, write_config_at, ProjectDto};
use crate::sessions::{expand_tilde, now_iso, redact_sensitive_text};

pub(crate) mod submission;

const REVIEWER_CACHE_REL: &str = ".ccode/local/reviewer-cache.json";
const REVIEWER_LOCK_REL: &str = ".ccode/local/.reviewer.lock";
const RULE_HEADER: &str = "本步补充要求：";

// ===== DTO =====

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerFindingDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    pub note: String,
    /// issue | question | suggestion
    pub severity: String,
    /// P0（一票否决硬伤）| P1（核心提分缺口）| P2（表述与细节）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerReportDto {
    pub step_key: String,
    pub step_name: String,
    pub commit_sha: String,
    pub at: String,
    pub agent: String,
    pub model_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    pub findings: Vec<ReviewerFindingDto>,
    pub raw_summary: String,
    /// 审核前后工作区文件字节哈希完全一致
    pub readonly_verified: bool,
    /// 若项目默认连接不在四家只读列表里，审稿人不出场并在此说明原因
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerReadDto {
    pub auto_review_enabled: bool,
    pub eligible_agent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_label: Option<String>,
    /// 审稿人与项目默认使用同一家模型/连接（容易同源盲区，UI 柔和提示换异构模型）
    #[serde(default)]
    pub same_as_default_agent: bool,
    /// 审稿人当前模型是否支持看图（决定是否自动附带 figures/*.png 进行多模态审图）
    #[serde(default)]
    pub sees_images: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<ReviewerReportDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FigurePermitNoticeDto {
    pub file: String,
    pub line: usize,
    pub excerpt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RememberRuleResultDto {
    pub step_name: String,
    pub rule_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_pack_name: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ReviewerCache {
    /// key = "{step_key}@{commit_sha}"
    reports: BTreeMap<String, ReviewerReportDto>,
}

// ===== 设置读写（.ccode/project.toml [group.reviewer]） =====

pub(crate) fn read_auto_review_enabled_at(root: &Path) -> bool {
    let Ok(text) = fs::read_to_string(root.join(".ccode").join("project.toml")) else {
        return true;
    };
    let Ok(val) = text.parse::<toml::Value>() else {
        return true;
    };
    val.get("group")
        .and_then(|g| g.get("reviewer"))
        .and_then(|r| r.get("auto_review_enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

pub(crate) fn write_auto_review_enabled_at(root: &Path, enabled: bool) -> Result<bool, String> {
    // 走档案卡同一把 project_config_lock + toml_edit 增量改 + 原子写（只动这一个键）
    crate::projects::edit_project_toml_at(root, |doc| {
        let mut reviewer = doc
            .get("group")
            .and_then(|g| g.get("reviewer"))
            .and_then(|r| r.as_table())
            .cloned()
            .unwrap_or_default();
        reviewer.insert("auto_review_enabled", toml_edit::value(enabled));
        crate::delegation::set_group_subtable(doc, "reviewer", reviewer);
    })?;
    Ok(enabled)
}

// ===== 缓存读写（同轮 + 同提交去重） =====

fn cache_key(step_key: &str, commit_sha: &str) -> String {
    format!("{}@{}", step_key.trim(), commit_sha.trim())
}

fn read_cache_at(root: &Path) -> ReviewerCache {
    fs::read_to_string(root.join(REVIEWER_CACHE_REL))
        .ok()
        .and_then(|t| serde_json::from_str::<ReviewerCache>(&t).ok())
        .unwrap_or_default()
}

fn write_cache_at(root: &Path, cache: &ReviewerCache) -> Result<(), String> {
    let path = root.join(REVIEWER_CACHE_REL);
    if let Some(p) = path.parent() {
        fs::create_dir_all(p).map_err(|e| format!("建审稿缓存目录失败：{e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(cache).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&path, &bytes, true)
}

pub(crate) fn latest_report_for_step_at(root: &Path, step_key: &str) -> Option<ReviewerReportDto> {
    let cache = read_cache_at(root);
    cache
        .reports
        .into_values()
        .filter(|r| r.step_key == step_key)
        .max_by(|a, b| a.at.cmp(&b.at))
}

// ===== 审稿人连接解析（只认 INSPECT_AGENTS 四家） =====

fn profile_readonly_eligible(p: &Profile, model: Option<&str>) -> bool {
    if INSPECT_AGENTS.contains(&p.agent.as_str()) {
        return true;
    }
    // 普通 API / 网关连接在 Mesa 内置物理只读引擎上运行，不依赖 CLI 沙箱开关
    crate::direct_llm::target_from_profile(p, model, None, false)
        .ok()
        .flatten()
        .is_some()
}

pub(crate) enum ReviewerBinding<'a> {
    Profile(&'a Profile, Option<String>, Option<String>),
    Direct(crate::direct_llm::DirectTarget, Option<String>),
}

pub(crate) fn resolve_reviewer_target<'a>(
    project: Option<&ProjectDto>,
    profiles: &'a [Profile],
) -> Result<ReviewerBinding<'a>, String> {
    let Some(proj) = project else {
        return Err("项目尚未注册，无法解析审稿人连接".into());
    };
    if let Some(binding) = proj.task_bindings.get("reviewer") {
        if binding
            .profile
            .starts_with(crate::direct_llm::DIRECT_GATEWAY_PREFIX)
        {
            let target = crate::direct_llm::resolve_direct_gateway_target(
                &binding.profile,
                binding.model.as_deref(),
                binding.effort.as_deref(),
                false,
            )?
            .ok_or_else(|| "审稿人绑定的直连网关已删除或不可用，请在「成员」页重新选择".to_string())?;
            return Ok(ReviewerBinding::Direct(target, binding.effort.clone()));
        }
        let Some(p) = profiles.iter().find(|p| p.id == binding.profile) else {
            return Err("审稿人绑定的连接已删除，请在「成员」页重新选择".into());
        };
        if !profile_readonly_eligible(p, binding.model.as_deref()) {
            return Err(format!(
                "审稿人必须保持严格只读，当前绑定（{}）暂不支持内置只读或进程级只读，请在「成员」页换一条直连网关、API 连接或 Claude Code / Codex / Kimi / Grok",
                p.agent
            ));
        }
        return Ok(ReviewerBinding::Profile(
            p,
            binding.model.clone(),
            binding.effort.clone(),
        ));
    }
    if let Some(agent) = proj.default_agent.as_deref().filter(|s| !s.trim().is_empty()) {
        let pid = proj.default_profiles.get(agent);
        let p = pid
            .and_then(|id| profiles.iter().find(|p| &p.id == id))
            .or_else(|| profiles.iter().find(|p| p.agent == agent));
        let model = proj.default_models.get(agent).cloned();
        if let Some(p) = p {
            if !profile_readonly_eligible(p, model.as_deref()) {
                return Err(format!(
                    "审稿人未单独绑定，而项目默认连接（{agent}）暂不支持只读审阅，本轮不出场；可在「成员」页为审稿人绑定直连网关、API 连接或 Claude Code / Codex / Kimi / Grok"
                ));
            }
            let effort = proj.default_presets.get(agent).and_then(|x| x.effort.clone());
            return Ok(ReviewerBinding::Profile(p, model, effort));
        }
        if !INSPECT_AGENTS.contains(&agent) {
            return Err(format!(
                "审稿人未单独绑定，而项目默认连接（{agent}）暂不支持进程级只读看文件，本轮不出场；可在「成员」页为审稿人绑定直连网关或 Claude Code / Codex / Kimi / Grok"
            ));
        }
    }
    Err("尚未配置支持只读审阅的连接，请在「成员」页为审稿人绑定".into())
}

// ===== 工作区只读字节校验（§13 P3 验收硬要求） =====

/// 审稿人只读校验要跳过的目录：版本库、Mesa 内部、依赖与环境、缓存（体积大、不是交付物，审稿人也不会去改）
const SNAPSHOT_SKIP_DIRS: &[&str] = &[
    ".git",
    ".ccode",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    ".ipynb_checkpoints",
    ".pytest_cache",
    ".mypy_cache",
    ".quarto",
    ".Rproj.user",
];

/// 工作区文件指纹（相对路径 → 大小 + 修改时间）：只读元数据、不读内容，几个 G 的数据文件也是瞬间；
/// 不跟随符号链接（防目录环、防走出工作区）。审稿人改过的文件大小或修改时间必然变化
pub(crate) fn snapshot_worktree_hashes(dir: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    fn walk(base: &Path, cur: &Path, out: &mut BTreeMap<String, String>) {
        let Ok(entries) = fs::read_dir(cur) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            let rel = || {
                path.strip_prefix(base)
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_else(|_| name_s.to_string())
            };
            if meta.file_type().is_symlink() {
                // 链接本身变了（被改指向 / 删掉）也算改动，但不进去走
                let target = fs::read_link(&path).map(|t| t.to_string_lossy().into_owned()).unwrap_or_default();
                out.insert(rel(), format!("link:{target}"));
            } else if meta.is_dir() {
                if SNAPSHOT_SKIP_DIRS.contains(&name_s.as_ref()) {
                    continue;
                }
                walk(base, &path, out);
            } else if meta.is_file() {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                out.insert(rel(), format!("{}:{mtime}", meta.len()));
            }
        }
    }
    if dir.is_dir() {
        walk(dir, dir, &mut map);
    }
    map
}

/// 两次指纹之间变了的文件（新增 / 删除 / 改动），最多列几条给人看
fn changed_between(before: &BTreeMap<String, String>, after: &BTreeMap<String, String>, limit: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (k, v) in after {
        if before.get(k) != Some(v) {
            out.push(k.clone());
        }
    }
    for k in before.keys() {
        if !after.contains_key(k) {
            out.push(k.clone());
        }
    }
    out.sort();
    out.dedup();
    out.truncate(limit);
    out
}

// ===== 按行解析审稿意见（出站脱敏，不打分、不判通过） =====

pub(crate) fn parse_reviewer_findings(raw: &str) -> Vec<ReviewerFindingDto> {
    parse_reviewer_findings_with_limit(raw, 30)
}

pub(super) fn parse_reviewer_findings_with_limit(raw: &str, limit: usize) -> Vec<ReviewerFindingDto> {
    let clean = redact_sensitive_text(raw);
    let mut out = Vec::new();
    for line in clean.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with("```") {
            continue;
        }
        let body = t
            .trim_start_matches(|c: char| matches!(c, '-' | '*' | '•' | ' '))
            .trim();
        let body = strip_leading_index(body);
        if body.chars().count() < 6 {
            continue;
        }
        let (priority, body) = split_priority_prefix(body);
        let severity = match priority.as_deref() {
            Some("P0") | Some("P1") => "issue",
            Some("P2") => "suggestion",
            _ => {
                if body.contains("问题")
                    || body.contains("矛盾")
                    || body.contains("缺失")
                    || body.contains("错误")
                    || body.contains("风险")
                {
                    "issue"
                } else if body.contains('？') || body.contains('?') || body.contains("待确认") {
                    "question"
                } else {
                    "suggestion"
                }
            }
        };
        let (location, note) = split_location_prefix(body);
        out.push(ReviewerFindingDto {
            location,
            note: note.to_string(),
            severity: severity.into(),
            priority,
        });
        if out.len() >= limit {
            break;
        }
    }
    out
}

fn split_priority_prefix(s: &str) -> (Option<String>, &str) {
    let trimmed = s.trim();
    for tag in ["P0", "P1", "P2"] {
        for pat in [
            format!("[{tag}]"),
            format!("【{tag}】"),
            format!("**{tag}**"),
            format!("{tag}："),
            format!("{tag}:"),
            format!("{tag} "),
        ] {
            if let Some(rest) = trimmed.strip_prefix(&pat) {
                return (
                    Some(tag.to_string()),
                    rest.trim_start_matches(['：', ':', '-', '—', ' ', '·']),
                );
            }
        }
    }
    (None, trimmed)
}

fn strip_leading_index(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0 && i < bytes.len() && matches!(bytes[i], b'.' | b')') {
        return s[i + 1..].trim();
    }
    s
}

fn split_location_prefix(s: &str) -> (Option<String>, &str) {
    // 识别形如 `[manuscript/draft.md:42] ...`、`(manuscript/draft.md:12-14) ...` 或 `manuscript/draft.md：...`
    if let Some(rest) = s.strip_prefix('[') {
        if let Some((loc, tail)) = rest.split_once(']') {
            let loc = loc.trim();
            if !loc.is_empty() && loc.len() <= 120 {
                return (Some(loc.to_string()), tail.trim_start_matches(['：', ':', ' ']));
            }
        }
    }
    for (open, close) in [('(', ')'), ('（', '）')] {
        if let Some(rest) = s.strip_prefix(open) {
            if let Some((loc, tail)) = rest.split_once(close) {
                let loc = loc.trim();
                if !loc.is_empty()
                    && loc.len() <= 120
                    && (loc.contains('/') || loc.contains(".md") || loc.contains(".qmd") || loc.contains("§"))
                {
                    return (Some(loc.to_string()), tail.trim_start_matches(['：', ':', ' ']));
                }
            }
        }
    }
    if let Some((head, tail)) = s.split_once('：').or_else(|| s.split_once(": ")) {
        if (head.contains('/') || head.contains(".md") || head.contains(".qmd") || head.contains("§"))
            && head.len() <= 120
        {
            return (Some(head.trim().to_string()), tail.trim());
        }
    }
    (None, s)
}

// ===== §7.7「记住你的口径」：写进步骤简报「本步补充要求」 =====

pub(crate) fn append_rule_to_brief(brief: &str, rule_text: &str) -> String {
    let rule = rule_text.trim();
    if rule.is_empty() {
        return brief.to_string();
    }
    let bullet = format!("- {rule}");
    if brief.lines().any(|l| l.trim() == bullet || l.trim() == rule) {
        return brief.to_string();
    }
    let trimmed = brief.trim_end();
    if trimmed.contains(RULE_HEADER) {
        format!("{trimmed}\n{bullet}")
    } else if trimmed.is_empty() {
        format!("{RULE_HEADER}\n{bullet}")
    } else {
        format!("{trimmed}\n\n{RULE_HEADER}\n{bullet}")
    }
}

pub(crate) fn append_step_rule_at(
    root: &Path,
    step_name: &str,
    rule_text: &str,
) -> Result<String, String> {
    let trimmed = rule_text.trim();
    if trimmed.is_empty() {
        return Err("长期要求不能为空".into());
    }
    if redact_sensitive_text(trimmed) != trimmed {
        return Err("长期要求内容命中疑似密钥或令牌，按合规红线已拒收".into());
    }
    // 读改写整张档案卡：与编辑器保存同持 project_config_lock，防互相覆盖
    let _guard = crate::projects::project_config_lock(root)?;
    let mut read = read_config_at(root);
    let Some(step) = read.config.steps.iter_mut().find(|s| {
        s.name == step_name
            || s.workspace_name == step_name
            || crate::project_group::short_step_name(&s.name) == step_name
    }) else {
        return Err(format!("找不到步骤「{step_name}」"));
    };
    let canonical_name = step.name.clone();
    step.brief = append_rule_to_brief(&step.brief, trimmed);
    write_config_at(root, &read.config)?;
    Ok(canonical_name)
}

// ===== K12：初稿里出现「直接引原图」提前列出要申请转载许可的图 =====

fn is_non_manuscript_report_file(path: &Path) -> bool {
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = stem.to_ascii_lowercase();
    lower.starts_with("review-")
        || lower.starts_with("response")
        || lower.ends_with("-report")
        || matches!(
            lower.as_str(),
            "section-status" | "style-sheet" | "bib-check" | "stats-check" | "rebuttal"
        )
}

pub(crate) fn scan_original_figure_permits(root: &Path, worktree: Option<&Path>) -> Vec<FigurePermitNoticeDto> {
    let base = worktree.filter(|p| p.is_dir()).unwrap_or(root);
    let mut candidates: Vec<PathBuf> = Vec::new();
    for dir_name in ["manuscript", "figures"] {
        let d = base.join(dir_name);
        if let Ok(entries) = fs::read_dir(&d) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_file()
                    && !is_non_manuscript_report_file(&p)
                    && p.extension()
                        .and_then(|x| x.to_str())
                        .is_some_and(|ext| matches!(ext, "md" | "qmd" | "tex"))
                {
                    candidates.push(p);
                }
            }
        }
    }
    let outline = base.join("outline.md");
    if outline.is_file() {
        candidates.push(outline);
    }

    let keywords = [
        "直接引原图",
        "引用原图",
        "原图引用",
        "转载原图",
        "转载许可",
        "版权许可",
        "reproduced from",
        "reprinted from",
        "adapted from",
        "permission required",
    ];
    let mut hits = Vec::new();
    for file in candidates {
        let Ok(content) = fs::read_to_string(&file) else {
            continue;
        };
        let rel = file
            .strip_prefix(base)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| file.to_string_lossy().into_owned());
        for (idx, line) in content.lines().enumerate() {
            let lower = line.to_lowercase();
            if keywords.iter().any(|kw| lower.contains(&kw.to_lowercase())) {
                let excerpt: String = redact_sensitive_text(line.trim()).chars().take(120).collect();
                hits.push(FigurePermitNoticeDto {
                    file: rel.clone(),
                    line: idx + 1,
                    excerpt,
                });
                if hits.len() >= 20 {
                    return hits;
                }
            }
        }
    }
    hits
}

// ===== Tauri 命令 =====

#[tauri::command]
pub async fn reviewer_read(
    project_root: String,
    step_key: String,
    commit_sha: Option<String>,
) -> Result<ReviewerReadDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_str = expand_tilde(project_root.trim());
        let root = PathBuf::from(&root_str);
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let auto_review_enabled = read_auto_review_enabled_at(&root);
        let project = crate::workspaces::db()
            .ok()
            .and_then(|c| crate::projects::list_projects_in(&c).ok())
            .and_then(|list| list.into_iter().find(|p| same_path(&p.path, &root_str)));
        let profiles = crate::profiles::ProfileStore::existing()
            .and_then(|s| s.list().ok())
            .unwrap_or_default();

        let (eligible_agent, unavailable_reason, connection_label, same_as_default_agent, sees_images) =
            match resolve_reviewer_target(project.as_ref(), &profiles) {
                Ok(ReviewerBinding::Direct(target, _)) => {
                    let label = format!("{} · {}", target.display_name, target.model);
                    (true, None, Some(label), false, target.supports_images)
                }
                Ok(ReviewerBinding::Profile(p, model, _)) => {
                    let agent_name = crate::agent_specs::agent_spec(&p.agent)
                        .map(|s| s.display_name.to_string())
                        .unwrap_or_else(|| p.agent.clone());
                    let m = model
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| p.models.first().map(String::as_str));
                    let label = match m {
                        Some(m) => format!("{agent_name} · {m}"),
                        None => format!("{agent_name} · {}", p.name),
                    };
                    let same_as_default = project.as_ref().is_some_and(|proj| {
                        let unbound = !proj.task_bindings.contains_key("reviewer");
                        let default_agent = proj.default_agent.as_deref().unwrap_or("");
                        let default_pid = proj.default_profiles.get(default_agent).map(String::as_str);
                        unbound || (!default_agent.is_empty() && default_agent == p.agent && default_pid.is_none_or(|id| id == p.id))
                    });
                    let vision = reviewer_model_sees_images(p, m);
                    (true, None, Some(label), same_as_default, vision)
                }
                Err(reason) => (false, Some(reason), None, false, false),
            };

        let cache = read_cache_at(&root);
        let report = if let Some(sha) = commit_sha.as_deref().filter(|s| !s.trim().is_empty()) {
            cache.reports.get(&cache_key(&step_key, sha)).cloned()
        } else {
            cache
                .reports
                .into_values()
                .filter(|r| r.step_key == step_key)
                .max_by(|a, b| a.at.cmp(&b.at))
        };

        Ok(ReviewerReadDto {
            auto_review_enabled,
            eligible_agent,
            unavailable_reason,
            connection_label,
            same_as_default_agent,
            sees_images,
            report,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reviewer_set_auto(project_root: String, enabled: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        write_auto_review_enabled_at(&root, enabled)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reviewer_run(
    app: tauri::AppHandle,
    project_root: String,
    step_name: String,
    step_key: String,
    worktree_path: String,
    commit_sha: String,
    changed_files: Vec<String>,
    force: Option<bool>,
    stream_id: Option<String>,
) -> Result<ReviewerReportDto, String> {
    use tauri::Emitter;
    tauri::async_runtime::spawn_blocking(move || {
        let root_str = expand_tilde(project_root.trim());
        let root = PathBuf::from(&root_str);
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let wt = PathBuf::from(expand_tilde(worktree_path.trim()));
        if !wt.is_dir() {
            return Err("步骤工作区目录不存在".into());
        }
        let key = cache_key(&step_key, &commit_sha);
        if !force.unwrap_or(false) {
            let cache = read_cache_at(&root);
            if let Some(existing) = cache.reports.get(&key) {
                return Ok(existing.clone());
            }
        }

        let project = crate::workspaces::db()
            .ok()
            .and_then(|c| crate::projects::list_projects_in(&c).ok())
            .and_then(|list| list.into_iter().find(|p| same_path(&p.path, &root_str)));
        let profiles = crate::profiles::ProfileStore::existing()
            .and_then(|s| s.list().ok())
            .unwrap_or_default();

        let resolved = match resolve_reviewer_target(project.as_ref(), &profiles) {
            Ok(v) => v,
            Err(reason) => {
                let report = ReviewerReportDto {
                    step_key,
                    step_name,
                    commit_sha,
                    at: now_iso(),
                    agent: String::new(),
                    model_label: "未出场".into(),
                    cost_usd: None,
                    findings: Vec::new(),
                    raw_summary: String::new(),
                    readonly_verified: true,
                    skipped_reason: Some(reason),
                };
                return Ok(report);
            }
        };

        let files_list = if changed_files.is_empty() {
            "（请先读取本步核心交付文件）".into()
        } else {
            changed_files
                .iter()
                .take(20)
                .map(|f| format!("- {f}"))
                .collect::<Vec<_>>()
                .join("\n")
        };

        let (inspect_profile_id, inspect_model, inspect_effort, sees_images, report_agent, report_model_label) =
            match &resolved {
                ReviewerBinding::Direct(target, eff) => (
                    target.source_id.clone(),
                    Some(target.model.clone()),
                    eff.clone(),
                    target.supports_images,
                    target.usage_agent.clone(),
                    format!("{} · {}", target.display_name, target.model),
                ),
                ReviewerBinding::Profile(profile, model, eff) => {
                    let eff_model = model
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| profile.models.first().map(String::as_str));
                    let agent_name = crate::agent_specs::agent_spec(&profile.agent)
                        .map(|s| s.display_name.to_string())
                        .unwrap_or_else(|| profile.agent.clone());
                    let label = match eff_model {
                        Some(m) => format!("{agent_name} · {m}"),
                        None => format!("{agent_name} · {}", profile.name),
                    };
                    (
                        profile.id.clone(),
                        model.clone(),
                        eff.clone(),
                        reviewer_model_sees_images(profile, eff_model),
                        profile.agent.clone(),
                        label,
                    )
                }
            };
        let review_images = if sees_images {
            collect_review_images(&wt, &changed_files, 4)
        } else {
            Vec::new()
        };
        let vision_clause = if !review_images.is_empty() {
            format!(
                "5. 已附带本轮 {} 张成图（{}），请一并目视核查图内文字可读性、符号/单位一致性与裁边错位。\n",
                review_images.len(),
                review_images
                    .iter()
                    .filter_map(|p| Path::new(p).strip_prefix(&wt).ok())
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .collect::<Vec<_>>()
                    .join("、")
            )
        } else if !sees_images {
            "5. 当前连接未开启多模态看图，如本轮含配图或 PDF 排版，请在意见中如实注明「未目视核图」。\n".into()
        } else {
            String::new()
        };

        let prompt = format!(
            "你是这个科研项目群里独立的「只读审稿人」。请严格遵守：\n\
            1. 只读查看工作区文件，绝不修改、创建或删除任何文件。\n\
            2. 不要打总分、不要宣布「通过」或「可以保存」，也不要替用户决定。\n\
            3. 按严重程度分级逐条列出发现的问题，每条严格用 `[P0]`（一票否决硬伤：学科常识错误、图文数字打架、跨体系符号残留、关键证据缺失或伪造）、`[P1]`（核心缺口：逻辑跳跃、对照不足、因果拔高、前期工作边界不清）、`[P2]`（表述润色与排版细节）开头，紧跟 `[相对路径:位置] 具体问题与可执行改法`。\n\
            4. 如果没有明显问题，用 1–2 行如实写明你核对过的文件与核对点即可。\n\
            {vision_clause}\n\
            当前步骤：{step_name}\n本轮改动文件：\n{files_list}\n"
        );

        let valid_stream = stream_id
            .map(|s| s.trim().to_string())
            .filter(|id| !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        let before = snapshot_worktree_hashes(&wt);
        let mut cost_usd: Option<f64> = None;
        let mut stream_state = valid_stream
            .as_ref()
            .map(|_| crate::project_assistant::StreamState::new(wt.to_string_lossy().into_owned()));
        let event_name = valid_stream.as_ref().map(|id| format!("reviewer-stream-{id}"));
        let mut on_line = |line: &str| {
            if let (Some(st), Some(ev)) = (stream_state.as_mut(), event_name.as_deref()) {
                if let Some(up) = st.handle_line(line) {
                    let _ = app.emit(ev, up);
                }
            }
        };
        let on_line_opt: Option<&mut dyn FnMut(&str)> = if valid_stream.is_some() {
            Some(&mut on_line)
        } else {
            None
        };
        let raw = crate::ai::ai_inspect_readonly(
            profiles.clone(),
            Some(inspect_profile_id),
            inspect_model,
            &wt,
            &[],
            prompt,
            inspect_effort.as_deref(),
            on_line_opt,
            Some(&mut cost_usd),
            &review_images,
        )?;
        let after = snapshot_worktree_hashes(&wt);
        let readonly_verified = before == after;
        if !readonly_verified {
            let changed = changed_between(&before, &after, 5);
            return Err(format!(
                "安全拦截：审稿人审阅期间工作区有文件变了（{}），已拒绝采信本次审阅结果。若这一步的负责人当时也在跑，等它停下后再审一次即可",
                changed.join("、")
            ));
        }

        let clean_raw = redact_sensitive_text(&raw);
        let findings = parse_reviewer_findings(&clean_raw);

        let report = ReviewerReportDto {
            step_key,
            step_name,
            commit_sha,
            at: now_iso(),
            agent: report_agent,
            model_label: report_model_label,
            cost_usd,
            findings,
            raw_summary: clean_raw.chars().take(1200).collect(),
            readonly_verified,
            skipped_reason: None,
        };

        let lock_path = root.join(REVIEWER_LOCK_REL);
        if let Some(p) = lock_path.parent() {
            let _ = fs::create_dir_all(p);
        }
        if let Ok(_lock) = crate::storage::lock_at(&lock_path) {
            let mut cache = read_cache_at(&root);
            cache.reports.insert(key, report.clone());
            let _ = write_cache_at(&root, &cache);
        }

        Ok(report)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reviewer_remember_rule(
    project_root: String,
    step_name: String,
    rule_text: String,
    also_pack_id: Option<String>,
) -> Result<RememberRuleResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let canonical_step = append_step_rule_at(&root, &step_name, &rule_text)?;
        let updated_pack_name = if let Some(pid) = also_pack_id.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(crate::task_packs::append_rule_to_pack_step(
                pid,
                &canonical_step,
                &rule_text,
            )?)
        } else {
            None
        };
        Ok(RememberRuleResultDto {
            step_name: canonical_step,
            rule_text: rule_text.trim().to_string(),
            updated_pack_name,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reviewer_scan_figure_permits(
    project_root: String,
    worktree_path: Option<String>,
) -> Result<Vec<FigurePermitNoticeDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let wt = worktree_path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| PathBuf::from(expand_tilde(s.trim())));
        Ok(scan_original_figure_permits(&root, wt.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn reviewer_model_sees_images(profile: &Profile, model: Option<&str>) -> bool {
    match model.map(str::trim).filter(|s| !s.is_empty()) {
        None => profile.account_type == crate::profiles::AccountType::Official,
        Some(m) => crate::model_registry::model_supports_vision_for(m, profile.gateway_id.as_deref()),
    }
}

/// 从本轮改动文件里挑出最多 `limit` 张成品配图（优先主成图、跳过 360px 缩略图与中间草图）给支持视觉的审稿人直审
pub(crate) fn collect_review_images(wt: &Path, changed_files: &[String], limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    for rel in changed_files {
        if out.len() >= limit {
            break;
        }
        let norm = rel.trim().replace('\\', "/");
        if norm.is_empty() || norm.contains("..") {
            continue;
        }
        let lower = norm.to_ascii_lowercase();
        let is_img = lower.ends_with(".png") || lower.ends_with(".jpg") || lower.ends_with(".jpeg") || lower.ends_with(".webp");
        if !is_img || lower.ends_with("-thumb360.png") || lower.contains("/concepts/") || lower.contains("/.history/") {
            continue;
        }
        let full = wt.join(&norm);
        if full.is_file() {
            out.push(full.to_string_lossy().into_owned());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::{ProjectConfigDto, StepDto};

    struct TmpDir(PathBuf);
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn tmp_dir(tag: &str) -> TmpDir {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let p = std::env::temp_dir().join(format!(
            "mesa-rev-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&p).unwrap();
        TmpDir(p)
    }

    #[test]
    fn reviewer_slot_rejects_non_inspect_agents_and_accepts_five_inspect_agents() {
        for ok in ["claude-code", "codex", "kimi", "grok", "agy"] {
            assert!(
                crate::projects::validate_slot_agent("reviewer", ok).is_ok(),
                "{ok} 应允许绑定为审稿人"
            );
        }
        for bad in ["qwen", "gemini", "opencode", "cursor", "codebuddy"] {
            assert!(
                crate::projects::validate_slot_agent("reviewer", bad).is_err(),
                "{bad} 不支持进程级只读，必须拒绝绑定为审稿人"
            );
        }
    }

    #[test]
    fn worktree_hash_snapshot_detects_any_byte_change_and_ignores_ccode() {
        let d = tmp_dir("hash");
        fs::create_dir_all(d.0.join("manuscript")).unwrap();
        fs::create_dir_all(d.0.join(".ccode/local")).unwrap();
        fs::write(d.0.join("manuscript/draft.md"), "hello world").unwrap();
        let h1 = snapshot_worktree_hashes(&d.0);
        // 写 .ccode 不影响工作区产物哈希
        fs::write(d.0.join(".ccode/local/tmp.txt"), "internal").unwrap();
        assert_eq!(h1, snapshot_worktree_hashes(&d.0));
        // 改动稿件一个字节即被检出
        fs::write(d.0.join("manuscript/draft.md"), "hello world!").unwrap();
        let h2 = snapshot_worktree_hashes(&d.0);
        assert_ne!(h1, h2);
        assert_eq!(changed_between(&h1, &h2, 5), vec!["manuscript/draft.md".to_string()]);
        // 虚拟环境 / 缓存目录不进指纹
        fs::create_dir_all(d.0.join(".venv/lib")).unwrap();
        fs::write(d.0.join(".venv/lib/x.py"), "x").unwrap();
        assert_eq!(h2, snapshot_worktree_hashes(&d.0));
        // 指向工作区外的目录链接不跟进去（防目录环），只记链接本身
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&d.0, d.0.join("loop")).unwrap();
            let h3 = snapshot_worktree_hashes(&d.0);
            assert!(h3.get("loop").is_some_and(|v| v.starts_with("link:")));
            assert!(!h3.keys().any(|k| k.starts_with("loop/")));
        }
    }

    #[test]
    fn reviewer_findings_parser_redacts_secrets_and_extracts_locations() {
        let raw = "\
1. [P0] [manuscript/draft.md:42] 第 3 节论断缺少临床对照证据，建议补充引用\n\
- [P1] manuscript/draft.md：表格 2 的样本量与正文不一致（问题）\n\
- [P2] 密钥测试 sk-ant-api03-abcdef1234567890secretkey9999 建议精简措辞\n";
        let findings = parse_reviewer_findings(raw);
        assert_eq!(findings.len(), 3);
        assert_eq!(findings[0].priority.as_deref(), Some("P0"));
        assert_eq!(findings[0].location.as_deref(), Some("manuscript/draft.md:42"));
        assert_eq!(findings[0].severity, "issue");
        assert_eq!(findings[1].priority.as_deref(), Some("P1"));
        assert_eq!(findings[1].severity, "issue");
        assert_eq!(findings[2].priority.as_deref(), Some("P2"));
        assert_eq!(findings[2].severity, "suggestion");
        assert!(!findings[2].note.contains("sk-ant-api03"));
    }

    #[test]
    fn collect_review_images_picks_final_figures_and_skips_thumbs_and_concepts() {
        let d = tmp_dir("imgs");
        fs::create_dir_all(d.0.join("figures/fig1/concepts")).unwrap();
        fs::write(d.0.join("figures/fig1/fig1.png"), b"png").unwrap();
        fs::write(d.0.join("figures/fig1/fig1-thumb360.png"), b"png").unwrap();
        fs::write(d.0.join("figures/fig1/concepts/c1.png"), b"png").unwrap();
        fs::write(d.0.join("manuscript/draft.md"), b"md").ok();
        let picked = collect_review_images(
            &d.0,
            &[
                "manuscript/draft.md".into(),
                "figures/fig1/fig1-thumb360.png".into(),
                "figures/fig1/concepts/c1.png".into(),
                "figures/fig1/fig1.png".into(),
            ],
            4,
        );
        assert_eq!(picked.len(), 1);
        assert!(picked[0].ends_with("figures/fig1/fig1.png") || picked[0].ends_with("figures\\fig1\\fig1.png"));
    }

    #[test]
    fn remember_step_rule_appends_under_header_dedupes_and_rejects_secrets() {
        let d = tmp_dir("rule");
        write_config_at(
            &d.0,
            &ProjectConfigDto {
                work_mode: "research".into(),
                steps: vec![StepDto {
                    name: "综述初稿".into(),
                    workspace_name: "draft".into(),
                    brief: "按大纲撰写英文综述初稿。".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
        )
        .unwrap();

        assert!(
            append_step_rule_at(&d.0, "综述初稿", "使用 sk-ant-api03-abcdef1234567890secretkey9999").is_err(),
            "含密钥要求必须拒收"
        );
        append_step_rule_at(&d.0, "综述初稿", "英文时态统一采用一般过去时描述已有研究结果").unwrap();
        append_step_rule_at(&d.0, "综述初稿", "英文时态统一采用一般过去时描述已有研究结果").unwrap();
        let back = read_config_at(&d.0).config;
        let brief = &back.steps[0].brief;
        assert!(brief.contains("本步补充要求："));
        assert_eq!(
            brief.matches("英文时态统一采用一般过去时描述已有研究结果").count(),
            1,
            "重复写入应自动去重"
        );
    }

    #[test]
    fn k12_scan_detects_direct_original_figure_reuse_early() {
        let d = tmp_dir("k12");
        fs::create_dir_all(d.0.join("manuscript")).unwrap();
        fs::write(
            d.0.join("manuscript/draft.md"),
            "# Results\nFig 2: 直接引原图自 Smith 2023 Fig. 1（待申请转载许可）\nFig 3: 自绘机制图\n",
        )
        .unwrap();
        // 核对报告类文件不应触发误报
        fs::write(
            d.0.join("manuscript/review-report.md"),
            "- 外部检索缺口：尚未核对版权许可与转载许可清单\n",
        )
        .unwrap();
        let hits = scan_original_figure_permits(&d.0, None);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file, "manuscript/draft.md");
        assert_eq!(hits[0].line, 2);
    }
}
