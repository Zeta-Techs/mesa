//! 负责人自己提单（`mesa_helper rework`）、授权清单与防失控封顶（docs/design-expert-roster.md §8 / §26，P2）。
//!
//! 硬约束（每条由程序机械执行，不靠提示词、不让 AI 自报）：
//! - 单的类按目标步骤的 `stepKind` 机械判定（`search/notes` → 补文献、`outline` → 改大纲、`writing` → 改初稿、
//!   `analysis` → 重出分析、`clean` → 改清洗规则、`final` → 定稿重跑、`experiment` / `design` 永远要你点、
//!   其余 `other` 归要你点）。
//! - 发单方按工作目录 `paths::same_path` 认，AI 不能冒充别的步骤；`--to` 必须严格在上游（目标步序号 < 发单步序号）。
//! - 委派/补料单严禁包含疑似密钥（§26.2 第 6 条），命中直接拒收。
//! - 封顶硬编码在 Rust：单件事最多牵动 4 步；每项目每天最多自动发 3 张单；每项目同时最多 1 件自动事在办；
//!   跨项目全局同时自动最多 2 件；链上负责人再提的单一律进「等你的事」（只有一层，§26.3）；每步每天自动待办轮最多 4 轮。
//! - 授权清单存 `<项目根>/.ccode/project.toml` 的 `[group.delegation]`；老项目缺少该段时 `configured = false`，
//!   默认全部要你点，直到你主动开启。
//! - 连续 3 次原样批准且交差未退回的「要你点」类别，程序出一次放开建议卡；「永远要你点」与「谁都不能」永不出卡。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::owner_inbox::{add_inbox_item_at, step_key_for, OwnerInboxAddInput};
use crate::paths::same_path;
use crate::projects::{read_config_at, StepDto};
use crate::sessions::{expand_tilde, now_iso, redact_sensitive_text};
use crate::step_loop::{create_rework_at, list_reworks_at, read_rounds_at, ReworkDraft, ReworkDto};
use crate::workspaces::{list_workspaces_sync, WorkspaceDto};

const OUTBOX_REWORK_REL: &str = ".ccode/local/outbox-rework.jsonl";
const OUTBOX_FEEDBACK_REL: &str = ".ccode/local/outbox-rework-feedback.jsonl";
const PENDING_ORDERS_REL: &str = ".ccode/local/pending-orders.jsonl";
const PROCESSED_OUTBOX_REL: &str = ".ccode/local/processed-outbox-rework.json";
const DELEGATION_LOCK_REL: &str = ".ccode/local/.delegation.lock";

pub(crate) const MAX_CHAIN_STEPS: usize = 4;
pub(crate) const MAX_AUTO_ORDERS_PER_PROJECT_DAY: usize = 3;
pub(crate) const MAX_ACTIVE_AUTO_PER_PROJECT: usize = 1;
pub(crate) const MAX_GLOBAL_CONCURRENT_AUTO: usize = 2;
pub(crate) const MAX_AUTO_INBOX_ROUNDS_PER_STEP_DAY: usize = 4;
pub(crate) const CLEAN_APPROVAL_PROMOTION_THRESHOLD: usize = 3;

/// 默认「自己办」的 7 项（§8.3，2026-11-27 + 2026-11-30）
pub(crate) const DEFAULT_AUTO_ALLOWED: [&str; 7] = [
    "search_lit",
    "read_notes",
    "downstream_followup",
    "new_fulltext",
    "self_check",
    "ask_peer",
    "final_rerender",
];

/// 允许用户勾选放开的「要你点」类别（含 K4 撞额度恢复重开，默认关）
pub(crate) const OPT_IN_DELEGABLE: [&str; 5] = [
    "revise_outline",
    "revise_draft",
    "redo_analysis",
    "change_clean_rules",
    "quota_auto_resume",
];

/// 永远要你点（清单不给勾、写入时强制剔除，永不出放开建议卡）
pub(crate) const ALWAYS_ASK_KINDS: [&str; 3] = [
    "rerun_experiment",
    "change_design",
    "other_step",
];

// ===== DTO =====

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DelegationConfigDto {
    /// true = 项目已明确配置 `[group.delegation]`；false = 老项目未配置，默认全部要你点
    pub configured: bool,
    /// 项目级「暂停自动」总开关（§18.3）
    #[serde(default)]
    pub paused: bool,
    /// 已放开「自己办」的类别（不含 ALWAYS_ASK_KINDS）
    #[serde(default)]
    pub auto_allowed: Vec<String>,
    /// 用户点过「不用」不再提醒放开的类别（拍板第 64 条）
    #[serde(default)]
    pub dismissed_promotions: Vec<String>,
    /// 每类连续原样批准且交差未退回的线程 id 列表（最多留 3 条）
    #[serde(default)]
    pub clean_approvals: HashMap<String, Vec<String>>,
}

impl Default for DelegationConfigDto {
    fn default() -> Self {
        Self {
            configured: false,
            paused: false,
            auto_allowed: Vec::new(),
            dismissed_promotions: Vec::new(),
            clean_approvals: HashMap::new(),
        }
    }
}

pub(crate) fn recommended_delegation_config() -> DelegationConfigDto {
    DelegationConfigDto {
        configured: true,
        paused: false,
        auto_allowed: DEFAULT_AUTO_ALLOWED.iter().map(|s| s.to_string()).collect(),
        dismissed_promotions: Vec::new(),
        clean_approvals: HashMap::new(),
    }
}

/// 待你批准的清单外 / 撞封顶委派或补料单（§8.2 / §26.3）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingOrderDto {
    pub id: String,
    pub at: String,
    /// owner | assistant | you
    pub origin: String,
    pub from_step: String,
    pub to_step: String,
    pub to_workspace_id: String,
    pub to_workspace_name: String,
    /// Mesa 机械判定的单类（search_lit / read_notes / revise_outline / ...）
    pub order_kind: String,
    pub topics: Vec<String>,
    pub reason: String,
    #[serde(default)]
    pub clues: String,
    #[serde(default)]
    pub scale: Option<u32>,
    #[serde(default)]
    pub chain: Vec<String>,
    #[serde(default)]
    pub reads: Vec<String>,
    /// 可选：允许目标负责人修改的路径范围（迁入统一派活单底座后与 `desk send --scope` 同口径）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scope: Vec<String>,
    /// 可选：建议目标负责人交差前自跑的机械验收命令
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify: Option<String>,
    /// 为什么没自动发（如「不在授权清单内」「已暂停自动」「今日自动单已达 3 张上限」「链上负责人不能再自动提单」）
    pub gate_reason: String,
    /// pending | approved | dismissed
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
}

/// 连续 3 次原样批准后，Mesa 给出的放开授权建议卡（§8.3 / 拍板第 64 条）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DelegationPromotionDto {
    pub order_kind: String,
    pub label: String,
    pub thread_ids: Vec<String>,
}

/// 发单方工作区 `.ccode/local/outbox-rework.jsonl` 的单行格式
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxReworkLine {
    id: String,
    at: String,
    to: String,
    topics: Vec<String>,
    reason: String,
    #[serde(default)]
    clues: String,
    #[serde(default)]
    scale: Option<u32>,
    #[serde(default)]
    reads: Vec<String>,
    #[serde(default)]
    scope: Vec<String>,
    #[serde(default)]
    verify: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxFeedbackLine {
    id: String,
    at: String,
    to: String,
    accepted: bool,
    message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CollectOutboxResultDto {
    pub auto_dispatched: usize,
    pub queued_for_approval: usize,
    pub rejected: usize,
}

// ===== 机械判单类 & 密钥扫描 =====

/// 严格按目标步的 `stepKind` 机械分类，绝不信 AI 自报（§8.3）
pub(crate) fn classify_order_kind(target_step_kind: &str) -> &'static str {
    match target_step_kind {
        "search" => "search_lit",
        "notes" => "read_notes",
        "outline" => "revise_outline",
        "writing" | "draft" => "revise_draft",
        "analysis" => "redo_analysis",
        "clean" => "change_clean_rules",
        "final" | "polish" => "final_rerender",
        "experiment" => "rerun_experiment",
        "design" => "change_design",
        _ => "other_step",
    }
}

pub(crate) fn order_kind_label(kind: &str) -> &'static str {
    match kind {
        "search_lit" => "补检文献",
        "read_notes" => "补读、补写精读笔记",
        "downstream_followup" => "保存后自动往下走与下游跟进",
        "new_fulltext" => "新全文到了自动补读",
        "self_check" => "交前按核验自查改",
        "ask_peer" => "负责人间问事、告知",
        "final_rerender" => "定稿重跑核对与渲染",
        "revise_outline" => "退回去改大纲",
        "revise_draft" => "退回去改初稿",
        "redo_analysis" => "重出分析的数和图",
        "change_clean_rules" => "改清洗规则",
        "quota_auto_resume" => "撞额度停了，额度恢复后自动重开",
        "rerun_experiment" => "重跑实验",
        "change_design" => "改研究设计",
        _ => "其他步骤改动",
    }
}

