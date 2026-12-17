use super::*;
use std::path::PathBuf;

struct TempProjectFixture {
    base_dir: PathBuf,
    root: PathBuf,
}

impl TempProjectFixture {
    fn new(tag: &str) -> Self {
        let base_dir =
            std::env::temp_dir().join(format!("mesa-t08b-{tag}-{}", uuid::Uuid::new_v4()));
        let root = base_dir.join("proj");
        fs::create_dir_all(root.join(".ccode")).unwrap();
        fs::write(
            root.join(".ccode/project.toml"),
            "work_mode = \"research\"\n\n[[steps]]\nname = \"文献检索与筛选\"\nworkspace_name = \"lit-search\"\n\n[[steps]]\nname = \"综述大纲\"\nworkspace_name = \"outline\"\n",
        )
        .unwrap();
        Self { base_dir, root }
    }

    fn write_file(&self, rel: &str, content: &str) -> PathBuf {
        let path = self.root.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&path, content).unwrap();
        path
    }
}

impl Drop for TempProjectFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base_dir);
    }
}

#[test]
fn write_task_draft_at_writes_atomically_and_reads_back() {
    let fx = TempProjectFixture::new("atomic");
    let empty = read_task_draft_at(&fx.root, "文献检索与筛选").unwrap();
    assert_eq!(empty.rel_path, ".ccode/drafts/lit-search.md");
    assert_eq!(empty.text, None);
    assert_eq!(empty.revision, None);

    let saved = write_task_draft_at(
        &fx.root,
        "文献检索与筛选",
        "# 任务书草稿：文献检索与筛选\n",
        None,
    )
    .unwrap();
    let path = fx.root.join(&saved.rel_path);
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        "# 任务书草稿：文献检索与筛选\n"
    );
    assert!(saved.revision.is_some());

    let loaded = read_task_draft_at(&fx.root, "文献检索与筛选").unwrap();
    assert_eq!(loaded.text.as_deref(), Some("# 任务书草稿：文献检索与筛选\n"));
    assert_eq!(loaded.revision, saved.revision);
}

#[test]
fn write_task_draft_rejects_stale_revision_and_keeps_disk() {
    let fx = TempProjectFixture::new("cas");
    let first = write_task_draft_at(&fx.root, "文献检索与筛选", "v1\n", None).unwrap();
    let err = write_task_draft_at(&fx.root, "文献检索与筛选", "v2\n", Some("deadbeef")).unwrap_err();
    assert!(err.contains("未覆盖"), "{err}");
    assert_eq!(
        fs::read_to_string(fx.root.join(&first.rel_path)).unwrap(),
        "v1\n"
    );
    let second = write_task_draft_at(
        &fx.root,
        "文献检索与筛选",
        "v2\n",
        first.revision.as_deref(),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(fx.root.join(&second.rel_path)).unwrap(),
        "v2\n"
    );
}

#[test]
fn adopt_proposal_zero_write_when_before_mismatches_and_preserves_proposal_file() {
    let fx = TempProjectFixture::new("before-mismatch");
    let initial = "# 文献检索与筛选\n\n## 已定方向\n- 年份范围：2020–2026\n\n## 预期产物\n- papers/included.json\n";
    let seeded = write_task_draft_with_source_at(
        &fx.root,
        "文献检索与筛选",
        initial,
        None,
        Some("seed"),
    )
    .unwrap();

    let proposals_raw = serde_json::to_string_pretty(&serde_json::json!([
        {
            "id": "p-mismatch",
            "section": "已定方向",
            "op": "replace",
            "before": "- 年份范围：2015–2025（磁盘并不存在这行）",
            "after": "- 年份范围：2018–2026",
            "reason": "补充早期工业电解槽基准文献",
            "createdAt": "2026-12-16T02:00:00Z"
        }
    ]))
    .unwrap();
    let prop_path = fx.write_file(".ccode/local/task-proposals/lit-search.json", &proposals_raw);
    let prop_bytes_before = fs::read(&prop_path).unwrap();
    let draft_path = fx.root.join(".ccode/drafts/lit-search.md");
    let draft_bytes_before = fs::read(&draft_path).unwrap();
    let hist_before = task_draft_history_at(&fx.root, "文献检索与筛选").unwrap();
    assert_eq!(hist_before.entries.len(), 1);

    let err = resolve_task_proposal_at(
        &fx.root,
        "文献检索与筛选",
        "p-mismatch",
        "adopt",
        seeded.revision.as_deref(),
    )
    .unwrap_err();
    assert!(
        err.contains("原文已变，无法自动套用"),
        "应明确报原文已变无法自动套用，实际: {err}"
    );

    // 零写入：草稿、模型提议文件、状态文件与历史快照条数全部不变
    assert_eq!(fs::read(&draft_path).unwrap(), draft_bytes_before);
    assert_eq!(fs::read(&prop_path).unwrap(), prop_bytes_before);
    assert!(
        !fx.root
            .join(".ccode/local/task-proposals/lit-search.state.json")
            .exists()
    );
    let hist_after = task_draft_history_at(&fx.root, "文献检索与筛选").unwrap();
    assert_eq!(hist_after.entries.len(), 1);
}

