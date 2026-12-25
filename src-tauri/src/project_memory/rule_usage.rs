//! 保存成果时记下当时生效的项目规则；规则后来改了或撤回，能查出哪些成果还是按旧规则保存的。
//! 旧的保存记录没有这份名单，一律算「没有记录」，不倒推。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::Path;

use super::lifecycle::extract_topic_key;
use super::MemoryDocument;
use crate::projects::AcceptanceLogEntry;

const TEXT_CAP: usize = 200;
const LIST_CAP: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcceptedRule {
    /// 项目长期知识的条目 id，或 `setting:<指纹>`（项目规则没有条目 id，用原文指纹认）
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleChangeDto {
    pub before: String,
    /// 现在的说法；空 = 已撤回或删掉
    pub now: Option<String>,
}

/// 最近一次保存时用的还是旧规则的成果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutdatedSaveDto {
    pub paths: Vec<String>,
    pub decided_at: String,
    pub version_id: String,
    pub changes: Vec<RuleChangeDto>,
}

fn clip(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let flat = crate::sessions::redact_sensitive_text(&flat);
    let mut out: String = flat.chars().take(TEXT_CAP).collect();
    if flat.chars().count() > TEXT_CAP {
        out.push('…');
    }
    out
}

fn setting_id(line: &str) -> String {
    format!("setting:{}", &format!("{:x}", Sha256::digest(line.trim().as_bytes()))[..16])
}

/// 还没填的设定（「综述角度：（领域全景 / 聚焦某个子问题）」）不是规则：记进去的话，事后补填会被当成改了规则
fn settings_at(root: &Path) -> Vec<String> {
    let settings = crate::projects::read_config_at(root).config.settings;
    settings
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !crate::projects::setting_is_placeholder(s))
        .collect()
}

/// 现在生效的规则。记忆文件读不出来时返回 None，不写成「没有规则」
fn active_rules(root: &Path) -> Option<Vec<AcceptedRule>> {
    let doc = super::parse(&super::read_raw(root).ok()?).ok()?;
    let mut out: Vec<AcceptedRule> = settings_at(root)
        .iter()
        .map(|line| AcceptedRule { id: setting_id(line), text: clip(line) })
        .collect();
    let active = doc.entries.iter().filter(|e| e.meta.state == "active");
    out.extend(active.map(|e| AcceptedRule { id: e.meta.id.clone(), text: clip(&e.text) }));
    Some(out)
}

/// 写验收账本前补上当时的规则；已经带着的（迁移过来的记录）不动
pub(crate) fn stamped(root: &Path, entry: &AcceptanceLogEntry) -> AcceptanceLogEntry {
    let mut out = entry.clone();
    if out.rules.is_none() {
        out.rules = active_rules(root);
    }
    out
}

/// 沿「被谁替换」找到现在有效的说法
fn current_text(doc: &MemoryDocument, id: &str) -> Option<String> {
    let mut cur = id.to_string();
    for _ in 0..=doc.entries.len() {
        let next = doc.entries.iter().find(|e| e.meta.replaces.as_deref() == Some(cur.as_str()))?;
        if next.meta.state == "active" {
            return Some(clip(&next.text));
        }
        cur = next.meta.id.clone();
    }
    None
}

fn change_of(doc: &MemoryDocument, settings: &[String], rule: &AcceptedRule) -> Option<RuleChangeDto> {
    let now = if rule.id.starts_with("setting:") {
        // 早先的记录里存过没填的设定
        if crate::projects::setting_is_placeholder(&rule.text) {
            return None;
        }
        if settings.iter().any(|s| setting_id(s) == rule.id) {
            return None;
        }
        let key = extract_topic_key(&rule.text);
        settings
            .iter()
            .find(|s| key.is_some() && extract_topic_key(s) == key)
            .map(|s| clip(s))
    } else {
        if doc.entries.iter().any(|e| e.meta.id == rule.id && e.meta.state == "active") {
            return None;
        }
        current_text(doc, &rule.id)
    };
    Some(RuleChangeDto { before: rule.text.clone(), now })
}

#[derive(Default)]
pub(crate) struct RuleUsage {
    pub outdated: Vec<OutdatedSaveDto>,
    pub truncated: bool,
    /// 最近一次保存没有记规则的成果数
    pub unrecorded: usize,
}