fn is_configurable_kind(kind: &str) -> bool {
    DEFAULT_AUTO_ALLOWED.contains(&kind) || OPT_IN_DELEGABLE.contains(&kind)
}

fn check_order_no_secrets(
    topics: &[String],
    reason: &str,
    clues: &str,
    reads: &[String],
    verify: Option<&str>,
) -> Result<(), String> {
    crate::agent_dispatch::ensure_valid_depth(1)?;
    let mut fields: Vec<(&str, &str)> = vec![("提单原因", reason), ("补充线索", clues)];
    if let Some(v) = verify {
        fields.push(("验收命令", v));
    }
    for t in topics {
        fields.push(("补料主题", t.as_str()));
    }
    for r in reads {
        fields.push(("参考篇目", r.as_str()));
    }
    crate::agent_dispatch::ensure_no_embedded_secrets(&fields)
}

fn append_contract_to_detail(reason: &str, scope: &[String], verify: Option<&str>) -> String {
    let mut out = reason.trim().to_string();
    let mut parts = Vec::new();
    if !scope.is_empty() {
        parts.push(format!("允许修改范围：{}", scope.join(", ")));
    }
    if let Some(v) = verify.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("完工验收命令：{v}"));
    }
    if !parts.is_empty() {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&format!("[派活约束 · {}]", parts.join(" ｜ ")));
    }
    out
}

// ===== 读 / 写 `.ccode/project.toml` 中的 `[group.delegation]` =====

fn project_toml_path(root: &Path) -> PathBuf {
    root.join(".ccode").join("project.toml")
}

pub(crate) fn read_delegation_at(root: &Path) -> DelegationConfigDto {
    let Ok(text) = fs::read_to_string(project_toml_path(root)) else {
        return DelegationConfigDto::default();
    };
    let Ok(val) = text.parse::<toml::Value>() else {
        return DelegationConfigDto::default();
    };
    let Some(deleg) = val
        .get("group")
        .and_then(|g| g.get("delegation"))
        .and_then(|d| d.as_table())
    else {
        return DelegationConfigDto::default();
    };
    let paused = deleg.get("paused").and_then(|v| v.as_bool()).unwrap_or(false);
    let auto_allowed = deleg
        .get("auto_allowed")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .filter(|k| is_configurable_kind(k))
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let dismissed_promotions = deleg
        .get("dismissed_promotions")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let mut clean_approvals: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(tbl) = deleg.get("clean_approvals").and_then(|v| v.as_table()) {
        for (k, v) in tbl {
            if let Some(arr) = v.as_array() {
                let ids: Vec<String> = arr
                    .iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect();
                if !ids.is_empty() {
                    clean_approvals.insert(k.clone(), ids);
                }
            }
        }
    }
    DelegationConfigDto {
        configured: true,
        paused,
        auto_allowed,
        dismissed_promotions,
        clean_approvals,
    }
}

fn sanitize_delegation(mut cfg: DelegationConfigDto) -> DelegationConfigDto {
    let mut seen = HashSet::new();
    cfg.auto_allowed.retain(|k| is_configurable_kind(k) && seen.insert(k.clone()));
    cfg.configured = true;
    cfg
}

pub(crate) fn write_delegation_at(
    root: &Path,
    cfg: DelegationConfigDto,
) -> Result<DelegationConfigDto, String> {
    use toml_edit::{Array, Item, Table};
    let clean = sanitize_delegation(cfg);
    let str_array = |items: &[String]| {
        let mut arr = Array::new();
        for s in items {
            arr.push(s.as_str());
        }
        Item::Value(arr.into())
    };
    let mut deleg_tbl = Table::new();
    deleg_tbl.insert("paused", toml_edit::value(clean.paused));
    deleg_tbl.insert("auto_allowed", str_array(&clean.auto_allowed));
    if !clean.dismissed_promotions.is_empty() {
        deleg_tbl.insert("dismissed_promotions", str_array(&clean.dismissed_promotions));
    }
    if !clean.clean_approvals.is_empty() {
        let mut ca = Table::new();
        let mut kinds: Vec<&String> = clean.clean_approvals.keys().collect();
        kinds.sort();
        for k in kinds {
            ca.insert(k, str_array(&clean.clean_approvals[k]));
        }
        deleg_tbl.insert("clean_approvals", Item::Table(ca));
    }
    // 走档案卡同一把 project_config_lock + toml_edit 增量改 + 原子写（不重排、不丢注释）
    crate::projects::edit_project_toml_at(root, move |doc| {
        set_group_subtable(doc, "delegation", deleg_tbl);
    })?;
    Ok(clean)
}

/// 把 `[group.<name>]` 整段换成给定表；`[group]` 不存在时建成隐式表（不落空的 `[group]` 头）
pub(crate) fn set_group_subtable(doc: &mut toml_edit::DocumentMut, name: &str, table: toml_edit::Table) {
    let group = doc
        .entry("group")
        .or_insert_with(|| {
            let mut t = toml_edit::Table::new();
            t.set_implicit(true);
            toml_edit::Item::Table(t)
        });
    if !group.is_table() {
        let mut t = toml_edit::Table::new();
        t.set_implicit(true);
        *group = toml_edit::Item::Table(t);
    }
    if let Some(gt) = group.as_table_mut() {
        gt.insert(name, toml_edit::Item::Table(table));
    }
}

// ===== 封顶计算与授权判定（§8.3 / §26.5） =====

/// 自动单超过这么久还没办完，不再占「同时在办」名额（人放着不管的单不能把自动委派永久锁死）
const STALE_ORDER_HOURS: i64 = 72;

fn parse_ts(iso: &str) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(iso.trim()).ok()
}

/// 时间戳落在本机时区的哪一天（`now_iso` 是 UTC，直接截前 10 位会让「每天」在北京时间早 8 点翻篇）
pub(crate) fn local_day_of(iso: &str) -> Option<chrono::NaiveDate> {
    parse_ts(iso).map(|t| t.with_timezone(&chrono::Local).date_naive())
}

/// 是否是本机时区的「今天」：每日封顶（自动单 / 自动开轮 / 问事）统一用它
pub(crate) fn is_local_today(iso: &str) -> bool {
    local_day_of(iso) == Some(chrono::Local::now().date_naive())
}

/// 某步工作区在 `since` 之后有没有保存进项目（验收账本里的 pipeline_merge，goal_name 形如「<工作区名> / <分支>」）
pub(crate) fn step_saved_since(
    acceptances: &[crate::projects::AcceptanceLogEntry],
    workspace_name: &str,
    since: &str,
) -> bool {
    let ws = workspace_name.trim();
    if ws.is_empty() {
        return false;
    }
    first_save_since(acceptances, ws, since).is_some()
}

/// 某步工作区在 `since` 之后第一次保存进项目的时刻
fn first_save_since(
    acceptances: &[crate::projects::AcceptanceLogEntry],
    workspace_name: &str,
    since: &str,
) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    let since = parse_ts(since)?;
    let prefix = format!("{workspace_name} / ");
    acceptances
        .iter()
        .filter(|e| {
            e.kind == crate::review_contract::KIND_PIPELINE_MERGE
                && (e.goal_name.starts_with(&prefix) || e.goal_name == workspace_name)
        })
        .filter_map(|e| parse_ts(&e.decided_at))
        .filter(|t| *t >= since)
        .min()
}

