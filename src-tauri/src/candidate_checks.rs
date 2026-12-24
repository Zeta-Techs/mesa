//! 科研可信候选身份与 Mesa 独立核验收据（M1a，2026-12-14）：
//! - 统一计算科研候选身份（Git 工作树树哈希 + 派生产物哈希 + 项目共享输入哈希；非 Git 目录全量扫描并显式列出超限未覆盖大文件）。
//! - 守住 R04（非 Git 含大型科研数据文件时明确标记未覆盖项，绝不宣称「全部核验通过」）。
//! - 守住 R05（独立在 Rust 内重跑内置核验器，把权威收据写进 Mesa 私有配置目录而非 AI 可写的 `.ccode/checks/`，标 `trustLevel = "mesa_verified"`）。
//! - 守住 R06（核验后候选或共享输入改动哪怕 1 字节，候选身份立即改变，旧收据与旧签字立即失效，Rust 采纳门拒绝沿用）。

use crate::research_record::CheckItem;
use crate::sci_diff::{
    classify_file_attribution, compute_sci_diff, extract_citations, sci_doc_kind,
    split_two_columns, FileAttributionInput, FileSciDiff, TurnOrigin, TwoColumnAttributionDto,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub(crate) const RECEIPT_TRUST_MESA_VERIFIED: &str = "mesa_verified";
pub(crate) const CANDIDATE_STALE_CODE: &str = "CANDIDATE_STALE";
pub(crate) const CANDIDATE_RECEIPT_MISSING_CODE: &str = "CANDIDATE_RECEIPT_MISSING";

pub(crate) const DEFAULT_MAX_NON_GIT_FILE_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const DEFAULT_MAX_NON_GIT_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
pub(crate) const DEFAULT_MAX_NON_GIT_FILES: usize = 2_000;

/// 共享项目输入清单：候选核验所依赖的项目根台账/引文库/证据文件，任一变化都会改变候选身份（防共享输入漂移）
const SHARED_INPUT_RELS: &[&str] = &[
    "references.bib",
    "papers/included.json",
    "papers/included.md",
    "manuscript/evidence.json",
    "data/fields.json",
    "cleaning/fields.json",
    "numbers.json",
    ".ccode/project.toml",
];

const SKIP_DIRS: &[&str] = &[
    ".git",
    ".ccode",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".nuxt",
    ".cache",
];

#[derive(Debug, Clone)]
pub(crate) struct CandidateScanPolicy {
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
    pub max_files: usize,
}

impl Default for CandidateScanPolicy {
    fn default() -> Self {
        Self {
            max_file_bytes: DEFAULT_MAX_NON_GIT_FILE_BYTES,
            max_total_bytes: DEFAULT_MAX_NON_GIT_TOTAL_BYTES,
            max_files: DEFAULT_MAX_NON_GIT_FILES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UncoveredFile {
    pub path: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateIdentity {
    pub candidate_id: String,
    /// `"git"` | `"non_git"`
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_tree_hash: Option<String>,
    #[serde(default)]
    pub file_hashes: BTreeMap<String, String>,
    #[serde(default)]
    pub deliverable_hashes: BTreeMap<String, String>,
    #[serde(default)]
    pub shared_input_hashes: BTreeMap<String, String>,
    #[serde(default)]
    pub uncovered_paths: Vec<UncoveredFile>,
    pub coverage_complete: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateReceipt {
    pub schema_version: u32,
    /// 权威收据可信级别：仅允许 `"mesa_verified"`
    pub trust_level: String,
    pub candidate_id: String,
    pub identity: CandidateIdentity,
    /// `"all_passed"` | `"needs_human"` | `"blocked"` | `"incomplete_coverage"`
    pub verdict: String,
    pub coverage_complete: bool,
    #[serde(default)]
    pub uncovered_paths: Vec<UncoveredFile>,
    #[serde(default)]
    pub items: Vec<CheckItem>,
    #[serde(default)]
    pub sci_diffs: Vec<FileSciDiff>,
    #[serde(default)]
    pub attribution: TwoColumnAttributionDto,
    pub verified_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CandidateSignature {
    pub candidate_id: String,
    pub receipt_candidate_id: String,
    pub signed_at: String,
    #[serde(default)]
    pub note: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn hash_file_bounded(path: &Path, max_bytes: u64) -> Result<Result<String, UncoveredFile>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) => {
            return Ok(Err(UncoveredFile {
                path: path.to_string_lossy().replace('\\', "/"),
                reason: format!("unreadable:{e}"),
                size_bytes: None,
            }));
        }
    };
    if meta.file_type().is_symlink() {
        return Ok(Err(UncoveredFile {
            path: path.to_string_lossy().replace('\\', "/"),
            reason: "symlink_skipped".into(),
            size_bytes: Some(meta.len()),
        }));
    }
    if meta.len() > max_bytes {
        return Ok(Err(UncoveredFile {
            path: path.to_string_lossy().replace('\\', "/"),
            reason: "exceeds_file_size_limit".into(),
            size_bytes: Some(meta.len()),
        }));
    }
    let mut file = fs::File::open(path).map_err(|e| format!("读取文件失败（{}）：{e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取文件失败（{}）：{e}", path.display()))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > max_bytes {
            return Ok(Err(UncoveredFile {
                path: path.to_string_lossy().replace('\\', "/"),
                reason: "exceeds_file_size_limit".into(),
                size_bytes: Some(total),
            }));
        }
        hasher.update(&buf[..n]);
    }
    Ok(Ok(format!("{:x}", hasher.finalize())))
}

fn run_git_capture(dir: &Path, args: &[&str], extra_env: Option<(&str, &Path)>) -> Option<String> {
    let git = crate::agents::resolve_binary("git")?;
    let mut cmd = crate::process::background_command(&git);
    cmd.current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args);
    if let Some((k, v)) = extra_env {
        cmd.env(k, v);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// 用私有临时 GIT_INDEX_FILE 计算工作树完整快照树哈希（包含未提交与未跟踪文件），绝不触碰真实 `.git/index`
fn git_worktree_tree_hash(dir: &Path) -> Result<String, String> {
    let git = crate::agents::resolve_binary("git").ok_or("找不到 git，无法计算候选树哈希")?;
    let idx_path = std::env::temp_dir().join(format!(
        "mesa-cand-idx-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let _cleanup = TempFileGuard(idx_path.clone());
    // 从 HEAD 起底，再把全部工作树改动写入私有临时索引
    let _ = crate::process::background_command(&git)
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_INDEX_FILE", &idx_path)
        .args(["read-tree", "HEAD"])
        .output();
    let add = crate::process::background_command(&git)
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_INDEX_FILE", &idx_path)
        .args(["add", "-A", "--", "."])
        .output()
        .map_err(|e| format!("扫描候选工作树失败：{e}"))?;
    if !add.status.success() {
        return Err(format!(
            "扫描候选工作树失败：{}",
            String::from_utf8_lossy(&add.stderr).trim()
        ));
    }
    let tree = crate::process::background_command(&git)
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_INDEX_FILE", &idx_path)
        .args(["write-tree"])
        .output()
        .map_err(|e| format!("生成候选树哈希失败：{e}"))?;
    if !tree.status.success() {
        return Err(format!(
            "生成候选树哈希失败：{}",
            String::from_utf8_lossy(&tree.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&tree.stdout).trim().to_string())
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn normalize_rel(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string()
}

fn walk_non_git_files(
    root: &Path,
    cur: &Path,
    policy: &CandidateScanPolicy,
    file_hashes: &mut BTreeMap<String, String>,
    uncovered: &mut Vec<UncoveredFile>,
    total_bytes: &mut u64,
) -> Result<(), String> {
    let mut entries: Vec<_> = fs::read_dir(cur)
        .map_err(|e| format!("扫描目录失败（{}）：{e}", cur.display()))?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        if SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        let path = entry.path();
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) => {
                uncovered.push(UncoveredFile {
                    path: rel,
                    reason: format!("unreadable:{e}"),
                    size_bytes: None,
                });
                continue;
            }
        };
        if meta.file_type().is_symlink() {
            uncovered.push(UncoveredFile {
                path: rel,
                reason: "symlink_skipped".into(),
                size_bytes: Some(meta.len()),
            });
            continue;
        }
        if meta.is_dir() {
            walk_non_git_files(root, &path, policy, file_hashes, uncovered, total_bytes)?;
            continue;
        }
        if file_hashes.len() >= policy.max_files {
            uncovered.push(UncoveredFile {
                path: rel,
                reason: "exceeds_file_count_limit".into(),
                size_bytes: Some(meta.len()),
            });
            continue;
        }
        if meta.len() > policy.max_file_bytes {
            uncovered.push(UncoveredFile {
                path: rel,
                reason: "exceeds_file_size_limit".into(),
                size_bytes: Some(meta.len()),
            });
            continue;
        }
        if *total_bytes + meta.len() > policy.max_total_bytes {
            uncovered.push(UncoveredFile {
                path: rel,
                reason: "exceeds_total_budget".into(),
                size_bytes: Some(meta.len()),
            });
            continue;
        }
        match hash_file_bounded(&path, policy.max_file_bytes)? {
            Ok(hash) => {
                *total_bytes += meta.len();
                file_hashes.insert(rel, hash);
            }
            Err(mut u) => {
                u.path = rel;
                uncovered.push(u);
            }
        }
    }
    Ok(())
}

/// 计算科研候选与产物身份（含共享输入身份 + 非 Git 超大文件未覆盖列表 R04）
pub(crate) fn compute_candidate_identity(
    project_root: &Path,
    candidate_dir: &Path,
    base_branch: Option<&str>,
    deliverable_rels: &[String],
    policy: &CandidateScanPolicy,
) -> Result<CandidateIdentity, String> {
    if !candidate_dir.is_dir() {
        return Err("候选目录不存在，无法计算候选身份".into());
    }
    let is_git = run_git_capture(candidate_dir, &["rev-parse", "--is-inside-work-tree"], None)
        .is_some_and(|v| v == "true");

    let mut uncovered_paths = Vec::new();
    let mut file_hashes = BTreeMap::new();
    let (kind, base_commit, head_commit, worktree_tree_hash) = if is_git {
        let head = run_git_capture(candidate_dir, &["rev-parse", "HEAD"], None);
        let base = base_branch.and_then(|b| run_git_capture(project_root, &["rev-parse", b], None));
        let tree = git_worktree_tree_hash(candidate_dir)?;
        ("git".to_string(), base, head, Some(tree))
    } else {
        let mut total = 0u64;
        walk_non_git_files(
            candidate_dir,
            candidate_dir,
            policy,
            &mut file_hashes,
            &mut uncovered_paths,
            &mut total,
        )?;
        ("non_git".to_string(), None, None, None)
    };

    // 显式派生产物（含 gitignored 渲染 PDF / 图表 / 数据成品）逐一入哈希；超限记入 uncovered_paths
    let mut deliverable_hashes = BTreeMap::new();
    for raw in deliverable_rels {
        let rel = normalize_rel(raw);
        if rel.is_empty() || rel.contains("..") {
            continue;
        }
        let full = candidate_dir.join(&rel);
        if !full.exists() {
            deliverable_hashes.insert(rel, "missing".into());
            continue;
        }
        match hash_file_bounded(&full, policy.max_file_bytes)? {
            Ok(h) => {
                deliverable_hashes.insert(rel, h);
            }
            Err(mut u) => {
                u.path = rel;
                uncovered_paths.push(u);
            }
        }
    }

    // 共享输入身份（项目根台账 / 引文库 / 证据文件 / 配置）
    let mut shared_input_hashes = BTreeMap::new();
    for &rel in SHARED_INPUT_RELS {
        let full = if project_root.join(rel).is_file() {
            project_root.join(rel)
        } else if candidate_dir.join(rel).is_file() {
            candidate_dir.join(rel)
        } else {
            continue;
        };
        match hash_file_bounded(&full, policy.max_file_bytes)? {
            Ok(h) => {
                shared_input_hashes.insert(rel.to_string(), h);
            }
            Err(mut u) => {
                u.path = rel.to_string();
                uncovered_paths.push(u);
            }
        }
    }

    uncovered_paths.sort_by(|a, b| a.path.cmp(&b.path));
    let coverage_complete = uncovered_paths.is_empty();

    let mut ident = CandidateIdentity {
        candidate_id: String::new(),
        kind,
        base_commit,
        head_commit,
        worktree_tree_hash,
        file_hashes,
        deliverable_hashes,
        shared_input_hashes,
        uncovered_paths,
        coverage_complete,
    };
    let canonical = serde_json::to_vec(&ident).map_err(|e| format!("序列化候选身份失败：{e}"))?;
    ident.candidate_id = sha256_hex(&canonical);
    Ok(ident)
}

// ===== 内置确定性独立核验器（不读 AI 可写的 .ccode/checks/） =====

pub(crate) fn parse_bibtex_keys(bib_text: &str) -> (BTreeSet<String>, Vec<String>) {
    let mut keys = BTreeSet::new();
    let mut dupes = Vec::new();
    for line in bib_text.lines() {
        let t = line.trim();
        if !t.starts_with('@') {
            continue;
        }
        let Some(brace) = t.find('{') else { continue };
        let entry_type = t[1..brace].trim().to_ascii_lowercase();
        if matches!(entry_type.as_str(), "comment" | "preamble" | "string") {
            continue;
        }
        let after = &t[brace + 1..];
        let key = after.split([',', ' ', '\t']).next().unwrap_or("").trim();
        if key.is_empty() {
            continue;
        }
        if !keys.insert(key.to_string()) {
            dupes.push(key.to_string());
        }
    }
    (keys, dupes)
}

fn collect_sci_docs(root: &Path, cur: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(cur) else { return };
    let mut entries: Vec<_> = rd.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().into_owned();
        // 任务书和各家 CLI 的技能目录（隐藏目录）不是成果，里面的数字不算「数值变动」
        if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) || (cur == root && name == "TASK.md") {
            continue;
        }
        let p = e.path();
        if fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_symlink()) {
            continue;
        }
        if p.is_dir() {
            collect_sci_docs(root, &p, out);
        } else if sci_doc_kind(&p).is_some() {
            out.push(p);
        }
    }
}

fn mesa_item(id: &str, kind: &str, status: &str, title: String, file: Option<String>, detail: Option<String>) -> CheckItem {
    CheckItem {
        id: id.to_string(),
        kind: kind.to_string(),
        status: status.to_string(),
        title,
        target: file.map(|f| crate::research_record::CheckTarget { file: f, line: None }),
        evidence: detail.map(|d| crate::research_record::CheckEvidence {
            source: None,
            quote: None,
            page: None,
            detail: Some(d),
        }),
        checker: "mesa".into(),
        at: crate::sessions::now_iso(),
        trust_level: RECEIPT_TRUST_MESA_VERIFIED.into(),
    }
}

fn receipt_project_dir(receipt_base: &Path, project_root: &Path) -> PathBuf {
    let proj_key = sha256_hex(
        crate::paths::canonical_path_key(&project_root.to_string_lossy()).as_bytes(),
    );
    receipt_base.join(&proj_key[..16])
}

fn receipt_file_path(receipt_base: &Path, project_root: &Path, candidate_id: &str) -> PathBuf {
    receipt_project_dir(receipt_base, project_root).join(format!("{candidate_id}.json"))
}

pub(crate) fn default_receipt_base() -> Result<PathBuf, String> {
    let root = crate::storage::config_root().ok_or("找不到 Mesa 配置目录，无法定位核验收据库")?;
    Ok(root.join("candidate-receipts"))
}

/// 在 Mesa 内部独立重跑内置核验器并落盘权威收据（绝不信任工作区 `.ccode/checks/*.jsonl`）
/// 候选分出来时的那次提交。主项目后来自己往前走的改动不算候选改的
fn candidate_fork_commit(project: &Path, candidate: &Path) -> Option<String> {
    let head = run_git_capture(project, &["rev-parse", "HEAD"], None)?;
    run_git_capture(candidate, &["merge-base", "HEAD", &head], None)
}

fn baseline_sci_text(project: &Path, candidate: &Path, rel: &str) -> Option<String> {
    if crate::paths::same_path_canonical(
        &project.to_string_lossy(),
        &candidate.to_string_lossy(),
    ) {
        run_git_capture(candidate, &["show", &format!("HEAD:{rel}")], None)
    } else {
        fs::read_to_string(project.join(rel)).ok()
    }
}

#[cfg(test)]
pub(crate) fn verify_candidate_in_base(
    receipt_base: &Path,
    project_root: &Path,
    candidate_dir: &Path,
    base_branch: Option<&str>,
    deliverable_rels: &[String],
    policy: &CandidateScanPolicy,
) -> Result<CandidateReceipt, String> {
    verify_candidate_with_checkpoint(receipt_base, project_root, candidate_dir, base_branch, deliverable_rels, policy, None)
}

fn verify_candidate_with_checkpoint(
    receipt_base: &Path, project_root: &Path, candidate_dir: &Path, base_branch: Option<&str>,
    deliverable_rels: &[String], policy: &CandidateScanPolicy, checkpoint: Option<(String, Option<bool>)>,
) -> Result<CandidateReceipt, String> {
    let identity = compute_candidate_identity(
        project_root,
        candidate_dir,
        base_branch,
        deliverable_rels,
        policy,
    )?;

    let mut items: Vec<CheckItem> = Vec::new();
    let mut sci_diffs: Vec<FileSciDiff> = Vec::new();
    let mut attributed = Vec::new();

    // 1. 收集引文库（候选优先，回落项目根）
    let bib_path = if candidate_dir.join("references.bib").is_file() {
        Some(candidate_dir.join("references.bib"))
    } else if project_root.join("references.bib").is_file() {
        Some(project_root.join("references.bib"))
    } else {
        None
    };
    let bib_keys = if let Some(bp) = &bib_path {
        let text = fs::read_to_string(bp).unwrap_or_default();
        let (keys, dupes) = parse_bibtex_keys(&text);
        for d in dupes {
            items.push(mesa_item(
                &format!("BIB-DUP-{d}"),
                "citation_duplicate",
                "blocked",
                format!("references.bib 存在重复引用键 @{d}"),
                Some("references.bib".into()),
                None,
            ));
        }
        Some(keys)
    } else {
        None
    };

    // 2. 扫描科研稿件（.md / .qmd / .tex）：校验引用键并计算与基准版的科学差异
    let mut docs = Vec::new();
    collect_sci_docs(candidate_dir, candidate_dir, &mut docs);
    let fork = candidate_fork_commit(project_root, candidate_dir)
        .filter(|_| !crate::paths::same_path_canonical(&project_root.to_string_lossy(), &candidate_dir.to_string_lossy()));
    for doc in &docs {
        let rel = doc
            .strip_prefix(candidate_dir)
            .unwrap_or(doc)
            .to_string_lossy()
            .replace('\\', "/");
        let Ok(after_text) = fs::read_to_string(doc) else { continue };
        let cited = extract_citations(doc, &after_text);
        if let Some(ref keys) = bib_keys {
            for k in &cited {
                if !keys.contains(k) {
                    items.push(mesa_item(
                        &format!("REF-MISSING-{k}"),
                        "citation_resolve",
                        "blocked",
                        format!("引用键 @{k} 在 references.bib 中找不到"),
                        Some(rel.clone()),
                        None,
                    ));
                }
            }
            if !cited.is_empty() && cited.iter().all(|k| keys.contains(k)) {
                items.push(mesa_item(
                    &format!("REF-OK-{rel}"),
                    "citation_resolve",
                    "passed",
                    format!("{rel} 中全部 {} 个引用键均已在 references.bib 解析", cited.len()),
                    Some(rel.clone()),
                    None,
                ));
            }
        }
        // 与项目根基准版比对科学差异（数字与引用键变化）
        let baseline = baseline_sci_text(project_root, candidate_dir, &rel);
        let before_text = baseline.as_deref().unwrap_or_default();
        // 与项目现版不同，但和分出来时一样：是主项目更新了这份文件，合并会保留主项目的版本
        let changed = before_text.trim_end() != after_text.trim_end()
            && !fork.as_ref().is_some_and(|commit| {
                run_git_capture(candidate_dir, &["show", &format!("{commit}:{rel}")], None)
                    .is_some_and(|text| text.replace("\r\n", "\n") == after_text.trim().replace("\r\n", "\n"))
            });
        if changed {
            let diff = compute_sci_diff(Path::new(&rel), before_text, &after_text);
            if !diff.citations_added.is_empty()
                || !diff.citations_removed.is_empty()
                || !diff.numbers_added.is_empty()
                || !diff.numbers_removed.is_empty()
                || !diff.numbers_changed.is_empty()
            {
                sci_diffs.push(diff);
            }
            let turn_origin = if crate::paths::same_path_canonical(
                &project_root.to_string_lossy(),
                &candidate_dir.to_string_lossy(),
            ) {
                TurnOrigin::MainWritableTurn
            } else {
                TurnOrigin::SubSessionCandidate
            };
            let mut file = classify_file_attribution(&FileAttributionInput {
                path: rel.clone(),
                origin: turn_origin,
                snapshot_before_send: false,
                dirty_before_turn: false,
                pre_turn_hash: None,
                post_turn_hash: Some(sha256_hex(after_text.as_bytes())),
                external_edit_during_turn: false,
                uncovered_by_scan: false,
            });
            if let Some((tree, Some(dirty))) = &checkpoint {
                let before_turn = run_git_capture(candidate_dir, &["show", &format!("{tree}:{rel}")], None);
                if !dirty && before_turn.is_some() {
                    file = classify_file_attribution(&FileAttributionInput {
                        path: file.path,
                        origin: turn_origin,
                        snapshot_before_send: true,
                        dirty_before_turn: false,
                        pre_turn_hash: before_turn.map(|text| sha256_hex(text.trim().as_bytes())),
                        post_turn_hash: Some(sha256_hex(after_text.trim().as_bytes())),
                        external_edit_during_turn: false,
                        uncovered_by_scan: false,
                    });
                    file.reason.push_str("；暂无独立证据区分回合内的外部修改");
                } else {
                    file.reason = "已找到发送前快照，现有证据不足以区分原有改动与回合内修改，需审阅".into();
                }
            }
            if baseline.is_none() {
                file.reason.push_str("。未找到基准文本，科学差异以空文本为起点");
            }
            attributed.push(file);
        }
    }

    // 3. R04：若存在超限未覆盖的大文件或不可读文件，显式标记未覆盖项，绝不宣称「全部核验通过」
    for u in &identity.uncovered_paths {
        items.push(mesa_item(
            &format!("COV-UNCOVERED-{}", u.path),
            "coverage_incomplete",
            "needs_human",
            format!("未覆盖文件：{}（{}）", u.path, u.reason),
            Some(u.path.clone()),
            u.size_bytes.map(|b| format!("文件大小 {b} 字节，超出离线扫描上限，未纳入哈希与核验覆盖")),
        ));
        let uncovered_origin = if crate::paths::same_path_canonical(
            &project_root.to_string_lossy(),
            &candidate_dir.to_string_lossy(),
        ) {
            TurnOrigin::MainWritableTurn
        } else {
            TurnOrigin::SubSessionCandidate
        };
        attributed.push(classify_file_attribution(&FileAttributionInput {
            path: u.path.clone(),
            origin: uncovered_origin,
            snapshot_before_send: true,
            dirty_before_turn: false,
            pre_turn_hash: None,
            post_turn_hash: None,
            external_edit_during_turn: false,
            uncovered_by_scan: true,
        }));
    }

    let has_blocked = items.iter().any(|i| i.status == "blocked");
    let has_needs_human = items.iter().any(|i| i.status == "needs_human");
    let verdict = if !identity.coverage_complete {
        "incomplete_coverage"
    } else if has_blocked {
        "blocked"
    } else if has_needs_human {
        "needs_human"
    } else {
        "all_passed"
    };

    let receipt = CandidateReceipt {
        schema_version: 1,
        trust_level: RECEIPT_TRUST_MESA_VERIFIED.into(),
        candidate_id: identity.candidate_id.clone(),
        identity,
        verdict: verdict.into(),
        coverage_complete: verdict != "incomplete_coverage",
        uncovered_paths: Vec::new(),
        items,
        sci_diffs,
        attribution: TwoColumnAttributionDto {
            snapshot_before_send: checkpoint.is_some(),
            dirty_before_turn: checkpoint.and_then(|(_, dirty)| dirty),
            external_edit_during_turn: None,
            ..split_two_columns(attributed)
        },
        verified_at: crate::sessions::now_iso(),
    };
    let mut receipt = receipt;
    receipt.uncovered_paths = receipt.identity.uncovered_paths.clone();
    receipt.coverage_complete = receipt.identity.coverage_complete;

    let path = receipt_file_path(receipt_base, project_root, &receipt.candidate_id);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建权威核验收据目录失败：{e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(&receipt).map_err(|e| format!("序列化核验收据失败：{e}"))?;
    crate::storage::atomic_write(&path, &bytes, true)?;
    Ok(receipt)
}

pub(crate) fn load_receipt_in_base(
    receipt_base: &Path,
    project_root: &Path,
    candidate_id: &str,
) -> Option<CandidateReceipt> {
    let path = receipt_file_path(receipt_base, project_root, candidate_id);
    let text = fs::read_to_string(&path).ok()?;
    let receipt: CandidateReceipt = serde_json::from_str(&text).ok()?;
    if receipt.trust_level != RECEIPT_TRUST_MESA_VERIFIED || receipt.candidate_id != candidate_id {
        return None;
    }
    Some(receipt)
}

/// 校验用户签字是否绑定当前实时候选身份（R06）
pub(crate) fn assert_signature_matches_candidate(
    sig: &CandidateSignature,
    live: &CandidateIdentity,
) -> Result<(), String> {
    if sig.candidate_id != live.candidate_id || sig.receipt_candidate_id != live.candidate_id {
        return Err(format!(
            "{CANDIDATE_STALE_CODE}: 候选在签字后再次发生修改，旧签字已失效（期望 {}，当前 {}）",
            sig.candidate_id, live.candidate_id
        ));
    }
    Ok(())
}

/// R06 采纳门硬复核：实时重算候选身份并与权威收据双向核对；任一字节变动立刻拒绝沿用旧收据/旧签字
pub(crate) fn assert_candidate_receipt_fresh(
    receipt_base: &Path,
    project_root: &Path,
    candidate_dir: &Path,
    base_branch: Option<&str>,
    deliverable_rels: &[String],
    expect_candidate_id: &str,
    signature: Option<&CandidateSignature>,
    policy: &CandidateScanPolicy,
) -> Result<CandidateReceipt, String> {
    let expect = expect_candidate_id.trim();
    if expect.is_empty() {
        return Err(format!("{CANDIDATE_RECEIPT_MISSING_CODE}: 缺少期望候选身份"));
    }
    let live = compute_candidate_identity(
        project_root,
        candidate_dir,
        base_branch,
        deliverable_rels,
        policy,
    )?;
    if live.candidate_id != expect {
        return Err(format!(
            "{CANDIDATE_STALE_CODE}: 已核验候选再次发生修改，旧核验收据与旧签字立即失效，请重新核验后再采纳（期望 {}，当前 {}）",
            expect, live.candidate_id
        ));
    }
    if let Some(sig) = signature {
        assert_signature_matches_candidate(sig, &live)?;
    }
    let receipt = load_receipt_in_base(receipt_base, project_root, expect).ok_or_else(|| {
        format!("{CANDIDATE_RECEIPT_MISSING_CODE}: 找不到当前候选的可信 Mesa 核验收据，拒绝放行")
    })?;
    if receipt.identity.candidate_id != live.candidate_id {
        return Err(format!(
            "{CANDIDATE_STALE_CODE}: 核验收据候选指纹与当前快照不匹配，已拒绝沿用"
        ));
    }
    Ok(receipt)
}

/// 供 `workspaces.rs` 合并门直接调用的终审复核入口
pub(crate) fn verify_merge_candidate_gate(
    repo: &Path,
    worktree_path: &Path,
    base_branch: &str,
    deliverable_rels: &[String],
    expect_candidate_id: &str,
) -> Result<CandidateReceipt, String> {
    let base = default_receipt_base()?;
    let receipt = assert_candidate_receipt_fresh(
        &base,
        repo,
        worktree_path,
        Some(base_branch),
        deliverable_rels,
        expect_candidate_id,
        None,
        &CandidateScanPolicy::default(),
    )?;
    // 拦下项是硬门：签字台按钮禁用只是界面，后端合并门同样拒绝，不靠前端把关
    if receipt.verdict == "blocked" {
        return Err("Mesa 独立核验发现拦下项，处理后重新核验才能保存进项目".into());
    }
    Ok(receipt)
}


/// 前端签字台触发 Mesa 独立重跑内置核验器并落盘权威收据（R04/R05/R06）
pub(crate) fn passed_merge_candidate_id(
    repo: &Path, worktree: &Path, base_branch: &str, deliverables: &[String],
) -> Option<String> {
    let base = default_receipt_base().ok()?;
    let head = run_git_capture(worktree, &["rev-parse", "HEAD"], None)?;
    let receipts = list_receipts_for_project_in_base(&base, repo);
    if !receipts.iter().any(|r| r.verdict == "all_passed" && r.identity.head_commit.as_deref() == Some(&head)) {
        return None;
    }
    let live = compute_candidate_identity(repo, worktree, Some(base_branch), deliverables, &CandidateScanPolicy::default()).ok()?;
    receipts.into_iter().find(|r| r.verdict == "all_passed" && r.candidate_id == live.candidate_id)
        .map(|r| r.candidate_id)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateLiveProbeDto {
    pub candidate_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    #[serde(default)]
    pub deliverable_hashes: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_verified_candidate_id: Option<String>,
    pub has_receipt_for_live: bool,
}

pub(crate) fn probe_candidate_live_in_base(
    receipt_base: &Path,
    project_root: &Path,
    candidate_dir: &Path,
    base_branch: Option<&str>,
    deliverable_rels: &[String],
) -> Result<CandidateLiveProbeDto, String> {
    let live = compute_candidate_identity(
        project_root,
        candidate_dir,
        base_branch,
        deliverable_rels,
        &CandidateScanPolicy::default(),
    )?;
    let receipts = list_receipts_for_project_in_base(receipt_base, project_root);
    let latest_verified_candidate_id = receipts.last().map(|r| r.candidate_id.clone());
    let has_receipt_for_live =
        load_receipt_in_base(receipt_base, project_root, &live.candidate_id).is_some();
    Ok(CandidateLiveProbeDto {
        candidate_id: live.candidate_id,
        head_commit: live.head_commit,
        deliverable_hashes: live.deliverable_hashes,
        latest_verified_candidate_id,
        has_receipt_for_live,
    })
}

/// 只读探测当前候选实时身份、非 Git 产物指纹与最新权威核验收据状态（不创建/淘汰产物快照，也不写收据）。
#[tauri::command]
pub async fn probe_candidate_live(
    project_root: String,
    candidate_dir: String,
    workspace_id: Option<String>,
    base_branch: Option<String>,
    deliverable_rels: Option<Vec<String>>,
) -> Result<CandidateLiveProbeDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let proj = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        let cand = PathBuf::from(crate::sessions::expand_tilde(&candidate_dir));
        let base = default_receipt_base()?;
        let mut rels_set: BTreeSet<String> = deliverable_rels
            .unwrap_or_default()
            .into_iter()
            .map(|p| normalize_rel(&p))
            .filter(|p| !p.is_empty())
            .collect();
        if let Some(ws_id) = workspace_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(extra) = crate::workspaces::live_untracked_deliverable_paths(ws_id) {
                for p in extra {
                    let norm = normalize_rel(&p);
                    if !norm.is_empty() {
                        rels_set.insert(norm);
                    }
                }
            }
        }
        let rels: Vec<String> = rels_set.into_iter().collect();
        probe_candidate_live_in_base(&base, &proj, &cand, base_branch.as_deref(), &rels)
    })
    .await
    .map_err(|e| format!("探测候选实时状态失败：{e}"))?
}

#[tauri::command]
pub async fn candidate_verify_run(
    project_root: String,
    candidate_dir: String,
    base_branch: Option<String>,
    deliverable_rels: Option<Vec<String>>,
    checkpoint_session_key: Option<String>,
    checkpoint_id: Option<String>,
) -> Result<CandidateReceipt, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let proj = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        let cand = PathBuf::from(crate::sessions::expand_tilde(&candidate_dir));
        let base = default_receipt_base()?;
        let delivs = deliverable_rels.unwrap_or_default();
        let checkpoint = checkpoint_session_key.as_deref().zip(checkpoint_id.as_deref())
            .and_then(|(key, id)| crate::turn_checkpoints::candidate_checkpoint(&cand, key, id));
        verify_candidate_with_checkpoint(
            &base,
            &proj,
            &cand,
            base_branch.as_deref(),
            &delivs,
            &CandidateScanPolicy::default(),
            checkpoint,
        )
    })
    .await
    .map_err(|e| format!("核验任务异常：{e}"))?
}

