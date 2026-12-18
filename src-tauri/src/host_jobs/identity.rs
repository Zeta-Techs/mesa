//! M4a 原生高精度进程身份核对、独立永久资源锁（`ccode/hostjobs/locks/`）与 fail-closed 重启对账。

use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};

use super::spec::{lock_file_name_for_key, AttemptState, HostJobAttemptDto};

/// 跨平台原生高精度进程启动时间令牌（`FallbackSysinfoSec` 绝不可作为杀/停/重开授权依据）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum PlatformTimeKind {
    MacProcPidInfoUs(u64),
    WinFileTime100Ns(u64),
    LinuxStartTicks(u64),
    FallbackSysinfoSec(u64),
}

impl PlatformTimeKind {
    pub fn is_high_precision(&self) -> bool {
        !matches!(self, Self::FallbackSysinfoSec(_))
    }
}

/// 从操作系统实时采集的进程身份
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeProcessIdentity {
    pub pid: u32,
    pub start_token: PlatformTimeKind,
    pub exe_path: String,
    pub boot_id: String,
}

impl NativeProcessIdentity {
    pub fn matches_expected(
        &self,
        expected_pid: u32,
        expected_start: &PlatformTimeKind,
        expected_exe: &str,
        expected_boot_id: &str,
    ) -> bool {
        if self.pid != expected_pid {
            return false;
        }
        if !self.start_token.is_high_precision() || !expected_start.is_high_precision() {
            return false;
        }
        if self.start_token != *expected_start {
            return false;
        }
        if !expected_boot_id.is_empty() && !self.boot_id.is_empty() && !same_boot_id(&self.boot_id, expected_boot_id) {
            return false;
        }
        if !expected_exe.is_empty() && !self.exe_path.is_empty() {
            return crate::paths::same_path(&self.exe_path, expected_exe);
        }
        true
    }
}

/// 监工抢锁后原子写入 `<attempt_dir>/identity.json` 的运行期身份凭证
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityRecord {
    pub attempt_id: String,
    pub nonce: String,
    pub spec_digest: String,
    pub shim_version: String,
    pub boot_id: String,
    pub supervisor_pid: u32,
    pub supervisor_start: PlatformTimeKind,
    pub supervisor_exe: String,
    pub workload_pid: Option<u32>,
    pub workload_start: Option<PlatformTimeKind>,
    pub workload_exe: Option<String>,
    #[serde(default)]
    pub descendant_pids: Vec<u32>,
    pub heartbeat_epoch_ms: i64,
    pub sleep_guard_active: bool,
}