fn workspace_of_step<'a>(steps: &'a [StepDto], step_name: &str) -> Option<&'a str> {
    steps
        .iter()
        .find(|s| s.name == step_name)
        .map(|s| s.workspace_name.as_str())
}

/// 一张补料单是否还「在办」：没停、没放过期，且目标步保存之前、或链上还有步骤没开 / 开了还没保存。
/// 只补一步（链为空）的单在目标步保存进项目后即算办完
pub(crate) fn rework_in_progress(
    r: &ReworkDto,
    steps: &[StepDto],
    acceptances: &[crate::projects::AcceptanceLogEntry],
    now: chrono::DateTime<chrono::FixedOffset>,
) -> bool {
    if r.chain_state.stopped {
        return false;
    }
    let Some(sent) = parse_ts(&r.sent_at) else {
        return false;
    };
    if now.signed_duration_since(sent) > chrono::Duration::hours(STALE_ORDER_HOURS) {
        return false;
    }
    let target_ws = if r.draft.to_workspace_name.trim().is_empty() {
        workspace_of_step(steps, &r.draft.to_step).unwrap_or("")
    } else {
        r.draft.to_workspace_name.as_str()
    };
    if !step_saved_since(acceptances, target_ws, &r.sent_at) {
        return true;
    }
    r.draft.chain.iter().any(|step| {
        match r.chain_state.started.iter().find(|s| &s.step == step) {
            None => true,
            Some(start) if start.skipped => false,
            Some(start) => !step_saved_since(
                acceptances,
                workspace_of_step(steps, step).unwrap_or(""),
                &start.at,
            ),
        }
    })
}

fn now_fixed() -> chrono::DateTime<chrono::FixedOffset> {
    chrono::Local::now().fixed_offset()
}

fn active_auto_reworks_at(root: &Path, reworks: &[ReworkDto]) -> usize {
    let steps = read_config_at(root).config.steps;
    let acceptances = crate::projects::read_acceptance_log_at(root);
    let now = now_fixed();
    reworks
        .iter()
        .filter(|r| r.draft.auto && rework_in_progress(r, &steps, &acceptances, now))
        .count()
}

pub(crate) fn count_global_active_auto_orders() -> usize {
    let Ok(conn) = crate::workspaces::db() else {
        return 0;
    };
    let Ok(projects) = crate::projects::list_projects_in(&conn) else {
        return 0;
    };
    projects
        .iter()
        .map(|p| {
            let root = Path::new(&p.path);
            active_auto_reworks_at(root, &list_reworks_at(root))
        })
        .sum()
}

/// 判定某张单能否按授权清单自动发出；返回 Ok(()) 允许自动，Err(reason) 转进「等你的事」
pub(crate) fn evaluate_auto_gate(
    root: &Path,
    cfg: &DelegationConfigDto,
    order_kind: &str,
    from_step: &str,
    to_step: &str,
    chain_len: usize,
    global_active_override: Option<usize>,
) -> Result<(), String> {
    if !cfg.configured {
        return Err("本项目还没开启「负责人可以自己办的事」（老项目默认全手动）".into());
    }
    if cfg.paused {
        return Err("项目群已开启「暂停自动」，暂由你手动决定".into());
    }
    if ALWAYS_ASK_KINDS.contains(&order_kind) {
        return Err(format!("「{}」属于永远由你拍板的事项", order_kind_label(order_kind)));
    }
    if !cfg.auto_allowed.iter().any(|k| k == order_kind) {
        return Err(format!("「{}」不在「负责人可以自己办的事」里", order_kind_label(order_kind)));
    }
    if 1 + chain_len > MAX_CHAIN_STEPS {
        return Err(format!("牵动步骤超过单件事最多 {MAX_CHAIN_STEPS} 步上限"));
    }

    let reworks = list_reworks_at(root);
    let steps = read_config_at(root).config.steps;
    let acceptances = crate::projects::read_acceptance_log_at(root);
    let now = now_fixed();
    let in_progress: Vec<&ReworkDto> = reworks
        .iter()
        .filter(|r| rework_in_progress(r, &steps, &acceptances, now))
        .collect();

    // 每项目每天（本机时区）最多自动发 3 张单
    let today_auto = reworks
        .iter()
        .filter(|r| r.draft.auto && is_local_today(&r.sent_at))
        .count();
    if today_auto >= MAX_AUTO_ORDERS_PER_PROJECT_DAY {
        return Err(format!("今日自动发单已达 {MAX_AUTO_ORDERS_PER_PROJECT_DAY} 张上限"));
    }

    // 只有一层（§26.3）：发单方自己是某张还在办的补料单的目标或链上一步时，不许再自动提单
    let sender_on_active_chain = in_progress.iter().any(|r| {
        r.draft.to_step == from_step || r.draft.chain.iter().any(|c| c == from_step)
    });
    if sender_on_active_chain {
        return Err("这位负责人手上还有一件在办的补料，为防来回互相派活，这张先等你定".into());
    }

    // 每项目同时最多 1 件自动事
    let project_active_auto = in_progress.iter().filter(|r| r.draft.auto).count();
    if project_active_auto >= MAX_ACTIVE_AUTO_PER_PROJECT {
        return Err(format!("本项目已有 {project_active_auto} 件自动事在办，暂不并行加塞"));
    }

    // 跨项目全局同时自动最多 2 件（拍板第 73 条）
    let global_active = global_active_override.unwrap_or_else(count_global_active_auto_orders);
    if global_active >= MAX_GLOBAL_CONCURRENT_AUTO {
        return Err(format!("全局同时自动运行的事项已达 {MAX_GLOBAL_CONCURRENT_AUTO} 件上限"));
    }

    // 目标步今日自动待办轮次封顶 4 轮
    let target_today_rounds = read_rounds_at(root)
        .iter()
        .filter(|r| {
            r.step == to_step
                && matches!(r.kind.as_str(), "inbox" | "rework")
                && is_local_today(&r.at)
        })
        .count();
    if target_today_rounds >= MAX_AUTO_INBOX_ROUNDS_PER_STEP_DAY {
        return Err(format!("「{to_step}」今日自动开轮已达 {MAX_AUTO_INBOX_ROUNDS_PER_STEP_DAY} 轮上限"));
    }

    Ok(())
}

// ===== 待批单（pending-orders.jsonl）读写 =====

fn pending_orders_path(root: &Path) -> PathBuf {
    root.join(PENDING_ORDERS_REL)
}

pub(crate) fn read_pending_orders_at(root: &Path) -> Vec<PendingOrderDto> {
    let Ok(text) = fs::read_to_string(pending_orders_path(root)) else {
        return Vec::new();
    };
    let mut map: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<PendingOrderDto> = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(mut order) = serde_json::from_str::<PendingOrderDto>(t) else {
            continue;
        };
        order.reason = redact_sensitive_text(&order.reason);
        order.clues = redact_sensitive_text(&order.clues);
        order.topics = order.topics.into_iter().map(|s| redact_sensitive_text(&s)).collect();
        if let Some(&pos) = map.get(&order.id) {
            out[pos] = order;
        } else {
            map.insert(order.id.clone(), out.len());
            out.push(order);
        }
    }
    out
}

fn append_pending_order(root: &Path, order: &PendingOrderDto) -> Result<(), String> {
    let path = pending_orders_path(root);
    if let Some(p) = path.parent() {
        fs::create_dir_all(p).map_err(|e| format!("建待批单目录失败：{e}"))?;
    }
    let line = serde_json::to_string(order).map_err(|e| e.to_string())?;
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("写待批单失败：{e}"))?;
    writeln!(f, "{line}").map_err(|e| format!("写待批单失败：{e}"))
}

// ===== 连续 3 次原样批准建议放开（拍板第 64 条） =====