/// 每份成果只看最近一次保存；文件已经不在的不列
pub(crate) fn scan(root: &Path, doc: &MemoryDocument) -> RuleUsage {
    let settings = settings_at(root);
    let mut seen = HashSet::new();
    let mut out = RuleUsage::default();
    for entry in crate::projects::read_acceptance_log_at(root).iter().rev() {
        let paths: Vec<String> = entry
            .paths
            .iter()
            .chain(entry.content_fingerprints.iter().map(|f| &f.path))
            .map(|p| p.replace('\\', "/"))
            .filter(|p| seen.insert(p.clone()) && root.join(p).is_file())
            .collect();
        if paths.is_empty() {
            continue;
        }
        let Some(rules) = &entry.rules else {
            out.unrecorded += paths.len();
            continue;
        };
        let changes: Vec<_> = rules.iter().filter_map(|r| change_of(doc, &settings, r)).collect();
        if changes.is_empty() {
            continue;
        }
        if out.outdated.len() == LIST_CAP {
            out.truncated = true;
            continue;
        }
        out.outdated.push(OutdatedSaveDto {
            paths,
            decided_at: entry.decided_at.clone(),
            version_id: entry.version_id.clone(),
            changes,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Proj(std::path::PathBuf);
    impl Drop for Proj {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    impl Proj {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("mesa-rule-usage-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(dir.join(".ccode")).unwrap();
            let p = Self(crate::paths::canonicalize_plain(&dir).unwrap());
            p.settings(&["引用格式：APA"]);
            p
        }
        fn settings(&self, lines: &[&str]) {
            let text = format!("id = \"proj-rule\"\nsettings = {lines:?}\nrules_owned = true\n");
            fs::write(crate::projects::config_path(&self.0), text).unwrap();
        }
        fn save(&self, run: &str, path: &str) {
            fs::write(self.0.join(path), run).unwrap();
            let entry = AcceptanceLogEntry {
                run_id: run.into(),
                paths: vec![path.into()],
                decided_at: format!("2026-12-2{run}T00:00:00Z"),
                ..Default::default()
            };
            crate::projects::append_acceptance_log_at(&self.0, &entry).unwrap();
        }
        fn doc(&self) -> MemoryDocument {
            super::super::read_at(&self.0).unwrap()
        }
    }

    #[test]
    fn a_changed_rule_points_at_saves_made_under_the_old_one() {
        let p = Proj::new();
        super::super::append_confirmed(&p.0, "已定", "电势统一换算到 RHE", None).unwrap();
        p.save("1", "outline.md");
        assert!(p.doc().outdated_saves.is_empty(), "规则没变不提示");

        let doc = p.doc();
        let id = doc.entries[0].meta.id.clone();
        super::super::update_at(&p.0, &doc.revision, Some(&id), "replace", "电势统一换算到 SHE", "导师要求").unwrap();
        p.settings(&["引用格式：GB/T 7714"]);
        let doc = p.doc();
        assert_eq!(doc.outdated_saves.len(), 1);
        let changes: Vec<_> = doc.outdated_saves[0]
            .changes
            .iter()
            .map(|c| (c.before.as_str(), c.now.as_deref()))
            .collect();
        assert_eq!(
            changes,
            [
                ("引用格式：APA", Some("引用格式：GB/T 7714")),
                ("电势统一换算到 RHE", Some("电势统一换算到 SHE")),
            ]
        );

        p.save("2", "outline.md");
        assert!(p.doc().outdated_saves.is_empty(), "按新规则重新保存后不再提示");

        let doc = p.doc();
        let id = doc.entries.iter().find(|e| e.meta.state == "active").unwrap().meta.id.clone();
        super::super::update_at(&p.0, &doc.revision, Some(&id), "revoke", "", "不再需要").unwrap();
        let doc = p.doc();
        assert_eq!(doc.outdated_saves[0].changes.len(), 1);
        assert_eq!(doc.outdated_saves[0].changes[0].now, None);
    }

    #[test]
    fn filling_in_a_blank_setting_is_not_a_rule_change() {
        let p = Proj::new();
        p.settings(&["引用格式：APA", "综述角度：（领域全景 / 聚焦某个子问题）"]);
        p.save("1", "outline.md");
        let log = fs::read_to_string(crate::projects::acceptance_log_path(&p.0)).unwrap();
        assert!(log.contains("引用格式：APA") && !log.contains("综述角度"), "没填的设定不记");
        // 早先的记录里已经存进去的，也不拿来提示
        let with_blank = log.replace("引用格式：APA", "综述角度：（领域全景 / 聚焦某个子问题）");
        fs::write(crate::projects::acceptance_log_path(&p.0), with_blank).unwrap();
        p.settings(&["引用格式：APA", "综述角度：领域全景"]);
        assert!(p.doc().outdated_saves.is_empty());
    }

    #[test]
    fn saves_from_before_this_record_existed_count_as_unrecorded() {
        let p = Proj::new();
        fs::write(p.0.join("outline.md"), "x").unwrap();
        let old = r#"{"goalId":"","goalName":"","runId":"r","paths":["outline.md"],"note":"","frozen":false,"decidedAt":"2026-01-01T00:00:00Z"}"#;
        fs::write(crate::projects::acceptance_log_path(&p.0), format!("{old}\n")).unwrap();
        p.settings(&["引用格式：GB/T 7714"]);
        let doc = p.doc();
        assert!(doc.outdated_saves.is_empty());
        assert_eq!(doc.unrecorded_saves, 1);
    }
}
