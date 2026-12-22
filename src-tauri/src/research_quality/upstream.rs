//! 上游步骤的验收状态：把作者裁决对到具体版本，分清「正式版被退回」与「新一轮候选被退回」。
//!
//! 交接摘要、任务书上游段落与开工弹层共用这一份判断；状态文案与前端 `src/research-acceptance.ts`
//! 镜像，由 `tests/fixtures/upstream-acceptance-labels.json` 两端共读校验。

use super::{load_acceptances, sha256_file, ResearchAcceptanceDto};
use crate::main_chat_receipts::AdoptionInviteDto;
use crate::projects::AcceptanceLogEntry;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;
use std::time::Duration;

const GIT_READ_TIMEOUT: Duration = Duration::from_secs(10);
const FILE_BYTES_CAP: u64 = 8 * 1024 * 1024;
const TOTAL_BYTES_CAP: u64 = 64 * 1024 * 1024;

/// 有作者裁决 / 只保存进项目还没裁决 / 只有一条对不上版本的退回记录
pub(crate) const SOURCE_VERDICT: &str = "verdict";
pub(crate) const SOURCE_SAVED_ONLY: &str = "saved_only";
pub(crate) const SOURCE_NONE: &str = "none";

/// 退回的是新一轮候选（已确认是另一版）/ 对不上是哪一版
pub(crate) const RETURN_OF_CANDIDATE: &str = "candidate";
pub(crate) const RETURN_UNKNOWN: &str = "unknown";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamPendingReturn {
    pub attribution: String,
    pub conclusion_scope: String,
    pub open_blockers: Vec<String>,
    pub created_at: String,
}

/// 主行字段始终描述正式版；不属于正式版的退回单独放在 `pending_return`。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamAcceptance {
    pub step_name: String,
    pub verdict: String,
    pub source: String,
    pub conclusion_scope: String,
    /// 作者限定的用途；空 = 没有限定
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub intended_use: String,
    pub open_blockers: Vec<String>,
    pub created_at: String,
    pub result_version: Option<String>,
    pub valid: bool,
    pub changed_files: Vec<String>,
    #[serde(default)]
    pub pending_return: Option<UpstreamPendingReturn>,
}

fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

enum Belongs {
    /// 证据就是正式版的内容；附带主仓里已经变化的文件
    Formal(Vec<String>),
    /// 确认是另一版
    Other,
    /// 对不上：没登记证据文件，或读不到正式版内容；附带与主仓不一致的文件
    Unknown(Vec<String>),
}

fn safe_relative(path: &str) -> Option<String> {
    let relative = path.replace('\\', "/");
    (!Path::new(&relative).is_absolute()
        && !relative.split('/').any(|p| matches!(p, "" | "." | "..")))
    .then_some(relative)
}

fn root_file_matches(root: &Path, path: &str, expected: &str, bytes: &mut u64) -> bool {
    safe_relative(path)
        .and_then(|relative| crate::paths::canonicalize_plain(&root.join(relative)).ok())
        .filter(|p| crate::paths::path_within_path(p, root))
        .filter(|p| {
            fs::metadata(p).is_ok_and(|m| {
                *bytes = bytes.saturating_add(m.len());
                m.len() <= FILE_BYTES_CAP && *bytes <= TOTAL_BYTES_CAP
            })
        })
        .and_then(|p| sha256_file(&p).ok())
        .is_some_and(|revision| revision == expected)
}

/// 正式版里这个文件是不是裁决登记的那一份。读不到正式版内容返回 None。
fn formal_file_matches(
    root: &Path,
    version_id: &str,
    fact: Option<&AcceptanceLogEntry>,
    path: &str,
    expected: &str,
) -> Option<bool> {
    let relative = safe_relative(path)?;
    if let Some(sha) = fact
        .into_iter()
        .flat_map(|f| &f.content_fingerprints)
        .find(|fp| fp.path.replace('\\', "/") == relative)
        .and_then(|fp| fp.sha256.as_deref())
        .filter(|s| !s.is_empty())
    {
        return Some(sha == expected);
    }
    if !(7..=64).contains(&version_id.len()) || !version_id.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let spec = format!("{version_id}:{relative}");
    let out = crate::git_exec::run_timed(root, ["show", spec.as_str()], GIT_READ_TIMEOUT).ok()?;
    if out.timed_out || out.truncated || !out.status.is_some_and(|s| s.success()) {
        return None;
    }
    // Git 里存的是 LF，工作树可能检出成 CRLF：两种换行都算同一份内容
    let lf: Vec<u8> = {
        let mut kept = Vec::with_capacity(out.stdout.len());
        for (i, b) in out.stdout.iter().enumerate() {
            if *b != b'\r' || out.stdout.get(i + 1) != Some(&b'\n') {
                kept.push(*b);
            }
        }
        kept
    };
    let mut crlf = Vec::with_capacity(lf.len() + lf.len() / 32);
    for b in &lf {
        if *b == b'\n' {
            crlf.push(b'\r');
        }
        crlf.push(*b);
    }
    Some(
        [out.stdout, lf, crlf]
            .iter()
            .any(|bytes| sha256_bytes(bytes) == expected),
    )
}

