//! 独立会审盲审隔离诚实度核验、部分意见标注与单席故障重试门禁（R25，验收 V25A / V25B）。
//!
//! 核心规则：
//! - 严格盲审诚实降级（`V25B`）：当评审席之间共享会话/运行历史、无法执行硬只读隔离或存在共享可写目录风险、
//!   或底层落入同一 CLI / 同一模型族时，`can_claim_strict_blind` 必须置 `false`，降级标为「普通会审（受限隔离）」
//!   并列出具体原因，同时机械剥离任何冒称「严格盲审 / 双盲审」的文案；
//! - 单席成功标「部分意见」（`V25B`）：2+ 席位中仅部分席位（如 1/2）成功提交正式意见时，显式产出
//!   `部分意见（仅 M/N 席返回）` 标注，不声称多方共识；
//! - 单席重试门禁（`V25B` / `R51` 基础）：仅允许对 `absent`（失败 / 超时 / 中断）席位重置为 `pending` 并递增 `attempt`，
//!   严禁对已成功提交（`submitted`）的席位重复发起请求。

use super::review::ReviewMemberDto;
use super::DeskStateSnapshot;
use crate::agent_dispatch::{classify_readonly_capability, ReadonlyCapability};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlindReviewIntegrityDto {
    /// `"strict_blind"` | `"ordinary_review_shared_context"`
    pub integrity_level: String,
    pub can_claim_strict_blind: bool,
    pub status_badge: String,
    #[serde(default)]
    pub downgrade_reasons: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlindIntegrityHints {
    pub shared_history: bool,
    pub shared_writable_dir: bool,
    pub cannot_isolate_context: bool,
}

/// 从模型名与 CLI 标识推断底层模型族，防止不同连接包装同一模型族却冒称跨模型严格盲审。
pub fn infer_review_model_family(agent_id: &str, model: &str) -> String {
    let m = model.trim().to_ascii_lowercase();
    let a = agent_id.trim().to_ascii_lowercase();
    if m.contains("claude") || m.contains("sonnet") || m.contains("opus") || m.contains("haiku") {
        return "anthropic".into();
    }
    if m.contains("gpt-")
        || m.starts_with("gpt")
        || m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
        || m.contains("codex")
    {
        return "openai".into();
    }
    if m.contains("gemini") {
        return "gemini".into();
    }
    if m.contains("kimi") || m.contains("moonshot") {
        return "kimi".into();
    }
    if m.contains("qwen") {
        return "alibaba".into();
    }
    if m.contains("deepseek") {
        return "deepseek".into();
    }
    if m.contains("grok") {
        return "xai".into();
    }
    if m.contains("glm") {
        return "zhipu".into();
    }
    match a.as_str() {
        "claude-code" => "anthropic".into(),
        "codex" => "openai".into(),
        "gemini" | "agy" => "gemini".into(),
        "kimi" => "kimi".into(),
        "qwen" => "alibaba".into(),
        "grok" => "xai".into(),
        other if !other.is_empty() => other.to_string(),
        _ => "unknown".into(),
    }
}

/// 根据协作桌实时栏位快照提取当前会审成员的真实隔离线索（共享 session_id、软只读终端、可写共享目录）。
pub fn derive_hints_from_desk_snapshot(
    members: &[ReviewMemberDto],
    desk: Option<&DeskStateSnapshot>,
) -> BlindIntegrityHints {
    let mut hints = BlindIntegrityHints::default();
    let Some(snap) = desk else {
        return hints;
    };

    let mut seen_sessions = HashSet::new();
    let mut writable_dirs = HashSet::new();
    let mut reviewer_dirs = HashSet::new();

    for m in members {
        let Some(pane) = snap.panes.iter().find(|p| !m.tab_id.is_empty() && p.tab_id == m.tab_id) else {
            continue;
        };
        if let Some(sid) = pane
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !seen_sessions.insert(sid.to_string()) {
                hints.shared_history = true;
            }
        }
        let ro = classify_readonly_capability(&pane.agent_id, &pane.permission_tier, pane.native_mode);
        let cwd_key = crate::paths::path_key(&pane.cwd);
        if m.role == "reviewer" {
            if ro != ReadonlyCapability::Hard {
                hints.cannot_isolate_context = true;
            }
            if ro == ReadonlyCapability::Writable {
                hints.shared_writable_dir = true;
            }
            if !cwd_key.is_empty() {
                reviewer_dirs.insert(cwd_key);
            }
        } else if ro == ReadonlyCapability::Writable && !pane.isolated_worktree && !cwd_key.is_empty() {
            writable_dirs.insert(cwd_key);
        }
    }

    if reviewer_dirs.iter().any(|d| writable_dirs.contains(d)) {
        hints.shared_writable_dir = true;
    }
    hints
}