/// 一次批准后的交差情况：Clean = 目标步此后保存进项目，且发单到保存之间只开过一轮（没被你退回重做）；
/// Returned = 保存前又开了别的轮（退回过）；Pending = 还没交差
#[derive(Debug, PartialEq)]
enum ApprovalOutcome {
    Clean,
    Returned,
    Pending,
}

fn approval_outcome(
    rework: Option<&ReworkDto>,
    steps: &[StepDto],
    acceptances: &[crate::projects::AcceptanceLogEntry],
    rounds: &[crate::step_loop::RoundStart],
) -> ApprovalOutcome {
    let Some(r) = rework else {
        return ApprovalOutcome::Returned;
    };
    let ws = if r.draft.to_workspace_name.trim().is_empty() {
        workspace_of_step(steps, &r.draft.to_step).unwrap_or("")
    } else {
        r.draft.to_workspace_name.as_str()
    };
    let (Some(sent), Some(saved)) = (parse_ts(&r.sent_at), first_save_since(acceptances, ws.trim(), &r.sent_at)) else {
        return ApprovalOutcome::Pending;
    };
    let rounds_between = rounds
        .iter()
        .filter(|x| x.step == r.draft.to_step && !matches!(x.kind.as_str(), "ack" | "sync"))
        .filter_map(|x| parse_ts(&x.at))
        .filter(|t| *t >= sent && *t <= saved)
        .count();
    if rounds_between <= 1 {
        ApprovalOutcome::Clean
    } else {
        ApprovalOutcome::Returned
    }
}

/// 「连续 3 次原样批准且交差没被退回」才出放开建议卡（拍板第 64 条）：
/// 记下的最近 3 次批准必须都已交差且都干净；驳回同类单时清零（见 delegation_resolve_pending）
pub(crate) fn compute_promotions(root: &Path, cfg: &DelegationConfigDto) -> Vec<DelegationPromotionDto> {
    let mut out = Vec::new();
    let reworks = list_reworks_at(root);
    let steps = read_config_at(root).config.steps;
    let acceptances = crate::projects::read_acceptance_log_at(root);
    let rounds = read_rounds_at(root);
    for kind in OPT_IN_DELEGABLE {
        if cfg.auto_allowed.iter().any(|k| k == kind) {
            continue;
        }
        if cfg.dismissed_promotions.iter().any(|k| k == kind) {
            continue;
        }
        if let Some(ids) = cfg.clean_approvals.get(kind) {
            let all_clean = ids.iter().all(|id| {
                let rid = id.strip_prefix("rework:").unwrap_or(id);
                approval_outcome(reworks.iter().find(|r| r.id == rid), &steps, &acceptances, &rounds)
                    == ApprovalOutcome::Clean
            });
            if ids.len() >= CLEAN_APPROVAL_PROMOTION_THRESHOLD && all_clean {
                out.push(DelegationPromotionDto {
                    order_kind: kind.into(),
                    label: order_kind_label(kind).into(),
                    thread_ids: ids.iter().take(3).cloned().collect(),
                });
            }
        }
    }
    out
}

pub(crate) fn record_clean_approval_at(
    root: &Path,
    order_kind: &str,
    thread_id: &str,
) -> Result<DelegationConfigDto, String> {
    if !OPT_IN_DELEGABLE.contains(&order_kind) {
        return Ok(read_delegation_at(root));
    }
    let mut cfg = read_delegation_at(root);
    let entry = cfg.clean_approvals.entry(order_kind.to_string()).or_default();
    if !entry.iter().any(|id| id == thread_id) {
        entry.push(thread_id.to_string());
        if entry.len() > CLEAN_APPROVAL_PROMOTION_THRESHOLD {
            let drain = entry.len() - CLEAN_APPROVAL_PROMOTION_THRESHOLD;
            entry.drain(0..drain);
        }
    }
    write_delegation_at(root, cfg)
}

pub(crate) fn reset_clean_approvals_at(root: &Path, order_kind: &str) -> Result<(), String> {
    let mut cfg = read_delegation_at(root);
    if !cfg.configured || cfg.clean_approvals.remove(order_kind).is_none() {
        return Ok(());
    }
    write_delegation_at(root, cfg).map(|_| ())
}

// ===== 统一收单与分派（负责人 outbox + 项目助手 delegate 共用） =====

/// AI 写的目标步骤名 → 步骤：先认全名 / 工作区名 / 短名的精确匹配；都不中时只有「名字里包含」恰好命中一步才认，
/// 命中多步一律不猜（宁可报找不到，也不把单发错人）
pub(crate) fn resolve_target_step<'a>(steps: &'a [StepDto], target: &str) -> Option<(usize, &'a StepDto)> {
    let needle = target.trim();
    if needle.is_empty() {
        return None;
    }
    if let Some(hit) = steps.iter().enumerate().find(|(_, s)| {
        s.name == needle
            || s.workspace_name == needle
            || crate::project_group::short_step_name(&s.name) == needle
    }) {
        return Some(hit);
    }
    let mut fuzzy = steps.iter().enumerate().filter(|(_, s)| s.name.contains(needle));
    let first = fuzzy.next()?;
    fuzzy.next().is_none().then_some(first)
}

fn default_chain_between(
    steps: &[StepDto],
    target_idx: usize,
    sender_idx: Option<usize>,
    provides: &HashMap<String, Vec<String>>,
) -> Vec<String> {
    // 没有发单步（项目助手代发）：只补目标这一步，不替人把下游全拉进自动链
    let Some(sender_idx) = sender_idx else {
        return Vec::new();
    };
    let end = sender_idx.min(steps.len());
    if target_idx + 1 >= end {
        return Vec::new();
    }
    steps[target_idx + 1..end]
        .iter()
        .filter(|s| {
            let k = crate::project_group::step_kind(s, provides);
            // 实验 / 研究设计默认不进自动链（chainDefaultOff）
            k != "experiment" && k != "design"
        })
        .map(|s| s.name.clone())
        .collect()
}

