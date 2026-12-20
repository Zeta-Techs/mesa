//! 定稿阻塞意见的改写定位与跨版本复核。

use super::*;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct PendingEdit {
    finding_id: String,
    source_revision: String,
    path: String,
    anchor: Option<LineAnchor>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct LineAnchor {
    original: String,
    preceding: Option<String>,
    following: Option<String>,
}

pub(super) fn requires_edit(finding: &SubmissionFinding, decision: &SubmissionDecision) -> bool {
    matches!(finding.priority.as_deref(), Some("P0" | "P1"))
        && matches!(decision.action, SubmissionAction::Modify)
}

fn original_edit(round: &ReviewRound, report: &SubmissionReport, finding: &SubmissionFinding) -> PendingEdit {
    let (path, line) = finding.location.as_deref()
        .and_then(|location| location.rsplit_once(':'))
        .unwrap_or_default();
    let lines = &round.manuscript_line_digests;
    let anchor = line.trim_start_matches(['L', 'l']).parse::<usize>().ok()
        .and_then(|line| line.checked_sub(1))
        .filter(|&index| lines.get(index).is_some_and(|digest| !digest.is_empty()))
        .map(|index| LineAnchor {
            original: lines[index].clone(),
            preceding: lines[..index].iter().rev().find(|digest| !digest.is_empty()).cloned(),
            following: lines[index + 1..].iter().find(|digest| !digest.is_empty()).cloned(),
        });
    PendingEdit { finding_id: finding.finding_id.clone(), source_revision: report.revision.clone(), path: path.into(), anchor }
}

fn use_unique_line(lines: &[String], digest: &str) -> Option<usize> {
    let mut matches = lines.iter().enumerate().filter(|(_, line)| *line == digest);
    let (index, _) = matches.next()?;
    matches.next().is_none().then_some(index)
}

impl PendingEdit {
    fn locate(&self, path: &str, lines: &[String]) -> Option<(String, bool)> {
        if self.path != path && !(self.path == DRAFT && path == FINAL) { return None; }
        let anchor = self.anchor.as_ref()?;
        let bracketed = (|| -> Option<(String, bool)> {
            let start = match anchor.preceding.as_deref() {
                Some(digest) => use_unique_line(lines, digest)? + 1,
                None => 0,
            };
            let end = match anchor.following.as_deref() {
                Some(digest) => use_unique_line(lines, digest)?,
                None => lines.len(),
            };
            let range = lines.get(start..end)?;
            let mut content = range.iter().enumerate().filter(|(_, digest)| !digest.is_empty());
            let (target, changed) = match (content.next(), content.next()) {
                (Some((offset, digest)), None) => (start + offset, *digest != anchor.original),
                // 作者把原句拆写成多行时定位至首行；仅当原句确实不再原样保留时才标为已改写，且仍须新版独立证据席复核
                (Some((offset, _)), Some(_)) => (
                    start + offset,
                    !range.iter().any(|digest| *digest == anchor.original),
                ),
                (None, None) if end < lines.len() => (end, true),
                (None, None) if start > 0 => (start - 1, true),
                _ => return None,
            };
            Some((format!("{path}:{}", target + 1), changed))
        })();
        if bracketed.is_some() {
            return bracketed;
        }
        // 邻行变动但原句本身未改：精确找回原句并标为未改写（继续阻断，绝不放行未落实改写）
        if let Some(index) = use_unique_line(lines, &anchor.original) {
            return Some((format!("{path}:{}", index + 1), false));
        }
        None
    }

    fn original_still_present(&self, lines: &[String]) -> bool {
        self.anchor
            .as_ref()
            .is_some_and(|a| lines.iter().any(|l| l == &a.original))
    }
}

fn evidence_report(round: &ReviewRound) -> Option<&SubmissionReport> {
    let eligible = |seat| round.reports.get(&seat).filter(|report| report.readonly_verified && report.state == "completed");
    let argument = eligible(SubmissionSeat::Argument)?;
    let evidence = eligible(SubmissionSeat::Evidence)?;
    (!same_model(argument, evidence)).then_some(evidence)
}

fn decision_clears_finding(decision: &SubmissionDecision, allow_accept: bool) -> bool {
    (matches!(decision.action, SubmissionAction::Retain) && !decision.note.trim().is_empty())
        || (allow_accept && matches!(decision.action, SubmissionAction::Accept))
}

fn author_verified(
    round: &ReviewRound,
    evidence: Option<&SubmissionReport>,
    edit: &PendingEdit,
    lines: &[String],
    target: Option<&(String, bool)>,
) -> bool {
    let Some(evidence) = evidence else { return false; };
    if let Some((location, changed)) = target {
        return evidence.findings.iter().any(|finding| {
            finding.location.as_deref() == Some(location.as_str())
                && round
                    .decisions
                    .get(&finding.finding_id)
                    .is_some_and(|decision| decision_clears_finding(decision, *changed))
        });
    }
    // 原句已从新版完全重构移除且邻行无法唯一夹逼：仅当新版独立证据席已完成且新版全部 P0/P1 均已获作者裁决时放行，避免永久锁死所有后续版本
    if edit.original_still_present(lines) {
        return false;
    }
    evidence
        .findings
        .iter()
        .filter(|f| matches!(f.priority.as_deref(), Some("P0" | "P1")))
        .all(|f| {
            round
                .decisions
                .get(&f.finding_id)
                .is_some_and(|d| decision_clears_finding(d, true))
        })
}

pub(super) fn carry_pending_edits(previous: &ReviewRound) -> Vec<PendingEdit> {
    let evidence = evidence_report(previous);
    let path = previous.manuscript_path.as_deref().unwrap_or_default();
    let mut outstanding: Vec<_> = previous.prior_edits.iter().filter(|edit| {
        let target = edit.locate(path, &previous.manuscript_line_digests);
        !author_verified(previous, evidence, edit, &previous.manuscript_line_digests, target.as_ref())
    }).cloned().collect();
    for report in previous.reports.values().filter(|report| report.readonly_verified && report.state == "completed") {
        outstanding.extend(report.findings.iter().filter(|finding| {
            previous.decisions.get(&finding.finding_id).is_some_and(|decision| requires_edit(finding, decision))
        }).map(|finding| original_edit(previous, report, finding)));
    }
    outstanding
}

pub(super) fn check_prior_edits(round: &ReviewRound, snapshot: &SubmissionSnapshot) -> (Vec<String>, usize) {
    if round.prior_edits.is_empty() { return (Vec::new(), 0); }
    let lines = manuscript_line_digests(&snapshot.manuscript);
    let evidence = evidence_report(round);
    let mut locations = BTreeSet::new();
    let mut unfinished = 0;
    for edit in &round.prior_edits {
        let target = edit.locate(snapshot.manuscript_path, &lines);
        if !author_verified(round, evidence, edit, &lines, target.as_ref()) { unfinished += 1; }
        if let Some((location, _)) = target { locations.insert(location); }
    }
    (locations.into_iter().collect(), unfinished)
}