/// 监工在确认负载归零（或停不下）后原子写入 `<attempt_dir>/exit.json` 的退场回执
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitReceipt {
    pub attempt_id: String,
    pub nonce: String,
    pub spec_digest: String,
    pub exit_code: Option<i32>,
    /// `"succeeded" | "failed" | "stopped" | "stop_unconfirmed" | "launch_failed"`
    pub outcome: String,
    pub reason: String,
    pub finished_at_ms: i64,
    #[serde(default)]
    pub remaining_descendants: Vec<RemainingProcess>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum RemainingProcess {
    Identified(NativeProcessIdentity),
    LegacyPid(u32),
}

impl RemainingProcess {
    pub(crate) fn live_pid(&self, query: impl FnOnce(u32) -> Option<NativeProcessIdentity>) -> Option<u32> {
        match self {
            Self::Identified(expected) => query(expected.pid).filter(|live| {
                !live.start_token.is_high_precision()
                    || !expected.start_token.is_high_precision()
                    || live.start_token == expected.start_token
                        && same_boot_id(&live.boot_id, &expected.boot_id)
            }).map(|live| live.pid),
            Self::LegacyPid(pid) => query(*pid).map(|live| live.pid),
        }
    }
}

/// 独立永久锁目录：`ccode/hostjobs/locks/`（与 `run-leases/` 物理隔离，锁文件不写内容、永不删除）
pub(crate) fn hostjob_root_dir() -> Result<PathBuf, String> {
    Ok(crate::storage::config_root()
        .ok_or("无法确定 Mesa 配置目录")?
        .join("hostjobs"))
}

pub(crate) fn hostjob_locks_dir() -> Result<PathBuf, String> {
    Ok(hostjob_root_dir()?.join("locks"))
}

pub(crate) fn hostjob_control_dir() -> Result<PathBuf, String> {
    Ok(hostjob_root_dir()?.join("control"))
}

pub(crate) fn hostjob_index_dir() -> Result<PathBuf, String> {
    Ok(hostjob_root_dir()?.join("index"))
}

pub(crate) fn stop_signal_path(control_dir: &Path, attempt_id: &str, nonce: &str) -> PathBuf {
    control_dir.join(format!("stop-{attempt_id}-{nonce}"))
}

/// 持有的已排序多资源 OS 文件锁集合（Drop 自动释放全部锁；绝不删锁文件）
pub(crate) struct HeldResourceLocks {
    _files: Vec<File>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LockProbeState {
    AllFree,
    AnyHeld,
    Error(String),
}

/// 按字典序对规范化后的逻辑资源键依次加非阻塞排他文件锁（防多资源死锁）；
/// 任意一把被占立即释放已拿到的锁并返回 `Ok(None)`。
pub(crate) fn acquire_resource_locks(
    locks_dir: &Path,
    canonical_keys: &[String],
) -> Result<Option<HeldResourceLocks>, String> {
    fs::create_dir_all(locks_dir).map_err(|e| format!("创建长作业锁目录失败: {e}"))?;
    let mut sorted: Vec<&String> = canonical_keys.iter().filter(|k| !k.is_empty()).collect();
    sorted.sort();
    sorted.dedup();
    let mut held = Vec::with_capacity(sorted.len());
    for key in sorted {
        let path = locks_dir.join(lock_file_name_for_key(key));
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|e| format!("打开资源锁文件失败（{}）: {e}", path.display()))?;
        for retry in 0..=5 {
            match file.try_lock() {
                Ok(()) => {
                    held.push(file);
                    break;
                }
                Err(fs::TryLockError::WouldBlock) if retry < 5 => {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(fs::TryLockError::WouldBlock) => return Ok(None),
                Err(fs::TryLockError::Error(e)) => {
                    return Err(format!("资源锁检查异常（{}）: {e}", path.display()));
                }
            }
        }
    }
    Ok(Some(HeldResourceLocks { _files: held }))
}

/// 非阻塞探测一组资源锁是否当前有任一进程持有（立即释放探测锁，绝不删文件）。
pub(crate) fn probe_resource_locks_held(
    locks_dir: &Path,
    canonical_keys: &[String],
) -> LockProbeState {
    if canonical_keys.is_empty() {
        return LockProbeState::AllFree;
    }
    if !locks_dir.is_dir() {
        return LockProbeState::AllFree;
    }
    let mut sorted: Vec<&String> = canonical_keys.iter().filter(|k| !k.is_empty()).collect();
    sorted.sort();
    sorted.dedup();
    for key in sorted {
        let path = locks_dir.join(lock_file_name_for_key(key));
        if !path.exists() {
            continue;
        }
        let file = match OpenOptions::new().read(true).write(true).open(&path) {
            Ok(f) => f,
            Err(e) => return LockProbeState::Error(format!("打开资源锁失败: {e}")),
        };
        match file.try_lock_shared() {
            Ok(()) => drop(file),
            Err(fs::TryLockError::WouldBlock) => return LockProbeState::AnyHeld,
            Err(fs::TryLockError::Error(e)) => {
                return LockProbeState::Error(format!("探测资源锁失败: {e}"));
            }
        }
    }
    LockProbeState::AllFree
}

/// 原子写 JSON 文件（先写同目录临时文件再 rename，Unix 设 0600）
pub(crate) fn write_json_atomic<T: Serialize>(path: &Path, val: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(val).map_err(|e| format!("序列化失败: {e}"))?;
    crate::storage::atomic_write(path, &bytes, true)
}

pub(crate) fn same_boot_id(a: &str, b: &str) -> bool {
    a == b || (cfg!(any(windows, target_os = "macos"))
        && a.parse::<u64>().ok().zip(b.parse::<u64>().ok())
            .is_some_and(|(a, b)| a.abs_diff(b) <= 2))
}

pub(crate) fn current_boot_id() -> String {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = fs::read_to_string("/proc/sys/kernel/random/boot_id") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    sysinfo::System::boot_time().to_string()
}

/// 采集本机进程原生高精度身份（macOS `proc_pidinfo`、Windows `GetProcessTimes`、Linux `/proc/<pid>/stat`）
pub(crate) fn query_native_process_identity(pid: u32) -> Option<NativeProcessIdentity> {
    let boot_id = current_boot_id();

    #[cfg(windows)]
    {
        query_windows_process_identity(pid, boot_id)
    }

    #[cfg(target_os = "macos")]
    {
        query_macos_process_identity(pid, boot_id)
    }

    #[cfg(target_os = "linux")]
    {
        query_linux_process_identity(pid, boot_id)
    }

    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let mut sys = sysinfo::System::new();
        let spid = sysinfo::Pid::from_u32(pid);
        sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[spid]), true);
        let proc_info = sys.process(spid)?;
        Some(NativeProcessIdentity {
            pid,
            start_token: PlatformTimeKind::FallbackSysinfoSec(proc_info.start_time()),
            exe_path: proc_info
                .exe()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default(),
            boot_id,
        })
    }
}

