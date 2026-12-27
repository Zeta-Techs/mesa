//! 主对话受控提议的「目标」解析（自 main_chat_actions.rs 拆出）：项目内相对路径、流程步骤、内置研究模板。
//! 模板卡只负责打开设定卡，不写项目；套不套由人在设定卡上点。

use serde_json::{json, Value};
use std::path::{Component, Path};

use crate::main_chat_actions::{action_kind_label, build_action_idempotency_key, make_rejected_card, MainChatActionCardDto, RawMainChatProposal};
use crate::sessions;

/// 能递模板卡的内置研究模板（id、名称）；与前端 pipeline-presets.ts 同口径，tests/template-start-request.test.ts 对账。
pub(crate) const RESEARCH_TEMPLATES: &[(&str, &str)] = &[
    ("review", "英文综述"),
    ("research-paper", "科研论文"),
    ("data-processing", "数据处理"),
    ("thesis", "毕业论文"),
    ("submission-rebuttal", "投稿与返修"),
    ("latex-paper", "LaTeX 排版（已有稿件）"),
];

/// 主对话进展快照里关于模板的一行：没有流程时说清什么时候递卡，免得随口聊两句就被推荐
pub(crate) fn template_hint(has_steps: bool, has_mcp: bool) -> Option<String> {
    if has_steps {
        return None;
    }
    Some(if has_mcp {
        "- 这个项目还没有研究流程。只有用户明确说要做一件完整的事（写综述、论文、学位论文，整套数据处理，投稿或返修）时，才用 kind=suggest_template 递一张模板卡，payload 写 templateId 和已经聊清楚的 topic；问一个问题、只做一件小事时直接做，不要递卡。".into()
    } else {
        "- 这个项目还没有研究流程。用户明确说要写综述、论文或投稿返修时，告诉他在输入框打 /模板 可以打开模板设定。".into()
    })
}

pub(crate) fn sanitize_and_check_rel_path(root: &Path, raw_target: &str) -> Result<String, &'static str> {
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return Err("empty");
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        if !crate::paths::path_within(trimmed, &root.to_string_lossy()) {
            return Err("out_of_scope");
        }
        let rel = candidate.strip_prefix(root).map_err(|_| "out_of_scope")?.to_string_lossy().replace('\\', "/");
        return sanitize_and_check_rel_path(root, &rel);
    }
    let mut parts = Vec::new();
    for comp in candidate.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if !s.is_empty() {
                    parts.push(s.into_owned());
                }
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return Err("out_of_scope"),
        }
    }
    if parts.is_empty() {
        return Err("empty");
    }
    let rel = parts.join("/");
    let joined = root.join(&rel);
    if joined.exists() {
        let canon_root = crate::paths::canonicalize_plain(root).map_err(|_| "out_of_scope")?;
        let canon_target = crate::paths::canonicalize_plain(&joined).map_err(|_| "out_of_scope")?;
        if !crate::paths::path_within_path(&canon_target, &canon_root) {
            return Err("out_of_scope");
        }
    }
    Ok(rel)
}

pub(crate) fn resolve_project_step(
    steps: &[crate::projects::StepDto],
    step_number: Option<u32>,
    target_ref: Option<&str>,
) -> Option<(u32, crate::projects::StepDto)> {
    if let Some(n) = step_number.filter(|n| *n >= 1 && (*n as usize) <= steps.len()) {
        return Some((n, steps[(n - 1) as usize].clone()));
    }
    let q = target_ref?.trim();
    if q.is_empty() {
        return None;
    }
    if let Ok(n) = q.parse::<u32>() {
        if n >= 1 && (n as usize) <= steps.len() {
            return Some((n, steps[(n - 1) as usize].clone()));
        }
    }
    let q_lower = q.to_lowercase();
    for (idx, step) in steps.iter().enumerate() {
        let short = crate::project_group::short_step_name(&step.name);
        if step.name.eq_ignore_ascii_case(q)
            || step.workspace_name.eq_ignore_ascii_case(q)
            || short.eq_ignore_ascii_case(q)
            || step.name.to_lowercase().contains(&q_lower)
        {
            return Some(((idx + 1) as u32, step.clone()));
        }
    }
    None
}

