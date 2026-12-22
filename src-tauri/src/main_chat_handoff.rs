//! 科研项目主对话（`project-main:`）换模型「带着项目进展接续」：交接条目枚举、逐项勾选过滤与权威脱敏拼装（T14b，验收 A31）。
//!
//! 核心边界：
//! 1. 交接内容由 Rust 按 8 类权威本地事实列出（每条带稳定确定性 `id`、类别、默认勾选态与脱敏摘要）：
//!    - 1. 已确认的项目目标与限定条件（`confirmed_goals`，默认勾选）；
//!    - 2. 当前任务与正式版本（`current_tasks`，T13 正式版本、核验记录与上游验收，默认勾选）；
//!    - 3. 可引用资料（`resources`，项目登记资料与已保存正式成果，每份独立可勾选，默认勾选）；
//!    - 4. 未解决问题（`open_issues`，待处理人工事项、人工请求、单列的「待重新确认」知识，默认勾选）；
//!    - 5. 禁止范围（`forbidden_scope`，「不做」类知识、保护路径与项目规则，默认勾选）；
//!    - 6. 相关会话链接（`related_sessions`，前序主对话与同项目关联运行会话，默认勾选）；
//!    - 7. 上段对话摘要（`prior_dialogue`，`relay_brief` 整体条目，默认勾选，可取消）；
//!    - 8. 未确认推测（`unconfirmed_hypotheses`，单独一组，默认不勾选，标「不会写进长期知识」，严禁写入 `.ccode/memory.md`）。
//! 2. 发起接力时前端只传勾选的 `includeIds`，不传任何正文；Rust 重新读取本地数据并按 `includeIds` 精确拼接、全文脱敏后落盘 `.ccode/handoff-*.md`。
//! 3. 未勾选的条目（尤其是取消勾选的资料与未勾选的推测）以任何形式都不得出现在交接文件和接力抬头中。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::git_info::GitStatusDto;
use crate::main_chat_receipts;
use crate::relay::RelaySource;
use crate::relay_brief::{self, BriefInput, BriefKind, Round};
use crate::sessions;

pub const CAT_CONFIRMED_GOALS: &str = "confirmed_goals";
pub const CAT_CURRENT_TASKS: &str = "current_tasks";
pub const CAT_RESOURCES: &str = "resources";
pub const CAT_OPEN_ISSUES: &str = "open_issues";
pub const CAT_FORBIDDEN_SCOPE: &str = "forbidden_scope";
pub const CAT_RELATED_SESSIONS: &str = "related_sessions";
pub const CAT_PRIOR_DIALOGUE: &str = "prior_dialogue";
pub const CAT_UNCONFIRMED_HYPOTHESES: &str = "unconfirmed_hypotheses";

pub const DIALOGUE_RELAY_BRIEF_ID: &str = "dialogue:relay_brief";
pub const HYPOTHESIS_BADGE: &str = "不会写进长期知识";

pub const HANDOFF_CATEGORY_ORDER: &[(&str, &str, bool)] = &[
    (CAT_CONFIRMED_GOALS, "已确认的项目目标与限定条件", true),
    (CAT_CURRENT_TASKS, "当前任务与正式版本", true),
    (CAT_RESOURCES, "可引用资料", true),
    (CAT_OPEN_ISSUES, "未解决问题", true),
    (CAT_FORBIDDEN_SCOPE, "禁止范围", true),
    (CAT_RELATED_SESSIONS, "相关会话链接", true),
    (CAT_PRIOR_DIALOGUE, "上段对话摘要", true),
    (CAT_UNCONFIRMED_HYPOTHESES, "未确认推测", false),
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MainChatHandoffItemDto {
    pub id: String,
    pub category: String,
    pub category_label: String,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_note: Option<String>,
    pub default_checked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectHandoffRequest {
    pub project_root: String,
    pub include_ids: Vec<String>,
}

#[derive(Debug, Clone)]
struct HandoffEntryInternal {
    dto: MainChatHandoffItemDto,
    markdown_line: String,
    /// 若本条属于第 3 类「可引用资料」，记录其敏感标识（路径、文件名、专属标题），未勾选时用于全局零泄露清洗
    resource_guard_tokens: Vec<String>,
    resource_rel_path: Option<String>,
}

fn category_meta(cat: &str) -> (&'static str, bool) {
    HANDOFF_CATEGORY_ORDER
        .iter()
        .find(|(c, _, _)| *c == cat)
        .map(|(_, label, checked)| (*label, *checked))
        .unwrap_or(("其他项", false))
}

fn stable_hash12(input: &str) -> String {
    let hex = format!("{:x}", Sha256::digest(input.as_bytes()));
    hex[..12].to_string()
}

fn single_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let cut: String = trimmed.chars().take(max_chars).collect();
    format!("{cut}…")
}

fn redact_opt(opt: Option<String>) -> Option<String> {
    opt.map(|s| sessions::redact_sensitive_text(s.trim()))
        .filter(|s| !s.is_empty())
}

fn make_entry(
    id: String,
    category: &str,
    title: impl Into<String>,
    summary: impl Into<String>,
    source_note: Option<String>,
    badge: Option<String>,
    markdown_line: String,
) -> HandoffEntryInternal {
    let (cat_label, default_checked) = category_meta(category);
    HandoffEntryInternal {
        dto: MainChatHandoffItemDto {
            id,
            category: category.to_string(),
            category_label: cat_label.to_string(),
            title: sessions::redact_sensitive_text(title.into().trim()),
            summary: truncate_chars(&sessions::redact_sensitive_text(summary.into().trim()), 260),
            source_note: redact_opt(source_note),
            default_checked,
            badge: redact_opt(badge),
        },
        markdown_line: sessions::redact_sensitive_text(markdown_line.trim()),
        resource_guard_tokens: Vec::new(),
        resource_rel_path: None,
    }
}

fn resolve_canonical_project_root(project_root: &str) -> Result<PathBuf, String> {
    let trimmed = project_root.trim();
    if trimmed.is_empty() {
        return Err("项目路径不能为空".into());
    }
    let root = crate::paths::canonicalize_plain(Path::new(&sessions::expand_tilde(trimmed)))
        .map_err(|e| format!("项目目录无效: {e}"))?;
    if !root.is_dir() {
        return Err("项目路径不是目录".into());
    }
    Ok(root)
}

fn is_setting_kv(line: &str) -> Option<(String, String)> {
    let s = line.trim();
    let idx = s.find('：').map(|i| (i, '：'.len_utf8())).or_else(|| s.find(':').map(|i| (i, 1)))?;
    let k = s[..idx.0].trim();
    let v = s[idx.0 + idx.1..].trim();
    if k.is_empty() {
        return None;
    }
    let is_placeholder = v.is_empty()
        || (v.starts_with('（') && v.ends_with('）'))
        || (v.starts_with('(') && v.ends_with(')'));
    if is_placeholder {
        return None;
    }
    Some((k.to_string(), v.to_string()))
}

fn format_memory_source(meta: &crate::project_memory::MemoryMeta) -> String {
    let mut parts = Vec::new();
    let reason = meta.reason.trim();
    if !reason.is_empty() {
        parts.push(format!("依据：{reason}"));
    }
    if let Some(ver) = meta.source_version.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("版本：{ver}"));
    }
    if !meta.files.is_empty() {
        let files: Vec<&str> = meta.files.iter().map(|f| f.path.as_str()).collect();
        parts.push(format!("关联文件：{}", files.join("、")));
    }
    if !meta.created_at.trim().is_empty() {
        parts.push(format!("确认时间：{}", meta.created_at.trim()));
    }
    parts.push(format!("记录 ID：{}", meta.id));
    parts.join(" · ")
}

