//! 项目群：每步一位负责人、只读线程派生与群界面状态（docs/design-expert-roster.md §10 / P0）。
//!
//! 边界与红线：
//! - **只读现算**：线程完全从已有 `.ccode/rework/*.json` + `chain/<id>.json`、`step-rounds.jsonl`、
//!   `acceptance-log.jsonl`、`.ccode/checks/`、`help-wanted.md` 与 `assistant.jsonl` 派活记录派生；
//!   P0 不在项目目录里新建任何文件。
//! - **真实事实**：拿不到时间戳的一律返回 `None`，绝不补造；「在干活 / 等确认」由前端叠加
//!   `run-blocker.ts` 实时态，不在 Rust 另写一套。
//! - **出站脱敏**：负责人末尾回答、补料理由、人工请求、助手回音在离开 Rust 前一律过
//!   `crate::sessions::redact_sensitive_text`。
//! - **群界面状态**：收起的线程（留最近 50 件）、开场卡关闭状态与重启续跑忽略项存配置目录
//!   `project-assistant/<项目键>/group.json`，重启不丢、不污染项目仓。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::paths::{path_within, same_path};
use crate::project_assistant::{assistant_log_read_sync, project_dir, AssistantTurnDto};
use crate::projects::{read_acceptance_log_at, read_config_at, AcceptanceLogEntry, ProjectDto, StepDto};
use crate::research_record::{count_checks, read_checks_at, CheckCounts, CheckItem};
use crate::runs::{run_list_sync, RunDto};
use crate::sessions::{expand_tilde, now_iso, redact_sensitive_text};
use crate::step_loop::{list_reworks_at, read_rounds_at, stop_chain_at, ReworkDto, RoundStart};
use crate::workspaces::{
    db, light_health_map, list_human_task_states_at, list_workspaces_sync, LightWsHealth,
    WorkspaceDto,
};

const GROUP_STATE_FILE: &str = "group.json";
const GROUP_LOCK_FILE: &str = "group.lock";
/// 已收起线程与历史记录最多保留 50 件（§6.3 / 拍板第 74 条）
pub(crate) const ARCHIVED_THREAD_CAP: usize = 50;
/// 线程里负责人末尾回答的截断上限（字符）
const OWNER_REPLY_SNIPPET_CHARS: usize = 600;

static PROCESS_STARTED_AT: OnceLock<String> = OnceLock::new();

/// 在应用启动时记录当前进程启动时刻（用于 #70 重启后「上次离开前有 N 件待接着走」判定）
pub(crate) fn mark_process_started() {
    let _ = PROCESS_STARTED_AT.get_or_init(now_iso);
}

fn process_started_at() -> String {
    PROCESS_STARTED_AT.get_or_init(now_iso).clone()
}

// ===== 前端 DTO（全部 camelCase） =====

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupActionChipDto {
    pub label: String,
    /// step | file | thread | review | rework | tag
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

/// K14 交差固定三段（供项目群与手机工作台直接展示，评审操作留回电脑端）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandbackSummaryDto {
    pub did: String,
    pub needs_decision: String,
    pub downstream_impact: String,
    pub review_on_desktop: bool,
}

/// §17.8 定时职责在群里的线程摘要（如「文献雷达 · 12-02」，带所属成员头像与结果）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupScheduleThreadDto {
    pub schedule_id: String,
    pub schedule_name: String,
    pub skill: String,
    pub assignee_name: String,
    pub assignee_avatar: String,
    pub last_run_at: String,
    pub new_entries: Option<u32>,
    pub summary: String,
}

/// §17.5 群里研讨线程摘要（读自已有 .ccode/consults/*.json，只列每位一句结论，Mesa 不总结不投票）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupConsultMemberConclusionDto {
    pub name: String,
    pub agent: String,
    pub answered: bool,
    pub conclusion: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupConsultSummaryDto {
    pub id: String,
    pub title: String,
    pub question: String,
    pub updated_at: String,
    pub member_count: usize,
    pub answered_count: usize,
    pub same_family_warning: bool,
    pub conclusions: Vec<GroupConsultMemberConclusionDto>,
}