#[cfg(windows)]
fn query_windows_process_identity(pid: u32, boot_id: String) -> Option<NativeProcessIdentity> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const STILL_ACTIVE: u32 = 259;

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut exit_code: u32 = 0;
        let ok_code = GetExitCodeProcess(handle, &mut exit_code);
        let mut creation: FILETIME = std::mem::zeroed();
        let mut exit: FILETIME = std::mem::zeroed();
        let mut kernel: FILETIME = std::mem::zeroed();
        let mut user: FILETIME = std::mem::zeroed();
        let ok_times = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user);
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok_exe = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(handle);

        // 已退出但句柄尚未关闭的内核僵尸对象不算存活进程
        if ok_times == 0
            || (exit.dwLowDateTime != 0 || exit.dwHighDateTime != 0)
            || (ok_code != 0 && exit_code != STILL_ACTIVE)
        {
            return None;
        }
        let ticks = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
        let exe_path = if ok_exe != 0 && len > 0 {
            String::from_utf16_lossy(&buf[..len as usize])
        } else {
            String::new()
        };
        Some(NativeProcessIdentity {
            pid,
            start_token: PlatformTimeKind::WinFileTime100Ns(ticks),
            exe_path,
            boot_id,
        })
    }
}

#[cfg(target_os = "macos")]
fn query_macos_process_identity(pid: u32, boot_id: String) -> Option<NativeProcessIdentity> {
    use std::ffi::c_void;
    const PROC_PIDTBSDINFO: i32 = 3;
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

    // 极简声明 libproc 结构体前部（匹配 macOS `<sys/proc_info.h>` 的 `struct proc_bsdinfo` 布局，零新增 crate）
    #[repr(C)]
    struct ProcBsdInfo {
        pbi_flags: u32,
        pbi_status: u32,
        pbi_xstatus: u32,
        pbi_pid: u32,
        pbi_ppid: u32,
        pbi_uid: u32,
        pbi_gid: u32,
        pbi_ruid: u32,
        pbi_rgid: u32,
        pbi_svuid: u32,
        pbi_svgid: u32,
        rfu_1: u32,
        pbi_comm: [u8; 16],
        pbi_name: [u8; 32],
        pbi_nfiles: u32,
        pbi_pgid: u32,
        pbi_pjobc: u32,
        e_tdev: u32,
        e_tpgid: u32,
        pbi_nice: i32,
        pbi_start_tvsec: u64,
        pbi_start_tvusec: u64,
    }

    extern "C" {
        fn proc_pidinfo(
            pid: i32,
            flavor: i32,
            arg: u64,
            buffer: *mut c_void,
            buffersize: i32,
        ) -> i32;
        fn proc_pidpath(pid: i32, buffer: *mut c_void, buffersize: u32) -> i32;
    }

    unsafe {
        let mut info: ProcBsdInfo = std::mem::zeroed();
        let ret = proc_pidinfo(
            pid as i32,
            PROC_PIDTBSDINFO,
            0,
            &mut info as *mut ProcBsdInfo as *mut c_void,
            std::mem::size_of::<ProcBsdInfo>() as i32,
        );
        // macOS SZOMB = 5：已退出等待回收的僵尸进程不视为存活
        if ret <= 0 || info.pbi_status == 5 {
            return None;
        }
        let start_us = info
            .pbi_start_tvsec
            .saturating_mul(1_000_000)
            .saturating_add(info.pbi_start_tvusec);
        let mut path_buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
        let plen = proc_pidpath(
            pid as i32,
            path_buf.as_mut_ptr() as *mut c_void,
            path_buf.len() as u32,
        );
        let exe_path = if plen > 0 {
            String::from_utf8_lossy(&path_buf[..plen as usize]).into_owned()
        } else {
            String::new()
        };
        Some(NativeProcessIdentity {
            pid,
            start_token: PlatformTimeKind::MacProcPidInfoUs(start_us),
            exe_path,
            boot_id,
        })
    }
}

