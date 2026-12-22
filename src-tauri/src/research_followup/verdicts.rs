//! 跟进链步骤开工时记下的上游裁决，与最新裁决比较：文件没变、作者改判了也要提示复核。
//! 只认正式版的裁决；新一轮候选被退回不影响正在进行的步骤。

use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::research_quality::{
    intended_use_label, step_acceptances_at, upstream_acceptances_at, UpstreamAcceptance,
};

use super::snapshot::{redact, sha256_bytes, FrozenStepSnapshotManifestDto};

const UNRECORDED: &str = "开工时未记录裁决，无法比较";
const UNREADABLE: &str = "上游裁决读不出来，无法比较";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FrozenVerdictDto {
    pub step_name: String,
    /// `return` | `accept` | `accept_with_conditions`；空串 = 正式版还没有作者裁决
    #[serde(default)]
    pub verdict: String,
    #[serde(default)]
    pub conclusion_scope: String,
    #[serde(default)]
    pub open_blockers: Vec<String>,
    /// 作者限定的用途；旧快照没有这一项，按没有限定
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub intended_use: String,
    /// 归属不明的退回记录的时间，用来认出是不是同一条
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unknown_return_at: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub unknown_return_reason: String,
}

fn detail(scope: &str, blockers: &[String]) -> String {
    let mut out = scope.trim().to_string();
    if !blockers.is_empty() {
        out.push_str(&format!("；未关闭：{}", blockers.join("；")));
    }
    out
}

impl FrozenVerdictDto {
    fn of(row: &UpstreamAcceptance) -> Self {
        let decided = row.source == "verdict";
        let unknown = row.pending_return.as_ref().filter(|p| p.attribution == "unknown");
        Self {
            step_name: row.step_name.clone(),
            verdict: if decided { row.verdict.clone() } else { String::new() },
            conclusion_scope: if decided { row.conclusion_scope.clone() } else { String::new() },
            open_blockers: if decided { row.open_blockers.clone() } else { Vec::new() },
            intended_use: if decided { row.intended_use.clone() } else { String::new() },
            unknown_return_at: unknown.map(|p| p.created_at.clone()),
            unknown_return_reason: unknown
                .map(|p| detail(&p.conclusion_scope, &p.open_blockers))
                .unwrap_or_default(),
        }
    }

    fn describe(&self) -> String {
        let mut detail = detail(&self.conclusion_scope, &self.open_blockers);
        if let Some(usage) = intended_use_label(&self.intended_use) {
            detail.push_str(&format!("；{usage}"));
        }
        match self.verdict.as_str() {
            "" => "没有作者裁决".into(),
            "accept" => format!("已接受（{detail}）"),
            "accept_with_conditions" => format!("有条件接受（{detail}）"),
            _ => format!("正式版已退回（{detail}）"),
        }
    }

    /// 需要提示的改判。补记接受、或保存新正式版后旧裁决翻篇，都不算改判
    fn changed_from(&self, old: Option<&Self>) -> bool {
        let old_verdict = old.map_or("", |o| o.verdict.as_str());
        match (old_verdict, self.verdict.as_str()) {
            ("", "accept") => self.intended_use == "background",
            (_, "") => false,
            (a, b) if a != b => true,
            _ => old.is_some_and(|o| {
                o.conclusion_scope != self.conclusion_scope
                    || o.open_blockers != self.open_blockers
                    || o.intended_use != self.intended_use
            }),
        }
    }
}

/// 开工时的上游裁决；读不出来时不记，之后如实写无法比较。
pub(super) fn capture(root: &Path, step_name: &str) -> Option<Vec<FrozenVerdictDto>> {
    let rows = upstream_acceptances_at(root, step_name).ok()?;
    Some(rows.iter().map(FrozenVerdictDto::of).collect())
}

#[derive(Debug, Default)]
pub(super) struct VerdictDrift {
    pub changes: Vec<String>,
    /// 这一组改判的指纹；选过「继续旧目标」后据此不再重复提示
    pub fingerprint: Option<String>,
    pub note: Option<String>,
}

/// `accepted_at` 有值 = 这一步已验收、下一步还没开工：连这一步自己的正式版一起看。
pub(super) fn compare(
    root: &Path,
    step_name: &str,
    manifest: &FrozenStepSnapshotManifestDto,
    accepted_at: Option<&str>,
) -> VerdictDrift {
    let note = |text: &str| VerdictDrift { note: Some(text.into()), ..Default::default() };
    let Some(frozen) = &manifest.upstream_verdicts else {
        return note(UNRECORDED);
    };
    let Ok(rows) = upstream_acceptances_at(root, step_name) else {
        return note(UNREADABLE);
    };

    let mut changes = Vec::new();
    let mut parts = Vec::new();
    for row in &rows {
        let now = FrozenVerdictDto::of(row);
        let old = frozen.iter().find(|f| f.step_name == now.step_name);
        if now.changed_from(old) {
            let before = old.map_or_else(|| "没有作者裁决".into(), FrozenVerdictDto::describe);
            changes.push(format!("「{}」：开工时{before} → 现在{}", now.step_name, now.describe()));
            parts.push(format!("{}|{}", now.step_name, now.describe()));
        }
        if now.unknown_return_at.is_some()
            && now.unknown_return_at != old.and_then(|o| o.unknown_return_at.clone())
        {
            push_unknown(&now, &mut changes, &mut parts);
        }
    }

    if let Some(accepted_at) = accepted_at {
        let own = step_acceptances_at(root)
            .unwrap_or_default()
            .into_iter()
            .find(|r| r.step_name == step_name);
        if let Some(row) = own {
            let now = FrozenVerdictDto::of(&row);
            if now.verdict == "return" && row.created_at.as_str() >= accepted_at {
                changes.push(format!("「{step_name}」：验收后{}", now.describe()));
                parts.push(format!("{step_name}|{}", now.describe()));
            }
            if now.unknown_return_at.as_deref().is_some_and(|at| at >= accepted_at) {
                push_unknown(&now, &mut changes, &mut parts);
            }
        }
    }

    VerdictDrift {
        fingerprint: (!parts.is_empty()).then(|| sha256_bytes(parts.join("\n").as_bytes())),
        changes: changes.iter().map(|c| redact(c)).collect(),
        note: None,
    }
}

fn push_unknown(now: &FrozenVerdictDto, changes: &mut Vec<String>, parts: &mut Vec<String>) {
    changes.push(format!(
        "「{}」：有一条退回记录，归属待核对（{}）",
        now.step_name, now.unknown_return_reason
    ));
    parts.push(format!(
        "{}|unknown|{}",
        now.step_name,
        now.unknown_return_at.as_deref().unwrap_or_default()
    ));
}
