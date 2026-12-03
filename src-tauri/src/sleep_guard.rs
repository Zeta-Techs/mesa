//! 全应用引用计数防睡眠守卫（P1a K2，docs/design-expert-roster.md §23）：
//! - 只要有任一后台定时/无头运行（`SleepLease::acquire()`）或前端活跃交互会话（`sleep_guard_set_interactive`）在跑，
//!   系统空闲不自动睡眠；全部结束自动释放。
//! - 合盖与用户手动睡眠照常生效，也不会唤醒已睡眠电脑。
//! - macOS：全局共享单个 `/usr/bin/caffeinate -i -w <pid>` 子进程（Mesa 退出它随之退出）。
//! - Windows：由专用后台守护线程持有 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`，
//!   避免在 `spawn_blocking` 线程池随机线程上设置后泄漏或丢失。
//! - 单元测试通过 `#[cfg(test)]` 跳过真实 OS 调用，只验证引用计数与状态翻转。

use std::sync::{Mutex, OnceLock};

#[cfg(all(windows, not(test)))]
use std::sync::{Arc, Condvar};

struct GuardState {
    leases: usize,
    interactive_runs: usize,
    #[cfg(all(target_os = "macos", not(test)))]
    caffeinate: Option<std::process::Child>,
    #[cfg(all(windows, not(test)))]
    win_keeper: Option<(Arc<(Mutex<bool>, Condvar)>, std::thread::JoinHandle<()>)>,
}

impl GuardState {
    fn new() -> Self {
        Self {
            leases: 0,
            interactive_runs: 0,
            #[cfg(all(target_os = "macos", not(test)))]
            caffeinate: None,
            #[cfg(all(windows, not(test)))]
            win_keeper: None,
        }
    }

    fn active(&self) -> bool {
        self.leases > 0 || self.interactive_runs > 0
    }

    fn reconcile(&mut self) {
        let need = self.active();
        #[cfg(all(target_os = "macos", not(test)))]
        {
            // caffeinate 被外部杀掉（活动监视器、kill）后句柄还在：先收掉，下面按需重开
            if let Some(child) = self.caffeinate.as_mut() {
                if !matches!(child.try_wait(), Ok(None)) {
                    self.caffeinate = None;
                }
            }
            if need && self.caffeinate.is_none() {
                let mut cmd = crate::process::background_command("/usr/bin/caffeinate");
                cmd.args(["-i", "-w", &std::process::id().to_string()])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null());
                self.caffeinate = cmd.spawn().ok();
            } else if !need {
                if let Some(mut child) = self.caffeinate.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
        #[cfg(all(windows, not(test)))]
        {
            if need && self.win_keeper.is_none() {
                let signal = Arc::new((Mutex::new(true), Condvar::new()));
                let sig_clone = Arc::clone(&signal);
                if let Ok(handle) = std::thread::Builder::new()
                    .name("mesa-sleep-guard".into())
                    .spawn(move || {
                        unsafe {
                            use windows_sys::Win32::System::Power::{
                                SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
                            };
                            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                        }
                        let (lock, cv) = &*sig_clone;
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
                {
                    self.win_keeper = Some((signal, handle));
                }
            } else if !need {
                if let Some((signal, handle)) = self.win_keeper.take() {
                    let (lock, cv) = &*signal;
                    if let Ok(mut keep) = lock.lock() {
                        *keep = false;
                        cv.notify_all();
                    }
                    let _ = handle.join();
                }
            }
        }
        #[cfg(any(test, not(any(target_os = "macos", windows))))]
        {
            let _ = need;
        }
    }
}

fn state() -> &'static Mutex<GuardState> {
    static STATE: OnceLock<Mutex<GuardState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(GuardState::new()))
}

/// 后台定时任务 / 无头目标运行期间持有的防睡眠租约，Drop 自动归还引用计数。
pub(crate) struct SleepLease {
    _private: (),
}

impl SleepLease {
    pub(crate) fn acquire() -> Self {
        let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
        st.leases = st.leases.saturating_add(1);
        st.reconcile();
        Self { _private: () }
    }
}

impl Drop for SleepLease {
    fn drop(&mut self) {
        let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
        st.leases = st.leases.saturating_sub(1);
        st.reconcile();
    }
}

pub(crate) fn is_active() -> bool {
    state().lock().unwrap_or_else(|e| e.into_inner()).active()
}

pub(crate) fn set_interactive_runs(active_runs: usize) -> bool {
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    st.interactive_runs = active_runs;
    st.reconcile();
    st.active()
}

/// 前端同步当前运行中的前台会话数量（PTY / 原生协议运行中），返回防睡眠是否处于生效态。
#[tauri::command]
pub async fn sleep_guard_set_interactive(active_runs: usize) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || set_interactive_runs(active_runs))
        .await
        .map_err(|e| format!("更新防睡眠状态失败: {e}"))
}

/// 查询当前防睡眠守卫是否正在生效（含后台定时/无头租约与前台运行会话）。
#[tauri::command]
pub async fn sleep_guard_active() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(is_active)
        .await
        .map_err(|e| format!("查询防睡眠状态失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refcount_balances_leases_and_interactive_runs() {
        // 清理可能残留状态，避免测试间互相干扰
        set_interactive_runs(0);
        assert!(!is_active());

        let lease1 = SleepLease::acquire();
        assert!(is_active());
        let lease2 = SleepLease::acquire();
        assert!(is_active());

        assert!(set_interactive_runs(2));
        drop(lease1);
        assert!(is_active());
        drop(lease2);
        // 仍有前台运行会话，保持防睡眠
        assert!(is_active());

        assert!(!set_interactive_runs(0));
        assert!(!is_active());
    }
}