/// 权威核验本场独立会审是否满足「严格盲审」条件；任一隔离前提不成立即诚实降级并给出明确原因。
pub fn evaluate_blind_review_integrity(
    members: &[ReviewMemberDto],
    hints: BlindIntegrityHints,
) -> BlindReviewIntegrityDto {
    let reviewers: Vec<&ReviewMemberDto> =
        members.iter().filter(|m| m.role == "reviewer").collect();
    let mut reasons: Vec<String> = Vec::new();

    // 1. 检查会话或运行身份是否复用/共享历史
    let mut seen_tabs = HashSet::new();
    let mut seen_runs = HashSet::new();
    let mut dup_identity = false;
    for m in members {
        let tid = m.tab_id.trim();
        if !tid.is_empty() && !seen_tabs.insert(tid.to_string()) {
            dup_identity = true;
        }
        if let Some(rid) = m.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if !seen_runs.insert(rid.to_string()) {
                dup_identity = true;
            }
        }
    }
    if dup_identity || hints.shared_history {
        reasons.push("存在席位共享同一会话或历史上下文，不满足首轮独立盲审前提".into());
    }

    // 2. 检查只读锁定与可写共享目录风险
    let any_reviewer_writable = reviewers.iter().any(|r| {
        let p = r.permission.trim().to_ascii_lowercase();
        !r.readonly_locked || (!p.is_empty() && p != "discuss" && p != "readonly")
    });
    if any_reviewer_writable || hints.shared_writable_dir {
        reasons.push("存在共享可写目录或非只读席位风险，未形成严格读写隔离".into());
    }

    // 3. 检查进程级硬只读或上下文隔离能力
    if hints.cannot_isolate_context {
        reasons.push("存在通道仅支持提示词软约束或无法限制可读范围，不能承诺严格物理隔离".into());
    }

    // 4. 检查席位数与跨厂商 / 跨模型族独立性
    if reviewers.len() < 2 {
        reasons.push("有效独立评审席不足 2 位，不构成多方盲审对照".into());
    } else {
        let distinct_vendors: HashSet<String> = reviewers
            .iter()
            .map(|r| r.agent_id.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let distinct_families: HashSet<String> = reviewers
            .iter()
            .map(|r| infer_review_model_family(&r.agent_id, &r.model))
            .collect();
        if distinct_vendors.len() < 2 || distinct_families.len() < 2 {
            reasons.push("评审席使用同一 CLI 或同一模型族，意见存在同源相关性".into());
        }
    }

    let can_claim_strict_blind = reasons.is_empty();
    BlindReviewIntegrityDto {
        integrity_level: if can_claim_strict_blind {
            "strict_blind".into()
        } else {
            "ordinary_review_shared_context".into()
        },
        can_claim_strict_blind,
        status_badge: if can_claim_strict_blind {
            "独立盲审隔离".into()
        } else {
            "普通会审（受限隔离）".into()
        },
        downgrade_reasons: reasons,
    }
}

/// 当会审不满足严格盲审前提时，机械剥离任何声称「严格盲审 / 双盲审」的表述。
pub fn sanitize_non_strict_blind_text(text: &str, can_claim_strict_blind: bool) -> String {
    if can_claim_strict_blind {
        return text.to_string();
    }
    let mut out = text.to_string();
    for forbidden in ["严格双盲审", "严格盲审", "双盲审"] {
        if out.contains(forbidden) {
            out = out.replace(forbidden, "受限独立会审");
        }
    }
    out
}

