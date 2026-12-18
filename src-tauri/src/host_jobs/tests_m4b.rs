//! M4b 红队反例矩阵测试（R17 边算边写三级隔离 + R18 不可变代次、跨代复用与防误删）

use super::artifacts::{
    build_cleanup_plan, compute_file_sha256, ensure_artifacts_schema, execute_cleanup_plan,
    register_managed_scratch, reuse_artifact_across_attempts,
    validate_checkpoint_for_reuse, CheckpointArtifactEntry, CheckpointReceipt,
};
use super::authoring::{
    assess_writer_isolation, freeze_scripts_for_attempt, generate_advisory_heavy_bin_stubs,
    proxy_write_candidate_file, WriterIsolationTier, ADVISORY_HEAVY_BIN_EXIT_CODE,
};
use super::identity::write_json_atomic;
use super::spec::{
    create_exclusive_attempt_dir, ensure_schema, AttemptState, HostJobAttemptDto,
};
use rusqlite::Connection;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

fn tmp_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "mesa-m4b-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&p).unwrap();
    p
}

#[test]
fn cleanup_rejects_plan_for_different_attempt_directory() {
    let dir = tmp_dir("cleanup-directory");
    let conn = mem_db();
    let mut plan = build_cleanup_plan(&conn, "att-1", &dir).unwrap();
    plan.attempt_dir = dir.join("elsewhere").to_string_lossy().into_owned();
    let err = execute_cleanup_plan(&conn, &dir.to_string_lossy(), &plan, &plan.plan_digest).unwrap_err();
    assert!(err.contains("代次目录不一致"));
    assert!(!dir.join("cleanup_receipt.json").exists());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn cleanup_rejects_candidate_without_matching_registry_entry() {
    let dir = tmp_dir("cleanup-registry");
    let conn = mem_db();
    fs::write(dir.join("scratch.txt"), "fixture").unwrap();
    register_managed_scratch(&conn, "att-1", &dir, "scratch.txt", "scratch").unwrap();
    let plan = build_cleanup_plan(&conn, "att-1", &dir).unwrap();
    assert_eq!(plan.candidates.len(), 1);
    conn.execute("UPDATE managed_scratch_registry SET attempt_id = 'att-2'", []).unwrap();
    let err = execute_cleanup_plan(&conn, &dir.to_string_lossy(), &plan, &plan.plan_digest).unwrap_err();
    assert!(err.contains("候选未登记"));
    assert!(dir.join("scratch.txt").is_file());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn cleanup_protects_receipt_and_frozen_script_path_aliases() {
    let dir = tmp_dir("cleanup-protected");
    let conn = mem_db();
    fs::create_dir(dir.join("frozen-scripts")).unwrap();
    for path in ["./checkpoint_receipt.json", "./frozen-scripts/run.py", "frozen-scripts//manifest.json"] {
        let file = dir.join(path);
        fs::write(&file, "immutable").unwrap();
        let err = register_managed_scratch(&conn, "att-1", &dir, path, "scratch").unwrap_err();
        assert!(err.contains("永久免疫"));
        let key = crate::paths::canonical_path_key(&file.to_string_lossy());
        conn.execute(
            "INSERT INTO managed_scratch_registry VALUES (?1, 'att-1', ?1, ?2, 'scratch', 'fixture')",
            rusqlite::params![path, key],
        ).unwrap();
    }
    let plan = build_cleanup_plan(&conn, "att-1", &dir).unwrap();
    assert!(plan.candidates.is_empty());
    assert_eq!(plan.protected.len(), 3);
    let (receipt, _) = execute_cleanup_plan(&conn, &dir.to_string_lossy(), &plan, &plan.plan_digest).unwrap();
    assert!(receipt.deleted_files.is_empty());
    assert_eq!(fs::read_to_string(dir.join("checkpoint_receipt.json")).unwrap(), "immutable");
    fs::remove_dir_all(dir).unwrap();
}

fn mem_db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE runs (
            id TEXT PRIMARY KEY, project_root TEXT, task_kind TEXT NOT NULL, task_ref TEXT,
            isolation_path TEXT NOT NULL, runtime TEXT NOT NULL, agent TEXT NOT NULL,
            profile_id TEXT, permission TEXT NOT NULL, reuse_key TEXT, session_id TEXT,
            internal INTEGER NOT NULL DEFAULT 0, sentinel INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL, closed_at TEXT, status TEXT NOT NULL DEFAULT 'running',
            exit_code INTEGER, close_reason TEXT
        );",
    )
    .unwrap();
    ensure_schema(&conn).unwrap();
    ensure_artifacts_schema(&conn).unwrap();
    conn
}