#[test]
fn adopt_ignore_withdraw_and_chained_cas_undo_round_trip() {
    let fx = TempProjectFixture::new("proposal-undo");
    let v0 = "# 文献检索与筛选\n\n## 已定方向\n- 电流密度：>=500 mA/cm2\n- 待删旧口径：仅看室温测试\n\n## 本步补充要求\n\n## 预期产物\n- papers/included.json\n";
    let seeded = write_task_draft_with_source_at(
        &fx.root,
        "文献检索与筛选",
        v0,
        None,
        Some("seed"),
    )
    .unwrap();

    let proposals_json = serde_json::to_string_pretty(&serde_json::json!([
        {
            "id": "p-add",
            "section": "本步补充要求",
            "op": "add",
            "after": "- 排除无实测寿命曲线的纯 DFT 计算文献",
            "reason": "避免计算预测数据混入工业稳定性统计",
            "createdAt": "2026-12-16T02:10:00Z"
        },
        {
            "id": "p-ignore",
            "section": "本步补充要求",
            "op": "add",
            "after": "- 仅保留英文顶刊",
            "reason": "控制精读篇幅",
            "createdAt": "2026-12-16T02:11:00Z"
        },
        {
            "id": "p-remove",
            "section": "已定方向",
            "op": "remove",
            "before": "- 待删旧口径：仅看室温测试",
            "reason": "工业碱性电解槽运行温度为 60–90 °C",
            "createdAt": "2026-12-16T02:12:00Z"
        }
    ]))
    .unwrap();
    let prop_file = fx.write_file(".ccode/local/task-proposals/lit-search.json", &proposals_json);
    let prop_raw_before = fs::read(&prop_file).unwrap();

    // 1. 采用 p-add，忽略 p-ignore
    let adopted = resolve_task_proposal_at(
        &fx.root,
        "文献检索与筛选",
        "p-add",
        "adopt",
        seeded.revision.as_deref(),
    )
    .unwrap();
    let ignored = resolve_task_proposal_at(
        &fx.root,
        "文献检索与筛选",
        "p-ignore",
        "ignore",
        adopted.draft.revision.as_deref(),
    )
    .unwrap();
    assert_eq!(
        fs::read(&prop_file).unwrap(),
        prop_raw_before,
        "模型写的提议文件绝对不能被 Mesa 修改"
    );
    let text_after_adopt1 = ignored.draft.text.as_deref().unwrap();
    assert!(text_after_adopt1.contains("- 排除无实测寿命曲线的纯 DFT 计算文献"));
    assert!(!text_after_adopt1.contains("- 仅保留英文顶刊"));

    // 2. 采用 p-remove，再撤回 p-remove（验证 remove 及其逆操作 withdraw）
    let adopted_rm = resolve_task_proposal_at(
        &fx.root,
        "文献检索与筛选",
        "p-remove",
        "adopt",
        ignored.draft.revision.as_deref(),
    )
    .unwrap();
    assert!(!adopted_rm
        .draft
        .text
        .as_deref()
        .unwrap()
        .contains("- 待删旧口径：仅看室温测试"));

    let withdrawn_rm = resolve_task_proposal_at(
        &fx.root,
        "文献检索与筛选",
        "p-remove",
        "withdraw",
        adopted_rm.draft.revision.as_deref(),
    )
    .unwrap();
    assert!(withdrawn_rm
        .draft
        .text
        .as_deref()
        .unwrap()
        .contains("- 待删旧口径：仅看室温测试"));

    // 3. 撤销必须走 CAS：过期 revision 被拒且不改磁盘
    let stale_undo = undo_task_draft_at(&fx.root, "文献检索与筛选", Some("stale-rev")).unwrap_err();
    assert!(stale_undo.contains("未覆盖"), "{stale_undo}");

    // 4. 连续两次撤销：第 1 次回到撤回前（p-remove 已删态），第 2 次回到采用 p-remove 前，第 3 次回到最初 seed v0
    let undo1 = undo_task_draft_at(
        &fx.root,
        "文献检索与筛选",
        withdrawn_rm.draft.revision.as_deref(),
    )
    .unwrap();
    assert_eq!(undo1.draft.text, adopted_rm.draft.text);
    assert!(undo1.history.can_undo);

    let undo2 = undo_task_draft_at(&fx.root, "文献检索与筛选", undo1.draft.revision.as_deref()).unwrap();
    assert_eq!(undo2.draft.text.as_deref(), Some(text_after_adopt1));
    assert!(undo2.history.can_undo);

    let undo3 = undo_task_draft_at(&fx.root, "文献检索与筛选", undo2.draft.revision.as_deref()).unwrap();
    assert_eq!(undo3.draft.text.as_deref(), Some(v0));
    assert!(!undo3.history.can_undo, "回到最早快照后不可继续撤销");

    // 历史里包含 adopt 与 undo 记录，且保留提议理由；p-add 的状态同步回到 pending
    assert!(undo3.history.entries.iter().any(|e| {
        e.source == "adopt"
            && e.proposal_id.as_deref() == Some("p-add")
            && e.proposal_reason.as_deref() == Some("避免计算预测数据混入工业稳定性统计")
    }));
    assert!(undo3.history.entries.iter().any(|e| e.source == "undo"));
    let props_now = read_task_proposals_at(&fx.root, "文献检索与筛选").unwrap();
    assert_eq!(
        props_now.iter().find(|p| p.id == "p-add").unwrap().status,
        "pending"
    );
    assert_eq!(
        props_now.iter().find(|p| p.id == "p-ignore").unwrap().status,
        "ignored"
    );
}