pub(crate) fn submit_delegated_order_at(
    root: &Path,
    origin: &str,
    from_step: &str,
    sender_idx: Option<usize>,
    to_query: &str,
    topics: Vec<String>,
    reason: String,
    clues: String,
    scale: Option<u32>,
    reads: Vec<String>,
    workspaces: &[WorkspaceDto],
    provides: &HashMap<String, Vec<String>>,
    global_active_override: Option<usize>,
) -> Result<Result<ReworkDto, PendingOrderDto>, String> {
    submit_delegated_order_with_contract_at(
        root,
        origin,
        from_step,
        sender_idx,
        to_query,
        topics,
        reason,
        clues,
        scale,
        reads,
        Vec::new(),
        None,
        workspaces,
        provides,
        global_active_override,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn submit_delegated_order_with_contract_at(
    root: &Path,
    origin: &str,
    from_step: &str,
    sender_idx: Option<usize>,
    to_query: &str,
    topics: Vec<String>,
    reason: String,
    clues: String,
    scale: Option<u32>,
    reads: Vec<String>,
    raw_scope: Vec<String>,
    verify: Option<String>,
    workspaces: &[WorkspaceDto],
    provides: &HashMap<String, Vec<String>>,
    global_active_override: Option<usize>,
) -> Result<Result<ReworkDto, PendingOrderDto>, String> {
    let verify_clean = verify
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    check_order_no_secrets(&topics, &reason, &clues, &reads, verify_clean.as_deref())?;
    let scope_clean = crate::agent_dispatch::normalize_scope_rules(&raw_scope);
    let cfg_proj = read_config_at(root).config;
    let Some((target_idx, target_step)) = resolve_target_step(&cfg_proj.steps, to_query) else {
        return Err(format!("找不到目标步骤「{to_query}」（名字含糊对上多步时请写全名）"));
    };
    if let Some(s_idx) = sender_idx {
        if target_idx >= s_idx {
            return Err(format!(
                "只能向上游提补料单：目标「{}」（第 {} 步）不在发单方「{}」（第 {} 步）之前",
                target_step.name,
                target_idx + 1,
                from_step,
                s_idx + 1
            ));
        }
    }

    let target_kind = crate::project_group::step_kind(target_step, provides);
    let order_kind = classify_order_kind(target_kind);
    let chain = default_chain_between(&cfg_proj.steps, target_idx, sender_idx, provides);
    let to_ws = workspaces
        .iter()
        .find(|w| same_path(&w.repo_path, &root.to_string_lossy()) && w.name == target_step.workspace_name);
    let to_ws_id = to_ws.map(|w| w.id.clone()).unwrap_or_default();
    let to_ws_name = target_step.workspace_name.clone();

    let deleg = read_delegation_at(root);
    match evaluate_auto_gate(
        root,
        &deleg,
        order_kind,
        from_step,
        &target_step.name,
        chain.len(),
        global_active_override,
    ) {
        Ok(()) => {
            let to_wt_path = to_ws
                .map(|w| w.worktree_path.clone())
                .unwrap_or_else(|| root.to_string_lossy().into_owned());
            let rework = create_rework_at(
                root,
                ReworkDraft {
                    from_step: from_step.to_string(),
                    to_step: target_step.name.clone(),
                    to_workspace_id: to_ws_id,
                    to_workspace_name: to_ws_name,
                    topics: topics.clone(),
                    reason: reason.clone(),
                    clues: append_contract_to_detail(&clues, &scope_clean, verify_clean.as_deref()),
                    scale,
                    chain,
                    reads: reads.clone(),
                    origin: Some(origin.to_string()),
                    requested_by: Some(from_step.to_string()),
                    auto: true,
                },
            )?;
            let source = if origin == "assistant" {
                "assistant".to_string()
            } else {
                format!("owner:{from_step}")
            };
            let detail_with_contract =
                append_contract_to_detail(&reason, &scope_clean, verify_clean.as_deref());
            let _ = add_inbox_item_at(
                root,
                OwnerInboxAddInput {
                    step_key: step_key_for(target_step),
                    step_name: target_step.name.clone(),
                    source,
                    kind: "rework".into(),
                    thread_id: Some(format!("rework:{}", rework.id)),
                    summary: format!(
                        "{}（按授权自动发出）：{}",
                        order_kind_label(order_kind),
                        topics.join("；")
                    ),
                    detail: Some(detail_with_contract),
                    dedupe_key: Some(format!("rework:{}", rework.id)),
                },
            );
            let root_str = root.to_string_lossy().into_owned();
            let _ = crate::agent_dispatch::record_completed_dispatch_run_ledger(
                crate::agent_dispatch::DispatchChannel::Rework,
                Some(&root_str),
                &rework.id,
                from_step,
                &target_step.name,
                "owner-inbox",
                &to_wt_path,
                "write_tree",
                "项目群委派单已按授权自动入待办箱",
            );
            Ok(Ok(rework))
        }
        Err(gate_reason) => {
            let order = PendingOrderDto {
                id: format!(
                    "po-{:x}",
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_nanos())
                        .unwrap_or(0)
                ),
                at: now_iso(),
                origin: origin.to_string(),
                from_step: from_step.to_string(),
                to_step: target_step.name.clone(),
                to_workspace_id: to_ws_id,
                to_workspace_name: to_ws_name,
                order_kind: order_kind.into(),
                topics,
                reason,
                clues,
                scale,
                chain,
                reads,
                scope: scope_clean,
                verify: verify_clean,
                gate_reason,
                status: "pending".into(),
                resolved_at: None,
            };
            append_pending_order(root, &order)?;
            Ok(Err(order))
        }
    }
}

// ===== 汇总所有步骤工作区的 `.ccode/local/outbox-rework.jsonl` =====

fn read_processed_ids(root: &Path) -> HashSet<String> {
    let path = root.join(PROCESSED_OUTBOX_REL);
    fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Vec<String>>(&t).ok())
        .map(|v| v.into_iter().collect())
        .unwrap_or_default()
}

fn write_processed_ids(root: &Path, ids: &HashSet<String>) {
    let path = root.join(PROCESSED_OUTBOX_REL);
    if let Some(p) = path.parent() {
        let _ = fs::create_dir_all(p);
    }
    let list: Vec<&String> = ids.iter().collect();
    if let Ok(json) = serde_json::to_string(&list) {
        let _ = fs::write(path, json);
    }
}

fn write_outbox_feedback(worktree: &Path, fb: &OutboxFeedbackLine) {
    let path = worktree.join(OUTBOX_FEEDBACK_REL);
    if let Some(p) = path.parent() {
        let _ = fs::create_dir_all(p);
    }
    if let Ok(line) = serde_json::to_string(fb) {
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "{line}");
        }
    }
}

pub(crate) fn collect_outbox_reworks_at(
    root: &Path,
    workspaces: &[WorkspaceDto],
    provides: &HashMap<String, Vec<String>>,
    global_active_override: Option<usize>,
) -> CollectOutboxResultDto {
    let mut res = CollectOutboxResultDto {
        auto_dispatched: 0,
        queued_for_approval: 0,
        rejected: 0,
    };
    let cfg = read_config_at(root).config;
    if cfg.steps.is_empty() {
        return res;
    }
    let lock_path = root.join(DELEGATION_LOCK_REL);
    if let Some(p) = lock_path.parent() {
        let _ = fs::create_dir_all(p);
    }
    let Ok(_lock) = crate::storage::lock_at(&lock_path) else {
        return res;
    };
    let mut processed = read_processed_ids(root);
    let mut dirty = false;

    for ws in workspaces
        .iter()
        .filter(|w| w.status == "active" && same_path(&w.repo_path, &root.to_string_lossy()))
    {
        let wt = Path::new(&ws.worktree_path);
        let outbox = wt.join(OUTBOX_REWORK_REL);
        let Ok(text) = fs::read_to_string(&outbox) else {
            continue;
        };
        // 严格按工作区映射发单方步骤（AI 绝不能冒充别的步骤）
        let Some((sender_idx, sender_step)) = cfg
            .steps
            .iter()
            .enumerate()
            .find(|(_, s)| !s.workspace_name.is_empty() && s.workspace_name == ws.name)
        else {
            continue;
        };

        for line in text.lines() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            let Ok(item) = serde_json::from_str::<OutboxReworkLine>(t) else {
                continue;
            };
            if processed.contains(&item.id) {
                continue;
            }
            processed.insert(item.id.clone());
            dirty = true;

            match submit_delegated_order_with_contract_at(
                root,
                "owner",
                &sender_step.name,
                Some(sender_idx),
                &item.to,
                item.topics,
                item.reason,
                item.clues,
                item.scale,
                item.reads,
                item.scope,
                item.verify,
                workspaces,
                provides,
                global_active_override,
            ) {
                Ok(Ok(rw)) => {
                    res.auto_dispatched += 1;
                    write_outbox_feedback(
                        wt,
                        &OutboxFeedbackLine {
                            id: item.id,
                            at: now_iso(),
                            to: rw.draft.to_step,
                            accepted: true,
                            message: "已按授权清单自动发出并写入目标负责人待办箱".into(),
                        },
                    );
                }
                Ok(Err(po)) => {
                    res.queued_for_approval += 1;
                    write_outbox_feedback(
                        wt,
                        &OutboxFeedbackLine {
                            id: item.id,
                            at: now_iso(),
                            to: po.to_step,
                            accepted: true,
                            message: format!("已进入「等你的事」待人批准：{}", po.gate_reason),
                        },
                    );
                }
                Err(reason) => {
                    res.rejected += 1;
                    write_outbox_feedback(
                        wt,
                        &OutboxFeedbackLine {
                            id: item.id,
                            at: now_iso(),
                            to: item.to,
                            accepted: false,
                            message: format!("补料单未受理：{reason}"),
                        },
                    );
                }
            }
        }
    }

    if dirty {
        write_processed_ids(root, &processed);
    }
    res
}