fn belongs_to(
    root: &Path,
    record: &ResearchAcceptanceDto,
    invite: Option<&AdoptionInviteDto>,
    fact: Option<&AcceptanceLogEntry>,
) -> Belongs {
    let mut bytes = 0u64;
    let changed: Vec<String> = record
        .files
        .iter()
        .filter(|f| !root_file_matches(root, &f.path, &f.revision, &mut bytes))
        .map(|f| f.path.clone())
        .collect();
    if record.files.is_empty() {
        return Belongs::Unknown(changed);
    }
    if changed.is_empty() {
        return Belongs::Formal(changed);
    }
    let Some(inv) = invite else {
        return Belongs::Unknown(changed);
    };
    let mut all_known = true;
    for file in record.files.iter().filter(|f| changed.contains(&f.path)) {
        match formal_file_matches(root, &inv.version_id, fact, &file.path, &file.revision) {
            Some(true) => {}
            Some(false) => return Belongs::Other,
            None => all_known = false,
        }
    }
    if all_known {
        Belongs::Formal(changed)
    } else {
        Belongs::Unknown(changed)
    }
}

fn recorded_before(record: &ResearchAcceptanceDto, saved_at: &str) -> bool {
    let parse = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok();
    matches!((parse(&record.created_at), parse(saved_at)), (Some(a), Some(b)) if a < b)
}

fn step_row(
    root: &Path,
    step: &crate::projects::StepDto,
    records: &[ResearchAcceptanceDto],
    logs: &[AcceptanceLogEntry],
) -> Result<Option<UpstreamAcceptance>, String> {
    let invite = crate::main_chat_receipts::latest_adoption_for_step_at(
        root,
        &step.name,
        &step.workspace_name,
    );
    let fact = invite.as_ref().and_then(|inv| {
        logs.iter().rev().find(|e| {
            e.kind == crate::review_contract::KIND_PIPELINE_MERGE && e.version_id == inv.version_id
        })
    });

    // 从新到旧找正式版的裁决；路上遇到的、不属于正式版的退回只留最新一条
    let mut formal: Option<(&ResearchAcceptanceDto, bool, Vec<String>)> = None;
    let mut pending: Option<UpstreamPendingReturn> = None;
    let mut newer_seen = false;
    for record in records.iter().rev().filter(|r| r.step_name == step.name) {
        if record.files.len() > 200 {
            return Err("上游验收文件超过核验预算".into());
        }
        let attribution = match belongs_to(root, record, invite.as_ref(), fact) {
            Belongs::Formal(changed) => {
                formal = Some((record, changed.is_empty(), changed));
                break;
            }
            Belongs::Unknown(changed) if record.verdict != "return" => {
                formal = Some((record, false, changed));
                break;
            }
            Belongs::Unknown(_) => RETURN_UNKNOWN,
            Belongs::Other
                if invite.as_ref().is_some_and(|inv| recorded_before(record, &inv.saved_at)) =>
            {
                continue;
            }
            Belongs::Other => RETURN_OF_CANDIDATE,
        };
        if !newer_seen && record.verdict == "return" {
            pending = Some(UpstreamPendingReturn {
                attribution: attribution.into(),
                conclusion_scope: record.conclusion_scope.clone(),
                open_blockers: record.open_blockers.clone(),
                created_at: record.created_at.clone(),
            });
        }
        newer_seen = true;
    }

    let formal_version = invite.as_ref().map(|inv| inv.formal_result_version());
    if let Some((record, valid, changed_files)) = formal {
        return Ok(Some(UpstreamAcceptance {
            step_name: step.name.clone(),
            verdict: record.verdict.clone(),
            source: SOURCE_VERDICT.into(),
            conclusion_scope: record.conclusion_scope.clone(),
            intended_use: record.intended_use.clone(),
            open_blockers: record.open_blockers.clone(),
            created_at: record.created_at.clone(),
            result_version: formal_version.or_else(|| record.result_version.clone()),
            valid,
            changed_files,
            pending_return: pending,
        }));
    }
    if let Some(inv) = invite {
        // 与人工验收同口径：找不到这次合入的台账、或台账里没有可核对的文件指纹，都算依据缺失
        let mut bytes = 0u64;
        let mut checked = 0usize;
        let mut changed_files = Vec::new();
        for fp in fact.into_iter().flat_map(|f| &f.content_fingerprints) {
            let Some(expected) = fp.sha256.as_deref().filter(|s| !s.is_empty()) else {
                continue;
            };
            checked += 1;
            if !root_file_matches(root, &fp.path, expected, &mut bytes) {
                changed_files.push(fp.path.clone());
            }
        }
        return Ok(Some(UpstreamAcceptance {
            step_name: step.name.clone(),
            verdict: "accept".into(),
            source: SOURCE_SAVED_ONLY.into(),
            conclusion_scope: inv.format_upstream_scope(),
            intended_use: String::new(),
            open_blockers: Vec::new(),
            created_at: inv.saved_at.clone(),
            result_version: formal_version,
            valid: checked > 0 && changed_files.is_empty(),
            changed_files,
            pending_return: pending,
        }));
    }
    Ok(pending.map(|p| UpstreamAcceptance {
        step_name: step.name.clone(),
        verdict: "return".into(),
        source: SOURCE_NONE.into(),
        conclusion_scope: p.conclusion_scope.clone(),
        intended_use: String::new(),
        open_blockers: p.open_blockers.clone(),
        created_at: p.created_at.clone(),
        result_version: None,
        valid: false,
        changed_files: Vec::new(),
        pending_return: Some(p),
    }))
}