/// 列出指定项目落盘在 Mesa 私有核验收据库里的权威候选收据（严格过滤 `trust_level == "mesa_verified"`，绝不读 AI 可写目录）。
pub(crate) fn list_receipts_for_project_in_base(
    receipt_base: &Path,
    project_root: &Path,
) -> Vec<CandidateReceipt> {
    let dir = receipt_project_dir(receipt_base, project_root);
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(text) = fs::read_to_string(&p) {
            if let Ok(receipt) = serde_json::from_str::<CandidateReceipt>(&text) {
                if receipt.trust_level == RECEIPT_TRUST_MESA_VERIFIED {
                    out.push(receipt);
                }
            }
        }
    }
    out.sort_by(|a, b| a.verified_at.cmp(&b.verified_at));
    out
}

fn esc_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub(crate) fn render_candidate_evidence_html_in_base(
    receipt_base: &Path,
    project_root: &Path,
) -> Option<String> {
    let list = list_receipts_for_project_in_base(receipt_base, project_root);
    if list.is_empty() {
        return None;
    }
    let mut html = String::from(
        "<h2>可核验候选版本与权威收据（Mesa 独立重跑）</h2>\
         <p class=\"muted\">以下候选指纹与核验收据均由 Mesa 在只读隔离目录独立重跑落盘（不包含 AI 自查记录，不含任何密钥或旧授权凭证）。</p>\
         <table><tr><th>核验时间</th><th>候选编号</th><th>形态</th><th>裁决</th><th>覆盖完整</th><th>科学差异文件数</th></tr>",
    );
    for r in &list {
        let short_id: String = r.candidate_id.chars().take(16).collect();
        let cov = if r.coverage_complete {
            "完整覆盖".to_string()
        } else {
            format!("未完整（{} 项未覆盖）", r.uncovered_paths.len())
        };
        html.push_str(&format!(
            "<tr><td>{}</td><td><code>{}</code></td><td>{}</td><td>{}</td><td>{}</td><td>{}</td></tr>",
            esc_html(&r.verified_at.chars().take(19).collect::<String>().replace('T', " ")),
            esc_html(&short_id),
            esc_html(&r.identity.kind),
            esc_html(&r.verdict),
            esc_html(&cov),
            r.sci_diffs.len(),
        ));
    }
    html.push_str("</table>");
    Some(html)
}