fn build_resource_guard_tokens(name: &str, norm_path: &str, note: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut push_tok = |s: &str| {
        let t = s.trim();
        if t.chars().count() >= 3 && !tokens.iter().any(|x| x == t) {
            tokens.push(t.to_string());
        }
    };
    if !norm_path.is_empty() {
        push_tok(norm_path);
        push_tok(&norm_path.replace('/', "\\"));
        if let Some(base) = norm_path.rsplit('/').next() {
            // 仅当文件名足够具体（非泛指词）时纳入遮蔽词表
            if base.chars().count() >= 4 {
                push_tok(base);
            }
        }
    }
    if !name.trim().is_empty() {
        push_tok(name.trim());
    }
    if !note.trim().is_empty() && note.trim().chars().count() >= 4 {
        push_tok(note.trim());
    }
    // 长串优先替换，防止子串先替留下残片
    tokens.sort_by_key(|b| std::cmp::Reverse(b.len()));
    tokens
}

fn collect_handoff_entries_at(
    conn: Option<&Connection>,
    root: &Path,
    source_session: Option<&RelaySource>,
) -> Result<(Vec<HandoffEntryInternal>, Vec<Round>), String> {
    let root_canon = crate::paths::canonicalize_plain(root)
        .unwrap_or_else(|_| crate::paths::strip_verbatim(root.to_path_buf()));
    let root_str = root_canon.to_string_lossy().into_owned();
    if let Some(src) = source_session {
        let src_cwd = sessions::expand_tilde(src.cwd.trim());
        if !src_cwd.is_empty() && !crate::paths::path_within_canonical(&src_cwd, &root_str) {
            return Err("源会话工作目录不在目标项目范围内，拒绝跨项目生成交接".into());
        }
    }

    let cfg = crate::projects::read_config_at(root).config;
    let mem_doc = crate::project_memory::read_at(root).ok();
    let ov = crate::assistant_state::project_overview(&root_str).ok();
    let accept_logs = crate::projects::read_acceptance_log_at(root);
    let root_checks = crate::research_record::read_checks_at(root);

    let rounds = match source_session {
        Some(src) if !src.file_path.trim().is_empty() => {
            crate::relay::timeline(conn, &src.agent, &src.session_id, &src.file_path, None)
        }
        _ => Vec::new(),
    };

    let mut entries: Vec<HandoffEntryInternal> = Vec::new();

    // ===== 1. 已确认的项目目标与限定条件 =====
    if let Some(topic) = cfg.topic.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        entries.push(make_entry(
            "goal:topic".into(),
            CAT_CONFIRMED_GOALS,
            "研究课题目标",
            topic,
            Some("来源：.ccode/project.toml 课题设定".into()),
            None,
            format!("- **研究课题目标**：{topic}（来源：`.ccode/project.toml`）"),
        ));
    }
    let mut has_lit_source_setting = false;
    for raw_line in &cfg.settings {
        if let Some((k, v)) = is_setting_kv(raw_line) {
            if k.contains("文献来源") {
                has_lit_source_setting = true;
            }
            let norm = format!("{k}：{v}");
            entries.push(make_entry(
                format!("goal:setting:{}", stable_hash12(&norm)),
                CAT_CONFIRMED_GOALS,
                format!("限定条件 · {k}"),
                &norm,
                Some("来源：.ccode/project.toml 全局设定".into()),
                None,
                format!("- **限定条件**：{norm}（来源：`.ccode/project.toml`）"),
            ));
        }
    }
    let lit_src = cfg.lit_source.trim();
    if !lit_src.is_empty() && lit_src != "search" && !has_lit_source_setting {
        let label = match lit_src {
            "zotero" => "已有 Zotero 文献库为主 + 查漏补缺",
            "endnote" => "已有 EndNote 文献库为主 + 查漏补缺",
            "folder" => "项目已有本地文献文件夹为主 + 查漏补缺",
            other => other,
        };
        entries.push(make_entry(
            format!("goal:lit_source:{lit_src}"),
            CAT_CONFIRMED_GOALS,
            "限定条件 · 文献来源",
            label,
            Some("来源：.ccode/project.toml 文献来源设定".into()),
            None,
            format!("- **文献来源限定**：{label}（来源：`.ccode/project.toml`）"),
        ));
    }
    if let Some(ref doc) = mem_doc {
        let mut confirmed: Vec<_> = doc
            .entries
            .iter()
            .filter(|e| e.meta.state == "active" && e.stale_paths.is_empty() && e.meta.goal_name != "不做")
            .collect();
        confirmed.reverse();
        confirmed.sort_by_key(|e| e.meta.goal_name != "已定");
        for e in confirmed {
            let goal = e.meta.goal_name.trim();
            let is_decided = goal == "已定";
            let tag = if is_decided {
                "已定".to_string()
            } else if goal.is_empty() {
                "已确认知识".to_string()
            } else {
                format!("已确认 · {goal}")
            };
            let src_text = format_memory_source(&e.meta);
            let body = single_line(&e.text);
            entries.push(make_entry(
                format!("goal:memory:{}", e.meta.id),
                CAT_CONFIRMED_GOALS,
                if is_decided { "已定研究决定".to_string() } else { format!("已确认知识（{tag}）") },
                &body,
                Some(src_text.clone()),
                if is_decided { Some("已定".into()) } else { None },
                format!("- **[{tag}]** {body}\n  - 来源与凭据：{src_text}"),
            ));
        }
        let legacy = single_line(&doc.legacy_text);
        if !legacy.is_empty() {
            entries.push(make_entry(
                "goal:memory:legacy".into(),
                CAT_CONFIRMED_GOALS,
                "早期手工项目笔记",
                &legacy,
                Some("来源：.ccode/memory.md 旧知识原文（与上方确认条目冲突时以上方为准）".into()),
                None,
                format!("- **早期手工笔记**（未经逐条结构化确认）：{}", truncate_chars(&legacy, 1000)),
            ));
        }
    }

    // ===== 2. 当前任务与正式版本（T13 + 核验记录 + 上游验收） =====
    if !cfg.steps.is_empty() {
        // 验收状态含最后一步；读不出来要写明，不能让人以为没有退回
        let acceptances = crate::research_quality::step_acceptances_at(root);
        let acceptance_unreadable = acceptances.is_err();
        let acceptances = acceptances.unwrap_or_default();
        for (idx, step) in cfg.steps.iter().enumerate() {
            let n = (idx + 1) as u32;
            let step_key = if step.workspace_name.trim().is_empty() {
                format!("idx-{n}")
            } else {
                step.workspace_name.trim().to_string()
            };
            let ov_step = ov.as_ref().and_then(|o| o.steps.iter().find(|s| s.n == n || s.name == step.name));
            let state_text = ov_step.map(|s| s.state.as_str()).unwrap_or("待启动");
            let adopted = main_chat_receipts::latest_adoption_for_step_at(root, &step.name, &step.workspace_name);
            let up = acceptances.iter().find(|u| u.step_name == step.name);

            let mut detail_parts = vec![format!("状态：{state_text}")];
            let mut badge = None;
            // 验收状态放在版本和范围之前：摘要超长截断时，先丢的不能是「已退回」
            if let Some(u) = up {
                detail_parts.push(format!("验收：{}", crate::research_quality::upstream_state_label(u)));
                if let Some(pending) = crate::research_quality::upstream_pending_label(u) {
                    detail_parts.push(pending);
                }
                if !u.open_blockers.is_empty() {
                    detail_parts.push(format!("未关闭：{}", u.open_blockers.join("；")));
                }
                if let Some(usage) = crate::research_quality::intended_use_label(&u.intended_use) {
                    detail_parts.push(format!("用途：{usage}"));
                }
                if u.source != "saved_only" {
                    detail_parts.push(format!("适用范围：{}", u.conclusion_scope));
                }
                if !u.changed_files.is_empty() {
                    detail_parts.push(format!("有变化的依据：{}", u.changed_files.join("、")));
                }
            } else if acceptance_unreadable {
                detail_parts.push("验收记录读不出来，是否退回过无法确认".into());
            }
            if let Some(ref inv) = adopted {
                let ver = inv.formal_result_version();
                let scope = inv.format_upstream_scope();
                badge = Some(format!("正式版本 {ver}"));
                detail_parts.push(format!("正式版本：{ver}（{scope}，保存于 {}）", inv.saved_at));
            } else if let Some(ver) = up.and_then(|u| u.result_version.as_deref()) {
                badge = Some(format!("验收 {ver}"));
                detail_parts.push(format!("验收对应版本：{ver}"));
            }
            if up.is_some_and(|u| u.verdict == "return" && u.source == "verdict") {
                badge = Some("正式版已退回".into());
            }
            if let Some(s) = ov_step {
                if s.human_total > 0 {
                    detail_parts.push(format!("人工事项 {}/{}", s.human_done, s.human_total));
                }
                if s.checks_blocked > 0 || s.checks_needs_human > 0 {
                    detail_parts.push(format!(
                        "核验记录：阻断 {} 项 / 待人工判断 {} 项",
                        s.checks_blocked, s.checks_needs_human
                    ));
                }
            }
            // 逐段脱敏再拼：密钥后面紧跟的版本号不能一起被遮掉
            let summary = detail_parts
                .iter()
                .map(|p| sessions::redact_sensitive_text(p))
                .collect::<Vec<_>>()
                .join("｜");
            entries.push(make_entry(
                format!("task:step:{step_key}"),
                CAT_CURRENT_TASKS,
                format!("第 {n} 步 · {}", step.name),
                &summary,
                Some(format!("工作区标识：{}", step.workspace_name)),
                badge,
                format!("- **第 {n} 步「{}」**（工作区 `{}`）：{summary}", step.name, step.workspace_name),
            ));
        }
    } else if let Some(ref o) = ov {
        if !o.goals.is_empty() {
            for g in &o.goals {
                let outs = if g.output_paths.is_empty() {
                    String::new()
                } else {
                    format!("｜产出：{}", g.output_paths.join("、"))
                };
                entries.push(make_entry(
                    format!("task:goal:{}", g.id),
                    CAT_CURRENT_TASKS,
                    format!("研究目标 · {}", g.name),
                    format!("状态：{}{}（更新于 {}）", g.status_label, outs, g.updated_at),
                    None,
                    None,
                    format!("- **目标「{}」**：{}{}（更新于 {}）", g.name, g.status_label, outs, g.updated_at),
                ));
            }
        } else if !o.progress_summary.trim().is_empty() {
            entries.push(make_entry(
                "task:overview".into(),
                CAT_CURRENT_TASKS,
                "项目当前进展",
                &o.progress_summary,
                None,
                None,
                format!("- **当前进展**：{}", o.progress_summary),
            ));
        }
    }
    if !root_checks.items.is_empty() {
        let passed = root_checks.items.iter().filter(|i| i.status == "passed").count();
        let blocked = root_checks.items.iter().filter(|i| i.status == "blocked").count();
        let needs_human = root_checks.items.iter().filter(|i| i.status == "needs_human").count();
        let files_joined = root_checks.files.join("、");
        let summary = format!(
            "项目根核验共 {} 项（通过 {passed} · 阻断 {blocked} · 待人工判断 {needs_human}），来源文件：{files_joined}",
            root_checks.items.len()
        );
        entries.push(make_entry(
            "task:root_checks".into(),
            CAT_CURRENT_TASKS,
            "项目核验记录摘要",
            &summary,
            Some("来源：.ccode/checks/*.jsonl 核验台账".into()),
            None,
            format!("- **项目核验记录**：{summary}"),
        ));
    }

    // ===== 3. 可引用资料（每份独立可勾选，未勾选则全局零泄露） =====
    let mut seen_resource_paths: HashSet<String> = HashSet::new();
    for res in &cfg.resources {
        let norm_path = res.path.trim().replace('\\', "/");
        let clean_name = res.name.trim();
        if norm_path.is_empty() && clean_name.is_empty() {
            continue;
        }
        let path_key = norm_path.to_lowercase();
        if !path_key.is_empty() {
            seen_resource_paths.insert(path_key);
        }
        let id = format!(
            "resource:cfg:{}",
            stable_hash12(&format!("{clean_name}::{norm_path}"))
        );
        let title = match (!clean_name.is_empty(), !norm_path.is_empty()) {
            (true, true) if clean_name != norm_path => format!("{clean_name}（{norm_path}）"),
            (true, _) => clean_name.to_string(),
            _ => norm_path.clone(),
        };
        let mut meta_bits = Vec::new();
        if !res.kind.trim().is_empty() {
            meta_bits.push(format!("类型：{}", res.kind.trim()));
        }
        meta_bits.push(if res.readonly { "只读资料".into() } else { "项目资料".into() });
        if !res.note.trim().is_empty() {
            meta_bits.push(format!("备注：{}", single_line(&res.note)));
        }
        let summary = meta_bits.join(" · ");
        let mut entry = make_entry(
            id,
            CAT_RESOURCES,
            title.clone(),
            &summary,
            Some("来源：项目登记资料（.ccode/project.toml）".into()),
            if res.readonly { Some("只读".into()) } else { None },
            format!(
                "- **资料「{}」**｜路径：`{}`｜{summary}",
                if clean_name.is_empty() { &norm_path } else { clean_name },
                norm_path
            ),
        );
        entry.resource_guard_tokens = build_resource_guard_tokens(clean_name, &norm_path, &res.note);
        if !norm_path.is_empty() {
            entry.resource_rel_path = Some(norm_path);
        }
        entries.push(entry);
    }

    for fact in accept_logs.iter().rev() {
        for raw_p in &fact.paths {
            let norm_path = raw_p.trim().replace('\\', "/");
            if norm_path.is_empty() || norm_path == "." {
                continue;
            }
            let path_key = norm_path.to_lowercase();
            if !seen_resource_paths.insert(path_key) {
                continue;
            }
            let id = format!("resource:saved:{}", stable_hash12(&norm_path));
            let goal_label = if fact.goal_name.trim().is_empty() {
                "已验收成果"
            } else {
                fact.goal_name.trim()
            };
            let ver_note = if fact.version_id.trim().is_empty() {
                String::new()
            } else {
                format!(" · 版本 {}", fact.version_id.trim())
            };
            let summary = format!("来自「{goal_label}」正式保存成果{ver_note}");
            let mut entry = make_entry(
                id,
                CAT_RESOURCES,
                format!("已保存成果 · {norm_path}"),
                &summary,
                Some(format!("保存时间：{}", fact.decided_at)),
                None,
                format!("- **已保存成果**：`{norm_path}`（{summary}）"),
            );
            entry.resource_guard_tokens = build_resource_guard_tokens("", &norm_path, "");
            entry.resource_rel_path = Some(norm_path);
            entries.push(entry);
        }
    }

    // ===== 4. 未解决问题（待重新确认的知识单列、人工提问、待处理事项） =====
    if let Some(ref doc) = mem_doc {
        let stale_entries: Vec<_> = doc
            .entries
            .iter()
            .filter(|e| e.meta.state == "active" && !e.stale_paths.is_empty())
            .collect();
        for e in stale_entries {
            let body = single_line(&e.text);
            let changed = e.stale_paths.join("、");
            let goal = if e.meta.goal_name.trim().is_empty() {
                "项目知识"
            } else {
                e.meta.goal_name.trim()
            };
            entries.push(make_entry(
                format!("issue:stale_memory:{}", e.meta.id),
                CAT_OPEN_ISSUES,
                format!("待重新确认的知识 · {goal}"),
                format!("{body}（来源文件已变化：{changed}；未重新确认前不当作有效结论）"),
                Some(format!("记录 ID：{} · 变化文件：{changed}", e.meta.id)),
                Some("待重新确认".into()),
                format!(
                    "- **[待重新确认的知识 · 不得当作当前有效结论]** 原记录「{body}」（记录 ID：`{}`）——依据文件 `{changed}` 已发生变化，必须请用户重新确认后才可沿用。",
                    e.meta.id
                ),
            ));
        }
    }
    if let Some(ref o) = ov {
        for h in o.help_items.iter().take(8) {
            let q = single_line(&h.question);
            let opts = if h.options.is_empty() {
                String::new()
            } else {
                format!("（候选项：{}）", h.options.join(" / "))
            };
            entries.push(make_entry(
                format!("issue:help:{}", stable_hash12(&format!("{}::{q}", h.where_label))),
                CAT_OPEN_ISSUES,
                format!("待处理人工请求 · {}", h.where_label),
                format!("{q}{opts}"),
                None,
                None,
                format!("- **待处理人工请求（{}）**：{q}{opts}", h.where_label),
            ));
        }
        for s in &o.steps {
            let pending_human = s.human_total.saturating_sub(s.human_done);
            if pending_human == 0 && s.checks_blocked == 0 && s.checks_needs_human == 0 && s.failure.is_none() {
                continue;
            }
            let mut bits = Vec::new();
            if pending_human > 0 {
                bits.push(format!("{pending_human} 项人工事项待完成"));
            }
            if s.checks_blocked > 0 {
                bits.push(format!("{} 项核验阻断", s.checks_blocked));
            }
            if s.checks_needs_human > 0 {
                bits.push(format!("{} 项核验待人工判断", s.checks_needs_human));
            }
            if let Some(ref fail) = s.failure {
                bits.push(format!("运行异常：{}", single_line(fail)));
            }
            let summary = bits.join("；");
            let step_key = if s.workspace_name.trim().is_empty() {
                format!("idx-{}", s.n)
            } else {
                s.workspace_name.trim().to_string()
            };
            entries.push(make_entry(
                format!("issue:step:{step_key}"),
                CAT_OPEN_ISSUES,
                format!("待你处理 · 第 {} 步「{}」", s.n, s.name),
                &summary,
                None,
                None,
                format!("- **第 {} 步「{}」待处理项**：{summary}", s.n, s.name),
            ));
        }
    }

    // ===== 5. 禁止范围（「不做」类知识、保护路径、项目规则） =====
    if let Some(ref doc) = mem_doc {
        for e in doc
            .entries
            .iter()
            .filter(|e| e.meta.state == "active" && e.stale_paths.is_empty() && e.meta.goal_name == "不做")
        {
            let body = single_line(&e.text);
            let src_text = format_memory_source(&e.meta);
            entries.push(make_entry(
                format!("forbid:memory:{}", e.meta.id),
                CAT_FORBIDDEN_SCOPE,
                "明确不做（禁止范围）",
                &body,
                Some(src_text.clone()),
                Some("不做".into()),
                format!("- **[不做 / 禁止范围]** {body}（{src_text}）"),
            ));
        }
    }
    for p in &cfg.protected_paths {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            continue;
        }
        entries.push(make_entry(
            format!("forbid:protected:{}", stable_hash12(trimmed)),
            CAT_FORBIDDEN_SCOPE,
            format!("受保护路径 · {trimmed}"),
            "写回与合并时禁止覆盖该路径",
            Some("来源：.ccode/project.toml 受保护路径".into()),
            None,
            format!("- **受保护路径**：`{trimmed}`（禁止未经许可覆盖或改写）"),
        ));
    }
    let custom_rules: Vec<String> = cfg
        .settings
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && is_setting_kv(s).is_none() && !s.contains('：') && !s.contains(':'))
        .map(String::from)
        .collect();
    let effective_rules: Vec<String> = if !custom_rules.is_empty() || cfg.rules_owned {
        custom_rules
    } else {
        vec![
            "优先使用项目里已有的文件。".into(),
            "不要改用户没让动的文件。".into(),
        ]
    };
    for rule in effective_rules {
        entries.push(make_entry(
            format!("forbid:rule:{}", stable_hash12(&rule)),
            CAT_FORBIDDEN_SCOPE,
            "项目规则边界",
            &rule,
            Some("来源：项目工作规则".into()),
            None,
            format!("- **项目规则**：{rule}"),
        ));
    }

    // ===== 6. 相关会话链接 =====
    let mut seen_sessions: HashSet<String> = HashSet::new();
    if let Some(src) = source_session {
        if !src.session_id.trim().is_empty() {
            let key = format!("{}\n{}", src.agent.trim(), src.session_id.trim());
            seen_sessions.insert(key);
            let agent_name = relay_brief::agent_label(&src.agent);
            let title_part = src
                .title
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(|t| format!(" · 标题：{t}"))
                .unwrap_or_default();
            entries.push(make_entry(
                format!("session:source:{}:{}", src.agent.trim(), src.session_id.trim()),
                CAT_RELATED_SESSIONS,
                format!("前序主对话 · {agent_name}"),
                format!("会话 {}{title_part}（可在主对话顶部「查看原对话」或对话页回看）", src.session_id.trim()),
                None,
                None,
                format!(
                    "- **前序主对话**：{agent_name}（会话 `{}`{title_part}，可在 Mesa 对话页或顶部接力卡查看完整记录）",
                    src.session_id.trim()
                ),
            ));
        }
    }
    if let Ok(project_runs) = crate::runs::run_list_sync(Some(root_str.clone())) {
        for r in project_runs
            .into_iter()
            .filter(|r| !r.internal && r.status != "failed")
        {
            let Some(sid) = r.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let key = format!("{}\n{sid}", r.agent.trim());
            if !seen_sessions.insert(key) {
                continue;
            }
            let agent_name = relay_brief::agent_label(&r.agent);
            let role = match r.reuse_key.as_deref() {
                Some(k) if k.starts_with("project-main:") => "历史主对话".to_string(),
                Some(k) if k.starts_with("ws:") => format!("工作区任务（{k}）"),
                _ if !r.task_kind.trim().is_empty() => format!("项目运行（{}）", r.task_kind.trim()),
                _ => "项目关联会话".to_string(),
            };
            entries.push(make_entry(
                format!("session:run:{}:{sid}", r.agent.trim()),
                CAT_RELATED_SESSIONS,
                format!("{role} · {agent_name}"),
                format!("会话 {sid} · 启动于 {}", r.created_at),
                None,
                None,
                format!("- **{role}**：{agent_name}（会话 `{sid}`，启动于 {}）", r.created_at),
            ));
            if seen_sessions.len() >= 6 {
                break;
            }
        }
    }

    // ===== 7. 上段对话摘要（relay_brief 整体条目，默认勾选，可取消） =====
    if let Some(src) = source_session {
        if !rounds.is_empty() {
            let by = relay_brief::rounds_by(&rounds);
            let last_user = rounds
                .iter()
                .rev()
                .find_map(|r| (!r.user.trim().is_empty()).then(|| single_line(&r.user)))
                .unwrap_or_else(|| "无用户文本发言".into());
            entries.push(make_entry(
                DIALOGUE_RELAY_BRIEF_ID.into(),
                CAT_PRIOR_DIALOGUE,
                format!("上段对话记录简报（共 {} 轮）", rounds.len()),
                format!("{by} · 最近一问：{}", truncate_chars(&last_user, 100)),
                Some(format!(
                    "来自 {}（会话 {}），含用户原话与最近轮次记录；其中模型回复属未确认推测，{HYPOTHESIS_BADGE}",
                    relay_brief::agent_label(&src.agent),
                    src.session_id
                )),
                None,
                String::new(),
            ));
        }
    }

    // ===== 8. 未确认推测（单独一组，默认不勾选，标「不会写进长期知识」） =====
    if let Ok(cards) = crate::main_chat_actions::list_main_chat_action_cards_at(root) {
        for c in cards.into_iter().filter(|c| c.execution_state == "pending") {
            entries.push(make_entry(
                format!("hypothesis:action_card:{}", c.card_id),
                CAT_UNCONFIRMED_HYPOTHESES,
                format!("未确认模型提议 · {}", c.title),
                single_line(&c.proposed_changes),
                Some("来源：主对话待确认操作提议（未经用户点击批准）".into()),
                Some(HYPOTHESIS_BADGE.into()),
                format!(
                    "- **[未确认提议 · {HYPOTHESIS_BADGE}]** {}：{}",
                    c.title,
                    single_line(&c.proposed_changes)
                ),
            ));
        }
    }
    for step in &cfg.steps {
        if let Ok(proposals) = crate::task_drafts::read_task_proposals_at(root, &step.name) {
            for p in proposals.into_iter().filter(|p| p.status == "pending") {
                let change_desc = p
                    .after
                    .as_deref()
                    .or(p.before.as_deref())
                    .map(single_line)
                    .unwrap_or_else(|| single_line(&p.reason));
                entries.push(make_entry(
                    format!("hypothesis:task_proposal:{}:{}", step.workspace_name, p.id),
                    CAT_UNCONFIRMED_HYPOTHESES,
                    format!("未确认任务书建议 · {}（{}）", step.name, p.section),
                    format!("{}（理由：{}）", truncate_chars(&change_desc, 120), single_line(&p.reason)),
                    Some(format!("来源：步骤「{}」未采纳的模型修改提议", step.name)),
                    Some(HYPOTHESIS_BADGE.into()),
                    format!(
                        "- **[未确认任务书建议 · {HYPOTHESIS_BADGE}]** 步骤「{}」{}：{}（理由：{}）",
                        step.name,
                        p.section,
                        truncate_chars(&change_desc, 200),
                        single_line(&p.reason)
                    ),
                ));
            }
        }
    }
    // 上段模型回复不另列成「未确认推测」：它本就是第 7 类对话摘要的一部分，单列默认不勾会让人以为已排除，
    // 实际仍随对话摘要交出去；对话摘要段落改为整段标明「模型回复属未确认推测」

    Ok((entries, rounds))
}

