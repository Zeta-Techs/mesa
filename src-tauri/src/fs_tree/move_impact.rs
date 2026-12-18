//! 文件/目录重命名与移动前的引用影响预检、相对链接差异预览与安全同步更新（R08 / V08A / V08B）。
//!
//! 覆盖四类影响检测：
//! 1. **活动写者与定时计划**：检查当前目录是否存在正在运行的可写任务 / 本机长作业，以及关联的定时计划；
//! 2. **项目配置（`.ccode/project.toml`）**：检查 `[[resources]].path`、步骤 `inputs / optional_inputs / any_of_inputs / expected_artifacts` 与 `protected_paths`；
//! 3. **可安全自动更新的 Markdown / Quarto 相对链接**：仅在非围栏代码块的标准 `[text](rel#anchor)` / `![alt](rel)` 链接中，
//!    按所在文档目录精确解析命中被移动路径（或被移动目录下的子文件）时，生成旧链接 → 新链接差异预览并在确认且原行未变时原子更新；
//! 4. **待人工复核关联（`manual_review_refs`）**：代码脚本、BibTeX、围栏代码块或纯文本路径提及统一列为待查项（附文件与 1-based 行号供点击定位复核），绝不盲目替换。

use serde::Serialize;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use super::{expand_tilde, lexical_in_root, movable_source, move_path_sync, rename_path_sync};
use crate::projects::{read_config_at, update_config_at};