/// 计算部分意见覆盖标签（例如 2 席中仅 1 席成功时返回 `Some("部分意见（仅 1/2 席返回）")`）。
pub fn derive_partial_opinion_label(
    reviewer_total: usize,
    submitted_count: usize,
) -> Option<String> {
    if reviewer_total == 0 {
        return Some("暂无评审席（0/0）".into());
    }
    if submitted_count == 0 {
        return Some(format!("暂无有效意见（0/{reviewer_total} 席返回）"));
    }
    if submitted_count < reviewer_total {
        return Some(format!(
            "部分意见（仅 {submitted_count}/{reviewer_total} 席返回）"
        ));
    }
    if reviewer_total < 2 {
        return Some(format!("单席意见（{submitted_count}/{reviewer_total} 席）"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_member(
        slot_id: &str,
        role: &str,
        tab_id: &str,
        agent_id: &str,
        model: &str,
    ) -> ReviewMemberDto {
        ReviewMemberDto {
            slot_id: slot_id.into(),
            role: role.into(),
            alias: slot_id.into(),
            tab_id: tab_id.into(),
            run_id: Some(format!("run-{tab_id}")),
            agent_id: agent_id.into(),
            profile_id: None,
            model: model.into(),
            permission: if role == "reviewer" { "discuss".into() } else { "ask".into() },
            readonly_locked: role == "reviewer",
        }
    }

    #[test]
    fn r25_blind_integrity_downgrades_honestly_on_shared_history_unisolated_or_same_family() {
        let strict_members = vec![
            mk_member("host", "host", "t-host", "agy", "gemini-3.1-pro"),
            mk_member("rev_a", "reviewer", "t-a", "claude-code", "claude-opus-4-6"),
            mk_member("rev_b", "reviewer", "t-b", "codex", "gpt-5.4"),
        ];
        let strict = evaluate_blind_review_integrity(&strict_members, BlindIntegrityHints::default());
        assert!(strict.can_claim_strict_blind);
        assert_eq!(strict.integrity_level, "strict_blind");

        // 共享会话历史 -> 不得冒称严格盲审
        let shared_hist = evaluate_blind_review_integrity(
            &strict_members,
            BlindIntegrityHints {
                shared_history: true,
                ..Default::default()
            },
        );
        assert!(!shared_hist.can_claim_strict_blind);
        assert_eq!(shared_hist.integrity_level, "ordinary_review_shared_context");
        assert!(shared_hist.downgrade_reasons.iter().any(|r| r.contains("共享同一会话")));

        // 无法硬隔离或共享可写目录 -> 不得冒称严格盲审
        let unisolated = evaluate_blind_review_integrity(
            &strict_members,
            BlindIntegrityHints {
                shared_writable_dir: true,
                cannot_isolate_context: true,
                ..Default::default()
            },
        );
        assert!(!unisolated.can_claim_strict_blind);
        assert_eq!(unisolated.downgrade_reasons.len(), 2);

        // 不同 CLI 但底层同属 Anthropic Claude 模型族 -> 降级提示同源相关性
        let same_family_members = vec![
            mk_member("host", "host", "t-host", "agy", "gemini-3.1-pro"),
            mk_member("rev_a", "reviewer", "t-a", "claude-code", "claude-opus-4-6"),
            mk_member("rev_b", "reviewer", "t-b", "opencode", "claude-sonnet-4-5"),
        ];
        let same_fam =
            evaluate_blind_review_integrity(&same_family_members, BlindIntegrityHints::default());
        assert!(!same_fam.can_claim_strict_blind);
        assert!(same_fam.downgrade_reasons.iter().any(|r| r.contains("同一模型族")));

        let cleaned = sanitize_non_strict_blind_text("已完成严格盲审结论核对", false);
        assert!(!cleaned.contains("严格盲审"));
        assert!(cleaned.contains("受限独立会审"));
    }

    #[test]
    fn r25_partial_opinion_label_marks_single_seat_return() {
        assert_eq!(
            derive_partial_opinion_label(2, 1),
            Some("部分意见（仅 1/2 席返回）".to_string())
        );
        assert_eq!(derive_partial_opinion_label(2, 2), None);
    }
}
