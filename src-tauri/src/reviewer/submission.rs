//! 综述投稿前的同版审阅、作者裁决和当前磁盘交付核验。

use crate::paths::{canonicalize_plain, path_within_path, same_path_canonical};
use crate::sessions::{expand_tilde, now_iso, redact_sensitive_text};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

mod dispatch;
mod evidence;
mod revision_edits;

const DRAFT: &str = "manuscript/draft.md";
const FINAL: &str = "manuscript/review-final.md";
const BIB: &str = "references.bib";
const OUTLINE: &str = "outline.md";
const INCLUDED: &str = "papers/included.json";
const NOTES: &str = "notes/index.json";
const EVIDENCE: &str = "manuscript/evidence.json";
const DECLARATIONS: &str = "submission/declarations.md";
const PERMITS: &str = "submission/figure-permissions.md";
const REQUIRED_DECLARATIONS: [&str; 5] = [
    "Authors",
    "Funding",
    "Conflicts of interest",
    "Author contributions (CRediT)",
    "AI use declaration",
];
const REVIEW_MATERIALS: [&str; 6] = [DRAFT, BIB, OUTLINE, INCLUDED, NOTES, EVIDENCE];
const TEXT_LIMIT: u64 = 16 * 1024 * 1024;
static LOCK: Mutex<()> = Mutex::new(());
const LIMITING_CN: &[&str] = &[
    "可能",
    "特定条件下",
    "初步",
    "观察到",
    "提示",
    "或许",
    "有望",
];
const STRENGTHENING_CN: &[&str] = &["证实", "普遍表明", "普遍适用", "证明", "必然", "导致"];
const LIMITING_EN: &[&str] = &[
    "may",
    "might",
    "suggest",
    "suggests",
    "suggested",
    "preliminary",
];
const STRENGTHENING_EN: &[&str] = &[
    "demonstrate",
    "demonstrates",
    "demonstrated",
    "prove",
    "proves",
    "proved",
    "establish",
    "establishes",
    "established",
    "universally",
    "conclusively",
];
const NEGATED_CN: &[&str] = &["不能", "尚未", "未能", "无法", "不足以", "没有", "并未"];

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
}

fn limited(text: &str) -> bool {
    LIMITING_CN.iter().any(|marker| text.contains(marker))
        || words(text).any(|word| LIMITING_EN.contains(&word))
        || ["under these conditions", "under the tested conditions"]
            .iter()
            .any(|marker| text.contains(marker))
}

