//! M4a 独立轻量监工（`--mesa-hostjob <attempt_id>`）：
//! - 脱离 Mesa GUI 进程树与 Job Object 存活；关闭 Mesa 不杀负载、不掉防休眠；
//! - Windows 从版本化 `ccode/hostjob-shim/<ver>/` 拉起，避免锁住主程序更新；
//! - 只读写文件（`spec.json` / `identity.json` / `probe.jsonl` / `exit.json` / `stop-*`），绝不碰 SQLite；
//! - 停止靠 `0700` 私有目录内原子写入的 `stop-<attempt_id>-<nonce>` 信号，确认整树归零才释放锁。

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use super::identity::{
    acquire_resource_locks, current_boot_id, hostjob_control_dir, hostjob_index_dir,
    hostjob_locks_dir, hostjob_root_dir, query_native_process_identity, stop_signal_path,
    write_json_atomic, ExitReceipt, IdentityRecord, NativeProcessIdentity, PlatformTimeKind, RemainingProcess,
};
use super::probe::{
    append_probe_jsonl_ring, run_probes_bounded, AdaptiveWatchdog, ProbeSpec, PROBE_RING_MAX_LINES,
};
use super::spec::{seal_attempt_dir_readonly, AttemptSpec};

const DEFAULT_STOP_GRACE_MS: u64 = 5_000;
const LOOP_TICK_MS: u64 = 200;
const PROBE_INTERVAL_MS: u64 = 2_000;
const HEARTBEAT_INTERVAL_MS: u64 = 5_000;

/// 解析命令行参数 `--mesa-hostjob <attempt_id>`
pub fn parse_cli_arg() -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--mesa-hostjob" {
            return args.next().filter(|s| !s.trim().is_empty());
        }
        if let Some(rest) = arg.strip_prefix("--mesa-hostjob=") {
            if !rest.trim().is_empty() {
                return Some(rest.to_string());
            }
        }
    }
    None
}

/// 多久按设置与电源重算一次要不要拦睡眠
const AWAKE_RECHECK: Duration = Duration::from_secs(60);

/// 单元测试里不读本机设置
fn awake_wanted() -> bool {
    cfg!(test) || crate::sleep_guard::AwakePolicy::current().allows_now()
}

/// 监工自持防睡眠守卫（脱离 Mesa 主进程：退出 Mesa 不掉防休眠；监工退出自动释放）
pub(crate) struct SupervisorSleepGuard {
    #[cfg(target_os = "macos")]
    caffeinate: Option<Child>,
    #[cfg(windows)]
    win_keeper: Option<(
        std::sync::Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
        std::thread::JoinHandle<()>,
    )>,
    active: bool,
}