/// §8.1 负责人间问事折叠行（读自已有 project_mail）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerMailSummaryDto {
    pub pair_key: String,
    #[serde(default)]
    pub from_run: String,
    #[serde(default)]
    pub to_run: String,
    pub from_label: String,
    pub to_label: String,
    pub count: usize,
    pub held: bool,
    pub latest_at: String,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupMemberDto {
    pub id: String,
    pub step_index: usize,
    pub step_n: u32,
    pub name: String,
    pub short_name: String,
    pub avatar: String,
    pub workspace_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    pub step_kind: String,
    /// lit | data | write | other
    pub kind_group: String,
    /// idle | open | review | conflict | failed | saved | archived
    pub state: String,
    pub state_label: String,
    pub saved: bool,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale_upstream: Option<String>,
    pub checks_passed: usize,
    pub checks_blocked: usize,
    pub checks_needs_human: usize,
    pub help_open: usize,
    pub human_done: usize,
    pub human_total: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_label: Option<String>,
    pub expected_artifacts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    pub has_uncommitted: bool,
    pub ahead: u32,
    /// P1b：本步待办箱当前 pending 件数
    #[serde(default)]
    pub inbox_pending_count: usize,
    /// P1b / 拍板第 64 条：工位事实计数（交了几轮 / 原样保存 / 退回 / 核验拦下）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fact_stats: Option<crate::owner_inbox::OwnerFactStatsDto>,
    /// P2 / K14：待评审时的交差固定三段（做了什么 / 要你定的 / 影响下游），手机端直接读，评审留回电脑端
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handback_summary: Option<HandbackSummaryDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupThreadStepDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_n: Option<u32>,
    pub step_name: String,
    pub short_name: String,
    pub avatar: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_label: Option<String>,
    /// done | review | active | queued | skipped | stopped | failed
    pub status: String,
    pub status_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_at: Option<String>,
    pub checks_passed: usize,
    pub checks_blocked: usize,
    pub checks_needs_human: usize,
    pub saved_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupTimelineItemDto {
    pub id: String,
    /// action | owner_reply | mesa_check | assistant_note
    pub kind: String,
    /// 真实时间戳；拿不到时保持 None，绝不补造
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// mesa | you | assistant | owner
    pub actor: String,
    pub actor_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_n: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verb: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chips: Vec<GroupActionChipDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_passed: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_blocked: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_needs_human: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupThreadSummaryDto {
    pub id: String,
    /// rework | dispatch
    pub source: String,
    pub source_label: String,
    pub title: String,
    pub reason: String,
    pub initiator: String,
    pub auth_basis: String,
    /// active | review | done | stopped | closed | failed
    pub status: String,
    pub status_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    pub steps: Vec<GroupThreadStepDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_action: Option<GroupTimelineItemDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    pub mixed_round: bool,
    pub closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<String>,
    pub can_stop: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_step_n: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rework_rel_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupThreadDetailDto {
    pub summary: GroupThreadSummaryDto,
    pub topics: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clues: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<u32>,
    pub reads: Vec<String>,
    pub related_files: Vec<String>,
    pub timeline: Vec<GroupTimelineItemDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupTodoItemDto {
    pub id: String,
    /// review | conflict | help | failed | resume | human
    pub kind: String,
    pub priority: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_n: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_short_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_title: Option<String>,
    pub title: String,
    pub detail: String,
    pub action_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupPendingResumeDto {
    pub key: String,
    pub thread_id: String,
    pub thread_title: String,
    pub from_step: String,
    pub next_step: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step_n: Option<u32>,
    pub saved_at: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroupOverviewDto {
    pub project_root: String,
    pub project_name: String,
    pub has_pipeline: bool,
    pub is_legacy_project: bool,
    pub welcome_dismissed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    pub settings: Vec<String>,
    pub members: Vec<GroupMemberDto>,
    pub active_threads: Vec<GroupThreadSummaryDto>,
    pub archived_threads: Vec<GroupThreadSummaryDto>,
    pub todos: Vec<GroupTodoItemDto>,
    pub pending_resumes: Vec<GroupPendingResumeDto>,
    pub active_count: usize,
    pub todo_count: usize,
    /// P2：授权清单是否已配置（老项目未配置时为 false，群里出一次激活建议卡）
    #[serde(default)]
    pub delegation_configured: bool,
    /// P2：项目群「暂停自动」总开关
    #[serde(default)]
    pub delegation_paused: bool,
    /// P2：清单外或撞封顶、待人批准的补料/委派单
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_orders: Vec<crate::delegation::PendingOrderDto>,
    /// P2 / 拍板第 64 条：连续 3 次原样批准后建议放开的授权项
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delegation_promotions: Vec<crate::delegation::DelegationPromotionDto>,
    /// P2 / §8.1：负责人间问事折叠摘要行
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub peer_mail_summaries: Vec<PeerMailSummaryDto>,
    /// P4 / §17.5：群里发起的只读研讨线程卡列表（读自 .ccode/consults/）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub consult_threads: Vec<GroupConsultSummaryDto>,
    /// P4 / §17.7：本项目已请的顾问与流程外专家（.ccode/experts/*.md）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub experts: Vec<crate::experts::ExpertDto>,
    /// P5 / §17.7 & §26.4：流程外专家单路任务与助手的活（assistant#work）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub specialist_tasks: Vec<crate::experts::SpecialistTaskDto>,
    /// P5 / §17.8：挂到成员的定时职责最近动态（如文献雷达命中）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub schedule_threads: Vec<GroupScheduleThreadDto>,
}

// ===== 群界面状态持久化（配置目录 project-assistant/<项目键>/group.json） =====

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct ClosedThreadRecord {
    id: String,
    closed_at: String,
    reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct GroupUiState {
    welcome_dismissed: bool,
    closed_threads: Vec<ClosedThreadRecord>,
    dismissed_resumes: Vec<String>,
}

fn read_ui_state(project_root: &str) -> GroupUiState {
    let Ok(dir) = project_dir(project_root) else {
        return GroupUiState::default();
    };
    fs::read_to_string(dir.join(GROUP_STATE_FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn update_ui_state<R>(
    project_root: &str,
    f: impl FnOnce(&mut GroupUiState) -> R,
) -> Result<R, String> {
    let dir = project_dir(project_root)?;
    fs::create_dir_all(&dir).map_err(|e| format!("建群状态目录失败：{e}"))?;
    let _lock = crate::storage::lock_at(&dir.join(GROUP_LOCK_FILE))?;
    let path = dir.join(GROUP_STATE_FILE);
    let mut state: GroupUiState = fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let out = f(&mut state);
    if state.closed_threads.len() > ARCHIVED_THREAD_CAP {
        let drop = state.closed_threads.len() - ARCHIVED_THREAD_CAP;
        state.closed_threads.drain(..drop);
    }
    if state.dismissed_resumes.len() > 200 {
        let drop = state.dismissed_resumes.len() - 200;
        state.dismissed_resumes.drain(..drop);
    }
    let bytes = serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?;
    crate::storage::atomic_write(&path, &bytes, true)?;
    Ok(out)
}

// ===== 步骤短名、防撞头像与 stepKind 镜像（与 src/project-group.ts & src/step-kind.ts 同口径） =====

pub(crate) fn short_step_name(name: &str) -> String {
    let trimmed = name.trim();
    match trimmed {
        "文献检索与筛选" => return "检索".into(),
        "文献精读与笔记" | "精读与研究空白" => return "精读".into(),
        "综述大纲" | "论文大纲" => return "大纲".into(),
        "综述初稿" | "论文初稿" => return "初稿".into(),
        "润色与定稿" | "润色与投稿准备" | "格式与定稿" | "定稿导出" => return "定稿".into(),
        "实验设计" => return "设计".into(),
        "实验执行" => return "实验".into(),
        "结果分析" | "结果分析与章节" => return "分析".into(),
        "数据登记与检查" => return "登记".into(),
        "清洗与整理" => return "清洗".into(),
        "探索性分析" => return "探索".into(),
        "分析报告" => return "报告".into(),
        "开题报告与综述" => return "开题".into(),
        "研究方法" => return "方法".into(),
        "期刊格式适配" => return "格式".into(),
        "投稿材料" => return "材料".into(),
        "搭建骨架" => return "骨架".into(),
        "章节写作" => return "写作".into(),
        "编译与排错" => return "编译".into(),
        _ => {}
    }
    if let Some(rest) = trimmed.strip_prefix("审稿意见回复（第") {
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            return format!("返修{digits}");
        }
        return "返修".into();
    }
    if trimmed.starts_with("审稿意见回复") {
        return "返修".into();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        trimmed.to_string()
    } else {
        chars.into_iter().take(4).collect()
    }
}

/// 为同一项目内的步骤分配互不撞字的单字头像（与前端 assignMemberAvatars 镜像）
pub(crate) fn assign_avatars(steps: &[(String, String)]) -> Vec<String> {
    let mut used: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(steps.len());
    for (idx, (short, full)) in steps.iter().enumerate() {
        let mut chosen: Option<String> = None;
        for ch in short.chars().chain(full.chars()) {
            if ch.is_whitespace() || matches!(ch, '（' | '）' | '(' | ')' | '·' | '-' | '_' | '/' | '与' | '和' | '的') {
                continue;
            }
            let cand = ch.to_string();
            if !used.contains(&cand) {
                chosen = Some(cand);
                break;
            }
        }
        let avatar = chosen.unwrap_or_else(|| format!("{}", idx + 1));
        used.insert(avatar.clone());
        out.push(avatar);
    }
    out
}

fn has_artifact(step: &StepDto, rel: &str) -> bool {
    step.expected_artifacts
        .iter()
        .any(|a| a.replace('\\', "/").trim_start_matches("./") == rel)
}

fn step_fills_any_slot(
    skills: &[String],
    anchors: &[&str],
    provides: &HashMap<String, Vec<String>>,
) -> bool {
    for sk in skills {
        if anchors.iter().any(|a| a == sk) {
            return true;
        }
        if let Some(prov) = provides.get(sk) {
            if prov.iter().any(|p| anchors.iter().any(|a| a == p)) {
                return true;
            }
        }
    }
    false
}

/// 与 `src/step-kind.ts::stepKind` 严格同口径（拍板第 74 条）
pub(crate) fn step_kind(step: &StepDto, provides: &HashMap<String, Vec<String>>) -> &'static str {
    let has = |anchors: &[&str]| step_fills_any_slot(&step.skills, anchors, provides);
    if has(&["lit-search"]) {
        return "search";
    }
    if has(&["lit-notes"]) {
        return "notes";
    }
    if has_artifact(step, "outline.md") {
        return "outline";
    }
    if has(&["data-clean"]) {
        return "clean";
    }
    if has_artifact(step, "results/run-manifest.json") {
        return "experiment";
    }
    if has_artifact(step, "design.md") {
        return "design";
    }
    if has(&["bib-check"]) && has(&["quarto-render"]) {
        return "final";
    }
    if has(&["research-writing", "review-writing", "proposal-writer", "nsfc-grant-writer", "rebuttal-crafter"]) {
        return "writing";
    }
    if has(&["figure-forge", "data-eda", "origin-plot"]) {
        return "analysis";
    }
    if has(&["bib-check"]) {
        return "writing";
    }
    "other"
}

fn kind_group(kind: &str) -> &'static str {
    match kind {
        "search" | "notes" | "outline" => "lit",
        "clean" | "design" | "experiment" | "analysis" => "data",
        "writing" | "final" => "write",
        _ => "other",
    }
}

// ===== 辅助函数 =====

fn clip(text: &str, max_chars: usize) -> String {
    let t = text.trim();
    if t.chars().count() <= max_chars {
        return t.to_string();
    }
    let mut s: String = t.chars().take(max_chars).collect();
    s.push('…');
    s
}

fn agent_display(agent: &str) -> String {
    crate::agent_specs::agent_spec(agent)
        .map(|s| s.display_name.to_string())
        .unwrap_or_else(|| agent.to_string())
}

fn ts_ge(a: &str, b: &str) -> bool {
    match (
        chrono::DateTime::parse_from_rfc3339(a).ok(),
        chrono::DateTime::parse_from_rfc3339(b).ok(),
    ) {
        (Some(ta), Some(tb)) => ta >= tb,
        _ => a >= b,
    }
}

fn ts_le(a: &str, b: &str) -> bool {
    match (
        chrono::DateTime::parse_from_rfc3339(a).ok(),
        chrono::DateTime::parse_from_rfc3339(b).ok(),
    ) {
        (Some(ta), Some(tb)) => ta <= tb,
        _ => a <= b,
    }
}

fn format_duration_between(start: Option<&str>, end: Option<&str>) -> Option<String> {
    let s = chrono::DateTime::parse_from_rfc3339(start?).ok()?;
    let e = chrono::DateTime::parse_from_rfc3339(end?).ok()?;
    let secs = (e - s).num_seconds();
    if secs < 0 {
        return None;
    }
    if secs < 60 {
        Some(format!("{secs} 秒"))
    } else if secs < 3600 {
        Some(format!("{} 分钟", secs / 60))
    } else {
        let h = secs / 3600;
        let m = (secs % 3600) / 60;
        if m == 0 {
            Some(format!("{h} 小时"))
        } else {
            Some(format!("{h} 小时 {m} 分"))
        }
    }
}

fn is_app_crash_close(run: &RunDto) -> bool {
    let reason = run.close_reason.as_deref().unwrap_or("");
    reason == "app_exit"
        || reason == "app_crash"
        || reason.contains("应用上次异常退出")
        || reason.contains("Run 未能正常收尾")
        || (run.status == "failed" && run.exit_code.is_none() && reason.is_empty())
}

fn run_failure_text(run: &RunDto) -> String {
    if is_app_crash_close(run) {
        return "Mesa 上次异常退出导致运行中断".into();
    }
    if let Some(reason) = run.close_reason.as_deref().filter(|s| !s.trim().is_empty()) {
        return redact_sensitive_text(reason);
    }
    if let Some(code) = run.exit_code {
        return format!("退出码 {code}");
    }
    "运行失败".into()
}

fn latest_unresolved_failure(
    runs: &[RunDto],
    worktree_path: &str,
    merged_at: Option<&str>,
) -> Option<String> {
    let hit = runs
        .iter()
        .filter(|r| !r.internal && path_within(&r.isolation_path, worktree_path))
        .max_by(|a, b| a.created_at.cmp(&b.created_at))?;
    if hit.status != "failed" || is_app_crash_close(hit) {
        return None;
    }
    if let Some(saved) = merged_at {
        if ts_le(&hit.created_at, saved) {
            return None;
        }
    }
    Some(run_failure_text(hit))
}

fn help_open_items_at(dir: &Path) -> Vec<crate::help_requests::HelpItemDto> {
    fs::read_to_string(dir.join(".ccode").join("help-wanted.md"))
        .map(|t| {
            crate::help_requests::parse_items(&t)
                .into_iter()
                .filter(|i| i.answer.is_none())
                .collect()
        })
        .unwrap_or_default()
}

fn resolve_connection_label(
    step_name: &str,
    project: Option<&ProjectDto>,
    profiles: &[crate::profiles::Profile],
) -> Option<String> {
    let proj = project?;
    let slot = format!("step:{step_name}");
    if let Some(binding) = proj.task_bindings.get(&slot) {
        if let Some(p) = profiles.iter().find(|p| p.id == binding.profile) {
            let model = binding
                .model
                .as_deref()
                .filter(|m| !m.trim().is_empty())
                .or_else(|| p.models.first().map(String::as_str));
            return Some(match model {
                Some(m) => format!("{} · {m}", agent_display(&p.agent)),
                None => format!("{} · {}", agent_display(&p.agent), p.name),
            });
        }
    }
    if let Some(agent) = proj.default_agent.as_deref().filter(|a| !a.trim().is_empty()) {
        let model = proj.default_models.get(agent).map(String::as_str);
        return Some(match model {
            Some(m) if !m.trim().is_empty() => format!("{} · {m}", agent_display(agent)),
            _ => agent_display(agent),
        });
    }
    None
}

fn check_summary_text(counts: CheckCounts, saved_files: Option<usize>, suffix: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(n) = saved_files {
        if n > 0 {
            parts.push(format!("带回 {n} 份文件"));
        }
    }
    let total = counts.passed + counts.blocked + counts.needs_human;
    if total > 0 {
        if counts.blocked == 0 && counts.needs_human == 0 {
            parts.push(format!("核验 {} 条全部通过", counts.passed));
        } else {
            let mut seg = Vec::new();
            if counts.passed > 0 {
                seg.push(format!("通过 {}", counts.passed));
            }
            if counts.blocked > 0 {
                seg.push(format!("拦下 {}", counts.blocked));
            }
            if counts.needs_human > 0 {
                seg.push(format!("待判断 {}", counts.needs_human));
            }
            parts.push(format!("核验 {}", seg.join(" / ")));
        }
    }
    if !suffix.is_empty() {
        parts.push(suffix.to_string());
    }
    if parts.is_empty() {
        "已核对当前工作区状态".into()
    } else {
        parts.join("；")
    }
}

fn latest_check_at(items: &[CheckItem]) -> Option<String> {
    items
        .iter()
        .map(|i| i.at.trim())
        .filter(|s| !s.is_empty())
        .max()
        .map(String::from)
}

fn save_matches_workspace(entry: &AcceptanceLogEntry, ws_id: Option<&str>, ws_name: &str) -> bool {
    if entry.kind != crate::review_contract::KIND_PIPELINE_MERGE {
        return false;
    }
    if let Some(id) = ws_id {
        if entry.scene_ref.as_deref() == Some(id) {
            return true;
        }
    }
    if !ws_name.is_empty() {
        if entry.goal_name == ws_name || entry.goal_name.starts_with(&format!("{ws_name} / ")) {
            return true;
        }
    }
    false
}

/// 在工作区 runs 中找该步对应时间窗口里最近一次有会话 id 的 Run，提取结尾回答（已脱敏）
fn find_owner_reply_for_window(
    runs: &[RunDto],
    worktree_path: Option<&str>,
    after: Option<&str>,
    until: Option<&str>,
    scan: Option<&crate::sessions::ScanResult>,
) -> Option<(String, Option<String>, Option<String>)> {
    let wt = worktree_path?;
    let scan = scan?;
    let hit = runs
        .iter()
        .filter(|r| !r.internal && r.session_id.is_some() && path_within(&r.isolation_path, wt))
        .filter(|r| after.is_none_or(|a| ts_ge(&r.created_at, a) || r.closed_at.as_deref().is_some_and(|c| ts_ge(c, a))))
        .filter(|r| until.is_none_or(|u| ts_le(&r.created_at, u)))
        .max_by(|a, b| a.created_at.cmp(&b.created_at))?;
    let (snippet, when) = crate::peek::last_reply_snippet(hit, scan, OWNER_REPLY_SNIPPET_CHARS)?;
    let redacted = redact_sensitive_text(&snippet);
    let model_label = Some(agent_display(&hit.agent));
    Some((redacted, when, model_label))
}

fn collect_window_sessions(
    runs: &[RunDto],
    worktree_path: Option<&str>,
    after: Option<&str>,
    until: Option<&str>,
) -> Vec<(String, String)> {
    let Some(wt) = worktree_path else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for r in runs {
        if r.internal || !path_within(&r.isolation_path, wt) {
            continue;
        }
        let Some(sid) = r.session_id.as_deref() else {
            continue;
        };
        if after.is_some_and(|a| !ts_ge(&r.created_at, a) && r.closed_at.as_deref().is_none_or(|c| !ts_ge(c, a))) {
            continue;
        }
        if until.is_some_and(|u| !ts_le(&r.created_at, u)) {
            continue;
        }
        let pair = (r.agent.clone(), sid.to_string());
        if !out.contains(&pair) {
            out.push(pair);
        }
    }
    out
}

fn archived_checks_for_run(root: &Path, run_id: &str) -> Vec<CheckItem> {
    if run_id.trim().is_empty() {
        return Vec::new();
    }
    let path = root.join(".ccode").join("checks").join("runs").join(format!("{run_id}.jsonl"));
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|l| serde_json::from_str::<CheckItem>(l.trim()).ok())
        .collect()
}

// ===== 核心数据快照（便于测试注入，无隐式状态） =====

struct Snapshot {
    root_str: String,
    root: PathBuf,
    project: Option<ProjectDto>,
    cfg: crate::projects::ProjectConfigDto,
    workspaces: Vec<WorkspaceDto>,
    runs: Vec<RunDto>,
    reworks: Vec<ReworkDto>,
    rounds: Vec<RoundStart>,
    acceptances: Vec<AcceptanceLogEntry>,
    assistant_turns: Vec<AssistantTurnDto>,
    ui_state: GroupUiState,
    profiles: Vec<crate::profiles::Profile>,
    provides: HashMap<String, Vec<String>>,
    human_states: Vec<crate::workspaces::HumanTaskStateDto>,
    process_started_at: String,
}

/// K14：从负责人末尾回答解析「做了什么 / 要你定的 / 影响下游」固定三段（供项目群与手机端展示，评审留回电脑端）
pub(crate) fn parse_handback_summary(reply: &str) -> HandbackSummaryDto {
    let clean = redact_sensitive_text(reply);
    let mut did = String::new();
    let mut needs = String::new();
    let mut impact = String::new();
    let mut cur = 0u8; // 1=did, 2=needs, 3=impact

    for raw in clean.lines() {
        let line = raw.trim().trim_start_matches(|c: char| matches!(c, '#' | '*' | '-' | '•' | ' '));
        let strip_label = |s: &str, keys: &[&str]| -> Option<String> {
            for k in keys {
                if let Some(rest) = s.strip_prefix(k) {
                    let v = rest.trim_start_matches(|c: char| matches!(c, '：' | ':' | '*' | ' '));
                    return Some(v.trim().to_string());
                }
            }
            None
        };
        if let Some(v) = strip_label(line, &["做了什么", "本轮做了什么", "已完成"]) {
            cur = 1;
            if !v.is_empty() {
                did = v;
            }
            continue;
        }
        if let Some(v) = strip_label(line, &["要你定的", "需要你定", "待你拍板", "待确认"]) {
            cur = 2;
            if !v.is_empty() {
                needs = v;
            }
            continue;
        }
        if let Some(v) = strip_label(line, &["影响下游", "下游影响", "影响后续"]) {
            cur = 3;
            if !v.is_empty() {
                impact = v;
            }
            continue;
        }
        if !line.is_empty() {
            let target = match cur {
                1 => &mut did,
                2 => &mut needs,
                3 => &mut impact,
                _ => continue,
            };
            if target.is_empty() {
                *target = line.to_string();
            } else if target.chars().count() < 140 {
                target.push('；');
                target.push_str(line);
            }
        }
    }

    if did.is_empty() {
        did = clip(&clean, 140);
    }
    if needs.is_empty() {
        needs = "无".into();
    }
    if impact.is_empty() {
        impact = "无".into();
    }
    HandbackSummaryDto {
        did: clip(&did, 160),
        needs_decision: clip(&needs, 160),
        downstream_impact: clip(&impact, 160),
        review_on_desktop: true,
    }
}

/// §8.1：把同项目近期负责人间传话按双向对折叠为群里的一行摘要（不把大段私聊倾倒进群里）
fn build_peer_mail_summaries(root: &Path, runs: &[RunDto]) -> Vec<PeerMailSummaryDto> {
    let mails = crate::project_mail::collect(root, runs);
    let mut grouped: HashMap<String, Vec<&crate::project_mail::MailDto>> = HashMap::new();
    for m in &mails {
        if m.from_run == crate::project_mail::FROM_YOU || m.status == "withdrawn" {
            continue;
        }
        let key = crate::project_mail::pair_key(&m.from_run, &m.to_run);
        grouped.entry(key).or_default().push(m);
    }
    let mut out: Vec<PeerMailSummaryDto> = grouped
        .into_iter()
        .filter_map(|(pair_key, list)| {
            let latest = list.first()?;
            let held = list.iter().any(|m| m.held);
            Some(PeerMailSummaryDto {
                pair_key,
                from_run: latest.from_run.clone(),
                to_run: latest.to_run.clone(),
                from_label: latest.from_label.clone(),
                to_label: latest.to_label.clone(),
                count: list.len(),
                held,
                latest_at: latest.at.clone(),
                preview: clip(&latest.text, 80),
            })
        })
        .collect();
    out.sort_by(|a, b| b.latest_at.cmp(&a.latest_at));
    out.truncate(12);
    out
}

/// §17.5：从项目 .ccode/consults/ 派生群里的只读研讨线程摘要卡（只列每位成员一句结论，Mesa 不总结不投票）
fn build_group_consult_summaries(root: &Path) -> Vec<GroupConsultSummaryDto> {
    let summaries = crate::consult::list_at(root);
    let mut out = Vec::new();
    for s in summaries.into_iter().take(8) {
        let Ok(full) = crate::consult::read_at(root, &s.id) else {
            continue;
        };
        let mut seen_families: HashSet<String> = HashSet::new();
        let mut same_family_warning = false;
        for m in &full.meta.members {
            let fam = m
                .family
                .as_deref()
                .filter(|f| !f.trim().is_empty())
                .unwrap_or(&m.agent)
                .to_ascii_lowercase();
            if !seen_families.insert(fam) {
                same_family_warning = true;
            }
        }
        let mut conclusions = Vec::new();
        let mut answered_count = 0usize;
        for m in &full.meta.members {
            let latest_msg = full
                .messages
                .iter()
                .rev()
                .find(|msg| msg.member.as_deref() == Some(m.id.as_str()) && msg.status == "ok");
            let answered = latest_msg.is_some();
            if answered {
                answered_count += 1;
            }
            let snippet = latest_msg
                .map(|msg| {
                    let raw = msg
                        .conclusion
                        .as_deref()
                        .filter(|c| !c.trim().is_empty())
                        .unwrap_or(&msg.text);
                    clip(&redact_sensitive_text(raw), 90)
                })
                .unwrap_or_else(|| "尚未回答".into());
            conclusions.push(GroupConsultMemberConclusionDto {
                name: m.name.clone(),
                agent: m.agent.clone(),
                answered,
                conclusion: snippet,
            });
        }
        out.push(GroupConsultSummaryDto {
            id: full.meta.id,
            title: redact_sensitive_text(&full.meta.title),
            question: clip(&redact_sensitive_text(&full.meta.question), 140),
            updated_at: s.updated_at,
            member_count: full.meta.members.len(),
            answered_count,
            same_family_warning,
            conclusions,
        });
    }
    out
}

/// §17.8：汇总本项目定时任务的最近一次有效运行，归属到对应步骤负责人（lit-watch 默认归检索负责人）
fn build_group_schedule_threads(
    project_root: &str,
    members: &[GroupMemberDto],
) -> Vec<GroupScheduleThreadDto> {
    let schedules = crate::scheduler::list_schedules_for_project_sync(project_root);
    let mut out = Vec::new();
    for sc in schedules {
        let Some(rec) = sc
            .history
            .iter()
            .find(|r| r.status == "ok" && !r.noop)
        else {
            continue;
        };
        let member = if let Some(ls) = sc.linked_step.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let clean = ls.strip_prefix("step:").unwrap_or(ls);
            members
                .iter()
                .find(|m| m.name == clean || m.workspace_name == clean || m.short_name == clean)
        } else if sc.skill == "lit-watch" {
            members.iter().find(|m| m.step_kind == "search")
        } else {
            None
        };
        let (assignee_name, assignee_avatar) = member
            .map(|m| (m.short_name.clone(), m.avatar.clone()))
            .unwrap_or_else(|| ("项目助手".into(), "助".into()));
        out.push(GroupScheduleThreadDto {
            schedule_id: sc.id,
            schedule_name: redact_sensitive_text(&sc.name),
            skill: sc.skill,
            assignee_name,
            assignee_avatar,
            last_run_at: rec.at.clone(),
            new_entries: rec.new_entries,
            summary: clip(&redact_sensitive_text(&rec.summary), 140),
        });
    }
    out.sort_by(|a, b| b.last_run_at.cmp(&a.last_run_at));
    out.truncate(8);
    out
}

fn load_snapshot(project_root: &str, process_started_override: Option<String>) -> Result<Snapshot, String> {
    let root_str = expand_tilde(project_root.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        return Err("项目文件夹不存在".into());
    }
    let project = db()
        .ok()
        .and_then(|conn| crate::projects::list_projects_in(&conn).ok())
        .and_then(|list| list.into_iter().find(|p| same_path(&p.path, &root_str)));
    let cfg = read_config_at(&root).config;
    let workspaces: Vec<WorkspaceDto> = list_workspaces_sync()
        .unwrap_or_default()
        .into_iter()
        .filter(|w| same_path(&w.repo_path, &root_str))
        .collect();
    let runs = run_list_sync(Some(root_str.clone())).unwrap_or_default();
    let provides: HashMap<String, Vec<String>> = crate::skills::list_skills_sync()
        .into_iter()
        .filter(|s| !s.provides.is_empty())
        .map(|s| (s.name, s.provides))
        .collect();
    // P2：汇总各步骤工作区 `.ccode/local/outbox-rework.jsonl`，按授权清单自动发单或转入待批单
    let _ = crate::delegation::collect_outbox_reworks_at(&root, &workspaces, &provides, None);
    let reworks = list_reworks_at(&root);
    let rounds = read_rounds_at(&root);
    let acceptances = read_acceptance_log_at(&root);
    let assistant_turns = assistant_log_read_sync(&root_str).unwrap_or_default();
    let ui_state = read_ui_state(&root_str);
    let profiles = crate::profiles::ProfileStore::existing()
        .and_then(|s| s.list().ok())
        .unwrap_or_default();
    let human_states = list_human_task_states_at(&root);
    let _ = crate::owner_inbox::sync_new_fulltext_at(&root);

    Ok(Snapshot {
        root_str,
        root,
        project,
        cfg,
        workspaces,
        runs,
        reworks,
        rounds,
        acceptances,
        assistant_turns,
        ui_state,
        profiles,
        provides,
        human_states,
        process_started_at: process_started_override.unwrap_or_else(process_started_at),
    })
}

fn build_members(
    snap: &Snapshot,
    health_map: &HashMap<String, LightWsHealth>,
    scan: Option<&crate::sessions::ScanResult>,
) -> Vec<GroupMemberDto> {
    let pairs: Vec<(String, String)> = snap
        .cfg
        .steps
        .iter()
        .map(|s| (short_step_name(&s.name), s.name.clone()))
        .collect();
    let avatars = assign_avatars(&pairs);

    snap.cfg
        .steps
        .iter()
        .enumerate()
        .map(|(idx, step)| {
            let step_n = (idx + 1) as u32;
            let short_name = pairs[idx].0.clone();
            let avatar = avatars[idx].clone();
            let kind = step_kind(step, &snap.provides);
            let group = kind_group(kind);
            let active = snap
                .workspaces
                .iter()
                .find(|w| w.name == step.workspace_name && w.status != "archived");
            let archived_merged = if active.is_none() {
                snap.workspaces
                    .iter()
                    .find(|w| w.name == step.workspace_name && w.status == "archived" && w.merged_at.is_some())
            } else {
                None
            };
            let mandatory_humans: Vec<_> = snap
                .human_states
                .iter()
                .filter(|h| h.step == step.name && !h.optional)
                .collect();
            let human_total = mandatory_humans.len();
            let human_done = mandatory_humans.iter().filter(|h| h.done).count();
            let connection_label = resolve_connection_label(&step.name, snap.project.as_ref(), &snap.profiles);

            if let Some(ws) = active {
                let health = health_map.get(&ws.id);
                let failure = latest_unresolved_failure(&snap.runs, &ws.worktree_path, ws.merged_at.as_deref());
                let conflict = health.and_then(|h| h.conflict).unwrap_or(false);
                let ahead = health.map(|h| h.ahead).unwrap_or(0);
                let uncommitted = health.map(|h| h.uncommitted).unwrap_or(false);
                let is_saved = ws.merged_at.is_some() && ahead == 0 && !conflict;
                let checks = if is_saved {
                    CheckCounts::default()
                } else {
                    count_checks(&read_checks_at(Path::new(&ws.worktree_path)).items)
                };
                let help_open = help_open_items_at(Path::new(&ws.worktree_path)).len();
                let (state, state_label) = if conflict {
                    ("conflict", "有冲突")
                } else if is_saved {
                    ("saved", "已保存")
                } else if failure.is_some() {
                    ("failed", "出错")
                } else if ahead > 0 {
                    ("review", "等你审")
                } else if uncommitted {
                    ("open", "有未提交改动")
                } else {
                    ("open", "进行中")
                };
                let step_key = crate::owner_inbox::step_key_for(step);
                let inbox_pending_count = crate::owner_inbox::read_inbox_at(&snap.root, &step_key)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|i| i.status == "pending")
                    .count();
                let fact_stats = Some(crate::owner_inbox::compute_owner_fact_stats_at(
                    &snap.root,
                    step,
                    ahead,
                ));
                let handback_summary = if ahead > 0 {
                    find_owner_reply_for_window(&snap.runs, Some(&ws.worktree_path), None, None, scan)
                        .map(|(reply, _, _)| parse_handback_summary(&reply))
                } else {
                    None
                };
                GroupMemberDto {
                    id: format!("step:{}", step.workspace_name),
                    step_index: idx,
                    step_n,
                    name: step.name.clone(),
                    short_name,
                    avatar,
                    workspace_name: step.workspace_name.clone(),
                    workspace_id: Some(ws.id.clone()),
                    worktree_path: Some(ws.worktree_path.clone()),
                    step_kind: kind.into(),
                    kind_group: group.into(),
                    state: state.into(),
                    state_label: state_label.into(),
                    saved: is_saved,
                    archived: false,
                    merged_at: ws.merged_at.clone(),
                    stale_upstream: ws.stale_upstream.clone(),
                    checks_passed: checks.passed,
                    checks_blocked: checks.blocked,
                    checks_needs_human: checks.needs_human,
                    help_open,
                    human_done,
                    human_total,
                    connection_label,
                    expected_artifacts: step.expected_artifacts.clone(),
                    failure,
                    has_uncommitted: uncommitted,
                    ahead,
                    inbox_pending_count,
                    fact_stats,
                    handback_summary,
                }
            } else if let Some(arch) = archived_merged {
                let step_key = crate::owner_inbox::step_key_for(step);
                let inbox_pending_count = crate::owner_inbox::read_inbox_at(&snap.root, &step_key)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|i| i.status == "pending")
                    .count();
                let fact_stats = Some(crate::owner_inbox::compute_owner_fact_stats_at(
                    &snap.root,
                    step,
                    0,
                ));
                GroupMemberDto {
                    id: format!("step:{}", step.workspace_name),
                    step_index: idx,
                    step_n,
                    name: step.name.clone(),
                    short_name,
                    avatar,
                    workspace_name: step.workspace_name.clone(),
                    workspace_id: Some(arch.id.clone()),
                    worktree_path: None,
                    step_kind: kind.into(),
                    kind_group: group.into(),
                    state: "archived".into(),
                    state_label: "已保存".into(),
                    saved: true,
                    archived: true,
                    merged_at: arch.merged_at.clone(),
                    stale_upstream: None,
                    checks_passed: 0,
                    checks_blocked: 0,
                    checks_needs_human: 0,
                    help_open: 0,
                    human_done,
                    human_total,
                    connection_label,
                    expected_artifacts: step.expected_artifacts.clone(),
                    failure: None,
                    has_uncommitted: false,
                    ahead: 0,
                    inbox_pending_count,
                    fact_stats,
                    handback_summary: None,
                }
            } else {
                let saved = step.seed_complete;
                let step_key = crate::owner_inbox::step_key_for(step);
                let inbox_pending_count = crate::owner_inbox::read_inbox_at(&snap.root, &step_key)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|i| i.status == "pending")
                    .count();
                let fact_stats = Some(crate::owner_inbox::compute_owner_fact_stats_at(
                    &snap.root,
                    step,
                    0,
                ));
                GroupMemberDto {
                    id: format!("step:{}", step.workspace_name),
                    step_index: idx,
                    step_n,
                    name: step.name.clone(),
                    short_name,
                    avatar,
                    workspace_name: step.workspace_name.clone(),
                    workspace_id: None,
                    worktree_path: None,
                    step_kind: kind.into(),
                    kind_group: group.into(),
                    state: if saved { "saved" } else { "idle" }.into(),
                    state_label: if saved { "已完成" } else { "" }.into(),
                    saved,
                    archived: false,
                    merged_at: None,
                    stale_upstream: None,
                    checks_passed: 0,
                    checks_blocked: 0,
                    checks_needs_human: 0,
                    help_open: 0,
                    human_done,
                    human_total,
                    connection_label,
                    expected_artifacts: step.expected_artifacts.clone(),
                    failure: None,
                    has_uncommitted: false,
                    ahead: 0,
                    inbox_pending_count,
                    fact_stats,
                    handback_summary: None,
                }
            }
        })
        .collect()
}

fn find_member<'a>(
    members: &'a [GroupMemberDto],
    step_name: &str,
    workspace_name: Option<&str>,
    step_n: Option<u32>,
) -> Option<&'a GroupMemberDto> {
    if let Some(n) = step_n {
        if let Some(m) = members.iter().find(|m| m.step_n == n) {
            return Some(m);
        }
    }
    if !step_name.trim().is_empty() {
        if let Some(m) = members.iter().find(|m| m.name == step_name) {
            return Some(m);
        }
    }
    if let Some(wsn) = workspace_name.filter(|s| !s.trim().is_empty()) {
        if let Some(m) = members.iter().find(|m| m.workspace_name == wsn) {
            return Some(m);
        }
    }
    None
}

struct DerivedThread {
    detail: GroupThreadDetailDto,
    pending_resume: Option<GroupPendingResumeDto>,
}