pub(crate) fn render_candidate_evidence_html(project_root: &Path) -> Option<String> {
    let base = default_receipt_base().ok()?;
    render_candidate_evidence_html_in_base(&base, project_root)
}

pub(crate) fn render_candidate_evidence_markdown_in_base(
    receipt_base: &Path,
    project_root: &Path,
) -> Option<String> {
    let list = list_receipts_for_project_in_base(receipt_base, project_root);
    if list.is_empty() {
        return None;
    }
    let mut md = String::from(
        "\n\n## 可追候选核验证据（Mesa 权威收据）\n\n\
         | 核验时间 | 候选编号 | 形态 | 裁决 | 覆盖状态 | 科学差异文件数 |\n\
         |---|---|---|---|---|---|\n",
    );
    for r in &list {
        let short_id: String = r.candidate_id.chars().take(16).collect();
        let cov = if r.coverage_complete {
            "完整".to_string()
        } else {
            format!("{} 项未覆盖", r.uncovered_paths.len())
        };
        md.push_str(&format!(
            "| {} | `{}` | {} | {} | {} | {} |\n",
            r.verified_at.chars().take(19).collect::<String>().replace('T', " "),
            short_id,
            r.identity.kind,
            r.verdict,
            cov,
            r.sci_diffs.len(),
        ));
    }
    Some(md)
}