impl SupervisorSleepGuard {
    pub(crate) fn acquire() -> Self {
        #[cfg(target_os = "macos")]
        {
            let mut cmd = Command::new("/usr/bin/caffeinate");
            cmd.args(["-i", "-w", &std::process::id().to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let child = cmd.spawn().ok();
            let active = child.is_some();
            Self {
                caffeinate: child,
                active,
            }
        }
        #[cfg(windows)]
        {
            use std::sync::{Arc, Condvar, Mutex};
            let sig = Arc::new((Mutex::new(true), Condvar::new()));
            let sig2 = Arc::clone(&sig);
            let handle = std::thread::Builder::new()
                .name("mesa-hostjob-sleep-guard".into())
                .spawn(move || {
                    unsafe {
                        use windows_sys::Win32::System::Power::{
                            SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
                        };
                        SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                    }
                    let (lock, cv) = &*sig2;
                    let mut keep = lock.lock().unwrap_or_else(|e| e.into_inner());
                    while *keep {
                        keep = cv.wait(keep).unwrap_or_else(|e| e.into_inner());
                    }
                    unsafe {
                        use windows_sys::Win32::System::Power::{
                            SetThreadExecutionState, ES_CONTINUOUS,
                        };
                        SetThreadExecutionState(ES_CONTINUOUS);
                    }
                })
                .ok();
            let active = handle.is_some();
            Self {
                win_keeper: handle.map(|h| (sig, h)),
                active,
            }
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        {
            Self { active: false }
        }
    }

    pub(crate) fn is_active(&self) -> bool {
        self.active
    }
}

impl Drop for SupervisorSleepGuard {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(mut c) = self.caffeinate.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        #[cfg(windows)]
        if let Some((sig, handle)) = self.win_keeper.take() {
            let (lock, cv) = &*sig;
            if let Ok(mut keep) = lock.lock() {
                *keep = false;
                cv.notify_all();
            }
            let _ = handle.join();
        }
    }
}

/// Windows 下把监工可执行体复制到受控版本目录 `ccode/hostjob-shim/<ver>/`，避免更新时锁住主程序。
pub(crate) fn prepare_supervisor_executable() -> Result<(PathBuf, String), String> {
    let cur_exe = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {e}"))?;
    let version = env!("CARGO_PKG_VERSION").to_string();

    #[cfg(windows)]
    {
        let cfg = crate::storage::config_root().ok_or("无法确定监工 shim 目录")?;
        let _lock = crate::storage::config_lock("hostjob-shim")?;
        let (_, digest) = super::artifacts::compute_file_sha256(&cur_exe)?;
        let version = format!("{version}-{}", &digest[..12]);
        let shim_dir = cfg.join("hostjob-shim").join(&version);
        fs::create_dir_all(&shim_dir).map_err(|e| format!("创建监工 shim 目录失败: {e}"))?;
        let shim = shim_dir.join("mesa-hostjob.exe");
        if !shim.is_file() {
            let tmp = shim.with_extension("tmp");
            fs::copy(&cur_exe, &tmp).map_err(|e| format!("复制监工 shim 失败: {e}"))?;
            crate::storage::replace(&tmp, &shim)?;
        }
        Ok((shim, version))
    }
    #[cfg(not(windows))]
    Ok((cur_exe, version))
}

/// 清理不再被任何活跃/待确认 `identity.json` 引用的旧版本 shim 目录（当前版本永不删）。
pub(crate) fn prune_unused_shims(
    shim_root: &Path,
    active_versions: &HashSet<String>,
    current_version: &str,
) -> usize {
    let Ok(rd) = fs::read_dir(shim_root) else {
        return 0;
    };
    let mut removed = 0usize;
    for ent in rd.flatten() {
        let path = ent.path();
        if !path.is_dir() {
            continue;
        }
        let name = ent.file_name().to_string_lossy().into_owned();
        if name == current_version || name.strip_prefix(current_version).is_some_and(|s| s.starts_with('-'))
            || active_versions.contains(&name) {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 在 `ccode/hostjobs/index/<attempt_id>.path` 写目录索引，并脱离主程序进程树拉起独立监工。
pub(crate) fn spawn_detached_supervisor(
    attempt_id: &str,
    attempt_dir: &Path,
) -> Result<u32, String> {
    let idx_dir = hostjob_index_dir()?;
    fs::create_dir_all(&idx_dir).map_err(|e| format!("创建监工索引目录失败: {e}"))?;
    let idx_file = idx_dir.join(format!("{attempt_id}.path"));
    fs::write(&idx_file, attempt_dir.to_string_lossy().as_bytes())
        .map_err(|e| format!("写入监工索引失败: {e}"))?;

    let (exe, _ver) = prepare_supervisor_executable()?;
    spawn_detached_binary(&exe, &["--mesa-hostjob", attempt_id])
}

fn spawn_detached_binary(exe: &Path, args: &[&str]) -> Result<u32, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{
            CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, DETACHED_PROCESS,
        };
        let base_flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS;
        let try_spawn = |flags: u32| {
            let mut cmd = Command::new(exe);
            cmd.args(args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(flags);
            cmd.spawn()
        };
        let child = try_spawn(base_flags | CREATE_BREAKAWAY_FROM_JOB)
            .or_else(|_| try_spawn(base_flags))
            .map_err(|e| format!("脱离主程序启动独立监工失败: {e}"))?;
        Ok(child.id())
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        extern "C" {
            fn setsid() -> i32;
        }
        let mut cmd = Command::new(exe);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        unsafe {
            cmd.pre_exec(|| {
                let _ = setsid();
                Ok(())
            });
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("脱离主程序启动独立监工失败: {e}"))?;
        let pid = child.id();
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(pid)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let mut cmd = Command::new(exe);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cmd.spawn().map_err(|e| format!("启动独立监工失败: {e}"))?;
        Ok(child.id())
    }
}

/// GUI 侧唯一允许的停止手段：在 `0700` 控制目录内原子写入 `stop-<attempt_id>-<nonce>` 文件信号（绝不直接杀 PID）。
pub(crate) fn write_stop_signal(attempt_id: &str, nonce: &str) -> Result<PathBuf, String> {
    let dir = hostjob_control_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建停止信号目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    let path = stop_signal_path(&dir, attempt_id, nonce);
    let tmp = dir.join(format!(".tmp-stop-{}-{}", std::process::id(), uuid::Uuid::new_v4().simple()));
    {
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp)
            .map_err(|e| format!("创建停止信号临时文件失败: {e}"))?;
        writeln!(f, "stop {} {}", attempt_id, chrono::Utc::now().to_rfc3339())
            .map_err(|e| format!("写入停止信号失败: {e}"))?;
        let _ = f.sync_all();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&path);
        fs::rename(&tmp, &path).map_err(|e| format!("提交停止信号失败: {e}"))?;
    }
    Ok(path)
}

/// 独立监工主入口（由 `main.rs --mesa-hostjob <attempt_id>` 调起，零 SQLite 访问）
pub fn run_supervisor(attempt_id: &str) -> Result<(), String> {
    let idx_file = hostjob_index_dir()?.join(format!("{attempt_id}.path"));
    let attempt_dir_raw = fs::read_to_string(&idx_file)
        .map_err(|e| format!("找不到长作业索引文件（{}）: {e}", idx_file.display()))?;
    let attempt_dir = PathBuf::from(attempt_dir_raw.trim());
    let locks_dir = hostjob_locks_dir()?;
    let control_dir = hostjob_control_dir()?;
    run_supervisor_in_dirs(&attempt_dir, &locks_dir, &control_dir)
}

/// 核心监工状态机（可由真实 `--mesa-hostjob` 与 R15/R16 测试共用）
pub(crate) fn run_supervisor_in_dirs(
    attempt_dir: &Path,
    locks_dir: &Path,
    control_dir: &Path,
) -> Result<(), String> {
    let spec_path = attempt_dir.join("spec.json");
    let spec_raw = fs::read_to_string(&spec_path)
        .map_err(|e| format!("读取 spec.json 失败（{}）: {e}", spec_path.display()))?;
    let spec: AttemptSpec =
        serde_json::from_str(&spec_raw).map_err(|e| format!("解析 spec.json 失败: {e}"))?;

    // 1. 抢占已排序的逻辑资源 OS 文件锁（绝不删锁文件）
    let Some(locks) = acquire_resource_locks(locks_dir, &spec.resource_keys)? else {
        let receipt = ExitReceipt {
            attempt_id: spec.attempt_id.clone(),
            nonce: spec.nonce.clone(),
            spec_digest: spec.spec_digest.clone(),
            exit_code: None,
            outcome: "launch_failed".into(),
            reason: "目标逻辑资源已被其他活跃长作业锁住，拒绝并发双开".into(),
            finished_at_ms: chrono::Utc::now().timestamp_millis(),
            remaining_descendants: Vec::new(),
        };
        let _ = write_json_atomic(&attempt_dir.join("exit.json"), &receipt);
        return Err(receipt.reason);
    };

    // 2. 监工自持防休眠（直到监工退出才释放）；用户关了「运行时保持唤醒」就不拦，随心跳按最新设置与电源重算
    let mut sleep_guard = awake_wanted().then(SupervisorSleepGuard::acquire);

    let sup_pid = std::process::id();
    let sup_id = query_native_process_identity(sup_pid).unwrap_or(NativeProcessIdentity {
        pid: sup_pid,
        start_token: PlatformTimeKind::FallbackSysinfoSec(0),
        exe_path: std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        boot_id: current_boot_id(),
    });

    // 3. 拉起真实负载进程（Windows 装进监工自持 KILL_ON_JOB_CLOSE Job Object；Unix 独立 setsid）
    let (mut child, workload_job) = match spawn_managed_workload(&spec, attempt_dir) {
        Ok(pair) => pair,
        Err(err) => {
            let receipt = ExitReceipt {
                attempt_id: spec.attempt_id.clone(),
                nonce: spec.nonce.clone(),
                spec_digest: spec.spec_digest.clone(),
                exit_code: None,
                outcome: "launch_failed".into(),
                reason: err.clone(),
                finished_at_ms: chrono::Utc::now().timestamp_millis(),
                remaining_descendants: Vec::new(),
            };
            let _ = write_json_atomic(&attempt_dir.join("exit.json"), &receipt);
            return Err(err);
        }
    };

    let workload_pid = child.id();
    let workload_id = query_native_process_identity(workload_pid);

    // 4. 原子写入 identity.json（供 GUI 随时核验与重启重挂接）
    let mut identity = IdentityRecord {
        attempt_id: spec.attempt_id.clone(),
        nonce: spec.nonce.clone(),
        spec_digest: spec.spec_digest.clone(),
        shim_version: std::env::current_exe().ok()
            .and_then(|p| p.parent()?.file_name().map(|name| name.to_string_lossy().into_owned()))
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string()),
        boot_id: sup_id.boot_id.clone(),
        supervisor_pid: sup_pid,
        supervisor_start: sup_id.start_token.clone(),
        supervisor_exe: sup_id.exe_path.clone(),
        workload_pid: Some(workload_pid),
        workload_start: workload_id.as_ref().map(|w| w.start_token.clone()),
        workload_exe: workload_id.as_ref().map(|w| w.exe_path.clone()),
        descendant_pids: Vec::new(),
        heartbeat_epoch_ms: chrono::Utc::now().timestamp_millis(),
        sleep_guard_active: sleep_guard.as_ref().is_some_and(SupervisorSleepGuard::is_active),
    };
    let identity_path = attempt_dir.join("identity.json");
    let _ = write_json_atomic(&identity_path, &identity);

    let stop_file = stop_signal_path(control_dir, &spec.attempt_id, &spec.nonce);
    let probe_path = attempt_dir.join("probe.jsonl");
    let effective_probes: Vec<ProbeSpec> = if spec.probe_specs.is_empty() {
        vec![
            ProbeSpec::ProcStats,
            ProbeSpec::FileTail {
                path: "workload.log".into(),
                pattern: None,
                max_bytes: Some(8 * 1024),
            },
        ]
    } else {
        spec.probe_specs.clone()
    };

    // 追踪所有观察到的子孙进程及其高精度启动令牌（防 MPI 守护进程逃逸进程组，同时绝不误杀 PID 复用进程）
    let mut tracked_descendants: BTreeMap<u32, NativeProcessIdentity> = BTreeMap::new();
    let mut processes = sysinfo::System::new();
    let mut last_scan = None::<Instant>;
    let mut watchdog = AdaptiveWatchdog::new();
    let mut last_probe: Option<Instant> = None;
    let mut last_hb = Instant::now();
    let mut last_awake_check = Instant::now();
    let mut last_watchdog = Instant::now();
    let mut last_wall_epoch = chrono::Utc::now().timestamp();
    let stop_grace = Duration::from_millis(spec.stop_grace_ms.unwrap_or(DEFAULT_STOP_GRACE_MS));

    let (outcome, exit_code, reason, remaining_descendants) = loop {
        // 周期刷新子孙进程快照
        if last_scan.is_none_or(|t| t.elapsed() >= Duration::from_secs(2)) || stop_file.exists() {
            collect_descendants(&mut processes, workload_id.as_ref(), &mut tracked_descendants);
            last_scan = Some(Instant::now());
        }
        let all_pids: Vec<u32> = std::iter::once(workload_pid)
            .chain(tracked_descendants.keys().copied())
            .collect();

        // 检查受控停止信号文件
        if stop_file.exists() {
            let _ = fs::remove_file(&stop_file);
            let remaining = stop_workload_tree(
                &mut child,
                workload_id.as_ref(),
                workload_job.as_ref(),
                &tracked_descendants,
                stop_grace,
            );
            if remaining.is_empty() && job_is_drained(workload_job.as_ref()) {
                break (
                    "stopped".to_string(),
                    child.try_wait().ok().flatten().and_then(|s| s.code()),
                    "收到受控停止信号并已确认整棵负载进程树归零".to_string(),
                    Vec::new(),
                );
            }
            break (
                "stop_unconfirmed".to_string(),
                None,
                format!(
                    "停止后仍有 {} 个子孙进程未确认退出（PID: {:?}），资源锁保持警戒未放行重开",
                    remaining.len(),
                    remaining.iter().map(|p| p.pid).collect::<Vec<_>>()
                ),
                remaining,
            );
        }

        // 检查负载自然退出
        match child.try_wait() {
            Ok(Some(status)) => {
                let code = status.code();
                #[allow(unused_mut)]
                let mut remaining = verify_tracked_descendants_drained(&tracked_descendants, Duration::from_millis(600));
                #[cfg(windows)]
                if let Some(job) = workload_job.as_ref() {
                    remaining.extend(job.identities());
                }
                if !remaining.is_empty() || !job_is_drained(workload_job.as_ref()) {
                    // 逃逸守护进程未随主进程退出：记入 remaining，按 stop_unconfirmed 防重开撞车
                    break (
                        "stop_unconfirmed".to_string(),
                        code,
                        format!(
                            "主进程已退出但检测到 {} 个逃逸子进程仍存活（PID: {:?}），已阻止同资源重开",
                            remaining.len(),
                            remaining.iter().map(|p| p.pid).collect::<Vec<_>>()
                        ),
                        remaining,
                    );
                }
                let ok = status.success();
                break (
                    if ok { "succeeded" } else { "failed" }.to_string(),
                    code,
                    if ok {
                        "长作业执行完成（退出码 0）".to_string()
                    } else {
                        format!("长作业异常退出（退出码 {}）", code.unwrap_or(-1))
                    },
                    Vec::new(),
                );
            }
            Ok(None) => {}
            Err(e) => {
                break (
                    "failed".to_string(),
                    None,
                    format!("等待负载进程失败: {e}"),
                    Vec::new(),
                );
            }
        }

        // 1–3s 声明式只读探针写入环形文件 probe.jsonl（0 子进程、不写 SQLite）
        if last_probe.is_none_or(|last| last.elapsed() >= Duration::from_millis(PROBE_INTERVAL_MS)) {
            let snap = run_probes_bounded(attempt_dir, &effective_probes, &all_pids);
            let lower_hl = snap.headline.to_ascii_lowercase();
            if lower_hl.contains("converg") || snap.headline.contains("收敛") {
                watchdog.set_near_convergence(true);
            }
            let _ = append_probe_jsonl_ring(&probe_path, &snap, PROBE_RING_MAX_LINES);
            last_probe = Some(Instant::now());
        }

        // 零 Token 弹性看守节奏 + 睡眠跳变感知（睡醒只做 1 次零 Token 复评，严禁唤醒 AI）
        let now_wall = chrono::Utc::now().timestamp();
        let wall_jump = now_wall.saturating_sub(last_wall_epoch);
        last_wall_epoch = now_wall;
        if wall_jump > 60 {
            let plan = watchdog.plan_after_sleep_or_restart(
                wall_jump as u64,
                super::spec::AttemptState::Running,
            );
            if plan.zero_token_rechecks > 0 && plan.ai_model_wakeups == 0 {
                let snap = run_probes_bounded(attempt_dir, &effective_probes, &all_pids);
                let _ = append_probe_jsonl_ring(&probe_path, &snap, PROBE_RING_MAX_LINES);
            }
            last_watchdog = Instant::now();
        } else if last_watchdog.elapsed() >= Duration::from_secs(watchdog.current_interval_secs()) {
            watchdog.mark_steady_tick();
            last_watchdog = Instant::now();
        }

        // 心跳与子孙列表落盘
        if last_hb.elapsed() >= Duration::from_millis(HEARTBEAT_INTERVAL_MS) {
            identity.heartbeat_epoch_ms = chrono::Utc::now().timestamp_millis();
            identity.descendant_pids = tracked_descendants.keys().copied().collect();
            if last_awake_check.elapsed() >= AWAKE_RECHECK {
                last_awake_check = Instant::now();
                if awake_wanted() != sleep_guard.is_some() {
                    sleep_guard = sleep_guard.is_none().then(SupervisorSleepGuard::acquire);
                }
                identity.sleep_guard_active = sleep_guard.as_ref().is_some_and(SupervisorSleepGuard::is_active);
            }
            let _ = write_json_atomic(&identity_path, &identity);
            last_hb = Instant::now();
        }

        std::thread::sleep(Duration::from_millis(LOOP_TICK_MS));
    };

    // 5. 先落 exit.json，再封存不可变代次目录，最后退出释放防休眠与资源锁
    #[cfg(windows)]
    let remaining_descendants = {
        let mut remaining = remaining_descendants;
        if let Some(job) = workload_job.as_ref() {
            remaining.extend(job.identities());
        }
        remaining.sort_by_key(|p| p.pid);
        remaining.dedup_by_key(|p| p.pid);
        remaining
    };
    let outcome = if remaining_descendants.is_empty() { outcome } else { "stop_unconfirmed".into() };
    let receipt = ExitReceipt {
        attempt_id: spec.attempt_id.clone(),
        nonce: spec.nonce.clone(),
        spec_digest: spec.spec_digest.clone(),
        exit_code,
        outcome,
        reason,
        finished_at_ms: chrono::Utc::now().timestamp_millis(),
        remaining_descendants: remaining_descendants.into_iter().map(RemainingProcess::Identified).collect(),
    };
    let path = attempt_dir.join("exit.json");
    if receipt.outcome == "stop_unconfirmed" {
        // 仍有进程时持续持有 OS 锁和 Job Object，并重试写入退出回执。
        let mut written = false;
        loop {
            if !written {
                written = write_json_atomic(&path, &receipt).is_ok();
            }
            let alive = receipt.remaining_descendants.iter()
                .any(|p| p.live_pid(query_native_process_identity).is_some());
            #[cfg(windows)]
            let alive = alive || workload_job.as_ref().is_some_and(|job| job.has_processes());
            if written && !alive {
                break;
            }
            let _ = child.try_wait();
            std::thread::sleep(Duration::from_secs(2));
        }
    } else {
        write_json_atomic(&path, &receipt)?;
    }
    let _ = seal_attempt_dir_readonly(attempt_dir);
    drop(workload_job);
    drop(sleep_guard);
    drop(locks);
    Ok(())
}

fn job_is_drained(job: Option<&WorkloadJobGuard>) -> bool {
    #[cfg(windows)]
    return job.is_none_or(|job| !job.has_processes());
    #[cfg(not(windows))]
    {
        let _ = job;
        true
    }
}

#[cfg(windows)]
struct WorkloadJobGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl WorkloadJobGuard {
    fn assign_and_resume(child: &Child) -> Result<Self, String> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
        };
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(format!("创建监工任务组失败: {}", std::io::Error::last_os_error()));
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as _,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(job, child.as_raw_handle() as _) == 0
            {
                let err = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(format!("绑定负载到监工任务组失败: {err}"));
            }
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if snap != INVALID_HANDLE_VALUE {
                let mut entry: THREADENTRY32 = std::mem::zeroed();
                entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
                let mut more = Thread32First(snap, &mut entry);
                while more != 0 {
                    if entry.th32OwnerProcessID == child.id() {
                        let th = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                        if !th.is_null() {
                            let _ = ResumeThread(th);
                            CloseHandle(th);
                        }
                    }
                    more = Thread32Next(snap, &mut entry);
                }
                CloseHandle(snap);
            }
            Ok(Self(job))
        }
    }

    fn has_processes(&self) -> bool {
        use windows_sys::Win32::System::JobObjects::{
            QueryInformationJobObject, JobObjectBasicAccountingInformation, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        };
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            QueryInformationJobObject(self.0, JobObjectBasicAccountingInformation,
                &mut info as *mut _ as _, std::mem::size_of_val(&info) as u32, std::ptr::null_mut())
        };
        ok == 0 || info.ActiveProcesses != 0
    }

    fn identities(&self) -> Vec<NativeProcessIdentity> {
        use windows_sys::Win32::System::JobObjects::{QueryInformationJobObject, JobObjectBasicProcessIdList};
        let mut info = vec![0usize; 1025];
        let ok = unsafe {
            QueryInformationJobObject(self.0, JobObjectBasicProcessIdList,
                info.as_mut_ptr().cast(), (info.len() * std::mem::size_of::<usize>()) as u32,
                std::ptr::null_mut())
        };
        if ok == 0 {
            return Vec::new();
        }
        info[1..].iter().filter_map(|&pid| {
            u32::try_from(pid).ok().filter(|&p| p != 0).and_then(query_native_process_identity)
        }).collect()
    }

    fn terminate_all(&self) {
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for WorkloadJobGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(not(windows))]
struct WorkloadJobGuard;

