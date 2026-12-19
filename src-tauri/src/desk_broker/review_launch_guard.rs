//! 独立会审批准令牌绑定、版本与范围隔离校验、持久关联先行落盘及跨端原子单次启动守卫（R50，验收 V50A / V50B，关闭 M02 / M04 / M05，夹具 I08–I10）。
//!
//! 核心保证：
//! - 批准绑定 `(proposalId, revision, originConversationId, inputVersions, seats, accessScope, maxCalls, budgetBoundary)`；
//! - 任何指定工作区消失（`M02`）、材料换版或磁盘 SHA-256 漂移（`I10`）、仅摘录范围在整项目连接上不可隔离（`I09`）、
//!   花费护栏输入无效/超限（`M04`）、连接提交状态未知（`M05`，绝不自动静默换连接）或持久关联记录写入失败时，
//!   一律在零外部模型请求前硬性阻断（`first_round_calls_to_dispatch = 0`、`extra_expert_calls = 0`）；
//! - 持 `.ccode/local/review-launch.lock` 原子领取唯一 `operationId` 与预分配 `reviewId`，
//!   **先持久化 `(originConversationId, operationId, reviewId)` 关联记录并创建首轮盲审台账，再放行首轮专家请求**；
//! - 桌面连点或桌面与手机端同时确认同一 `(proposalId, revision)` 时，严格只创建 **1** 场会审与 **2** 次首轮请求（`I08`）。

use super::review::{
    create_independent_review_with_id_at, ensure_no_symlink_along, resolve_project_root,
    IndependentReviewCreateInputDto, IndependentReviewRecordDto, ReviewMemberInputDto,
    MAX_REVIEW_ROUNDS,
};
use crate::sessions::{self, redact_sensitive_text};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Component, Path};
use std::sync::Mutex;

static REVIEW_LAUNCH_PROC_LOCK: Mutex<()> = Mutex::new(());