/// 流程里每一步（含最后一步）的验收状态；没有裁决也没保存过的步骤不出行。
pub(crate) fn step_acceptances_at(root: &Path) -> Result<Vec<UpstreamAcceptance>, String> {
    let cfg = crate::projects::read_config_at(root).config;
    rows_for(root, &cfg.steps)
}

/// 某一步可以引用的上游：只含排在它前面的步骤。
pub(crate) fn upstream_acceptances_at(
    root: &Path,
    step_name: &str,
) -> Result<Vec<UpstreamAcceptance>, String> {
    let cfg = crate::projects::read_config_at(root).config;
    let index = cfg.steps.iter().position(|s| s.name == step_name).ok_or("步骤不存在")?;
    rows_for(root, &cfg.steps[..index])
}

fn rows_for(
    root: &Path,
    steps: &[crate::projects::StepDto],
) -> Result<Vec<UpstreamAcceptance>, String> {
    let records = load_acceptances(root)?;
    let logs = crate::projects::read_acceptance_log_at(root);
    let mut out = Vec::new();
    for step in steps {
        out.extend(step_row(root, step, &records, &logs)?);
    }
    Ok(out)
}

/// 正式版的状态，一句话。与前端 `upstreamAcceptanceState` 镜像。
pub(crate) fn upstream_state_label(row: &UpstreamAcceptance) -> &'static str {
    if row.source == SOURCE_NONE {
        return "有一条退回记录，归属待核对";
    }
    if row.source == SOURCE_SAVED_ONLY {
        return if row.valid {
            "已保存为正式版，作者还没有裁决"
        } else {
            "已保存为正式版，作者还没有裁决；依据缺失或已变化，必须复核"
        };
    }
    match row.verdict.as_str() {
        "accept" | "accept_with_conditions" if !row.valid => "依据缺失或已变化，必须复核",
        "accept" => "证据文件版本一致，认可范围",
        "accept_with_conditions" => "有条件接受，仅可准备",
        _ => "正式版已退回，不可沿用",
    }
}

/// 作者限定的用途，一句话；没有限定返回 None。与前端 `intendedUseLabel` 镜像。
pub(crate) fn intended_use_label(value: &str) -> Option<&'static str> {
    match value {
        "primary" => Some("可作主要依据"),
        "background" => Some("只作背景，不能作主要依据"),
        _ => None,
    }
}

