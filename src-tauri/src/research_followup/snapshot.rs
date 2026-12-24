//! 跟进链步骤开工输入快照冻结、执行期上游变化只读比对与工作区受保护文件基线指纹（自 `research_followup.rs` 拆出，T17b / A39）。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::projects::AcceptanceLogEntry;
use crate::sessions;

use super::FollowupAuthorizedStepPlan;

const GIT_READ_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) fn redact(text: &str) -> String {
    sessions::redact_sensitive_text(text.trim())
}

fn snapshots_dir(root: &Path) -> PathBuf {
    root.join(".ccode").join("local").join("followup-snapshots")
}

pub(super) fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_git_head_readonly(root: &Path) -> Option<String> {
    let out = crate::git_exec::run_timed(root, &["rev-parse", "HEAD"], GIT_READ_TIMEOUT).ok()?;
    if out.timed_out || !out.status.is_some_and(|s| s.success()) {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!sha.is_empty()).then_some(sha)
}

pub(crate) fn count_included_records_in_json(raw: &str) -> Option<usize> {
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let arr = if let Some(a) = val.as_array() {
        Some(a)
    } else if let Some(obj) = val.as_object() {
        ["records", "items", "papers", "entries", "included"]
            .iter()
            .find_map(|k| obj.get(*k).and_then(serde_json::Value::as_array))
    } else {
        None
    }?;
    Some(
        arr.iter()
            .filter(|item| {
                item.get("decision")
                    .and_then(serde_json::Value::as_str)
                    .map(|d| matches!(d.trim().to_ascii_lowercase().as_str(), "included" | "include"))
                    .unwrap_or(false)
            })
            .count(),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FrozenInputFileDto {
    pub path: String,
    pub existed_at_freeze: bool,
    pub sha256: String,
    pub line_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub included_count: Option<usize>,
    pub snapshot_rel_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FrozenStepSnapshotManifestDto {
    pub rework_id: String,
    pub step_name: String,
    pub workspace_name: String,
    pub attempt: u32,
    pub frozen_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_acceptance_version_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_frozen_dir: Option<String>,
    /// 开工时上游各步的裁决；旧快照没有这一项
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_verdicts: Option<Vec<super::verdicts::FrozenVerdictDto>>,
    pub files: Vec<FrozenInputFileDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FollowupInputDriftItemDto {
    pub path: String,
    pub frozen_sha256: String,
    pub current_sha256: String,
    pub frozen_snapshot_rel_path: String,
    pub diff_summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FollowupUpstreamDriftDto {
    pub detected: bool,
    /// `none` | `pending_decision` | `keep_frozen`
    pub resolution: String,
    pub summary: String,
    pub changes: Vec<FollowupInputDriftItemDto>,
    /// 上游改判，每条一句
    #[serde(default)]
    pub verdict_changes: Vec<String>,
    /// 裁决没法比较时的说明
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict_note: Option<String>,
}

/// 什么时候比：进行中比文件与裁决；已验收、下一步还没开工时只比裁决（带验收时间）
#[derive(Clone, Copy)]
pub(super) enum DriftPhase<'a> {
    Idle,
    Running,
    BeforeNext(&'a str),
}

/// 当前这组变化的指纹，选「继续旧目标」时记下
#[derive(Default)]
pub(super) struct DriftFingerprints {
    pub files: Option<String>,
    pub verdicts: Option<String>,
}

pub(super) fn normalize_rel_path(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string()
}

pub(super) fn is_valid_safe_rel_path(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.contains(':')
        && rel.split('/').all(|seg| !seg.is_empty() && seg != "..")
}

pub(super) fn path_allowed_by_prefixes(rel: &str, allowed_prefixes: &[String]) -> bool {
    let norm = normalize_rel_path(rel);
    if !is_valid_safe_rel_path(&norm) {
        return false;
    }
    // 工作区内部 `.ccode/local/` 瞬态快照与审计台账不视为越权业务产物写入
    if norm.starts_with(".ccode/local/") {
        return true;
    }
    allowed_prefixes.iter().any(|prefix| {
        let p = normalize_rel_path(prefix);
        if p.ends_with('/') || prefix.trim().ends_with('/') {
            let dir_prefix = format!("{}/", p.trim_end_matches('/'));
            norm.starts_with(&dir_prefix)
        } else {
            norm == p
        }
    })
}

fn snapshot_attempt_dir(root: &Path, rework_id: &str, workspace_name: &str, attempt: u32) -> PathBuf {
    let slug = crate::paths::sanitize_fs_name(workspace_name).unwrap_or_else(|_| "step".into());
    snapshots_dir(root)
        .join(rework_id)
        .join(slug)
        .join(format!("attempt-{attempt}"))
}

pub(super) fn snapshot_files_dir(
    root: &Path,
    rework_id: &str,
    workspace_name: &str,
    attempt: u32,
) -> PathBuf {
    snapshot_attempt_dir(root, rework_id, workspace_name, attempt).join("files")
}

pub(super) fn read_snapshot_manifest_at(
    root: &Path,
    rework_id: &str,
    workspace_name: &str,
    attempt: u32,
) -> Option<FrozenStepSnapshotManifestDto> {
    if attempt == 0 {
        return None;
    }
    let path = snapshot_attempt_dir(root, rework_id, workspace_name, attempt).join("manifest.json");
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub(super) fn capture_frozen_snapshot_at(
    root: &Path,
    rework_id: &str,
    step_plan: &FollowupAuthorizedStepPlan,
    attempt: u32,
    worktree_path: Option<&Path>,
    logs: &[AcceptanceLogEntry],
) -> Result<FrozenStepSnapshotManifestDto, String> {
    let attempt_dir = snapshot_attempt_dir(root, rework_id, &step_plan.workspace_name, attempt);
    let files_dir = attempt_dir.join("files");
    fs::create_dir_all(&files_dir).map_err(|e| format!("创建输入快照目录失败：{e}"))?;

    let wt_frozen_dir = if let Some(wt) = worktree_path {
        if wt.is_dir() {
            let dir = wt.join(".ccode").join("local").join("frozen-inputs");
            fs::create_dir_all(&dir).map_err(|e| format!("创建工作区冻结输入目录失败：{e}"))?;
            Some(dir)
        } else {
            None
        }
    } else {
        None
    };

    let mut frozen_files = Vec::new();
    for rel in &step_plan.watched_input_paths {
        let norm = normalize_rel_path(rel);
        if !is_valid_safe_rel_path(&norm) {
            continue;
        }
        let src = root.join(&norm);
        let snap_rel = format!(
            ".ccode/local/followup-snapshots/{rework_id}/{}/attempt-{attempt}/files/{norm}",
            crate::paths::sanitize_fs_name(&step_plan.workspace_name)
                .unwrap_or_else(|_| "step".into())
        );
        if src.is_file() {
            let bytes = fs::read(&src).map_err(|e| format!("读取上游输入 {norm} 失败：{e}"))?;
            let sha = sha256_bytes(&bytes);
            let text_opt = std::str::from_utf8(&bytes).ok();
            let line_count = text_opt.map(|t| t.lines().count()).unwrap_or(0);
            let included_count = if norm == "papers/included.json" {
                text_opt.and_then(count_included_records_in_json)
            } else {
                None
            };

            let dst = files_dir.join(&norm);
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建快照子目录失败：{e}"))?;
            }
            fs::write(&dst, &bytes).map_err(|e| format!("写入冻结输入快照 {norm} 失败：{e}"))?;

            if let Some(wt_dir) = &wt_frozen_dir {
                let wt_dst = wt_dir.join(&norm);
                if let Some(parent) = wt_dst.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("创建工作区冻结子目录失败：{e}"))?;
                }
                fs::write(&wt_dst, &bytes)
                    .map_err(|e| format!("写入工作区冻结输入 {norm} 失败：{e}"))?;
            }

            frozen_files.push(FrozenInputFileDto {
                path: norm,
                existed_at_freeze: true,
                sha256: sha,
                line_count,
                included_count,
                snapshot_rel_path: snap_rel,
            });
        } else {
            frozen_files.push(FrozenInputFileDto {
                path: norm,
                existed_at_freeze: false,
                sha256: String::new(),
                line_count: 0,
                included_count: None,
                snapshot_rel_path: snap_rel,
            });
        }
    }

    let latest_acceptance_version_id = logs
        .iter()
        .rev()
        .find(|e| e.kind == crate::review_contract::KIND_PIPELINE_MERGE && !e.version_id.is_empty())
        .map(|e| redact(&e.version_id));

    let manifest = FrozenStepSnapshotManifestDto {
        rework_id: rework_id.to_string(),
        step_name: step_plan.step_name.clone(),
        workspace_name: step_plan.workspace_name.clone(),
        attempt,
        frozen_at: sessions::now_iso(),
        git_head: read_git_head_readonly(root),
        latest_acceptance_version_id,
        worktree_frozen_dir: wt_frozen_dir
            .as_ref()
            .map(|p| redact(&crate::paths::strip_verbatim(p.clone()).to_string_lossy())),
        upstream_verdicts: super::verdicts::capture(root, &step_plan.step_name),
        files: frozen_files,
    };

    let manifest_json = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&attempt_dir.join("manifest.json"), &manifest_json)?;
    if let Some(wt_dir) = &wt_frozen_dir {
        crate::profiles::atomic_write(&wt_dir.join("manifest.json"), &manifest_json)?;
    }
    Ok(manifest)
}

pub(super) fn compute_upstream_drift(
    root: &Path,
    step_plan: &FollowupAuthorizedStepPlan,
    manifest: Option<&FrozenStepSnapshotManifestDto>,
    phase: DriftPhase,
) -> (FollowupUpstreamDriftDto, DriftFingerprints) {
    let mut dto = FollowupUpstreamDriftDto {
        detected: false,
        resolution: "none".into(),
        summary: String::new(),
        changes: Vec::new(),
        verdict_changes: Vec::new(),
        verdict_note: None,
    };
    let accepted_at = match phase {
        DriftPhase::Idle => return (dto, DriftFingerprints::default()),
        DriftPhase::Running => None,
        DriftPhase::BeforeNext(at) => Some(at),
    };
    let Some(manifest) = manifest else {
        return (dto, DriftFingerprints::default());
    };
    let verdicts = super::verdicts::compare(root, &step_plan.step_name, manifest, accepted_at);
    let watched: &[FrozenInputFileDto] =
        if accepted_at.is_none() { &manifest.files } else { &[] };

    let mut changes = Vec::new();
    let mut fp_parts = Vec::new();
    for f in watched {
        let live_path = root.join(&f.path);
        let live_bytes = fs::read(&live_path).ok();
        let live_exists = live_bytes.is_some();
        let live_sha = live_bytes.as_deref().map(sha256_bytes).unwrap_or_default();

        if live_exists == f.existed_at_freeze && live_sha == f.sha256 {
            continue;
        }
        fp_parts.push(format!("{}:{live_sha}", f.path));

        let diff_summary = match (f.existed_at_freeze, live_bytes.as_deref()) {
            (false, Some(bytes)) => {
                let text_opt = std::str::from_utf8(bytes).ok();
                if f.path == "papers/included.json" {
                    let cnt = text_opt.and_then(count_included_records_in_json).unwrap_or(0);
                    format!("{}：开工时不存在 → 执行期间新增（当前纳入 {} 篇）", f.path, cnt)
                } else {
                    let lines = text_opt.map(|t| t.lines().count()).unwrap_or(0);
                    format!("{}：开工时不存在 → 执行期间新增（{} 行）", f.path, lines)
                }
            }
            (true, None) => format!("{}：原冻结快照存在 → 当前上游已被移除或改名", f.path),
            (true, Some(bytes)) => {
                let text_opt = std::str::from_utf8(bytes).ok();
                if f.path == "papers/included.json" {
                    let old_cnt = f.included_count.unwrap_or(0);
                    let new_cnt = text_opt.and_then(count_included_records_in_json).unwrap_or(0);
                    format!(
                        "{}：原冻结快照纳入 {} 篇 → 当前上游纳入 {} 篇（内容指纹已变更）",
                        f.path, old_cnt, new_cnt
                    )
                } else {
                    let new_lines = text_opt.map(|t| t.lines().count()).unwrap_or(0);
                    format!(
                        "{}：原冻结快照 {} 行 → 当前上游 {} 行（文件已更新）",
                        f.path, f.line_count, new_lines
                    )
                }
            }
            (false, None) => continue,
        };

        changes.push(FollowupInputDriftItemDto {
            path: f.path.clone(),
            frozen_sha256: f.sha256.clone(),
            current_sha256: live_sha,
            frozen_snapshot_rel_path: f.snapshot_rel_path.clone(),
            diff_summary: redact(&diff_summary),
        });
    }

    let now = DriftFingerprints {
        files: (!fp_parts.is_empty()).then(|| sha256_bytes(fp_parts.join("|").as_bytes())),
        verdicts: verdicts.fingerprint,
    };
    dto.verdict_note = verdicts.note;
    if now.files.is_none() && now.verdicts.is_none() {
        return (dto, now);
    }

    let files_pending = now.files.is_some() && now.files != step_plan.keep_frozen_fingerprint;
    let verdicts_pending =
        now.verdicts.is_some() && now.verdicts != step_plan.keep_verdict_fingerprint;
    let summary = if files_pending || verdicts_pending {
        let mut what = Vec::new();
        if files_pending {
            what.push(format!("执行期间上游输入已更新（{} 项变化）", changes.len()));
        }
        if verdicts_pending {
            what.push(format!("上游裁决有变化（{} 项）", verdicts.changes.len()));
        }
        let kept_note = if files_pending {
            "原输入快照已完整保留且未替换当前任务文件"
        } else {
            "任务没有停，稿件也没有改"
        };
        format!("{}。{kept_note}，请选择「继续旧目标」或「按新版重开」", what.join("，"))
    } else {
        let mut what = Vec::new();
        if now.files.is_some() {
            what.push(format!("执行期间上游输入有 {} 处更新", changes.len()));
        }
        if now.verdicts.is_some() {
            what.push(format!("上游裁决有 {} 项变化", verdicts.changes.len()));
        }
        format!(
            "{}；已按你的选择保留原冻结快照（第 {} 次尝试）继续旧目标，未替换正在执行的输入",
            what.join("，"),
            manifest.attempt
        )
    };

    dto.detected = true;
    dto.resolution =
        if files_pending || verdicts_pending { "pending_decision" } else { "keep_frozen" }.into();
    dto.summary = redact(&summary);
    dto.changes = changes;
    dto.verdict_changes = verdicts.changes;
    (dto, now)
}

pub(super) fn snapshot_worktree_protected_hashes(
    wt: &Path,
) -> std::collections::BTreeMap<String, String> {
    let mut map = std::collections::BTreeMap::new();
    let outline = wt.join("outline.md");
    if let Ok(bytes) = fs::read(&outline) {
        map.insert("outline.md".into(), sha256_bytes(&bytes));
    }
    let ms_dir = wt.join("manuscript");
    if let Ok(entries) = fs::read_dir(&ms_dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_file() {
                if let (Some(name), Ok(bytes)) =
                    (p.file_name().and_then(|s| s.to_str()), fs::read(&p))
                {
                    map.insert(format!("manuscript/{name}"), sha256_bytes(&bytes));
                }
            }
        }
    }
    map
}

/// 检查报告在某一刻的状态：文件不存在时两项都为空
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckReportBaseline {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<i64>,
}

/// 检查类步骤唯一的产出文件；其他步骤走正式审阅，没有这份报告
fn check_report_rel(scope_mode: &str) -> Option<&'static str> {
    match scope_mode {
        "outline_check_only" => Some("outline-check.md"),
        "draft_citation_check_only" => Some("manuscript/citation-check.md"),
        _ => None,
    }
}

