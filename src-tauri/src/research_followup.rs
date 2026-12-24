//! 科研补料按选定范围跟进链、逐项授权校验与输入快照冻结（T17b / R4，验收 A39）。
//!
//! 核心约束：
//! - 复用 `step_loop` 的补料单（`.ccode/rework/<id>.json`）与补料链（`.ccode/rework/chain/<id>.json`），不另建任务引擎；
//! - 授权按用户在 T17a 影响卡上勾选的范围逐项生效：未勾选的步骤不进链、不得启动或写入；
//!   只批准「补读」与「检查大纲」时严禁改写 `manuscript/` 正文或全文、严禁任何外发操作，「检查大纲」仅允许产出检查结果（`outline-check.md`）；
//! - 链上每一项开工时冻结当时消费的上游输入版本与字节快照（`.ccode/local/followup-snapshots/<reworkId>/<step>/attempt-<n>/`
//!   及工作区 `.ccode/local/frozen-inputs/`）；执行期间项目根上游再次更新时，原输入快照完整保留，
//!   只读给出差异与变更提示，由用户显式选择「继续旧目标」或「按新版重开」，绝不悄悄替换正在执行的输入；
//! - 不自动合并或保存候选，前一项经用户正式审阅验收后才解锁下一项已确认范围；
//! - 所有出站摘要与路径说明统一经 `sessions::redact_sensitive_text` 脱敏。

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::projects::{AcceptanceLogEntry, StepDto};
use crate::research_impact::AffectedPassageDto;
use crate::sessions;
use crate::step_loop::{
    claim_chain_at, list_reworks_at, release_chain_at, stop_chain_at, ReworkDto,
};

mod local_revision;
mod planner;
mod snapshot;
mod verdicts;

pub(crate) use planner::create_followup_chain_at;
pub(crate) use snapshot::count_included_records_in_json;
pub use snapshot::{FollowupUpstreamDriftDto, FrozenStepSnapshotManifestDto};
use snapshot::{
    capture_check_report_baseline, capture_frozen_snapshot_at, check_report_problem,
    compute_upstream_drift, normalize_rel_path, path_allowed_by_prefixes,
    read_snapshot_manifest_at, redact, snapshot_worktree_protected_hashes, CheckReportBaseline,
    DriftPhase,
};

fn canonical_project_root(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("项目路径不能为空".into());
    }
    let root = crate::paths::canonicalize_plain(Path::new(&sessions::expand_tilde(trimmed)))
        .map_err(|e| format!("项目路径无效：{e}"))?;
    if !root.join(".ccode").join("project.toml").is_file() {
        return Err(format!("不是有效的 Mesa 项目目录：{}", root.display()));
    }
    Ok(root)
}

pub(super) fn chains_dir(root: &Path) -> PathBuf {
    root.join(".ccode").join("local").join("followup-chains")
}