fn derive_rework_thread(
    snap: &Snapshot,
    members: &[GroupMemberDto],
    rework: &ReworkDto,
    closed_map: &HashMap<&str, &ClosedThreadRecord>,
    scan: Option<&crate::sessions::ScanResult>,
    include_full_timeline: bool,
) -> DerivedThread {
    let mut chain_names: Vec<String> = vec![rework.draft.to_step.clone()];
    for s in &rework.draft.chain {
        if !s.trim().is_empty() && !chain_names.iter().any(|x| x == s) {
            chain_names.push(s.clone());
        }
    }

    let title = if rework.draft.topics.is_empty() {
        format!("补料：{}", short_step_name(&rework.draft.to_step))
    } else if rework.draft.topics.len() == 1 {
        clip(&redact_sensitive_text(&rework.draft.topics[0]), 48)
    } else {
        format!(
            "{} 等 {} 项",
            clip(&redact_sensitive_text(&rework.draft.topics[0]), 36),
            rework.draft.topics.len()
        )
    };

    let from_member = find_member(members, &rework.draft.from_step, None, None);
    let initiator = if let Some(fm) = from_member {
        fm.short_name.clone()
    } else if !rework.draft.from_step.trim().is_empty() {
        short_step_name(&rework.draft.from_step)
    } else {
        "你".into()
    };

    let mut steps: Vec<GroupThreadStepDto> = Vec::with_capacity(chain_names.len());
    let mut timeline: Vec<GroupTimelineItemDto> = Vec::new();
    let mut related_files: Vec<String> = vec![rework.rel_path.clone()];
    let mut all_sessions: Vec<(String, String)> = Vec::new();
    let mut mixed_round = false;
    let mut latest_ts: Option<String> = Some(rework.sent_at.clone());
    let mut pending_resume: Option<GroupPendingResumeDto> = None;

    // 1. 发出补料单的动作行
    let to_short = find_member(
        members,
        &rework.draft.to_step,
        Some(&rework.draft.to_workspace_name),
        None,
    )
    .map(|m| m.short_name.clone())
    .unwrap_or_else(|| short_step_name(&rework.draft.to_step));
    let reason_clean = redact_sensitive_text(&rework.draft.reason);
    let topics_clean: Vec<String> = rework
        .draft
        .topics
        .iter()
        .map(|t| redact_sensitive_text(t))
        .collect();
    let mut init_chips = vec![
        GroupActionChipDto {
            label: to_short.clone(),
            kind: "step".into(),
            target: find_member(members, &rework.draft.to_step, Some(&rework.draft.to_workspace_name), None)
                .map(|m| m.step_n.to_string()),
        },
        GroupActionChipDto {
            label: format!("补料单 · {}", clip(&title, 20)),
            kind: "file".into(),
            target: Some(rework.rel_path.clone()),
        },
    ];
    if let Some(scale) = rework.draft.scale {
        init_chips.push(GroupActionChipDto {
            label: format!("约 {scale} 篇"),
            kind: "tag".into(),
            target: None,
        });
    }
    timeline.push(GroupTimelineItemDto {
        id: format!("{}:init", rework.id),
        kind: "action".into(),
        at: Some(rework.sent_at.clone()),
        actor: if from_member.is_some() { "owner" } else { "you" }.into(),
        actor_name: initiator.clone(),
        actor_avatar: from_member.map(|m| m.avatar.clone()),
        model_label: None,
        step_n: from_member.map(|m| m.step_n),
        verb: Some("发出补料单".into()),
        text: if reason_clean.is_empty() {
            topics_clean.join("、")
        } else {
            format!("{}（{}）", topics_clean.join("、"), clip(&reason_clean, 140))
        },
        chips: init_chips,
        checks_passed: None,
        checks_blocked: None,
        checks_needs_human: None,
    });

    let mut prev_saved_at: Option<String> = None;
    let mut prev_short: Option<String> = None;

    for (idx, step_name) in chain_names.iter().enumerate() {
        let member = find_member(
            members,
            step_name,
            if idx == 0 {
                Some(rework.draft.to_workspace_name.as_str())
            } else {
                None
            },
            None,
        );
        let ws_id = member
            .and_then(|m| m.workspace_id.clone())
            .or_else(|| if idx == 0 && !rework.draft.to_workspace_id.is_empty() { Some(rework.draft.to_workspace_id.clone()) } else { None });
        let ws_name = member
            .map(|m| m.workspace_name.clone())
            .or_else(|| if idx == 0 { Some(rework.draft.to_workspace_name.clone()) } else { None });
        let short = member
            .map(|m| m.short_name.clone())
            .unwrap_or_else(|| short_step_name(step_name));
        let avatar = member
            .map(|m| m.avatar.clone())
            .unwrap_or_else(|| short.chars().next().map(|c| c.to_string()).unwrap_or_else(|| "步".into()));

        // 查找真实开工时间戳（绝不补造）
        let chain_start = if idx > 0 {
            rework.chain_state.started.iter().find(|s| s.step == *step_name)
        } else {
            None
        };
        let matching_round = snap
            .rounds
            .iter()
            .filter(|r| {
                let ws_match = ws_id.as_deref().is_some_and(|id| r.workspace_id == id) || r.step == *step_name;
                if !ws_match || matches!(r.kind.as_str(), "sync" | "ack") {
                    return false;
                }
                if r.rework_id.as_deref() == Some(rework.id.as_str()) {
                    return true;
                }
                if idx == 0 {
                    r.kind == "rework" && ts_ge(&r.at, &rework.sent_at)
                } else if let Some(cs) = chain_start {
                    r.kind == "followup" && ts_ge(&r.at, &cs.at)
                } else {
                    false
                }
            })
            .min_by(|a, b| a.at.cmp(&b.at));

        let started_at: Option<String> = chain_start
            .map(|cs| cs.at.clone())
            .or_else(|| matching_round.map(|r| r.at.clone()));
        let skipped = chain_start.is_some_and(|cs| cs.skipped);

        // 查找这一步在当前链路之后产生的真实保存记录
        let save_anchor = if idx == 0 {
            started_at.as_deref().unwrap_or(rework.sent_at.as_str())
        } else {
            started_at.as_deref().unwrap_or("")
        };
        let saved_entry: Option<&AcceptanceLogEntry> = if skipped || (idx > 0 && started_at.is_none()) {
            None
        } else {
            snap.acceptances
                .iter()
                .filter(|e| save_matches_workspace(e, ws_id.as_deref(), ws_name.as_deref().unwrap_or("")))
                .filter(|e| {
                    let after_anchor = save_anchor.is_empty() || ts_ge(&e.decided_at, save_anchor);
                    let after_prev = prev_saved_at.as_deref().is_none_or(|p| ts_ge(&e.decided_at, p));
                    after_anchor && after_prev
                })
                .min_by(|a, b| a.decided_at.cmp(&b.decided_at))
        };

        // 判断合轮（同一保存窗口内存在多个非 sync/ack 开轮记录）
        if let Some(id) = ws_id.as_deref() {
            let win_start = started_at.as_deref().unwrap_or(rework.sent_at.as_str());
            let win_end = saved_entry.map(|e| e.decided_at.as_str());
            let count_in_win = snap
                .rounds
                .iter()
                .filter(|r| {
                    r.workspace_id == id
                        && !matches!(r.kind.as_str(), "sync" | "ack")
                        && ts_ge(&r.at, win_start)
                        && win_end.is_none_or(|u| ts_le(&r.at, u))
                })
                .count();
            if count_in_win > 1 {
                mixed_round = true;
            }
        }

        let is_active_step = if idx == 0 {
            saved_entry.is_none() && (started_at.is_some() || member.is_some_and(|m| !matches!(m.state.as_str(), "idle" | "saved" | "archived")))
        } else {
            !skipped && saved_entry.is_none() && started_at.is_some()
        };

        let (status, status_label, queue_reason) = if skipped {
            ("skipped", "无需跟进", None)
        } else if saved_entry.is_some() {
            ("done", "已保存", None)
        } else if rework.chain_state.stopped && started_at.is_none() {
            ("stopped", "已停", None)
        } else if is_active_step {
            match member.map(|m| m.state.as_str()) {
                Some("review") | Some("conflict") => ("review", "等你审", None),
                Some("failed") => ("failed", "出错", None),
                _ => ("active", "进行中", None),
            }
        } else {
            let q_reason = if idx > 0 && prev_saved_at.is_none() {
                prev_short.as_ref().map(|p| format!("等「{p}」保存"))
            } else if member.is_some_and(|m| m.ahead > 0 || m.has_uncommitted) {
                Some(format!("「{short}」有没保存的产出"))
            } else {
                Some("等接着走".into())
            };
            ("queued", "排着", q_reason)
        };

        // 重启续跑检测（#70）：上一步在本进程启动前已保存、当前链步未开且链未停
        if idx > 0 && status == "queued" && !rework.chain_state.stopped && pending_resume.is_none() {
            if let (Some(prev_ts), Some(prev_s)) = (prev_saved_at.as_deref(), prev_short.as_deref()) {
                if ts_le(prev_ts, &snap.process_started_at) {
                    let key = format!("{}@{}", rework.id, step_name);
                    if !snap.ui_state.dismissed_resumes.iter().any(|k| k == &key)
                        && !closed_map.contains_key(rework.id.as_str())
                    {
                        pending_resume = Some(GroupPendingResumeDto {
                            key,
                            thread_id: rework.id.clone(),
                            thread_title: title.clone(),
                            from_step: prev_s.to_string(),
                            next_step: short.clone(),
                            next_step_n: member.map(|m| m.step_n),
                            saved_at: prev_ts.to_string(),
                            summary: format!("「{title}」：{prev_s} 已保存，下一步「{short}」待接着走"),
                        });
                    }
                }
            }
        }

        // 统计本步核验数与关联文件
        let mut step_checks = CheckCounts::default();
        let mut step_check_items: Vec<CheckItem> = Vec::new();
        let mut saved_paths: Vec<String> = Vec::new();
        if let Some(save) = saved_entry {
            saved_paths = save.paths.clone();
            for p in &save.paths {
                if !related_files.contains(p) {
                    related_files.push(p.clone());
                }
            }
            step_check_items = archived_checks_for_run(&snap.root, &save.run_id);
            step_checks = count_checks(&step_check_items);
        } else if matches!(status, "review" | "active" | "failed") {
            if let Some(wt) = member.and_then(|m| m.worktree_path.as_deref()) {
                step_check_items = read_checks_at(Path::new(wt)).items;
                step_checks = count_checks(&step_check_items);
            }
        }

        // 收集会话用于计算真实费用
        let step_sessions = collect_window_sessions(
            &snap.runs,
            member.and_then(|m| m.worktree_path.as_deref()),
            started_at.as_deref().or(if idx == 0 { Some(rework.sent_at.as_str()) } else { None }),
            saved_entry.map(|e| e.decided_at.as_str()),
        );
        for pair in step_sessions {
            if !all_sessions.contains(&pair) {
                all_sessions.push(pair);
            }
        }

        // 拼装时间线
        if let Some(ref st) = started_at {
            if latest_ts.as_deref().is_none_or(|t| ts_ge(st, t)) {
                latest_ts = Some(st.clone());
            }
            timeline.push(GroupTimelineItemDto {
                id: format!("{}:start:{idx}", rework.id),
                kind: "action".into(),
                at: Some(st.clone()),
                actor: "mesa".into(),
                actor_name: "Mesa".into(),
                actor_avatar: None,
                model_label: None,
                step_n: member.map(|m| m.step_n),
                verb: Some(if skipped { "无需跟进" } else { "开工" }.into()),
                text: if skipped {
                    format!("「{short}」算出来没有要跟进的改动，自动跳过")
                } else if idx == 0 {
                    format!("已为「{short}」开补料轮")
                } else {
                    format!("上游已保存，已为「{short}」开跟进轮")
                },
                chips: vec![GroupActionChipDto {
                    label: short.clone(),
                    kind: "step".into(),
                    target: member.map(|m| m.step_n.to_string()),
                }],
                checks_passed: None,
                checks_blocked: None,
                checks_needs_human: None,
            });
        }

        if include_full_timeline && matches!(status, "done" | "review" | "failed") {
            if let Some((reply, when, model_label)) = find_owner_reply_for_window(
                &snap.runs,
                member.and_then(|m| m.worktree_path.as_deref()),
                started_at.as_deref().or(if idx == 0 { Some(rework.sent_at.as_str()) } else { None }),
                saved_entry.map(|e| e.decided_at.as_str()),
                scan,
            ) {
                timeline.push(GroupTimelineItemDto {
                    id: format!("{}:reply:{idx}", rework.id),
                    kind: "owner_reply".into(),
                    at: when,
                    actor: "owner".into(),
                    actor_name: short.clone(),
                    actor_avatar: Some(avatar.clone()),
                    model_label: model_label.or_else(|| member.and_then(|m| m.connection_label.clone())),
                    step_n: member.map(|m| m.step_n),
                    verb: None,
                    text: reply,
                    chips: Vec::new(),
                    checks_passed: None,
                    checks_blocked: None,
                    checks_needs_human: None,
                });
            }
            if let Some(m) = member {
                let sk = if m.workspace_name.is_empty() {
                    m.name.as_str()
                } else {
                    m.workspace_name.as_str()
                };
                if let Some(rev) = crate::reviewer::latest_report_for_step_at(&snap.root, sk) {
                    let text = if let Some(skip) = rev.skipped_reason.as_deref() {
                        format!("审稿人本轮未出场：{skip}")
                    } else if rev.findings.is_empty() {
                        "审稿人已只读看过本轮改动，未列出阻塞项（供你参考）".into()
                    } else {
                        let top: Vec<String> = rev
                            .findings
                            .iter()
                            .take(3)
                            .map(|f| match f.location.as_deref() {
                                Some(loc) => format!("[{loc}] {}", f.note),
                                None => f.note.clone(),
                            })
                            .collect();
                        format!(
                            "审稿人看过 {} 处（待你判断）：{}",
                            rev.findings.len(),
                            top.join("；")
                        )
                    };
                    timeline.push(GroupTimelineItemDto {
                        id: format!("{}:reviewer:{idx}", rework.id),
                        kind: "reviewer_note".into(),
                        at: Some(rev.at),
                        actor: "reviewer".into(),
                        actor_name: "审稿人".into(),
                        actor_avatar: Some("审".into()),
                        model_label: Some(rev.model_label),
                        step_n: Some(m.step_n),
                        verb: Some("只读审阅".into()),
                        text,
                        chips: Vec::new(),
                        checks_passed: None,
                        checks_blocked: None,
                        checks_needs_human: None,
                    });
                }
            }
        }

        if let Some(save) = saved_entry {
            if latest_ts.as_deref().is_none_or(|t| ts_ge(&save.decided_at, t)) {
                latest_ts = Some(save.decided_at.clone());
            }
            let file_chips: Vec<GroupActionChipDto> = save
                .paths
                .iter()
                .take(4)
                .map(|p| GroupActionChipDto {
                    label: Path::new(p)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| p.clone()),
                    kind: "file".into(),
                    target: Some(p.clone()),
                })
                .collect();
            timeline.push(GroupTimelineItemDto {
                id: format!("{}:save:{idx}", rework.id),
                kind: "mesa_check".into(),
                at: Some(save.decided_at.clone()),
                actor: "mesa".into(),
                actor_name: "Mesa 核对".into(),
                actor_avatar: None,
                model_label: None,
                step_n: member.map(|m| m.step_n),
                verb: Some("已保存进项目".into()),
                text: format!(
                    "「{short}」{}",
                    check_summary_text(step_checks, Some(save.paths.len()), "")
                ),
                chips: file_chips,
                checks_passed: Some(step_checks.passed),
                checks_blocked: Some(step_checks.blocked),
                checks_needs_human: Some(step_checks.needs_human),
            });
            prev_saved_at = Some(save.decided_at.clone());
        } else {
            if !skipped {
                prev_saved_at = None;
            }
            if status == "review" {
            let check_at = latest_check_at(&step_check_items);
            if let Some(ref ct) = check_at {
                if latest_ts.as_deref().is_none_or(|t| ts_ge(ct, t)) {
                    latest_ts = Some(ct.clone());
                }
            }
            let mut chips = vec![GroupActionChipDto {
                label: format!("去评审 · {short}"),
                kind: "review".into(),
                target: ws_id.clone(),
            }];
            if let Some(m) = member {
                for art in m.expected_artifacts.iter().take(2) {
                    chips.push(GroupActionChipDto {
                        label: Path::new(art)
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| art.clone()),
                        kind: "file".into(),
                        target: Some(art.clone()),
                    });
                }
            }
            timeline.push(GroupTimelineItemDto {
                id: format!("{}:review:{idx}", rework.id),
                kind: "mesa_check".into(),
                at: check_at,
                actor: "mesa".into(),
                actor_name: "Mesa 核对".into(),
                actor_avatar: None,
                model_label: None,
                step_n: member.map(|m| m.step_n),
                verb: Some("等你审".into()),
                text: format!(
                    "「{short}」{}",
                    check_summary_text(step_checks, None, "已交出新改动，等你审阅保存")
                ),
                chips,
                checks_passed: Some(step_checks.passed),
                checks_blocked: Some(step_checks.blocked),
                checks_needs_human: Some(step_checks.needs_human),
            });
        } else if status == "failed" {
            let fail_text = member
                .and_then(|m| m.failure.clone())
                .unwrap_or_else(|| "运行失败".into());
            timeline.push(GroupTimelineItemDto {
                id: format!("{}:fail:{idx}", rework.id),
                kind: "mesa_check".into(),
                at: None,
                actor: "mesa".into(),
                actor_name: "Mesa 核对".into(),
                actor_avatar: None,
                model_label: None,
                step_n: member.map(|m| m.step_n),
                verb: Some("出错".into()),
                text: format!("「{short}」这一轮出错：{fail_text}"),
                chips: vec![GroupActionChipDto {
                    label: short.clone(),
                    kind: "step".into(),
                    target: member.map(|m| m.step_n.to_string()),
                }],
                checks_passed: None,
                checks_blocked: None,
                checks_needs_human: None,
            });
        }
        }

        prev_short = Some(short.clone());
        steps.push(GroupThreadStepDto {
            step_n: member.map(|m| m.step_n),
            step_name: step_name.clone(),
            short_name: short,
            avatar,
            workspace_id: ws_id,
            workspace_name: ws_name,
            worktree_path: member.and_then(|m| m.worktree_path.clone()),
            connection_label: member.and_then(|m| m.connection_label.clone()),
            status: status.into(),
            status_label: status_label.into(),
            started_at,
            saved_at: saved_entry.map(|e| e.decided_at.clone()),
            checks_passed: step_checks.passed,
            checks_blocked: step_checks.blocked,
            checks_needs_human: step_checks.needs_human,
            saved_paths,
            queue_reason,
        });
    }

    let closed_rec = closed_map.get(rework.id.as_str()).copied();
    if rework.chain_state.stopped {
        timeline.push(GroupTimelineItemDto {
            id: format!("{}:stopped", rework.id),
            kind: "action".into(),
            at: closed_rec.map(|c| c.closed_at.clone()),
            actor: "you".into(),
            actor_name: "你".into(),
            actor_avatar: None,
            model_label: None,
            step_n: None,
            verb: Some("停掉后续跟进".into()),
            text: "已停掉这条链的自动往下走，已开的轮不动".into(),
            chips: Vec::new(),
            checks_passed: None,
            checks_blocked: None,
            checks_needs_human: None,
        });
    }

    let all_done = !steps.is_empty() && steps.iter().all(|s| matches!(s.status.as_str(), "done" | "skipped"));
    let any_review = steps.iter().find(|s| s.status == "review");
    let any_failed = steps.iter().any(|s| s.status == "failed");
    let any_active = steps.iter().any(|s| s.status == "active");
    let any_queued = steps.iter().any(|s| s.status == "queued");

    let (status, status_label) = if closed_rec.is_some() {
        ("closed", "已收起")
    } else if all_done {
        ("done", "已完成")
    } else if rework.chain_state.stopped && any_review.is_none() && !any_active {
        ("stopped", "已停")
    } else if any_review.is_some() {
        ("review", "等你审")
    } else if any_failed {
        ("failed", "出错")
    } else if any_active || any_queued {
        ("active", "在办")
    } else {
        ("done", "已完成")
    };

    let closed = closed_rec.is_some() || matches!(status, "done" | "stopped");
    let cost_usd = crate::usage::sessions_cost_usd_cached(&all_sessions);
    let latest_action = timeline.last().cloned();
    let duration_label = format_duration_between(Some(&rework.sent_at), latest_ts.as_deref());

    let auth_basis = match (rework.draft.origin.as_deref(), rework.draft.auto) {
        (Some("owner"), true) => "按你的授权自动发出".into(),
        (Some("assistant"), true) => "项目助手按授权自动发出".into(),
        (Some("owner"), false) => "负责人提单 · 你批准发出".into(),
        (Some("assistant"), false) => "项目助手提单 · 你批准发出".into(),
        _ => "你确认发出".into(),
    };

    let summary = GroupThreadSummaryDto {
        id: rework.id.clone(),
        source: "rework".into(),
        source_label: "补料单".into(),
        title,
        reason: reason_clean,
        initiator,
        auth_basis,
        status: status.into(),
        status_label: status_label.into(),
        created_at: Some(rework.sent_at.clone()),
        updated_at: latest_ts,
        review_step_n: any_review.and_then(|s| s.step_n),
        review_workspace_id: any_review.and_then(|s| s.workspace_id.clone()),
        steps,
        latest_action,
        cost_usd,
        mixed_round,
        closed,
        closed_at: closed_rec.map(|c| c.closed_at.clone()),
        can_stop: !closed && (!rework.chain_state.stopped || any_active || any_queued),
        rework_rel_path: Some(rework.rel_path.clone()),
    };

    DerivedThread {
        detail: GroupThreadDetailDto {
            summary,
            topics: topics_clean,
            clues: (!rework.draft.clues.trim().is_empty())
                .then(|| redact_sensitive_text(&rework.draft.clues)),
            scale: rework.draft.scale,
            reads: rework
                .draft
                .reads
                .iter()
                .map(|r| redact_sensitive_text(r))
                .collect(),
            related_files,
            timeline,
            duration_label,
        },
        pending_resume,
    }
}