#[cfg(target_os = "linux")]
fn query_linux_process_identity(pid: u32, boot_id: String) -> Option<NativeProcessIdentity> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rparen = stat.rfind(')')?;
    let after = stat.get(rparen + 2..)?;
    let mut fields = after.split_whitespace();
    let state = fields.next()?;
    if matches!(state, "Z" | "X" | "x") {
        return None;
    }
    // 第 3 字段（state）已消费，第 22 字段（starttime）在其后第 18 项（0-based index 18）
    let ticks: u64 = fields.nth(18)?.parse().ok()?;
    let exe_path = fs::read_link(format!("/proc/{pid}/exe"))
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    Some(NativeProcessIdentity {
        pid,
        start_token: PlatformTimeKind::LinuxStartTicks(ticks),
        exe_path,
        boot_id,
    })
}

/// 纯函数对账判定结论（供开机重启对账、手动重新核对与 R14/R15/R16 单测共同验证）
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ReconcileDecision {
    pub new_state: AttemptState,
    pub reason: String,
    pub allow_destructive_actions: bool,
    pub allow_relaunch: bool,
    pub supervisor_pid: Option<u32>,
    pub workload_pid: Option<u32>,
    pub exit_code: Option<i32>,
}

/// `launching` 宽限期（毫秒）：刚拉起还没写出 `identity.json` 时绝不误判为失败或允许重开
pub(crate) const LAUNCHING_GRACE_MS: i64 = 15_000;

