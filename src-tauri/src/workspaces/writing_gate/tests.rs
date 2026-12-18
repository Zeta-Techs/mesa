use super::*;
use WritingSourceRoot::{Project, Worktree};

struct WritingFixture(PathBuf);

impl WritingFixture {
    fn new() -> (Self, WritingRoots) {
        let root = std::env::temp_dir().join(format!("mesa-writing-gate-{}", uuid::Uuid::new_v4()));
        let project = root.join("project");
        let worktree = root.join("worktree");
        fs::create_dir_all(project.join("notes")).unwrap();
        fs::create_dir_all(project.join("papers")).unwrap();
        fs::create_dir_all(worktree.join("manuscript")).unwrap();
        let fixture = Self(root);
        let roots = WritingRoots::new(&project, &worktree).unwrap();
        for (path, text) in [
            (DRAFT, "# Review\n\n## Anode {#sec-s1}\nFirst condition persists [@An2024].\n\n## Cathode {#sec-s2}\nSecond condition differs [@Cat2025].\n"),
            (PLAN, r#"[{"id":"S1","title":"负极","minWords":2},{"id":"S2","title":"正极","minWords":2}]"#),
            (OUTLINE, "# Outline\n## 负极\n- 拟引用（可写）：[@An2024]\n## 正极\n- 拟引用（可写）：[@Cat2025]\n"),
            (BIB, "@article{An2024,\n}\n@article{Cat2025,\n}\n"),
        ] {
            fs::write(roots.worktree.join(path), text).unwrap();
        }
        for (path, text) in [
            (
                NOTE_INDEX,
                r#"[{"id":"a","bibKey":"An2024","notePath":"notes/a.md","reviewStatus":"reviewed","fulltextStatus":"fulltext"},{"id":"b","bibKey":"Cat2025","notePath":"notes/b.md","reviewStatus":"reviewed","fulltextStatus":"fulltext"}]"#,
            ),
            (
                INCLUSION,
                r#"[{"id":"a","decision":"included","pdf":"papers/a.pdf"},{"id":"b","decision":"included","pdf":"papers/b.pdf"}]"#,
            ),
            ("notes/a.md", "a 原文"),
            ("notes/b.md", "b 原文"),
            ("papers/a.pdf", "%PDF-1.7 a 原文"),
            ("papers/b.pdf", "%PDF-1.7 b 原文"),
        ] {
            fs::write(roots.project.join(path), text).unwrap();
        }
        (fixture, roots)
    }
}

impl Drop for WritingFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn stamps(roots: &WritingRoots, files: &[(WritingSourceRoot, &str)]) -> Vec<WritingSourceStamp> {
    files
        .iter()
        .map(|&(root, path)| WritingSourceStamp {
            root,
            path: path.into(),
            revision: format!(
                "{:x}",
                Sha256::digest(fs::read(roots.root(root).join(path)).unwrap())
            ),
        })
        .collect()
}

fn feedback(
    roots: &WritingRoots,
    section: &str,
    note: &str,
    feedback: WritingDraftFeedback,
) -> WritingDraftGateAction {
    let file = note
        .strip_prefix("notes/")
        .unwrap()
        .strip_suffix(".md")
        .unwrap();
    let pdf = format!("papers/{file}.pdf");
    WritingDraftGateAction::Feedback {
        section_id: section.into(),
        fingerprint: section.into(),
        feedback,
        sources: stamps(
            roots,
            &[(Worktree, DRAFT), (Project, note), (Project, &pdf)],
        ),
    }
}

fn seal(roots: &WritingRoots) -> WritingDraftGateAction {
    WritingDraftGateAction::Seal {
        sections: ["S1", "S2"]
            .into_iter()
            .map(|id| WritingSectionVersion {
                section_id: id.into(),
                fingerprint: id.into(),
            })
            .collect(),
        sources: stamps(
            roots,
            &[
                (Worktree, DRAFT),
                (Worktree, PLAN),
                (Worktree, OUTLINE),
                (Worktree, BIB),
                (Project, INCLUSION),
                (Project, NOTE_INDEX),
                (Project, "notes/a.md"),
                (Project, "notes/b.md"),
                (Project, "papers/a.pdf"),
                (Project, "papers/b.pdf"),
            ],
        ),
    }
}

#[test]
fn writing_gate_reloads_approvals_and_only_stops_sections_with_stale_evidence() {
    use WritingDraftFeedback::{Expression, Style};
    let (fixture, roots) = WritingFixture::new();
    let mode = || WritingDraftGateAction::Mode {
        mode: WritingDraftMode::Batch,
    };
    let mut gate = WritingDraftGate::default();
    assert!(gate.apply(&roots, mode()).is_err());
    gate.apply(&roots, feedback(&roots, "S1", "notes/a.md", Style))
        .unwrap();
    gate.apply(&roots, mode()).unwrap();
    gate.apply(&roots, feedback(&roots, "S2", "notes/b.md", Expression))
        .unwrap();
    gate.apply(&roots, seal(&roots)).unwrap();
    let ledger = fixture.0.join("gate.json");
    crate::storage::atomic_write(&ledger, &serde_json::to_vec(&gate).unwrap(), true).unwrap();
    let mut state = read_gate(&ledger).unwrap();
    assert_eq!(state.mode, WritingDraftMode::Batch);
    assert_eq!(state.feedback["S1"].feedback, Style);
    assert_eq!(state.feedback["S2"].feedback, Expression);
    verify_final_sources(&roots, state.sealed_sources.as_deref().unwrap()).unwrap();

    fs::write(roots.project.join("notes/b.md"), "b 换版").unwrap();
    let err = verify_final_sources(&roots, state.sealed_sources.as_deref().unwrap()).unwrap_err();
    assert!(err.contains("notes/b.md"));
    assert!(state
        .apply(&roots, seal(&roots))
        .unwrap_err()
        .contains("S2"));
    state
        .apply(&roots, feedback(&roots, "S2", "notes/b.md", Expression))
        .unwrap();
    state.apply(&roots, seal(&roots)).unwrap();
    let mut missing_pdf = state.sealed_sources.unwrap();
    missing_pdf.retain(|source| source.path != "papers/b.pdf");
    assert!(verify_final_sources(&roots, &missing_pdf)
        .unwrap_err()
        .contains("@Cat2025"));
}

#[test]
fn writing_gate_rejects_stale_text_and_unapproved_sections() {
    use WritingDraftFeedback::{Evidence, Expression, Style};
    let (_fixture, roots) = WritingFixture::new();
    let draft = roots.worktree.join(DRAFT);
    let mut gate = WritingDraftGate::default();
    gate.apply(&roots, feedback(&roots, "S1", "notes/a.md", Style))
        .unwrap();
    gate.apply(&roots, feedback(&roots, "S2", "notes/b.md", Evidence))
        .unwrap();
    assert!(gate.apply(&roots, seal(&roots)).unwrap_err().contains("S2"));
    gate.apply(&roots, feedback(&roots, "S2", "notes/b.md", Expression))
        .unwrap();
    let old = fs::read_to_string(&draft).unwrap();
    fs::write(&draft, old.replace("differs", "persists")).unwrap();
    assert!(gate.apply(&roots, seal(&roots)).unwrap_err().contains("S2"));
    gate.apply(&roots, feedback(&roots, "S2", "notes/b.md", Expression))
        .unwrap();
    gate.apply(&roots, seal(&roots)).unwrap();

    fs::write(
        &draft,
        format!("{old}\n## Extra section\nUnsupported scope\n"),
    )
    .unwrap();
    assert!(gate
        .apply(&roots, seal(&roots))
        .unwrap_err()
        .contains("范围外"));
    fs::write(&draft, old.replace("[@An2024]", "[@Ghost2026]")).unwrap();
    assert!(gate
        .apply(&roots, seal(&roots))
        .unwrap_err()
        .contains("Ghost2026"));
    fs::write(&draft, old.replace("[@An2024]", "[@Cat2025]")).unwrap();
    assert!(gate
        .apply(&roots, seal(&roots))
        .unwrap_err()
        .contains("引用超出大纲范围"));
    fs::write(
        &draft,
        old.replace("First condition persists [@An2024].", "[待写] [@An2024]"),
    )
    .unwrap();
    assert!(gate
        .apply(&roots, seal(&roots))
        .unwrap_err()
        .contains("字数不足"));
}