fn derive_dispatch_thread(
    snap: &Snapshot,
    members: &[GroupMemberDto],
    turn: &AssistantTurnDto,
    turn_idx: usize,
    closed_map: &HashMap<&str, &ClosedThreadRecord>,
    scan: Option<&crate::sessions::ScanResult>,
    include_full_timeline: bool,
) -> Option<GroupThreadDetailDto> {
    let rec = turn.dispatched.as_ref()?;
    if rec.target != "step" && rec.step.is_none() {
        return None;
    }
    let id = format!("{}#{turn_idx}", turn.at);
    let member = find_member(members, "", None, rec.step).or_else(|| {
        rec.worktree_path.as_deref().and_then(|wt| {
            members
                .iter()
                .find(|m| m.worktree_path.as_deref().is_some_and(|p| same_path(p, wt)))
        })
    });
    let step_name = member
        .map(|m| m.name.clone())
        .unwrap_or_else(|| match rec.step {
            Some(n) => format!("第 {n} 步"),
            None => "步骤".into(),
        });
    let short = member
        .map(|m| m.short_name.clone())
        .unwrap_or_else(|| short_step_name(&step_name));
    let avatar = member
        .map(|m| m.avatar.clone())
        .unwrap_or_else(|| short.chars().next().map(|c| c.to_string()).unwrap_or_else(|| "步".into()));

    let ws_id = member.and_then(|m| m.workspace_id.clone());
    let ws_name = member.map(|m| m.workspace_name.as_str()).unwrap_or("");
    let saved_entry = snap
        .acceptances
        .iter()
        .filter(|e| save_matches_workspace(e, ws_id.as_deref(), ws_name))
        .filter(|e| ts_ge(&e.decided_at, &rec.at))
        .min_by(|a, b| a.decided_at.cmp(&b.decided_at));

    let (step_status, step_status_label) = if rec.echoed.as_deref() == Some("accepted") || saved_entry.is_some() {
        ("done", "已保存")
    } else if rec.echoed.as_deref() == Some("review") || member.is_some_and(|m| matches!(m.state.as_str(), "review" | "conflict")) {
        ("review", "等你审")
    } else if rec.echoed.as_deref() == Some("failed") || member.is_some_and(|m| m.state == "failed") {
        ("failed", "出错")
    } else if rec.echoed.as_deref() == Some("stopped") {
        ("stopped", "已停")
    } else {
        ("active", "进行中")
    };

    let mut timeline: Vec<GroupTimelineItemDto> = Vec::new();
    let title = clip(&redact_sensitive_text(&rec.title), 48);
    let note_clean = redact_sensitive_text(&rec.note);
    let mut latest_ts: Option<String> = Some(rec.at.clone());
    let mut related_files: Vec<String> = Vec::new();

    timeline.push(GroupTimelineItemDto {
        id: format!("{id}:dispatch"),
        kind: "action".into(),
        at: Some(rec.at.clone()),
        actor: "you".into(),
        actor_name: "你".into(),
        actor_avatar: None,
        model_label: None,
        step_n: member.map(|m| m.step_n).or(rec.step),
        verb: Some("派给负责人".into()),
        text: if note_clean.is_empty() {
            title.clone()
        } else {
            format!("{title}（{}）", clip(&note_clean, 140))
        },
        chips: vec![GroupActionChipDto {
            label: short.clone(),
            kind: "step".into(),
            target: member.map(|m| m.step_n.to_string()).or_else(|| rec.step.map(|n| n.to_string())),
        }],
        checks_passed: None,
        checks_blocked: None,
        checks_needs_human: None,
    });

    // 关联的回音记录
    for (ei, echo) in snap.assistant_turns.iter().enumerate() {
        if echo.echo_of.as_deref() != Some(turn.at.as_str()) {
            continue;
        }
        if latest_ts.as_deref().is_none_or(|t| ts_ge(&echo.at, t)) {
            latest_ts = Some(echo.at.clone());
        }
        timeline.push(GroupTimelineItemDto {
            id: format!("{id}:echo:{ei}"),
            kind: "assistant_note".into(),
            at: Some(echo.at.clone()),
            actor: "assistant".into(),
            actor_name: "项目助手".into(),
            actor_avatar: Some("助".into()),
            model_label: None,
            step_n: member.map(|m| m.step_n).or(rec.step),
            verb: None,
            text: redact_sensitive_text(&echo.answer),
            chips: Vec::new(),
            checks_passed: None,
            checks_blocked: None,
            checks_needs_human: None,
        });
    }

    if include_full_timeline && matches!(step_status, "done" | "review" | "failed") {
        if let Some((reply, when, model_label)) = find_owner_reply_for_window(
            &snap.runs,
            member.and_then(|m| m.worktree_path.as_deref()).or(rec.worktree_path.as_deref()),
            Some(rec.at.as_str()),
            saved_entry.map(|e| e.decided_at.as_str()),
            scan,
        ) {
            timeline.push(GroupTimelineItemDto {
                id: format!("{id}:reply"),
                kind: "owner_reply".into(),
                at: when,
                actor: "owner".into(),
                actor_name: short.clone(),
                actor_avatar: Some(avatar.clone()),
                model_label: model_label.or_else(|| member.and_then(|m| m.connection_label.clone())),
                step_n: member.map(|m| m.step_n).or(rec.step),
                verb: None,
                text: reply,
                chips: Vec::new(),
                checks_passed: None,
                checks_blocked: None,
                checks_needs_human: None,
            });
        }
    }

    let mut step_checks = CheckCounts::default();
    let mut saved_paths: Vec<String> = Vec::new();
    if let Some(save) = saved_entry {
        saved_paths = save.paths.clone();
        related_files.extend(save.paths.iter().cloned());
        step_checks = count_checks(&archived_checks_for_run(&snap.root, &save.run_id));
        if latest_ts.as_deref().is_none_or(|t| ts_ge(&save.decided_at, t)) {
            latest_ts = Some(save.decided_at.clone());
        }
        timeline.push(GroupTimelineItemDto {
            id: format!("{id}:save"),
            kind: "mesa_check".into(),
            at: Some(save.decided_at.clone()),
            actor: "mesa".into(),
            actor_name: "Mesa 核对".into(),
            actor_avatar: None,
            model_label: None,
            step_n: member.map(|m| m.step_n).or(rec.step),
            verb: Some("已保存进项目".into()),
            text: format!(
                "「{short}」{}",
                check_summary_text(step_checks, Some(save.paths.len()), "")
            ),
            chips: save
                .paths
                .iter()
                .take(4)
                .map(|p| GroupActionChipDto {
                    label: Path::new(p)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| p.clone()),
                    kind: "file".into(),
                    target: Some(p.clone()),
                })
                .collect(),
            checks_passed: Some(step_checks.passed),
            checks_blocked: Some(step_checks.blocked),
            checks_needs_human: Some(step_checks.needs_human),
        });
    } else if step_status == "review" {
        let items = member
            .and_then(|m| m.worktree_path.as_deref())
            .map(|wt| read_checks_at(Path::new(wt)).items)
            .unwrap_or_default();
        step_checks = count_checks(&items);
        let check_at = latest_check_at(&items);
        timeline.push(GroupTimelineItemDto {
            id: format!("{id}:review"),
            kind: "mesa_check".into(),
            at: check_at,
            actor: "mesa".into(),
            actor_name: "Mesa 核对".into(),
            actor_avatar: None,
            model_label: None,
            step_n: member.map(|m| m.step_n).or(rec.step),
            verb: Some("等你审".into()),
            text: format!(
                "「{short}」{}",
                check_summary_text(step_checks, None, "等你审阅保存")
            ),
            chips: vec![GroupActionChipDto {
                label: format!("去评审 · {short}"),
                kind: "review".into(),
                target: ws_id.clone(),
            }],
            checks_passed: Some(step_checks.passed),
            checks_blocked: Some(step_checks.blocked),
            checks_needs_human: Some(step_checks.needs_human),
        });
    }

    let sessions = collect_window_sessions(
        &snap.runs,
        member.and_then(|m| m.worktree_path.as_deref()).or(rec.worktree_path.as_deref()),
        Some(rec.at.as_str()),
        saved_entry.map(|e| e.decided_at.as_str()),
    );
    let cost_usd = crate::usage::sessions_cost_usd_cached(&sessions);

    let closed_rec = closed_map.get(id.as_str()).copied();
    let (status, status_label) = if closed_rec.is_some() {
        ("closed", "已收起")
    } else {
        match step_status {
            "done" => ("done", "已完成"),
            "review" => ("review", "等你审"),
            "failed" => ("failed", "出错"),
            "stopped" => ("stopped", "已停"),
            _ => ("active", "在办"),
        }
    };
    let closed = closed_rec.is_some() || matches!(status, "done" | "stopped");

    let step_dto = GroupThreadStepDto {
        step_n: member.map(|m| m.step_n).or(rec.step),
        step_name,
        short_name: short,
        avatar,
        workspace_id: ws_id.clone(),
        workspace_name: member.map(|m| m.workspace_name.clone()),
        worktree_path: member.and_then(|m| m.worktree_path.clone()).or_else(|| rec.worktree_path.clone()),
        connection_label: member.and_then(|m| m.connection_label.clone()),
        status: step_status.into(),
        status_label: step_status_label.into(),
        started_at: Some(rec.at.clone()),
        saved_at: saved_entry.map(|e| e.decided_at.clone()),
        checks_passed: step_checks.passed,
        checks_blocked: step_checks.blocked,
        checks_needs_human: step_checks.needs_human,
        saved_paths,
        queue_reason: None,
    };

    let duration_label = format_duration_between(Some(&rec.at), latest_ts.as_deref());
    let latest_action = timeline.last().cloned();
    let review_step_n = (step_status == "review").then(|| step_dto.step_n).flatten();
    let review_workspace_id = (step_status == "review").then_some(ws_id).flatten();

    Some(GroupThreadDetailDto {
        summary: GroupThreadSummaryDto {
            id,
            source: "dispatch".into(),
            source_label: "项目助手派活".into(),
            title: title.clone(),
            reason: note_clean,
            initiator: "你".into(),
            auth_basis: "你从项目助手派出".into(),
            status: status.into(),
            status_label: status_label.into(),
            created_at: Some(rec.at.clone()),
            updated_at: latest_ts,
            steps: vec![step_dto],
            latest_action,
            cost_usd,
            mixed_round: false,
            closed,
            closed_at: closed_rec.map(|c| c.closed_at.clone()),
            can_stop: !closed,
            review_step_n,
            review_workspace_id,
            rework_rel_path: None,
        },
        topics: vec![title],
        clues: None,
        scale: None,
        reads: Vec::new(),
        related_files,
        timeline,
        duration_label,
    })
}

fn build_todos(
    snap: &Snapshot,
    members: &[GroupMemberDto],
    active_threads: &[GroupThreadSummaryDto],
    pending_resumes: &[GroupPendingResumeDto],
) -> Vec<GroupTodoItemDto> {
    let mut todos: Vec<GroupTodoItemDto> = Vec::new();

    for m in members {
        let linked = active_threads.iter().find(|t| {
            t.steps
                .iter()
                .any(|s| s.step_n == Some(m.step_n) && matches!(s.status.as_str(), "review" | "failed"))
        });

        if m.state == "conflict" {
            todos.push(GroupTodoItemDto {
                id: format!("conflict:{}", m.step_n),
                kind: "conflict".into(),
                priority: 1,
                step_n: Some(m.step_n),
                step_name: Some(m.name.clone()),
                step_short_name: Some(m.short_name.clone()),
                step_avatar: Some(m.avatar.clone()),
                workspace_id: m.workspace_id.clone(),
                thread_id: linked.map(|t| t.id.clone()),
                thread_title: linked.map(|t| t.title.clone()),
                title: format!("{} · 有冲突等你处理", m.short_name),
                detail: "保存进项目前需要处理合并冲突".into(),
                action_label: "去处理".into(),
                at: None,
            });
        } else if m.state == "review" {
            let check_note = if m.checks_blocked > 0 {
                format!("核验拦下 {} 条，待判断 {} 条", m.checks_blocked, m.checks_needs_human)
            } else if m.checks_needs_human > 0 {
                format!("核验通过 {} 条，{} 条待你判断", m.checks_passed, m.checks_needs_human)
            } else if m.checks_passed > 0 {
                format!("核验 {} 条全部通过", m.checks_passed)
            } else {
                format!("有 {} 处新提交，等你审阅保存", m.ahead.max(1))
            };
            todos.push(GroupTodoItemDto {
                id: format!("review:{}", m.step_n),
                kind: "review".into(),
                priority: 2,
                step_n: Some(m.step_n),
                step_name: Some(m.name.clone()),
                step_short_name: Some(m.short_name.clone()),
                step_avatar: Some(m.avatar.clone()),
                workspace_id: m.workspace_id.clone(),
                thread_id: linked.map(|t| t.id.clone()),
                thread_title: linked.map(|t| t.title.clone()),
                title: match linked {
                    Some(t) => format!("{} · {}（等你审）", m.short_name, clip(&t.title, 24)),
                    None => format!("{} · 做完了，等你审", m.short_name),
                },
                detail: check_note,
                action_label: "去评审".into(),
                at: linked.and_then(|t| t.updated_at.clone()),
            });
        } else if m.state == "failed" {
            todos.push(GroupTodoItemDto {
                id: format!("failed:{}", m.step_n),
                kind: "failed".into(),
                priority: 3,
                step_n: Some(m.step_n),
                step_name: Some(m.name.clone()),
                step_short_name: Some(m.short_name.clone()),
                step_avatar: Some(m.avatar.clone()),
                workspace_id: m.workspace_id.clone(),
                thread_id: linked.map(|t| t.id.clone()),
                thread_title: linked.map(|t| t.title.clone()),
                title: format!("{} · 这一轮出错了", m.short_name),
                detail: m.failure.clone().unwrap_or_else(|| "运行中断，需要查看".into()),
                action_label: "去看看".into(),
                at: None,
            });
        }

        // 人工请求（help-wanted.md）
        if let Some(wt) = m.worktree_path.as_deref() {
            for item in help_open_items_at(Path::new(wt)) {
                todos.push(GroupTodoItemDto {
                    id: format!("help:{}:{}", m.step_n, item.id),
                    kind: "help".into(),
                    priority: 2,
                    step_n: Some(m.step_n),
                    step_name: Some(m.name.clone()),
                    step_short_name: Some(m.short_name.clone()),
                    step_avatar: Some(m.avatar.clone()),
                    workspace_id: m.workspace_id.clone(),
                    thread_id: linked.map(|t| t.id.clone()),
                    thread_title: linked.map(|t| t.title.clone()),
                    title: format!("{} · 有问题要你定", m.short_name),
                    detail: clip(&redact_sensitive_text(&item.question), 120),
                    action_label: "去回答".into(),
                    at: None,
                });
            }
        }

        // 未完成必办人工事项（仅当前已开始或下一步）
        if m.human_total > m.human_done && !m.saved && m.state != "idle" {
            let left = m.human_total - m.human_done;
            todos.push(GroupTodoItemDto {
                id: format!("human:{}", m.step_n),
                kind: "human".into(),
                priority: 4,
                step_n: Some(m.step_n),
                step_name: Some(m.name.clone()),
                step_short_name: Some(m.short_name.clone()),
                step_avatar: Some(m.avatar.clone()),
                workspace_id: m.workspace_id.clone(),
                thread_id: None,
                thread_title: None,
                title: format!("{} · 还有 {left} 件人工事项待办", m.short_name),
                detail: format!("已完成 {}/{}", m.human_done, m.human_total),
                action_label: "去看看".into(),
                at: None,
            });
        }
    }

    // 项目根 help-wanted.md
    for item in help_open_items_at(&snap.root) {
        todos.push(GroupTodoItemDto {
            id: format!("help:root:{}", item.id),
            kind: "help".into(),
            priority: 2,
            step_n: None,
            step_name: None,
            step_short_name: Some("项目".into()),
            step_avatar: Some("助".into()),
            workspace_id: None,
            thread_id: None,
            thread_title: None,
            title: "项目根 · 有问题要你定".into(),
            detail: clip(&redact_sensitive_text(&item.question), 120),
            action_label: "去回答".into(),
            at: None,
        });
    }

    // 重启后待续跑链（#70）
    for res in pending_resumes {
        todos.push(GroupTodoItemDto {
            id: format!("resume:{}", res.key),
            kind: "resume".into(),
            priority: 3,
            step_n: res.next_step_n,
            step_name: Some(res.next_step.clone()),
            step_short_name: Some(res.next_step.clone()),
            step_avatar: res.next_step.chars().next().map(|c| c.to_string()),
            workspace_id: None,
            thread_id: Some(res.thread_id.clone()),
            thread_title: Some(res.thread_title.clone()),
            title: format!("上次离开前待续走 · {}", res.next_step),
            detail: res.summary.clone(),
            action_label: "看线程".into(),
            at: Some(res.saved_at.clone()),
        });
    }

    todos.sort_by(|a, b| a.priority.cmp(&b.priority).then_with(|| a.step_n.cmp(&b.step_n)));
    todos
}

#[cfg(test)]
fn build_overview_from_snapshot(snap: &Snapshot) -> GroupOverviewDto {
    build_overview_with_scan(snap, None)
}

#[cfg(test)]
fn build_overview_with_scan(snap: &Snapshot, scan: Option<&crate::sessions::ScanResult>) -> GroupOverviewDto {
    let health_map = light_health_map(&snap.workspaces);
    build_overview_with_health_and_scan(snap, &health_map, scan)
}