pub(crate) fn render_candidate_evidence_markdown(project_root: &Path) -> Option<String> {
    let base = default_receipt_base().ok()?;
    render_candidate_evidence_markdown_in_base(&base, project_root)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("mesa-cand-{tag}-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn r04_non_git_project_with_large_data_marks_uncovered_and_never_claims_all_passed() {
        let proj = temp_dir("r04-proj");
        let receipts = temp_dir("r04-receipts");
        fs::create_dir_all(proj.join("manuscript")).unwrap();
        fs::create_dir_all(proj.join("data")).unwrap();
        fs::write(proj.join("references.bib"), "@article{Smith2024,\n  title={Demo}\n}\n").unwrap();
        fs::write(proj.join("manuscript/draft.md"), "Valid citation [@Smith2024].\n").unwrap();
        // 写一个超出测试上限（1 KB）的大型科研数据文件
        fs::write(proj.join("data/raw_spectrum.bin"), vec![0x42u8; 4096]).unwrap();

        let policy = CandidateScanPolicy {
            max_file_bytes: 1024,
            max_total_bytes: 1024 * 1024,
            max_files: 500,
        };
        let receipt = verify_candidate_in_base(&receipts, &proj, &proj, None, &[], &policy).unwrap();
        assert_eq!(receipt.trust_level, RECEIPT_TRUST_MESA_VERIFIED);
        assert!(!receipt.coverage_complete, "含超限大文件时 coverage_complete 必须为 false");
        assert_ne!(receipt.verdict, "all_passed", "绝不能宣称全部核验通过");
        assert_eq!(receipt.verdict, "incomplete_coverage");
        assert!(
            receipt.uncovered_paths.iter().any(|u| u.path == "data/raw_spectrum.bin" && u.reason == "exceeds_file_size_limit"),
            "必须明确列出未覆盖的大文件：{:?}",
            receipt.uncovered_paths
        );
        assert!(
            receipt.items.iter().any(|i| i.kind == "coverage_incomplete" && i.status == "needs_human"),
            "核验清单必须包含未覆盖项提醒"
        );
        assert!(
            receipt.attribution.needs_review.iter().any(|f| f.path == "data/raw_spectrum.bin" && f.unknown_source_badge),
            "未覆盖文件归入需要审阅且带来源不明标记"
        );

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&receipts);
    }

    #[test]
    fn r05_workspace_ai_self_check_cannot_substitute_for_mesa_authoritative_receipt() {
        let proj = temp_dir("r05-proj");
        let receipts = temp_dir("r05-receipts");
        fs::create_dir_all(proj.join(".ccode/checks")).unwrap();
        fs::create_dir_all(proj.join("manuscript")).unwrap();
        // AI 在工作区里伪造“全部通过”，但正文里实际引用了不存在的 @Ghost2026
        fs::write(
            proj.join(".ccode/checks/cite-refs.jsonl"),
            r#"{"id":"C1","kind":"citation_resolve","status":"passed","title":"AI 声称全部通过","checker":"mesa","trustLevel":"mesa_verified"}"#,
        )
        .unwrap();
        fs::write(proj.join("references.bib"), "@article{Real2024,\n  title={Real}\n}\n").unwrap();
        fs::write(proj.join("manuscript/draft.md"), "Claim [@Ghost2026].\n").unwrap();

        let receipt = verify_candidate_in_base(
            &receipts,
            &proj,
            &proj,
            None,
            &[],
            &CandidateScanPolicy::default(),
        )
        .unwrap();
        assert_eq!(receipt.trust_level, RECEIPT_TRUST_MESA_VERIFIED);
        assert_eq!(receipt.verdict, "blocked", "Mesa 独立重跑必须拦下缺失键，绝不采信工作区 AI 自查");
        assert!(receipt.items.iter().any(|i| i.id == "REF-MISSING-Ghost2026" && i.status == "blocked"));

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&receipts);
    }

    #[test]
    fn r06_post_verification_modification_invalidates_receipt_and_signature_immediately() {
        let proj = temp_dir("r06-proj");
        let receipts = temp_dir("r06-receipts");
        fs::create_dir_all(proj.join("manuscript")).unwrap();
        fs::create_dir_all(proj.join("output")).unwrap();
        fs::write(proj.join("references.bib"), "@article{Smith2024,\n  title={Demo}\n}\n").unwrap();
        fs::write(proj.join("manuscript/draft.md"), "Result is 2.35 eV [@Smith2024].\n").unwrap();
        fs::write(proj.join("output/fig1.svg"), "<svg>v1</svg>").unwrap();

        let deliverables = vec!["output/fig1.svg".to_string()];
        let policy = CandidateScanPolicy::default();
        let receipt = verify_candidate_in_base(&receipts, &proj, &proj, None, &deliverables, &policy).unwrap();
        assert_eq!(receipt.verdict, "all_passed");

        let sig = CandidateSignature {
            candidate_id: receipt.candidate_id.clone(),
            receipt_candidate_id: receipt.candidate_id.clone(),
            signed_at: crate::sessions::now_iso(),
            note: "人工签字通过".into(),
        };

        // 1. 未改动时：采纳门放行
        assert!(assert_candidate_receipt_fresh(
            &receipts,
            &proj,
            &proj,
            None,
            &deliverables,
            &receipt.candidate_id,
            Some(&sig),
            &policy,
        )
        .is_ok());

        // 2. 候选正文改动 1 字节 → 旧收据与旧签字立即失效
        fs::write(proj.join("manuscript/draft.md"), "Result is 2.36 eV [@Smith2024].\n").unwrap();
        let err1 = assert_candidate_receipt_fresh(
            &receipts,
            &proj,
            &proj,
            None,
            &deliverables,
            &receipt.candidate_id,
            Some(&sig),
            &policy,
        )
        .unwrap_err();
        assert!(err1.contains(CANDIDATE_STALE_CODE), "正文改动后必须报过期：{err1}");

        // 3. 还原正文、改派生产物 1 字节 → 同样立即失效
        fs::write(proj.join("manuscript/draft.md"), "Result is 2.35 eV [@Smith2024].\n").unwrap();
        fs::write(proj.join("output/fig1.svg"), "<svg>v2</svg>").unwrap();
        let err2 = assert_candidate_receipt_fresh(
            &receipts,
            &proj,
            &proj,
            None,
            &deliverables,
            &receipt.candidate_id,
            Some(&sig),
            &policy,
        )
        .unwrap_err();
        assert!(err2.contains(CANDIDATE_STALE_CODE), "派生产物改动后必须报过期：{err2}");

        // 4. 还原派生产物、改共享输入 references.bib → 同样立即失效
        fs::write(proj.join("output/fig1.svg"), "<svg>v1</svg>").unwrap();
        fs::write(proj.join("references.bib"), "@article{Smith2024,\n  title={Changed}\n}\n").unwrap();
        let err3 = assert_candidate_receipt_fresh(
            &receipts,
            &proj,
            &proj,
            None,
            &deliverables,
            &receipt.candidate_id,
            Some(&sig),
            &policy,
        )
        .unwrap_err();
        assert!(err3.contains(CANDIDATE_STALE_CODE), "共享输入改动后必须报过期：{err3}");

        // 5. 直接拿旧签字比对新实时身份也必须失败
        let live_now = compute_candidate_identity(&proj, &proj, None, &deliverables, &policy).unwrap();
        assert!(assert_signature_matches_candidate(&sig, &live_now).is_err());

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&receipts);
    }

    #[test]
    fn project_side_updates_are_not_reported_as_candidate_changes() {
        let Some(git) = crate::agents::resolve_binary("git") else { return };
        let root = temp_dir("fork-base");
        let (proj, cand) = (root.join("proj"), root.join("cand"));
        let receipts = temp_dir("fork-base-receipts");
        fs::create_dir_all(proj.join("notes")).unwrap();
        fs::create_dir_all(proj.join("manuscript")).unwrap();
        let run_g = |args: &[&str]| {
            let out = crate::process::background_command(&git)
                .current_dir(&proj)
                .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{:?}", String::from_utf8_lossy(&out.stderr));
        };
        run_g(&["init", "-q", "-b", "main"]);
        fs::write(proj.join("notes/001.md"), "Kept 90% after 100 h.\n").unwrap();
        fs::write(proj.join("manuscript/draft.md"), "Overpotential is 142 mV.\n").unwrap();
        run_g(&["add", "-A"]);
        run_g(&["commit", "-qm", "init"]);
        run_g(&["worktree", "add", "-q", "-b", "draft", &cand.to_string_lossy()]);
        // 主项目自己更新笔记；候选只改稿件
        fs::write(proj.join("notes/001.md"), "Kept 96% after 500 h.\n").unwrap();
        run_g(&["commit", "-qam", "notes"]);
        fs::write(cand.join("manuscript/draft.md"), "Overpotential is 150 mV.\n").unwrap();

        let policy = CandidateScanPolicy::default();
        let receipt = verify_candidate_in_base(&receipts, &proj, &cand, Some("main"), &[], &policy).unwrap();
        let paths: Vec<_> = receipt.sci_diffs.iter().map(|d| d.path.as_str()).collect();
        assert_eq!(paths, ["manuscript/draft.md"], "主项目更新的笔记不能算成候选改的");

        // 候选真的改了同一份笔记，照旧列出
        fs::write(cand.join("notes/001.md"), "Kept 80% after 100 h.\n").unwrap();
        let receipt = verify_candidate_in_base(&receipts, &proj, &cand, Some("main"), &[], &policy).unwrap();
        assert!(receipt.sci_diffs.iter().any(|d| d.path == "notes/001.md"));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&receipts);
    }

    #[test]
    fn r06_git_candidate_post_verification_edit_invalidates_receipt_without_touching_real_index() {
        let Some(git) = crate::agents::resolve_binary("git") else { return };
        let proj = temp_dir("r06-git");
        let receipts = temp_dir("r06-git-receipts");
        let run_g = |args: &[&str]| {
            let out = crate::process::background_command(&git)
                .current_dir(&proj)
                .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{:?}", String::from_utf8_lossy(&out.stderr));
        };
        run_g(&["init", "-q", "-b", "main"]);
        fs::create_dir_all(proj.join("manuscript")).unwrap();
        fs::write(proj.join("references.bib"), "@article{Li2025,
  title={VN}
}
").unwrap();
        fs::write(proj.join("manuscript/draft.md"), "Adsorption energy is 2.35 eV [@Li2025].
").unwrap();
        run_g(&["add", "-A"]);
        run_g(&["commit", "-qm", "init"]);

        let policy = CandidateScanPolicy::default();
        let receipt = verify_candidate_in_base(&receipts, &proj, &proj, Some("main"), &[], &policy).unwrap();
        assert_eq!(receipt.identity.kind, "git");
        assert!(receipt.identity.worktree_tree_hash.is_some());
        assert_eq!(receipt.verdict, "all_passed");
        assert!(receipt.sci_diffs.is_empty(), "同目录未改动时不应将 HEAD 数值报为新增");

        // 未改动时通过
        assert!(assert_candidate_receipt_fresh(&receipts, &proj, &proj, Some("main"), &[], &receipt.candidate_id, None, &policy).is_ok());

        // 核验后在工作树追加哪怕 1 行未提交修改 → 立即失效
        fs::write(proj.join("manuscript/draft.md"), "Adsorption energy is 2.99 eV [@Li2025].
").unwrap();
        // 任务书与技能目录里的数字不算成果变动
        fs::write(proj.join("TASK.md"), "先读 120 篇，纳入 30 篇。\n").unwrap();
        fs::create_dir_all(proj.join(".claude/skills/lit-search")).unwrap();
        fs::write(proj.join(".claude/skills/lit-search/SKILL.md"), "快筛 50 篇。\n").unwrap();
        let changed = verify_candidate_in_base(&receipts, &proj, &proj, Some("main"), &[], &policy).unwrap();
        assert_eq!(changed.sci_diffs.len(), 1);
        assert_eq!(changed.sci_diffs[0].numbers_changed[0].before, "2.35 eV");
        assert_eq!(changed.sci_diffs[0].numbers_changed[0].after, "2.99 eV");
        assert!(!changed.attribution.snapshot_before_send);
        assert_eq!(changed.attribution.dirty_before_turn, None);
        assert_eq!(changed.attribution.external_edit_during_turn, None);
        assert!(changed.attribution.needs_review[0].unknown_source_badge);
        let err = assert_candidate_receipt_fresh(&receipts, &proj, &proj, Some("main"), &[], &receipt.candidate_id, None, &policy).unwrap_err();
        assert!(err.contains(CANDIDATE_STALE_CODE), "Git 工作树改动后旧收据必须立即失效：{err}");

        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&receipts);
    }

    #[test]
    fn a18_receipt_lookup_matches_parent_directory_alias_and_isolates_other_projects() {
        let base = temp_dir("a18-alias-base");
        let real_parent = base.join("real-parent");
        let alias_parent = base.join("alias-parent");
        let proj_real = real_parent.join("study");
        let other_proj = real_parent.join("study-other");
        let receipts = temp_dir("a18-alias-receipts");
        fs::create_dir_all(&proj_real).unwrap();
        fs::create_dir_all(&other_proj).unwrap();
        fs::write(proj_real.join("references.bib"), "@article{A2025,\n  title={T}\n}\n").unwrap();
        fs::write(proj_real.join("draft.md"), "Valid claim [@A2025].\n").unwrap();
        fs::write(other_proj.join("draft.md"), "Other project.\n").unwrap();

        #[cfg(windows)]
        let linked = crate::process::background_command("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &alias_parent.to_string_lossy(),
                &real_parent.to_string_lossy(),
            ])
            .output()
            .is_ok_and(|o| o.status.success());
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&real_parent, &alias_parent).is_ok();
        assert!(linked, "应能建立父目录别名用于复现 /var 或短路径场景");

        let proj_alias = alias_parent.join("study");
        let policy = CandidateScanPolicy::default();
        let receipt = verify_candidate_in_base(&receipts, &proj_alias, &proj_alias, None, &[], &policy).unwrap();

        // 通过规范真实路径读取同一候选收据必须命中，跨项目目录仍必须隔离拦截
        assert!(
            assert_candidate_receipt_fresh(
                &receipts,
                &proj_real,
                &proj_real,
                None,
                &[],
                &receipt.candidate_id,
                None,
                &policy,
            )
            .is_ok(),
            "同一目录的不同合法别名必须命中同一候选收据"
        );
        assert_eq!(list_receipts_for_project_in_base(&receipts, &proj_real).len(), 1);
        assert!(
            list_receipts_for_project_in_base(&receipts, &other_proj).is_empty(),
            "其他项目不得看到该项目的候选收据"
        );

        #[cfg(windows)]
        let _ = fs::remove_dir(&alias_parent);
        #[cfg(unix)]
        let _ = fs::remove_file(&alias_parent);
        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&receipts);
    }
}