/// 后台定时收单（scheduler 每个 tick 调）：负责人写进发件箱的单不必等你打开项目群才处理，
/// 夜里无人值守时也按授权清单与封顶照常分派。只在确有未处理发件箱时才读技能表，平时只看几处文件
pub(crate) fn collect_outbox_all_projects() {
    let Ok(conn) = crate::workspaces::db() else {
        return;
    };
    let Ok(projects) = crate::projects::list_projects_in(&conn) else {
        return;
    };
    drop(conn);
    let Ok(workspaces) = list_workspaces_sync() else {
        return;
    };
    let mut provides: Option<HashMap<String, Vec<String>>> = None;
    for p in projects {
        let root = Path::new(&p.path);
        if !root.is_dir() {
            continue;
        }
        let processed = read_processed_ids(root);
        let has_new = workspaces
            .iter()
            .filter(|w| w.status == "active" && same_path(&w.repo_path, &p.path))
            .any(|w| outbox_has_unprocessed(Path::new(&w.worktree_path), &processed));
        if !has_new {
            continue;
        }
        let provides = provides.get_or_insert_with(|| {
            crate::skills::list_skills_sync()
                .into_iter()
                .filter(|s| !s.provides.is_empty())
                .map(|s| (s.name, s.provides))
                .collect()
        });
        let res = collect_outbox_reworks_at(root, &workspaces, provides, None);
        if res.auto_dispatched + res.queued_for_approval + res.rejected > 0 {
            crate::logbuf::record(
                "info",
                "delegation",
                &format!(
                    "后台收单：自动发出 {}，待你批准 {}，拒收 {}",
                    res.auto_dispatched, res.queued_for_approval, res.rejected
                ),
            );
        }
    }
}

fn outbox_has_unprocessed(worktree: &Path, processed: &HashSet<String>) -> bool {
    let Ok(text) = fs::read_to_string(worktree.join(OUTBOX_REWORK_REL)) else {
        return false;
    };
    text.lines()
        .filter_map(|l| serde_json::from_str::<OutboxReworkLine>(l.trim()).ok())
        .any(|item| !processed.contains(&item.id))
}

// ===== `mesa_helper rework` CLI 入口（§8.2） =====

/// 供步骤工作区里的 Agent 经命令行写自己的发件箱 `.ccode/local/outbox-rework.jsonl`：
/// `mesa_helper rework --to <上游步骤> --topic <主题> --reason <原因> [--clues <线索>] [--scale <篇数>] [--read <篇名>]`
pub fn helper_rework_cli(args: &[String]) -> i32 {
    let mut to = String::new();
    let mut topics: Vec<String> = Vec::new();
    let mut reason = String::new();
    let mut clues = String::new();
    let mut scale: Option<u32> = None;
    let mut reads: Vec<String> = Vec::new();
    let mut scope: Vec<String> = Vec::new();
    let mut verify: Option<String> = None;
    let mut dir_override: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--to" => {
                if let Some(v) = args.get(i + 1) {
                    to = v.trim().to_string();
                    i += 2;
                    continue;
                }
            }
            "--topic" => {
                if let Some(v) = args.get(i + 1) {
                    if !v.trim().is_empty() {
                        topics.push(v.trim().to_string());
                    }
                    i += 2;
                    continue;
                }
            }
            "--reason" => {
                if let Some(v) = args.get(i + 1) {
                    reason = v.trim().to_string();
                    i += 2;
                    continue;
                }
            }
            "--clues" => {
                if let Some(v) = args.get(i + 1) {
                    clues = v.trim().to_string();
                    i += 2;
                    continue;
                }
            }
            "--scale" => {
                if let Some(v) = args.get(i + 1) {
                    scale = v.trim().parse::<u32>().ok();
                    i += 2;
                    continue;
                }
            }
            "--read" => {
                if let Some(v) = args.get(i + 1) {
                    if !v.trim().is_empty() {
                        reads.push(v.trim().to_string());
                    }
                    i += 2;
                    continue;
                }
            }
            "--scope" => {
                if let Some(v) = args.get(i + 1) {
                    for part in v.split(',') {
                        let p = part.trim();
                        if !p.is_empty() {
                            scope.push(p.to_string());
                        }
                    }
                    i += 2;
                    continue;
                }
            }
            "--verify" => {
                if let Some(v) = args.get(i + 1) {
                    if !v.trim().is_empty() {
                        verify = Some(v.trim().to_string());
                    }
                    i += 2;
                    continue;
                }
            }
            "--dir" => {
                if let Some(v) = args.get(i + 1) {
                    dir_override = Some(v.trim().to_string());
                    i += 2;
                    continue;
                }
            }
            _ => {}
        }
        i += 1;
    }

    if to.is_empty() || topics.is_empty() || reason.is_empty() {
        eprintln!("用法：mesa_helper rework --to <上游步骤> --topic <补什么> --reason <为什么> [--clues <线索>] [--scale <篇数>] [--read <篇名>] [--scope <允许路径>] [--verify \"<验收命令>\"]");
        return 2;
    }
    if let Err(msg) = check_order_no_secrets(&topics, &reason, &clues, &reads, verify.as_deref()) {
        eprintln!("{msg}");
        return 3;
    }

    let cwd = match dir_override {
        Some(d) => PathBuf::from(expand_tilde(&d)),
        None => match std::env::current_dir() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("读取当前目录失败：{e}");
                return 1;
            }
        },
    };
    let outbox = cwd.join(OUTBOX_REWORK_REL);
    if let Some(p) = outbox.parent() {
        if let Err(e) = fs::create_dir_all(p) {
            eprintln!("创建发件箱目录失败：{e}");
            return 1;
        }
    }
    let line_obj = OutboxReworkLine {
        id: format!(
            "obx-{:x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ),
        at: now_iso(),
        to,
        topics,
        reason,
        clues,
        scale,
        reads,
        scope: crate::agent_dispatch::normalize_scope_rules(&scope),
        verify,
    };
    let Ok(serialized) = serde_json::to_string(&line_obj) else {
        eprintln!("序列化补料单失败");
        return 1;
    };
    let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&outbox) else {
        eprintln!("写入发件箱失败：{}", outbox.display());
        return 1;
    };
    if let Err(e) = writeln!(f, "{serialized}") {
        eprintln!("写入发件箱失败：{e}");
        return 1;
    }
    println!(
        "{}",
        serde_json::json!({
            "ok": true,
            "id": line_obj.id,
            "outbox": OUTBOX_REWORK_REL,
            "message": "补料单已写入本工作区发件箱，Mesa 会在一分钟内按授权清单与封顶处理（自动发出或转给用户批准），结果写回 .ccode/local/outbox-rework-feedback.jsonl。"
        })
    );
    0
}

// ===== Tauri 命令 =====