fn build_overview_with_health_and_scan(
    snap: &Snapshot,
    health_map: &HashMap<String, LightWsHealth>,
    scan: Option<&crate::sessions::ScanResult>,
) -> GroupOverviewDto {
    let members = build_members(snap, health_map, scan);
    let closed_map: HashMap<&str, &ClosedThreadRecord> = snap
        .ui_state
        .closed_threads
        .iter()
        .map(|c| (c.id.as_str(), c))
        .collect();

    let mut active_threads: Vec<GroupThreadSummaryDto> = Vec::new();
    let mut archived_threads: Vec<GroupThreadSummaryDto> = Vec::new();
    let mut pending_resumes: Vec<GroupPendingResumeDto> = Vec::new();

    for rw in &snap.reworks {
        let derived = derive_rework_thread(snap, &members, rw, &closed_map, None, false);
        if let Some(res) = derived.pending_resume {
            pending_resumes.push(res);
        }
        if derived.detail.summary.closed {
            archived_threads.push(derived.detail.summary);
        } else {
            active_threads.push(derived.detail.summary);
        }
    }

    for (idx, turn) in snap.assistant_turns.iter().enumerate() {
        if let Some(detail) = derive_dispatch_thread(snap, &members, turn, idx, &closed_map, None, false) {
            if detail.summary.closed {
                archived_threads.push(detail.summary);
            } else {
                active_threads.push(detail.summary);
            }
        }
    }

    let sort_threads = |list: &mut Vec<GroupThreadSummaryDto>| {
        list.sort_by(|a, b| {
            let ta = a.updated_at.as_deref().or(a.created_at.as_deref()).unwrap_or("");
            let tb = b.updated_at.as_deref().or(b.created_at.as_deref()).unwrap_or("");
            tb.cmp(ta).then_with(|| a.id.cmp(&b.id))
        });
    };
    sort_threads(&mut active_threads);
    sort_threads(&mut archived_threads);
    archived_threads.truncate(ARCHIVED_THREAD_CAP);

    // P1b（拍板第 70 条）：重启前遗留在待办箱的待处理事项一并并入重启合并确认卡
    for (idx, _step_name, items) in crate::owner_inbox::pending_inbox_before_start_at(
        &snap.root,
        &snap.cfg.steps,
        &snap.process_started_at,
    ) {
        let Some(member) = members.get(idx) else { continue };
        let latest_at = items
            .iter()
            .map(|i| i.at.as_str())
            .max()
            .unwrap_or("")
            .to_string();
        let key = format!("inbox:{}:{}", member.workspace_name, latest_at);
        if snap.ui_state.dismissed_resumes.iter().any(|k| k == &key) {
            continue;
        }
        let preview: Vec<&str> = items.iter().take(2).map(|i| i.summary.as_str()).collect();
        let summary = if items.len() > 2 {
            format!("{} 等 {} 件待办", preview.join("；"), items.len())
        } else {
            preview.join("；")
        };
        pending_resumes.push(GroupPendingResumeDto {
            key,
            thread_id: format!("owner-inbox:{idx}"),
            thread_title: format!("{} · 待办 {} 件", member.short_name, items.len()),
            from_step: "待办箱".into(),
            next_step: member.short_name.clone(),
            next_step_n: Some(member.step_n),
            saved_at: latest_at,
            summary,
        });
    }

    let mut todos = build_todos(snap, &members, &active_threads, &pending_resumes);
    let deleg = crate::delegation::read_delegation_at(&snap.root);
    let pending_orders: Vec<crate::delegation::PendingOrderDto> =
        crate::delegation::read_pending_orders_at(&snap.root)
            .into_iter()
            .filter(|o| o.status == "pending")
            .collect();
    for po in &pending_orders {
        let target_member = find_member(&members, &po.to_step, Some(&po.to_workspace_name), None);
        todos.push(GroupTodoItemDto {
            id: format!("pending-order:{}", po.id),
            kind: "approval".into(),
            priority: 2,
            step_n: target_member.map(|m| m.step_n),
            step_name: Some(po.to_step.clone()),
            step_short_name: Some(short_step_name(&po.to_step)),
            step_avatar: target_member.map(|m| m.avatar.clone()),
            workspace_id: if po.to_workspace_id.is_empty() {
                None
            } else {
                Some(po.to_workspace_id.clone())
            },
            thread_id: None,
            thread_title: None,
            title: format!(
                "{} 请「{}」处理：{}",
                short_step_name(&po.from_step),
                short_step_name(&po.to_step),
                clip(&po.topics.join("；"), 26)
            ),
            detail: format!("{}（{}）", po.reason, po.gate_reason),
            action_label: "去批准".into(),
            at: Some(po.at.clone()),
        });
    }
    // P3 / K12：初稿/图清单出现直接引原图时，提前把要申请转载许可的图放进「要你」
    let writing_member = members
        .iter()
        .find(|m| matches!(m.step_kind.as_str(), "writing" | "final") && m.worktree_path.is_some())
        .or_else(|| members.iter().find(|m| m.step_kind == "writing"))
        .or_else(|| members.iter().find(|m| m.step_kind == "final"));
    let permit_hits = crate::reviewer::scan_original_figure_permits(
        &snap.root,
        writing_member.and_then(|m| m.worktree_path.as_deref()).map(Path::new),
    );
    if !permit_hits.is_empty() {
        let preview: Vec<String> = permit_hits
            .iter()
            .take(2)
            .map(|h| format!("{}:{} {}", h.file, h.line, clip(&h.excerpt, 48)))
            .collect();
        todos.push(GroupTodoItemDto {
            id: "k12:figure-permits".into(),
            kind: "permit".into(),
            priority: 3,
            step_n: writing_member.map(|m| m.step_n),
            step_name: writing_member.map(|m| m.name.clone()),
            step_short_name: writing_member.map(|m| m.short_name.clone()),
            step_avatar: writing_member.map(|m| m.avatar.clone()),
            workspace_id: writing_member.and_then(|m| m.workspace_id.clone()),
            thread_id: None,
            thread_title: None,
            title: format!("转载许可提前提醒 · {} 处原图引用", permit_hits.len()),
            detail: format!("{}（建议尽早向出版商申请转载许可）", preview.join("；")),
            action_label: "去看看".into(),
            at: None,
        });
    }
    todos.sort_by(|a, b| a.priority.cmp(&b.priority).then_with(|| a.step_n.cmp(&b.step_n)));
    let delegation_promotions = crate::delegation::compute_promotions(&snap.root, &deleg);
    let peer_mail_summaries = build_peer_mail_summaries(&snap.root, &snap.runs);
    let consult_threads = build_group_consult_summaries(&snap.root);
    let experts = crate::experts::list_experts_at(&snap.root);
    let specialist_tasks = crate::experts::list_specialist_tasks_at(&snap.root);
    let schedule_threads = build_group_schedule_threads(&snap.root_str, &members);

    let has_pipeline = !snap.cfg.steps.is_empty();
    let has_existing_work = !snap.workspaces.is_empty()
        || !snap.acceptances.is_empty()
        || !snap.reworks.is_empty();
    let is_legacy_project = has_pipeline && has_existing_work && !deleg.configured;

    let project_name = snap
        .project
        .as_ref()
        .map(|p| p.name.clone())
        .unwrap_or_else(|| {
            snap.root
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| snap.root_str.clone())
        });

    let active_count = active_threads.len();
    let todo_count = todos.len();

    GroupOverviewDto {
        project_root: snap.root_str.clone(),
        project_name,
        has_pipeline,
        is_legacy_project,
        welcome_dismissed: snap.ui_state.welcome_dismissed,
        topic: snap.cfg.topic.clone().filter(|s| !s.trim().is_empty()),
        settings: snap.cfg.settings.clone(),
        members,
        active_threads,
        archived_threads,
        todos,
        pending_resumes,
        active_count,
        todo_count,
        delegation_configured: deleg.configured,
        delegation_paused: deleg.paused,
        pending_orders,
        delegation_promotions,
        peer_mail_summaries,
        consult_threads,
        experts,
        specialist_tasks,
        schedule_threads,
    }
}

// ===== 供 MCP / 手机工作台 / 项目助手共用的同步入口 =====

pub(crate) fn overview_sync(project_root: &str) -> Result<GroupOverviewDto, String> {
    let snap = load_snapshot(project_root, None)?;
    // 所有活跃步骤工作区并行做轻量健康检查，且仅当真有步骤 ahead > 0 并挂着会话时才扫描全机会话（省掉绝大多数进群时的全盘扫描）
    let health_map = light_health_map(&snap.workspaces);
    let needs_handback_scan = snap.workspaces.iter().any(|w| {
        w.status != "archived"
            && health_map.get(&w.id).is_some_and(|h| h.ahead > 0)
            && snap
                .runs
                .iter()
                .any(|r| !r.internal && r.session_id.is_some() && path_within(&r.isolation_path, &w.worktree_path))
    });
    let scan = if needs_handback_scan {
        Some(crate::sessions::scan_sessions())
    } else {
        None
    };
    Ok(build_overview_with_health_and_scan(&snap, &health_map, scan.as_ref()))
}

pub(crate) fn thread_detail_sync(
    project_root: &str,
    thread_id: &str,
) -> Result<GroupThreadDetailDto, String> {
    let snap = load_snapshot(project_root, None)?;
    let health_map = light_health_map(&snap.workspaces);
    let scan = crate::sessions::scan_sessions();
    let members = build_members(&snap, &health_map, Some(&scan));
    let closed_map: HashMap<&str, &ClosedThreadRecord> = snap
        .ui_state
        .closed_threads
        .iter()
        .map(|c| (c.id.as_str(), c))
        .collect();

    if let Some(rw) = snap.reworks.iter().find(|r| r.id == thread_id) {
        return Ok(derive_rework_thread(&snap, &members, rw, &closed_map, Some(&scan), true).detail);
    }
    for (idx, turn) in snap.assistant_turns.iter().enumerate() {
        let candidate_id = format!("{}#{idx}", turn.at);
        if candidate_id == thread_id {
            if let Some(detail) = derive_dispatch_thread(&snap, &members, turn, idx, &closed_map, Some(&scan), true) {
                return Ok(detail);
            }
        }
    }
    Err(format!("找不到线程：{thread_id}"))
}

pub(crate) fn close_thread_sync(
    project_root: &str,
    thread_id: &str,
    stop_chain: bool,
) -> Result<(), String> {
    let root_str = expand_tilde(project_root.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        return Err("项目文件夹不存在".into());
    }
    let tid = thread_id.trim();
    if tid.is_empty() {
        return Err("缺少线程编号".into());
    }
    if stop_chain {
        // 如果是补料单线程，顺带停掉自动补料链；派活线程没有补料链则忽略
        let reworks = list_reworks_at(&root);
        if reworks.iter().any(|r| r.id == tid) {
            stop_chain_at(&root, tid)?;
        }
    }
    let now = now_iso();
    let reason = if stop_chain { "stopped" } else { "dismissed" }.to_string();
    update_ui_state(&root_str, |state| {
        state.closed_threads.retain(|c| c.id != tid);
        state.closed_threads.push(ClosedThreadRecord {
            id: tid.to_string(),
            closed_at: now,
            reason,
        });
    })
}

pub(crate) fn dismiss_welcome_sync(project_root: &str) -> Result<(), String> {
    let root_str = expand_tilde(project_root.trim());
    update_ui_state(&root_str, |state| {
        state.welcome_dismissed = true;
    })
}

pub(crate) fn dismiss_resumes_sync(project_root: &str, keys: Vec<String>) -> Result<(), String> {
    let root_str = expand_tilde(project_root.trim());
    update_ui_state(&root_str, |state| {
        for key in keys {
            let k = key.trim().to_string();
            if !k.is_empty() && !state.dismissed_resumes.contains(&k) {
                state.dismissed_resumes.push(k);
            }
        }
    })
}

/// 一行摘要：供 `assistant_state::project_overview` 与第二档 CLI 精简上下文使用
pub(crate) fn compact_summary_line(project_root: &str) -> Option<String> {
    let ov = overview_sync(project_root).ok()?;
    if !ov.has_pipeline {
        return None;
    }
    if ov.active_threads.is_empty() {
        return Some(format!(
            "项目群共 {} 位步骤负责人，当前没有在办线程（已收起 {} 件）。",
            ov.members.len(),
            ov.archived_threads.len()
        ));
    }
    let titles: Vec<String> = ov
        .active_threads
        .iter()
        .take(3)
        .map(|t| format!("「{}」（{}）", t.title, t.status_label))
        .collect();
    Some(format!(
        "项目群在办 {} 件线程：{}；待处理 {} 件。",
        ov.active_count,
        titles.join("、"),
        ov.todo_count
    ))
}

// ===== Tauri 命令（一律 async fn + spawn_blocking） =====

#[tauri::command]
pub async fn project_group_overview(project_root: String) -> Result<GroupOverviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || overview_sync(&project_root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_group_thread(
    project_root: String,
    thread_id: String,
) -> Result<GroupThreadDetailDto, String> {
    tauri::async_runtime::spawn_blocking(move || thread_detail_sync(&project_root, &thread_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_group_close(
    project_root: String,
    thread_id: String,
    stop_chain: Option<bool>,
) -> Result<(), String> {
    let stop = stop_chain.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || close_thread_sync(&project_root, &thread_id, stop))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_group_dismiss_welcome(project_root: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || dismiss_welcome_sync(&project_root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_group_dismiss_resumes(
    project_root: String,
    keys: Vec<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || dismiss_resumes_sync(&project_root, keys))
        .await
        .map_err(|e| e.to_string())?
}

// ===== P1a：负责人私聊轻量记录（owner-dm/<步骤工作区键>.jsonl）与 mesa_helper 信号 =====

const OWNER_DM_DIR: &str = "owner-dm";
const OWNER_DM_ENTRY_CAP: usize = 300;
const OWNER_DM_TEXT_CAP: usize = 8000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmEntryDto {
    pub id: String,
    pub at: String,
    /// qa | advisor | kickoff_ready | propose_task | draft_plan | decision_note | system
    pub kind: String,
    pub actor_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
    /// fork | copy | delegate | text（只读回答方式）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub how: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    pub text: String,
    /// pending | accepted | dismissed（卡片状态）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmEntryInput {
    pub kind: String,
    pub actor_name: String,
    #[serde(default)]
    pub actor_avatar: Option<String>,
    #[serde(default)]
    pub model_label: Option<String>,
    #[serde(default)]
    pub how: Option<String>,
    #[serde(default)]
    pub question: Option<String>,
    pub text: String,
    #[serde(default)]
    pub card_status: Option<String>,
    #[serde(default)]
    pub payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmRunSegmentDto {
    pub run_id: String,
    pub agent: String,
    pub agent_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<String>,
    pub status: String,
    pub round_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reply_snippet: Option<String>,
    pub resumed_session: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmSnapshotDto {
    pub project_root: String,
    pub step_name: String,
    pub workspace_name: String,
    pub entries: Vec<OwnerDmEntryDto>,
    pub runs: Vec<OwnerDmRunSegmentDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub historical_avg_cost_usd: Option<f64>,
    pub historical_round_count: usize,
}

fn sanitize_dm_key(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        format!("{:x}", fnv1a_64(raw.as_bytes()))
    } else {
        trimmed.to_string()
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn contains_secret_material(text: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    if redact_sensitive_text(text) != text {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    lower.contains("-----begin private key")
        || lower.contains("-----begin rsa private key")
        || lower.contains("-----begin openssh private key")
        || lower.contains("authorization: bearer ")
}

fn redact_json_value(v: serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::String(s) => serde_json::Value::String(redact_sensitive_text(&s)),
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.into_iter().map(redact_json_value).collect())
        }
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.into_iter()
                .map(|(k, val)| (k, redact_json_value(val)))
                .collect(),
        ),
        other => other,
    }
}

fn redact_dm_entry(mut e: OwnerDmEntryDto) -> OwnerDmEntryDto {
    e.actor_name = redact_sensitive_text(&e.actor_name);
    e.question = e.question.map(|q| redact_sensitive_text(&q));
    e.text = redact_sensitive_text(&e.text);
    e.payload = e.payload.map(redact_json_value);
    e
}

fn resolve_step_in_project(root: &Path, step_ref: &str) -> Result<StepDto, String> {
    let target = step_ref.trim();
    if target.is_empty() {
        return Err("缺少步骤名".into());
    }
    let cfg = read_config_at(root).config;
    cfg.steps
        .into_iter()
        .find(|s| s.name == target || s.workspace_name == target)
        .ok_or_else(|| format!("项目里找不到步骤「{target}」"))
}

fn owner_dm_paths(project_root: &str, workspace_name: &str) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let dir = project_dir(project_root)?.join(OWNER_DM_DIR);
    let key = sanitize_dm_key(workspace_name);
    let file = dir.join(format!("{key}.jsonl"));
    let lock = dir.join(format!("{key}.lock"));
    Ok((dir, file, lock))
}

fn read_dm_entries_at(path: &Path) -> Vec<OwnerDmEntryDto> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            serde_json::from_str::<OwnerDmEntryDto>(trimmed)
                .ok()
                .map(redact_dm_entry)
        })
        .collect()
}

fn write_dm_entries_at(path: &Path, entries: &[OwnerDmEntryDto]) -> Result<(), String> {
    let mut buf = String::new();
    for entry in entries {
        let line = serde_json::to_string(entry).map_err(|e| e.to_string())?;
        buf.push_str(&line);
        buf.push('\n');
    }
    crate::storage::atomic_write(path, buf.as_bytes(), true)
}

pub(crate) fn owner_dm_append_sync(
    project_root: &str,
    step_ref: &str,
    input: OwnerDmEntryInput,
) -> Result<OwnerDmEntryDto, String> {
    let root_str = expand_tilde(project_root.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        return Err("项目文件夹不存在".into());
    }
    let step = resolve_step_in_project(&root, step_ref)?;
    let (dir, file, lock) = owner_dm_paths(&root_str, &step.workspace_name)?;
    fs::create_dir_all(&dir).map_err(|e| format!("建私聊目录失败：{e}"))?;
    let _guard = crate::storage::lock_at(&lock)?;
    let mut entries = read_dm_entries_at(&file);

    let kind = match input.kind.trim() {
        "qa" | "advisor" | "kickoff_ready" | "propose_task" | "draft_plan" | "decision_note" | "system" => {
            input.kind.trim().to_string()
        }
        other => return Err(format!("不支持的私聊条目类型：{other}")),
    };
    let entry = redact_dm_entry(OwnerDmEntryDto {
        id: uuid::Uuid::new_v4().to_string(),
        at: now_iso(),
        kind,
        actor_name: clip(&input.actor_name, 80),
        actor_avatar: input.actor_avatar.map(|s| clip(&s, 8)),
        model_label: input.model_label.map(|s| clip(&s, 80)),
        how: input.how.map(|s| clip(&s, 32)),
        question: input.question.map(|q| clip(&q, 2000)),
        text: clip(&input.text, OWNER_DM_TEXT_CAP),
        card_status: input.card_status.map(|s| clip(&s, 32)),
        payload: input.payload,
    });
    entries.push(entry.clone());
    if entries.len() > OWNER_DM_ENTRY_CAP {
        let drop_n = entries.len() - OWNER_DM_ENTRY_CAP;
        entries.drain(..drop_n);
    }
    write_dm_entries_at(&file, &entries)?;
    Ok(entry)
}

pub(crate) fn owner_dm_update_card_sync(
    project_root: &str,
    step_ref: &str,
    entry_id: &str,
    card_status: &str,
) -> Result<(), String> {
    let status = match card_status.trim() {
        "pending" | "accepted" | "dismissed" => card_status.trim().to_string(),
        other => return Err(format!("不支持的卡片状态：{other}")),
    };
    let root_str = expand_tilde(project_root.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        return Err("项目文件夹不存在".into());
    }
    let step = resolve_step_in_project(&root, step_ref)?;
    let (dir, file, lock) = owner_dm_paths(&root_str, &step.workspace_name)?;
    if !file.exists() {
        return Ok(());
    }
    fs::create_dir_all(&dir).map_err(|e| format!("建私聊目录失败：{e}"))?;
    let _guard = crate::storage::lock_at(&lock)?;
    let mut entries = read_dm_entries_at(&file);
    let mut updated = false;
    for item in &mut entries {
        if item.id == entry_id.trim() {
            item.card_status = Some(status.clone());
            updated = true;
            break;
        }
    }
    if updated {
        write_dm_entries_at(&file, &entries)?;
    }
    Ok(())
}

pub(crate) fn owner_dm_clear_sync(project_root: &str, step_ref: &str) -> Result<(), String> {
    let root_str = expand_tilde(project_root.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        return Err("项目文件夹不存在".into());
    }
    let step = resolve_step_in_project(&root, step_ref)?;
    let (dir, file, lock) = owner_dm_paths(&root_str, &step.workspace_name)?;
    if !file.exists() {
        return Ok(());
    }
    fs::create_dir_all(&dir).map_err(|e| format!("建私聊目录失败：{e}"))?;
    let _guard = crate::storage::lock_at(&lock)?;
    let _ = fs::remove_file(&file);
    Ok(())
}

pub(crate) fn owner_dm_read_sync(
    project_root: &str,
    step_ref: &str,
) -> Result<OwnerDmSnapshotDto, String> {
    let root_str = expand_tilde(project_root.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        return Err("项目文件夹不存在".into());
    }
    let step = resolve_step_in_project(&root, step_ref)?;
    let (_, file, _) = owner_dm_paths(&root_str, &step.workspace_name)?;
    let entries = read_dm_entries_at(&file);

    let workspaces: Vec<WorkspaceDto> = list_workspaces_sync()
        .unwrap_or_default()
        .into_iter()
        .filter(|w| same_path(&w.repo_path, &root_str) && w.name == step.workspace_name)
        .collect();
    let wt_paths: Vec<String> = workspaces.iter().map(|w| w.worktree_path.clone()).collect();
    let all_runs = run_list_sync(Some(root_str.clone())).unwrap_or_default();
    let rounds = read_rounds_at(&root);
    let mut step_runs: Vec<&RunDto> = all_runs
        .iter()
        .filter(|r| {
            !r.internal
                && wt_paths
                    .iter()
                    .any(|wt| path_within(&r.isolation_path, wt))
        })
        .collect();
    step_runs.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    let scan = if step_runs.iter().any(|r| r.session_id.is_some()) {
        Some(crate::sessions::scan_sessions())
    } else {
        None
    };

    let mut seen_sessions: HashSet<String> = HashSet::new();
    let mut segments: Vec<OwnerDmRunSegmentDto> = Vec::with_capacity(step_runs.len());
    let mut cost_sum = 0.0f64;
    let mut cost_count = 0usize;

    for (idx, run) in step_runs.iter().enumerate() {
        let resumed = run
            .session_id
            .as_deref()
            .is_some_and(|sid| !seen_sessions.insert(sid.to_string()));
        let kind_label = rounds
            .iter()
            .filter(|rd| rd.step == step.name && ts_le(&rd.at, &run.created_at))
            .max_by(|a, b| a.at.cmp(&b.at))
            .map(|rd| match rd.kind.as_str() {
                "rework" => "补料",
                "followup" => "跟进",
                "fresh" => "新开一轮",
                _ => "干活",
            })
            .unwrap_or("干活");
        let round_label = format!("第 {} 轮 · {kind_label}", idx + 1);
        let session_file = scan.as_ref().and_then(|sc| {
            run.session_id.as_deref().and_then(|sid| {
                sc.sessions
                    .iter()
                    .find(|s| s.agent == run.agent && s.session_id == sid)
                    .map(|s| s.file_path.clone())
            })
        });
        let cost_usd = run.session_id.as_deref().and_then(|sid| {
            crate::usage::sessions_cost_usd_cached(&[(run.agent.clone(), sid.to_string())])
        });
        if let Some(c) = cost_usd.filter(|v| v.is_finite() && *v > 0.0) {
            cost_sum += c;
            cost_count += 1;
        }
        let last_reply = scan
            .as_ref()
            .and_then(|sc| crate::peek::last_reply_snippet(run, sc, OWNER_REPLY_SNIPPET_CHARS))
            .map(|(s, _)| redact_sensitive_text(&s));

        segments.push(OwnerDmRunSegmentDto {
            run_id: run.id.clone(),
            agent: run.agent.clone(),
            agent_label: agent_display(&run.agent),
            model_label: None,
            created_at: run.created_at.clone(),
            closed_at: run.closed_at.clone(),
            status: run.status.clone(),
            round_label,
            session_id: run.session_id.clone(),
            session_file_path: session_file,
            cost_usd,
            last_reply_snippet: last_reply,
            resumed_session: resumed,
        });
    }

    let historical_avg_cost_usd = if cost_count > 0 {
        Some((cost_sum / cost_count as f64 * 10000.0).round() / 10000.0)
    } else {
        None
    };

    Ok(OwnerDmSnapshotDto {
        project_root: root_str,
        step_name: step.name,
        workspace_name: step.workspace_name,
        entries,
        runs: segments,
        historical_avg_cost_usd,
        historical_round_count: cost_count,
    })
}

/// 解析草稿里的 `## 已定方向` 小节（与前端 `src/step-decisions.ts` 严格同口径）
fn parse_draft_decisions(draft: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut in_section = false;
    for raw_line in draft.lines() {
        let line = raw_line.trim();
        if !in_section {
            if line == "## 已定方向" {
                in_section = true;
            }
            continue;
        }
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix('-') {
            if let Some((q, a)) = rest.trim().split_once('：') {
                let q = q.trim();
                let a = a.trim();
                if !q.is_empty() && !a.is_empty() {
                    map.insert(q.to_string(), a.to_string());
                }
                continue;
            }
        }
        break;
    }
    map
}

fn unanswered_hard_pause_decisions(root: &Path, step: &StepDto) -> Vec<String> {
    if step.decision_mode != "hard_pause" || step.decisions.is_empty() {
        return Vec::new();
    }
    let draft_path = root
        .join(".ccode")
        .join("drafts")
        .join(format!("{}.md", step.workspace_name));
    let draft = fs::read_to_string(&draft_path).unwrap_or_default();
    let answered = parse_draft_decisions(&draft);
    step.decisions
        .iter()
        .filter_map(|d| {
            let q = d.q.trim();
            if q.is_empty() {
                return None;
            }
            match answered.get(q) {
                None => Some(q.to_string()),
                Some(ans)
                    if ans.starts_with("[待补证据]") || ans.starts_with("[不批准]") =>
                {
                    Some(q.to_string())
                }
                Some(_) => None,
            }
        })
        .collect()
}

fn parse_cli_flag<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].as_str())
}

