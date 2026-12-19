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
            (None, None) if end < lines.len() => (end, true),
            (None, None) if start > 0 => (start - 1, true),
            _ => return None,
        };
        Some((format!("{path}:{}", target + 1), changed))
    }
}

fn evidence_report(round: &ReviewRound) -> Option<&SubmissionReport> {
    let eligible = |seat| round.reports.get(&seat).filter(|report| report.readonly_verified && report.state == "completed");
    let argument = eligible(SubmissionSeat::Argument)?;
    let evidence = eligible(SubmissionSeat::Evidence)?;
    (!same_model(argument, evidence)).then_some(evidence)
}

fn author_verified(
    round: &ReviewRound,
    evidence: Option<&SubmissionReport>,
    target: Option<&(String, bool)>,
) -> bool {
    let (Some(evidence), Some((location, changed))) = (evidence, target) else { return false; };
    evidence.findings.iter().any(|finding| {
        finding.location.as_deref() == Some(location.as_str())
            && round.decisions.get(&finding.finding_id).is_some_and(|decision| {
                !decision.note.trim().is_empty()
                    && (matches!(decision.action, SubmissionAction::Retain)
                        || (*changed && matches!(decision.action, SubmissionAction::Accept)))
            })
    })
}

pub(super) fn carry_pending_edits(previous: &ReviewRound) -> Vec<PendingEdit> {
    let evidence = evidence_report(previous);
    let path = previous.manuscript_path.as_deref().unwrap_or_default();
    let mut outstanding: Vec<_> = previous.prior_edits.iter().filter(|edit| {
        !author_verified(previous, evidence, edit.locate(path, &previous.manuscript_line_digests).as_ref())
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
        if !author_verified(round, evidence, target.as_ref()) { unfinished += 1; }
        if let Some((location, _)) = target { locations.insert(location); }
    }
    (locations.into_iter().collect(), unfinished)
}