pub(crate) fn list_main_chat_handoff_items_at(
    conn: Option<&Connection>,
    root: &Path,
    source_session: Option<&RelaySource>,
) -> Result<Vec<MainChatHandoffItemDto>, String> {
    let (entries, _) = collect_handoff_entries_at(conn, root, source_session)?;
    Ok(entries.into_iter().map(|e| e.dto).collect())
}

fn scrub_excluded_resources_from_rounds(rounds: &[Round], excluded_paths: &HashSet<String>, guard_tokens: &[String]) -> Vec<Round> {
    if excluded_paths.is_empty() && guard_tokens.is_empty() {
        return rounds.to_vec();
    }
    let scrub_text = |text: &str| -> String {
        let mut out = text.to_string();
        for tok in guard_tokens {
            if out.contains(tok.as_str()) {
                out = out.replace(tok.as_str(), "[用户未共享资料]");
            }
        }
        out
    };
    rounds
        .iter()
        .map(|r| {
            let mut next = r.clone();
            next.user = scrub_text(&next.user);
            next.replies = next.replies.iter().map(|s| scrub_text(s)).collect();
            next.facts.files.retain(|f| {
                let norm = f.path.trim().replace('\\', "/").to_lowercase();
                !excluded_paths.contains(&norm)
                    && !guard_tokens.iter().any(|tok| f.path.contains(tok.as_str()))
            });
            if let Some(ref mut cmd) = next.facts.last_command {
                cmd.line = scrub_text(&cmd.line);
                cmd.tail = cmd.tail.as_ref().map(|t| scrub_text(t));
            }
            next
        })
        .collect()
}

