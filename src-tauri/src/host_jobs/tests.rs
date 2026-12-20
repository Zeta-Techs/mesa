//! M4a 红队反例矩阵测试（R14 / R15 / R16 / R19）

use super::identity::{
    acquire_resource_locks, current_boot_id, probe_resource_locks_held,
    query_native_process_identity, reconcile_attempt_facts, stop_signal_path, write_json_atomic,
    ExitReceipt, IdentityRecord, LockProbeState, NativeProcessIdentity, PlatformTimeKind,
};
use super::probe::{
    append_probe_jsonl_ring, run_probes_bounded, AdaptiveWatchdog, ProbeSpec,
};
use super::spec::{
    compute_quit_summary, compute_spec_digest, create_exclusive_attempt_dir, ensure_schema,
    lock_file_name_for_key, normalize_resource_keys, reserve_attempt_in_db, resource_keys_conflict,
    AttemptSpec, AttemptState, ExecutionKind, ExecutionTarget, HostJobAttemptDto,
};
use super::supervisor::{prune_unused_shims, run_supervisor_in_dirs};
use rusqlite::Connection;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn tmp_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "mesa-m4a-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&p).unwrap();
    p
}

#[test]
fn probes_reject_drive_globs_and_redact_nested_json_strings() {
    let dir = tmp_dir("probe-boundaries");
    let fake_token = "sk-example-fixture-only-0123456789";
    fs::write(
        dir.join("data.json"),
        serde_json::json!({ "nested": [{ "api_key": fake_token }], "count": 3 }).to_string(),
    ).unwrap();
    let snapshot = run_probes_bounded(&dir, &[
        ProbeSpec::FileStat { glob: "C:/Windows/*".into() },
        ProbeSpec::JsonField { path: "data.json".into(), pointer: "".into() },
    ], &[]);
    assert!(!snapshot.samples[0].ok);
    let json = &snapshot.samples[1];
    assert!(json.ok);
    assert_eq!(json.value["count"], 3);
    assert!(json.value["nested"][0]["api_key"].as_str().unwrap().contains("已隐藏密钥"));
    assert!(!serde_json::to_string(json).unwrap().contains(fake_token));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn create_attempt_rejects_invalid_run_id_and_escaping_attempt_base() {
    let dir = tmp_dir("attempt-boundaries");
    let project = dir.join("project");
    fs::create_dir(&project).unwrap();
    let mut req: super::CreateHostJobReq = serde_json::from_value(serde_json::json!({
        "projectRoot": project,
        "label": "fixture",
        "command": ["unused"],
        "runId": "../evil"
    })).unwrap();
    assert!(super::create_attempt_sync(req.clone()).unwrap_err().contains("run_id"));
    req.run_id = Some("valid_id".into());
    req.attempts_base_dir = Some(dir.join("outside").to_string_lossy().into_owned());
    assert!(super::create_attempt_sync(req).unwrap_err().contains("代次根目录必须位于"));
    assert!(!dir.join("outside").exists());
    fs::remove_dir_all(dir).unwrap();
}

fn sample_attempt(state: AttemptState) -> HostJobAttemptDto {
    HostJobAttemptDto {
        attempt_id: "att-1".into(),
        run_id: "run-1".into(),
        seq: 1,
        nonce: "nonce-abc".into(),
        spec_digest: "digest-xyz".into(),
        project_root: "/tmp/proj".into(),
        label: "DFT-VN".into(),
        state,
        target_kind: "local".into(),
        target_node_id: None,
        attempt_dir: "/tmp/proj/attempts/0001-att-1".into(),
        resource_keys: vec!["/tmp/proj/dft".into()],
        supervisor_pid: Some(4242),
        workload_pid: Some(9001),
        exit_code: None,
        reason: String::new(),
        last_probe_summary: None,
        freezes_destructive: state.freezes_destructive_actions(),
        created_at: "2026-12-15T00:00:00Z".into(),
        updated_at: "2026-12-15T00:00:00Z".into(),
    }
}

fn sample_identity(start: PlatformTimeKind, wstart: PlatformTimeKind) -> IdentityRecord {
    IdentityRecord {
        attempt_id: "att-1".into(),
        nonce: "nonce-abc".into(),
        spec_digest: "digest-xyz".into(),
        shim_version: "0.2.3".into(),
        boot_id: "boot-1".into(),
        supervisor_pid: 4242,
        supervisor_start: start,
        supervisor_exe: "/opt/mesa/mesa".into(),
        workload_pid: Some(9001),
        workload_start: Some(wstart),
        workload_exe: Some("/usr/bin/pw.x".into()),
        descendant_pids: Vec::new(),
        heartbeat_epoch_ms: 1_000_000,
        sleep_guard_active: true,
    }
}

#[test]
fn r14_pid_reuse_same_second_wrong_nonce_and_low_precision_freeze_without_signaling() {
    let attempt = sample_attempt(AttemptState::Running);

    // 1. 同 PID、同秒（仅差 100ns）、同名可执行文件：Windows 高精度 FILETIME 必须抓出 PID 复用
    let id = sample_identity(
        PlatformTimeKind::WinFileTime100Ns(133_800_000_000_000_000),
        PlatformTimeKind::WinFileTime100Ns(133_800_000_000_001_000),
    );
    let reused_sup = NativeProcessIdentity {
        pid: 4242,
        start_token: PlatformTimeKind::WinFileTime100Ns(133_800_000_000_000_001),
        exe_path: "/opt/mesa/mesa".into(),
        boot_id: "boot-1".into(),
    };
    let dec = reconcile_attempt_facts(
        &attempt,
        1_000,
        &LockProbeState::AnyHeld,
        Some(&id),
        None,
        false,
        Some(&reused_sup),
        None,
        "boot-1",
        50_000,
    );
    assert_eq!(dec.new_state, AttemptState::IdentityMismatch);
    assert!(!dec.allow_destructive_actions, "PID 复用时必须冻结破坏性操作");
    assert!(!dec.allow_relaunch, "PID 复用时禁止盲目重开");

    // 2. 旧 nonce / 篡改 spec_digest：冻结为 IdentityMismatch
    let mut bad_nonce_id = id.clone();
    bad_nonce_id.nonce = "old-nonce-999".into();
    let dec_nonce = reconcile_attempt_facts(
        &attempt,
        1_000,
        &LockProbeState::AnyHeld,
        Some(&bad_nonce_id),
        None,
        false,
        Some(&reused_sup),
        None,
        "boot-1",
        50_000,
    );
    assert_eq!(dec_nonce.new_state, AttemptState::IdentityMismatch);
    assert!(!dec_nonce.allow_destructive_actions);

    // 3. 低精度 FallbackSysinfoSec 绝不可授权任何控制操作
    let low_prec_id = sample_identity(
        PlatformTimeKind::FallbackSysinfoSec(1_700_000_000),
        PlatformTimeKind::FallbackSysinfoSec(1_700_000_001),
    );
    let low_prec_live = NativeProcessIdentity {
        pid: 4242,
        start_token: PlatformTimeKind::FallbackSysinfoSec(1_700_000_000),
        exe_path: "/opt/mesa/mesa".into(),
        boot_id: "boot-1".into(),
    };
    let dec_low = reconcile_attempt_facts(
        &attempt,
        1_000,
        &LockProbeState::AnyHeld,
        Some(&low_prec_id),
        None,
        false,
        Some(&low_prec_live),
        None,
        "boot-1",
        50_000,
    );
    assert_eq!(dec_low.new_state, AttemptState::Unknown);
    assert!(!dec_low.allow_destructive_actions);

    // 4. 锁已释放，原负载 PID 被无辜进程复用（起一个真实无辜子进程验证零控制信号）
    let mut innocent = if cfg!(windows) {
        std::process::Command::new("cmd")
            .args(["/C", "ping -n 4 127.0.0.1 >nul"])
            .spawn()
            .unwrap()
    } else {
        std::process::Command::new("sleep").arg("3").spawn().unwrap()
    };
    let innocent_pid = innocent.id();
    let innocent_live = query_native_process_identity(innocent_pid).expect("应可读到无辜进程原生身份");
    assert!(
        innocent_live.start_token.is_high_precision(),
        "当前平台必须采集到原生高精度启动令牌"
    );
    let mut old_rec = id.clone();
    old_rec.workload_pid = Some(innocent_pid);
    old_rec.workload_start = Some(match innocent_live.start_token {
        PlatformTimeKind::WinFileTime100Ns(v) => PlatformTimeKind::WinFileTime100Ns(v.saturating_sub(50)),
        PlatformTimeKind::MacProcPidInfoUs(v) => PlatformTimeKind::MacProcPidInfoUs(v.saturating_sub(50)),
        PlatformTimeKind::LinuxStartTicks(v) => PlatformTimeKind::LinuxStartTicks(v.saturating_sub(5)),
        PlatformTimeKind::FallbackSysinfoSec(v) => PlatformTimeKind::FallbackSysinfoSec(v.saturating_sub(5)),
    });
    let dec_reused_w = reconcile_attempt_facts(
        &attempt,
        1_000,
        &LockProbeState::AllFree,
        Some(&old_rec),
        None,
        false,
        None,
        Some(&innocent_live),
        &innocent_live.boot_id,
        50_000,
    );
    assert_eq!(dec_reused_w.new_state, AttemptState::Interrupted);
    assert!(
        matches!(innocent.try_wait(), Ok(None)),
        "无辜进程收到的控制信号数必须恒为 0，应仍存活"
    );
    let _ = innocent.kill();
    let _ = innocent.wait();
}

#[test]
fn r15_startup_crash_windows_resource_overlap_and_lock_isolation() {
    // 1. 启动崩溃窗口：抢锁前宽限期内保持 Launching 且禁重开；过宽限期标 NeverStarted
    let launching = sample_attempt(AttemptState::Launching);
    let within_grace = reconcile_attempt_facts(
        &launching,
        10_000,
        &LockProbeState::AllFree,
        None,
        None,
        false,
        None,
        None,
        "boot-1",
        15_000,
    );
    assert_eq!(within_grace.new_state, AttemptState::Launching);
    assert!(!within_grace.allow_relaunch);

    let after_grace = reconcile_attempt_facts(
        &launching,
        10_000,
        &LockProbeState::AllFree,
        None,
        None,
        false,
        None,
        None,
        "boot-1",
        40_000,
    );
    assert_eq!(after_grace.new_state, AttemptState::NeverStarted);
    assert!(after_grace.allow_relaunch);

    // 2. 抢锁后未写 identity.json 崩溃：过宽限期标 Unknown 并冻结重开
    let locked_no_id = reconcile_attempt_facts(
        &launching,
        10_000,
        &LockProbeState::AnyHeld,
        None,
        None,
        false,
        None,
        None,
        "boot-1",
        40_000,
    );
    assert_eq!(locked_no_id.new_state, AttemptState::Unknown);
    assert!(!locked_no_id.allow_relaunch);

    // 3. 监工死但负载仍活（R15 经典场景）：锁释放但高精度匹配到原负载仍存活 → Unknown 禁重开
    let id = sample_identity(
        PlatformTimeKind::MacProcPidInfoUs(500_000),
        PlatformTimeKind::MacProcPidInfoUs(500_123),
    );
    let live_workload = NativeProcessIdentity {
        pid: 9001,
        start_token: PlatformTimeKind::MacProcPidInfoUs(500_123),
        exe_path: "/usr/bin/pw.x".into(),
        boot_id: "boot-1".into(),
    };
    let sup_dead_work_alive = reconcile_attempt_facts(
        &sample_attempt(AttemptState::Running),
        10_000,
        &LockProbeState::AllFree,
        Some(&id),
        None,
        false,
        None,
        Some(&live_workload),
        "boot-1",
        50_000,
    );
    assert_eq!(sup_dead_work_alive.new_state, AttemptState::Unknown);
    assert!(!sup_dead_work_alive.allow_relaunch);
    assert!(!sup_dead_work_alive.allow_destructive_actions);

    // 4. 不同 Run/UUID 指向相同、大小写变体或祖先/后代路径 → 全部判冲突，并发活跃负载恒 <= 1
    assert!(resource_keys_conflict("C:\\Lab\\DFT\\Run01", "c:/lab/dft/run01/"));
    assert!(resource_keys_conflict("C:\\Lab\\DFT", "c:/lab/dft/run01/sub"));
    assert!(resource_keys_conflict("/lab/dft/run01/sub", "/lab/dft"));
    assert!(!resource_keys_conflict("/lab/dft-1", "/lab/dft-2"));

    let mut conn = Connection::open_in_memory().unwrap();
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

    let dir = tmp_dir("r15");
    let att1_dir = create_exclusive_attempt_dir(&dir.join("attempts"), 1, "att-a").unwrap();
    // 不可变代次：同 seq+id 再次独占创建必须直接失败
    assert!(create_exclusive_attempt_dir(&dir.join("attempts"), 1, "att-a").is_err());

    let keys1 = normalize_resource_keys(&["C:\\Lab\\DFT\\CaseA".into()], "C:\\Lab");
    let spec1 = AttemptSpec {
        run_id: "run-a".into(),
        attempt_id: "att-a".into(),
        seq: 1,
        nonce: "n1".into(),
        project_root: dir.to_string_lossy().into_owned(),
        label: "Job A".into(),
        execution_kind: ExecutionKind::HostJob,
        execution_target: ExecutionTarget::Local,
        command: vec!["echo".into(), "ok".into()],
        env_overrides: BTreeMap::new(),
        working_dir: dir.to_string_lossy().into_owned(),
        attempt_dir: att1_dir.to_string_lossy().into_owned(),
        resource_keys: keys1.clone(),
        probe_specs: Vec::new(),
        spec_digest: compute_spec_digest(&[], "", "", &keys1, &ExecutionTarget::Local, &BTreeMap::new()),
        created_at_ms: 1000,
        stop_grace_ms: None,
        managed_scratch_globs: Vec::new(),
    };
    fn reserve(conn: &mut Connection, spec: &AttemptSpec, old: Option<&str>) -> Result<(), String> {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
        reserve_attempt_in_db(&tx, spec, old)?;
        tx.commit().map_err(|e| e.to_string())
    }
    reserve(&mut conn, &spec1, None).unwrap();

    // 第二个不同 Run/UUID 指向后代目录且大小写不同 → 必须拒绝！
    let mut spec2 = spec1.clone();
    spec2.run_id = "run-b".into();
    spec2.attempt_id = "att-b".into();
    spec2.resource_keys = normalize_resource_keys(&["c:/lab/dft/casea/substep".into()], "C:\\Lab");
    let conflict_err = reserve(&mut conn, &spec2, None).unwrap_err();
    assert!(conflict_err.contains("冲突") || conflict_err.contains("重叠"), "{conflict_err}");

    let mut next = spec1.clone();
    next.attempt_id = "att-a-next".into();
    next.attempt_dir = dir.join("attempts/next").to_string_lossy().into_owned();
    next.seq = 2;
    for state in [AttemptState::Running, AttemptState::StopUnconfirmed] {
        super::spec::update_attempt_state(&conn, &spec1.attempt_id, state, None, None, None, "test").unwrap();
        assert!(reserve(&mut conn, &next, Some(&spec1.attempt_id)).is_err());
        assert_eq!(super::spec::load_attempt_by_id(&conn, &spec1.attempt_id).unwrap().unwrap().state, state);
    }
    super::spec::update_attempt_state(&conn, &spec1.attempt_id, AttemptState::Succeeded, None, None, Some(0), "done").unwrap();
    conn.execute("UPDATE runs SET closed_at='first-close' WHERE id=?1", [&spec1.run_id]).unwrap();
    reserve(&mut conn, &next, Some(&spec1.attempt_id)).unwrap();
    let row = |conn: &Connection| conn.query_row(
        "SELECT status, isolation_path, closed_at FROM runs WHERE id='run-a'", [],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)),
    ).unwrap();
    assert_eq!(row(&conn), ("running".into(), next.attempt_dir.clone(), None));
    assert_eq!(super::spec::list_open_attempts(&conn, None).unwrap()[0].attempt_id, next.attempt_id);
    super::spec::update_attempt_state(&conn, &next.attempt_id, AttemptState::Succeeded, None, None, Some(0), "done").unwrap();
    let (status, _, closed_at) = row(&conn);
    assert_eq!(status, "completed");
    assert!(closed_at.is_some_and(|value| value != "first-close"));

    // 5. 独立锁目录隔离验证：即使把 prune_stale_run_leases_in 跑在 hostjobs/locks/ 上，64 位 SHA-256 锁文件永不被删
    let locks_dir = dir.join("hostjobs").join("locks");
    let held = acquire_resource_locks(&locks_dir, &keys1).unwrap().expect("应抢到锁");
    assert!(acquire_resource_locks(&locks_dir, &keys1).unwrap().is_none(), "重复抢锁必须失败");
    let lock_file = locks_dir.join(lock_file_name_for_key(&keys1[0]));
    assert!(lock_file.exists());
    assert_eq!(fs::metadata(&lock_file).unwrap().len(), 0, "锁文件不得写任何内容");
    drop(held);
    let removed = crate::runs::prune_stale_run_leases_in(&locks_dir, &conn, Duration::from_secs(0));
    assert_eq!(removed, 0, "prune_stale_run_leases_in 永不可删除 hostjobs/locks 锁文件");
    assert!(lock_file.exists(), "释放后锁文件也永不删除");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn r16_live_supervisor_tree_stop_quit_summary_watchdog_zero_ai_and_shim_prune() {
    // 1. 弹性看守跨越 6 小时睡眠：只做 1 次零 Token 复评，AI 模型唤醒恒为 0
    let mut wd = AdaptiveWatchdog::new();
    assert_eq!(wd.current_interval_secs(), 180);
    wd.mark_steady_tick();
    assert_eq!(wd.current_interval_secs(), 300);
    let wake = wd.plan_after_sleep_or_restart(6 * 3600, AttemptState::Running);
    assert_eq!(wake.zero_token_rechecks, 1);
    assert_eq!(wake.ai_model_wakeups, 0, "睡醒后新增 AI 模型唤醒必须恒为 0");
    wd.set_near_convergence(true);
    assert_eq!(wd.current_interval_secs(), 900);

    // 2. 退出摘要分列口径 & stop_unconfirmed 阻断重开与更新
    let summary = compute_quit_summary(&[
        sample_attempt(AttemptState::Running),
        sample_attempt(AttemptState::Unknown),
        sample_attempt(AttemptState::StopUnconfirmed),
    ]);
    assert_eq!(summary.continuing_count, 1);
    assert_eq!(summary.unknown_count, 1);
    assert_eq!(summary.stop_unconfirmed_count, 1);
    assert!(summary.summary_line.contains("1 个后台计算将继续运行"));
    assert!(summary.summary_line.contains("2 个计算状态待确认"));

    let stop_unconfirmed_exit = ExitReceipt {
        attempt_id: "att-1".into(),
        nonce: "nonce-abc".into(),
        spec_digest: "digest-xyz".into(),
        exit_code: None,
        outcome: "stop_unconfirmed".into(),
        reason: "逃逸子进程未归零".into(),
        finished_at_ms: 90_000,
        remaining_descendants: vec![super::identity::RemainingProcess::LegacyPid(7777)],
    };
    let dec_unconf = reconcile_attempt_facts(
        &sample_attempt(AttemptState::Stopping),
        1_000,
        &LockProbeState::AllFree,
        None,
        Some(&stop_unconfirmed_exit),
        false,
        None,
        None,
        "boot-1",
        95_000,
    );
    assert_eq!(dec_unconf.new_state, AttemptState::StopUnconfirmed);
    assert!(!dec_unconf.allow_relaunch, "stop_unconfirmed 绝不可放行同资源重开");
    assert!(dec_unconf.new_state.blocks_relaunch_or_update());

    // 3. Shim 版本清理绝不删除活跃版本或当前版本
    let dir = tmp_dir("r16");
    let shim_root = dir.join("hostjob-shim");
    fs::create_dir_all(shim_root.join("0.2.1")).unwrap();
    fs::create_dir_all(shim_root.join("0.2.2")).unwrap();
    fs::create_dir_all(shim_root.join("0.2.3")).unwrap();
    let mut active = HashSet::new();
    active.insert("0.2.2".to_string());
    let pruned = prune_unused_shims(&shim_root, &active, "0.2.3");
    assert_eq!(pruned, 1);
    assert!(!shim_root.join("0.2.1").exists());
    assert!(shim_root.join("0.2.2").exists(), "活跃引用的旧版本 shim 禁止清理");
    assert!(shim_root.join("0.2.3").exists(), "当前版本 shim 禁止清理");

    // 4. 真实 OS 独立监工闭环：持锁 → 写 identity.json → 防休眠生效 → 拒绝同资源双开 → stop 文件停树 → 写 exit.json → 封存只读 → 释放锁
    let locks_dir = dir.join("locks");
    let control_dir = dir.join("control");
    fs::create_dir_all(&control_dir).unwrap();
    let attempt_dir = create_exclusive_attempt_dir(&dir.join("attempts"), 1, "live-sup").unwrap();
    let res_key = normalize_resource_keys(&[dir.join("work").to_string_lossy().into_owned()], "");
    let cmd = if cfg!(windows) {
        vec!["cmd".into(), "/C".into(), "ping -n 30 127.0.0.1 >nul".into()]
    } else {
        vec!["sleep".into(), "30".into()]
    };
    let spec_digest = compute_spec_digest(
        &cmd,
        &dir.to_string_lossy(),
        &attempt_dir.to_string_lossy(),
        &res_key,
        &ExecutionTarget::Local,
        &BTreeMap::new(),
    );
    let spec = AttemptSpec {
        run_id: "run-live".into(),
        attempt_id: "live-sup".into(),
        seq: 1,
        nonce: "nonce-live".into(),
        project_root: dir.to_string_lossy().into_owned(),
        label: "Live Supervisor Test".into(),
        execution_kind: ExecutionKind::HostJob,
        execution_target: ExecutionTarget::Local,
        command: cmd,
        env_overrides: BTreeMap::new(),
        working_dir: dir.to_string_lossy().into_owned(),
        attempt_dir: attempt_dir.to_string_lossy().into_owned(),
        resource_keys: res_key.clone(),
        probe_specs: vec![ProbeSpec::ProcStats],
        spec_digest: spec_digest.clone(),
        created_at_ms: chrono::Utc::now().timestamp_millis(),
        stop_grace_ms: Some(400),
        managed_scratch_globs: Vec::new(),
    };
    write_json_atomic(&attempt_dir.join("spec.json"), &spec).unwrap();

    let ad_clone = attempt_dir.clone();
    let ld_clone = locks_dir.clone();
    let cd_clone = control_dir.clone();
    let sup_thread = std::thread::spawn(move || run_supervisor_in_dirs(&ad_clone, &ld_clone, &cd_clone));

    // 等待 identity.json 落盘
    let deadline = Instant::now() + Duration::from_secs(8);
    let identity: IdentityRecord = loop {
        if let Ok(raw) = fs::read_to_string(attempt_dir.join("identity.json")) {
            if let Ok(rec) = serde_json::from_str(&raw) {
                break rec;
            }
        }
        assert!(Instant::now() < deadline, "等待监工写入 identity.json 超时");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(identity.attempt_id, "live-sup");
    assert_eq!(identity.nonce, "nonce-live");
    assert!(identity.supervisor_start.is_high_precision());
    assert!(identity.workload_pid.is_some());
    #[cfg(any(windows, target_os = "macos"))]
    assert!(identity.sleep_guard_active, "监工必须自持防睡眠守卫");

    // 锁必须处于被占状态
    assert_eq!(probe_resource_locks_held(&locks_dir, &res_key), LockProbeState::AnyHeld);

    // 写入 stop-<attempt_id>-<nonce> 受控停止信号
    let stop_file = stop_signal_path(&control_dir, "live-sup", "nonce-live");
    fs::write(&stop_file, "stop\n").unwrap();

    sup_thread.join().unwrap().expect("监工应干净退出");

    // 校验 exit.json、只读封存、锁释放
    let exit_rec: ExitReceipt =
        serde_json::from_str(&fs::read_to_string(attempt_dir.join("exit.json")).unwrap()).unwrap();
    assert_eq!(exit_rec.outcome, "stopped");
    assert!(exit_rec.remaining_descendants.is_empty());
    // 并行单测下若同进程其它线程正处于 fork→exec 窗口，可能短暂继承 flock fd 数毫秒；轮询至释放稳定
    let lock_deadline = Instant::now() + Duration::from_secs(2);
    let final_lock = loop {
        let state = probe_resource_locks_held(&locks_dir, &res_key);
        if state == LockProbeState::AllFree || Instant::now() >= lock_deadline {
            break state;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    assert_eq!(final_lock, LockProbeState::AllFree);
    assert!(
        fs::metadata(attempt_dir.join("spec.json")).unwrap().permissions().readonly(),
        "结束后的不可变代次文件必须封存只读"
    );

    // 清理临时目录前还原文件写权限（Windows 下 readonly 文件需先清除只读位才可删除）
    for ent in fs::read_dir(&attempt_dir).unwrap().flatten() {
        if let Ok(m) = ent.metadata() {
            let mut p = m.permissions();
            p.set_readonly(false);
            let _ = fs::set_permissions(ent.path(), p);
        }
    }
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn r19_declarative_probes_enforce_bounds_reject_escape_and_spawn_zero_children() {
    let dir = tmp_dir("r19");
    let outside = tmp_dir("r19-outside");
    fs::write(outside.join("secret.txt"), "TOP_SECRET\n").unwrap();

    // 构造超大 1.2 MiB 日志 + 有效 JSON + 损坏 JSON + 超大 JSON + 多个产物文件
    let mut big_log = vec![b'x'; 1_200_000];
    big_log.extend_from_slice(b"\nSCF step 42 converged energy = -123.456 Ry\n");
    fs::write(dir.join("workload.log"), &big_log).unwrap();
    fs::write(dir.join("metrics.json"), r#"{"step":42,"converged":true}"#).unwrap();
    fs::write(dir.join("broken.json"), r#"{"step": 42, bad"#).unwrap();
    fs::write(dir.join("huge.json"), vec![b' '; 300 * 1024]).unwrap();
    fs::write(dir.join("frame_01.dat"), "12345").unwrap();
    fs::write(dir.join("frame_02.dat"), "67890").unwrap();

    // Unix 下再额外放一个指向仓外的符号链接与一个真实 FIFO 命名管道
    #[cfg(unix)]
    {
        let _ = std::os::unix::fs::symlink(outside.join("secret.txt"), dir.join("escape_link.log"));
        let _ = std::process::Command::new("mkfifo")
            .arg(dir.join("trap.fifo"))
            .status();
    }

    let specs: Vec<ProbeSpec> = vec![
        ProbeSpec::ProcStats,
        ProbeSpec::FileTail {
            path: "workload.log".into(),
            pattern: Some("converged*Ry".into()),
            max_bytes: Some(4096),
        },
        ProbeSpec::FileTail {
            path: "../r19-outside/secret.txt".into(),
            pattern: None,
            max_bytes: None,
        },
        ProbeSpec::FileStat {
            glob: "frame_*.dat".into(),
        },
        ProbeSpec::JsonField {
            path: "metrics.json".into(),
            pointer: "/step".into(),
        },
        ProbeSpec::JsonField {
            path: "broken.json".into(),
            pointer: "/step".into(),
        },
        ProbeSpec::JsonField {
            path: "huge.json".into(),
            pointer: "/step".into(),
        },
        ProbeSpec::DiskFree {
            path: ".".into(),
        },
        #[cfg(unix)]
        ProbeSpec::FileTail {
            path: "escape_link.log".into(),
            pattern: None,
            max_bytes: None,
        },
        #[cfg(unix)]
        ProbeSpec::FileTail {
            path: "trap.fifo".into(),
            pattern: None,
            max_bytes: None,
        },
    ];

    let started = Instant::now();
    let snap = run_probes_bounded(&dir, &specs, &[std::process::id()]);
    assert!(started.elapsed() < Duration::from_secs(3), "有界探针绝不可拖垮或阻塞主机");
    assert_eq!(snap.spawned_children, 0, "声明式只读探针新增子进程数必须恒为 0");

    assert!(snap.samples[0].ok, "proc_stats 应成功");
    assert!(snap.samples[1].ok && snap.samples[1].summary.contains("-123.456 Ry"));
    assert_eq!(snap.samples[1].value["truncated"], true);
    assert!(!snap.samples[2].ok, ".. 越界路径必须被拒");
    assert!(snap.samples[3].ok && snap.samples[3].value["count"] == 2);
    assert!(snap.samples[4].ok && snap.samples[4].value == 42);
    assert!(!snap.samples[5].ok, "损坏 JSON 应优雅失败");
    assert!(!snap.samples[6].ok, "超大 JSON 应被上限拒读");
    assert!(snap.samples[7].ok, "disk_free 应成功");
    #[cfg(unix)]
    {
        assert!(!snap.samples[8].ok, "符号链接逃逸必须被拒");
        assert!(!snap.samples[9].ok, "FIFO 命名管道必须立即拒读不阻塞");
    }

    // 环形缓冲 probe.jsonl 写入 45 次，行数严格封顶 20 行
    let ring_path = dir.join("probe.jsonl");
    for _ in 0..45 {
        append_probe_jsonl_ring(&ring_path, &snap, 20).unwrap();
    }
    let line_count = fs::read_to_string(&ring_path).unwrap().lines().count();
    assert_eq!(line_count, 20, "probe.jsonl 环形缓冲必须严格封顶");

    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn r16_reconcile_stale_runs_excludes_host_job() {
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
    conn.execute(
        "INSERT INTO runs (id, task_kind, isolation_path, runtime, agent, permission, status, created_at)
         VALUES ('normal-stale', 'coding_lane', '/tmp/a', 'headless', 'codex', 'write', 'running', '2026-12-15T00:00:00Z'),
                ('hj-alive', 'host_job', '/tmp/b', 'host_job', 'mesa-hostjob', 'host_job', 'running', '2026-12-15T00:00:00Z')",
        [],
    )
    .unwrap();
    let ids = crate::runs::open_non_host_job_run_ids_in(&conn).unwrap();
    assert_eq!(ids, vec!["normal-stale".to_string()], "host_job 绝不可进入常规 stale 收口名单");
    let _ = current_boot_id();
}

#[test]
fn manual_recheck_requires_all_receipted_descendants_to_exit() {
    let expected = NativeProcessIdentity {
        pid: 42, start_token: PlatformTimeKind::LinuxStartTicks(10),
        exe_path: String::new(), boot_id: "boot".into(),
    };
    let receipt = ExitReceipt {
        attempt_id: "a".into(), nonce: "n".into(), spec_digest: "d".into(), exit_code: None,
        outcome: "stop_unconfirmed".into(), reason: "test".into(), finished_at_ms: 0,
        remaining_descendants: vec![super::identity::RemainingProcess::Identified(expected.clone())],
    };
    assert!(super::ensure_descendants_gone(&receipt, |_| Some(expected.clone())).is_err());
    let reused = NativeProcessIdentity { start_token: PlatformTimeKind::LinuxStartTicks(11), ..expected };
    assert!(super::ensure_descendants_gone(&receipt, |_| Some(reused.clone())).is_ok());
    assert!(super::ensure_descendants_gone(&receipt, |_| None).is_ok());
}

#[test]
fn stopping_before_identity_preserves_grace_and_launch_failure_closes_under_held_lock() {
    let attempt = sample_attempt(AttemptState::Stopping);
    let within_grace = reconcile_attempt_facts(
        &attempt, 1000, &LockProbeState::AllFree, None, None, true, None, None, "boot", 1900,
    );
    assert_eq!(within_grace.new_state, AttemptState::Stopping);
    let receipt = ExitReceipt {
        attempt_id: attempt.attempt_id.clone(), nonce: attempt.nonce.clone(),
        spec_digest: attempt.spec_digest.clone(), exit_code: None, outcome: "launch_failed".into(),
        reason: "lock contention".into(), finished_at_ms: 1400, remaining_descendants: Vec::new(),
    };
    let failed = reconcile_attempt_facts(
        &attempt, 1000, &LockProbeState::AnyHeld, None, Some(&receipt), true, None, None, "boot", 1900,
    );
    assert_eq!(failed.new_state, AttemptState::NeverStarted);
}