/// 「选用模板」卡：只认内置模板 id；同一套模板可以再递一次（上一张点开后没套也算点过）
pub(crate) fn template_card(
    root_str: &str,
    raw: &RawMainChatProposal,
    execution_state: String,
    executed_result: Option<String>,
) -> MainChatActionCardDto {
    let field = |key: &str| {
        raw.payload.as_ref().and_then(|p| p.get(key)).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
    };
    let asked = field("templateId").or(raw.target_ref.as_deref().map(str::trim).filter(|s| !s.is_empty())).unwrap_or("");
    let hit = RESEARCH_TEMPLATES.iter().find(|(id, name)| id.eq_ignore_ascii_case(asked) || *name == asked);
    let title = sessions::redact_sensitive_text(raw.title.trim());
    let changes = sessions::redact_sensitive_text(raw.proposed_changes.trim());
    let round = raw.round.unwrap_or(1).max(1);
    let idem = build_action_idempotency_key(root_str, "suggest_template", raw.proposal_id.trim(), round, "open");
    let kind_label = action_kind_label("suggest_template").to_string();
    let card_id = format!("mca-{}", raw.proposal_id.trim());
    let Some((id, name)) = hit else {
        let asked = sessions::redact_sensitive_text(asked);
        return make_rejected_card(
            card_id, raw.raw_kind.clone(), "suggest_template".into(), kind_label, root_str.into(), Some(asked.clone()), None,
            None, title, changes, format!("没有这套模板：{}", if asked.is_empty() { "未指定" } else { &asked }), false,
            "rejected_missing_target", "这套模板不在内置模板里。在输入框打 /模板 可以自己挑。".into(),
            round, idem, execution_state, executed_result, None, raw.created_at.clone(),
        );
    };
    let topic = field("topic").map(|t| sessions::redact_sensitive_text(t).chars().take(200).collect::<String>());
    MainChatActionCardDto {
        card_id,
        raw_kind: raw.raw_kind.clone(),
        kind: "suggest_template".into(),
        kind_label,
        project_ref: root_str.into(),
        target_ref: Some((*name).into()),
        target_step_index: None,
        target_step_name: None,
        target_workspace_name: None,
        source_revision: None,
        current_revision: None,
        title: if title.is_empty() { format!("用「{name}」开始") } else { title },
        proposed_changes: changes,
        scope_summary: format!("模板：{name}"),
        requires_confirmation: false,
        validation_status: "valid".into(),
        rejection_guidance: None,
        round,
        idempotency_key: idem,
        execution_state,
        executed_result,
        payload: Some(json!({ "templateId": id, "topic": topic })),
        created_at: raw.created_at.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(payload: Value) -> RawMainChatProposal {
        serde_json::from_value(json!({
            "proposalId": "p1", "rawKind": "suggest_template", "projectRef": "", "title": "用英文综述开始",
            "proposedChanges": "你说要写综述", "payload": payload, "createdAt": "2026-12-27T00:00:00Z"
        }))
        .unwrap()
    }

    #[test]
    fn template_card_only_accepts_builtin_templates_and_never_needs_write_confirmation() {
        let ok = template_card("/p", &raw(json!({ "templateId": "review", "topic": " GLP-1 与心血管结局 ", "steps": ["乱塞的字段"] })), "pending".into(), None);
        assert_eq!(ok.validation_status, "valid");
        assert_eq!(ok.target_ref.as_deref(), Some("英文综述"));
        assert!(!ok.requires_confirmation, "点了只打开设定卡，不写项目");
        assert_eq!(ok.payload, Some(json!({ "templateId": "review", "topic": "GLP-1 与心血管结局" })));

        for bad in [json!({ "templateId": "nature-paper" }), json!({})] {
            let card = template_card("/p", &raw(bad), "pending".into(), None);
            assert_eq!(card.validation_status, "rejected_missing_target");
            assert!(card.rejection_guidance.unwrap().contains("/模板"));
        }
    }

    #[test]
    fn same_template_can_be_suggested_again_after_the_last_card_was_opened() {
        let first = raw(json!({ "templateId": "thesis" }));
        let mut second = first.clone();
        second.proposal_id = "p2".into();
        let key = |r: &RawMainChatProposal| template_card("/p", r, "pending".into(), None).idempotency_key;
        assert_ne!(key(&first), key(&second));
    }

    #[test]
    fn template_hint_only_shows_before_any_flow_exists() {
        assert!(template_hint(true, true).is_none());
        assert!(template_hint(false, true).unwrap().contains("suggest_template"));
        assert!(template_hint(false, false).unwrap().contains("/模板"));
    }
}