fn scrub_excluded_resources_from_git(
    git: Option<&GitStatusDto>,
    excluded_paths: &HashSet<String>,
    guard_tokens: &[String],
) -> Option<GitStatusDto> {
    let g = git?;
    if excluded_paths.is_empty() && guard_tokens.is_empty() {
        return Some(g.clone());
    }
    let mut cloned = g.clone();
    cloned.files.retain(|f| {
        let norm = f.path.trim().replace('\\', "/").to_lowercase();
        !excluded_paths.contains(&norm)
            && !guard_tokens.iter().any(|tok| f.path.contains(tok.as_str()))
    });
    cloned.total_add = cloned.files.iter().filter_map(|f| f.additions).sum();
    cloned.total_del = cloned.files.iter().filter_map(|f| f.deletions).sum();
    Some(cloned)
}

/// 按前端传来的 `include_ids` 重新读取项目权威数据并拼接交接 Markdown（未封顶前先脱敏，调用方 `write_brief` 再走 `handoff::redact_and_cap`）。
#[allow(clippy::too_many_arguments)]
pub(crate) fn render_project_handoff_brief_at(
    conn: Option<&Connection>,
    req: &ProjectHandoffRequest,
    source: &RelaySource,
    brief_kind: BriefKind<'_>,
    first_no: usize,
    rounds_slice: Option<&[Round]>,
    git: Option<&GitStatusDto>,
) -> Result<(PathBuf, String), String> {
    let root = resolve_canonical_project_root(&req.project_root)?;
    let (entries, full_rounds) = collect_handoff_entries_at(conn, &root, Some(source))?;
    let included: HashSet<&str> = req.include_ids.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();

    // 收集被用户取消勾选的第 3 类资料路径与特征词，确保在所有段落（含第 7 类对话摘要与 Git 状态）零出现
    let mut excluded_resource_paths: HashSet<String> = HashSet::new();
    let mut excluded_guard_tokens: Vec<String> = Vec::new();
    for e in entries.iter().filter(|e| e.dto.category == CAT_RESOURCES && !included.contains(e.dto.id.as_str())) {
        if let Some(ref p) = e.resource_rel_path {
            excluded_resource_paths.insert(p.to_lowercase());
        }
        for tok in &e.resource_guard_tokens {
            if !excluded_guard_tokens.iter().any(|x| x == tok) {
                excluded_guard_tokens.push(tok.clone());
            }
        }
    }
    excluded_guard_tokens.sort_by_key(|b| std::cmp::Reverse(b.len()));

    let project_name = root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "科研项目".into());
    let title = source
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(project_name.as_str());

    let mut out = format!(
        "# 〔Mesa 科研主对话交接简报〕{title}\n\n项目目录：{} · 前序会话：{}（{}） · 生成于 {}\n\n",
        crate::paths::strip_verbatim(root.clone()).to_string_lossy(),
        relay_brief::agent_label(&source.agent),
        source.session_id,
        sessions::now_iso()
    );
    out.push_str("## 交接阅读与研究连续性纪律\n\n");
    out.push_str("1. 本文件仅包含用户明确勾选授权共享的项目进展条目；未勾选的资料与内容已排除，请勿臆测未附带的资料。\n");
    out.push_str("2. 回答「上次我们决定了什么」或推进后续研究时，必须以「已确认的项目目标与限定条件」「当前任务与正式版本」中的确认原文、来源版本和核验记录为依据。\n");
    out.push_str("3. 标有「待重新确认」的记录因来源文件已变化，严禁直接当作当前有效结论。\n");
    out.push_str("4. 若附带了「未确认推测」，它们仅供参考、不会写进长期知识，未经用户明确批准不得当作既定事实。若当前会话挂载了 `mesa` 工具（如 `main_chat_progress`），可随时调用核实最新事实。\n\n");

    let mut wrote_any_structured = false;
    for &(cat_id, cat_label, _) in HANDOFF_CATEGORY_ORDER {
        if cat_id == CAT_PRIOR_DIALOGUE {
            continue;
        }
        let selected: Vec<&HandoffEntryInternal> = entries
            .iter()
            .filter(|e| e.dto.category == cat_id && included.contains(e.dto.id.as_str()))
            .collect();
        if selected.is_empty() {
            continue;
        }
        wrote_any_structured = true;
        if cat_id == CAT_UNCONFIRMED_HYPOTHESES {
            out.push_str(&format!("## {cat_label}（仅供参考 · {HYPOTHESIS_BADGE}）\n\n"));
        } else {
            out.push_str(&format!("## {cat_label}\n\n"));
        }
        for item in selected {
            out.push_str(&item.markdown_line);
            out.push('\n');
        }
        out.push('\n');
    }

    let include_dialogue = included.contains(DIALOGUE_RELAY_BRIEF_ID);
    let target_rounds = rounds_slice.unwrap_or(&full_rounds);
    if include_dialogue && !target_rounds.is_empty() {
        let safe_rounds = scrub_excluded_resources_from_rounds(target_rounds, &excluded_resource_paths, &excluded_guard_tokens);
        let safe_git = scrub_excluded_resources_from_git(git, &excluded_resource_paths, &excluded_guard_tokens);
        let root_str = crate::paths::strip_verbatim(root.clone()).to_string_lossy().into_owned();
        let dialogue_md = relay_brief::render(&BriefInput {
            kind: brief_kind,
            title,
            from_agent: &source.agent,
            from_session: &source.session_id,
            cwd: &root_str,
            rounds: &safe_rounds,
            first_no,
            git: safe_git.as_ref(),
        });
        out.push_str("---\n\n");
        out.push_str(&format!(
            "> 以下为上段对话记录：其中模型的回复与推断均属未确认推测，仅供参考、{HYPOTHESIS_BADGE}，以上方确认条目为准。\n\n"
        ));
        out.push_str(&dialogue_md);
    } else if !wrote_any_structured {
        out.push_str("## 本次交接范围\n\n- 用户本次未勾选附带额外项目条目或上段对话原文，请直接按本轮聊天指令继续工作。\n");
    }

    // 最终再过一遍被禁用资料特征词清洗与敏感密钥脱敏，确保 0 漏网
    for tok in &excluded_guard_tokens {
        if out.contains(tok.as_str()) {
            out = out.replace(tok.as_str(), "[用户未共享资料]");
        }
    }
    let redacted = sessions::redact_sensitive_text(&out);
    Ok((root, redacted))
}