fn spawn_managed_workload(
    spec: &AttemptSpec,
    attempt_dir: &Path,
) -> Result<(Child, Option<WorkloadJobGuard>), String> {
    let Some((prog, args)) = spec.command.split_first() else {
        return Err("规格卡 command 为空，无法启动负载".into());
    };
    let log_path = attempt_dir.join("workload.log");
    let stdout_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("打开 workload.log 失败: {e}"))?;
    let stderr_file = stdout_file
        .try_clone()
        .map_err(|e| format!("复制日志句柄失败: {e}"))?;

    let program = resolve_workload_program(prog, spec);
    let mut cmd = Command::new(program);
    // Rust 的 Windows Command 会按批处理路径安全地调用 cmd.exe。

    cmd.args(args)
        .current_dir(&spec.working_dir)
        .env("MESA_ATTEMPT_DIR", attempt_dir)
        .env("MESA_ATTEMPT_ID", &spec.attempt_id)
        .env_remove("NO_COLOR")
        .env_remove("PWD")
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .env("TERM_PROGRAM", "Mesa")
        .env("PYTHONIOENCODING", std::env::var_os("PYTHONIOENCODING").unwrap_or_else(|| "utf-8".into()))
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));

    for (k, v) in &spec.env_overrides {
        cmd.env(k, v);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{
            CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        };
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动计算负载失败（{prog}）: {e}"))?;
        match WorkloadJobGuard::assign_and_resume(&child) {
            Ok(job) => Ok((child, Some(job))),
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(err)
            }
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        extern "C" {
            fn setsid() -> i32;
        }
        unsafe {
            cmd.pre_exec(|| {
                let _ = setsid();
                Ok(())
            });
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("启动计算负载失败（{prog}）: {e}"))?;
        Ok((child, Some(WorkloadJobGuard)))
    }

    #[cfg(not(any(windows, unix)))]
    {
        let child = cmd
            .spawn()
            .map_err(|e| format!("启动计算负载失败（{prog}）: {e}"))?;
        Ok((child, None))
    }
}