#[test]
fn external_modification_is_backfilled_and_history_prunes_at_50_snapshots() {
    let fx = TempProjectFixture::new("cap50");
    let outside_marker = fx.write_file(".ccode/local/keep-outside.txt", "do-not-delete");

    let mut rev: Option<String> = None;
    for i in 1..=53 {
        let content = format!("# 综述大纲\n\n版本 {i}\n");
        let saved = write_task_draft_with_source_at(
            &fx.root,
            "综述大纲",
            &content,
            rev.as_deref(),
            Some(if i == 1 { "seed" } else { "manual" }),
        )
        .unwrap();
        rev = saved.revision;
    }

    // 模型直接改写磁盘草稿文件（不经 write_task_draft）
    fx.write_file(
        ".ccode/drafts/outline.md",
        "# 综述大纲\n\n版本 53\n\n## 已定方向\n- 模型直接记录的用户结论\n",
    );

    let hist = task_draft_history_at(&fx.root, "综述大纲").unwrap();
    assert_eq!(
        hist.entries.len(),
        MAX_HISTORY_SNAPSHOTS,
        "历史记录应严格封顶 50 条"
    );
    assert_eq!(hist.entries[0].source, "external", "最新一条应自动补记为 external");
    assert_eq!(hist.entries[0].seq, 54);
    assert_eq!(hist.entries.last().unwrap().seq, 5);
    assert_eq!(
        hist.previous_text.as_deref(),
        Some("# 综述大纲\n\n版本 53\n")
    );

    let snaps_dir = fx.root.join(".ccode/local/task-history/outline/snapshots");
    let mut snap_files: Vec<String> = fs::read_dir(&snaps_dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    snap_files.sort();
    assert_eq!(snap_files.len(), 50, "磁盘快照文件数也必须裁剪为 50 份");
    assert_eq!(snap_files.first().map(String::as_str), Some("000005.md"));
    assert_eq!(snap_files.last().map(String::as_str), Some("000054.md"));
    assert!(outside_marker.exists(), "不得误删 task-history 目录外文件");
}

#[test]
fn read_workspace_task_md_rejects_non_task_md_and_outside_worktree_paths() {
    let fx = TempProjectFixture::new("ws-task-md");
    let wt_dir = fx.base_dir.join("worktrees/lit-search");
    let outside_dir = fx.base_dir.join("outside-dir");
    fs::create_dir_all(&wt_dir).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();

    fs::write(wt_dir.join("TASK.md"), "# 执行中的检索任务书\n").unwrap();
    fs::write(wt_dir.join("README.md"), "not task md").unwrap();
    fs::write(outside_dir.join("TASK.md"), "outside secret").unwrap();

    let registered = vec![wt_dir.to_string_lossy().into_owned()];

    // 1. 已登记工作树根下固定 TASK.md 正常只读返回
    let ok_text =
        read_workspace_task_md_at(&wt_dir.to_string_lossy(), Some(&registered)).unwrap();
    assert_eq!(ok_text.as_deref(), Some("# 执行中的检索任务书\n"));

    // 2. 拒读非 TASK.md 路径（直接传文件路径 README.md 或直接传文件 TASK.md）
    let err_readme = read_workspace_task_md_at(
        &wt_dir.join("README.md").to_string_lossy(),
        Some(&registered),
    )
    .unwrap_err();
    assert!(err_readme.contains("拒绝"), "{err_readme}");

    let err_direct_file = read_workspace_task_md_at(
        &wt_dir.join("TASK.md").to_string_lossy(),
        Some(&registered),
    )
    .unwrap_err();
    assert!(err_direct_file.contains("拒绝"), "{err_direct_file}");

    // 3. 拒读带 .. 逃逸及未登记的工作树外目录
    let traversal = format!("{}/../outside-dir", wt_dir.to_string_lossy());
    let err_traversal = read_workspace_task_md_at(&traversal, Some(&registered)).unwrap_err();
    assert!(err_traversal.contains("拒绝"), "{err_traversal}");

    let err_unregistered =
        read_workspace_task_md_at(&outside_dir.to_string_lossy(), Some(&registered)).unwrap_err();
    assert!(
        err_unregistered.contains("工作树外") || err_unregistered.contains("拒绝"),
        "{err_unregistered}"
    );

    // 4. 工作树存在但尚未落 TASK.md 时返回 Ok(None)
    let empty_wt = fx.base_dir.join("worktrees/empty-wt");
    fs::create_dir_all(&empty_wt).unwrap();
    let reg2 = vec![empty_wt.to_string_lossy().into_owned()];
    assert_eq!(
        read_workspace_task_md_at(&empty_wt.to_string_lossy(), Some(&reg2)).unwrap(),
        None
    );
}

#[test]
fn malformed_proposals_json_reports_specific_item_and_field_without_panicking() {
    let fx = TempProjectFixture::new("bad-proposals");

    // 1. 语法损坏的 JSON
    fx.write_file(".ccode/local/task-proposals/lit-search.json", "[{\"id\": \"p1\",");
    let err_syntax = read_task_proposals_at(&fx.root, "文献检索与筛选").unwrap_err();
    assert!(err_syntax.contains("JSON 格式错误"), "{err_syntax}");

    // 2. 顶层非数组
    fx.write_file(".ccode/local/task-proposals/lit-search.json", "{\"id\":\"p1\"}");
    let err_obj = read_task_proposals_at(&fx.root, "文献检索与筛选").unwrap_err();
    assert!(err_obj.contains("JSON 数组"), "{err_obj}");

    // 3. 第 2 条 replace 缺少 before 字段：精确指出第 2 条、id 与缺失字段名
    let broken_second = serde_json::to_string(&serde_json::json!([
        {
            "id": "p1",
            "section": "已定方向",
            "op": "add",
            "after": "- 合法新增行",
            "reason": "合法理由",
            "createdAt": "2026-12-16T02:20:00Z"
        },
        {
            "id": "p2",
            "section": "已定方向",
            "op": "replace",
            "after": "- 新内容",
            "reason": "漏写了 before",
            "createdAt": "2026-12-16T02:21:00Z"
        }
    ]))
    .unwrap();
    fx.write_file(".ccode/local/task-proposals/lit-search.json", &broken_second);
    let err_field = read_task_proposals_at(&fx.root, "文献检索与筛选").unwrap_err();
    assert!(err_field.contains("第 2 条提议"), "{err_field}");
    assert!(err_field.contains("id=p2"), "{err_field}");
    assert!(err_field.contains("before"), "{err_field}");
}