/// `mesa_helper kickoff-ready --project <path> --step <name> [--note <text>] [--scale <n>]`
/// 由商量阶段的只读负责人调用，只请求 Mesa 出开工卡（由程序校验前置决定，AI 不能直接拉起执行）。
pub fn helper_kickoff_ready_cli(args: &[String]) -> i32 {
    let Some(project) = parse_cli_flag(args, "--project") else {
        eprintln!("用法：mesa_helper kickoff-ready --project <项目路径> --step <步骤名> [--note <说明>] [--scale <规模>]");
        return 2;
    };
    let Some(step_ref) = parse_cli_flag(args, "--step") else {
        eprintln!("缺少 --step <步骤名>");
        return 2;
    };
    let note = parse_cli_flag(args, "--note").unwrap_or("").trim();
    let scale: Option<u32> = parse_cli_flag(args, "--scale").and_then(|s| s.trim().parse().ok());
    if contains_secret_material(note) {
        eprintln!("检测到疑似密钥或令牌，已拦截（合规底线）");
        return 1;
    }
    let root_str = expand_tilde(project.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        eprintln!("项目文件夹不存在：{root_str}");
        return 1;
    }
    let step = match resolve_step_in_project(&root, step_ref) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let missing = unanswered_hard_pause_decisions(&root, &step);
    if !missing.is_empty() {
        eprintln!(
            "还有必答前置决定未拍板，暂不能出开工卡：{}",
            missing.join("；")
        );
        return 1;
    }
    let short = short_step_name(&step.name);
    let payload = serde_json::json!({
        "stepName": step.name,
        "workspaceName": step.workspace_name,
        "note": note,
        "scale": scale,
    });
    let text = if note.is_empty() {
        format!("「{short}」商量已收口，可以出开工卡了。")
    } else {
        note.to_string()
    };
    match owner_dm_append_sync(
        &root_str,
        &step.name,
        OwnerDmEntryInput {
            kind: "kickoff_ready".into(),
            actor_name: short,
            actor_avatar: None,
            model_label: None,
            how: None,
            question: None,
            text,
            card_status: Some("pending".into()),
            payload: Some(payload),
        },
    ) {
        Ok(entry) => {
            println!(
                "{}",
                serde_json::json!({ "ok": true, "id": entry.id, "step": step.name })
            );
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

/// `mesa_helper propose-task --project <path> --step <name> --title <标题> --task <任务说明> [--done <完成标准>]`
/// 私聊中需要动手时，由 AI 提议任务卡，用户点「交给它做」才真正启动或派发（§17.4 / §20.3 / §26.2）。
pub fn helper_propose_task_cli(args: &[String]) -> i32 {
    let Some(project) = parse_cli_flag(args, "--project") else {
        eprintln!("用法：mesa_helper propose-task --project <项目路径> --step <步骤名> --title <标题> --task <任务说明> [--done <完成标准>]");
        return 2;
    };
    let Some(step_ref) = parse_cli_flag(args, "--step") else {
        eprintln!("缺少 --step <步骤名>");
        return 2;
    };
    let Some(title) = parse_cli_flag(args, "--title").map(str::trim).filter(|s| !s.is_empty()) else {
        eprintln!("缺少 --title <标题>");
        return 2;
    };
    let Some(task) = parse_cli_flag(args, "--task").map(str::trim).filter(|s| !s.is_empty()) else {
        eprintln!("缺少 --task <任务说明>");
        return 2;
    };
    let done = parse_cli_flag(args, "--done").unwrap_or("").trim();

    if contains_secret_material(title)
        || contains_secret_material(task)
        || contains_secret_material(done)
    {
        eprintln!("检测到疑似密钥或令牌，已拦截（合规底线）");
        return 1;
    }

    let root_str = expand_tilde(project.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        eprintln!("项目文件夹不存在：{root_str}");
        return 1;
    }
    let step = match resolve_step_in_project(&root, step_ref) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let short = short_step_name(&step.name);
    let payload = serde_json::json!({
        "stepName": step.name,
        "workspaceName": step.workspace_name,
        "title": title,
        "task": task,
        "doneCriteria": done,
    });
    match owner_dm_append_sync(
        &root_str,
        &step.name,
        OwnerDmEntryInput {
            kind: "propose_task".into(),
            actor_name: short,
            actor_avatar: None,
            model_label: None,
            how: None,
            question: None,
            text: format!("{title}：{task}"),
            card_status: Some("pending".into()),
            payload: Some(payload),
        },
    ) {
        Ok(entry) => {
            println!(
                "{}",
                serde_json::json!({ "ok": true, "id": entry.id, "step": step.name, "title": title })
            );
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

#[tauri::command]
pub async fn owner_dm_read(
    project_root: String,
    step_name: String,
) -> Result<OwnerDmSnapshotDto, String> {
    tauri::async_runtime::spawn_blocking(move || owner_dm_read_sync(&project_root, &step_name))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn owner_dm_append(
    project_root: String,
    step_name: String,
    entry: OwnerDmEntryInput,
) -> Result<OwnerDmEntryDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        owner_dm_append_sync(&project_root, &step_name, entry)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn owner_dm_update_card(
    project_root: String,
    step_name: String,
    entry_id: String,
    card_status: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        owner_dm_update_card_sync(&project_root, &step_name, &entry_id, &card_status)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn owner_dm_clear(project_root: String, step_name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || owner_dm_clear_sync(&project_root, &step_name))
        .await
        .map_err(|e| e.to_string())?
}

// ===== 负责人私聊专属直读引擎 + 三处记忆融合（2026-12-08） =====

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmChatReq {
    pub project_root: String,
    pub step_name: String,
    pub question: String,
    /// 被临时拉进来给建议的其他步骤负责人名称（None = 本步负责人自己答）
    #[serde(default)]
    pub advisor_step_name: Option<String>,
    /// 被临时拉进来给建议的只读专家 id（None = 否）
    #[serde(default)]
    pub advisor_expert_id: Option<String>,
    /// 显式指定的连接（profile id 或 `gw:<gateway_id>`）
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// 可选流式频道 id（推送 `owner-dm-stream-<stream_id>`）
    #[serde(default)]
    pub stream_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmDecisionProposalDto {
    pub q: String,
    pub answer: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmDraftPlanDto {
    pub summary: String,
    #[serde(default)]
    pub decisions: Vec<OwnerDmDecisionProposalDto>,
    #[serde(default)]
    pub additions: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmKickoffReadyDto {
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmProposeTaskDto {
    pub title: String,
    pub task: String,
    #[serde(default)]
    pub done_criteria: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmProposalsDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_plan: Option<OwnerDmDraftPlanDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kickoff_ready: Option<OwnerDmKickoffReadyDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposed_task: Option<OwnerDmProposeTaskDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDmChatRes {
    pub text: String,
    /// `direct`（直连只读引擎）| `readonly`（命令行只读回落）| `text`（纯文本回落）
    pub how: String,
    pub cost_usd: Option<f64>,
    pub responder_agent: Option<String>,
    pub responder_profile: Option<String>,
    pub responder_model: Option<String>,
    pub proposals: OwnerDmProposalsDto,
}

/// 同一负责人的三处记忆融合视图（供私聊、群内 `@负责人`、项目助手即时问事共用）
pub(crate) struct OwnerUnifiedContext {
    pub system_summary: String,
    pub dm_history: Vec<crate::direct_llm::LlmMessage>,
    pub compact_memory: String,
    pub active_worktree: Option<PathBuf>,
}

const OWNER_DM_CANCEL_ERR: &str = "OWNER_DM_CANCELLED";

#[derive(Default)]
struct OwnerDmRunRegistry {
    by_stream: HashMap<String, Option<String>>,
    cancelled: HashSet<String>,
}

static OWNER_DM_RUNS: OnceLock<std::sync::Mutex<OwnerDmRunRegistry>> = OnceLock::new();

fn owner_dm_registry() -> &'static std::sync::Mutex<OwnerDmRunRegistry> {
    OWNER_DM_RUNS.get_or_init(|| std::sync::Mutex::new(OwnerDmRunRegistry::default()))
}

fn owner_dm_register_stream(stream_id: &str) {
    if let Ok(mut reg) = owner_dm_registry().lock() {
        reg.by_stream.entry(stream_id.to_string()).or_insert(None);
    }
}

struct ReadonlyStreamGuard(Option<String>);
impl Drop for ReadonlyStreamGuard {
    fn drop(&mut self) {
        if let Some(ref sid) = self.0 {
            owner_dm_finish_stream(sid);
        }
    }
}

fn can_cli_readonly_inspect(prof: &crate::profiles::Profile) -> bool {
    crate::consult::INSPECT_AGENTS.contains(&prof.agent.as_str())
        && crate::agents::resolve_profile_binary(prof).is_ok()
}

fn owner_dm_bind_run(stream_id: &str, run_id: &str) -> bool {
    if let Ok(mut reg) = owner_dm_registry().lock() {
        if reg.cancelled.contains(stream_id) {
            return true;
        }
        reg.by_stream
            .insert(stream_id.to_string(), Some(run_id.to_string()));
    }
    false
}

fn owner_dm_is_cancelled(stream_id: &str) -> bool {
    owner_dm_registry()
        .lock()
        .ok()
        .is_some_and(|reg| reg.cancelled.contains(stream_id))
}

fn owner_dm_finish_stream(stream_id: &str) {
    if let Ok(mut reg) = owner_dm_registry().lock() {
        reg.by_stream.remove(stream_id);
        reg.cancelled.remove(stream_id);
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    let mut chars = s.chars();
    let taken: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

/// 组装某一步负责人的三处记忆（任务书草稿/待办 + 私聊记录 + 群内 `@` 发言 + 历史干活轮次摘要）
pub(crate) fn build_owner_unified_context(
    project_root: &Path,
    step: &StepDto,
    cfg: &crate::projects::ProjectConfigDto,
) -> OwnerUnifiedContext {
    let root_str = project_root.to_string_lossy().into_owned();
    let mut parts: Vec<String> = Vec::new();
    parts.push(format!(
        "步骤：{}（工作区：{}）",
        step.name, step.workspace_name
    ));
    if let Some(topic) = cfg.topic.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("课题：{topic}"));
    }
    if !step.brief.trim().is_empty() {
        parts.push(format!(
            "任务简报：\n{}",
            truncate_chars(step.brief.trim(), 2400)
        ));
    }
    if !step.expected_artifacts.is_empty() {
        parts.push(format!("预期产物：{}", step.expected_artifacts.join("、")));
    }
    if !step.decisions.is_empty() {
        let dec_lines: Vec<String> = step
            .decisions
            .iter()
            .take(12)
            .map(|d| format!("- {}", d.q))
            .collect();
        parts.push(format!("本步待拍板问题：\n{}", dec_lines.join("\n")));
    }
    // 任务书草稿（.ccode/drafts/<workspace_name>.md）
    let draft_path = project_root
        .join(".ccode")
        .join("drafts")
        .join(format!("{}.md", step.workspace_name));
    if let Ok(raw_draft) = fs::read_to_string(&draft_path) {
        let trimmed = raw_draft.trim();
        if !trimmed.is_empty() {
            parts.push(format!(
                "当前任务书草稿：\n{}",
                redact_sensitive_text(&truncate_chars(trimmed, 5000))
            ));
        }
    }
    // 本步待办箱（尚未处理的 pending 项）
    let step_key = crate::owner_inbox::step_key_for(step);
    let pending_inbox: Vec<String> = crate::owner_inbox::read_inbox_at(project_root, &step_key)
        .unwrap_or_default()
        .into_iter()
        .filter(|i| i.status == "pending")
        .take(8)
        .map(|i| {
            let detail = i
                .detail
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| format!("（{}）", truncate_chars(s, 140)))
                .unwrap_or_default();
            format!("- [{}] {}{detail}", i.source, truncate_chars(&i.summary, 140))
        })
        .collect();
    if !pending_inbox.is_empty() {
        parts.push(format!("本步待办箱（待处理）：\n{}", pending_inbox.join("\n")));
    }

    // 1) 私聊历史（既转成结构化多轮消息供直连引擎使用，也整理出简明摘录供群/助手共用）
    let dm_entries = owner_dm_paths(&root_str, &step.workspace_name)
        .ok()
        .map(|(_, file, _)| read_dm_entries_at(&file))
        .unwrap_or_default();
    let mut dm_history: Vec<crate::direct_llm::LlmMessage> = Vec::new();
    let mut dm_snippets: Vec<String> = Vec::new();
    let recent_qa: Vec<&OwnerDmEntryDto> = dm_entries
        .iter()
        .filter(|e| matches!(e.kind.as_str(), "qa" | "advisor") && !e.text.trim().is_empty())
        .rev()
        .take(8)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    for entry in &recent_qa {
        let q = entry
            .question
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let a = redact_sensitive_text(entry.text.trim());
        if let Some(q_text) = q {
            let clean_q = redact_sensitive_text(q_text);
            dm_history.push(crate::direct_llm::LlmMessage::user_text(truncate_chars(
                &clean_q, 1200,
            )));
            let prefix = if entry.kind == "advisor" {
                format!("（被拉进来的 {} 建议）", entry.actor_name)
            } else {
                String::new()
            };
            dm_history.push(crate::direct_llm::LlmMessage::assistant_text(format!(
                "{prefix}{}",
                truncate_chars(&a, 1800)
            )));
            dm_snippets.push(format!(
                "问：{}\n{}：{}",
                truncate_chars(&clean_q, 160),
                entry.actor_name,
                truncate_chars(&a, 280)
            ));
        }
    }
    let recent_cards: Vec<String> = dm_entries
        .iter()
        .filter(|e| matches!(e.kind.as_str(), "draft_plan" | "kickoff_ready" | "propose_task"))
        .rev()
        .take(4)
        .map(|e| {
            let st = e.card_status.as_deref().unwrap_or("pending");
            format!("- [{} · {st}] {}", e.kind, truncate_chars(&e.text, 160))
        })
        .collect();
    if !recent_cards.is_empty() {
        parts.push(format!(
            "私聊里最近商定过的卡片：\n{}",
            recent_cards.into_iter().rev().collect::<Vec<_>>().join("\n")
        ));
    }

    // 2) 项目群里 @ 这位负责人的历史发言（打通群聊与私聊记忆）
    let group_mentions: Vec<String> = assistant_log_read_sync(&root_str)
        .unwrap_or_default()
        .into_iter()
        .filter(|t| {
            t.echo_of.is_none()
                && t.member.as_ref().is_some_and(|m| m.name == step.name)
                && !t.answer.trim().is_empty()
        })
        .rev()
        .take(5)
        .map(|t| {
            format!(
                "- 群里问：{}\n  你答：{}",
                redact_sensitive_text(&truncate_chars(t.question.trim(), 160)),
                redact_sensitive_text(&truncate_chars(t.answer.trim(), 300))
            )
        })
        .collect();
    if !group_mentions.is_empty() {
        parts.push(format!(
            "你在项目群里最近被 @ 时的发言：\n{}",
            group_mentions.into_iter().rev().collect::<Vec<_>>().join("\n")
        ));
    }

    // 3) 历史真实干活轮次摘要（让私聊与群问都知道真干活刚交付了什么）
    let active_worktree = list_workspaces_sync()
        .unwrap_or_default()
        .into_iter()
        .find(|w| {
            same_path(&w.repo_path, &root_str)
                && w.name == step.workspace_name
                && w.status == "active"
        })
        .map(|w| PathBuf::from(w.worktree_path))
        .filter(|p| p.is_dir());

    if let Ok(dm_snap) = owner_dm_read_sync(&root_str, &step.name) {
        let run_lines: Vec<String> = dm_snap
            .runs
            .iter()
            .rev()
            .take(3)
            .map(|r| {
                let tail = r
                    .last_reply_snippet
                    .as_deref()
                    .map(|s| format!("｜末段：{}", truncate_chars(s.trim(), 220)))
                    .unwrap_or_default();
                format!("- {}（{} · {}）{tail}", r.round_label, r.agent_label, r.status)
            })
            .collect();
        if !run_lines.is_empty() {
            parts.push(format!(
                "最近实际干活轮次记录：\n{}",
                run_lines.into_iter().rev().collect::<Vec<_>>().join("\n")
            ));
        }
    }

    let system_summary = redact_sensitive_text(&parts.join("\n\n"));
    let mut compact_parts = Vec::new();
    if !dm_snippets.is_empty() {
        compact_parts.push(format!(
            "你与用户最近在私聊里商量过的内容：\n{}",
            dm_snippets.join("\n---\n")
        ));
    }
    if !pending_inbox.is_empty() {
        compact_parts.push(format!("待办箱（待处理）：\n{}", pending_inbox.join("\n")));
    }
    let compact_memory = if compact_parts.is_empty() {
        system_summary.clone()
    } else {
        redact_sensitive_text(&format!(
            "{system_summary}\n\n{}",
            compact_parts.join("\n\n")
        ))
    };

    OwnerUnifiedContext {
        system_summary,
        dm_history,
        compact_memory,
        active_worktree,
    }
}

/// 供项目群 `@负责人` 与项目助手即时问事共用的负责人记忆摘录（含任务书草稿、近期私聊与轮次摘要）
pub(crate) fn owner_dm_memory_snippet(project_root: &Path, step_name: &str) -> String {
    let cfg = read_config_at(project_root).config;
    let Ok(step) = resolve_step_in_project(project_root, step_name) else {
        return String::new();
    };
    let ctx = build_owner_unified_context(project_root, &step, &cfg);
    truncate_chars(&ctx.compact_memory, 4500)
}

fn resolve_owner_dm_target(
    profiles: &[crate::profiles::Profile],
    profile_id: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<
    (
        Option<crate::direct_llm::DirectTarget>,
        Option<crate::profiles::Profile>,
        Option<String>,
    ),
    String,
> {
    let settings = crate::settings::read_current_checked().ok();
    let explicit_id = profile_id.map(str::trim).filter(|s| !s.is_empty());
    let explicit_model = model.map(str::trim).filter(|s| !s.is_empty());

    // 1) 显式指定了直连网关 `gw:<id>`
    if let Some(raw_id) = explicit_id {
        if raw_id.starts_with(crate::direct_llm::DIRECT_GATEWAY_PREFIX) {
            let target = crate::direct_llm::resolve_direct_gateway_target(
                raw_id,
                explicit_model,
                effort,
                false,
            )?
            .ok_or_else(|| "所选直连网关不存在或已删除，请在模型菜单里重新选择".to_string())?;
            return Ok((Some(target), None, explicit_model.map(str::to_string)));
        }
        // 2) 显式指定了 Agent 连接（profile）
        let prof = profiles
            .iter()
            .find(|p| p.id == raw_id)
            .cloned()
            .ok_or_else(|| "所选连接不存在，请刷新或重选".to_string())?;
        let chosen_model =
            crate::ai::pick_listed_model(&prof.models, explicit_model);
        let direct = crate::direct_llm::target_from_profile(
            &prof,
            chosen_model.as_deref(),
            effort,
            false,
        )?;
        return Ok((direct, Some(prof), chosen_model));
    }

    // 3) 未显式指定时：若全局 AI 专用配置是直连网关则用它；否则走既有自动回落连接
    if let Some(s) = settings.as_ref() {
        if let Some(gw_target) = crate::ai::resolve_direct_gateway_choice(
            s,
            None,
            explicit_model,
            Some("project-assistant"),
            effort,
            false,
        )? {
            return Ok((Some(gw_target), None, None));
        }
    }
    let strip_gw = |opt: Option<String>| {
        opt.filter(|v| {
            !v.trim().is_empty() && !v.starts_with(crate::direct_llm::DIRECT_GATEWAY_PREFIX)
        })
    };
    let hidden: HashSet<String> = settings
        .as_ref()
        .and_then(|s| s.hidden_profiles.clone())
        .unwrap_or_default()
        .into_iter()
        .collect();
    let fn_profile = settings
        .as_ref()
        .and_then(|s| s.ai_profiles.as_ref())
        .and_then(|m| m.get("project-assistant").cloned());
    let prof = crate::ai::resolve_profile_from(
        profiles.to_vec(),
        None,
        strip_gw(fn_profile.clone()),
        strip_gw(settings.as_ref().and_then(|s| s.ai_profile_id.clone())),
        &hidden,
    )?;
    let fn_model = settings.as_ref().and_then(|s| {
        s.ai_profile_models
            .as_ref()
            .and_then(|m| m.get("project-assistant"))
            .map(String::as_str)
    });
    let preferred = crate::ai::preferred_ai_model(
        &prof.id,
        None,
        fn_profile.as_deref(),
        fn_model,
        settings.as_ref().and_then(|s| s.ai_profile_id.as_deref()),
        settings.as_ref().and_then(|s| s.ai_model.as_deref()),
    );
    let chosen_model =
        crate::ai::pick_listed_model(&prof.models, explicit_model.or(preferred));
    let direct = crate::direct_llm::target_from_profile(
        &prof,
        chosen_model.as_deref(),
        effort,
        false,
    )?;
    Ok((direct, Some(prof), chosen_model))
}

struct ReadonlyTurnOut {
    text: String,
    how: String,
    cost_usd: Option<f64>,
    responder_agent: Option<String>,
    responder_profile: Option<String>,
    responder_model: Option<String>,
    proposals: OwnerDmProposalsDto,
}

#[allow(clippy::too_many_arguments)]
fn run_project_readonly_turn(
    app: &tauri::AppHandle,
    profiles: &[crate::profiles::Profile],
    direct_target: Option<crate::direct_llm::DirectTarget>,
    fallback_profile: Option<crate::profiles::Profile>,
    fallback_model: Option<String>,
    effort: Option<&str>,
    work_root: &Path,
    extra_dirs: &[String],
    direct_system_prompt: String,
    direct_prior_history: Vec<crate::direct_llm::LlmMessage>,
    direct_enable_proposals: bool,
    question: &str,
    cli_full_prompt: String,
    stream_id: Option<&str>,
    event_name: Option<&str>,
) -> Result<ReadonlyTurnOut, String> {
    use tauri::Emitter;

    if stream_id.is_some_and(owner_dm_is_cancelled) {
        return Err(OWNER_DM_CANCEL_ERR.into());
    }
    let sid_owned = stream_id.map(str::to_string);

    if let Some(target) = direct_target {
        let mut emit_update = |u: crate::project_assistant::StreamUpdate| {
            if let Some(ev) = event_name {
                let _ = app.emit(ev, serde_json::json!({ "text": u.text, "step": u.step }));
            }
        };
        let sid_for_hook = sid_owned.clone();
        let res = crate::direct_agent::run_direct_owner_dm(
            &target,
            work_root,
            extra_dirs,
            direct_system_prompt,
            direct_prior_history,
            redact_sensitive_text(question),
            direct_enable_proposals,
            event_name.map(|_| &mut emit_update as &mut dyn FnMut(crate::project_assistant::StreamUpdate)),
            |run_id| {
                if let Some(ref sid) = sid_for_hook {
                    if owner_dm_bind_run(sid, run_id) {
                        let _ = crate::process::cancel_capture(run_id);
                    }
                }
            },
        );
        return match res {
            Ok((agent_res, proposals)) => Ok(ReadonlyTurnOut {
                text: redact_sensitive_text(agent_res.text.trim()),
                how: "direct".into(),
                cost_usd: agent_res.cost_usd,
                responder_agent: Some(target.usage_agent),
                responder_profile: Some(target.display_name),
                responder_model: Some(target.model),
                proposals,
            }),
            Err(err) => {
                if stream_id.is_some_and(owner_dm_is_cancelled) {
                    Err(OWNER_DM_CANCEL_ERR.into())
                } else {
                    Err(err)
                }
            }
        };
    }

    let prof = fallback_profile.ok_or_else(|| "没有可用的 AI 连接".to_string())?;
    let mut cost: Option<f64> = None;
    let mut stream_state =
        crate::project_assistant::StreamState::new(work_root.to_string_lossy().into_owned());
    let ev_owned = event_name.map(str::to_string);
    let app_clone = app.clone();
    let mut on_line_cb = |line: &str| {
        if let Some(update) = stream_state.handle_line(line) {
            if let Some(ref ev) = ev_owned {
                let _ = app_clone.emit(ev, serde_json::json!({ "text": update.text, "step": update.step }));
            }
        }
    };
    let on_line_opt: Option<&mut (dyn FnMut(&str) + '_)> =
        ev_owned.as_ref().map(|_| &mut on_line_cb as &mut dyn FnMut(&str));

    let sid_for_hook = sid_owned;
    let can_readonly = can_cli_readonly_inspect(&prof);
    let mut used_readonly = can_readonly;
    let prompt_redacted = redact_sensitive_text(&cli_full_prompt);
    let raw_res = crate::ai::with_run_hook(
        Box::new(move |run_id| {
            if let Some(ref sid) = sid_for_hook {
                if owner_dm_bind_run(sid, run_id) {
                    let _ = crate::process::cancel_capture(run_id);
                }
            }
        }),
        || {
            if can_readonly {
                match crate::ai::ai_inspect_readonly(
                    profiles.to_vec(),
                    Some(prof.id.clone()),
                    fallback_model.clone(),
                    work_root,
                    extra_dirs,
                    prompt_redacted.clone(),
                    effort,
                    on_line_opt,
                    Some(&mut cost),
                    &[],
                ) {
                    Err(e) if e.starts_with(crate::ai::INSPECT_UNSUPPORTED) => {
                        used_readonly = false;
                        crate::ai::ai_prompt_impl_full(
                            profiles.to_vec(),
                            Some(prof.id.clone()),
                            fallback_model.clone(),
                            Some("project-assistant"),
                            prompt_redacted,
                            effort,
                            None,
                            Some(&mut cost),
                        )
                    }
                    other => other,
                }
            } else {
                crate::ai::ai_prompt_impl_full(
                    profiles.to_vec(),
                    Some(prof.id.clone()),
                    fallback_model.clone(),
                    Some("project-assistant"),
                    prompt_redacted,
                    effort,
                    on_line_opt,
                    Some(&mut cost),
                )
            }
        },
    );
    match raw_res {
        Ok(raw) => Ok(ReadonlyTurnOut {
            text: redact_sensitive_text(raw.trim()),
            how: if used_readonly { "readonly" } else { "text" }.into(),
            cost_usd: cost,
            responder_agent: Some(prof.agent),
            responder_profile: Some(prof.name),
            responder_model: fallback_model.or_else(|| prof.models.first().cloned()),
            proposals: OwnerDmProposalsDto::default(),
        }),
        Err(err) => {
            if stream_id.is_some_and(owner_dm_is_cancelled) {
                Err(OWNER_DM_CANCEL_ERR.into())
            } else {
                Err(err)
            }
        }
    }
}

fn owner_dm_chat_impl(
    app: &tauri::AppHandle,
    req: OwnerDmChatReq,
) -> Result<OwnerDmChatRes, String> {
    let stream_id = req
        .stream_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref sid) = stream_id {
        owner_dm_register_stream(sid);
    }
    let _stream_guard = ReadonlyStreamGuard(stream_id.clone());

    let root_str = expand_tilde(req.project_root.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        return Err("项目文件夹不存在".into());
    }
    let question = req.question.trim();
    if question.is_empty() {
        return Err("请输入问题".into());
    }
    let cfg = read_config_at(&root).config;
    let host_step = resolve_step_in_project(&root, &req.step_name)?;
    let advisor_step = req
        .advisor_step_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|name| resolve_step_in_project(&root, name))
        .transpose()?;
    let advisor_expert = req
        .advisor_expert_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|id| {
            crate::experts::list_experts_at(&root)
                .into_iter()
                .find(|e| e.id == id)
        });
    let is_advisor = advisor_step.is_some() || advisor_expert.is_some();

    let host_ctx = build_owner_unified_context(&root, &host_step, &cfg);
    let advisor_ctx = advisor_step
        .as_ref()
        .map(|st| build_owner_unified_context(&root, st, &cfg));

    let work_root = host_ctx
        .active_worktree
        .clone()
        .unwrap_or_else(|| root.clone());
    let mut extra_dirs: Vec<String> = Vec::new();
    if !same_path(&work_root.to_string_lossy(), &root_str) {
        extra_dirs.push(root_str.clone());
    }
    if let Some(adv_wt) = advisor_ctx.as_ref().and_then(|c| c.active_worktree.as_ref()) {
        let s = adv_wt.to_string_lossy().into_owned();
        if !same_path(&s, &work_root.to_string_lossy()) && !same_path(&s, &root_str) {
            extra_dirs.push(s);
        }
    }

    let profiles = crate::profiles::ProfileStore::new()?.list()?;
    let (direct_target, fallback_profile, fallback_model) = resolve_owner_dm_target(
        &profiles,
        req.profile_id.as_deref(),
        req.model.as_deref(),
        req.effort.as_deref(),
    )?;

    let event_name = stream_id
        .as_deref()
        .map(|sid| format!("owner-dm-stream-{sid}"));

    let role_header = if let Some(ref exp) = advisor_expert {
        format!(
            "{}\n\n你现在被临时拉进「{}」负责人的私聊里，以只读专家身份给一句清晰、务实的参考意见，绝不修改任何文件。",
            crate::consult::expert_brief(exp),
            host_step.name
        )
    } else if let Some(ref adv) = advisor_step {
        format!(
            "你是本项目「{}」这一步的负责人，现在被临时拉进「{}」负责人的私聊里，以只读身份结合你那一步的上下文给出简洁务实的建议，绝不修改任何文件。",
            adv.name, host_step.name
        )
    } else {
        format!(
            "你是本项目「{}」这一步的负责人，正在私聊里与用户商量方案、核对进度或回答疑问。你当前处于严格只读模式，绝不修改任何文件；如需核对正文或数据，可随时调用 `read_file`、`glob_files`、`grep_files` 只读查阅工作副本和项目文件。",
            host_step.name
        )
    };

    let advisor_extra = advisor_ctx
        .as_ref()
        .map(|c| format!("\n\n【你所负责步骤的上下文】\n{}", c.compact_memory))
        .unwrap_or_default();

    let proposal_guide = if !is_advisor {
        "\n\n结构化卡片工具约定（只在必要时调用，正文不要提及工具名）：\n\
        - 用户要求修改/补充任务书、敲定本步方案或待拍板项 → 调用 `propose_draft_plan`（前端会自动写入本步任务书草稿并提供撤销，`additions` 请给出保留既有有效要点后的完整「商定方案」，正文简明说明改了哪几项；普通闲聊或查进度勿调用）；\n\
        - 尚未开工且前提齐备、准备启动本步 → 调用 `propose_kickoff_ready`；\n\
        - 明确需要执行一项具体任务并让用户确认 → 调用 `propose_task`。"
    } else {
        ""
    };
    let direct_system_prompt = format!(
        "{role_header}{proposal_guide}\n\n【当前私聊所在步骤背景】\n{}{advisor_extra}",
        host_ctx.system_summary
    );
    let prior_history = if is_advisor {
        Vec::new()
    } else {
        host_ctx.dm_history
    };
    let bracket_guide = if !is_advisor {
        "\n\n只读边界与可执行卡片约定：\n\
        - 你现在处于私聊商量态，绝不直接改项目正稿文件；回答务必简洁务实。\n\
        - 当用户要求修改/补充任务书、敲定成型方案，或准备开工/提议具体任务时，才可在回答末尾另起一行附带一条结构化标记（正文不要提及标记本身）：\n\
          · 方案落稿（前端会自动写入本步任务书草稿并提供撤销，`additions` 保留原有有效要点并合并新改动）：[[DRAFT_PLAN:{\"summary\":\"一句话概括改了什么\",\"decisions\":[{\"q\":\"问题\",\"answer\":\"答案\"}],\"additions\":\"合并后的完整任务书商定要点\"}]]\n\
          · 开工卡：[[KICKOFF_READY:{\"summary\":\"一句话说明开工后要做的事\"}]]\n\
          · 任务卡：[[PROPOSE_TASK:{\"title\":\"简短标题\",\"task\":\"具体做法\",\"doneCriteria\":\"验收标准\"}]]"
    } else {
        ""
    };
    let cli_full_prompt = format!(
        "{role_header}{bracket_guide}\n\n【当前私聊所在步骤背景与近期记录】\n{}{advisor_extra}\n\n用户当前提问：\n{question}",
        host_ctx.compact_memory
    );

    let out = run_project_readonly_turn(
        app,
        &profiles,
        direct_target,
        fallback_profile,
        fallback_model,
        req.effort.as_deref(),
        &work_root,
        &extra_dirs,
        direct_system_prompt,
        prior_history,
        !is_advisor,
        question,
        cli_full_prompt,
        stream_id.as_deref(),
        event_name.as_deref(),
    )?;
    Ok(OwnerDmChatRes {
        text: out.text,
        how: out.how,
        cost_usd: out.cost_usd,
        responder_agent: out.responder_agent,
        responder_profile: out.responder_profile,
        responder_model: out.responder_model,
        proposals: out.proposals,
    })
}

#[tauri::command]
pub async fn owner_dm_chat(
    app: tauri::AppHandle,
    req: OwnerDmChatReq,
) -> Result<OwnerDmChatRes, String> {
    if let Some(sid) = req.stream_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        owner_dm_register_stream(sid);
    }
    tauri::async_runtime::spawn_blocking(move || owner_dm_chat_impl(&app, req))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn owner_dm_cancel(stream_id: String) -> bool {
    let sid = stream_id.trim();
    if sid.is_empty() {
        return false;
    }
    let run_id = {
        let Ok(mut reg) = owner_dm_registry().lock() else {
            return false;
        };
        if !reg.by_stream.contains_key(sid) {
            return false;
        }
        reg.cancelled.insert(sid.to_string());
        reg.by_stream.get(sid).cloned().flatten()
    };
    if let Some(rid) = run_id {
        crate::process::cancel_capture(&rid).is_ok()
    } else {
        true
    }
}

// ===== 项目群统一 @负责人 / @专家 只读快问（与负责人私聊共用三处记忆，2026-12-08） =====

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupAskMemberReq {
    pub project_root: String,
    pub question: String,
    /// 问步骤负责人时传步骤名
    #[serde(default)]
    pub step_name: Option<String>,
    /// 问项目专家时传专家 id
    #[serde(default)]
    pub expert_id: Option<String>,
    /// 同时被 @ 的其他成员名称（避免互相抢答）
    #[serde(default)]
    pub other_names: Vec<String>,
    /// 项目群最近几轮对话摘录
    #[serde(default)]
    pub group_transcript: Option<String>,
    /// 显式指定的连接（profile id 或 `gw:<gateway_id>`）
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// 可选流式频道 id（推送 `group-ask-stream-<stream_id>`）
    #[serde(default)]
    pub stream_id: Option<String>,
    /// 是否允许本轮答复末尾受控单跳点名群里另一位成员补充（仅第 0 跳为 true，第 1 跳固定 false，严禁循环）
    #[serde(default)]
    pub allow_handoff: bool,
    /// 群里可供单跳点名的其他成员短名（不含自己与本轮已被问到的成员）
    #[serde(default)]
    pub peer_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupAskMemberRes {
    pub text: String,
    pub how: String,
    pub cost_usd: Option<f64>,
    pub responder_agent: Option<String>,
    pub responder_profile: Option<String>,
    pub responder_model: Option<String>,
}

fn group_ask_member_impl(
    app: &tauri::AppHandle,
    req: GroupAskMemberReq,
) -> Result<GroupAskMemberRes, String> {
    let stream_id = req
        .stream_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref sid) = stream_id {
        owner_dm_register_stream(sid);
    }
    let _stream_guard = ReadonlyStreamGuard(stream_id.clone());

    let root_str = expand_tilde(req.project_root.trim());
    let root = PathBuf::from(&root_str);
    if !root.is_dir() {
        return Err("项目文件夹不存在".into());
    }
    let question = req.question.trim();
    if question.is_empty() {
        return Err("请输入问题".into());
    }

    let cfg = read_config_at(&root).config;
    let profiles = crate::profiles::ProfileStore::new()?.list()?;
    let (direct_target, fallback_profile, fallback_model) = resolve_owner_dm_target(
        &profiles,
        req.profile_id.as_deref(),
        req.model.as_deref(),
        req.effort.as_deref(),
    )?;

    let along = if req.other_names.is_empty() {
        String::new()
    } else {
        format!("同时被问到的还有：{}。", req.other_names.join("、"))
    };
    let group_tail = req
        .group_transcript
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|t| format!("\n\n【项目群最近讨论】\n{}", redact_sensitive_text(t)))
        .unwrap_or_default();

    let handoff_hint = if req.allow_handoff && !req.peer_names.is_empty() {
        format!(
            "\n【同事协作】群里还有：{}。只有当这件事确实需要其中某一位同事紧接着补充衔接口径时，才可在回答最后一行用 `@名字` 点名最多 1 位（例如 `@{} 请确认这一块口径`）；若自己已答清或纯问答，不要 `@` 任何人。",
            req.peer_names.join("、"),
            req.peer_names[0]
        )
    } else {
        String::new()
    };

    let (work_root, extra_dirs, system_prompt, cli_prompt) =
        if let Some(exp_id) = req.expert_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let expert = crate::experts::list_experts_at(&root)
                .into_iter()
                .find(|e| e.id == exp_id)
                .ok_or_else(|| format!("项目里找不到专家「{exp_id}」"))?;
            let brief = crate::consult::expert_brief(&expert);
            let topic_line = cfg
                .topic
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|t| format!("课题：{t}\n"))
                .unwrap_or_default();
            let sys = format!(
                "{brief}\n\n用户在项目群里点名问你，{along}请只从你的专业角度、以只读身份简短直接地作答，第一句先给结论；绝不修改任何文件，需要核对项目文件时可直接调用只读工具。\n{topic_line}{handoff_hint}{group_tail}"
            );
            let cli = format!("{sys}\n\n用户提问：\n{question}");
            (root.clone(), Vec::new(), sys, cli)
        } else if let Some(sname) = req.step_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let step = resolve_step_in_project(&root, sname)?;
            let ctx = build_owner_unified_context(&root, &step, &cfg);
            let wt = ctx.active_worktree.clone().unwrap_or_else(|| root.clone());
            let mut extra = Vec::new();
            if !same_path(&wt.to_string_lossy(), &root_str) {
                extra.push(root_str.clone());
            }
            let sys = format!(
                "你是本项目「{}」这一步的负责人。用户在项目群里点名问你，{along}请结合你这一步的任务书、私聊已商定的口径和近期进展，以只读身份简短作答，第一句先给结论；绝不修改任何文件。\n\n【你这一步的上下文与近期记忆】\n{}{handoff_hint}{group_tail}",
                step.name,
                truncate_chars(&ctx.compact_memory, 4500)
            );
            let cli = format!("{sys}\n\n用户提问：\n{question}");
            (wt, extra, sys, cli)
        } else {
            return Err("请指定要提问的步骤负责人或项目专家".into());
        };

    let event_name = stream_id
        .as_deref()
        .map(|sid| format!("group-ask-stream-{sid}"));

    let out = run_project_readonly_turn(
        app,
        &profiles,
        direct_target,
        fallback_profile,
        fallback_model,
        req.effort.as_deref(),
        &work_root,
        &extra_dirs,
        system_prompt,
        Vec::new(),
        false,
        question,
        cli_prompt,
        stream_id.as_deref(),
        event_name.as_deref(),
    )?;
    Ok(GroupAskMemberRes {
        text: out.text,
        how: out.how,
        cost_usd: out.cost_usd,
        responder_agent: out.responder_agent,
        responder_profile: out.responder_profile,
        responder_model: out.responder_model,
    })
}

#[tauri::command]
pub async fn group_ask_member(
    app: tauri::AppHandle,
    req: GroupAskMemberReq,
) -> Result<GroupAskMemberRes, String> {
    if let Some(sid) = req.stream_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        owner_dm_register_stream(sid);
    }
    tauri::async_runtime::spawn_blocking(move || group_ask_member_impl(&app, req))
        .await
        .map_err(|e| e.to_string())?
}

// ===== 单元测试 =====

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_assistant::DispatchRecordDto;
    use crate::step_loop::{ChainStart, ChainState, ReworkDraft};

    struct TempProj(PathBuf);
    impl Drop for TempProj {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn make_temp_proj(tag: &str) -> TempProj {
        let dir = std::env::temp_dir().join(format!("mesa-pg-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join(".ccode")).unwrap();
        fs::write(dir.join(".ccode/project.toml"), "").unwrap();
        TempProj(dir)
    }

    fn mk_step(name: &str, ws: &str, skills: &[&str], artifacts: &[&str]) -> StepDto {
        StepDto {
            name: name.into(),
            workspace_name: ws.into(),
            skills: skills.iter().map(|s| (*s).into()).collect(),
            expected_artifacts: artifacts.iter().map(|s| (*s).into()).collect(),
            ..Default::default()
        }
    }

    fn base_snapshot(root: &Path) -> Snapshot {
        let mut cfg = crate::projects::ProjectConfigDto::default();
        cfg.topic = Some("肠道菌群与代谢综合征英文综述".into());
        cfg.steps = vec![
            mk_step("文献检索与筛选", "lit-search", &["lit-search"], &["papers/included.md"]),
            mk_step("文献精读与笔记", "lit-notes", &["lit-notes"], &["notes/index.json"]),
            mk_step("综述大纲", "outline", &["review-framework"], &["outline.md"]),
            mk_step("综述初稿", "draft", &["review-writing"], &["manuscript/draft.md"]),
            mk_step("润色与定稿", "polish", &["bib-check", "quarto-render"], &["manuscript/review-final.md"]),
        ];
        Snapshot {
            root_str: root.to_string_lossy().into_owned(),
            root: root.to_path_buf(),
            project: None,
            cfg,
            workspaces: Vec::new(),
            runs: Vec::new(),
            reworks: Vec::new(),
            rounds: Vec::new(),
            acceptances: Vec::new(),
            assistant_turns: Vec::new(),
            ui_state: GroupUiState::default(),
            profiles: Vec::new(),
            provides: HashMap::new(),
            human_states: Vec::new(),
            process_started_at: "2026-12-02T10:00:00+08:00".into(),
        }
    }

    #[test]
    fn short_names_and_avatars_never_collide_across_builtin_or_custom_steps() {
        let builtin = vec![
            ("文献检索与筛选", "检索"),
            ("文献精读与笔记", "精读"),
            ("综述大纲", "大纲"),
            ("综述初稿", "初稿"),
            ("润色与定稿", "定稿"),
            ("审稿意见回复（第2轮）", "返修2"),
        ];
        for (full, want) in &builtin {
            assert_eq!(short_step_name(full), *want);
        }
        let custom = vec![
            ("分析A".to_string(), "分析A".to_string()),
            ("分析B".to_string(), "分析B".to_string()),
            ("分析C".to_string(), "分析C".to_string()),
        ];
        let avatars = assign_avatars(&custom);
        let unique: HashSet<&String> = avatars.iter().collect();
        assert_eq!(unique.len(), 3, "同前缀自定义步骤头像绝不撞字: {avatars:?}");
    }

    #[test]
    fn step_kind_mirrors_frontend_including_provides_and_other() {
        let mut provides = HashMap::new();
        provides.insert("my-custom-search".into(), vec!["lit-search".into()]);
        assert_eq!(
            step_kind(&mk_step("自定义检索", "s", &["my-custom-search"], &[]), &provides),
            "search"
        );
        assert_eq!(
            step_kind(&mk_step("大纲", "o", &[], &["outline.md"]), &provides),
            "outline"
        );
        assert_eq!(
            step_kind(&mk_step("定稿", "f", &["bib-check", "quarto-render"], &[]), &provides),
            "final"
        );
        assert_eq!(
            step_kind(&mk_step("数据登记", "d", &[], &["data/README.md"]), &provides),
            "other"
        );
    }

    #[test]
    fn rework_chain_derives_real_timestamps_without_fabricating_missing_ones() {
        let proj = make_temp_proj("rework");
        let mut snap = base_snapshot(&proj.0);
        snap.reworks.push(ReworkDto {
            id: "20261201-lit-search".into(),
            draft: ReworkDraft {
                from_step: "综述初稿".into(),
                to_step: "文献检索与筛选".into(),
                to_workspace_id: "ws-search".into(),
                to_workspace_name: "lit-search".into(),
                topics: vec!["4.3 节补充 2019 年后临床对照研究".into()],
                reason: "4.3 节只有 2 篇可写正文".into(),
                clues: String::new(),
                scale: Some(5),
                chain: vec!["文献精读与笔记".into(), "综述大纲".into()],
                reads: Vec::new(),
                ..Default::default()
            },
            sent_at: "2026-12-01T14:00:00+08:00".into(),
            rel_path: ".ccode/rework/20261201-lit-search.json".into(),
            chain_state: ChainState {
                started: vec![ChainStart {
                    step: "文献精读与笔记".into(),
                    at: "2026-12-01T15:10:00+08:00".into(),
                    skipped: false,
                }],
                stopped: false,
            },
        });
        // 检索有真实保存记录，但 step-rounds.jsonl 缺检索开工记录 -> started_at 必须为 None，不补造
        snap.acceptances.push(AcceptanceLogEntry {
            goal_name: "lit-search / 补料".into(),
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            scene_ref: Some("ws-search".into()),
            decided_at: "2026-12-01T15:00:00+08:00".into(),
            paths: vec!["papers/included.md".into(), "papers/included.json".into()],
            ..Default::default()
        });

        let ov = build_overview_from_snapshot(&snap);
        assert_eq!(ov.active_threads.len(), 1);
        let th = &ov.active_threads[0];
        assert_eq!(th.id, "20261201-lit-search");
        assert_eq!(th.steps.len(), 3);
        assert_eq!(th.steps[0].status, "done");
        assert_eq!(th.steps[0].started_at, None, "缺开工记录时不许补造时间");
        assert_eq!(th.steps[0].saved_at.as_deref(), Some("2026-12-01T15:00:00+08:00"));
        assert_eq!(th.steps[1].status, "active");
        assert_eq!(th.steps[1].started_at.as_deref(), Some("2026-12-01T15:10:00+08:00"));
        assert_eq!(th.steps[2].status, "queued");
        assert_eq!(th.steps[2].queue_reason.as_deref(), Some("等「精读」保存"));
    }

    #[test]
    fn restart_pending_resume_detects_pre_start_save_and_respects_dismiss() {
        let proj = make_temp_proj("resume");
        let _cfg = crate::storage::redirect_config_root(&proj.0);
        let mut snap = base_snapshot(&proj.0);
        snap.process_started_at = "2026-12-02T10:00:00+08:00".into();
        snap.reworks.push(ReworkDto {
            id: "rw-restart".into(),
            draft: ReworkDraft {
                from_step: "综述初稿".into(),
                to_step: "文献检索与筛选".into(),
                to_workspace_id: "ws-search".into(),
                to_workspace_name: "lit-search".into(),
                topics: vec!["补 4.3 节文献".into()],
                reason: "太薄".into(),
                clues: String::new(),
                scale: None,
                chain: vec!["文献精读与笔记".into()],
                reads: Vec::new(),
                ..Default::default()
            },
            sent_at: "2026-12-01T20:00:00+08:00".into(),
            rel_path: ".ccode/rework/rw-restart.json".into(),
            chain_state: ChainState::default(),
        });
        snap.acceptances.push(AcceptanceLogEntry {
            goal_name: "lit-search".into(),
            kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
            scene_ref: Some("ws-search".into()),
            decided_at: "2026-12-01T21:30:00+08:00".into(),
            paths: vec!["papers/included.md".into()],
            ..Default::default()
        });

        let ov = build_overview_from_snapshot(&snap);
        assert_eq!(ov.pending_resumes.len(), 1);
        assert_eq!(ov.pending_resumes[0].next_step, "精读");
        assert!(ov.todos.iter().any(|t| t.kind == "resume"));

        dismiss_resumes_sync(&snap.root_str, vec![ov.pending_resumes[0].key.clone()]).unwrap();
        snap.ui_state = read_ui_state(&snap.root_str);
        let ov2 = build_overview_from_snapshot(&snap);
        assert!(ov2.pending_resumes.is_empty());
    }

    #[test]
    fn dispatch_thread_redacts_secrets_and_close_persists_with_50_cap() {
        let proj = make_temp_proj("dispatch");
        let _cfg = crate::storage::redirect_config_root(&proj.0);
        let mut snap = base_snapshot(&proj.0);
        snap.assistant_turns.push(AssistantTurnDto {
            at: "2026-12-02T09:00:00+08:00".into(),
            question: "请精读补一下".into(),
            answer: "好的".into(),
            connection: "Claude Code".into(),
            basis: String::new(),
            cost_usd: None,
            dispatched: Some(DispatchRecordDto {
                at: "2026-12-02T09:00:05+08:00".into(),
                target: "step".into(),
                step: Some(2),
                title: "补读 Smith 2023".into(),
                mode: "resume".into(),
                mail_id: None,
                task_id: None,
                worktree_path: None,
                note: "不要把 sk-ant-api03-secretvalue1234567890abcdef 泄露出去".into(),
                base_ahead: None,
                echoed: Some("review".into()),
                echoed_at: Some("2026-12-02T09:12:00+08:00".into()),
            }),
            echo_of: None,
            proposals: None,
            member: None,
        });
        snap.assistant_turns.push(AssistantTurnDto {
            at: "2026-12-02T09:12:00+08:00".into(),
            question: String::new(),
            answer: "精读已经做完，token sk-proj-abcdef1234567890abcdef1234567890 已脱敏".into(),
            connection: "项目助手".into(),
            basis: String::new(),
            cost_usd: None,
            dispatched: None,
            echo_of: Some("2026-12-02T09:00:00+08:00".into()),
            proposals: None,
            member: None,
        });

        let ov = build_overview_from_snapshot(&snap);
        assert_eq!(ov.active_threads.len(), 1);
        let tid = ov.active_threads[0].id.clone();
        assert_eq!(tid, "2026-12-02T09:00:00+08:00#0");
        assert!(!ov.active_threads[0].reason.contains("sk-ant-api03"), "必须脱敏");

        // 写满 55 条收起记录，验证上限 50
        for i in 0..55 {
            close_thread_sync(&snap.root_str, &format!("old-{i}"), false).unwrap();
        }
        close_thread_sync(&snap.root_str, &tid, false).unwrap();
        let state = read_ui_state(&snap.root_str);
        assert_eq!(state.closed_threads.len(), ARCHIVED_THREAD_CAP);
        assert!(state.closed_threads.iter().any(|c| c.id == tid));

        snap.ui_state = state;
        let ov2 = build_overview_from_snapshot(&snap);
        assert!(ov2.active_threads.is_empty());
        assert_eq!(ov2.archived_threads.len(), 1);
    }

    #[test]
    fn mixed_round_flagged_when_multiple_rounds_in_same_window() {
        let proj = make_temp_proj("mixed");
        let mut snap = base_snapshot(&proj.0);
        snap.reworks.push(ReworkDto {
            id: "rw-mix".into(),
            draft: ReworkDraft {
                from_step: "综述初稿".into(),
                to_step: "文献检索与筛选".into(),
                to_workspace_id: "ws-search".into(),
                to_workspace_name: "lit-search".into(),
                topics: vec!["补文献".into()],
                reason: "缺证据".into(),
                clues: String::new(),
                scale: None,
                chain: Vec::new(),
                reads: Vec::new(),
                ..Default::default()
            },
            sent_at: "2026-12-01T10:00:00+08:00".into(),
            rel_path: ".ccode/rework/rw-mix.json".into(),
            chain_state: ChainState::default(),
        });
        snap.rounds.push(RoundStart {
            workspace_id: "ws-search".into(),
            step: "文献检索与筛选".into(),
            kind: "rework".into(),
            rework_id: Some("rw-mix".into()),
            inbox_item_ids: Vec::new(),
            at: "2026-12-01T10:01:00+08:00".into(),
        });
        snap.rounds.push(RoundStart {
            workspace_id: "ws-search".into(),
            step: "文献检索与筛选".into(),
            kind: "fresh".into(),
            rework_id: None,
            inbox_item_ids: Vec::new(),
            at: "2026-12-01T10:20:00+08:00".into(),
        });
        let ov = build_overview_from_snapshot(&snap);
        assert!(ov.active_threads[0].mixed_round);
    }

    #[test]
    fn owner_dm_round_trip_redacts_secrets_and_updates_card() {
        let proj = make_temp_proj("owner-dm");
        let _cfg = crate::storage::redirect_config_root(&proj.0);
        let mut cfg = crate::projects::ProjectConfigDto::default();
        cfg.steps = vec![mk_step("文献检索与筛选", "lit-search", &["lit-search"], &["papers/included.md"])];
        crate::projects::write_config_at(&proj.0, &cfg).unwrap();

        let root_str = proj.0.to_string_lossy().into_owned();
        let added = owner_dm_append_sync(
            &root_str,
            "文献检索与筛选",
            OwnerDmEntryInput {
                kind: "qa".into(),
                actor_name: "检索".into(),
                actor_avatar: Some("检".into()),
                model_label: Some("Claude Code · sonnet".into()),
                how: Some("copy".into()),
                question: Some("看看令牌 sk-ant-api03-secretvalue1234567890abcdef".into()),
                text: "已核对，回复里 sk-proj-abcdef1234567890abcdef1234567890 必须打码".into(),
                card_status: Some("pending".into()),
                payload: Some(serde_json::json!({ "note": "secret sk-ant-api03-xyz1234567890abcdef" })),
            },
        )
        .unwrap();
        assert!(!added.text.contains("sk-proj-abcdef"));
        assert!(!added.question.as_deref().unwrap().contains("sk-ant-api03"));
        assert!(!added.payload.as_ref().unwrap()["note"].as_str().unwrap().contains("sk-ant-api03"));

        owner_dm_update_card_sync(&root_str, "文献检索与筛选", &added.id, "accepted").unwrap();
        let snap = owner_dm_read_sync(&root_str, "文献检索与筛选").unwrap();
        assert_eq!(snap.entries.len(), 1);
        assert_eq!(snap.entries[0].card_status.as_deref(), Some("accepted"));

        owner_dm_clear_sync(&root_str, "文献检索与筛选").unwrap();
        let after = owner_dm_read_sync(&root_str, "文献检索与筛选").unwrap();
        assert!(after.entries.is_empty());
    }

    #[test]
    fn helper_kickoff_ready_enforces_hard_pause_and_propose_task_blocks_secrets() {
        let proj = make_temp_proj("helper-signals");
        let _cfg = crate::storage::redirect_config_root(&proj.0);
        let mut step = mk_step("文献检索与筛选", "lit-search", &["lit-search"], &["papers/included.md"]);
        step.decision_mode = "hard_pause".into();
        step.decisions = vec![crate::projects::DecisionDto {
            q: "时间范围".into(),
            options: vec!["近5年".into(), "近10年".into()],
        }];
        let mut cfg = crate::projects::ProjectConfigDto::default();
        cfg.steps = vec![step];
        crate::projects::write_config_at(&proj.0, &cfg).unwrap();

        let root_str = proj.0.to_string_lossy().into_owned();
        // 未回答必答决定时硬拦截
        let code_blocked = helper_kickoff_ready_cli(&[
            "--project".into(),
            root_str.clone(),
            "--step".into(),
            "文献检索与筛选".into(),
        ]);
        assert_eq!(code_blocked, 1);

        // 写进草稿已定方向后放行
        fs::create_dir_all(proj.0.join(".ccode/drafts")).unwrap();
        fs::write(
            proj.0.join(".ccode/drafts/lit-search.md"),
            "# 任务书草稿\n\n## 已定方向\n\n- 时间范围：近5年\n",
        )
        .unwrap();
        let code_ok = helper_kickoff_ready_cli(&[
            "--project".into(),
            root_str.clone(),
            "--step".into(),
            "文献检索与筛选".into(),
            "--note".into(),
            "范围已确认".into(),
            "--scale".into(),
            "20".into(),
        ]);
        assert_eq!(code_ok, 0);

        // propose-task 含疑似密钥必须拦截（§26.2 第 6 条）
        let code_secret = helper_propose_task_cli(&[
            "--project".into(),
            root_str.clone(),
            "--step".into(),
            "文献检索与筛选".into(),
            "--title".into(),
            "补查文献".into(),
            "--task".into(),
            "请使用 sk-ant-api03-secretvalue1234567890abcdef 拉取".into(),
        ]);
        assert_eq!(code_secret, 1);

        // 正常 propose-task 写入待确认卡
        let code_prop = helper_propose_task_cli(&[
            "--project".into(),
            root_str.clone(),
            "--step".into(),
            "文献检索与筛选".into(),
            "--title".into(),
            "补查 2024 年临床研究".into(),
            "--task".into(),
            "补充 PubMed 近两年临床对照试验".into(),
            "--done".into(),
            "更新 papers/included.md".into(),
        ]);
        assert_eq!(code_prop, 0);

        let snap = owner_dm_read_sync(&root_str, "文献检索与筛选").unwrap();
        assert_eq!(snap.entries.len(), 2);
        assert_eq!(snap.entries[0].kind, "kickoff_ready");
        assert_eq!(snap.entries[1].kind, "propose_task");
        assert_eq!(snap.entries[1].card_status.as_deref(), Some("pending"));
    }

    #[test]
    fn owner_unified_context_fuses_draft_dm_and_inbox() {
        let proj = make_temp_proj("unified-ctx");
        let root_str = proj.0.to_string_lossy().into_owned();
        let toml = r#"
topic = "氢能电解槽寿命综述"

[[steps]]
name = "文献检索与筛选"
workspace_name = "lit-search"
brief = "系统检索 2020-2026 英文顶刊"
expected_artifacts = ["papers/included.md"]
"#;
        fs::write(proj.0.join(".ccode/project.toml"), toml).unwrap();
        fs::create_dir_all(proj.0.join(".ccode/drafts")).unwrap();
        fs::write(
            proj.0.join(".ccode/drafts/lit-search.md"),
            "# 检索任务书草稿\n优先 Web of Science 与 Scopus\n",
        )
        .unwrap();
        owner_dm_append_sync(
            &root_str,
            "文献检索与筛选",
            OwnerDmEntryInput {
                kind: "qa".into(),
                actor_name: "检索".into(),
                actor_avatar: None,
                model_label: Some("直连 · gpt-4o-mini".into()),
                how: Some("direct".into()),
                question: Some("要不要纳入会议论文？".into()),
                text: "只纳入近三年顶会全文，排除短摘要。".into(),
                card_status: None,
                payload: None,
            },
        )
        .unwrap();
        crate::owner_inbox::add_inbox_item_at(
            &proj.0,
            crate::owner_inbox::OwnerInboxAddInput {
                step_key: "lit-search".into(),
                step_name: "文献检索与筛选".into(),
                source: "you".into(),
                kind: "instruction".into(),
                thread_id: None,
                summary: "补查 2026 年 Nature Energy 综述".into(),
                detail: None,
                dedupe_key: None,
            },
        )
        .unwrap();

        let cfg = read_config_at(&proj.0).config;
        let step = resolve_step_in_project(&proj.0, "文献检索与筛选").unwrap();
        let ctx = build_owner_unified_context(&proj.0, &step, &cfg);

        assert!(ctx.system_summary.contains("氢能电解槽寿命综述"));
        assert!(ctx.system_summary.contains("Web of Science"));
        assert!(ctx.system_summary.contains("补查 2026 年 Nature Energy 综述"));
        assert_eq!(ctx.dm_history.len(), 2, "私聊问答应转为结构化多轮消息");
        assert!(ctx.compact_memory.contains("只纳入近三年顶会全文"));

        let snippet = owner_dm_memory_snippet(&proj.0, "文献检索与筛选");
        assert!(snippet.contains("只纳入近三年顶会全文"));
        assert!(snippet.contains("Web of Science"));
    }

    #[test]
    fn readonly_stream_registry_preserves_early_cancel_and_rejects_unknown_ids() {
        assert!(!owner_dm_cancel("nonexistent-stream-999".into()));
        assert!(!owner_dm_is_cancelled("nonexistent-stream-999"));

        let sid = "test-early-cancel-stream";
        owner_dm_register_stream(sid);
        assert!(owner_dm_cancel(sid.into()));
        // 再次调用 register_stream（例如进入 spawn_blocking 内部）不得抹掉已送达的早到取消信号
        owner_dm_register_stream(sid);
        assert!(owner_dm_is_cancelled(sid));
        assert!(owner_dm_bind_run(sid, "run-xyz"));
        owner_dm_finish_stream(sid);
        assert!(!owner_dm_is_cancelled(sid));
    }
}