fn resolve_workload_program(prog: &str, spec: &AttemptSpec) -> PathBuf {
    let path = Path::new(prog);
    if path.is_absolute() {
        return path.to_path_buf();
    }
    if path.components().count() > 1 {
        return Path::new(&spec.working_dir).join(path);
    }
    if let Some(paths) = spec.env_overrides.iter().find_map(|(k, v)| {
        (k == "PATH" || cfg!(windows) && k.eq_ignore_ascii_case("PATH")).then_some(v)
    }) {
        for dir in std::env::split_paths(paths) {
            let candidate = Path::new(&spec.working_dir).join(dir).join(prog);
            if candidate.is_file() {
                return candidate;
            }
            if cfg!(windows) && path.extension().is_none() {
                for suffix in ["exe", "cmd", "bat", "com"] {
                    let candidate = candidate.with_extension(suffix);
                    if candidate.is_file() {
                        return candidate;
                    }
                }
            }
        }
    }
    crate::agents::resolve_binary(prog).unwrap_or_else(|| path.to_path_buf())
}

fn collect_descendants(
    sys: &mut sysinfo::System,
    root: Option<&NativeProcessIdentity>,
    tracked: &mut BTreeMap<u32, NativeProcessIdentity>,
) {
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let is_current = |expected: &NativeProcessIdentity| {
        sys.process(sysinfo::Pid::from_u32(expected.pid)).is_some()
            && query_native_process_identity(expected.pid).is_some_and(|live| {
                live.matches_expected(expected.pid, &expected.start_token, &expected.exe_path, &expected.boot_id)
            })
    };
    tracked.retain(|_, expected| is_current(expected));
    let mut parents: HashSet<_> = tracked.keys().copied().collect();
    if let Some(root) = root.filter(|root| is_current(root)) {
        parents.insert(root.pid);
    }
    let mut added = true;
    while added {
        added = false;
        for (spid, proc_info) in sys.processes() {
            let pid = spid.as_u32();
            if parents.contains(&pid) {
                continue;
            }
            let Some(parent) = proc_info.parent().map(|p| p.as_u32()) else { continue };
            if !parents.contains(&parent) {
                continue;
            }
            let Some(id) = query_native_process_identity(pid) else { continue };
            let Some(expected_parent) = tracked.get(&parent).or(root.filter(|r| r.pid == parent)) else { continue };
            if id.start_token.is_high_precision() && is_current(expected_parent) {
                tracked.insert(pid, id);
                parents.insert(pid);
                added = true;
            }
        }
    }
}