fn valid_chain_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && id
            .chars()
            .all(|c| !matches!(c, '/' | '\\' | '.' | ':') && !c.is_control())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FollowupAuthorizedStepPlan {
    pub step_name: String,
    pub workspace_name: String,
    /// `notes_incremental` | `outline_check_only` | `draft_citation_check_only` | `draft_local_revision`
    pub scope_mode: String,
    pub approved_option_ids: Vec<String>,
    pub approved_labels: Vec<String>,
    pub allowed_write_prefixes: Vec<String>,
    pub watched_input_paths: Vec<String>,
    pub allow_full_manuscript_rewrite: bool,
    pub allow_outbound: bool,
    #[serde(default)]
    pub added_record_keys: Vec<String>,
    #[serde(default)]
    pub completed_record_keys: Vec<String>,
    #[serde(default)]
    pub removed_record_keys: Vec<String>,
    #[serde(default)]
    pub current_attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_start_saved_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_frozen_fingerprint: Option<String>,
    /// 选过「继续旧目标」的那一组上游改判，同一组不重复提示
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_verdict_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_completed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_file_hashes: Option<std::collections::BTreeMap<String, String>>,
    /// 检查类步骤开工（或按新版重开）时检查报告的指纹与修改时间，结案时据此认出上一轮残留
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) report_baseline: Option<CheckReportBaseline>,
    /// 「只改受影响段落」批准改的段落，建链时定下
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub revision_passages: Vec<AffectedPassageDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct FollowupChainPlan {
    rework_id: String,
    source_step_name: String,
    source_workspace_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_version_id: Option<String>,
    anchor_saved_at: String,
    selected_option_ids: Vec<String>,
    created_at: String,
    steps: Vec<FollowupAuthorizedStepPlan>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FollowupStepStatusDto {
    pub step_name: String,
    pub workspace_name: String,
    pub scope_mode: String,
    pub approved_option_ids: Vec<String>,
    pub approved_labels: Vec<String>,
    pub allowed_write_prefixes: Vec<String>,
    pub allow_full_manuscript_rewrite: bool,
    pub allow_outbound: bool,
    pub added_record_keys: Vec<String>,
    pub completed_record_keys: Vec<String>,
    pub removed_record_keys: Vec<String>,
    /// `waiting_prev` | `ready` | `running` | `done` | `stopped`
    pub status: String,
    pub current_attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_snapshot: Option<FrozenStepSnapshotManifestDto>,
    pub upstream_drift: FollowupUpstreamDriftDto,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub revision_passages: Vec<AffectedPassageDto>,
    /// 进行中改到选定段落之外的地方，每条一句
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scope_violations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FollowupChainStatusDto {
    pub rework_id: String,
    pub rework: ReworkDto,
    pub source_step_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_version_id: Option<String>,
    pub anchor_saved_at: String,
    pub selected_option_ids: Vec<String>,
    /// `active` | `done` | `stopped`
    pub chain_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_ready_step: Option<String>,
    pub auto_save_candidates: bool,
    pub step_saved_at: std::collections::BTreeMap<String, String>,
    pub steps: Vec<FollowupStepStatusDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FollowupScopeValidationDto {
    pub allowed: bool,
    pub reason: String,
    pub rejected_paths: Vec<String>,
}

fn plan_path(root: &Path, rework_id: &str) -> PathBuf {
    chains_dir(root).join(format!("{rework_id}.json"))
}

fn read_plan_at(root: &Path, rework_id: &str) -> Result<FollowupChainPlan, String> {
    if !valid_chain_id(rework_id) {
        return Err("无效的跟进链标识".into());
    }
    let raw = fs::read_to_string(plan_path(root, rework_id))
        .map_err(|_| format!("未找到跟进链记录：{rework_id}"))?;
    serde_json::from_str::<FollowupChainPlan>(&raw)
        .map_err(|e| format!("解析跟进链记录失败：{e}"))
}

pub(super) fn write_plan_at(root: &Path, plan: &FollowupChainPlan) -> Result<(), String> {
    let dir = chains_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建跟进链目录失败：{e}"))?;
    let text = serde_json::to_string_pretty(plan).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&plan_path(root, &plan.rework_id), &text)
}

pub(super) fn list_plans_at(root: &Path) -> Vec<FollowupChainPlan> {
    let Ok(entries) = fs::read_dir(chains_dir(root)) else {
        return Vec::new();
    };
    let mut plans: Vec<FollowupChainPlan> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|e| fs::read_to_string(e.path()).ok())
        .filter_map(|raw| serde_json::from_str::<FollowupChainPlan>(&raw).ok())
        .collect();
    plans.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    plans
}

/// 每一步最近一次保存进项目的时间。合入记录带工作区编号时只认这一步自己的工作区
/// （含跟进步骤绑定的工作区）；没有编号的旧记录才按产物路径匹配。
pub(super) fn collect_step_saved_map(
    root: &Path,
    steps: &[StepDto],
    logs: &[AcceptanceLogEntry],
    chain_steps: &[FollowupAuthorizedStepPlan],
) -> std::collections::BTreeMap<String, String> {
    let workspaces: std::collections::HashMap<String, crate::workspaces::WorkspaceDto> =
        crate::workspaces::db()
            .ok()
            .and_then(|conn| crate::workspaces::workspaces_of_repo(&conn, root).ok())
            .unwrap_or_default()
            .into_iter()
            .map(|w| (w.id.clone(), w))
            .collect();

    // 链上步骤建链后若在流程里改了名，也按链上的旧名记一份
    let mut targets: Vec<(&str, &str, &[String])> = steps
        .iter()
        .map(|st| (st.name.as_str(), st.workspace_name.as_str(), st.expected_artifacts.as_slice()))
        .collect();
    for cs in chain_steps {
        if !steps.iter().any(|st| st.name == cs.step_name) {
            targets.push((&cs.step_name, &cs.workspace_name, &[]));
        }
    }

    let mut out = std::collections::BTreeMap::new();
    for entry in logs {
        if entry.kind != crate::review_contract::KIND_PIPELINE_MERGE {
            continue;
        }
        let goal_ws = entry.goal_name.split(" / ").next().unwrap_or("").trim();
        let scene_id = entry.scene_ref.as_deref().map(str::trim).filter(|id| !id.is_empty());
        let scene_ws = scene_id.and_then(|id| workspaces.get(id));
        for (step_name, workspace_name, artifacts) in &targets {
            let is_step_ws = |ws: &str| {
                !ws.is_empty() && (ws == *workspace_name || ws == *step_name)
            };
            let own_ws = is_step_ws(goal_ws) || scene_ws.is_some_and(|w| is_step_ws(&w.name));
            let matched = own_ws
                || match scene_id {
                    Some(_) => scene_ws.is_some_and(|w| {
                        chain_steps.iter().any(|cs| {
                            (cs.step_name == *step_name || is_step_ws(&cs.workspace_name))
                                && cs.bound_worktree_path.as_deref().is_some_and(|bound| {
                                    crate::paths::same_path(bound, &w.worktree_path)
                                })
                        })
                    }),
                    None => artifacts.iter().any(|art| {
                        let norm_art = normalize_rel_path(art);
                        !norm_art.is_empty()
                            && entry.paths.iter().any(|p| normalize_rel_path(p) == norm_art)
                    }),
                };
            if matched
                && out
                    .get(*step_name)
                    .is_none_or(|prev: &String| entry.decided_at > *prev)
            {
                out.insert(step_name.to_string(), entry.decided_at.clone());
            }
        }
    }
    out
}

fn step_accepted_timestamp(
    step_plan: &FollowupAuthorizedStepPlan,
    step_saved_map: &std::collections::BTreeMap<String, String>,
) -> Option<String> {
    let started_at = step_plan.started_at.as_deref()?;
    let merge_saved = step_saved_map
        .get(&step_plan.step_name)
        .filter(|ts| {
            let newer_than_pre = match step_plan.pre_start_saved_at.as_deref() {
                Some(pre) => ts.as_str() > pre,
                None => true,
            };
            newer_than_pre && ts.as_str() >= started_at
        })
        .cloned();
    let check_saved = step_plan
        .check_completed_at
        .as_ref()
        .filter(|ts| ts.as_str() >= started_at)
        .cloned();
    match (merge_saved, check_saved) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

pub(super) fn assemble_chain_status(
    root: &Path,
    plan: &FollowupChainPlan,
    rework: ReworkDto,
) -> FollowupChainStatusDto {
    let cfg = crate::projects::read_config_at(root).config;
    let logs = crate::projects::read_acceptance_log_at(root);
    let mut step_saved_map = collect_step_saved_map(root, &cfg.steps, &logs, &plan.steps);
    if !step_saved_map.contains_key(&plan.source_step_name) {
        step_saved_map.insert(plan.source_step_name.clone(), plan.anchor_saved_at.clone());
    }
    for st in &plan.steps {
        if let Some(ts) = &st.check_completed_at {
            let replace = step_saved_map
                .get(&st.step_name)
                .is_none_or(|prev| ts > prev);
            if replace {
                step_saved_map.insert(st.step_name.clone(), ts.clone());
            }
        }
    }

    let stopped = rework.chain_state.stopped;
    let mut prev_accepted = true;
    let mut next_ready_step: Option<String> = None;
    let mut step_dtos = Vec::with_capacity(plan.steps.len());

    for (idx, st) in plan.steps.iter().enumerate() {
        let accepted_at = step_accepted_timestamp(st, &step_saved_map);
        let chain_started = rework
            .chain_state
            .started
            .iter()
            .any(|s| s.step == st.step_name);
        let is_started = st.started_at.is_some() || chain_started;

        let status = if accepted_at.is_some() {
            "done"
        } else if stopped && !is_started {
            "stopped"
        } else if is_started {
            "running"
        } else if prev_accepted {
            if next_ready_step.is_none() {
                next_ready_step = Some(st.step_name.clone());
            }
            "ready"
        } else {
            "waiting_prev"
        };

        let manifest = read_snapshot_manifest_at(
            root,
            &plan.rework_id,
            &st.workspace_name,
            st.current_attempt,
        );
        let next_waiting = !stopped
            && plan.steps.get(idx + 1).is_some_and(|next| {
                next.started_at.is_none()
                    && !rework.chain_state.started.iter().any(|s| s.step == next.step_name)
            });
        let phase = match accepted_at.as_deref() {
            _ if status == "running" => DriftPhase::Running,
            Some(at) if next_waiting => DriftPhase::BeforeNext(at),
            _ => DriftPhase::Idle,
        };
        let drift = compute_upstream_drift(root, st, manifest.as_ref(), phase).0;

        step_dtos.push(FollowupStepStatusDto {
            step_name: st.step_name.clone(),
            workspace_name: st.workspace_name.clone(),
            scope_mode: st.scope_mode.clone(),
            approved_option_ids: st.approved_option_ids.clone(),
            approved_labels: st.approved_labels.clone(),
            allowed_write_prefixes: st.allowed_write_prefixes.clone(),
            allow_full_manuscript_rewrite: st.allow_full_manuscript_rewrite,
            allow_outbound: st.allow_outbound,
            added_record_keys: st.added_record_keys.clone(),
            completed_record_keys: st.completed_record_keys.clone(),
            removed_record_keys: st.removed_record_keys.clone(),
            status: status.into(),
            current_attempt: st.current_attempt,
            started_at: st.started_at.clone(),
            accepted_at: accepted_at.clone(),
            bound_worktree_path: st.bound_worktree_path.clone(),
            frozen_snapshot: manifest,
            upstream_drift: drift,
            revision_passages: st.revision_passages.clone(),
            scope_violations: if status == "running" {
                local_revision::scope_violations(root, &plan.rework_id, st)
            } else {
                Vec::new()
            },
        });

        prev_accepted = accepted_at.is_some();
    }

    let all_done = !step_dtos.is_empty() && step_dtos.iter().all(|s| s.status == "done");
    let chain_status = if all_done {
        "done"
    } else if stopped {
        "stopped"
    } else {
        "active"
    };

    FollowupChainStatusDto {
        rework_id: plan.rework_id.clone(),
        rework,
        source_step_name: plan.source_step_name.clone(),
        source_version_id: plan.source_version_id.clone(),
        anchor_saved_at: plan.anchor_saved_at.clone(),
        selected_option_ids: plan.selected_option_ids.clone(),
        chain_status: chain_status.into(),
        next_ready_step,
        auto_save_candidates: false,
        step_saved_at: step_saved_map,
        steps: step_dtos,
    }
}

pub(crate) fn read_followup_status_at(
    root: &Path,
    rework_id: Option<&str>,
) -> Result<Option<FollowupChainStatusDto>, String> {
    let reworks = list_reworks_at(root);
    if let Some(id) = rework_id.map(str::trim).filter(|s| !s.is_empty()) {
        let plan = read_plan_at(root, id)?;
        let rw = reworks
            .into_iter()
            .find(|r| r.id == id)
            .ok_or_else(|| format!("未找到关联补料单：{id}"))?;
        return Ok(Some(assemble_chain_status(root, &plan, rw)));
    }
    for plan in list_plans_at(root) {
        if let Some(rw) = reworks.iter().find(|r| r.id == plan.rework_id).cloned() {
            return Ok(Some(assemble_chain_status(root, &plan, rw)));
        }
    }
    Ok(None)
}

pub(crate) fn validate_followup_action_at(
    root: &Path,
    rework_id: &str,
    step_name: &str,
    action_kind: &str,
    candidate_paths: &[String],
) -> Result<FollowupScopeValidationDto, String> {
    let plan = read_plan_at(root, rework_id)?;
    let kind = action_kind.trim().to_ascii_lowercase();

    if matches!(
        kind.as_str(),
        "outbound" | "share" | "guest_share" | "external_send" | "submit" | "publish"
    ) {
        return Ok(FollowupScopeValidationDto {
            allowed: false,
            reason: "越权拒绝：补料跟进链未授权任何外发、对外分享或投稿操作".into(),
            rejected_paths: candidate_paths.to_vec(),
        });
    }

    if matches!(kind.as_str(), "full_rewrite" | "rewrite_manuscript") {
        return Ok(FollowupScopeValidationDto {
            allowed: false,
            reason: "越权拒绝：补料跟进链严禁未经单独批准的正文或全文改写".into(),
            rejected_paths: candidate_paths.to_vec(),
        });
    }

    let Some(step_plan) = plan
        .steps
        .iter()
        .find(|s| s.step_name == step_name || s.workspace_name == step_name)
    else {
        let approved_list: Vec<&str> = plan.steps.iter().map(|s| s.step_name.as_str()).collect();
        return Ok(FollowupScopeValidationDto {
            allowed: false,
            reason: format!(
                "越权拒绝：步骤「{}」不在用户已批准的跟进范围内（仅批准：{}）",
                redact(step_name),
                approved_list.join("、")
            ),
            rejected_paths: candidate_paths.to_vec(),
        });
    };

    let rejected: Vec<String> = candidate_paths
        .iter()
        .filter(|p| !path_allowed_by_prefixes(p, &step_plan.allowed_write_prefixes))
        .cloned()
        .collect();

    if !rejected.is_empty() {
        let scope_desc = match step_plan.scope_mode.as_str() {
            "outline_check_only" => "「检查大纲」仅授权产出检查结果（outline-check.md），不得改写大纲正文或初稿全文",
            "draft_citation_check_only" => "「检查初稿引用」仅授权产出引用检查报告（manuscript/citation-check.md），不得改写初稿正文",
            local_revision::SCOPE => "「只改受影响段落」仅授权改写清单列出的段落所在稿件，不得改写其他文件",
            _ => "超出本项已批准的可写产物范围，不得跨步骤改写大纲或初稿正文",
        };
        return Ok(FollowupScopeValidationDto {
            allowed: false,
            reason: format!(
                "越权拒绝：{}（拒绝路径：{}）",
                scope_desc,
                redact(&rejected.join("、"))
            ),
            rejected_paths: rejected,
        });
    }

    Ok(FollowupScopeValidationDto {
        allowed: true,
        reason: "在已批准的跟进项授权范围内".into(),
        rejected_paths: Vec::new(),
    })
}

pub(crate) fn start_followup_step_at(
    root: &Path,
    rework_id: &str,
    step_name: &str,
    worktree_path: Option<&str>,
) -> Result<FollowupChainStatusDto, String> {
    let dir = chains_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建跟进链目录失败：{e}"))?;
    let _lock = crate::storage::lock_at(&dir.join(".lock"))?;

    let mut plan = read_plan_at(root, rework_id)?;
    let reworks = list_reworks_at(root);
    let rw = reworks
        .iter()
        .find(|r| r.id == rework_id)
        .ok_or_else(|| format!("未找到关联补料单：{rework_id}"))?;
    if rw.chain_state.stopped {
        return Err("该跟进链已停止，不能继续启动后续步骤".into());
    }

    let Some(step_idx) = plan
        .steps
        .iter()
        .position(|s| s.step_name == step_name || s.workspace_name == step_name)
    else {
        let approved: Vec<&str> = plan.steps.iter().map(|s| s.step_name.as_str()).collect();
        return Err(format!(
            "越权拒绝：步骤「{}」未获用户批准（当前跟进链仅批准：{}）",
            redact(step_name),
            approved.join("、")
        ));
    };

    let cfg = crate::projects::read_config_at(root).config;
    let logs = crate::projects::read_acceptance_log_at(root);
    let step_saved_map = collect_step_saved_map(root, &cfg.steps, &logs, &plan.steps);

    if step_idx > 0 {
        let prev = &plan.steps[step_idx - 1];
        let Some(prev_accepted_at) = step_accepted_timestamp(prev, &step_saved_map) else {
            return Err(format!(
                "前一项「{}」尚未完成审阅与验收保存，不能提前启动「{}」",
                prev.step_name, plan.steps[step_idx].step_name
            ));
        };
        let prev_manifest =
            read_snapshot_manifest_at(root, rework_id, &prev.workspace_name, prev.current_attempt);
        let phase = DriftPhase::BeforeNext(&prev_accepted_at);
        let (drift, _) = compute_upstream_drift(root, prev, prev_manifest.as_ref(), phase);
        if plan.steps[step_idx].started_at.is_none() && drift.resolution == "pending_decision" {
            return Err(verdict_decision_needed(&prev.step_name, &drift));
        }
    }

    let wt_buf = worktree_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| PathBuf::from(sessions::expand_tilde(raw)));
    if let Some(wt) = &wt_buf {
        if crate::paths::same_path(&wt.to_string_lossy(), &root.to_string_lossy()) {
            return Err("正式跟进任务必须在隔离工作区运行，不得直接在项目根目录可写启动".into());
        }
    }

    let fresh = plan.steps[step_idx].started_at.is_none();
    if let Some(problem) =
        local_revision::start_problem(root, &plan.steps[step_idx], wt_buf.as_deref(), fresh)
    {
        return Err(problem);
    }

    let target_step_name = plan.steps[step_idx].step_name.clone();
    let already_claimed = rw
        .chain_state
        .started
        .iter()
        .any(|s| s.step == target_step_name);
    let newly_claimed = if already_claimed {
        false
    } else {
        claim_chain_at(root, rework_id, &target_step_name)?
    };

    let next_attempt = plan.steps[step_idx].current_attempt.max(1);
    let snapshot_res = capture_frozen_snapshot_at(
        root,
        rework_id,
        &plan.steps[step_idx],
        next_attempt,
        wt_buf.as_deref(),
        &logs,
    );
    if let Err(err) = snapshot_res {
        if newly_claimed {
            let _ = release_chain_at(root, rework_id, &target_step_name);
        }
        return Err(err);
    }

    let baseline_hashes = wt_buf
        .as_deref()
        .filter(|p| p.is_dir())
        .map(snapshot_worktree_protected_hashes);

    {
        let step_mut = &mut plan.steps[step_idx];
        // 同一次尝试重复点开工时保留最初的报告基线，否则已写好的报告会被当成旧报告
        let same_worktree = wt_buf.as_deref().is_none_or(|wt| {
            step_mut
                .bound_worktree_path
                .as_deref()
                .is_some_and(|bound| crate::paths::same_path(bound, &wt.to_string_lossy()))
        });
        if step_mut.report_baseline.is_none() || !same_worktree {
            step_mut.report_baseline = wt_buf
                .as_deref()
                .and_then(|wt| capture_check_report_baseline(wt, &step_mut.scope_mode));
        }
        step_mut.current_attempt = next_attempt;
        if step_mut.started_at.is_none() {
            step_mut.pre_start_saved_at = step_saved_map.get(&step_mut.step_name).cloned();
            step_mut.started_at = Some(sessions::now_iso());
        }
        if let Some(wt) = &wt_buf {
            step_mut.bound_worktree_path = Some(
                crate::paths::strip_verbatim(wt.clone())
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        if baseline_hashes.is_some() {
            step_mut.baseline_file_hashes = baseline_hashes;
        }
        step_mut.keep_frozen_fingerprint = None;
        step_mut.keep_verdict_fingerprint = None;
    }
    write_plan_at(root, &plan)?;

    let updated_rw = list_reworks_at(root)
        .into_iter()
        .find(|r| r.id == rework_id)
        .ok_or_else(|| format!("未找到补料单：{rework_id}"))?;
    Ok(assemble_chain_status(root, &plan, updated_rw))
}

pub(crate) fn resolve_followup_drift_at(
    root: &Path,
    rework_id: &str,
    step_name: &str,
    decision: &str,
    worktree_path: Option<&str>,
) -> Result<FollowupChainStatusDto, String> {
    let dir = chains_dir(root);
    let _lock = crate::storage::lock_at(&dir.join(".lock"))?;

    let mut plan = read_plan_at(root, rework_id)?;
    let Some(step_idx) = plan
        .steps
        .iter()
        .position(|s| s.step_name == step_name || s.workspace_name == step_name)
    else {
        return Err(format!("步骤「{}」不在当前跟进链中", redact(step_name)));
    };
    if plan.steps[step_idx].current_attempt == 0 {
        return Err("该步骤尚未冻结输入开工".into());
    }

    let manifest = read_snapshot_manifest_at(
        root,
        rework_id,
        &plan.steps[step_idx].workspace_name,
        plan.steps[step_idx].current_attempt,
    );
    let saved_map = collect_step_saved_map(
        root,
        &crate::projects::read_config_at(root).config.steps,
        &crate::projects::read_acceptance_log_at(root),
        &plan.steps,
    );
    let accepted_at = step_accepted_timestamp(&plan.steps[step_idx], &saved_map);
    let phase = accepted_at.as_deref().map_or(DriftPhase::Running, DriftPhase::BeforeNext);
    let (drift, kept) =
        compute_upstream_drift(root, &plan.steps[step_idx], manifest.as_ref(), phase);

    match decision.trim() {
        "keep_frozen" => {
            if !drift.detected {
                return Err("当前未检测到上游输入变化，无需确认".into());
            }
            plan.steps[step_idx].keep_frozen_fingerprint = kept.files;
            plan.steps[step_idx].keep_verdict_fingerprint = kept.verdicts;
            write_plan_at(root, &plan)?;
        }
        "restart_with_latest" => {
            let new_attempt = plan.steps[step_idx].current_attempt + 1;
            let effective_wt = worktree_path
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|raw| PathBuf::from(sessions::expand_tilde(raw)))
                .or_else(|| {
                    plan.steps[step_idx]
                        .bound_worktree_path
                        .as_deref()
                        .map(PathBuf::from)
                });
            if let Some(problem) = local_revision::start_problem(
                root,
                &plan.steps[step_idx],
                effective_wt.as_deref(),
                false,
            ) {
                return Err(problem);
            }
            let logs = crate::projects::read_acceptance_log_at(root);
            // 原 attempt-N 快照原封不动保留在 followup-snapshots/.../attempt-N/ 中，新建 attempt-(N+1)
            capture_frozen_snapshot_at(
                root,
                rework_id,
                &plan.steps[step_idx],
                new_attempt,
                effective_wt.as_deref(),
                &logs,
            )?;
            let cfg = crate::projects::read_config_at(root).config;
            let step_saved_map = collect_step_saved_map(root, &cfg.steps, &logs, &plan.steps);
            let step_mut = &mut plan.steps[step_idx];
            step_mut.current_attempt = new_attempt;
            step_mut.pre_start_saved_at = step_saved_map.get(&step_mut.step_name).cloned();
            step_mut.started_at = Some(sessions::now_iso());
            step_mut.keep_frozen_fingerprint = None;
            step_mut.keep_verdict_fingerprint = None;
            step_mut.check_completed_at = None;
            if let Some(wt) = &effective_wt {
                step_mut.bound_worktree_path = Some(
                    crate::paths::strip_verbatim(wt.clone())
                        .to_string_lossy()
                        .into_owned(),
                );
                if wt.is_dir() {
                    step_mut.baseline_file_hashes = Some(snapshot_worktree_protected_hashes(wt));
                    step_mut.report_baseline =
                        capture_check_report_baseline(wt, &step_mut.scope_mode);
                }
            }
            write_plan_at(root, &plan)?;
        }
        other => {
            return Err(format!(
                "不支持的上游变化处理选项：{other}（仅支持 keep_frozen 或 restart_with_latest）"
            ));
        }
    }

    let rw = list_reworks_at(root)
        .into_iter()
        .find(|r| r.id == rework_id)
        .ok_or_else(|| format!("未找到补料单：{rework_id}"))?;
    Ok(assemble_chain_status(root, &plan, rw))
}

fn verdict_decision_needed(step_name: &str, drift: &FollowupUpstreamDriftDto) -> String {
    format!(
        "「{step_name}」开工后上游裁决有变化：{}。请先选择「继续旧目标」或「按新版重开」",
        drift.verdict_changes.join("；")
    )
}

pub(crate) fn complete_check_only_step_at(
    root: &Path,
    rework_id: &str,
    step_name: &str,
    worktree_path: Option<&str>,
) -> Result<FollowupChainStatusDto, String> {
    let dir = chains_dir(root);
    let _lock = crate::storage::lock_at(&dir.join(".lock"))?;

    let mut plan = read_plan_at(root, rework_id)?;
    let Some(step_idx) = plan
        .steps
        .iter()
        .position(|s| s.step_name == step_name || s.workspace_name == step_name)
    else {
        return Err(format!("步骤「{}」不在当前跟进链中", redact(step_name)));
    };

    let scope_mode = plan.steps[step_idx].scope_mode.clone();
    if scope_mode != "outline_check_only" && scope_mode != "draft_citation_check_only" {
        return Err("该步骤需经正式审阅合并验收，不能按纯检查项直接结案".into());
    }
    if plan.steps[step_idx].started_at.is_none() {
        return Err("该检查步骤尚未开工，不能直接标记验收完成".into());
    }

    let effective_wt = worktree_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| PathBuf::from(sessions::expand_tilde(raw)))
        .or_else(|| {
            plan.steps[step_idx]
                .bound_worktree_path
                .as_deref()
                .map(PathBuf::from)
        });

    let wt = effective_wt
        .filter(|p| fs::read_dir(p).is_ok())
        .filter(|p| !crate::paths::same_path(&p.to_string_lossy(), &root.to_string_lossy()))
        .ok_or("这一步的工作区找不到或打不开，无法核对检查报告与越界改动，不能结案。请恢复工作区，或按新版重开")?;

    let now_hashes = snapshot_worktree_protected_hashes(&wt);
    let base_hashes = plan.steps[step_idx]
        .baseline_file_hashes
        .clone()
        .unwrap_or_else(|| snapshot_worktree_protected_hashes(root));
    let all_keys: BTreeSet<&String> = base_hashes.keys().chain(now_hashes.keys()).collect();
    let violated: Vec<String> = all_keys
        .into_iter()
        .filter(|k| {
            base_hashes.get(*k) != now_hashes.get(*k)
                && !path_allowed_by_prefixes(k, &plan.steps[step_idx].allowed_write_prefixes)
        })
        .cloned()
        .collect();
    if !violated.is_empty() {
        return Err(format!(
            "越权拒绝：检查模式禁止改写正文或大纲原稿，检测到未授权文件变动：{}",
            redact(&violated.join("、"))
        ));
    }
    if let Some(problem) = check_report_problem(&wt, &plan.steps[step_idx]) {
        return Err(problem);
    }
    let step = &plan.steps[step_idx];
    let manifest =
        read_snapshot_manifest_at(root, rework_id, &step.workspace_name, step.current_attempt);
    let (drift, now) = compute_upstream_drift(root, step, manifest.as_ref(), DriftPhase::Running);
    if now.verdicts.is_some() && now.verdicts != step.keep_verdict_fingerprint {
        return Err(verdict_decision_needed(&step.step_name, &drift));
    }

    plan.steps[step_idx].check_completed_at = Some(sessions::now_iso());
    write_plan_at(root, &plan)?;

    let rw = list_reworks_at(root)
        .into_iter()
        .find(|r| r.id == rework_id)
        .ok_or_else(|| format!("未找到补料单：{rework_id}"))?;
    Ok(assemble_chain_status(root, &plan, rw))
}

pub(crate) fn stop_followup_chain_at(
    root: &Path,
    rework_id: &str,
) -> Result<FollowupChainStatusDto, String> {
    let plan = read_plan_at(root, rework_id)?;
    stop_chain_at(root, rework_id)?;
    let rw = list_reworks_at(root)
        .into_iter()
        .find(|r| r.id == rework_id)
        .ok_or_else(|| format!("未找到补料单：{rework_id}"))?;
    Ok(assemble_chain_status(root, &plan, rw))
}

#[tauri::command]
pub async fn research_followup_create_chain(
    project_root: String,
    selected_option_ids: Vec<String>,
    source_version_id: Option<String>,
) -> Result<FollowupChainStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_project_root(&project_root)?;
        create_followup_chain_at(&root, selected_option_ids, source_version_id)
    })
    .await
    .map_err(|e| format!("建立补料跟进链失败：{e}"))?
}