#[tauri::command]
pub async fn delegation_read(project_root: String) -> Result<DelegationConfigDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        Ok(read_delegation_at(&root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delegation_write(
    project_root: String,
    config: DelegationConfigDto,
) -> Result<DelegationConfigDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        write_delegation_at(&root, config)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delegation_activate_recommended(
    project_root: String,
) -> Result<DelegationConfigDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        write_delegation_at(&root, recommended_delegation_config())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delegation_toggle_paused(
    project_root: String,
    paused: bool,
) -> Result<DelegationConfigDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let mut cur = read_delegation_at(&root);
        cur.paused = paused;
        write_delegation_at(&root, cur)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delegation_collect_outbox(
    project_root: String,
) -> Result<CollectOutboxResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_str = expand_tilde(project_root.trim());
        let root = PathBuf::from(&root_str);
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let workspaces = list_workspaces_sync().unwrap_or_default();
        let provides: HashMap<String, Vec<String>> = crate::skills::list_skills_sync()
            .into_iter()
            .filter(|s| !s.provides.is_empty())
            .map(|s| (s.name, s.provides))
            .collect();
        Ok(collect_outbox_reworks_at(&root, &workspaces, &provides, None))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delegation_resolve_pending(
    project_root: String,
    order_id: String,
    approve: bool,
) -> Result<PendingOrderDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let lock_path = root.join(DELEGATION_LOCK_REL);
        if let Some(p) = lock_path.parent() {
            let _ = fs::create_dir_all(p);
        }
        let _lock = crate::storage::lock_at(&lock_path)?;
        let orders = read_pending_orders_at(&root);
        let mut target = orders
            .into_iter()
            .find(|o| o.id == order_id && o.status == "pending")
            .ok_or_else(|| "这条待批单已处理或不存在".to_string())?;

        if approve {
            let rework = create_rework_at(
                &root,
                ReworkDraft {
                    from_step: target.from_step.clone(),
                    to_step: target.to_step.clone(),
                    to_workspace_id: target.to_workspace_id.clone(),
                    to_workspace_name: target.to_workspace_name.clone(),
                    topics: target.topics.clone(),
                    reason: target.reason.clone(),
                    clues: append_contract_to_detail(
                        &target.clues,
                        &target.scope,
                        target.verify.as_deref(),
                    ),
                    scale: target.scale,
                    chain: target.chain.clone(),
                    reads: target.reads.clone(),
                    origin: Some(target.origin.clone()),
                    requested_by: Some(target.from_step.clone()),
                    auto: false,
                },
            )?;
            let cfg_proj = read_config_at(&root).config;
            if let Some(step) = cfg_proj
                .steps
                .iter()
                .find(|s| s.name == target.to_step || s.workspace_name == target.to_workspace_name)
            {
                let detail_with_contract = append_contract_to_detail(
                    &target.reason,
                    &target.scope,
                    target.verify.as_deref(),
                );
                let _ = add_inbox_item_at(
                    &root,
                    OwnerInboxAddInput {
                        step_key: step_key_for(step),
                        step_name: step.name.clone(),
                        source: format!("owner:{}", target.from_step),
                        kind: "rework".into(),
                        thread_id: Some(format!("rework:{}", rework.id)),
                        summary: format!(
                            "{}（你已批准）：{}",
                            order_kind_label(&target.order_kind),
                            target.topics.join("；")
                        ),
                        detail: Some(detail_with_contract),
                        dedupe_key: Some(format!("rework:{}", rework.id)),
                    },
                );
            }
            let root_str = root.to_string_lossy().into_owned();
            let _ = crate::agent_dispatch::record_completed_dispatch_run_ledger(
                crate::agent_dispatch::DispatchChannel::Rework,
                Some(&root_str),
                &rework.id,
                &target.from_step,
                &target.to_step,
                "owner-inbox",
                &root_str,
                "write_tree",
                "用户已批准项目群委派单并入负责人待办箱",
            );
            target.status = "approved".into();
            target.resolved_at = Some(now_iso());
            append_pending_order(&root, &target)?;
            drop(_lock);
            let _ = record_clean_approval_at(&root, &target.order_kind, &format!("rework:{}", rework.id));
        } else {
            target.status = "dismissed".into();
            target.resolved_at = Some(now_iso());
            append_pending_order(&root, &target)?;
            drop(_lock);
            // 驳回打断「连续原样批准」：清掉这一类已记的批准
            let _ = reset_clean_approvals_at(&root, &target.order_kind);
        }
        Ok(target)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delegation_resolve_promotion(
    project_root: String,
    order_kind: String,
    accept: bool,
) -> Result<DelegationConfigDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let mut cfg = read_delegation_at(&root);
        if accept && OPT_IN_DELEGABLE.contains(&order_kind.as_str()) {
            if !cfg.auto_allowed.iter().any(|k| k == &order_kind) {
                cfg.auto_allowed.push(order_kind.clone());
            }
        } else if !cfg.dismissed_promotions.iter().any(|k| k == &order_kind) {
            cfg.dismissed_promotions.push(order_kind);
        }
        write_delegation_at(&root, cfg)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::{write_config_at, ProjectConfigDto};

    struct TmpDir(PathBuf);
    impl TmpDir {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn tmp_dir(tag: &str) -> TmpDir {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let p = std::env::temp_dir().join(format!(
            "mesa-deleg-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&p).unwrap();
        TmpDir(p)
    }

    fn review_steps() -> Vec<StepDto> {
        vec![
            StepDto { name: "文献检索与筛选".into(), workspace_name: "lit-search".into(), skills: vec!["lit-search".into()], ..Default::default() },
            StepDto { name: "文献精读与笔记".into(), workspace_name: "lit-notes".into(), skills: vec!["lit-notes".into()], ..Default::default() },
            StepDto { name: "综述大纲".into(), workspace_name: "outline".into(), skills: vec!["review-framework".into()], ..Default::default() },
            StepDto { name: "综述初稿".into(), workspace_name: "draft".into(), skills: vec!["review-writing".into()], ..Default::default() },
            StepDto { name: "润色与定稿".into(), workspace_name: "final".into(), skills: vec!["bib-check".into()], ..Default::default() },
        ]
    }

    fn ws_for(root: &Path, name: &str, wt: &Path) -> WorkspaceDto {
        WorkspaceDto {
            id: format!("ws-{name}"),
            repo_path: root.to_string_lossy().into_owned(),
            repo_name: "demo".into(),
            name: name.into(),
            branch: format!("ws/{name}"),
            base_branch: "main".into(),
            worktree_path: wt.to_string_lossy().into_owned(),
            port_base: 0,
            status: "active".into(),
            created_at: "2026-12-01T00:00:00Z".into(),
            archived_at: None,
            merged_at: None,
            stale_upstream: None,
            setup_result: None,
            project_id: None,
        }
    }

    #[test]
    fn mechanical_classification_and_config_strips_always_ask() {
        assert_eq!(classify_order_kind("search"), "search_lit");
        assert_eq!(classify_order_kind("experiment"), "rerun_experiment");
        assert_eq!(classify_order_kind("design"), "change_design");
        assert_eq!(classify_order_kind("other"), "other_step");

        let d = tmp_dir("cfg");
        let saved = write_delegation_at(
            d.path(),
            DelegationConfigDto {
                configured: true,
                paused: false,
                auto_allowed: vec![
                    "search_lit".into(),
                    "rerun_experiment".into(),
                    "change_design".into(),
                    "other_step".into(),
                ],
                dismissed_promotions: Vec::new(),
                clean_approvals: HashMap::new(),
            },
        )
        .unwrap();
        assert_eq!(saved.auto_allowed, vec!["search_lit"]);
        let back = read_delegation_at(d.path());
        assert_eq!(back.auto_allowed, vec!["search_lit"]);
    }

    #[test]
    fn group_settings_writes_keep_comments_and_other_sections() {
        let d = tmp_dir("keep");
        let root = d.path();
        fs::create_dir_all(root.join(".ccode")).unwrap();
        let original = "# 课题档案卡（手写注释）\ntopic = \"催化稳定性\"\n\n[group.reviewer]\n# 审稿人设置\nauto_review_enabled = true\n";
        fs::write(root.join(".ccode/project.toml"), original).unwrap();
        write_delegation_at(root, recommended_delegation_config()).unwrap();
        crate::reviewer::write_auto_review_enabled_at(root, false).unwrap();
        let text = fs::read_to_string(root.join(".ccode/project.toml")).unwrap();
        assert!(text.contains("# 课题档案卡（手写注释）"), "{text}");
        assert!(text.contains("topic = \"催化稳定性\""), "{text}");
        assert!(text.contains("auto_review_enabled = false"), "{text}");
        assert!(!text.contains("\n[group]\n"), "不落空的 [group] 头：{text}");
        assert!(read_delegation_at(root).configured);
        assert!(!crate::reviewer::read_auto_review_enabled_at(root));
    }

    #[test]
    fn helper_rework_rejects_secrets_and_downstream_targets_and_enforces_caps() {
        let d = tmp_dir("rework");
        let root = d.path();
        write_config_at(
            root,
            &ProjectConfigDto {
                work_mode: "research".into(),
                steps: review_steps(),
                ..Default::default()
            },
        )
        .unwrap();
        write_delegation_at(root, recommended_delegation_config()).unwrap();

        let wt_draft = root.join("wt-draft");
        let wt_search = root.join("wt-search");
        let wt_final = root.join("wt-final");
        fs::create_dir_all(&wt_draft).unwrap();
        fs::create_dir_all(&wt_search).unwrap();
        fs::create_dir_all(&wt_final).unwrap();

        // 1) 含密钥直接拒收（exit 3）
        let rc_secret = helper_rework_cli(&[
            "--to".into(), "检索".into(),
            "--topic".into(), "补检 sk-ant-api03-abcdef1234567890secretkey9999".into(),
            "--reason".into(), "缺证据".into(),
            "--dir".into(), wt_draft.to_string_lossy().into_owned(),
        ]);
        assert_eq!(rc_secret, 3);

        // 2) 合法发单：初稿 -> 检索（清单内自动发出 + 写入检索待办箱）
        let rc_ok = helper_rework_cli(&[
            "--to".into(), "检索".into(),
            "--topic".into(), "4.3 机制论文".into(),
            "--reason".into(), "可写正文只有 2 篇".into(),
            "--scale".into(), "8".into(),
            "--scope".into(), "papers/included.md,papers/screening.md".into(),
            "--verify".into(), "python3 check_lit.py".into(),
            "--dir".into(), wt_draft.to_string_lossy().into_owned(),
        ]);
        assert_eq!(rc_ok, 0);

        // 3) 非法发单：初稿 -> 定稿（下游目标被拒）
        let rc_down = helper_rework_cli(&[
            "--to".into(), "定稿".into(),
            "--topic".into(), "直接改定稿".into(),
            "--reason".into(), "想跳过".into(),
            "--dir".into(), wt_draft.to_string_lossy().into_owned(),
        ]);
        assert_eq!(rc_down, 0);

        // 4) 清单外发单：定稿 -> 初稿（revise_draft 默认要你点 -> 进 pending_orders）
        let rc_ask = helper_rework_cli(&[
            "--to".into(), "初稿".into(),
            "--topic".into(), "重写第 3 节论述".into(),
            "--reason".into(), "逻辑不通".into(),
            "--dir".into(), wt_final.to_string_lossy().into_owned(),
        ]);
        assert_eq!(rc_ask, 0);

        let workspaces = vec![
            ws_for(root, "lit-search", &wt_search),
            ws_for(root, "draft", &wt_draft),
            ws_for(root, "final", &wt_final),
        ];
        let summary = collect_outbox_reworks_at(root, &workspaces, &HashMap::new(), Some(0));
        assert_eq!(summary.auto_dispatched, 1);
        assert_eq!(summary.rejected, 1);
        assert_eq!(summary.queued_for_approval, 1);

        let search_inbox = crate::owner_inbox::read_inbox_at(root, "lit-search").unwrap();
        assert_eq!(search_inbox.len(), 1);
        assert!(search_inbox[0].summary.contains("4.3 机制论文"));
        assert!(
            search_inbox[0]
                .detail
                .as_deref()
                .unwrap_or("")
                .contains("允许修改范围：papers/included.md, papers/screening.md")
        );
        assert!(
            search_inbox[0]
                .detail
                .as_deref()
                .unwrap_or("")
                .contains("完工验收命令：python3 check_lit.py")
        );

        let pending = read_pending_orders_at(root);
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].order_kind, "revise_draft");
    }

    fn submit_auto(root: &Path, from: &str, sender_idx: Option<usize>, to: &str) -> Result<ReworkDto, PendingOrderDto> {
        submit_delegated_order_at(
            root,
            if sender_idx.is_some() { "owner" } else { "assistant" },
            from,
            sender_idx,
            to,
            vec!["补一组对照文献".into()],
            "证据不够".into(),
            String::new(),
            None,
            Vec::new(),
            &[ws_for(root, "lit-search", &root.join("wt-search"))],
            &HashMap::new(),
            Some(0),
        )
        .unwrap()
    }

    fn save_step(root: &Path, ws: &str) {
        crate::projects::append_acceptance_log_at(
            root,
            &crate::projects::AcceptanceLogEntry {
                goal_name: format!("{ws} / ws/{ws}"),
                kind: crate::review_contract::KIND_PIPELINE_MERGE.into(),
                decided_at: crate::sessions::now_iso(),
                scene_ref: Some(format!("ws-{ws}-{}", crate::sessions::now_iso())),
                ..Default::default()
            },
        )
        .unwrap();
    }

    #[test]
    fn single_step_auto_order_frees_slot_once_target_saved_and_assistant_has_no_chain() {
        let d = tmp_dir("slot");
        let root = d.path();
        write_config_at(
            root,
            &ProjectConfigDto { work_mode: "research".into(), steps: review_steps(), ..Default::default() },
        )
        .unwrap();
        write_delegation_at(root, recommended_delegation_config()).unwrap();

        // 精读（第 2 步）找检索（第 1 步）：两步紧挨，链为空
        let first = submit_auto(root, "文献精读与笔记", Some(1), "文献检索与筛选").expect("第一张清单内自动发出");
        assert!(first.draft.chain.is_empty());
        // 检索还没保存：同时 1 件在办，第二张进待批
        let blocked = submit_auto(root, "文献精读与笔记", Some(1), "文献检索与筛选").unwrap_err();
        assert!(blocked.gate_reason.contains("在办"), "{}", blocked.gate_reason);
        // 检索保存进项目 → 第一张办完，名额释放
        save_step(root, "lit-search");
        submit_auto(root, "文献精读与笔记", Some(1), "文献检索与筛选").expect("目标保存后可再自动发");

        // 项目助手代发不带下游链（否则 5 步流程里发给前几步全撞 4 步上限）
        save_step(root, "lit-search");
        let mut cfg = read_delegation_at(root);
        cfg.auto_allowed.clear();
        write_delegation_at(root, cfg).unwrap();
        let po = submit_auto(root, "项目助手", None, "文献检索与筛选").unwrap_err();
        assert!(po.chain.is_empty(), "{:?}", po.chain);
    }

    #[test]
    fn target_resolution_refuses_ambiguous_fuzzy_names() {
        let steps = review_steps();
        assert_eq!(resolve_target_step(&steps, "outline").unwrap().0, 2);
        assert_eq!(resolve_target_step(&steps, "大纲").unwrap().0, 2);
        // 「文献」同时出现在检索与精读的名字里：不猜
        assert!(resolve_target_step(&steps, "文献").is_none());
    }

    #[test]
    fn local_day_follows_local_timezone() {
        assert!(is_local_today(&crate::sessions::now_iso()));
        assert!(!is_local_today("2001-01-01T00:00:00Z"));
        assert!(!is_local_today("不是时间"));
    }

    #[test]
    fn promotion_after_three_clean_approvals_and_k4_quota_guard() {
        let d = tmp_dir("promo");
        let root = d.path();
        write_config_at(
            root,
            &ProjectConfigDto { work_mode: "research".into(), steps: review_steps(), ..Default::default() },
        )
        .unwrap();
        write_delegation_at(root, recommended_delegation_config()).unwrap();

        let approve_outline = |root: &Path| {
            let rw = create_rework_at(
                root,
                ReworkDraft {
                    from_step: "综述初稿".into(),
                    to_step: "综述大纲".into(),
                    to_workspace_id: "ws-outline".into(),
                    to_workspace_name: "outline".into(),
                    topics: vec!["补 4.3 小节".into()],
                    reason: "论证缺一环".into(),
                    ..Default::default()
                },
            )
            .unwrap();
            record_clean_approval_at(root, "revise_outline", &format!("rework:{}", rw.id)).unwrap();
        };
        for _ in 0..3 {
            approve_outline(root);
        }
        // 批准了但还没交差：不出卡
        assert!(compute_promotions(root, &read_delegation_at(root)).is_empty());
        // 大纲交差（保存进项目、中间没被退回重开）：出卡
        save_step(root, "outline");
        let cfg = read_delegation_at(root);
        let promos = compute_promotions(root, &cfg);
        assert_eq!(promos.len(), 1);
        assert_eq!(promos[0].order_kind, "revise_outline");
        // 驳回同类单打断「连续」：清零
        reset_clean_approvals_at(root, "revise_outline").unwrap();
        assert!(compute_promotions(root, &read_delegation_at(root)).is_empty());
    }
}