fn modified_ms(path: &Path) -> Option<i64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    let since = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    i64::try_from(since.as_millis()).ok()
}

pub(super) fn capture_check_report_baseline(
    wt: &Path,
    scope_mode: &str,
) -> Option<CheckReportBaseline> {
    if !wt.is_dir() {
        return None;
    }
    let path = wt.join(check_report_rel(scope_mode)?);
    Some(CheckReportBaseline {
        sha256: fs::read(&path).ok().map(|b| sha256_bytes(&b)),
        modified_ms: modified_ms(&path),
    })
}

/// 检查报告能不能支撑结案：存在、非空，且是本次开工之后写的。返回不能结案的原因
pub(super) fn check_report_problem(wt: &Path, step: &FollowupAuthorizedStepPlan) -> Option<String> {
    let rel = check_report_rel(&step.scope_mode)?;
    let path = wt.join(rel);
    let Ok(bytes) = fs::read(&path) else {
        return Some(format!("还没有找到检查报告 {rel}，不能结案。没有发现问题也要写成报告"));
    };
    if String::from_utf8_lossy(&bytes).trim_matches(['\u{feff}', ' ', '\t', '\r', '\n']).is_empty() {
        return Some(format!("检查报告 {rel} 是空的，不能结案。没有发现问题也要写明"));
    }
    let now_ms = modified_ms(&path);
    let fresh = match &step.report_baseline {
        Some(base) => {
            base.sha256.as_deref() != Some(sha256_bytes(&bytes).as_str())
                || now_ms > base.modified_ms
        }
        // 升级前开工的步骤没有报告基线，只能看是不是开工之后写的
        None => step
            .started_at
            .as_deref()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .is_some_and(|at| now_ms.is_some_and(|ms| ms >= at.timestamp_millis())),
    };
    (!fresh).then(|| {
        format!("检查报告 {rel} 还是上一轮留下的，本次开工后没有重新生成，不能结案")
    })
}