#[tauri::command]
pub async fn research_followup_status(
    project_root: String,
    rework_id: Option<String>,
) -> Result<Option<FollowupChainStatusDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_project_root(&project_root)?;
        read_followup_status_at(&root, rework_id.as_deref())
    })
    .await
    .map_err(|e| format!("读取补料跟进链状态失败：{e}"))?
}

#[tauri::command]
pub async fn research_followup_start_step(
    project_root: String,
    rework_id: String,
    step_name: String,
    worktree_path: Option<String>,
) -> Result<FollowupChainStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_project_root(&project_root)?;
        start_followup_step_at(&root, &rework_id, &step_name, worktree_path.as_deref())
    })
    .await
    .map_err(|e| format!("启动跟进步骤并冻结输入失败：{e}"))?
}

#[tauri::command]
pub async fn research_followup_resolve_drift(
    project_root: String,
    rework_id: String,
    step_name: String,
    decision: String,
    worktree_path: Option<String>,
) -> Result<FollowupChainStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_project_root(&project_root)?;
        resolve_followup_drift_at(
            &root,
            &rework_id,
            &step_name,
            &decision,
            worktree_path.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("处理执行期上游变化失败：{e}"))?
}

#[tauri::command]
pub async fn research_followup_validate_action(
    project_root: String,
    rework_id: String,
    step_name: String,
    action_kind: String,
    candidate_paths: Vec<String>,
) -> Result<FollowupScopeValidationDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_project_root(&project_root)?;
        validate_followup_action_at(&root, &rework_id, &step_name, &action_kind, &candidate_paths)
    })
    .await
    .map_err(|e| format!("校验跟进链授权失败：{e}"))?
}