/// 不属于正式版的那条退回。与前端 `upstreamPendingReturnNote` 镜像。
pub(crate) fn upstream_pending_label(row: &UpstreamAcceptance) -> Option<String> {
    let p = row.pending_return.as_ref().filter(|_| row.source != SOURCE_NONE)?;
    let mut detail = p.conclusion_scope.trim().to_string();
    if !p.open_blockers.is_empty() {
        detail.push_str(&format!("；未关闭：{}", p.open_blockers.join("；")));
    }
    Some(if p.attribution == RETURN_OF_CANDIDATE {
        format!(
            "新一轮候选已退回（{detail}），正式版仍为 {}",
            row.result_version.as_deref().unwrap_or("上次保存的版本")
        )
    } else {
        format!("有一条退回记录，归属待核对（{detail}）")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Proj(std::path::PathBuf);
    impl Drop for Proj {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sha(text: &str) -> String {
        sha256_bytes(text.as_bytes())
    }

    impl Proj {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("mesa-upstream-ver-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(root.join(".ccode")).unwrap();
            fs::write(
                root.join(".ccode/project.toml"),
                "[[steps]]\nname = \"分析\"\n[[steps]]\nname = \"初稿\"\n",
            )
            .unwrap();
            let p = Self(crate::paths::canonicalize_plain(&root).unwrap());
            p.write("report.md", "正式版\n");
            p
        }
        fn write(&self, rel: &str, text: &str) {
            fs::write(self.0.join(rel), text).unwrap();
        }
        fn verdicts(&self, rows: &[(&str, &str, Option<&str>)]) {
            let rows: Vec<_> = rows
                .iter()
                .map(|(verdict, at, evidence)| {
                    let files: Vec<_> = evidence
                        .iter()
                        .map(|t| json!({"path":"report.md","revision":sha(t)}))
                        .collect();
                    let blockers: Vec<&str> = if *verdict == "accept" { vec![] } else { vec!["缺复算"] };
                    json!({"verdict":verdict,"stepName":"分析","workspaceId":"w","files":files,
                        "conclusionScope":"仅样本内描述","openBlockers":blockers,"runId":null,"createdAt":at})
                })
                .collect();
            fs::write(super::super::acceptance_path(&self.0), serde_json::to_vec(&rows).unwrap()).unwrap();
        }
        /// 记一次正式保存；台账里登记正式版 report.md 的内容指纹
        fn save_formal(&self, version_id: &str, fingerprint: Option<&str>) {
            crate::main_chat_receipts::record_adoption_invite_at(
                &self.0,
                crate::main_chat_receipts::AdoptionInviteInputDto {
                    invite_id: "inv".into(),
                    version_id: version_id.into(),
                    version_number: Some(2),
                    saved_at: Some("2026-12-10T00:00:00Z".into()),
                    saved_step_name: "分析".into(),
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
            let fps: Vec<_> = fingerprint
                .iter()
                .map(|t| json!({"path":"report.md","size":1,"sha256":sha(t)}))
                .collect();
            let line = json!({"goalId":"g","goalName":"分析","runId":"r","paths":["report.md"],"note":"",
                "frozen":false,"decidedAt":"2026-12-10T00:00:00Z",
                "kind":crate::review_contract::KIND_PIPELINE_MERGE,"versionId":version_id,
                "contentFingerprints":fps});
            fs::write(self.0.join(".ccode/acceptance-log.jsonl"), format!("{line}\n")).unwrap();
        }
        fn row(&self) -> UpstreamAcceptance {
            step_acceptances_at(&self.0).unwrap().remove(0)
        }
    }

    #[test]
    fn return_is_attributed_to_the_version_its_evidence_belongs_to() {
        let p = Proj::new();
        p.save_formal("merge-1", Some("正式版\n"));

        // 证据就是主仓里的正式版 → 正式版被退回
        p.verdicts(&[("return", "2026-12-11T00:00:00Z", Some("正式版\n"))]);
        let row = p.row();
        assert_eq!((row.source.as_str(), row.verdict.as_str()), (SOURCE_VERDICT, "return"));
        assert_eq!(upstream_state_label(&row), "正式版已退回，不可沿用");
        assert_eq!(row.pending_return, None);

        // 证据是另一版 → 正式版的接受仍然有效，退回算在新一轮候选头上
        p.verdicts(&[
            ("accept", "2026-12-10T00:00:00Z", Some("正式版\n")),
            ("return", "2026-12-12T00:00:00Z", Some("新候选\n")),
        ]);
        let row = p.row();
        assert_eq!((row.verdict.as_str(), row.valid), ("accept", true));
        assert_eq!(row.pending_return.as_ref().unwrap().attribution, RETURN_OF_CANDIDATE);
        assert_eq!(
            upstream_pending_label(&row).unwrap(),
            "新一轮候选已退回（仅样本内描述；未关闭：缺复算），正式版仍为 v2 · merge-1"
        );

        // 没登记证据文件 → 不猜
        p.verdicts(&[("return", "2026-12-12T00:00:00Z", None)]);
        let row = p.row();
        assert_eq!(row.source, SOURCE_SAVED_ONLY);
        assert_eq!(row.pending_return.as_ref().unwrap().attribution, RETURN_UNKNOWN);

        // 保存正式版之前退回的旧候选已经翻篇
        p.verdicts(&[("return", "2026-12-09T00:00:00Z", Some("旧候选\n"))]);
        assert_eq!(p.row().pending_return, None);

        // 候选退回后又被接受（还没保存）：不再挂着那条退回
        p.verdicts(&[
            ("return", "2026-12-12T00:00:00Z", Some("新候选\n")),
            ("accept", "2026-12-13T00:00:00Z", Some("新候选二\n")),
        ]);
        assert_eq!(p.row().pending_return, None);
    }

    #[test]
    fn formal_return_survives_later_edits_of_the_project_root() {
        let p = Proj::new();
        p.save_formal("merge-1", Some("正式版\n"));
        p.verdicts(&[("return", "2026-12-11T00:00:00Z", Some("正式版\n"))]);
        p.write("report.md", "保存后又手改过\n");
        let row = p.row();
        assert_eq!(row.source, SOURCE_VERDICT);
        assert!(!row.valid);
        assert_eq!(upstream_state_label(&row), "正式版已退回，不可沿用");
    }

    #[test]
    fn saved_without_a_verdict_is_marked_by_source_not_by_a_new_verdict() {
        let p = Proj::new();
        p.save_formal("merge-1", Some("正式版\n"));
        let row = p.row();
        assert_eq!((row.source.as_str(), row.verdict.as_str(), row.valid), (SOURCE_SAVED_ONLY, "accept", true));
        assert_eq!(upstream_state_label(&row), "已保存为正式版，作者还没有裁决");
    }

    #[test]
    fn return_without_any_formal_version_is_left_for_the_author_to_check() {
        let p = Proj::new();
        p.verdicts(&[("return", "2026-12-12T00:00:00Z", Some("候选\n"))]);
        let row = p.row();
        assert_eq!((row.source.as_str(), row.valid), (SOURCE_NONE, false));
        assert_eq!(upstream_state_label(&row), "有一条退回记录，归属待核对");
    }

    #[test]
    fn last_step_is_covered_for_handoff_but_not_as_its_own_upstream() {
        let p = Proj::new();
        let row = json!([{"verdict":"return","stepName":"初稿","workspaceId":"w","files":[],
            "conclusionScope":"论证不足","openBlockers":[],"runId":null,"createdAt":"2026-12-12T00:00:00Z"}]);
        fs::write(super::super::acceptance_path(&p.0), row.to_string()).unwrap();
        assert_eq!(step_acceptances_at(&p.0).unwrap().len(), 1);
        assert!(upstream_acceptances_at(&p.0, "初稿").unwrap().is_empty());
    }

    #[test]
    fn tracked_files_are_compared_with_the_saved_commit_in_either_line_ending() {
        if crate::agents::resolve_binary("git").is_none() {
            return;
        }
        let p = Proj::new();
        let git = |args: &[&str]| {
            let mut all = vec!["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false"];
            all.extend(args);
            let out = crate::git_exec::run_output(&p.0, &all).unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-q"]);
        git(&["add", "report.md"]);
        git(&["commit", "-qm", "v1"]);
        let head = git(&["rev-parse", "HEAD"]);
        p.save_formal(&head, None);
        p.write("report.md", "主仓又改了\n");
        for (evidence, formal) in [("正式版\n", true), ("正式版\r\n", true), ("新候选\n", false)] {
            p.verdicts(&[("return", "2026-12-12T00:00:00Z", Some(evidence))]);
            assert_eq!(p.row().source == SOURCE_VERDICT, formal, "{evidence:?}");
            assert_eq!(p.row().pending_return.is_some(), !formal, "{evidence:?}");
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LabelCase {
        row: UpstreamAcceptance,
        state: String,
        pending: Option<String>,
        #[serde(default, rename = "use")]
        usage: Option<String>,
    }

    #[test]
    fn labels_match_the_frontend_fixture() {
        let raw = fs::read_to_string("../tests/fixtures/upstream-acceptance-labels.json").unwrap();
        let cases: Vec<LabelCase> = serde_json::from_str(&raw).unwrap();
        assert!(cases.len() >= 8);
        for c in cases {
            assert_eq!(upstream_state_label(&c.row), c.state);
            assert_eq!(upstream_pending_label(&c.row), c.pending);
            assert_eq!(intended_use_label(&c.row.intended_use), c.usage.as_deref());
        }
    }
}