#[tauri::command]
pub async fn main_chat_handoff_items(
    project_root: String,
    source_session: Option<RelaySource>,
) -> Result<Vec<MainChatHandoffItemDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_canonical_project_root(&project_root)?;
        let conn = sessions::open_db().ok();
        list_main_chat_handoff_items_at(conn.as_ref(), &root, source_session.as_ref())
    })
    .await
    .map_err(|e| format!("读取主对话交接清单失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::main_chat_receipts::{AdoptionInviteInputDto, AdoptionSavedFactsDto};
    use std::fs;

    struct TestTempDir(PathBuf);
    impl TestTempDir {
        fn new(prefix: &str) -> Self {
            let p = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn setup_a31_project_fixture() -> (TestTempDir, RelaySource) {
        let dir = TestTempDir::new("mesa-t14b-handoff");
        let root = dir.path();
        let ccode = root.join(".ccode");
        fs::create_dir_all(ccode.join("drafts")).unwrap();
        fs::create_dir_all(ccode.join("checks")).unwrap();
        fs::create_dir_all(root.join("papers")).unwrap();

        // 2 份资料：1 份公开基准表，1 份内部未公开手稿（稍后在测试里取消勾选）
        fs::write(root.join("papers/public-her-benchmark.csv"), "catalyst,overpotential\nNiMo,45\n").unwrap();
        fs::write(root.join("papers/embargo-secret-draft-991.pdf"), "%PDF-1.4 embargo").unwrap();
        fs::write(root.join("papers/included.json"), "[{\"id\":\"1\"}]").unwrap();

        fs::write(
            ccode.join("project.toml"),
            concat!(
                "work_mode = \"research\"\n",
                "topic = \"碱性电解水非贵金属催化剂长期稳定性综述\"\n",
                "lit_source = \"zotero\"\n",
                "protected_paths = [\"manuscript/locked-final.md\"]\n",
                "settings = [\n",
                "  \"目标语言：英文\",\n",
                "  \"去向：投期刊（ACS Catalysis）\",\n",
                "  \"所有图注统一标注电流密度与电解液浓度\"\n",
                "]\n\n",
                "[[resources]]\n",
                "name = \"公开析氢基准数据集\"\n",
                "path = \"papers/public-her-benchmark.csv\"\n",
                "type = \"data\"\n",
                "readonly = true\n",
                "note = \"可共享基准表\"\n\n",
                "[[resources]]\n",
                "name = \"课题组未发表绝密手稿991\"\n",
                "path = \"papers/embargo-secret-draft-991.pdf\"\n",
                "type = \"paper\"\n",
                "readonly = true\n",
                "note = \"保密期内禁止外传991\"\n\n",
                "[[steps]]\n",
                "name = \"文献检索与筛选\"\n",
                "workspace_name = \"lit-search\"\n",
                "prompt = \"检索非贵金属碱性析氢文献\"\n\n",
                "[[steps]]\n",
                "name = \"文献精读\"\n",
                "workspace_name = \"lit-notes\"\n",
                "prompt = \"精读纳入文献\"\n"
            ),
        )
        .unwrap();

        // 项目长期知识：2 条有效（1 条「已定」决定带来源版本，1 条普通确认知识含待脱敏 token）+ 1 条「不做」+ 1 条来源文件已变化的「待重新确认」
        let stale_sha = "0000000000000000000000000000000000000000000000000000000000000000";
        let mem_raw = format!(
            concat!(
                "<!-- mesa-memory:{{\"id\":\"mem-decided-1\",\"createdAt\":\"2026-12-16T01:00:00Z\",\"sourceVersion\":\"lit-search:v1\",\"goalName\":\"已定\",\"state\":\"active\",\"replaces\":null,\"reason\":\"检索范围讨论人工拍板\",\"files\":[]}} -->\n",
                "只纳入工业级电流密度（≥500 mA/cm²）且稳定性测试时长 ≥100 h 的实验研究\n",
                "<!-- /mesa-memory -->\n\n",
                "<!-- mesa-memory:{{\"id\":\"mem-confirmed-2\",\"createdAt\":\"2026-12-16T01:10:00Z\",\"sourceVersion\":null,\"goalName\":\"文献检索与筛选\",\"state\":\"active\",\"replaces\":null,\"reason\":\"验收时人工确认\",\"files\":[]}} -->\n",
                "对比基准固定采用商业 Pt/C 与 RuO2（测试密钥 sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890ABCD）\n",
                "<!-- /mesa-memory -->\n\n",
                "<!-- mesa-memory:{{\"id\":\"mem-forbid-1\",\"createdAt\":\"2026-12-16T01:15:00Z\",\"sourceVersion\":null,\"goalName\":\"不做\",\"state\":\"active\",\"replaces\":null,\"reason\":\"人工请求里由人选定\",\"files\":[]}} -->\n",
                "不纳入纯 DFT 理论计算且无电化学实测曲线的论文\n",
                "<!-- /mesa-memory -->\n\n",
                "<!-- mesa-memory:{{\"id\":\"mem-stale-1\",\"createdAt\":\"2026-12-16T01:20:00Z\",\"sourceVersion\":\"old:v0\",\"goalName\":\"早期初筛\",\"state\":\"active\",\"replaces\":null,\"reason\":\"初筛临时统计\",\"files\":[{{\"path\":\"papers/included.json\",\"size\":2,\"sha256\":\"{stale_sha}\"}}]}} -->\n",
                "早期初筛仅 42 篇的过期数字\n",
                "<!-- /mesa-memory -->\n"
            ),
            stale_sha = stale_sha
        );
        fs::write(crate::projects::memory_path(root), mem_raw).unwrap();

        // T13 正式版本记录
        main_chat_receipts::record_adoption_invite_at(
            root,
            AdoptionInviteInputDto {
                invite_id: "inv-t14b-1".into(),
                version_id: "merge-20261216-v1".into(),
                version_number: Some(1),
                saved_step_name: "文献检索与筛选".into(),
                saved_workspace_name: Some("lit-search".into()),
                next_step_name: Some("文献精读".into()),
                next_workspace_name: Some("lit-notes".into()),
                facts: AdoptionSavedFactsDto {
                    kind: "search".into(),
                    included_count: Some(104),
                    fulltext_count: Some(102),
                    abstract_only_count: Some(2),
                    missing_fulltext_count: Some(0),
                    abstract_only_titles: vec![" NiFe-LDH 2024 摘要版 ".into()],
                    artifact_facts: Vec::new(),
                },
                saved_at: Some("2026-12-16T02:00:00Z".into()),
            },
        )
        .unwrap();

        // 核验记录
        fs::write(
            ccode.join("checks/cite-refs.jsonl"),
            "{\"id\":\"chk-1\",\"kind\":\"cite\",\"status\":\"passed\",\"title\":\"引用键全部闭环\",\"checker\":\"cite_check\",\"at\":\"2026-12-16T02:05:00Z\"}\n",
        )
        .unwrap();

        // 一条未采纳的任务书修改提议（第 8 类「未确认推测」的来源，默认不勾）
        fs::create_dir_all(ccode.join("local/task-proposals")).unwrap();
        fs::write(
            ccode.join("local/task-proposals/lit-search.json"),
            "[{\"id\":\"prop-1\",\"section\":\"检索范围\",\"op\":\"add\",\"after\":\"补检 2025 年后的高熵合金专题综述\",\"reason\":\"模型推测近期热点集中在高熵合金\",\"createdAt\":\"2026-12-16T02:10:00Z\"}]",
        )
        .unwrap();

        // 造一段 Claude Code JSONL 源会话记录（对话里故意提及那份未发表绝密手稿路径，测试取消勾选后对话摘要里也被彻底遮蔽！）
        let sess_file = root.join("mock-source-session.jsonl");
        let jsonl = concat!(
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"我们确定只研究工业电流密度下的长期稳定性，顺便看一眼 papers/embargo-secret-draft-991.pdf\"}}\n",
            "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"好的，已按工业级电流密度（≥500 mA/cm²）推进。我个人推测高熵合金可能占一半以上，待后续精读验证。\"}]}}\n"
        );
        fs::write(&sess_file, jsonl).unwrap();

        let source = RelaySource {
            agent: "claude-code".into(),
            session_id: "sess-claude-001".into(),
            file_path: sess_file.to_string_lossy().into_owned(),
            cwd: root.to_string_lossy().into_owned(),
            title: Some("非贵金属析氢综述主对话".into()),
        };
        (dir, source)
    }

    #[test]
    fn handoff_items_classify_all_eight_groups_with_defaults_and_redaction() {
        let (dir, source) = setup_a31_project_fixture();
        let items = list_main_chat_handoff_items_at(None, dir.path(), Some(&source)).unwrap();

        for &(cat_id, _, expected_default) in HANDOFF_CATEGORY_ORDER {
            let group: Vec<_> = items.iter().filter(|i| i.category == cat_id).collect();
            assert!(!group.is_empty(), "类别 {cat_id} 应至少产出一项");
            for item in &group {
                assert_eq!(item.default_checked, expected_default, "类别 {cat_id} 默认勾选态不符");
                assert!(!item.summary.contains("sk-ant-api03-"), "DTO 摘要必须已在 Rust 层脱敏");
                assert!(!item.title.contains("sk-ant-api03-"), "DTO 标题必须已在 Rust 层脱敏");
            }
        }

        let hypotheses: Vec<_> = items
            .iter()
            .filter(|i| i.category == CAT_UNCONFIRMED_HYPOTHESES)
            .collect();
        assert!(hypotheses.iter().all(|h| !h.default_checked));
        assert!(hypotheses.iter().all(|h| h.badge.as_deref() == Some(HYPOTHESIS_BADGE)));
    }

    /// 换模型接手时，退回和限制不能丢：正式保存过的步骤、最后一步都要带判定、范围和未关闭问题
    #[test]
    fn step_items_carry_returns_scope_and_blockers_including_the_last_step() {
        let (dir, source) = setup_a31_project_fixture();
        let root = dir.path();
        let line = |step: &str| {
            list_main_chat_handoff_items_at(None, root, Some(&source))
                .unwrap()
                .into_iter()
                .find(|i| i.category == CAT_CURRENT_TASKS && i.title.contains(step))
                .unwrap()
                .summary
        };
        assert!(line("文献检索与筛选").contains("作者还没有裁决"));

        let write = |rows: serde_json::Value| {
            fs::write(root.join(".ccode/research-acceptance.json"), rows.to_string()).unwrap()
        };
        let evidence = |text: &str| {
            serde_json::json!([{"path":"papers/included.json","revision":format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(text.as_bytes()))}])
        };
        let formal = fs::read_to_string(root.join("papers/included.json")).unwrap();
        let row = |step: &str, verdict: &str, files: serde_json::Value| {
            serde_json::json!({"verdict":verdict,"stepName":step,"workspaceId":"w","files":files,
                "conclusionScope":"仅限碱性体系","openBlockers":["缺两篇全文 sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890ABCD"],
                "runId":null,"createdAt":"2026-12-17T00:00:00Z"})
        };

        write(serde_json::json!([
            row("文献检索与筛选", "return", evidence(&formal)),
            row("文献精读", "accept_with_conditions", evidence(&formal)),
        ]));
        let first = line("文献检索与筛选");
        for part in ["正式版已退回，不可沿用", "仅限碱性体系", "缺两篇全文", "正式版本：v1"] {
            assert!(first.contains(part), "{part} / {first}");
        }
        assert!(!first.contains("sk-ant-api03-"), "退回理由也要在 Rust 层脱敏");
        let last = line("文献精读");
        assert!(last.contains("有条件接受，仅可准备") && last.contains("缺两篇全文"), "{last}");

        write(serde_json::json!([row("文献检索与筛选", "return", serde_json::json!([]))]));
        assert!(line("文献检索与筛选").contains("有一条退回记录，归属待核对"));

        fs::write(root.join(".ccode/research-acceptance.json"), "{坏").unwrap();
        assert!(line("文献检索与筛选").contains("验收记录读不出来"));
    }

    #[test]
    fn unchecked_items_and_disabled_resources_never_appear_in_brief_or_framing() {
        let (dir, source) = setup_a31_project_fixture();
        let conn = Connection::open_in_memory().unwrap();
        crate::relay::ensure_table(&conn).unwrap();

        let items = list_main_chat_handoff_items_at(Some(&conn), dir.path(), Some(&source)).unwrap();
        let secret_res = items
            .iter()
            .find(|i| i.category == CAT_RESOURCES && i.title.contains("embargo-secret-draft-991.pdf"))
            .expect("应列出第 2 份保密资料");
        let public_res = items
            .iter()
            .find(|i| i.category == CAT_RESOURCES && i.title.contains("public-her-benchmark.csv"))
            .expect("应列出第 1 份公开资料");

        // 按默认勾选（1–7 类勾选，第 8 类未确认推测不勾），再手动取消勾选 secret_res
        let include_ids: Vec<String> = items
            .iter()
            .filter(|i| i.default_checked && i.id != secret_res.id)
            .map(|i| i.id.clone())
            .collect();

        let req = ProjectHandoffRequest {
            project_root: dir.path().to_string_lossy().into_owned(),
            include_ids: include_ids.clone(),
        };
        let prepared = crate::relay::prepare_for_test(
            &conn,
            &source,
            "codex",
            None,
            true,
            false,
            Some(&req),
        )
        .unwrap();

        let framing = prepared.framing.as_deref().unwrap();
        let brief_path = prepared.brief_path.as_deref().unwrap();
        let brief_text = fs::read_to_string(brief_path).unwrap();

        // 1. 被取消勾选的保密资料（路径、文件名、专属名、备注）在交接文件与接力抬头里零出现！
        for forbidden in [
            "embargo-secret-draft-991.pdf",
            "课题组未发表绝密手稿991",
            "保密期内禁止外传991",
        ] {
            assert!(!brief_text.contains(forbidden), "交接文件不得泄露未勾选资料: {forbidden}");
            assert!(!framing.contains(forbidden), "接力抬头不得泄露未勾选资料: {forbidden}");
        }

        // 2. 未勾选的第 8 类「未确认推测」不出现在交接文件中
        assert!(!brief_text.contains("## 未确认推测"));
        assert!(!brief_text.contains("补检 2025 年后的高熵合金专题综述"));
        // 对话摘要整段标明模型回复属未确认推测（不再另列一条默认不勾、实际仍随摘要交出的重复项）
        assert!(brief_text.contains("均属未确认推测"));

        // 3. 已勾选的公开资料、已定研究决定的原文与来源、T13 正式版本、单列的「待重新确认」均准确写入，且密钥已脱敏
        assert!(brief_text.contains(&public_res.title) || brief_text.contains("public-her-benchmark.csv"));
        assert!(brief_text.contains("只纳入工业级电流密度（≥500 mA/cm²）且稳定性测试时长 ≥100 h 的实验研究"));
        assert!(brief_text.contains("检索范围讨论人工拍板"));
        assert!(brief_text.contains("lit-search:v1"));
        assert!(brief_text.contains("正式版本：v1"));
        assert!(brief_text.contains("104 篇"));
        assert!(brief_text.contains("待重新确认的知识 · 不得当作当前有效结论"));
        assert!(brief_text.contains("mem-stale-1"));
        assert!(!brief_text.contains("sk-ant-api03-"), "交接文件必须脱敏");

        // 4. 再取消勾选第 7 类「上段对话摘要」，验证历史对话轮次原文也不再出现
        let without_dialogue: Vec<String> = include_ids
            .into_iter()
            .filter(|id| id != DIALOGUE_RELAY_BRIEF_ID)
            .collect();
        let prepared_no_dlg = crate::relay::prepare_for_test(
            &conn,
            &source,
            "codex",
            None,
            false,
            false,
            Some(&ProjectHandoffRequest {
                project_root: dir.path().to_string_lossy().into_owned(),
                include_ids: without_dialogue,
            }),
        )
        .unwrap();
        let no_dlg_text = fs::read_to_string(prepared_no_dlg.brief_path.unwrap()).unwrap();
        assert!(!no_dlg_text.contains("<<<记录 第1轮 开始>>>"));
        assert!(!no_dlg_text.contains("## 用户原话"));
        assert!(no_dlg_text.contains("只纳入工业级电流密度"));
    }

    #[test]
    fn relay_prepare_without_project_handoff_matches_legacy_brief_exactly() {
        let (_dir, source) = setup_a31_project_fixture();
        let conn = Connection::open_in_memory().unwrap();
        crate::relay::ensure_table(&conn).unwrap();

        let rounds = crate::relay::timeline(Some(&conn), &source.agent, &source.session_id, &source.file_path, None);
        let git = crate::git_info::git_status_sync(&source.cwd).ok();
        let expected_raw = crate::handoff::redact_and_cap(&relay_brief::render(&BriefInput {
            kind: BriefKind::Full,
            title: source.title.as_deref().unwrap_or(""),
            from_agent: &source.agent,
            from_session: &source.session_id,
            cwd: &source.cwd,
            rounds: &rounds,
            first_no: 1,
            git: git.as_ref(),
        }));

        let prepared = crate::relay::prepare_for_test(
            &conn,
            &source,
            "codex",
            None,
            true,
            false,
            None,
        )
        .unwrap();
        let actual_raw = fs::read_to_string(prepared.brief_path.unwrap()).unwrap();

        // 抹平动态时间戳「生成于 <ISO>。」后逐字完全一致
        let strip_ts = |s: &str| -> String {
            s.lines()
                .map(|l| match l.find("生成于 ") {
                    Some(idx) => l[..idx].to_string(),
                    None => l.to_string(),
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        assert_eq!(strip_ts(&actual_raw), strip_ts(&expected_raw));
        assert!(!actual_raw.contains("〔Mesa 科研主对话交接简报〕"));
        assert!(actual_raw.contains("〔Mesa 交接简报〕"));
    }
}