pub const REVIEW_LAUNCH_ASSOCIATIONS_REL: &str = ".ccode/local/review-launch-associations.json";
const REVIEW_LAUNCH_LOCK_REL: &str = ".ccode/local/review-launch.lock";
const MAX_STORED_ASSOCIATIONS: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewMaterialVersionDto {
    pub path: String,
    #[serde(default)]
    pub range: Option<String>,
    pub approved_version: String,
    #[serde(default)]
    pub current_version: Option<String>,
    #[serde(default)]
    pub approved_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewMaterialDiffDto {
    pub path: String,
    pub approved_version: String,
    pub current_version: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLaunchSeatDto {
    pub slot_id: String,
    /// `"host"` | `"reviewer"`
    pub role: String,
    pub alias: String,
    #[serde(default)]
    pub tab_id: String,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    pub agent_id: String,
    pub model: String,
    #[serde(default)]
    pub permission: String,
    #[serde(default)]
    pub can_read_whole_project: bool,
    #[serde(default)]
    pub supports_excerpt_isolation: bool,
    /// `"ready"` | `"unknown"` | `"pending_verify"`
    #[serde(default)]
    pub connection_submit_state: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewBudgetBoundaryDto {
    #[serde(default)]
    pub budget_enabled: bool,
    #[serde(default)]
    pub budget_usd: Option<f64>,
    #[serde(default)]
    pub raw_budget_input: Option<String>,
    #[serde(default)]
    pub estimated_round1_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLaunchApprovalInputDto {
    pub project_root: String,
    #[serde(default)]
    pub workspace_dir: Option<String>,
    pub proposal_id: String,
    pub revision: u32,
    pub origin_conversation_id: String,
    #[serde(default)]
    pub origin_turn_id: Option<String>,
    /// `"desktop"` | `"phone"` | `"im"` | `"pet"`
    #[serde(default)]
    pub source: String,
    pub question: String,
    /// `"selected_excerpts"` | `"approved_readonly_copy"` | `"project_readonly"`
    pub access_scope: String,
    #[serde(default)]
    pub input_versions: Vec<ReviewMaterialVersionDto>,
    pub seats: Vec<ReviewLaunchSeatDto>,
    #[serde(default)]
    pub max_rounds: Option<usize>,
    pub max_calls: u32,
    #[serde(default)]
    pub budget_boundary: ReviewBudgetBoundaryDto,
    #[serde(default)]
    pub target_step: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLaunchAssociationDto {
    pub operation_id: String,
    pub review_id: String,
    pub project_root: String,
    pub origin_conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_turn_id: Option<String>,
    pub proposal_id: String,
    pub revision: u32,
    pub source: String,
    pub access_scope: String,
    pub approved_materials: Vec<ReviewMaterialVersionDto>,
    pub reviewer_count: u32,
    pub max_calls: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_usd: Option<f64>,
    /// `"claimed"` | `"launched"` | `"pending_verify"`
    pub state: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewLaunchAssociationsFile {
    #[serde(default)]
    associations: Vec<ReviewLaunchAssociationDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLaunchOutcomeDto {
    pub acquired: bool,
    pub blocked: bool,
    pub code: String,
    pub message: String,
    pub first_round_calls_to_dispatch: u32,
    pub extra_expert_calls: u32,
    pub formal_writes: u32,
    #[serde(default)]
    pub material_diffs: Vec<ReviewMaterialDiffDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub association: Option<ReviewLaunchAssociationDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<IndependentReviewRecordDto>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAssociationLookupQueryDto {
    pub project_root: String,
    #[serde(default)]
    pub origin_conversation_id: Option<String>,
    #[serde(default)]
    pub operation_id: Option<String>,
    #[serde(default)]
    pub review_id: Option<String>,
    #[serde(default)]
    pub proposal_id: Option<String>,
}

pub(super) fn blocked_outcome(
    code: &str,
    message: impl Into<String>,
    material_diffs: Vec<ReviewMaterialDiffDto>,
) -> ReviewLaunchOutcomeDto {
    ReviewLaunchOutcomeDto {
        acquired: false,
        blocked: true,
        code: code.to_string(),
        message: message.into(),
        first_round_calls_to_dispatch: 0,
        extra_expert_calls: 0,
        formal_writes: 0,
        material_diffs,
        association: None,
        review: None,
    }
}

fn normalize_source(raw: &str) -> &'static str {
    match raw.trim() {
        "phone" => "phone",
        "im" => "im",
        "pet" => "pet",
        _ => "desktop",
    }
}

pub(super) fn sanitize_rel_material_path(raw: &str) -> Result<String, String> {
    let norm = raw.trim().replace('\\', "/");
    let clean = norm.trim_start_matches("./").trim();
    if clean.is_empty() {
        return Err("共享材料路径不能为空".into());
    }
    if Path::new(clean).is_absolute()
        || Path::new(clean)
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
    {
        return Err(format!("共享材料路径必须是项目内相对路径：{raw}"));
    }
    Ok(clean.to_string())
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| format!("读取材料失败：{e}"))?;
    let digest = Sha256::digest(&bytes);
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn validate_budget_boundary(boundary: &ReviewBudgetBoundaryDto) -> Result<Option<f64>, (String, String)> {
    if !boundary.budget_enabled {
        return Ok(None);
    }
    if let Some(raw) = boundary.raw_budget_input.as_deref() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err((
                "invalid_budget_guard".into(),
                "预算限额输入为空，未解除花费护栏，已停止启动会审".into(),
            ));
        }
        let parsed: f64 = trimmed.parse().map_err(|_| {
            (
                "invalid_budget_guard".to_string(),
                format!("预算限额输入「{trimmed}」无效，未解除花费护栏，已停止启动会审"),
            )
        })?;
        if !parsed.is_finite() || parsed <= 0.0 || (parsed * 100.0).round() < 1.0 {
            return Err((
                "invalid_budget_guard".into(),
                format!("预算限额「{trimmed}」非法或小于 $0.01，未解除花费护栏，已停止启动会审"),
            ));
        }
    }
    let usd = match boundary.budget_usd {
        Some(v) if v.is_finite() && v > 0.0 && (v * 100.0).round() >= 1.0 => v,
        _ => {
            return Err((
                "invalid_budget_guard".into(),
                "已启用花费护栏但未提供有效金额（须 ≥ $0.01），不会当成无限制放行".into(),
            ));
        }
    };
    if let Some(est) = boundary.estimated_round1_usd {
        if est.is_finite() && est > usd + 1e-9 {
            return Err((
                "budget_exceeded".into(),
                format!("首轮预计花费（${est:.2}）超出已批准预算上限（${usd:.2}），已停止启动"),
            ));
        }
    }
    Ok(Some(usd))
}

fn read_associations_file(root: &Path) -> Result<ReviewLaunchAssociationsFile, String> {
    ensure_no_symlink_along(root, REVIEW_LAUNCH_ASSOCIATIONS_REL)?;
    let path = root.join(REVIEW_LAUNCH_ASSOCIATIONS_REL);
    if !path.exists() {
        return Ok(ReviewLaunchAssociationsFile::default());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取会审启动关联记录失败: {e}"))?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(ReviewLaunchAssociationsFile::default());
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("解析会审启动关联记录失败: {e}"))
}

fn write_associations_file(
    root: &Path,
    file: &ReviewLaunchAssociationsFile,
) -> Result<(), String> {
    ensure_no_symlink_along(root, REVIEW_LAUNCH_ASSOCIATIONS_REL)?;
    let path = root.join(REVIEW_LAUNCH_ASSOCIATIONS_REL);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建会审关联目录失败: {e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(file).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&path, &bytes, true)
}

/// 原子校验批准条件、先持久化 `(originConversationId, operationId, reviewId)` 关联记录再创建独立会审并放行单次首轮请求。
pub fn claim_and_prepare_review_launch_at(
    input: ReviewLaunchApprovalInputDto,
) -> Result<ReviewLaunchOutcomeDto, String> {
    let root = match resolve_project_root(&input.project_root) {
        Ok(r) => r,
        Err(e) => return Ok(blocked_outcome("project_missing", e, Vec::new())),
    };
    if let Some(ws_raw) = input.workspace_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let expanded = sessions::expand_tilde(ws_raw);
        let ws_path = Path::new(&expanded);
        if !ws_path.exists() || !ws_path.is_dir() {
            return Ok(blocked_outcome(
                "workspace_missing",
                format!("指定工作区目录「{ws_raw}」不存在或已消失，已暂停启动且不回退共享目录"),
                Vec::new(),
            ));
        }
    }

    let proposal_id = input.proposal_id.trim();
    let origin_conv = input.origin_conversation_id.trim();
    let question = input.question.trim();
    if proposal_id.is_empty() || input.revision == 0 || origin_conv.is_empty() || question.is_empty() {
        return Ok(blocked_outcome(
            "invalid_approval_token",
            "会审批准缺少提议编号、有效修订号、原会话标识或会审问题",
            Vec::new(),
        ));
    }
    let access_scope = input.access_scope.trim();
    if !matches!(
        access_scope,
        "selected_excerpts" | "approved_readonly_copy" | "project_readonly"
    ) {
        return Ok(blocked_outcome(
            "invalid_access_scope",
            format!("未知可读范围「{access_scope}」，已拒绝启动"),
            Vec::new(),
        ));
    }

    let max_rounds = input.max_rounds.unwrap_or(6);
    if max_rounds == 0 || max_rounds > MAX_REVIEW_ROUNDS {
        return Ok(blocked_outcome(
            "invalid_rounds",
            format!("独立会审轮数须在 1～{MAX_REVIEW_ROUNDS} 轮以内"),
            Vec::new(),
        ));
    }

    let approved_budget_usd = match validate_budget_boundary(&input.budget_boundary) {
        Ok(v) => v,
        Err((code, msg)) => return Ok(blocked_outcome(&code, msg, Vec::new())),
    };

    let reviewer_seats: Vec<&ReviewLaunchSeatDto> =
        input.seats.iter().filter(|s| s.role == "reviewer").collect();
    if reviewer_seats.len() < 2 {
        return Ok(blocked_outcome(
            "insufficient_reviewers",
            "独立会审至少需要 2 位独立只读评审席位",
            Vec::new(),
        ));
    }
    if input.max_calls < reviewer_seats.len() as u32 {
        return Ok(blocked_outcome(
            "max_calls_below_round1",
            format!(
                "已批准调用上限（{} 次）低于首轮席位数（{} 席），已停止启动",
                input.max_calls,
                reviewer_seats.len()
            ),
            Vec::new(),
        ));
    }

    for seat in &reviewer_seats {
        let perm = seat.permission.trim().to_ascii_lowercase();
        if !perm.is_empty() && perm != "discuss" && perm != "readonly" {
            return Ok(blocked_outcome(
                "seat_permission_not_readonly",
                format!(
                    "评审席「{}」请求了非只读权限（{}），独立会审强制只读，已停止启动",
                    seat.alias, seat.permission
                ),
                Vec::new(),
            ));
        }
        let conn_state = seat
            .connection_submit_state
            .as_deref()
            .unwrap_or("ready")
            .trim();
        if matches!(conn_state, "unknown" | "pending_verify" | "offline") {
            return Ok(blocked_outcome(
                "unknown_connection_state",
                format!(
                    "评审席「{}」连接或提交状态为「{}」，已暂停启动且不会自动切换其他连接",
                    seat.alias, conn_state
                ),
                Vec::new(),
            ));
        }
        if access_scope == "selected_excerpts"
            && seat.can_read_whole_project
            && !seat.supports_excerpt_isolation
        {
            return Ok(blocked_outcome(
                "scope_cannot_isolate",
                format!(
                    "批准仅限选段摘录，但席位「{}」当前通道会读取整项目且无法隔离；已暂停启动，请更换通道（不自动扩大权限）",
                    seat.alias
                ),
                Vec::new(),
            ));
        }
    }

    // 逐项核验已批准材料路径、版本号与磁盘指纹（I10）
    let mut normalized_materials = Vec::with_capacity(input.input_versions.len());
    let mut material_diffs = Vec::new();
    for item in &input.input_versions {
        let clean_path = match sanitize_rel_material_path(&item.path) {
            Ok(p) => p,
            Err(e) => return Ok(blocked_outcome("invalid_material_path", e, Vec::new())),
        };
        if let Some(cur_ver) = item.current_version.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if cur_ver != item.approved_version.trim() {
                material_diffs.push(ReviewMaterialDiffDto {
                    path: clean_path.clone(),
                    approved_version: item.approved_version.trim().to_string(),
                    current_version: cur_ver.to_string(),
                    reason: format!(
                        "材料版本已由批准时的 {} 变更为 {}，旧批准已失效",
                        item.approved_version.trim(),
                        cur_ver
                    ),
                });
            }
        }
        if let Some(expected_sha) = item
            .approved_sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let full = root.join(&clean_path);
            if !full.is_file() {
                material_diffs.push(ReviewMaterialDiffDto {
                    path: clean_path.clone(),
                    approved_version: item.approved_version.trim().to_string(),
                    current_version: "missing".into(),
                    reason: "已批准的材料文件已不存在".into(),
                });
            } else {
                match sha256_file_hex(&full) {
                    Ok(actual_sha) if !actual_sha.eq_ignore_ascii_case(expected_sha) => {
                        material_diffs.push(ReviewMaterialDiffDto {
                            path: clean_path.clone(),
                            approved_version: item.approved_version.trim().to_string(),
                            current_version: format!("sha256:{}", &actual_sha[..actual_sha.len().min(12)]),
                            reason: "磁盘文件内容指纹已变化，旧批准已失效".into(),
                        });
                    }
                    Err(e) => {
                        material_diffs.push(ReviewMaterialDiffDto {
                            path: clean_path.clone(),
                            approved_version: item.approved_version.trim().to_string(),
                            current_version: "unreadable".into(),
                            reason: e,
                        });
                    }
                    Ok(_) => {}
                }
            }
        }
        normalized_materials.push(ReviewMaterialVersionDto {
            path: clean_path,
            range: item.range.clone(),
            approved_version: item.approved_version.trim().to_string(),
            current_version: item.current_version.clone(),
            approved_sha256: item.approved_sha256.clone(),
        });
    }

    if !material_diffs.is_empty() {
        return Ok(blocked_outcome(
            "material_version_changed",
            "材料在开工前已更新或缺失，旧批准不执行，请核对材料差异后重新确认",
            material_diffs,
        ));
    }

    // 持进程+OS 文件锁执行跨端原子领取与关联先行持久化（V50A / I08）
    if let Err(e) = ensure_no_symlink_along(&root, REVIEW_LAUNCH_LOCK_REL) {
        return Ok(blocked_outcome("ledger_write_failed", e, Vec::new()));
    }
    let lock_path = root.join(REVIEW_LAUNCH_LOCK_REL);
    if let Some(parent) = lock_path.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            return Ok(blocked_outcome(
                "ledger_write_failed",
                format!("创建会审锁目录失败：{e}"),
                Vec::new(),
            ));
        }
    }
    let _proc_guard = REVIEW_LAUNCH_PROC_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _lock = match crate::storage::lock_at(&lock_path) {
        Ok(g) => g,
        Err(e) => return Ok(blocked_outcome("ledger_write_failed", e, Vec::new())),
    };

    let mut assoc_file = match read_associations_file(&root) {
        Ok(f) => f,
        Err(e) => return Ok(blocked_outcome("ledger_write_failed", e, Vec::new())),
    };

    // 若同一 proposalId 已有更高 revision 的记录，拒绝旧修订批准回放
    if let Some(newer) = assoc_file
        .associations
        .iter()
        .find(|a| a.proposal_id == proposal_id && a.revision > input.revision)
    {
        return Ok(blocked_outcome(
            "stale_revision",
            format!(
                "提议 {} 已有更新修订 r{}，旧修订 r{} 批准不再执行",
                proposal_id, newer.revision, input.revision
            ),
            Vec::new(),
        ));
    }

    // 已领取的提议继续对应同一会审；重编修订不能重复派发首轮。
    if let Some(existing) = assoc_file
        .associations
        .iter()
        .find(|a| a.proposal_id == proposal_id)
        .cloned()
    {
        let existing_review = super::review::list_independent_reviews_at(&input.project_root)
            .ok()
            .and_then(|list| list.into_iter().find(|r| r.review_id == existing.review_id));
        return Ok(ReviewLaunchOutcomeDto {
            acquired: false,
            blocked: false,
            code: "already_claimed".into(),
            message: format!(
                "该会审批准已由{}受理（操作号 {}，会审 {}），未重复创建或重发首轮请求",
                existing.source, existing.operation_id, existing.review_id
            ),
            first_round_calls_to_dispatch: 0,
            extra_expert_calls: 0,
            formal_writes: 0,
            material_diffs: Vec::new(),
            association: Some(existing),
            review: existing_review,
        });
    }

    let now = sessions::now_iso();
    let operation_id = format!("rop-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let review_id = format!("rev-{}", uuid::Uuid::new_v4().simple());
    let reviewer_count = reviewer_seats.len() as u32;
    let root_str = root.to_string_lossy().into_owned();

    let mut assoc = ReviewLaunchAssociationDto {
        operation_id: operation_id.clone(),
        review_id: review_id.clone(),
        project_root: root_str,
        origin_conversation_id: redact_sensitive_text(origin_conv),
        origin_turn_id: input
            .origin_turn_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(redact_sensitive_text),
        proposal_id: proposal_id.to_string(),
        revision: input.revision,
        source: normalize_source(&input.source).to_string(),
        access_scope: access_scope.to_string(),
        approved_materials: normalized_materials.clone(),
        reviewer_count,
        max_calls: input.max_calls,
        budget_usd: approved_budget_usd,
        state: "claimed".into(),
        created_at: now.clone(),
        updated_at: now,
    };

    // 第一步：在任何外部请求与会审建单前先将关联记录落盘；若落盘失败立即硬阻断（V50B）
    assoc_file.associations.push(assoc.clone());
    if assoc_file.associations.len() > MAX_STORED_ASSOCIATIONS {
        let drop_n = assoc_file.associations.len() - MAX_STORED_ASSOCIATIONS;
        assoc_file.associations.drain(0..drop_n);
    }
    if let Err(e) = write_associations_file(&root, &assoc_file) {
        return Ok(blocked_outcome(
            "ledger_write_failed",
            format!("持久化原会话与会审关联记录失败，已取消启动：{e}"),
            Vec::new(),
        ));
    }

    // 第二步：组建只读评审与主持席位并落盘独立会审首轮盲审台账
    let mut members: Vec<ReviewMemberInputDto> = Vec::with_capacity(input.seats.len() + 1);
    let has_host = input.seats.iter().any(|s| s.role == "host");
    if !has_host {
        members.push(ReviewMemberInputDto {
            slot_id: "host".into(),
            role: "host".into(),
            alias: "主对话主持".into(),
            tab_id: origin_conv.to_string(),
            run_id: None,
            agent_id: "mesa-host".into(),
            profile_id: None,
            model: "host".into(),
            permission: "ask".into(),
        });
    }
    for (idx, s) in input.seats.iter().enumerate() {
        let is_rev = s.role == "reviewer";
        let tab_id = if s.tab_id.trim().is_empty() {
            format!("{review_id}-slot-{}", idx + 1)
        } else {
            s.tab_id.trim().to_string()
        };
        members.push(ReviewMemberInputDto {
            slot_id: s.slot_id.clone(),
            role: if is_rev { "reviewer".into() } else { "host".into() },
            alias: s.alias.clone(),
            tab_id,
            run_id: s.run_id.clone(),
            agent_id: s.agent_id.clone(),
            profile_id: s.profile_id.clone(),
            model: s.model.clone(),
            permission: if is_rev { "discuss".into() } else { s.permission.clone() },
        });
    }

    let shared_files: Vec<String> = normalized_materials.iter().map(|m| m.path.clone()).collect();
    let created_review = match create_independent_review_with_id_at(
        IndependentReviewCreateInputDto {
            project_root: input.project_root.clone(),
            desk_id: None,
            question: input.question.clone(),
            shared_files,
            max_rounds: Some(max_rounds),
            budget_usd: approved_budget_usd,
            target_step: input.target_step.clone(),
            members,
        },
        Some(review_id.clone()),
    ) {
        Ok(rec) => rec,
        Err(e) => {
            // 尚未发出任何计费请求，清理刚才预占的关联项以防阻塞修复后的重试
            assoc_file
                .associations
                .retain(|a| a.operation_id != operation_id);
            let _ = write_associations_file(&root, &assoc_file);
            return Ok(blocked_outcome(
                "ledger_write_failed",
                format!("创建独立会审台账失败，已阻断首轮请求：{e}"),
                Vec::new(),
            ));
        }
    };

    assoc.state = "launched".into();
    assoc.updated_at = sessions::now_iso();
    if let Some(slot) = assoc_file
        .associations
        .iter_mut()
        .find(|a| a.operation_id == operation_id)
    {
        *slot = assoc.clone();
    }
    if let Err(e) = write_associations_file(&root, &assoc_file) {
        return Ok(blocked_outcome(
            "ledger_write_failed",
            format!("更新会审启动状态失败，请核对未决记录且勿重复派发：{e}"),
            Vec::new(),
        ));
    }

    Ok(ReviewLaunchOutcomeDto {
        acquired: true,
        blocked: false,
        code: "launched".into(),
        message: format!(
            "已核验批准并记录关联（操作号 {} → 会审 {}），放行首轮 {} 席只读请求",
            assoc.operation_id, assoc.review_id, reviewer_count
        ),
        first_round_calls_to_dispatch: reviewer_count,
        extra_expert_calls: reviewer_count,
        formal_writes: 0,
        material_diffs: Vec::new(),
        association: Some(assoc),
        review: Some(created_review),
    })
}

/// 双向查询原会话、操作号、提议号与独立会审 ID 的持久化关联记录（V50A）。
pub fn lookup_review_launch_associations_at(
    query: ReviewAssociationLookupQueryDto,
) -> Result<Vec<ReviewLaunchAssociationDto>, String> {
    let root = resolve_project_root(&query.project_root)?;
    let file = read_associations_file(&root)?;
    let conv_filter = query
        .origin_conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let op_filter = query
        .operation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let rev_filter = query
        .review_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let prop_filter = query
        .proposal_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    Ok(file
        .associations
        .into_iter()
        .filter(|a| {
            conv_filter.is_none_or(|c| a.origin_conversation_id == c)
                && op_filter.is_none_or(|o| a.operation_id == o)
                && rev_filter.is_none_or(|r| a.review_id == r)
                && prop_filter.is_none_or(|p| a.proposal_id == p)
        })
        .collect())
}

#[tauri::command]
pub async fn preview_manual_review_launch(
    input: ReviewLaunchApprovalInputDto,
) -> Result<super::auto_collab::dispatch::ManualReviewPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || super::auto_collab::dispatch::preview_manual_review(input))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_claim_and_launch(
    app: tauri::AppHandle,
    input: ReviewLaunchApprovalInputDto,
    expected_approval_digest: String,
) -> Result<ReviewLaunchOutcomeDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        super::auto_collab::dispatch::start_manual_review(&app, input, &expected_approval_digest)
    })
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn independent_review_lookup_association(
    query: ReviewAssociationLookupQueryDto,
) -> Result<Vec<ReviewLaunchAssociationDto>, String> {
    tauri::async_runtime::spawn_blocking(move || lookup_review_launch_associations_at(query))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::{Arc, Barrier};
    use std::thread;

    struct TempTestDir(PathBuf);
    impl TempTestDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "ccode-r50-{tag}-{}",
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sample_two_seats() -> Vec<ReviewLaunchSeatDto> {
        vec![
            ReviewLaunchSeatDto {
                slot_id: "s1".into(),
                role: "reviewer".into(),
                alias: "原文核查席".into(),
                tab_id: String::new(),
                run_id: None,
                profile_id: Some("prof-claude".into()),
                agent_id: "claude-code".into(),
                model: "claude-sonnet-4-5".into(),
                permission: "discuss".into(),
                can_read_whole_project: false,
                supports_excerpt_isolation: true,
                connection_submit_state: Some("ready".into()),
            },
            ReviewLaunchSeatDto {
                slot_id: "s2".into(),
                role: "reviewer".into(),
                alias: "论证评审席".into(),
                tab_id: String::new(),
                run_id: None,
                profile_id: Some("prof-codex".into()),
                agent_id: "codex".into(),
                model: "gpt-5.4".into(),
                permission: "discuss".into(),
                can_read_whole_project: false,
                supports_excerpt_isolation: true,
                connection_submit_state: Some("ready".into()),
            },
        ]
    }

    fn base_approval(root: &Path, source: &str) -> ReviewLaunchApprovalInputDto {
        ReviewLaunchApprovalInputDto {
            project_root: root.to_string_lossy().into_owned(),
            workspace_dir: None,
            proposal_id: "p17".into(),
            revision: 2,
            origin_conversation_id: "main-7".into(),
            origin_turn_id: Some("turn-12".into()),
            source: source.into(),
            question: "核查表 2 归因表述是否超出原文证据".into(),
            access_scope: "selected_excerpts".into(),
            input_versions: vec![ReviewMaterialVersionDto {
                path: "tables/table2.md".into(),
                range: Some("1-20".into()),
                approved_version: "v3".into(),
                current_version: Some("v3".into()),
                approved_sha256: None,
            }],
            seats: sample_two_seats(),
            max_rounds: Some(4),
            max_calls: 4,
            budget_boundary: ReviewBudgetBoundaryDto {
                budget_enabled: true,
                budget_usd: Some(2.0),
                raw_budget_input: Some("2.00".into()),
                estimated_round1_usd: Some(0.11),
            },
            target_step: None,
        }
    }

    #[test]
    fn i08_concurrent_desktop_and_phone_plus_double_click_launches_once_with_two_calls() {
        let tmp = TempTestDir::new("i08");
        let root = tmp.path().to_path_buf();
        fs::create_dir_all(root.join("tables")).unwrap();
        fs::write(root.join("tables/table2.md"), "| col |\n| --- |\n| v3 |\n").unwrap();

        let barrier = Arc::new(Barrier::new(2));
        let r1 = root.clone();
        let b1 = barrier.clone();
        let t_desktop = thread::spawn(move || {
            let req = base_approval(&r1, "desktop");
            b1.wait();
            claim_and_prepare_review_launch_at(req).expect("desktop claim")
        });

        let r2 = root.clone();
        let b2 = barrier.clone();
        let t_phone = thread::spawn(move || {
            let req = base_approval(&r2, "phone");
            b2.wait();
            claim_and_prepare_review_launch_at(req).expect("phone claim")
        });

        let out_desktop = t_desktop.join().unwrap();
        let out_phone = t_phone.join().unwrap();
        let out_click3 =
            claim_and_prepare_review_launch_at(base_approval(&root, "desktop")).expect("3rd click");

        let outcomes = [&out_desktop, &out_phone, &out_click3];
        let acquired_count = outcomes.iter().filter(|o| o.acquired).count();
        let total_calls: u32 = outcomes.iter().map(|o| o.first_round_calls_to_dispatch).sum();
        assert_eq!(acquired_count, 1, "严格只能有一端获得首轮启动权");
        assert_eq!(total_calls, 2, "I08：首轮 2 席严格只派发 2 次专家请求");

        let reviews =
            super::super::review::list_independent_reviews_at(&root.to_string_lossy()).unwrap();
        assert_eq!(reviews.len(), 1, "I08：严格只创建 1 场独立会审");

        let winner = outcomes.iter().find(|o| o.acquired).unwrap();
        let assoc = winner.association.as_ref().expect("association persisted");
        assert_eq!(assoc.origin_conversation_id, "main-7");
        assert_eq!(assoc.review_id, reviews[0].review_id);

        // 双向可查：按原会话、按操作号、按会审 ID 均能查回同一条持久关联（V50A）
        let by_conv = lookup_review_launch_associations_at(ReviewAssociationLookupQueryDto {
            project_root: root.to_string_lossy().into_owned(),
            origin_conversation_id: Some("main-7".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(by_conv.len(), 1);
        assert_eq!(by_conv[0].operation_id, assoc.operation_id);

        let by_review = lookup_review_launch_associations_at(ReviewAssociationLookupQueryDto {
            project_root: root.to_string_lossy().into_owned(),
            review_id: Some(assoc.review_id.clone()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(by_review.len(), 1);
        assert_eq!(by_review[0].origin_conversation_id, "main-7");
    }

    #[test]
    fn i09_i10_and_v50b_blocks_unisolatable_scope_stale_material_missing_workspace_invalid_budget_and_write_failure() {
        let tmp = TempTestDir::new("v50b");
        let root = tmp.path();
        fs::create_dir_all(root.join("tables")).unwrap();
        let table_path = root.join("tables/table2.md");
        fs::write(&table_path, "v3 content").unwrap();
        let v3_sha = sha256_file_hex(&table_path).unwrap();

        // 1. I09：批准仅摘录，但第二席通道能读整项目且无法隔离 -> 暂停并提示更换通道，0 调用
        let mut req_i09 = base_approval(root, "desktop");
        req_i09.seats[1].can_read_whole_project = true;
        req_i09.seats[1].supports_excerpt_isolation = false;
        let out_i09 = claim_and_prepare_review_launch_at(req_i09).unwrap();
        assert!(out_i09.blocked && !out_i09.acquired);
        assert_eq!(out_i09.code, "scope_cannot_isolate");
        assert_eq!(out_i09.extra_expert_calls, 0);

        // 2. I10：授权对应表 2 v3，开工前换为 v4（及磁盘指纹变化） -> 旧批准不执行，返回差异，0 调用
        let mut req_i10 = base_approval(root, "desktop");
        req_i10.input_versions[0].approved_version = "v3".into();
        req_i10.input_versions[0].current_version = Some("v4".into());
        req_i10.input_versions[0].approved_sha256 = Some(v3_sha);
        fs::write(&table_path, "v4 updated content").unwrap();
        let out_i10 = claim_and_prepare_review_launch_at(req_i10).unwrap();
        assert!(out_i10.blocked && !out_i10.acquired);
        assert_eq!(out_i10.code, "material_version_changed");
        assert!(!out_i10.material_diffs.is_empty());
        assert_eq!(out_i10.extra_expert_calls, 0);

        // 3. M02 / V50B：指定工作区目录消失 -> 0 启动，不回退共享目录
        let mut req_ws = base_approval(root, "desktop");
        req_ws.workspace_dir = Some(root.join("vanished-worktree").to_string_lossy().into_owned());
        let out_ws = claim_and_prepare_review_launch_at(req_ws).unwrap();
        assert!(out_ws.blocked);
        assert_eq!(out_ws.code, "workspace_missing");
        assert_eq!(out_ws.extra_expert_calls, 0);

        // 4. M04：非法预算输入（-1、0.001、空串）不会解除花费限制放行
        for bad_raw in ["-1", "0.001", ""] {
            let mut req_budget = base_approval(root, "desktop");
            req_budget.budget_boundary.raw_budget_input = Some(bad_raw.into());
            let out_b = claim_and_prepare_review_launch_at(req_budget).unwrap();
            assert!(out_b.blocked);
            assert_eq!(out_b.code, "invalid_budget_guard");
            assert_eq!(out_b.extra_expert_calls, 0);
        }

        // 5. M05 / V50B：连接状态未知时不运行且不自动换连接
        let mut req_unknown = base_approval(root, "desktop");
        req_unknown.seats[0].connection_submit_state = Some("unknown".into());
        let out_unk = claim_and_prepare_review_launch_at(req_unknown).unwrap();
        assert!(out_unk.blocked);
        assert_eq!(out_unk.code, "unknown_connection_state");
        assert_eq!(out_unk.extra_expert_calls, 0);

        // 6. V50B：关联记录写入失败（将关联 JSON 路径占为目录触发落盘失败） -> 0 启动、0 会审
        let assoc_target = root.join(REVIEW_LAUNCH_ASSOCIATIONS_REL);
        fs::create_dir_all(&assoc_target).unwrap();
        let out_write_fail = claim_and_prepare_review_launch_at(base_approval(root, "desktop")).unwrap();
        assert!(out_write_fail.blocked && !out_write_fail.acquired);
        assert_eq!(out_write_fail.code, "ledger_write_failed");
        assert_eq!(out_write_fail.extra_expert_calls, 0);
        let reviews =
            super::super::review::list_independent_reviews_at(&root.to_string_lossy()).unwrap();
        assert_eq!(reviews.len(), 0);
    }
}