fn stop_workload_tree(
    child: &mut Child,
    workload_id: Option<&NativeProcessIdentity>,
    job: Option<&WorkloadJobGuard>,
    tracked_descendants: &BTreeMap<u32, NativeProcessIdentity>,
    grace: Duration,
) -> Vec<NativeProcessIdentity> {
    let root_pid = child.id();

    #[cfg(unix)]
    {
        let _ = job;
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        const SIGTERM: i32 = 15;
        const SIGKILL: i32 = 9;
        // 先优雅停整个进程组（setsid 后 pgid == root_pid）
        if matches!(child.try_wait(), Ok(None)) {
            unsafe {
                let _ = kill(-(root_pid as i32), SIGTERM);
            }
        }
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(80));
        }
        // 强杀进程组 + 仅按高精度身份复核一致后强杀已追踪的逃逸子孙进程（绝不误杀 PID 复用无辜进程）
        if matches!(child.try_wait(), Ok(None)) {
            unsafe {
                let _ = kill(-(root_pid as i32), SIGKILL);
            }
            let _ = child.kill();
        }
        let _ = child.wait();
        for (dpid, expected) in tracked_descendants {
            if let Some(live) = query_native_process_identity(*dpid) {
                if live.matches_expected(*dpid, &expected.start_token, &expected.exe_path, &expected.boot_id) {
                    unsafe {
                        let _ = kill(*dpid as i32, SIGKILL);
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    {
        // Windows 宽限等待极短窗口，随后通过监工自持 Job Object 整树回收
        let deadline = Instant::now() + grace.min(Duration::from_millis(500));
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(60));
        }
        if let Some(j) = job {
            j.terminate_all();
        } else {
            let _ = child.kill();
        }
        let _ = child.try_wait();
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = (grace, job);
        let _ = child.kill();
        let _ = child.wait();
    }

    // 核验归零（含主进程与所有已追踪子孙）
    let mut remaining = verify_tracked_descendants_drained(tracked_descendants, Duration::from_millis(500));
    #[cfg(windows)]
    if let Some(job) = job {
        remaining.extend(job.identities());
    }
    if let Some(expected_root) = workload_id {
        if let Some(live) = query_native_process_identity(root_pid) {
            if live.matches_expected(
                root_pid,
                &expected_root.start_token,
                &expected_root.exe_path,
                &expected_root.boot_id,
            ) && !remaining.iter().any(|p| p.pid == root_pid)
            {
                remaining.push(live);
            }
        }
    }
    remaining
}

fn verify_tracked_descendants_drained(
    tracked: &BTreeMap<u32, NativeProcessIdentity>,
    wait_window: Duration,
) -> Vec<NativeProcessIdentity> {
    if tracked.is_empty() {
        return Vec::new();
    }
    let deadline = Instant::now() + wait_window;
    loop {
        let mut alive = Vec::new();
        for (pid, expected) in tracked {
            if let Some(live) = query_native_process_identity(*pid) {
                if live.matches_expected(*pid, &expected.start_token, &expected.exe_path, &expected.boot_id) {
                    alive.push(live);
                }
            }
        }
        if alive.is_empty() || Instant::now() >= deadline {
            return alive;
        }
        std::thread::sleep(Duration::from_millis(60));
    }
}

/// 辅助：检查 shim 根目录路径并收集活跃版本清理旧版 shim
pub(crate) fn prune_unused_shims_from_attempts(attempts: &[super::spec::HostJobAttemptDto]) {
    let Ok(root) = hostjob_root_dir() else {
        return;
    };
    let Some(shim_root) = root.parent().map(|p| p.join("hostjob-shim")) else {
        return;
    };
    if !shim_root.is_dir() {
        return;
    }
    let mut active_versions: HashSet<String> = HashSet::new();
    for a in attempts {
        if !a.state.blocks_relaunch_or_update() {
            continue;
        }
        let id_path = Path::new(&a.attempt_dir).join("identity.json");
        if let Ok(raw) = fs::read_to_string(&id_path) {
            if let Ok(rec) = serde_json::from_str::<IdentityRecord>(&raw) {
                if !rec.shim_version.is_empty() {
                    active_versions.insert(rec.shim_version);
                }
            }
        }
    }
    let _ = prune_unused_shims(&shim_root, &active_versions, env!("CARGO_PKG_VERSION"));
}