const SCAN_FILE_CAP: usize = 1500;
const TEXT_SCAN_MAX_BYTES: u64 = 1024 * 1024; // 1 MiB
const MANUAL_REF_CAP: usize = 80;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigRefUpdatePreviewDto {
    pub location: String,
    pub old_value: String,
    pub new_value: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SafeMarkdownLinkRewriteDto {
    pub referrer_rel_path: String,
    pub referrer_abs_path: String,
    pub line: usize,
    pub old_link: String,
    pub new_link: String,
    pub line_preview: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ManualRefReviewItemDto {
    pub referrer_rel_path: String,
    pub referrer_abs_path: String,
    pub line: usize,
    pub snippet: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PathMoveImpactDto {
    pub op_kind: String,
    pub old_abs_path: String,
    pub new_abs_path: String,
    pub old_rel_path: String,
    pub new_rel_path: String,
    pub is_dir: bool,
    pub active_writer_busy: bool,
    pub busy_reason: Option<String>,
    pub affected_schedules: Vec<String>,
    pub config_updates: Vec<ConfigRefUpdatePreviewDto>,
    pub safe_link_rewrites: Vec<SafeMarkdownLinkRewriteDto>,
    pub manual_review_refs: Vec<ManualRefReviewItemDto>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PathMoveExecutionReceiptDto {
    pub old_path: String,
    pub new_path: String,
    pub old_rel_path: String,
    pub new_rel_path: String,
    pub updated_config_count: usize,
    pub updated_markdown_files: Vec<String>,
    pub skipped_drifted_files: Vec<String>,
    pub manual_review_refs: Vec<ManualRefReviewItemDto>,
}

pub(crate) fn detect_active_writer_in_dir(dir: &str) -> bool {
    if cfg!(test) {
        return false;
    }
    crate::runs::has_active_writable_run_in(dir).unwrap_or(false)
        || !crate::host_jobs::active_blocking_run_ids(Some(dir))
            .unwrap_or_default()
            .is_empty()
}

fn norm_rel(rel: &str) -> String {
    rel.replace('\\', "/")
        .trim_start_matches("./")
        .trim_matches('/')
        .to_string()
}

fn rel_from_root(path: &Path, root: &Path) -> Option<String> {
    let p_plain = crate::paths::strip_verbatim(path.to_path_buf());
    let r_plain = crate::paths::strip_verbatim(root.to_path_buf());
    if let Ok(stripped) = p_plain.strip_prefix(&r_plain) {
        let s = norm_rel(&stripped.to_string_lossy());
        return (!s.is_empty()).then_some(s);
    }
    let p_str = p_plain.to_string_lossy().replace('\\', "/");
    let r_str = r_plain
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if crate::paths::path_within(&p_str, &r_str) && p_str.len() > r_str.len() {
        let s = norm_rel(&p_str[r_str.len()..]);
        return (!s.is_empty()).then_some(s);
    }
    None
}

fn rel_matches_moved(candidate_rel: &str, old_rel: &str, is_dir: bool) -> Option<String> {
    let cand = norm_rel(candidate_rel);
    let has_trailing_slash = candidate_rel.ends_with('/') || candidate_rel.ends_with('\\');
    if cand.eq_ignore_ascii_case(old_rel) && (cfg!(windows) || cand == old_rel) {
        return Some(String::new());
    }
    if cand == old_rel {
        return Some(String::new());
    }
    if is_dir {
        let prefix = format!("{old_rel}/");
        let matched = if cfg!(windows) {
            cand.len() > prefix.len() && cand[..prefix.len()].eq_ignore_ascii_case(&prefix)
        } else {
            cand.starts_with(&prefix)
        };
        if matched {
            let tail = &cand[prefix.len()..];
            return Some(if has_trailing_slash {
                format!("{tail}/")
            } else {
                tail.to_string()
            });
        }
    }
    None
}

fn remap_project_rel_string(raw: &str, old_rel: &str, new_rel: &str, is_dir: bool) -> Option<String> {
    let had_trailing = raw.trim().ends_with('/') || raw.trim().ends_with('\\');
    let tail = rel_matches_moved(raw.trim(), old_rel, is_dir)?;
    if tail.is_empty() {
        Some(if had_trailing && is_dir {
            format!("{new_rel}/")
        } else {
            new_rel.to_string()
        })
    } else {
        Some(format!("{new_rel}/{tail}"))
    }
}

/// 在项目相对路径空间内规范化 `base_dir_rel` + `link_path`（处理 `./` 与 `../`；越出项目根返回 None）。
fn resolve_rel_link(base_dir_rel: &str, link_path: &str) -> Option<String> {
    let mut stack: Vec<&str> = if base_dir_rel.is_empty() {
        Vec::new()
    } else {
        base_dir_rel.split('/').filter(|s| !s.is_empty()).collect()
    };
    let normalized = link_path.replace('\\', "/");
    for seg in normalized.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            normal => stack.push(normal),
        }
    }
    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

/// 计算从 `from_dir_rel` 指向 `to_file_rel` 的标准 `/` 相对路径。
fn compute_relative_link(from_dir_rel: &str, to_file_rel: &str, keep_dot_slash: bool) -> String {
    let from_segs: Vec<&str> = if from_dir_rel.is_empty() {
        Vec::new()
    } else {
        from_dir_rel.split('/').filter(|s| !s.is_empty()).collect()
    };
    let to_segs: Vec<&str> = to_file_rel.split('/').filter(|s| !s.is_empty()).collect();
    let mut common = 0usize;
    while common < from_segs.len() && common < to_segs.len() {
        let same = if cfg!(windows) {
            from_segs[common].eq_ignore_ascii_case(to_segs[common])
        } else {
            from_segs[common] == to_segs[common]
        };
        if !same {
            break;
        }
        common += 1;
    }
    let up_count = from_segs.len() - common;
    let mut parts: Vec<&str> = Vec::with_capacity(up_count + (to_segs.len() - common));
    for _ in 0..up_count {
        parts.push("..");
    }
    parts.extend_from_slice(&to_segs[common..]);
    let joined = parts.join("/");
    if up_count == 0 && keep_dot_slash {
        format!("./{joined}")
    } else {
        joined
    }
}

fn is_markdown_ext(ext: &str) -> bool {
    matches!(ext, "md" | "markdown" | "qmd" | "rmd")
}

fn is_scannable_text_ext(ext: &str) -> bool {
    is_markdown_ext(ext)
        || matches!(
            ext,
            "py" | "r" | "sh" | "ps1" | "js" | "ts" | "tsx" | "jsx" | "json" | "toml" | "yaml"
                | "yml" | "bib" | "tex" | "txt" | "sql" | "html"
        )
}

fn should_skip_scan_dir(name: &str) -> bool {
    matches!(
        name,
        ".git" | "node_modules" | "target" | "dist" | "__pycache__" | ".venv" | "venv"
    ) || (name.starts_with('.') && name != ".ccode")
}

fn collect_scannable_files(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) {
    if out.len() >= SCAN_FILE_CAP {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for path in entries {
        if out.len() >= SCAN_FILE_CAP {
            break;
        }
        let Ok(md) = fs::symlink_metadata(&path) else {
            continue;
        };
        if md.file_type().is_symlink() {
            continue;
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if md.is_dir() {
            if should_skip_scan_dir(&name) {
                continue;
            }
            // .ccode 下只扫 drafts（任务书草稿），跳过 versions / checkpoints 等快照对象库
            if dir == root && name == ".ccode" {
                let drafts = path.join("drafts");
                if drafts.is_dir() {
                    collect_scannable_files(root, &drafts, out);
                }
                continue;
            }
            collect_scannable_files(root, &path, out);
        } else if md.is_file() && md.len() <= TEXT_SCAN_MAX_BYTES {
            let ext = path
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if is_scannable_text_ext(&ext) || name == "TASK.md" {
                out.push(path);
            }
        }
    }
}

/// 提取单行中所有标准 Markdown 链接目标 `(target_byte_start, target_byte_end)`（跳过行内反引号代码片段）。
fn find_markdown_link_spans(line: &str) -> Vec<(usize, usize)> {
    let bytes = line.as_bytes();
    let mut spans = Vec::new();
    let mut i = 0usize;
    let mut in_code = false;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            in_code = !in_code;
            i += 1;
            continue;
        }
        if !in_code && bytes[i] == b']' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            let start = i + 2;
            let mut end = start;
            let mut depth = 1i32;
            while end < bytes.len() {
                match bytes[end] {
                    b'(' => depth += 1,
                    b')' => {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => {}
                }
                end += 1;
            }
            if depth == 0 && end > start {
                spans.push((start, end));
                i = end + 1;
                continue;
            }
        }
        i += 1;
    }
    spans
}

fn try_rewrite_markdown_target(
    raw_target: &str,
    referrer_dir_rel: &str,
    old_rel: &str,
    new_rel: &str,
    is_dir: bool,
) -> Option<String> {
    let trimmed = raw_target.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('#')
        || trimmed.starts_with('/')
        || trimmed.contains("://")
        || trimmed.starts_with("mailto:")
        || trimmed.starts_with("data:")
        || trimmed.contains('{')
        || trimmed.contains('}')
        || trimmed.contains('$')
    {
        return None;
    }
    // 分离可选的标题（如 `path.png "title"`）
    let (url_part, title_suffix) = match trimmed.find([' ', '\t']) {
        Some(ws) => (&trimmed[..ws], &trimmed[ws..]),
        None => (trimmed, ""),
    };
    // 分离 `?query` 或 `#anchor`
    let (path_only, suffix) = match url_part.find(['?', '#']) {
        Some(idx) => (&url_part[..idx], &url_part[idx..]),
        None => (url_part, ""),
    };
    if path_only.is_empty() {
        return None;
    }
    let decoded = path_only.replace("%20", " ");
    let resolved = resolve_rel_link(referrer_dir_rel, &decoded)?;
    let tail = rel_matches_moved(&resolved, old_rel, is_dir)?;
    let target_new_rel = if tail.is_empty() {
        new_rel.to_string()
    } else {
        format!("{new_rel}/{}", tail.trim_end_matches('/'))
    };
    let keep_dot = path_only.starts_with("./");
    let mut next_rel = compute_relative_link(referrer_dir_rel, &target_new_rel, keep_dot);
    if path_only.contains("%20") || next_rel.contains(' ') {
        next_rel = next_rel.replace(' ', "%20");
    }
    let rebuilt = format!("{next_rel}{suffix}{title_suffix}");
    (rebuilt != trimmed).then_some(rebuilt)
}

fn compute_target_paths(
    path: &str,
    new_name_or_dest_dir: &str,
    op_kind: &str,
    root: &str,
) -> Result<(PathBuf, PathBuf, PathBuf, String, String, bool), String> {
    let src = movable_source(path, root)?;
    let is_dir = fs::symlink_metadata(&src)
        .map(|m| m.is_dir())
        .unwrap_or(false);
    let root_pb = PathBuf::from(expand_tilde(root));
    let dst = match op_kind {
        "rename" => {
            let trimmed = new_name_or_dest_dir.trim();
            crate::paths::validate_fs_name(trimmed).map_err(|e| format!("名称无效（{e}）"))?;
            let parent = src.parent().ok_or("路径没有所在文件夹")?;
            parent.join(trimmed)
        }
        "move" => {
            if !lexical_in_root(new_name_or_dest_dir, root) {
                return Err("只能移到当前项目里的文件夹".into());
            }
            let dest_dir = PathBuf::from(expand_tilde(new_name_or_dest_dir));
            let name = src.file_name().ok_or("路径没有文件名")?;
            dest_dir.join(name)
        }
        other => return Err(format!("不支持的路径变更动作：{other}")),
    };
    let old_rel = rel_from_root(&src, &root_pb).ok_or("源路径不在项目根目录内")?;
    let new_rel = rel_from_root(&dst, &root_pb).ok_or("目标路径不在项目根目录内")?;
    Ok((root_pb, src, dst, old_rel, new_rel, is_dir))
}

fn inspect_config_updates(
    root_pb: &Path,
    old_rel: &str,
    new_rel: &str,
    is_dir: bool,
) -> Vec<ConfigRefUpdatePreviewDto> {
    if !root_pb.join(".ccode").join("project.toml").is_file() {
        return Vec::new();
    }
    let cfg = read_config_at(root_pb).config;
    let mut updates = Vec::new();
    for res in &cfg.resources {
        if let Some(next) = remap_project_rel_string(&res.path, old_rel, new_rel, is_dir) {
            if next != res.path {
                updates.push(ConfigRefUpdatePreviewDto {
                    location: format!("项目资料「{}」", res.name),
                    old_value: res.path.clone(),
                    new_value: next,
                });
            }
        }
    }
    for p in &cfg.protected_paths {
        if let Some(next) = remap_project_rel_string(p, old_rel, new_rel, is_dir) {
            if &next != p {
                updates.push(ConfigRefUpdatePreviewDto {
                    location: "受保护路径".into(),
                    old_value: p.clone(),
                    new_value: next,
                });
            }
        }
    }
    for step in &cfg.steps {
        for (field_label, list) in [
            ("输入", &step.inputs),
            ("可选输入", &step.optional_inputs),
            ("预期产物", &step.expected_artifacts),
        ] {
            for item in list {
                if let Some(next) = remap_project_rel_string(item, old_rel, new_rel, is_dir) {
                    if &next != item {
                        updates.push(ConfigRefUpdatePreviewDto {
                            location: format!("步骤「{}」{field_label}", step.name),
                            old_value: item.clone(),
                            new_value: next,
                        });
                    }
                }
            }
        }
        for group in &step.any_of_inputs {
            for item in group {
                if let Some(next) = remap_project_rel_string(item, old_rel, new_rel, is_dir) {
                    if &next != item {
                        updates.push(ConfigRefUpdatePreviewDto {
                            location: format!("步骤「{}」任一输入", step.name),
                            old_value: item.clone(),
                            new_value: next,
                        });
                    }
                }
            }
        }
    }
    updates
}

pub(crate) fn inspect_path_move_impact_sync(
    path: &str,
    new_name_or_dest_dir: &str,
    op_kind: &str,
    root: &str,
    busy_override: Option<bool>,
) -> Result<PathMoveImpactDto, String> {
    let (root_pb, src_pb, dst_pb, old_rel, new_rel, is_dir) =
        compute_target_paths(path, new_name_or_dest_dir, op_kind, root)?;

    let root_str = root_pb.to_string_lossy().into_owned();
    let active_writer_busy = busy_override.unwrap_or_else(|| detect_active_writer_in_dir(&root_str));
    let busy_reason = active_writer_busy.then(|| {
        "当前项目存在正在运行的可写任务或长作业，移动或重命名正在读写的路径可能导致任务写入失败或产生双份文件".to_string()
    });

    let affected_schedules = if cfg!(test) {
        Vec::new()
    } else {
        crate::scheduler::list_schedules_readonly_for(&root_str)
            .into_iter()
            .filter(|s| {
                s.enabled
                    && (s.name.contains(&old_rel)
                        || s.event
                            .as_ref()
                            .and_then(|ev| ev.folder.as_deref())
                            .is_some_and(|folder| {
                                rel_matches_moved(folder, &old_rel, is_dir).is_some()
                                    || rel_matches_moved(&old_rel, &norm_rel(folder), true)
                                        .is_some()
                            }))
            })
            .map(|s| s.name)
            .collect()
    };

    if old_rel == new_rel {
        return Ok(PathMoveImpactDto {
            op_kind: op_kind.into(),
            old_abs_path: src_pb.to_string_lossy().into_owned(),
            new_abs_path: dst_pb.to_string_lossy().into_owned(),
            old_rel_path: old_rel,
            new_rel_path: new_rel,
            is_dir,
            active_writer_busy,
            busy_reason,
            affected_schedules,
            config_updates: Vec::new(),
            safe_link_rewrites: Vec::new(),
            manual_review_refs: Vec::new(),
        });
    }

    let config_updates = inspect_config_updates(&root_pb, &old_rel, &new_rel, is_dir);
    let mut files = Vec::new();
    collect_scannable_files(&root_pb, &root_pb, &mut files);

    let old_base_name = src_pb
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    let mut safe_link_rewrites = Vec::new();
    let mut manual_review_refs = Vec::new();

    for file_pb in files {
        if crate::paths::same_path(&file_pb.to_string_lossy(), &src_pb.to_string_lossy()) {
            continue;
        }
        let Some(ref_rel) = rel_from_root(&file_pb, &root_pb) else {
            continue;
        };
        let Ok(content) = fs::read_to_string(&file_pb) else {
            continue;
        };
        let ext = file_pb
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        let is_md = is_markdown_ext(&ext);
        // 若被移动文件夹内部的某个 Markdown 文档自身也被一起移走，跳过自动改写并列为待复核
        let referrer_inside_moved_dir = is_dir && rel_matches_moved(&ref_rel, &old_rel, true).is_some();
        let ref_parent_rel = ref_rel
            .rfind('/')
            .map(|idx| &ref_rel[..idx])
            .unwrap_or("");
        let ref_abs = file_pb.to_string_lossy().into_owned();

        let mut in_fence = false;
        for (idx, raw_line) in content.lines().enumerate() {
            let line_no = idx + 1;
            let trimmed_start = raw_line.trim_start();
            if is_md && (trimmed_start.starts_with("```") || trimmed_start.starts_with("~~~")) {
                in_fence = !in_fence;
            }

            let mut matched_safe_on_line = false;
            if is_md && !in_fence && !referrer_inside_moved_dir {
                for (s, e) in find_markdown_link_spans(raw_line) {
                    let raw_target = &raw_line[s..e];
                    if let Some(new_target) = try_rewrite_markdown_target(
                        raw_target,
                        ref_parent_rel,
                        &old_rel,
                        &new_rel,
                        is_dir,
                    ) {
                        matched_safe_on_line = true;
                        safe_link_rewrites.push(SafeMarkdownLinkRewriteDto {
                            referrer_rel_path: ref_rel.clone(),
                            referrer_abs_path: ref_abs.clone(),
                            line: line_no,
                            old_link: raw_target.trim().to_string(),
                            new_link: new_target,
                            line_preview: raw_line.trim().chars().take(120).collect(),
                        });
                    }
                }
            }

            if !matched_safe_on_line && manual_review_refs.len() < MANUAL_REF_CAP {
                let mentions_rel = raw_line.contains(&old_rel)
                    || (old_rel.contains('/') && raw_line.contains(&old_rel.replace('/', "\\")));
                let mentions_unique_name =
                    !is_dir && old_base_name.len() >= 5 && raw_line.contains(&old_base_name);
                if mentions_rel || mentions_unique_name {
                    let reason = if !is_md {
                        "脚本或数据配置中的路径字面量，需人工确认上下文"
                    } else if in_fence {
                        "Markdown 代码块内的命令或路径示例，未自动改写"
                    } else {
                        "非标准相对链接或散文提及，请定位复核"
                    };
                    manual_review_refs.push(ManualRefReviewItemDto {
                        referrer_rel_path: ref_rel.clone(),
                        referrer_abs_path: ref_abs.clone(),
                        line: line_no,
                        snippet: raw_line.trim().chars().take(120).collect(),
                        reason: reason.into(),
                    });
                }
            }
        }
    }

    Ok(PathMoveImpactDto {
        op_kind: op_kind.into(),
        old_abs_path: src_pb.to_string_lossy().into_owned(),
        new_abs_path: dst_pb.to_string_lossy().into_owned(),
        old_rel_path: old_rel,
        new_rel_path: new_rel,
        is_dir,
        active_writer_busy,
        busy_reason,
        affected_schedules,
        config_updates,
        safe_link_rewrites,
        manual_review_refs,
    })
}

fn rewrite_markdown_file_links(
    file_pb: &Path,
    referrer_dir_rel: &str,
    old_rel: &str,
    new_rel: &str,
    is_dir: bool,
) -> Result<bool, String> {
    let original = fs::read_to_string(file_pb).map_err(|e| format!("读取引用文件失败: {e}"))?;
    let mut out = String::with_capacity(original.len() + 64);
    let mut changed = false;
    let mut in_fence = false;

    for chunk in original.split_inclusive('\n') {
        let (line_body, eol) = if let Some(stripped) = chunk.strip_suffix("\r\n") {
            (stripped, "\r\n")
        } else if let Some(stripped) = chunk.strip_suffix('\n') {
            (stripped, "\n")
        } else {
            (chunk, "")
        };
        let trimmed_start = line_body.trim_start();
        if trimmed_start.starts_with("```") || trimmed_start.starts_with("~~~") {
            in_fence = !in_fence;
            out.push_str(chunk);
            continue;
        }
        if in_fence {
            out.push_str(chunk);
            continue;
        }
        let spans = find_markdown_link_spans(line_body);
        if spans.is_empty() {
            out.push_str(chunk);
            continue;
        }
        let mut cursor = 0usize;
        let mut line_rebuilt = String::new();
        let mut line_changed = false;
        for (s, e) in spans {
            let raw_target = &line_body[s..e];
            if let Some(new_target) =
                try_rewrite_markdown_target(raw_target, referrer_dir_rel, old_rel, new_rel, is_dir)
            {
                line_rebuilt.push_str(&line_body[cursor..s]);
                line_rebuilt.push_str(&new_target);
                cursor = e;
                line_changed = true;
            }
        }
        if line_changed {
            line_rebuilt.push_str(&line_body[cursor..]);
            out.push_str(&line_rebuilt);
            out.push_str(eol);
            changed = true;
        } else {
            out.push_str(chunk);
        }
    }

    if changed {
        crate::profiles::atomic_write(file_pb, &out)?;
    }
    Ok(changed)
}

fn apply_config_path_rewrites(root_pb: &Path, old_rel: &str, new_rel: &str, is_dir: bool) -> Result<usize, String> {
    if !root_pb.join(".ccode").join("project.toml").is_file() {
        return Ok(0);
    }
    update_config_at(root_pb, |cfg| {
        let mut count = 0usize;
        for res in &mut cfg.resources {
            if let Some(next) = remap_project_rel_string(&res.path, old_rel, new_rel, is_dir) {
                if next != res.path {
                    res.path = next;
                    count += 1;
                }
            }
        }
        for p in &mut cfg.protected_paths {
            if let Some(next) = remap_project_rel_string(p, old_rel, new_rel, is_dir) {
                if &next != p {
                    *p = next;
                    count += 1;
                }
            }
        }
        for step in &mut cfg.steps {
            for list in [
                &mut step.inputs,
                &mut step.optional_inputs,
                &mut step.expected_artifacts,
            ] {
                for item in list {
                    if let Some(next) = remap_project_rel_string(item, old_rel, new_rel, is_dir) {
                        if &next != item {
                            *item = next;
                            count += 1;
                        }
                    }
                }
            }
            for group in &mut step.any_of_inputs {
                for item in group {
                    if let Some(next) = remap_project_rel_string(item, old_rel, new_rel, is_dir) {
                        if &next != item {
                            *item = next;
                            count += 1;
                        }
                    }
                }
            }
        }
        Ok((count > 0, count))
    })
}

pub(crate) fn apply_move_with_rewrites_sync(
    path: &str,
    new_name_or_dest_dir: &str,
    op_kind: &str,
    root: &str,
    apply_config_updates: bool,
    apply_markdown_rel_paths: &[String],
    allow_while_busy: bool,
    busy_override: Option<bool>,
) -> Result<PathMoveExecutionReceiptDto, String> {
    let impact =
        inspect_path_move_impact_sync(path, new_name_or_dest_dir, op_kind, root, busy_override)?;
    if impact.active_writer_busy && !allow_while_busy {
        return Err(
            "当前项目有正在运行的可写任务或长作业，已暂停移动/重命名以保护双方文件；请先停止写者或显式确认后再继续"
                .into(),
        );
    }

    let root_pb = PathBuf::from(expand_tilde(root));
    let new_path = match op_kind {
        "rename" => rename_path_sync(path, new_name_or_dest_dir, root)?,
        "move" => move_path_sync(path, new_name_or_dest_dir, root)?,
        other => return Err(format!("不支持的路径变更动作：{other}")),
    };

    let updated_config_count = if apply_config_updates && !impact.config_updates.is_empty() {
        apply_config_path_rewrites(
            &root_pb,
            &impact.old_rel_path,
            &impact.new_rel_path,
            impact.is_dir,
        )?
    } else {
        0
    };

    let selected_md: BTreeSet<String> = apply_markdown_rel_paths
        .iter()
        .map(|s| norm_rel(s))
        .collect();
    let mut updated_markdown_files = Vec::new();
    let mut skipped_drifted_files = Vec::new();

    for md_rel in &selected_md {
        let md_pb = root_pb.join(md_rel);
        if !crate::paths::path_within(&md_pb.to_string_lossy(), &root_pb.to_string_lossy())
            || !md_pb.is_file()
        {
            skipped_drifted_files.push(md_rel.clone());
            continue;
        }
        let parent_rel = md_rel.rfind('/').map(|idx| &md_rel[..idx]).unwrap_or("");
        match rewrite_markdown_file_links(
            &md_pb,
            parent_rel,
            &impact.old_rel_path,
            &impact.new_rel_path,
            impact.is_dir,
        ) {
            Ok(true) => updated_markdown_files.push(md_rel.clone()),
            Ok(false) => skipped_drifted_files.push(md_rel.clone()),
            Err(_) => skipped_drifted_files.push(md_rel.clone()),
        }
    }

    Ok(PathMoveExecutionReceiptDto {
        old_path: impact.old_abs_path,
        new_path,
        old_rel_path: impact.old_rel_path,
        new_rel_path: impact.new_rel_path,
        updated_config_count,
        updated_markdown_files,
        skipped_drifted_files,
        manual_review_refs: impact.manual_review_refs,
    })
}

#[tauri::command]
pub async fn fs_inspect_path_move_impact(
    path: String,
    new_name_or_dest_dir: String,
    op_kind: String,
    root: String,
) -> Result<PathMoveImpactDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        inspect_path_move_impact_sync(&path, &new_name_or_dest_dir, &op_kind, &root, None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_apply_move_with_rewrites(
    path: String,
    new_name_or_dest_dir: String,
    op_kind: String,
    root: String,
    apply_config_updates: bool,
    apply_markdown_rel_paths: Vec<String>,
    allow_while_busy: Option<bool>,
) -> Result<PathMoveExecutionReceiptDto, String> {
    let allow_busy = allow_while_busy.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        apply_move_with_rewrites_sync(
            &path,
            &new_name_or_dest_dir,
            &op_kind,
            &root,
            apply_config_updates,
            &apply_markdown_rel_paths,
            allow_busy,
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ccode-r08-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn r08_v08a_rename_referenced_material_previews_and_updates_links_and_locates_manual_refs() {
        let proj = temp_dir("move-impact");
        fs::create_dir_all(proj.join(".ccode")).unwrap();
        fs::create_dir_all(proj.join("tables")).unwrap();
        fs::create_dir_all(proj.join("notes")).unwrap();
        fs::create_dir_all(proj.join("scripts")).unwrap();

        fs::write(
            proj.join(".ccode/project.toml"),
            "id = \"p-r08\"\n[[resources]]\nname = \"主表\"\npath = \"tables/raw.csv\"\ntype = \"dataset\"\n",
        )
        .unwrap();
        let raw_csv = proj.join("tables/raw.csv");
        fs::write(&raw_csv, "catalyst,mv\nCo2B,128\n").unwrap();
        fs::write(
            proj.join("notes/review.md"),
            "# 综述核对\n\n详见 [原始表 2](../tables/raw.csv#L2) 的测试时长。\n\n```bash\ncat tables/raw.csv\n```\n",
        )
        .unwrap();
        fs::write(
            proj.join("scripts/analyze.py"),
            "import pandas as pd\ndf = pd.read_csv('tables/raw.csv')\n",
        )
        .unwrap();

        let impact = inspect_path_move_impact_sync(
            raw_csv.to_str().unwrap(),
            "table-2.csv",
            "rename",
            proj.to_str().unwrap(),
            Some(false),
        )
        .unwrap();
        assert_eq!(impact.old_rel_path, "tables/raw.csv");
        assert_eq!(impact.new_rel_path, "tables/table-2.csv");
        assert_eq!(impact.config_updates.len(), 1);
        assert_eq!(impact.config_updates[0].new_value, "tables/table-2.csv");
        assert_eq!(impact.safe_link_rewrites.len(), 1);
        assert_eq!(impact.safe_link_rewrites[0].referrer_rel_path, "notes/review.md");
        assert_eq!(impact.safe_link_rewrites[0].line, 3);
        assert_eq!(impact.safe_link_rewrites[0].old_link, "../tables/raw.csv#L2");
        assert_eq!(impact.safe_link_rewrites[0].new_link, "../tables/table-2.csv#L2");
        // 代码块内的命令与 Python 脚本中的路径均归入待查关联并附准确行号，绝不盲目替换
        assert_eq!(impact.manual_review_refs.len(), 2);
        assert!(impact
            .manual_review_refs
            .iter()
            .any(|r| r.referrer_rel_path == "scripts/analyze.py" && r.line == 2));
        assert!(impact
            .manual_review_refs
            .iter()
            .any(|r| r.referrer_rel_path == "notes/review.md" && r.line == 6));

        let receipt = apply_move_with_rewrites_sync(
            raw_csv.to_str().unwrap(),
            "table-2.csv",
            "rename",
            proj.to_str().unwrap(),
            true,
            &["notes/review.md".into()],
            false,
            Some(false),
        )
        .unwrap();
        assert!(proj.join("tables/table-2.csv").is_file());
        assert!(!raw_csv.exists());
        assert_eq!(receipt.updated_config_count, 1);
        assert_eq!(receipt.updated_markdown_files, vec!["notes/review.md"]);
        assert_eq!(receipt.manual_review_refs.len(), 2);

        let updated_md = fs::read_to_string(proj.join("notes/review.md")).unwrap();
        assert!(updated_md.contains("[原始表 2](../tables/table-2.csv#L2)"));
        assert!(
            updated_md.contains("cat tables/raw.csv"),
            "围栏代码块内保持原样留待人工复核"
        );
        let updated_cfg = read_config_at(&proj).config;
        assert_eq!(updated_cfg.resources[0].path, "tables/table-2.csv");

        let _ = fs::remove_dir_all(&proj);
    }

    #[test]
    fn r08_v08b_busy_writer_blocks_move_until_confirmed_preserving_files() {
        let proj = temp_dir("move-busy");
        let f = proj.join("draft.md");
        fs::write(&f, "# 正在写入\n").unwrap();

        let err = apply_move_with_rewrites_sync(
            f.to_str().unwrap(),
            "renamed.md",
            "rename",
            proj.to_str().unwrap(),
            false,
            &[],
            false,
            Some(true),
        )
        .unwrap_err();
        assert!(err.contains("正在运行的可写任务"));
        assert!(f.is_file(), "忙碌写者拦截时原文件不得被移动");
        assert!(!proj.join("renamed.md").exists());

        let _ = fs::remove_dir_all(&proj);
    }

    #[test]
    fn r08_v08b_external_edit_busy_writer_and_trash_failure_preserve_both_sides_and_never_permanent_delete() {
        let proj = temp_dir("conflict-trash");
        let root = proj.to_str().unwrap();
        let file = proj.join("section-2.md");
        fs::write(&file, "# 初始版本\n\n第一段\n").unwrap();

        let snap = crate::fs_tree::read_file_preview_sync(file.to_str().unwrap(), root).unwrap();
        let rev0 = snap.revision.unwrap();

        // 1. 外部程序修改了文件 -> 保存前版本比对拦截，磁盘保留外部内容，用户草稿可另存为新文件（保留双方）
        fs::write(&file, "# 外部编辑器已改写\n\n外部新增数据\n").unwrap();
        let user_draft = "# 用户编辑器草稿\n\n用户新增分析\n";
        let ext_err = crate::fs_tree::save_file_preview_with_busy_sync(
            file.to_str().unwrap(),
            root,
            user_draft,
            &rev0,
            None,
            false,
            Some(false),
        )
        .unwrap_err();
        assert!(ext_err.contains("未覆盖磁盘内容"), "{ext_err}");
        assert!(fs::read_to_string(&file).unwrap().contains("外部新增数据"));

        let saved_copy = crate::fs_tree::save_as_file_sync(
            file.to_str().unwrap(),
            root,
            "section-2-my-draft.md",
            root,
            Some(user_draft),
            "reject",
            true,
        )
        .unwrap();
        assert!(fs::read_to_string(&file).unwrap().contains("外部新增数据"));
        assert!(fs::read_to_string(&saved_copy).unwrap().contains("用户新增分析"));

        // 2. 忙碌写者存在时直接保存也被拦截（保留磁盘写者内容），直至显式另存或写者结束
        let latest = crate::fs_tree::read_file_preview_sync(file.to_str().unwrap(), root).unwrap();
        let busy_save_err = crate::fs_tree::save_file_preview_with_busy_sync(
            file.to_str().unwrap(),
            root,
            "# 尝试覆盖忙碌写者\n",
            latest.revision.as_deref().unwrap(),
            None,
            false,
            Some(true),
        )
        .unwrap_err();
        assert!(busy_save_err.contains("正在运行的可写任务"));
        assert!(fs::read_to_string(&file).unwrap().contains("外部新增数据"));

        // 3. 模拟回收站不可用/失败（全程注入桩，绝不触碰真实系统回收站）：文件与目录必须 100% 完好，绝不转为永久删除
        let important_dir = proj.join("figures");
        fs::create_dir_all(&important_dir).unwrap();
        fs::write(important_dir.join("fig-1.svg"), "<svg/>").unwrap();

        let trash_file_err = crate::fs_tree::delete_path_with_trash_fn(
            file.to_str().unwrap(),
            root,
            |_| Err("网络共享盘或权限受限，系统回收站不可用".into()),
        )
        .unwrap_err();
        assert!(trash_file_err.contains("未执行永久删除"));
        assert!(file.is_file(), "回收站失败绝不能永久删除原文件");
        assert!(fs::read_to_string(&file).unwrap().contains("外部新增数据"));

        let trash_dir_err = crate::fs_tree::delete_path_with_trash_fn(
            important_dir.to_str().unwrap(),
            root,
            |_| Err("文件句柄被占用，无法移入回收站".into()),
        )
        .unwrap_err();
        assert!(trash_dir_err.contains("未执行永久删除"));
        assert!(important_dir.join("fig-1.svg").is_file(), "回收站失败绝不能永久删除目录或子文件");

        let _ = fs::remove_dir_all(&proj);
    }
}