fn strengthened(text: &str) -> bool {
    if STRENGTHENING_CN.iter().any(|marker| {
        text.match_indices(marker).any(|(index, _)| {
            let prefix = text[..index].trim_end();
            !NEGATED_CN.iter().any(|negative| prefix.ends_with(negative))
        })
    }) {
        return true;
    }
    let words: Vec<_> = words(text).collect();
    words.iter().enumerate().any(|(index, word)| {
        STRENGTHENING_EN.contains(word)
            && ![
                &["does", "not"][..],
                &["did", "not"][..],
                &["cannot"][..],
                &["fail", "to"][..],
                &["fails", "to"][..],
            ]
            .iter()
            .any(|negated| words[..index].ends_with(negated))
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionInput {
    project_root: String,
    worktree_path: String,
    workspace_id: String,
    step_name: String,
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SubmissionSeat {
    Argument,
    Evidence,
}

impl SubmissionSeat {
    fn scope(self) -> &'static str {
        match self {
            Self::Argument => "核查是否回答核心问题、是否公平处理最强反例与创新范围。",
            Self::Evidence => "查回主要主张对应的原文、数值、单位、条件、图源与引用。",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SubmissionAction {
    Accept,
    Modify,
    RequestEvidence,
    Retain,
    Defer,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SubmissionFinding {
    finding_id: String,
    location: Option<String>,
    note: String,
    priority: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SubmissionReport {
    report_id: String,
    seat: SubmissionSeat,
    revision: String,
    model: String,
    #[serde(default)]
    model_family: String,
    readonly_verified: bool,
    state: String,
    created_at: String,
    summary: String,
    findings: Vec<SubmissionFinding>,
}

fn same_model(first: &SubmissionReport, second: &SubmissionReport) -> bool {
    first.model.eq_ignore_ascii_case(&second.model)
        || (!first.model_family.is_empty() && first.model_family == second.model_family)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SubmissionDecision {
    finding_id: String,
    action: SubmissionAction,
    note: String,
    at: String,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewRound {
    reports: BTreeMap<SubmissionSeat, SubmissionReport>,
    decisions: BTreeMap<String, SubmissionDecision>,
    #[serde(default)]
    claims: Vec<ClaimVersion>,
    #[serde(default)]
    manuscript_line_digests: Vec<String>,
    #[serde(default)]
    manuscript_path: Option<String>,
    #[serde(default)]
    comparison_revision: Option<String>,
    #[serde(default)]
    prior_edits: Vec<revision_edits::PendingEdit>,
    #[serde(default)]
    previous_attempts: Vec<SubmissionReport>,
    #[serde(default)]
    raw_receipts: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct ClaimVersion {
    key: String,
    section: String,
    line: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionStatus {
    revision: String,
    reports: Vec<SubmissionReport>,
    decisions: Vec<SubmissionDecision>,
    blockers: Vec<String>,
    status: &'static str,
    manuscript_path: String,
    affected_locations: Vec<String>,
    changed_locations: Vec<String>,
    retained_sections: Vec<String>,
    retained_reports: Vec<SubmissionReport>,
    retained_decisions: Vec<SubmissionDecision>,
}

struct SubmissionScope {
    project: PathBuf,
    source: PathBuf,
    record_dir: PathBuf,
    step_name: String,
}

impl SubmissionScope {
    fn resolve(input: SubmissionInput) -> Result<Self, String> {
        let db = crate::workspaces::db()?;
        let project_root = canonicalize_plain(Path::new(&expand_tilde(input.project_root.trim())))
            .map_err(|_| "项目目录不可用")?;
        let project = crate::projects::list_projects_in(&db)?
            .into_iter()
            .find(|project| same_path_canonical(&project.path, &project_root.to_string_lossy()))
            .ok_or("投稿核对仅适用于已登记项目")?;
        let config = crate::projects::read_config_at(&project_root).config;
        let step = config
            .steps
            .iter()
            .find(|step| {
                step.name == input.step_name
                    && step.skills.iter().any(|skill| skill == "review-writing")
            })
            .ok_or("该步骤未设置综述写作或定稿流程")?;
        let workspace = crate::workspaces::get_workspace(&db, &input.workspace_id)?;
        let repo = crate::workspaces::live_repo_in(Some(&db), &workspace);
        if workspace.name != step.workspace_name
            || workspace.status != "active"
            || !same_path_canonical(&repo.to_string_lossy(), &project_root.to_string_lossy())
            || !same_path_canonical(&workspace.worktree_path, &input.worktree_path)
        {
            return Err("审阅目标与当前登记工作区不一致".into());
        }
        let source = canonicalize_plain(Path::new(&workspace.worktree_path))
            .map_err(|_| "审阅工作区不可用")?;
        crate::workspaces::gitdir_matches_repo(&source, &project_root)?;
        let key = format!(
            "{:x}",
            Sha256::digest(
                format!(
                    "{}\n{}\n{}",
                    project.id, step.workspace_name, input.workspace_id
                )
                .as_bytes()
            )
        );
        let record_dir = crate::review_contract::pending_dir()?
            .join("submission-reviews")
            .join(key);
        Ok(Self {
            project: project_root,
            source,
            record_dir,
            step_name: step.name.clone(),
        })
    }

    fn existing_file(&self, relative: &str) -> Result<Option<PathBuf>, String> {
        crate::task_drafts::ensure_no_symlink_along(&self.source, relative)?;
        let path = self.source.join(relative);
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("无法核对 {relative}：{error}")),
            Ok(meta) if meta.is_file() => {
                let source_canon = canonicalize_plain(&self.source)
                    .unwrap_or_else(|_| self.source.clone());
                let canonical =
                    canonicalize_plain(&path).map_err(|_| format!("无法核对 {relative}"))?;
                if path_within_path(&canonical, &source_canon) {
                    Ok(Some(canonical))
                } else {
                    Err(format!("材料超出审阅目录：{relative}"))
                }
            }
            Ok(_) => Err(format!("材料不是普通文件：{relative}")),
        }
    }

    fn read_text(&self, relative: &str) -> Result<Option<String>, String> {
        let root = if matches!(relative, INCLUDED | NOTES) && self.source != self.project {
            &self.project
        } else {
            &self.source
        };
        crate::task_drafts::ensure_no_symlink_along(root, relative)?;
        let path = root.join(relative);
        let path = match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() => {
                canonicalize_plain(&path).map_err(|_| format!("无法核对 {relative}"))?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            _ => return Err(format!("无法核对普通文件：{relative}")),
        };
        let root_canon = canonicalize_plain(root).unwrap_or_else(|_| root.to_path_buf());
        if !path_within_path(&path, &root_canon) {
            return Err(format!("材料超出审阅目录：{relative}"));
        }
        let mut bytes = Vec::new();
        File::open(path)
            .and_then(|file| file.take(TEXT_LIMIT + 1).read_to_end(&mut bytes))
            .map_err(|_| format!("无法读取 {relative}"))?;
        if bytes.len() as u64 > TEXT_LIMIT {
            return Err(format!("{relative} 超出可核对大小"));
        }
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| format!("{relative} 不是 UTF-8 文本"))
    }

    fn snapshot(&self) -> Result<SubmissionSnapshot, String> {
        let has_final = self.existing_file(FINAL)?.is_some();
        let manuscript_path = if has_final { FINAL } else { DRAFT };
        let manuscript = self.read_text(manuscript_path)?.unwrap_or_default();
        let mut hash = Sha256::new();
        let mut texts = BTreeMap::new();
        for relative in std::iter::once(manuscript_path).chain(REVIEW_MATERIALS) {
            if texts.contains_key(relative) {
                continue;
            }
            let text = self.read_text(relative)?;
            hash.update(relative.as_bytes());
            if let Some(bytes) = &text {
                hash.update([1]);
                hash.update(Sha256::digest(bytes.as_bytes()));
            } else {
                hash.update([0]);
            }
            texts.insert(relative, text);
        }
        let sources = bibliography_sources(
            texts
                .get(INCLUDED)
                .and_then(|text| text.as_deref())
                .unwrap_or(""),
            texts
                .get(NOTES)
                .and_then(|text| text.as_deref())
                .unwrap_or(""),
            &self.project,
        );
        let citation_keys =
            crate::sci_diff::extract_citations(Path::new(manuscript_path), &manuscript);
        let mut source_versions = BTreeMap::new();
        for (key, path) in sources
            .iter()
            .filter(|(key, _)| citation_keys.contains(*key))
        {
            hash.update(key.as_bytes());
            let (_, revision) = crate::workspaces::delivery_hash(path)?;
            hash.update(revision.as_bytes());
            source_versions.insert(key.clone(), revision);
        }
        let mut snapshot = SubmissionSnapshot {
            revision: format!("{:x}", hash.finalize()),
            manuscript_path,
            manuscript,
            texts,
            sources,
            claims: Vec::new(),
        };
        snapshot.claims = claim_versions(&snapshot, &source_versions);
        Ok(snapshot)
    }

    fn round_path(&self, revision: &str) -> PathBuf {
        self.record_dir.join(format!("{revision}.json"))
    }

    fn read_round(&self, revision: &str) -> Result<ReviewRound, String> {
        match fs::read(self.round_path(revision)) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| "审阅记录损坏，须先核对".into())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(ReviewRound::default())
            }
            Err(_) => Err("审阅记录不可读".into()),
        }
    }

    fn update_round<T>(
        &self,
        snapshot: &SubmissionSnapshot,
        action: impl FnOnce(&mut ReviewRound) -> Result<T, String>,
    ) -> Result<T, String> {
        let _process = LOCK.lock().map_err(|_| "审阅记录锁异常")?;
        fs::create_dir_all(&self.record_dir).map_err(|_| "无法保存审阅记录")?;
        let _lock = crate::storage::lock_at(&self.record_dir.join(".lock"))?;
        let revision = &snapshot.revision;
        let (mut state, _) = self.round_with_basis(revision)?;
        state.claims.clone_from(&snapshot.claims);
        state.manuscript_line_digests = manuscript_line_digests(&snapshot.manuscript);
        state.manuscript_path = Some(snapshot.manuscript_path.into());
        let result = action(&mut state)?;
        let bytes = serde_json::to_vec(&state).map_err(|error| error.to_string())?;
        crate::storage::atomic_write(&self.round_path(revision), &bytes, true)?;
        let mut completed = state
            .reports
            .values()
            .filter(|report| report.readonly_verified && report.state == "completed");
        if completed
            .next()
            .zip(completed.next())
            .is_some_and(|(first, second)| !same_model(first, second))
        {
            crate::storage::atomic_write(
                &self.record_dir.join("last-independent"),
                revision.as_bytes(),
                true,
            )?;
        }
        Ok(result)
    }

    fn round_with_basis(&self, current: &str) -> Result<(ReviewRound, ReviewRound), String> {
        let mut round = self.read_round(current)?;
        let basis = match round.comparison_revision.clone() {
            Some(revision) => Some(revision),
            None if round.manuscript_path.is_none() => match fs::read_to_string(self.record_dir.join("last-independent")) {
                Ok(revision) if revision != current => Some(revision),
                Ok(_) => None,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => return Err("上一版核对记录不可读".into()),
            },
            None => None,
        };
        let Some(revision) = basis else {
            return Ok((round, ReviewRound::default()));
        };
        if revision == current || revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("上一版核对记录损坏".into());
        }
        let previous = self.read_round(&revision)?;
        if round.comparison_revision.is_none() {
            round.prior_edits = revision_edits::carry_pending_edits(&previous);
            round.comparison_revision = Some(revision);
        }
        Ok((round, previous))
    }
}

struct SubmissionSnapshot {
    revision: String,
    manuscript_path: &'static str,
    manuscript: String,
    texts: BTreeMap<&'static str, Option<String>>,
    sources: BTreeMap<String, PathBuf>,
    claims: Vec<ClaimVersion>,
}

fn ledger_rows<'a>(data: &'a serde_json::Value, keys: &[&str]) -> &'a [serde_json::Value] {
    data.as_array()
        .or_else(|| keys.iter().find_map(|key| data.get(key)?.as_array()))
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn field<'a>(row: &'a serde_json::Value, name: &str) -> &'a str {
    row.get(name)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or("")
}

fn bibliography_sources(included: &str, notes: &str, project: &Path) -> BTreeMap<String, PathBuf> {
    let data = serde_json::from_str(included).unwrap_or_default();
    let notes = serde_json::from_str(notes).unwrap_or_default();
    let notes_by_id: BTreeMap<_, _> = ledger_rows(&notes, &["papers", "items", "records"])
        .iter()
        .filter_map(|note| (!field(note, "id").is_empty()).then_some((field(note, "id"), note)))
        .collect();
    let mut eligible = BTreeMap::new();
    let mut duplicates = BTreeSet::new();
    for row in ledger_rows(&data, &["items", "records", "papers"]) {
        let read = |name| field(row, name);
        let note = notes_by_id.get(read("id"));
        let note_value = |name| note.map_or("", |row| field(row, name));
        let key = ["bibKey", "bib_key", "citekey", "key"]
            .into_iter()
            .map(read)
            .chain([note_value("bibKey")])
            .find(|key| !key.is_empty());
        let Some(key) = key else { continue };
        let decision = read("manualDecision");
        let decision = if decision.is_empty() {
            read("decision")
        } else {
            decision
        };
        if !matches!(decision, "include" | "included")
            || ["retracted", "withdrawn", "isRetracted"]
                .iter()
                .any(|name| row.get(name).and_then(serde_json::Value::as_bool) == Some(true))
            || [
                read("kind"),
                read("publicationStatus"),
                read("status"),
                read("fulltextStatus"),
                note_value("fulltextStatus"),
                note_value("kind"),
            ]
            .iter()
            .any(|value| {
                matches!(
                    value.to_ascii_lowercase().as_str(),
                    "withdrawn"
                        | "retracted"
                        | "review"
                        | "abstract-only"
                        | "unavailable"
                        | "已撤回"
                        | "已撤稿"
                )
            })
        {
            continue;
        }
        let raw_pdf = read("pdf");
        let path = Path::new(raw_pdf);
        let project_canon = canonicalize_plain(project).unwrap_or_else(|_| project.to_path_buf());
        if path.is_absolute() && path.strip_prefix(project).is_err() && path.strip_prefix(&project_canon).is_err() {
            if let Ok(ext_canon) = canonicalize_plain(path) {
                if crate::reader::readable_project_pdf(&project_canon, &ext_canon) {
                    if eligible.insert(key.to_owned(), ext_canon).is_some() {
                        duplicates.insert(key.to_owned());
                    }
                }
            }
            continue;
        }
        let relative = if path.is_absolute() {
            let Ok(stripped) = path.strip_prefix(project).or_else(|_| path.strip_prefix(&project_canon)) else {
                continue;
            };
            stripped.to_string_lossy().replace('\\', "/")
        } else {
            raw_pdf.replace('\\', "/")
        };
        if !relative.starts_with("papers/")
            || !relative.to_ascii_lowercase().ends_with(".pdf")
            || relative
                .split('/')
                .any(|part| part.is_empty() || part.starts_with('.'))
            || crate::task_drafts::ensure_no_symlink_along(project, &relative).is_err()
        {
            continue;
        }
        if let Ok(path) = canonicalize_plain(&project.join(&relative)) {
            if path.is_file() && path_within_path(&path, &project_canon) {
                if eligible.insert(key.to_owned(), path).is_some() {
                    duplicates.insert(key.to_owned());
                }
            }
        }
    }
    eligible.retain(|key, _| !duplicates.contains(key));
    eligible
}

fn evidence_locations(snapshot: &SubmissionSnapshot) -> BTreeMap<(usize, String), (u64, String)> {
    let evidence = snapshot
        .texts
        .get(EVIDENCE)
        .and_then(|text| text.as_deref())
        .unwrap_or("");
    let Ok(data) = serde_json::from_str::<serde_json::Value>(evidence) else {
        return BTreeMap::new();
    };
    ledger_rows(&data, &["quotes"])
        .iter()
        .filter_map(|row| {
            let key = row.get("key")?.as_str()?.trim().trim_start_matches('@');
            let quote = row.get("quote")?.as_str()?.trim();
            let location = row.get("location")?.as_str()?.trim();
            let (file, line) = location.rsplit_once(':')?;
            let line: usize = line.parse().ok()?;
            let page = row.get("page")?.as_u64()?;
            if quote.is_empty()
                || pending_marker(quote)
                || file != snapshot.manuscript_path
                || line == 0
                || !snapshot.sources.contains_key(key)
                || page == 0
            {
                return None;
            }
            let cited_line = snapshot.manuscript.lines().nth(line - 1)?;
            crate::sci_diff::extract_citations(Path::new(file), cited_line)
                .contains(key)
                .then(|| ((line, key.to_owned()), (page, quote.to_owned())))
        })
        .collect()
}

fn claim_versions(
    snapshot: &SubmissionSnapshot,
    source_versions: &BTreeMap<String, String>,
) -> Vec<ClaimVersion> {
    let evidence = evidence_locations(snapshot);
    let path = Path::new(snapshot.manuscript_path);
    let mut section = "摘要之前".to_owned();
    let mut fence = None;
    let mut claims = Vec::new();
    for (index, raw) in snapshot.manuscript.lines().enumerate() {
        let line = raw.trim();
        if line.starts_with("```") || line.starts_with("~~~") {
            let marker = line.as_bytes()[0];
            if fence == Some(marker) {
                fence = None;
            } else if fence.is_none() {
                fence = Some(marker);
            }
            continue;
        }
        if fence.is_some() || line.is_empty() || line.starts_with("<!--") {
            continue;
        }
        if line.starts_with('#') && line.trim_start_matches('#').starts_with(' ') {
            section = line.to_owned();
            continue;
        }
        let number = index + 1;
        let mut hash = Sha256::new();
        hash.update(section.as_bytes());
        hash.update([0]);
        hash.update(line.as_bytes());
        for key in crate::sci_diff::extract_citations(path, line) {
            hash.update([0]);
            hash.update(key.as_bytes());
            if let Some(revision) = source_versions.get(&key) {
                hash.update(revision.as_bytes());
            }
            if let Some((page, quote)) = evidence.get(&(number, key)) {
                hash.update(page.to_le_bytes());
                hash.update(quote.as_bytes());
            }
        }
        claims.push(ClaimVersion {
            key: format!("{:x}", hash.finalize()),
            section: section.trim_start_matches('#').trim().to_owned(),
            line: number,
        });
    }
    claims
}

fn previous_claims(
    previous: &ReviewRound,
    snapshot: &SubmissionSnapshot,
) -> (BTreeMap<usize, usize>, Vec<String>, Vec<String>) {
    if previous.claims.is_empty() {
        return (BTreeMap::new(), Vec::new(), Vec::new());
    }
    let mut old: BTreeMap<&str, Vec<&ClaimVersion>> = BTreeMap::new();
    let mut current: BTreeMap<&str, Vec<&ClaimVersion>> = BTreeMap::new();
    for claim in &previous.claims {
        old.entry(&claim.key).or_default().push(claim);
    }
    for claim in &snapshot.claims {
        current.entry(&claim.key).or_default().push(claim);
    }
    let unchanged: BTreeMap<_, _> = current
        .iter()
        .filter_map(
            |(key, claims)| match (old.get(key)?.as_slice(), claims.as_slice()) {
                ([before], [after]) => Some((before.line, after.line)),
                _ => None,
            },
        )
        .collect();
    let stable_lines: BTreeSet<_> = unchanged.values().copied().collect();
    let changed_locations = snapshot
        .claims
        .iter()
        .filter(|claim| !stable_lines.contains(&claim.line))
        .map(|claim| format!("{}:{}", snapshot.manuscript_path, claim.line))
        .collect();
    let obsolete_sections: BTreeSet<_> = previous
        .claims
        .iter()
        .filter(|claim| !unchanged.contains_key(&claim.line))
        .map(|claim| &claim.section)
        .chain(
            snapshot
                .claims
                .iter()
                .filter(|claim| !stable_lines.contains(&claim.line))
                .map(|claim| &claim.section),
        )
        .collect();
    let retained_sections = snapshot
        .claims
        .iter()
        .filter(|claim| !obsolete_sections.contains(&claim.section))
        .map(|claim| claim.section.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    (unchanged, changed_locations, retained_sections)
}

fn manuscript_line_digests(manuscript: &str) -> Vec<String> {
    manuscript.lines().map(|line| {
        let normalized = line.trim().trim_end_matches(['。', '.', '！', '!', '？', '?']);
        if normalized.is_empty() {
            String::new()
        } else {
            format!("{:x}", Sha256::digest(normalized.split_whitespace().collect::<Vec<_>>().join(" ")))
        }
    }).collect()
}

fn retain_unchanged_manuscript_lines(previous: &ReviewRound, manuscript: &str, unchanged: &mut BTreeMap<usize, usize>) {
    let current = manuscript_line_digests(manuscript);
    for (index, digest) in previous.manuscript_line_digests.iter().enumerate() {
        let line = index + 1;
        if digest.is_empty() || previous.claims.iter().any(|claim| claim.line == line)
            || previous.manuscript_line_digests.iter().filter(|entry| *entry == digest).count() != 1
        {
            continue;
        }
        let mut matches = current.iter().enumerate().filter(|(_, entry)| *entry == digest);
        if let (Some((current_index, _)), None) = (matches.next(), matches.next()) {
            unchanged.insert(line, current_index + 1);
        }
    }
}

fn retained_findings(
    previous: ReviewRound,
    manuscript: &str,
    unchanged: &BTreeMap<usize, usize>,
) -> (Vec<SubmissionReport>, Vec<SubmissionDecision>) {
    let reports: Vec<_> = previous
        .reports
        .into_values()
        .filter_map(|mut report| {
            report.summary.clear();
            report.findings.retain_mut(|finding| {
                let Some((file, line)) = finding
                    .location
                    .as_deref()
                    .and_then(|location| location.rsplit_once(':'))
                else {
                    return false;
                };
                let Some(line) = line
                    .trim_start_matches('L')
                    .parse::<usize>()
                    .ok()
                    .and_then(|line| unchanged.get(&line))
                else {
                    return false;
                };
                if file != manuscript {
                    return false;
                }
                finding.location = Some(format!("{manuscript}:{line}"));
                true
            });
            (!report.findings.is_empty()).then_some(report)
        })
        .collect();
    let ids: BTreeSet<_> = reports
        .iter()
        .flat_map(|report| report.findings.iter().map(|finding| &finding.finding_id))
        .collect();
    let decisions = previous
        .decisions
        .into_values()
        .filter(|decision| ids.contains(&decision.finding_id))
        .collect();
    (reports, decisions)
}

fn pending_marker(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    [
        "[待核实]",
        "待补",
        "待填",
        "待作者",
        "待申请",
        "待确认",
        "未核实",
        "未获许可",
        "permission required",
        "todo",
        "tbd",
    ]
    .iter()
    .any(|marker| text.contains(marker))
}

fn declarations_complete(text: &str) -> bool {
    let mut sections = BTreeMap::new();
    let mut title = "";
    for line in text.lines().map(str::trim) {
        if let Some(heading) = line.strip_prefix("## ") {
            title = heading.trim();
        } else if !title.is_empty() && !line.is_empty() && !line.starts_with("<!--") {
            sections
                .entry(title)
                .or_insert_with(String::new)
                .push_str(line);
        }
    }
    REQUIRED_DECLARATIONS.iter().all(|title| {
        sections
            .get(title)
            .is_some_and(|text| !pending_marker(text))
    })
}

fn strengthened_locations(before: &str, after: &str) -> Vec<String> {
    let old: Vec<_> = before
        .lines()
        .filter(|line| limited(&line.to_lowercase()))
        .map(|line| {
            (
                crate::sci_diff::extract_citations(Path::new(DRAFT), line),
                claim_bigrams(line),
            )
        })
        .collect();
    if old.is_empty() {
        return Vec::new();
    }
    let unchanged: BTreeSet<_> = before.lines().map(str::trim).collect();
    after
        .lines()
        .enumerate()
        .filter_map(|(index, line)| {
            let lower = line.to_lowercase();
            if !strengthened(&lower) || limited(&lower) || unchanged.contains(line.trim()) {
                return None;
            }
            let current_cites = crate::sci_diff::extract_citations(Path::new(FINAL), line);
            let current_terms = claim_bigrams(line);
            let same_claim = old.iter().any(|(previous_cites, previous_terms)| {
                if !current_cites.is_empty()
                    && !previous_cites.is_empty()
                    && current_cites.is_disjoint(previous_cites)
                {
                    return false;
                }
                let overlap = current_terms.intersection(previous_terms).count();
                overlap >= 2 && overlap * 200 >= 58 * (previous_terms.len() + current_terms.len())
            });
            same_claim.then(|| format!("{FINAL}:{}", index + 1))
        })
        .collect()
}

fn claim_bigrams(text: &str) -> BTreeSet<(char, char)> {
    let before_citation = text.split("[@").next().unwrap_or(text).to_lowercase();
    let clean = LIMITING_CN
        .iter()
        .chain(STRENGTHENING_CN)
        .chain(["under these conditions", "under the tested conditions"].iter())
        .fold(before_citation, |value, marker| value.replace(marker, ""));
    let chars: Vec<_> = words(&clean)
        .filter(|word| !LIMITING_EN.contains(word) && !STRENGTHENING_EN.contains(word))
        .flat_map(str::chars)
        .collect();
    chars.windows(2).map(|pair| (pair[0], pair[1])).collect()
}

fn valid_export(scope: &SubmissionScope, path: &str) -> bool {
    let field = match path {
        "output/endnote.docx" => Some("EN.CITE"),
        "output/zotero.docx" => Some("ZOTERO_ITEM"),
        _ => None,
    };
    let Ok(Some(path)) = scope.existing_file(path) else {
        return false;
    };
    let Ok(mut file) = File::open(&path) else {
        return false;
    };
    let source_newer = [FINAL, BIB, DECLARATIONS].iter().any(|relative| {
        let exported = file.metadata().and_then(|meta| meta.modified());
        let source = scope
            .existing_file(relative)
            .ok()
            .flatten()
            .and_then(|path| fs::metadata(path).ok()?.modified().ok());
        exported
            .ok()
            .zip(source)
            .is_some_and(|(exported, source)| source > exported)
    });
    if source_newer {
        return false;
    }
    if path.extension().is_some_and(|extension| extension == "pdf") {
        let mut signature = [0; 5];
        let mut trailer = Vec::new();
        return file.read_exact(&mut signature).is_ok()
            && &signature == b"%PDF-"
            && file.metadata().is_ok_and(|meta| {
                file.seek(SeekFrom::End(-(meta.len().min(2048) as i64)))
                    .is_ok()
            })
            && file.take(2048).read_to_end(&mut trailer).is_ok()
            && trailer.windows(5).any(|word| word == b"%%EOF");
    }
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return false;
    };
    let Ok(document) = archive.by_name("word/document.xml") else {
        return false;
    };
    let mut content = String::new();
    document
        .take(TEXT_LIMIT + 1)
        .read_to_string(&mut content)
        .is_ok()
        && content.len() as u64 <= TEXT_LIMIT
        && content.contains("w:document")
        && field.is_none_or(|field| content.contains(field))
}

fn evaluate(
    scope: &SubmissionScope,
    snapshot: SubmissionSnapshot,
) -> Result<SubmissionStatus, String> {
    let (round, previous) = scope.round_with_basis(&snapshot.revision)?;
    let (mut unchanged, mut changed_locations, retained_sections) = previous_claims(&previous, &snapshot);
    let (edited_positions, unfinished_edits) = revision_edits::check_prior_edits(&round, &snapshot);
    changed_locations.extend(edited_positions);
    changed_locations.sort();
    changed_locations.dedup();
    retain_unchanged_manuscript_lines(&previous, &snapshot.manuscript, &mut unchanged);
    let (retained_reports, retained_decisions) =
        retained_findings(previous, snapshot.manuscript_path, &unchanged);
    let valid: Vec<_> = round
        .reports
        .values()
        .filter(|report| report.readonly_verified && report.state == "completed")
        .collect();
    let same_model = valid.len() == 2 && same_model(valid[0], valid[1]);
    let completeness = match (valid.len(), same_model) {
        (2, false) => "independent",
        (2, true) => "self_check",
        (1, _) => "partial",
        _ => "missing",
    };
    let mut blockers = Vec::new();
    if completeness != "independent" {
        blockers.push(
            match completeness {
                "self_check" => "同模型复核属于自查，仍需不同模型的独立意见",
                "partial" => "只有一席当前版本意见，独立评审缺席",
                _ => "缺少同版论证与证据两席的已核验意见",
            }
            .into(),
        );
    }
    let unresolved = valid
        .iter()
        .flat_map(|report| &report.findings)
        .filter(|finding| {
            round
                .decisions
                .get(&finding.finding_id)
                .is_none_or(|decision| {
                    matches!(
                        decision.action,
                        SubmissionAction::RequestEvidence | SubmissionAction::Defer
                    ) || revision_edits::requires_edit(finding, decision)
                })
        })
        .count();
    if unresolved > 0 {
        blockers.push(format!("{unresolved} 条意见仍待裁决、补证或落实改写"));
    }
    if unfinished_edits > 0 {
        blockers.push(format!("{unfinished_edits} 条历史阻塞意见仍待定位改写或局部复核"));
    }
    if snapshot.manuscript_path != FINAL || snapshot.manuscript.trim().is_empty() {
        blockers.push("缺少定稿源文件 manuscript/review-final.md".into());
    }
    let keys = snapshot
        .texts
        .get(BIB)
        .and_then(|text| text.as_deref())
        .map(crate::candidate_checks::parse_bibtex_keys);
    let used = crate::sci_diff::extract_citations(
        Path::new(snapshot.manuscript_path),
        &snapshot.manuscript,
    );
    if keys.as_ref().is_none_or(|(keys, duplicates)| {
        keys.is_empty() || !used.is_subset(keys) || duplicates.iter().any(|key| used.contains(key))
    }) {
        blockers.push("引文库缺失、引用键重复或有无法解析的引用".into());
    }
    let covered_evidence = evidence_locations(&snapshot);
    let expected_evidence: BTreeSet<_> =
        crate::sci_diff::markdown_citation_lines(&snapshot.manuscript);
    if used.is_empty()
        || pending_marker(&snapshot.manuscript)
        || expected_evidence
            .iter()
            .any(|location| !covered_evidence.contains_key(location))
    {
        blockers.push("核心证据记录缺失，或稿件仍含待核实内容".into());
    } else if let Err(reason) =
        evidence::verify_quotes(&scope.record_dir, &snapshot, &covered_evidence)
    {
        blockers.push(reason);
    }
    let affected_locations = strengthened_locations(
        snapshot
            .texts
            .get(DRAFT)
            .and_then(|text| text.as_deref())
            .unwrap_or(""),
        &snapshot.manuscript,
    );
    let reviewed_change = |location: &str| {
        completeness == "independent"
            && valid.iter().any(|report| {
                report.seat == SubmissionSeat::Evidence
                    && report.findings.iter().any(|finding| {
                        finding.location.as_deref() == Some(location)
                            && round
                                .decisions
                                .get(&finding.finding_id)
                                .is_some_and(|decision| {
                                    matches!(decision.action, SubmissionAction::Accept)
                                        || (matches!(decision.action, SubmissionAction::Retain)
                                            && !decision.note.trim().is_empty())
                                })
                    })
            })
    };
    if affected_locations
        .iter()
        .any(|location| !reviewed_change(location))
    {
        blockers.push("润色稿强化了原有表述，请将对应主张作为观点变更复审".into());
    }
    if !scope
        .read_text(DECLARATIONS)?
        .as_deref()
        .is_some_and(declarations_complete)
    {
        blockers.push("作者声明缺失或仍有待作者填写、确认的项目".into());
    }
    let permits = scope.read_text(PERMITS)?;
    let needs_permit = [
        "reproduced from",
        "reprinted from",
        "adapted from",
        "转载原图",
        "引用原图",
    ]
    .iter()
    .any(|marker| snapshot.manuscript.to_ascii_lowercase().contains(marker))
        || !super::scan_original_figure_permits(&scope.source, Some(&scope.source)).is_empty();
    if !permits
        .as_deref()
        .is_some_and(|text| evidence::permits_complete(text, needs_permit))
    {
        blockers.push("K12 用图转载许可仍未核对".into());
    }
    for path in [
        "output/review-final.pdf",
        "output/review-final.docx",
        "output/endnote.docx",
        "output/zotero.docx",
    ] {
        if !valid_export(scope, path) {
            blockers.push(format!("导出缺失、生成失败或早于定稿材料：{path}"));
        }
    }
    let status = if blockers.is_empty() {
        "ready"
    } else {
        completeness
    };
    Ok(SubmissionStatus {
        revision: snapshot.revision,
        reports: round.reports.into_values().collect(),
        decisions: round.decisions.into_values().collect(),
        blockers,
        status,
        manuscript_path: snapshot.manuscript_path.into(),
        affected_locations,
        changed_locations,
        retained_sections,
        retained_reports,
        retained_decisions,
    })
}

#[tauri::command]
pub async fn reviewer_submission_read(input: SubmissionInput) -> Result<SubmissionStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = SubmissionScope::resolve(input)?;
        let snapshot = scope.snapshot()?;
        evaluate(&scope, snapshot)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn reviewer_submission_run(
    input: SubmissionInput,
    expected_revision: String,
    seat: SubmissionSeat,
    profile_id: String,
    model: String,
) -> Result<SubmissionStatus, String> {
    tauri::async_runtime::spawn_blocking(move || dispatch::run(input, expected_revision, seat, profile_id, model))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn reviewer_submission_mark_unreceived(
    input: SubmissionInput,
    expected_revision: String,
    seat: SubmissionSeat,
) -> Result<SubmissionStatus, String> {
    tauri::async_runtime::spawn_blocking(move || dispatch::mark_pending_seat_unreceived(input, expected_revision, seat))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn reviewer_submission_decide(
    input: SubmissionInput,
    expected_revision: String,
    finding_id: String,
    action: SubmissionAction,
    note: String,
) -> Result<SubmissionStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = SubmissionScope::resolve(input)?;
        let snapshot = scope.snapshot()?;
        if snapshot.revision != expected_revision { return Err("材料版本已变化，请刷新后重新裁决".into()); }
        let note = note.trim();
        if note.chars().count() > 5000 || (matches!(action, SubmissionAction::Modify | SubmissionAction::Retain) && note.is_empty()) {
            return Err("改写或保留原文时请填写说明（最多 5000 字）".into());
        }
        scope.update_round(&snapshot, |round| {
            if !round.reports.values().any(|r| r.readonly_verified && r.findings.iter().any(|f| f.finding_id == finding_id)) {
                return Err("找不到可裁决的当前版意见".into());
            }
            if scope.snapshot()?.revision != expected_revision { return Err("材料版本已变化，请刷新后重新裁决".into()); }
            round.decisions.insert(finding_id.clone(), SubmissionDecision {
                finding_id, action, note: redact_sensitive_text(note), at: now_iso(),
            });
            Ok(())
        })?;
        evaluate(&scope, snapshot)
    }).await.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests;