fn active_attempt_dto(attempt_dir: &str) -> HostJobAttemptDto {
    HostJobAttemptDto {
        attempt_id: "att-17".into(),
        run_id: "run-dft".into(),
        seq: 17,
        nonce: "n17".into(),
        spec_digest: "d17".into(),
        project_root: "/tmp/proj".into(),
        label: "VN-Slab".into(),
        state: AttemptState::Running,
        target_kind: "local".into(),
        target_node_id: None,
        attempt_dir: attempt_dir.into(),
        resource_keys: vec![attempt_dir.into()],
        supervisor_pid: Some(1234),
        workload_pid: Some(5678),
        exit_code: None,
        reason: String::new(),
        last_probe_summary: None,
        freezes_destructive: false,
        created_at: "2026-12-15T00:00:00Z".into(),
        updated_at: "2026-12-15T00:00:00Z".into(),
    }
}

#[test]
fn r17_three_tier_isolation_blocks_ai_verify_honest_downgrade_frozen_scripts_and_advisory_stub() {
    let dir = tmp_dir("r17");
    let src_dir = dir.join("repo");
    let attempt_dir = create_exclusive_attempt_dir(&dir.join("attempts"), 17, "att-17").unwrap();
    fs::create_dir_all(src_dir.join("scripts")).unwrap();
    fs::write(src_dir.join("scripts/run_scf.py"), "print('v1_frozen')\n").unwrap();

    // 1. 冻结脚本副本：冻结后修改源码仓库脚本，正在跑的 frozen-scripts/ 内容纹丝不动且只读
    let frozen = freeze_scripts_for_attempt(
        &src_dir,
        &attempt_dir,
        "att-17",
        &["scripts/run_scf.py".into()],
    )
    .unwrap();
    assert_eq!(frozen.files.len(), 1);
    fs::write(src_dir.join("scripts/run_scf.py"), "print('v2_edited_live')\n").unwrap();
    let frozen_copy = attempt_dir.join("frozen-scripts/scripts/run_scf.py");
    assert_eq!(fs::read_to_string(&frozen_copy).unwrap(), "print('v1_frozen')\n");
    assert!(fs::metadata(&frozen_copy).unwrap().permissions().readonly());

    // 2. 无沙箱带 Shell CLI（如 Windows Claude）：绝不可获硬隔离标，默认禁并发自动派工
    let active = vec![active_attempt_dto(&attempt_dir.to_string_lossy())];
    let tier3_default = assess_writer_isolation(
        "claude-code",
        false,
        false,
        true,
        false,
        Some("pytest -q"),
        false,
        &active,
    );
    assert_eq!(tier3_default.tier, WriterIsolationTier::UnsandboxedShell);
    assert!(!tier3_default.hard_isolated, "无沙箱 CLI 绝不可获硬隔离标");
    assert!(!tier3_default.concurrent_dispatch_allowed);
    assert_eq!(tier3_default.effective_mode, "text_only_or_wait");
    assert!(!tier3_default.verify_allowed, "活跃计算期间 AI 提交的 --verify 必须被拦");

    // 人工显式开启并发：降级为逐条人工确认档，依然不是硬隔离；人工放行 --verify 才允许
    let tier3_override = assess_writer_isolation(
        "claude-code",
        false,
        false,
        true,
        true,
        Some("pytest -q"),
        true,
        &active,
    );
    assert!(!tier3_override.hard_isolated);
    assert!(tier3_override.concurrent_dispatch_allowed);
    assert_eq!(tier3_override.effective_mode, "per_command_human_confirm");
    assert!(tier3_override.verify_allowed);

    // 3. 二档代理写入：拦截写入活跃计算目录与 `..` 逃逸，放行不相交源码文件
    let blocked_overlap = proxy_write_candidate_file(
        &dir,
        &format!(
            "attempts/{}/tamper.txt",
            attempt_dir.file_name().unwrap().to_string_lossy()
        ),
        b"bad",
        &[attempt_dir.to_string_lossy().into_owned()],
    );
    assert!(blocked_overlap.is_err(), "二档代理写入必须拦住活跃计算目录重叠");
    assert!(proxy_write_candidate_file(&src_dir, "../escape.txt", b"x", &[]).is_err());
    let ok_write = proxy_write_candidate_file(
        &src_dir,
        "scripts/postprocess.py",
        b"# safe\n",
        &[attempt_dir.to_string_lossy().into_owned()],
    )
    .unwrap();
    assert!(ok_write.is_file());

    // 4. 重型求解器 PATH 提醒桩：退出码 97 且诚实标 `is_hard_isolation = false`（不冒充硬隔离）
    let stub_dir = dir.join("stubs");
    let pack = generate_advisory_heavy_bin_stubs(&stub_dir, &["pw_mock".into()]).unwrap();
    assert!(!pack.is_hard_isolation);
    assert_eq!(pack.exit_code, ADVISORY_HEAVY_BIN_EXIT_CODE);
    let stub_exec = if cfg!(windows) {
        Command::new("cmd")
            .args(["/C", &stub_dir.join("pw_mock.cmd").to_string_lossy()])
            .status()
            .unwrap()
    } else {
        Command::new(stub_dir.join("pw_mock")).status().unwrap()
    };
    assert_eq!(stub_exec.code(), Some(ADVISORY_HEAVY_BIN_EXIT_CODE));

    // 还原只读权限再删临时目录
    for f in [frozen_copy, attempt_dir.join("frozen-scripts/manifest.json")] {
        if let Ok(m) = fs::metadata(&f) {
            let mut p = m.permissions();
            p.set_readonly(false);
            let _ = fs::set_permissions(&f, p);
        }
    }
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn r18_checkpoint_reuse_ref_blocks_cleanup_post_approval_swap_and_receipt_immutability() {
    let mut conn = mem_db();
    let dir = tmp_dir("r18");
    let attempts_base = dir.join("attempts");
    let att17 = create_exclusive_attempt_dir(&attempts_base, 17, "att-17").unwrap();
    let att18 = create_exclusive_attempt_dir(&attempts_base, 18, "att-18").unwrap();

    // 准备真实计算目录副本里的 4 类文件：
    // (a) 裸 PASS 文件（绝不足以支撑复用）
    fs::write(att17.join("PASS"), "ok\n").unwrap();
    assert!(
        validate_checkpoint_for_reuse(&att17, "att-17", "charge.dat").is_err(),
        "裸 PASS 文件绝不可触发跨代复用"
    );

    // (b) 两个检查点文件（只读电荷密度 + 要求原地可写的波函数）
    let ro_ckpt = att17.join("charge.dat");
    let rw_ckpt = att17.join("wfc_inplace.dat");
    fs::write(&ro_ckpt, b"CHARGE_DENSITY_DATA_17").unwrap();
    fs::write(&rw_ckpt, b"WFC_INPLACE_DATA_17").unwrap();
    // 封存源件只读
    for f in [&ro_ckpt, &rw_ckpt] {
        let mut p = fs::metadata(f).unwrap().permissions();
        p.set_readonly(true);
        let _ = fs::set_permissions(f, p);
    }
    let (ro_len, ro_sha) = compute_file_sha256(&ro_ckpt).unwrap();
    let (rw_len, rw_sha) = compute_file_sha256(&rw_ckpt).unwrap();

    let receipt = CheckpointReceipt {
        attempt_id: "att-17".into(),
        run_id: "run-dft".into(),
        input_digest: "in-sha".into(),
        script_digest: "sc-sha".into(),
        params_digest: "pm-sha".into(),
        env_digest: "ev-sha".into(),
        upstream_digest: "up-sha".into(),
        artifacts: vec![
            CheckpointArtifactEntry {
                rel_path: "charge.dat".into(),
                size_bytes: ro_len,
                sha256: ro_sha,
                requires_inplace_write: false,
            },
            CheckpointArtifactEntry {
                rel_path: "wfc_inplace.dat".into(),
                size_bytes: rw_len,
                sha256: rw_sha,
                requires_inplace_write: true,
            },
        ],
        created_at: "2026-12-15T00:00:00Z".into(),
    };
    let orig_receipt_path = att17.join("checkpoint_receipt.json");
    write_json_atomic(&orig_receipt_path, &receipt).unwrap();
    let orig_receipt_bytes = fs::read(&orig_receipt_path).unwrap();

    // (c) 正向登记的 ManagedScratch + 未登记的原始输入与未知文件 + 硬链接
    let scratch_ok = att17.join("scratch_tmp.wfc");
    let scratch_swapped = att17.join("scratch_swap.wfc");
    let scratch_raced_ref = att17.join("charge.dat");
    let raw_user_input = att17.join("POSCAR_original.vasp");
    let unknown_file = att17.join("unknown_notes.txt");
    let hardlink_orig = att17.join("hl_orig.dat");
    let hardlink_dup = att17.join("hl_dup.dat");

    fs::write(&scratch_ok, b"TEMPORARY_SCRATCH_BYTES_OK").unwrap();
    fs::write(&scratch_swapped, b"BEFORE_APPROVAL_1111").unwrap();
    fs::write(&raw_user_input, b"USER_RAW_INPUT_IMMUNE").unwrap();
    fs::write(&unknown_file, b"UNKNOWN_FILE_IMMUNE").unwrap();
    fs::write(&hardlink_orig, b"HARDLINK_CONTENT").unwrap();
    fs::hard_link(&hardlink_orig, &hardlink_dup).unwrap();

    // 硬链接登记与核心收据登记必须直接拒绝
    assert!(register_managed_scratch(&conn, "att-17", &att17, "hl_dup.dat", "wfc").is_err());
    assert!(register_managed_scratch(&conn, "att-17", &att17, "checkpoint_receipt.json", "meta").is_err());

    // 正向登记 scratch_ok、scratch_swapped 以及 charge.dat（模拟企图清理被下游引用的产物）
    register_managed_scratch(&conn, "att-17", &att17, "scratch_tmp.wfc", "wfc").unwrap();
    register_managed_scratch(&conn, "att-17", &att17, "scratch_swap.wfc", "wfc").unwrap();
    register_managed_scratch(&conn, "att-17", &att17, "charge.dat", "ckpt").unwrap();

    // 1. 原地可写检查点（wfc_inplace.dat）：无预算且非 CoW 卷绝不静默拷贝、绝不零拷贝引用
    #[cfg(windows)]
    {
        let no_budget = reuse_artifact_across_attempts(
            &mut conn,
            "att-17",
            &att17,
            "att-18",
            &att18,
            "wfc_inplace.dat",
            true,
            None,
        );
        assert!(no_budget.is_err(), "原地可写检查点无预算绝不可零拷贝或静默复制");
    }
    // 给足明确人工预算后，复制成功且仅副本恢复写权限、源件仍保持只读
    let copied = reuse_artifact_across_attempts(
        &mut conn,
        "att-17",
        &att17,
        "att-18",
        &att18,
        "wfc_inplace.dat",
        true,
        Some(1024 * 1024),
    )
    .unwrap();
    assert!(matches!(copied.reuse_mode.as_str(), "cow_clone" | "explicit_physical_copy"));
    let refs: usize = conn.query_row("SELECT count(*) FROM attempt_artifact_refs WHERE id=?1",
        [&copied.ref_id], |row| row.get(0)).unwrap();
    assert_eq!(refs, 0);
    assert!(!fs::metadata(&copied.consumer_path).unwrap().permissions().readonly(), "克隆/副本应可写");
    assert!(fs::metadata(&rw_ckpt).unwrap().permissions().readonly(), "源件绝不可恢复写权限");

    // 2. 先生成 CleanupPlan（此时 charge.dat 尚未被 att-18 引用），随后并发插入 att-18 对 charge.dat 的引用，再偷换 scratch_swap.wfc！
    let plan = build_cleanup_plan(&conn, "att-17", &att17).unwrap();
    assert_eq!(plan.candidates.len(), 3);
    // 零预先移动：文件全在原位
    assert!(scratch_ok.exists() && scratch_swapped.exists() && scratch_raced_ref.exists());

    // 模拟批准后到执行前的双竞态：
    // (1) Attempt 18 并发引用了 Attempt 17 的 charge.dat
    let ro_ref = reuse_artifact_across_attempts(
        &mut conn,
        "att-17",
        &att17,
        "att-18",
        &att18,
        "charge.dat",
        false,
        None,
    )
    .unwrap();
    assert_eq!(ro_ref.reuse_mode, "readonly_ref");
    // (2) scratch_swap.wfc 被替换成不同大小内容
    fs::write(&scratch_swapped, b"REPLACED_AFTER_APPROVAL_LONGER_PAYLOAD").unwrap();

    // 摘要错误拒绝执行
    assert!(execute_cleanup_plan(&conn, &att17.to_string_lossy(), &plan, "wrong-digest").is_err());

    // 正确摘要执行：仅 scratch_tmp.wfc 被精确直删；charge.dat（被引用）与 scratch_swap.wfc（已替换）被拦下保留；
    // 未登记的 POSCAR_original.vasp 与 unknown_notes.txt 永久免疫；原 checkpoint_receipt.json 逐字节未动！
    let (cleanup_rec, retained) =
        execute_cleanup_plan(&conn, &att17.to_string_lossy(), &plan, &plan.plan_digest).unwrap();
    assert_eq!(cleanup_rec.deleted_files, vec!["scratch_tmp.wfc".to_string()]);
    assert!(!scratch_ok.exists());
    assert!(scratch_raced_ref.exists(), "被 Attempt 18 引用的上游产物绝不可被删");
    assert!(scratch_swapped.exists(), "批准后被替换的文件绝不可被删");
    assert!(raw_user_input.exists(), "原始用户输入永久免疫");
    assert!(unknown_file.exists(), "未登记未知文件永久免疫");
    assert_eq!(
        fs::read(&orig_receipt_path).unwrap(),
        orig_receipt_bytes,
        "原 checkpoint_receipt.json 永不可被覆盖"
    );
    assert!(cleanup_rec.original_receipt_annotation.contains("原件已清理"));
    assert!(retained.retained_files.iter().any(|f| f == "POSCAR_original.vasp"));
    assert!(retained.retained_files.iter().any(|f| f == "charge.dat"));

    // 还原只读权限再删临时目录
    for f in [&ro_ckpt, &rw_ckpt] {
        if let Ok(m) = fs::metadata(f) {
            let mut p = m.permissions();
            p.set_readonly(false);
            let _ = fs::set_permissions(f, p);
        }
    }
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn late_scratch_is_registered_idempotently_and_receipts_stay_protected() {
    let conn = mem_db();
    let dir = tmp_dir("late-scratch");
    fs::create_dir_all(dir.join("tmp")).unwrap();
    fs::write(dir.join("tmp/work.tmp"), b"scratch").unwrap();
    fs::write(dir.join("exit.json"), b"receipt").unwrap();
    let patterns = vec!["tmp/**/*.tmp".into(), "exit.json".into()];
    for _ in 0..2 {
        super::artifacts::register_declared_scratch(&conn, "late-scratch", &dir, &patterns).unwrap();
    }
    let plan = build_cleanup_plan(&conn, "late-scratch", &dir).unwrap();
    assert_eq!(plan.candidates.len(), 1);
    assert_eq!(plan.candidates[0].rel_path, "tmp/work.tmp");
    assert!(proxy_write_candidate_file(&dir, "./exit.json", b"overwrite", &[]).is_err());
    let _ = fs::remove_dir_all(dir);
}