#[allow(clippy::too_many_arguments)]
pub(crate) fn reconcile_attempt_facts(
    attempt: &HostJobAttemptDto,
    created_at_ms: i64,
    lock_state: &LockProbeState,
    identity: Option<&IdentityRecord>,
    exit_receipt: Option<&ExitReceipt>,
    stop_signal_exists: bool,
    live_supervisor: Option<&NativeProcessIdentity>,
    live_workload: Option<&NativeProcessIdentity>,
    current_boot_id: &str,
    now_ms: i64,
) -> ReconcileDecision {
    // 校验收据是否确实属于本代次（防伪造或错位回执）
    let valid_exit = exit_receipt.filter(|ex| {
        ex.attempt_id == attempt.attempt_id
            && ex.nonce == attempt.nonce
            && ex.spec_digest == attempt.spec_digest
    });
    let valid_identity = identity.filter(|id| {
        id.attempt_id == attempt.attempt_id
            && id.nonce == attempt.nonce
            && id.spec_digest == attempt.spec_digest
    });
    let mismatched_identity = identity.is_some() && valid_identity.is_none();

    if mismatched_identity {
        return ReconcileDecision {
            new_state: AttemptState::IdentityMismatch,
            reason: "身份凭证 nonce 或规格摘要不匹配，已冻结一切停止、重开与清理操作".into(),
            allow_destructive_actions: false,
            allow_relaunch: false,
            supervisor_pid: None,
            workload_pid: None,
            exit_code: None,
        };
    }

    if let Some(ex) = valid_exit.filter(|ex| {
        ex.outcome == "stop_unconfirmed"
            || !matches!(lock_state, LockProbeState::Error(_))
                && (ex.outcome == "launch_failed" || matches!(lock_state, LockProbeState::AllFree))
    }) {
        let st = match ex.outcome.as_str() {
            "succeeded" => AttemptState::Succeeded,
            "stopped" => AttemptState::Interrupted,
            "stop_unconfirmed" => AttemptState::StopUnconfirmed,
            "launch_failed" => AttemptState::NeverStarted,
            _ => AttemptState::Failed,
        };
        return ReconcileDecision {
            new_state: st,
            reason: ex.reason.clone(),
            allow_destructive_actions: false,
            allow_relaunch: st.is_terminal(),
            supervisor_pid: valid_identity.map(|i| i.supervisor_pid),
            workload_pid: valid_identity.and_then(|i| i.workload_pid),
            exit_code: ex.exit_code,
        };
    }

    let in_grace = matches!(attempt.state, AttemptState::Launching | AttemptState::Stopping)
        && now_ms.saturating_sub(created_at_ms) < LAUNCHING_GRACE_MS;
    let startup_state = if stop_signal_exists || attempt.state == AttemptState::Stopping {
        AttemptState::Stopping
    } else {
        AttemptState::Launching
    };
    match lock_state {
        LockProbeState::Error(err) => ReconcileDecision {
            new_state: AttemptState::Unknown,
            reason: format!("资源锁探测异常（{err}），状态未知，已冻结危险操作"),
            allow_destructive_actions: false,
            allow_relaunch: false,
            supervisor_pid: valid_identity.map(|i| i.supervisor_pid),
            workload_pid: valid_identity.and_then(|i| i.workload_pid),
            exit_code: None,
        },
        LockProbeState::AnyHeld => {
            let Some(id) = valid_identity else {
                if in_grace
                {
                    return ReconcileDecision {
                        new_state: startup_state,
                        reason: "监工已持锁启动中，等待写入身份凭证".into(),
                        allow_destructive_actions: false,
                        allow_relaunch: false,
                        supervisor_pid: None,
                        workload_pid: None,
                        exit_code: None,
                    };
                }
                return ReconcileDecision {
                    new_state: AttemptState::Unknown,
                    reason: "资源锁正被占用但缺少有效身份凭证，已冻结操作".into(),
                    allow_destructive_actions: false,
                    allow_relaunch: false,
                    supervisor_pid: None,
                    workload_pid: None,
                    exit_code: None,
                };
            };

            // 必须同时具备高精度启动时间令牌且与存活监工匹配；低精度兜底绝不授权
            let Some(live_sup) = live_supervisor else {
                return ReconcileDecision {
                    new_state: AttemptState::Unknown,
                    reason: "资源锁正被持有但无法读取监工原生进程身份，已冻结操作".into(),
                    allow_destructive_actions: false,
                    allow_relaunch: false,
                    supervisor_pid: Some(id.supervisor_pid),
                    workload_pid: id.workload_pid,
                    exit_code: None,
                };
            };

            if !live_sup.start_token.is_high_precision() || !id.supervisor_start.is_high_precision() {
                return ReconcileDecision {
                    new_state: AttemptState::Unknown,
                    reason: "缺少高精度进程启动时间令牌（低精度兜底不可授权控制），已冻结操作".into(),
                    allow_destructive_actions: false,
                    allow_relaunch: false,
                    supervisor_pid: Some(id.supervisor_pid),
                    workload_pid: id.workload_pid,
                    exit_code: None,
                };
            }

            if !live_sup.matches_expected(
                id.supervisor_pid,
                &id.supervisor_start,
                &id.supervisor_exe,
                &id.boot_id,
            ) {
                return ReconcileDecision {
                    new_state: AttemptState::IdentityMismatch,
                    reason: "监工进程编号已被复用或可执行路径不一致，已冻结操作（零信号发往无辜进程）".into(),
                    allow_destructive_actions: false,
                    allow_relaunch: false,
                    supervisor_pid: Some(id.supervisor_pid),
                    workload_pid: id.workload_pid,
                    exit_code: None,
                };
            }

            let next_state = if stop_signal_exists {
                AttemptState::Stopping
            } else {
                AttemptState::Running
            };
            ReconcileDecision {
                new_state: next_state,
                reason: if stop_signal_exists {
                    "已发送受控停止信号，等待监工归零回收".into()
                } else {
                    "独立监工存活且身份核验一致".into()
                },
                allow_destructive_actions: true,
                allow_relaunch: false,
                supervisor_pid: Some(id.supervisor_pid),
                workload_pid: id.workload_pid,
                exit_code: None,
            }
        }
        LockProbeState::AllFree => {
            if let Some(id) = valid_identity {
                // 主机已重启过：原进程不可能继续存活
                if !current_boot_id.is_empty() && !id.boot_id.is_empty() && !same_boot_id(&id.boot_id, current_boot_id) {
                    return ReconcileDecision {
                        new_state: AttemptState::Interrupted,
                        reason: "检测到主机已重启，原长作业已中断（未自动补跑）".into(),
                        allow_destructive_actions: false,
                        allow_relaunch: true,
                        supervisor_pid: Some(id.supervisor_pid),
                        workload_pid: id.workload_pid,
                        exit_code: None,
                    };
                }

                // 监工已退出但原负载仍存活（R15：监工死负载活）——必须标 Unknown 并严禁同资源重开
                if let (Some(wpid), Some(wstart), Some(live_w)) =
                    (id.workload_pid, id.workload_start.as_ref(), live_workload)
                {
                    let wexe = id.workload_exe.as_deref().unwrap_or("");
                    if live_w.matches_expected(wpid, wstart, wexe, &id.boot_id) {
                        return ReconcileDecision {
                            new_state: AttemptState::Unknown,
                            reason: "监工已退出但检测到原负载进程仍存活，已冻结重开与自动清理，请人工确认后点击重新核对".into(),
                            allow_destructive_actions: false,
                            allow_relaunch: false,
                            supervisor_pid: Some(id.supervisor_pid),
                            workload_pid: Some(wpid),
                            exit_code: None,
                        };
                    }
                    // 若存在同 PID 进程但启动时间或路径不同 → PID 复用（R14），绝不发送任何信号
                    if live_w.pid == wpid
                        && live_w.start_token.is_high_precision() && wstart.is_high_precision()
                        && live_w.start_token != *wstart
                    {
                        return ReconcileDecision {
                            new_state: AttemptState::Interrupted,
                            reason: "原监工异常退出且原进程编号已被其他程序复用，未发送任何停止信号".into(),
                            allow_destructive_actions: false,
                            allow_relaunch: true,
                            supervisor_pid: Some(id.supervisor_pid),
                            workload_pid: Some(wpid),
                            exit_code: None,
                        };
                    }
                }

                if live_workload.is_some() {
                    return ReconcileDecision {
                        new_state: AttemptState::Unknown,
                        reason: "监工已退出，负载身份仍待人工确认".into(),
                        allow_destructive_actions: false,
                        allow_relaunch: false,
                        supervisor_pid: Some(id.supervisor_pid),
                        workload_pid: id.workload_pid,
                        exit_code: None,
                    };
                }
                return ReconcileDecision {
                    new_state: AttemptState::Interrupted,
                    reason: "监工异常退出且未见原负载存活（未自动补跑）".into(),
                    allow_destructive_actions: false,
                    allow_relaunch: true,
                    supervisor_pid: Some(id.supervisor_pid),
                    workload_pid: id.workload_pid,
                    exit_code: None,
                };
            }

            // 既无锁也无 identity.json：处于 launching 宽限期内继续等，超时标 NeverStarted
            if in_grace
            {
                return ReconcileDecision {
                    new_state: startup_state,
                    reason: "监工启动宽限期内，暂不判定失败或允许重开".into(),
                    allow_destructive_actions: false,
                    allow_relaunch: false,
                    supervisor_pid: None,
                    workload_pid: None,
                    exit_code: None,
                };
            }

            ReconcileDecision {
                new_state: AttemptState::NeverStarted,
                reason: "监工未在宽限期内持锁启动，已标为未启动".into(),
                allow_destructive_actions: false,
                allow_relaunch: true,
                supervisor_pid: None,
                workload_pid: None,
                exit_code: None,
            }
        }
    }
}