#[tauri::command]
pub async fn research_followup_complete_check_step(
    project_root: String,
    rework_id: String,
    step_name: String,
    worktree_path: Option<String>,
) -> Result<FollowupChainStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_project_root(&project_root)?;
        complete_check_only_step_at(&root, &rework_id, &step_name, worktree_path.as_deref())
    })
    .await
    .map_err(|e| format!("确认检查结果失败：{e}"))?
}

#[tauri::command]
pub async fn research_followup_stop_chain(
    project_root: String,
    rework_id: String,
) -> Result<FollowupChainStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_project_root(&project_root)?;
        stop_followup_chain_at(&root, &rework_id)
    })
    .await
    .map_err(|e| format!("停止跟进链失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempFollowupProj {
        base: PathBuf,
        root: PathBuf,
        notes_wt: PathBuf,
        outline_wt: PathBuf,
    }

    impl TempFollowupProj {
        fn new(tag: &str) -> Self {
            let base = std::env::temp_dir().join(format!(
                "mesa-research-followup-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            let root = base.join("repo");
            let notes_wt = base.join("wt-notes");
            let outline_wt = base.join("wt-outline");
            fs::create_dir_all(root.join(".ccode")).unwrap();
            fs::create_dir_all(root.join("papers")).unwrap();
            fs::create_dir_all(root.join("notes")).unwrap();
            fs::create_dir_all(root.join("manuscript")).unwrap();
            fs::create_dir_all(notes_wt.join("notes")).unwrap();
            fs::create_dir_all(outline_wt.join("manuscript")).unwrap();

            fs::write(
                root.join(".ccode/project.toml"),
                concat!(
                    "work_mode = \"research\"\n",
                    "[[steps]]\nname = \"文献检索与筛选\"\nworkspace_name = \"lit-search\"\nskills = [\"lit-search\"]\nexpected_artifacts = [\"papers/included.json\"]\n",
                    "[[steps]]\nname = \"文献精读与笔记\"\nworkspace_name = \"lit-notes\"\nskills = [\"lit-notes\"]\ninputs = [\"papers/included.json\"]\nexpected_artifacts = [\"notes/index.json\", \"references.bib\"]\n",
                    "[[steps]]\nname = \"综述大纲\"\nworkspace_name = \"outline\"\nskills = [\"review-framework\"]\ninputs = [\"notes/\", \"references.bib\"]\nexpected_artifacts = [\"outline.md\"]\n",
                    "[[steps]]\nname = \"综述初稿\"\nworkspace_name = \"draft\"\nskills = [\"review-writing\"]\ninputs = [\"outline.md\", \"references.bib\"]\nexpected_artifacts = [\"manuscript/draft.md\"]\n",
                ),
            )
            .unwrap();

            let bin = crate::agents::resolve_binary("git").expect("测试需安装 git");
            let run_git = |args: &[&str]| -> String {
                let out = std::process::Command::new(&bin)
                    .arg("-C")
                    .arg(&root)
                    .args([
                        "-c",
                        "user.name=MesaTest",
                        "-c",
                        "user.email=test@mesa.local",
                        "-c",
                        "commit.gpgsign=false",
                    ])
                    .args(args)
                    .output()
                    .unwrap();
                assert!(
                    out.status.success(),
                    "git {:?} failed: {}",
                    args,
                    String::from_utf8_lossy(&out.stderr)
                );
                String::from_utf8_lossy(&out.stdout).trim().to_string()
            };

            run_git(&["init", "-q", "-b", "main"]);
            let l1 = serde_json::to_string_pretty(&serde_json::json!([
                { "id": "p-1", "title": "Keep 1", "doi": "10.1000/p-1", "bibKey": "Keep1", "decision": "included", "pdf": "papers/p-1.pdf" },
                { "id": "p-2", "title": "Abs 2", "doi": "10.1000/p-2", "bibKey": "Abs2", "decision": "included" }
            ]))
            .unwrap();
            fs::write(root.join("papers/included.json"), format!("{l1}\n")).unwrap();
            fs::write(
                root.join("notes/index.json"),
                r#"[{"id":"p-1","bibKey":"Keep1","fulltextStatus":"fulltext","notePath":"notes/001.md"},{"id":"p-2","bibKey":"Abs2","fulltextStatus":"abstract-only","notePath":"notes/002.md"}]"#,
            )
            .unwrap();
            fs::write(root.join("references.bib"), "@article{Keep1,\n  doi={10.1000/p-1}\n}\n").unwrap();
            fs::write(root.join("outline.md"), "# Outline\n\n## 3.1\n- [@Keep1]\n").unwrap();
            fs::write(root.join("manuscript/draft.md"), "# Draft\n\nBody [@Keep1].\n").unwrap();
            fs::write(outline_wt.join("outline.md"), "# Outline\n\n## 3.1\n- [@Keep1]\n").unwrap();
            fs::write(
                outline_wt.join("manuscript/draft.md"),
                "# Draft\n\nBody [@Keep1].\n",
            )
            .unwrap();
            run_git(&["add", "."]);
            run_git(&["commit", "-qm", "L1"]);
            let sha_l1 = run_git(&["rev-parse", "HEAD"]);

            // L2：给 p-2 补齐全文，另补入 p-3
            fs::write(root.join("papers/p-2.pdf"), "%PDF-1.4\n%%EOF\n").unwrap();
            let l2 = serde_json::to_string_pretty(&serde_json::json!([
                { "id": "p-1", "title": "Keep 1", "doi": "10.1000/p-1", "bibKey": "Keep1", "decision": "included", "pdf": "papers/p-1.pdf" },
                { "id": "p-2", "title": "Abs 2", "doi": "10.1000/p-2", "bibKey": "Abs2", "decision": "included", "pdf": "papers/p-2.pdf" },
                { "id": "p-3", "title": "New 3", "doi": "10.1000/p-3", "bibKey": "New3", "decision": "included", "pdf": "papers/p-3.pdf" }
            ]))
            .unwrap();
            fs::write(root.join("papers/included.json"), format!("{l2}\n")).unwrap();
            run_git(&["add", "papers/included.json"]);
            run_git(&["commit", "-qm", "L2"]);
            let sha_l2 = run_git(&["rev-parse", "HEAD"]);

            let e1 = AcceptanceLogEntry {
                kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
                goal_name: "lit-search / ccode/lit-search".into(),
                decided_at: "2026-12-15T10:00:00Z".into(),
                version_id: sha_l1,
                paths: vec!["papers/included.json".into()],
                ..Default::default()
            };
            let e2 = AcceptanceLogEntry {
                kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
                goal_name: "lit-search / ccode/lit-search".into(),
                decided_at: "2026-12-16T10:00:00Z".into(),
                version_id: sha_l2,
                paths: vec!["papers/included.json".into()],
                ..Default::default()
            };
            fs::write(
                root.join(".ccode/acceptance-log.jsonl"),
                format!(
                    "{}\n{}\n",
                    serde_json::to_string(&e1).unwrap(),
                    serde_json::to_string(&e2).unwrap()
                ),
            )
            .unwrap();

            Self {
                base,
                root,
                notes_wt,
                outline_wt,
            }
        }
    }

    impl Drop for TempFollowupProj {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    #[test]
    fn creates_chain_only_for_checked_options_is_idempotent_and_enforces_scope_rejection() {
        let proj = TempFollowupProj::new("scope-auth");
        // 仅批准「补读（reread_completed）」与「检查大纲（check_outline）」，不勾新增与初稿
        let c1 = create_followup_chain_at(
            &proj.root,
            vec!["reread_completed".into(), "check_outline".into()],
            None,
        )
        .unwrap();
        let c2 = create_followup_chain_at(
            &proj.root,
            vec!["check_outline".into(), "reread_completed".into()],
            None,
        )
        .unwrap();
        assert_eq!(c1.rework_id, c2.rework_id, "同版本同勾选范围应幂等复用同一条跟进链");
        assert_eq!(
            c1.rework.draft.chain,
            vec!["文献精读与笔记".to_string(), "综述大纲".to_string()],
            "未勾选的综述初稿严禁进入跟进链"
        );
        assert!(!c1.auto_save_candidates);
        assert_eq!(c1.steps[0].added_record_keys, Vec::<String>::new());
        assert_eq!(c1.steps[0].completed_record_keys, vec!["p-2".to_string()]);
        assert_eq!(c1.steps[1].scope_mode, "outline_check_only");

        // 1) 未批准步骤（综述初稿）启动与写入一律越权拒绝
        let err_unapproved = start_followup_step_at(
            &proj.root,
            &c1.rework_id,
            "综述初稿",
            Some(&proj.outline_wt.to_string_lossy()),
        )
        .unwrap_err();
        assert!(err_unapproved.contains("越权拒绝"));

        let val_draft = validate_followup_action_at(
            &proj.root,
            &c1.rework_id,
            "综述初稿",
            "write",
            &["manuscript/draft.md".into()],
        )
        .unwrap();
        assert!(!val_draft.allowed);
        assert!(val_draft.reason.contains("越权拒绝"));

        // 2) 外发与全文改写一律越权拒绝
        let val_outbound = validate_followup_action_at(
            &proj.root,
            &c1.rework_id,
            "文献精读与笔记",
            "outbound",
            &[],
        )
        .unwrap();
        assert!(!val_outbound.allowed);
        assert!(val_outbound.reason.contains("外发"));

        let val_rewrite = validate_followup_action_at(
            &proj.root,
            &c1.rework_id,
            "综述大纲",
            "full_rewrite",
            &["manuscript/draft.md".into()],
        )
        .unwrap();
        assert!(!val_rewrite.allowed);

        // 3) 大纲检查只允许产出检查结果（outline-check.md），改写 outline.md 或 manuscript/draft.md 一律拒绝
        let val_outline_check_ok = validate_followup_action_at(
            &proj.root,
            &c1.rework_id,
            "综述大纲",
            "write",
            &["outline-check.md".into()],
        )
        .unwrap();
        assert!(val_outline_check_ok.allowed);

        let val_outline_body_edit = validate_followup_action_at(
            &proj.root,
            &c1.rework_id,
            "综述大纲",
            "write",
            &["outline.md".into(), "manuscript/draft.md".into()],
        )
        .unwrap();
        assert!(!val_outline_body_edit.allowed);
        assert_eq!(
            val_outline_body_edit.rejected_paths,
            vec!["outline.md".to_string(), "manuscript/draft.md".to_string()]
        );
    }

    #[test]
    fn freezes_snapshot_preserves_original_on_upstream_update_and_gates_next_step_on_acceptance() {
        let proj = TempFollowupProj::new("freeze-and-gate");
        let chain = create_followup_chain_at(
            &proj.root,
            vec!["reread_completed".into(), "check_outline".into()],
            None,
        )
        .unwrap();
        assert_eq!(chain.steps[0].status, "ready");
        assert_eq!(chain.steps[1].status, "waiting_prev");

        // 前一项验收前试图跳步启动第 2 项（综述大纲）必须被拒
        let premature_err = start_followup_step_at(
            &proj.root,
            &chain.rework_id,
            "综述大纲",
            Some(&proj.outline_wt.to_string_lossy()),
        )
        .unwrap_err();
        assert!(premature_err.contains("尚未完成审阅与验收"));

        // 启动第 1 项（文献精读与笔记）：冻结当时上游 papers/included.json（3 篇）
        let started = start_followup_step_at(
            &proj.root,
            &chain.rework_id,
            "文献精读与笔记",
            Some(&proj.notes_wt.to_string_lossy()),
        )
        .unwrap();
        assert_eq!(started.steps[0].status, "running");
        assert_eq!(started.steps[0].current_attempt, 1);
        let snap1 = started.steps[0].frozen_snapshot.as_ref().unwrap();
        let inc_file1 = snap1
            .files
            .iter()
            .find(|f| f.path == "papers/included.json")
            .unwrap();
        assert_eq!(inc_file1.included_count, Some(3));
        let frozen_vault_file = proj.root.join(&inc_file1.snapshot_rel_path);
        let frozen_wt_file = proj
            .notes_wt
            .join(".ccode/local/frozen-inputs/papers/included.json");
        let frozen_bytes_before = fs::read(&frozen_vault_file).unwrap();
        assert_eq!(frozen_bytes_before, fs::read(&frozen_wt_file).unwrap());

        // 执行期间上游 papers/included.json 再次新增第 4 篇 p-4
        let l3 = serde_json::to_string_pretty(&serde_json::json!([
            { "id": "p-1", "title": "Keep 1", "decision": "included" },
            { "id": "p-2", "title": "Abs 2", "decision": "included", "pdf": "papers/p-2.pdf" },
            { "id": "p-3", "title": "New 3", "decision": "included", "pdf": "papers/p-3.pdf" },
            { "id": "p-4", "title": "MidRun 4", "decision": "included", "pdf": "papers/p-4.pdf" }
        ]))
        .unwrap();
        fs::write(proj.root.join("papers/included.json"), format!("{l3}\n")).unwrap();

        // 只读查询：原冻结快照一字未变，且返回明确差异提示（3 篇 → 4 篇）
        let drifted = read_followup_status_at(&proj.root, Some(&chain.rework_id))
            .unwrap()
            .unwrap();
        assert_eq!(fs::read(&frozen_vault_file).unwrap(), frozen_bytes_before);
        assert_eq!(fs::read(&frozen_wt_file).unwrap(), frozen_bytes_before);
        assert!(drifted.steps[0].upstream_drift.detected);
        assert_eq!(drifted.steps[0].upstream_drift.resolution, "pending_decision");
        assert!(drifted.steps[0].upstream_drift.changes[0]
            .diff_summary
            .contains("3 篇 → 当前上游纳入 4 篇"));

        // 用户先选「继续旧目标（keep_frozen）」：原快照保持 attempt-1 不变
        let kept = resolve_followup_drift_at(
            &proj.root,
            &chain.rework_id,
            "文献精读与笔记",
            "keep_frozen",
            None,
        )
        .unwrap();
        assert_eq!(kept.steps[0].current_attempt, 1);
        assert_eq!(kept.steps[0].upstream_drift.resolution, "keep_frozen");
        assert_eq!(fs::read(&frozen_vault_file).unwrap(), frozen_bytes_before);

        // 用户随后也可选择「按新版重开（restart_with_latest）」：attempt-1 历史原样保留，生成 attempt-2（4 篇）
        let restarted = resolve_followup_drift_at(
            &proj.root,
            &chain.rework_id,
            "文献精读与笔记",
            "restart_with_latest",
            Some(&proj.notes_wt.to_string_lossy()),
        )
        .unwrap();
        assert_eq!(restarted.steps[0].current_attempt, 2);
        assert!(!restarted.steps[0].upstream_drift.detected);
        assert_eq!(
            fs::read(&frozen_vault_file).unwrap(),
            frozen_bytes_before,
            "attempt-1 原快照历史不得被覆盖"
        );
        let snap2 = restarted.steps[0].frozen_snapshot.as_ref().unwrap();
        assert_eq!(
            snap2
                .files
                .iter()
                .find(|f| f.path == "papers/included.json")
                .unwrap()
                .included_count,
            Some(4)
        );

        // 模拟第 1 项正式审阅采纳（写入验收账本 decided_at > started_at）→ 第 2 项「综述大纲」才变为 ready
        let accept_notes = AcceptanceLogEntry {
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            goal_name: "lit-notes / ccode/lit-notes".into(),
            decided_at: "2099-01-01T00:00:00Z".into(),
            version_id: "3333333333333333333333333333333333333333".into(),
            paths: vec!["notes/index.json".into()],
            ..Default::default()
        };
        let mut log_raw = fs::read_to_string(proj.root.join(".ccode/acceptance-log.jsonl")).unwrap();
        log_raw.push_str(&serde_json::to_string(&accept_notes).unwrap());
        log_raw.push('\n');
        fs::write(proj.root.join(".ccode/acceptance-log.jsonl"), log_raw).unwrap();

        let after_notes_accept = read_followup_status_at(&proj.root, Some(&chain.rework_id))
            .unwrap()
            .unwrap();
        assert_eq!(after_notes_accept.steps[0].status, "done");
        assert_eq!(after_notes_accept.steps[1].status, "ready");
        assert_eq!(
            after_notes_accept.next_ready_step.as_deref(),
            Some("综述大纲")
        );

        // 启动第 2 项（大纲检查）：若工作区里违规篡改了 manuscript/draft.md，确认检查结案必须被拒
        start_followup_step_at(
            &proj.root,
            &chain.rework_id,
            "综述大纲",
            Some(&proj.outline_wt.to_string_lossy()),
        )
        .unwrap();
        fs::write(
            proj.outline_wt.join("manuscript/draft.md"),
            "# Tampered full manuscript\n",
        )
        .unwrap();
        let rogue_err = complete_check_only_step_at(
            &proj.root,
            &chain.rework_id,
            "综述大纲",
            Some(&proj.outline_wt.to_string_lossy()),
        )
        .unwrap_err();
        assert!(rogue_err.contains("越权拒绝"));

        // 恢复原稿并仅写出检查结果报告 outline-check.md → 审阅确认通过，整条链变为 done，项目根初稿一字未改
        fs::write(
            proj.outline_wt.join("manuscript/draft.md"),
            "# Draft\n\nBody [@Keep1].\n",
        )
        .unwrap();
        fs::write(
            proj.outline_wt.join("outline-check.md"),
            "# 大纲检查结果\n- 3.1 节引用有效\n",
        )
        .unwrap();
        let completed = complete_check_only_step_at(
            &proj.root,
            &chain.rework_id,
            "综述大纲",
            Some(&proj.outline_wt.to_string_lossy()),
        )
        .unwrap();
        assert_eq!(completed.chain_status, "done");
        assert_eq!(completed.steps[1].status, "done");
        assert_eq!(
            fs::read_to_string(proj.root.join("manuscript/draft.md")).unwrap(),
            "# Draft\n\nBody [@Keep1].\n"
        );
    }

    /// 只勾选检查类跟进项并开工，返回 (链标识, 步骤名)
    fn start_check_step(proj: &TempFollowupProj, option: &str, wt: &Path) -> (String, String) {
        let chain = create_followup_chain_at(&proj.root, vec![option.into()], None).unwrap();
        let step = chain.steps[0].step_name.clone();
        start_followup_step_at(&proj.root, &chain.rework_id, &step, Some(&wt.to_string_lossy()))
            .unwrap();
        (chain.rework_id, step)
    }

    fn push_mtime_forward(path: &Path) {
        let file = fs::OpenOptions::new().write(true).open(path).unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        file.set_modified(later).unwrap();
    }

    #[test]
    fn check_step_needs_a_fresh_nonempty_report_before_it_can_close() {
        for (option, report) in [
            ("check_outline", "outline-check.md"),
            ("check_draft_citations", "manuscript/citation-check.md"),
        ] {
            let proj = TempFollowupProj::new("check-report");
            let wt = proj.outline_wt.clone();
            let report_path = wt.join(report);
            // 上一轮留在工作区里的旧报告
            fs::write(&report_path, "# 上一轮检查\n- 未发现问题\n").unwrap();
            let (rework_id, step) = start_check_step(&proj, option, &wt);
            let close = || {
                complete_check_only_step_at(&proj.root, &rework_id, &step, Some(&wt.to_string_lossy()))
            };

            let stale = close().unwrap_err();
            assert!(stale.contains(report) && stale.contains("上一轮"), "{stale}");

            fs::remove_file(&report_path).unwrap();
            let missing = close().unwrap_err();
            assert!(missing.contains("没有找到"), "{missing}");

            fs::write(&report_path, " \n\t\n").unwrap();
            let empty = close().unwrap_err();
            assert!(empty.contains("空"), "{empty}");
            let status = read_followup_status_at(&proj.root, Some(&rework_id)).unwrap().unwrap();
            assert_eq!(status.steps[0].status, "running", "被拒后仍停在进行中");

            // 内容与上轮一字不差，但确实重新生成过：可以结案
            fs::write(&report_path, "# 上一轮检查\n- 未发现问题\n").unwrap();
            push_mtime_forward(&report_path);
            assert_eq!(close().unwrap().steps[0].status, "done");
        }
    }

    #[test]
    fn check_step_cannot_close_when_its_workspace_is_missing() {
        let proj = TempFollowupProj::new("check-no-ws");
        let wt = proj.outline_wt.clone();
        let (rework_id, step) = start_check_step(&proj, "check_outline", &wt);
        fs::write(wt.join("outline-check.md"), "# 检查\n- 未发现问题\n").unwrap();
        fs::rename(&wt, proj.base.join("moved-away")).unwrap();
        let gone = complete_check_only_step_at(&proj.root, &rework_id, &step, None).unwrap_err();
        assert!(gone.contains("工作区") && gone.contains("不能结案"), "{gone}");
        // 项目根不是这一步的工作区，不能拿根目录里的旧报告顶替
        fs::write(proj.root.join("outline-check.md"), "# 检查\n").unwrap();
        let root_as_ws = complete_check_only_step_at(
            &proj.root,
            &rework_id,
            &step,
            Some(&proj.root.to_string_lossy()),
        )
        .unwrap_err();
        assert!(root_as_ws.contains("不能结案"), "{root_as_ws}");
    }

    #[test]
    fn restart_requires_a_report_from_the_new_attempt() {
        let proj = TempFollowupProj::new("check-restart");
        let wt = proj.outline_wt.clone();
        let (rework_id, step) = start_check_step(&proj, "check_outline", &wt);
        fs::write(wt.join("outline-check.md"), "# 第 1 次检查\n- 未发现问题\n").unwrap();
        // 重复点开工不能把已经写好的报告当成开工前就有的
        start_followup_step_at(&proj.root, &rework_id, &step, Some(&wt.to_string_lossy())).unwrap();
        fs::write(proj.root.join("references.bib"), "@article{Keep1,\n  doi={10.1000/p-1}\n}\n\n").unwrap();
        resolve_followup_drift_at(
            &proj.root,
            &rework_id,
            &step,
            "restart_with_latest",
            Some(&wt.to_string_lossy()),
        )
        .unwrap();
        let old = complete_check_only_step_at(&proj.root, &rework_id, &step, None).unwrap_err();
        assert!(old.contains("上一轮"), "{old}");
        fs::write(wt.join("outline-check.md"), "# 第 2 次检查\n- 未发现问题\n").unwrap();
        let done = complete_check_only_step_at(&proj.root, &rework_id, &step, None).unwrap();
        assert_eq!(done.steps[0].status, "done");
    }

    fn ws_row(root: &Path, id: &str, name: &str, wt: &Path) {
        let conn = crate::workspaces::db().unwrap();
        crate::workspaces::workspaces_of_repo(&conn, root).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO workspaces(id, repo_path, name, branch, worktree_path, base_branch, port_base, status, created_at)
             VALUES(?1, ?2, ?3, ?3, ?4, 'main', 0, 'active', '2026-12-16T00:00:00Z')",
            rusqlite::params![id, root.to_string_lossy(), name, wt.to_string_lossy()],
        )
        .unwrap();
    }

    fn append_merge(root: &Path, scene_ref: Option<&str>, goal_name: &str, paths: &[&str], at: &str) {
        let entry = AcceptanceLogEntry {
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            goal_name: goal_name.into(),
            decided_at: at.into(),
            version_id: "4444444444444444444444444444444444444444".into(),
            paths: paths.iter().map(|p| p.to_string()).collect(),
            scene_ref: scene_ref.map(str::to_string),
            ..Default::default()
        };
        let log = root.join(".ccode/acceptance-log.jsonl");
        let mut raw = fs::read_to_string(&log).unwrap();
        raw.push_str(&serde_json::to_string(&entry).unwrap());
        raw.push('\n');
        fs::write(log, raw).unwrap();
    }

    fn step_statuses(root: &Path, rework_id: &str) -> Vec<String> {
        let chain = read_followup_status_at(root, Some(rework_id)).unwrap().unwrap();
        chain.steps.into_iter().map(|s| s.status).collect()
    }

    /// 建「补读 + 检查大纲」链并在精读工作区开工第 1 项
    fn start_notes_chain(proj: &TempFollowupProj) -> String {
        ws_row(&proj.root, "ws-notes", "lit-notes", &proj.notes_wt);
        ws_row(&proj.root, "ws-other", "coding-side", &proj.base.join("wt-other"));
        ws_row(&proj.root, "ws-draft", "draft", &proj.base.join("wt-draft"));
        let chain = create_followup_chain_at(
            &proj.root,
            vec!["reread_completed".into(), "check_outline".into()],
            None,
        )
        .unwrap();
        start_followup_step_at(
            &proj.root,
            &chain.rework_id,
            "文献精读与笔记",
            Some(&proj.notes_wt.to_string_lossy()),
        )
        .unwrap();
        chain.rework_id
    }

    #[test]
    fn merge_from_another_workspace_does_not_unlock_this_step() {
        let cfg = std::env::temp_dir().join(format!("mesa-followup-cfg-{}", uuid::Uuid::new_v4()));
        let _guard = crate::storage::redirect_config_root(&cfg);
        let proj = TempFollowupProj::new("scene-ref");
        let rework_id = start_notes_chain(&proj);

        // 无关工作区、别的步骤、已经查不到的工作区：同路径文件都不算本步保存
        let notes = &["notes/index.json", "references.bib"][..];
        append_merge(&proj.root, Some("ws-other"), "coding-side / x", notes, "2099-01-01T00:00:00Z");
        append_merge(&proj.root, Some("ws-draft"), "draft / x", notes, "2099-01-01T00:00:01Z");
        append_merge(&proj.root, Some("ws-gone"), "scratch / x", notes, "2099-01-01T00:00:02Z");
        assert_eq!(step_statuses(&proj.root, &rework_id), ["running", "waiting_prev"]);
        let early = start_followup_step_at(
            &proj.root,
            &rework_id,
            "综述大纲",
            Some(&proj.outline_wt.to_string_lossy()),
        )
        .unwrap_err();
        assert!(early.contains("尚未完成审阅与验收"), "{early}");

        // 本步工作区合入：产物文件改了名也照常解锁
        append_merge(&proj.root, Some("ws-notes"), "lit-notes / x", &["notes/index-v2.json"], "2099-01-01T00:00:03Z");
        assert_eq!(step_statuses(&proj.root, &rework_id), ["done", "ready"]);
        let _ = fs::remove_dir_all(cfg);
    }

    #[test]
    fn renamed_or_restarted_own_workspace_still_unlocks_and_legacy_logs_fall_back_to_paths() {
        let cfg = std::env::temp_dir().join(format!("mesa-followup-cfg-{}", uuid::Uuid::new_v4()));
        let _guard = crate::storage::redirect_config_root(&cfg);

        // 工作区改名：编号不变，靠跟进步骤绑定的工作区认出来
        let proj = TempFollowupProj::new("ws-renamed");
        let rework_id = start_notes_chain(&proj);
        ws_row(&proj.root, "ws-notes", "精读-改名", &proj.notes_wt);
        append_merge(&proj.root, Some("ws-notes"), "精读-改名 / x", &["notes/index.json"], "2099-01-01T00:00:00Z");
        assert_eq!(step_statuses(&proj.root, &rework_id), ["done", "ready"]);

        // 步骤改名：链上还是旧步骤名
        let proj = TempFollowupProj::new("step-renamed");
        let rework_id = start_notes_chain(&proj);
        let toml = proj.root.join(".ccode/project.toml");
        let text = fs::read_to_string(&toml).unwrap().replace("文献精读与笔记", "精读");
        fs::write(&toml, text).unwrap();
        append_merge(&proj.root, Some("ws-notes"), "lit-notes / x", &["notes/index.json"], "2099-01-01T00:00:00Z");
        assert_eq!(step_statuses(&proj.root, &rework_id), ["done", "ready"]);

        // 按新版重开之后再合入
        let proj = TempFollowupProj::new("restarted");
        let rework_id = start_notes_chain(&proj);
        resolve_followup_drift_at(
            &proj.root,
            &rework_id,
            "文献精读与笔记",
            "restart_with_latest",
            Some(&proj.notes_wt.to_string_lossy()),
        )
        .unwrap();
        append_merge(&proj.root, Some("ws-notes"), "lit-notes / x", &["notes/index.json"], "2099-01-01T00:00:00Z");
        assert_eq!(step_statuses(&proj.root, &rework_id), ["done", "ready"]);

        // 没有工作区编号的旧记录：退回按产物路径认
        let proj = TempFollowupProj::new("legacy-log");
        let rework_id = start_notes_chain(&proj);
        append_merge(&proj.root, None, "旧记录", &["notes/index.json"], "2099-01-01T00:00:00Z");
        assert_eq!(step_statuses(&proj.root, &rework_id), ["done", "ready"]);
        let _ = fs::remove_dir_all(cfg);
    }

    /// 写检索步的裁决；evidence = 当时登记的清单内容（None = 没登记证据文件）
    fn write_verdicts(root: &Path, rows: &[(&str, &str, &str, Option<&str>)]) {
        let rows: Vec<_> = rows
            .iter()
            .map(|(verdict, scope, at, evidence)| {
                let files: Vec<_> = evidence
                    .iter()
                    .map(|t| serde_json::json!({
                        "path":"papers/included.json",
                        "revision": snapshot::sha256_bytes(t.as_bytes()),
                    }))
                    .collect();
                serde_json::json!({"verdict":verdict,"stepName":"文献检索与筛选","workspaceId":"w",
                    "files":files,"conclusionScope":scope,"openBlockers":[],"runId":null,"createdAt":at})
            })
            .collect();
        fs::write(root.join(".ccode/research-acceptance.json"), serde_json::to_vec(&rows).unwrap()).unwrap();
    }

    fn drift_of(root: &Path, rework_id: &str, idx: usize) -> FollowupUpstreamDriftDto {
        read_followup_status_at(root, Some(rework_id)).unwrap().unwrap().steps[idx].upstream_drift.clone()
    }

    #[test]
    fn upstream_verdict_change_prompts_review_even_when_files_are_unchanged() {
        let cfg = std::env::temp_dir().join(format!("mesa-followup-cfg-{}", uuid::Uuid::new_v4()));
        let _guard = crate::storage::redirect_config_root(&cfg);
        let proj = TempFollowupProj::new("verdict");
        let root = &proj.root;
        let formal = fs::read_to_string(root.join("papers/included.json")).unwrap();
        let formal = Some(formal.as_str());
        let accepted = ("accept", "可用于精读", "2026-12-16T11:00:00Z", formal);
        write_verdicts(root, &[accepted]);
        let id = start_notes_chain(&proj);
        assert!(!drift_of(root, &id, 0).detected);

        // 只退回新一轮候选，正式版没变：不提示
        let head = crate::git_exec::run_output(root, &["rev-parse", "HEAD"]).unwrap();
        crate::main_chat_receipts::record_adoption_invite_at(
            root,
            crate::main_chat_receipts::AdoptionInviteInputDto {
                invite_id: "inv".into(),
                version_id: String::from_utf8_lossy(&head.stdout).trim().into(),
                version_number: Some(2),
                saved_at: Some("2026-12-16T10:00:00Z".into()),
                saved_step_name: "文献检索与筛选".into(),
                saved_workspace_name: None,
                next_step_name: None,
                next_workspace_name: None,
                facts: crate::main_chat_receipts::AdoptionSavedFactsDto {
                    kind: "artifacts".into(),
                    ..Default::default()
                },
            },
        )
        .unwrap();
        write_verdicts(root, &[accepted, ("return", "候选漏检", "2026-12-17T00:00:00Z", Some("另一版清单"))]);
        assert!(!drift_of(root, &id, 0).detected);

        // 文件没动，作者把正式版改成退回：提示复核
        write_verdicts(root, &[("return", "检索式有误", "2026-12-17T00:00:00Z", formal)]);
        let drift = drift_of(root, &id, 0);
        assert_eq!(drift.resolution, "pending_decision");
        assert!(drift.changes.is_empty());
        assert!(drift.verdict_changes[0].contains("正式版已退回（检索式有误）"), "{drift:?}");

        // 继续旧目标后，同一次改判不再提示；理由又变了才再提示
        let wt = proj.notes_wt.to_string_lossy();
        let step = "文献精读与笔记";
        resolve_followup_drift_at(root, &id, step, "keep_frozen", Some(&wt)).unwrap();
        assert_eq!(drift_of(root, &id, 0).resolution, "keep_frozen");
        // 之后只有文件又变：只提示文件，不把选过的那次改判再算一遍
        let included = root.join("papers/included.json");
        fs::write(&included, format!("{}\n\n", formal.unwrap())).unwrap();
        let mixed = drift_of(root, &id, 0);
        assert_eq!(mixed.resolution, "pending_decision");
        assert!(!mixed.summary.contains("上游裁决"), "{}", mixed.summary);
        fs::write(&included, formal.unwrap()).unwrap();
        write_verdicts(root, &[("return", "纳入标准也有误", "2026-12-18T00:00:00Z", formal)]);
        assert_eq!(drift_of(root, &id, 0).resolution, "pending_decision");
        resolve_followup_drift_at(root, &id, step, "keep_frozen", Some(&wt)).unwrap();

        // 本步验收后、下一步开工前又改判：先选再开工
        append_merge(root, Some("ws-notes"), "lit-notes / x", &["notes/index.json"], "2099-01-01T00:00:00Z");
        assert_eq!(step_statuses(root, &id), ["done", "ready"]);
        assert_eq!(drift_of(root, &id, 0).resolution, "keep_frozen");
        write_verdicts(root, &[("accept_with_conditions", "只限碱性体系", "2026-12-19T00:00:00Z", formal)]);
        let outline = proj.outline_wt.to_string_lossy();
        let blocked = start_followup_step_at(root, &id, "综述大纲", Some(&outline)).unwrap_err();
        assert!(blocked.contains("上游裁决有变化") && blocked.contains("只限碱性体系"), "{blocked}");
        resolve_followup_drift_at(root, &id, step, "keep_frozen", None).unwrap();
        start_followup_step_at(root, &id, "综述大纲", Some(&outline)).unwrap();

        // 检查步骤交付时同样要先处理改判
        fs::write(proj.outline_wt.join("outline-check.md"), "未发现问题\n").unwrap();
        write_verdicts(root, &[("return", "退回重做", "2026-12-20T00:00:00Z", formal)]);
        let blocked = complete_check_only_step_at(root, &id, "综述大纲", Some(&outline)).unwrap_err();
        assert!(blocked.contains("退回重做"), "{blocked}");
        resolve_followup_drift_at(root, &id, "综述大纲", "keep_frozen", None).unwrap();
        complete_check_only_step_at(root, &id, "综述大纲", Some(&outline)).unwrap();
        let _ = fs::remove_dir_all(cfg);
    }

    #[test]
    fn restart_after_acceptance_reopens_the_step_and_own_return_is_noticed() {
        let cfg = std::env::temp_dir().join(format!("mesa-followup-cfg-{}", uuid::Uuid::new_v4()));
        let _guard = crate::storage::redirect_config_root(&cfg);
        let proj = TempFollowupProj::new("verdict-own");
        let root = &proj.root;
        let id = start_notes_chain(&proj);
        append_merge(root, Some("ws-notes"), "lit-notes / x", &["notes/index.json"], "2090-01-01T00:00:00Z");
        assert!(!drift_of(root, &id, 0).detected);
        let evidence = snapshot::sha256_bytes(&fs::read(root.join("notes/index.json")).unwrap());
        let row = serde_json::json!([{"verdict":"return","stepName":"文献精读与笔记","workspaceId":"w",
            "files":[{"path":"notes/index.json","revision":evidence}],"conclusionScope":"笔记缺页码",
            "openBlockers":[],"runId":null,"createdAt":"2090-01-02T00:00:00Z"}]);
        fs::write(root.join(".ccode/research-acceptance.json"), row.to_string()).unwrap();
        let drift = drift_of(root, &id, 0);
        assert_eq!(drift.resolution, "pending_decision");
        assert!(drift.verdict_changes[0].contains("验收后正式版已退回（笔记缺页码）"));

        let wt = proj.notes_wt.to_string_lossy();
        resolve_followup_drift_at(root, &id, "文献精读与笔记", "restart_with_latest", Some(&wt)).unwrap();
        assert_eq!(step_statuses(root, &id), ["running", "waiting_prev"]);
        let _ = fs::remove_dir_all(cfg);
    }

    #[test]
    fn snapshot_without_verdicts_says_it_cannot_compare() {
        let cfg = std::env::temp_dir().join(format!("mesa-followup-cfg-{}", uuid::Uuid::new_v4()));
        let _guard = crate::storage::redirect_config_root(&cfg);
        let proj = TempFollowupProj::new("verdict-old");
        let root = &proj.root;
        let id = start_notes_chain(&proj);
        let manifest = root.join(format!(".ccode/local/followup-snapshots/{id}/lit-notes/attempt-1/manifest.json"));
        let mut old: serde_json::Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
        assert!(old.as_object_mut().unwrap().remove("upstreamVerdicts").is_some());
        fs::write(&manifest, old.to_string()).unwrap();
        let formal = fs::read_to_string(root.join("papers/included.json")).unwrap();
        write_verdicts(root, &[("return", "检索式有误", "2026-12-17T00:00:00Z", Some(&formal))]);
        let drift = drift_of(root, &id, 0);
        assert!(!drift.detected);
        assert_eq!(drift.verdict_note.as_deref(), Some("开工时未记录裁决，无法比较"));
        let _ = fs::remove_dir_all(cfg);
    }

    /// 给项目加一段引用了已移出文献的正文，并让清单把它列为受影响
    fn with_removed_citation(proj: &TempFollowupProj) -> PathBuf {
        let draft = "# Draft\n\nBody [@Keep1].\n\nOld claim [@Abs2].\n\nEnd.\n";
        fs::write(proj.root.join("manuscript/draft.md"), draft).unwrap();
        let kept = r#"[{"id":"p-1","title":"Keep 1","doi":"10.1000/p-1","bibKey":"Keep1","decision":"included","pdf":"papers/p-1.pdf"}]"#;
        fs::write(proj.root.join("papers/included.json"), kept).unwrap();
        let wt = proj.base.join("wt-draft");
        fs::create_dir_all(wt.join("manuscript")).unwrap();
        fs::write(wt.join("manuscript/draft.md"), draft.replace('\n', "\r\n")).unwrap();
        wt
    }

    #[test]
    fn local_revision_is_limited_to_the_listed_passages() {
        let proj = TempFollowupProj::new("local-revision");
        let wt = with_removed_citation(&proj);
        let picks = vec![local_revision::OPTION.to_string(), "check_draft_citations".to_string()];
        let chain = create_followup_chain_at(&proj.root, picks, None).unwrap();
        assert_eq!(chain.steps.len(), 1, "同一步的检查与局部修改并成一项");
        let step = &chain.steps[0];
        assert_eq!(step.scope_mode, "draft_local_revision");
        assert!(!step.allow_full_manuscript_rewrite);
        let lines: Vec<usize> = step.revision_passages.iter().map(|p| p.line).collect();
        assert_eq!(lines, [5]);

        let start = |wt: &Path| {
            start_followup_step_at(&proj.root, &chain.rework_id, "综述初稿", Some(&wt.to_string_lossy()))
        };
        let draft = wt.join("manuscript/draft.md");
        let original = fs::read_to_string(&draft).unwrap();
        fs::write(&draft, "# Draft\n\nolder version\n").unwrap();
        assert!(start(&wt).unwrap_err().contains("不是同一版"));
        fs::write(&draft, &original).unwrap();
        assert!(start(&wt).unwrap().steps[0].scope_violations.is_empty());

        let violations = || {
            let chain = read_followup_status_at(&proj.root, Some(&chain.rework_id)).unwrap().unwrap();
            chain.steps[0].scope_violations.clone()
        };
        fs::write(&draft, original.replace("Old claim [@Abs2].", "Revised claim [@Keep1].")).unwrap();
        assert!(violations().is_empty(), "只改选定段落不算越界");
        assert_eq!(start(&wt).unwrap().steps[0].status, "running", "改了一半再点开工不该被拦");
        fs::write(&draft, original.replace("End.", "Ending.")).unwrap();
        fs::write(wt.join("outline.md"), "changed").unwrap();
        let found = violations();
        assert!(found[0].contains("第 7 行"), "{found:?}");
        assert!(found[1].starts_with("outline.md"), "{found:?}");

        let err = complete_check_only_step_at(
            &proj.root,
            &chain.rework_id,
            "综述初稿",
            Some(&wt.to_string_lossy()),
        )
        .unwrap_err();
        assert!(err.contains("正式审阅"), "局部修改只能走审阅，不能当检查项结案");
    }

    #[test]
    fn local_revision_stops_when_the_listed_passage_already_changed() {
        let proj = TempFollowupProj::new("local-revision-stale");
        let wt = with_removed_citation(&proj);
        let chain =
            create_followup_chain_at(&proj.root, vec![local_revision::OPTION.into()], None).unwrap();
        let moved = "# Draft\n\nBody [@Keep1].\n\nRewritten elsewhere.\n";
        fs::write(proj.root.join("manuscript/draft.md"), moved).unwrap();
        fs::write(wt.join("manuscript/draft.md"), moved).unwrap();
        let err = start_followup_step_at(
            &proj.root,
            &chain.rework_id,
            "综述初稿",
            Some(&wt.to_string_lossy()),
        )
        .unwrap_err();
        assert!(err.contains("已经变了"), "{err}");
    }
}
