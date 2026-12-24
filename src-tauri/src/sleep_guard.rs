//! 全应用引用计数防睡眠守卫（P1a K2，docs/design-expert-roster.md §23）：
//! - 只要有任一后台定时/无头运行（`SleepLease::acquire()`）或前端活跃交互会话（`sleep_guard_set_interactive`）在跑，
//!   系统空闲不自动睡眠；全部结束自动释放。
//! - 合盖与用户手动睡眠照常生效，也不会唤醒已睡眠电脑。
//! - macOS：全局共享单个 `/usr/bin/caffeinate -i -w <pid>` 子进程（Mesa 退出它随之退出）。
//! - Windows：由专用后台守护线程持有 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`，
//!   避免在 `spawn_blocking` 线程池随机线程上设置后泄漏或丢失。
//! - 用户可在 设置 → 通用 关掉，或只在插着电源时生效（`AwakePolicy`，2026-12-24）；选了只在插电时，
//!   有任务在跑期间每分钟看一次电源，拔了放开、插上再拦。
//! - 单元测试通过 `#[cfg(test)]` 跳过真实 OS 调用，只验证引用计数与状态翻转。

use std::sync::{Mutex, OnceLock};

#[cfg(all(windows, not(test)))]
use std::sync::{Arc, Condvar};

/// 什么时候拦空闲睡眠
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct AwakePolicy {
    pub while_running: bool,
    pub on_battery: bool,
}

impl AwakePolicy {
    pub(crate) fn from_settings(s: &crate::settings::AppSettingsDto) -> Self {
        Self {
            while_running: s.keep_awake.unwrap_or(true),
            on_battery: s.keep_awake_on_battery.unwrap_or(true),
        }
    }

    pub(crate) fn current() -> Self {
        Self::from_settings(&crate::settings::read_current())
    }

    fn allows(self, on_battery: bool) -> bool {
        self.while_running && (self.on_battery || !on_battery)
    }

    /// 结果会不会随电源变：不会就不用去问系统
    fn depends_on_power(self) -> bool {
        self.while_running && !self.on_battery
    }

    /// 按现在的电源算，要不要拦
    pub(crate) fn allows_now(self) -> bool {
        self.allows(self.depends_on_power() && on_battery_power())
    }
}

/// 电源多久看一次
#[cfg(not(test))]
const POWER_POLL: std::time::Duration = std::time::Duration::from_secs(60);

/// 现在是不是在用电池。台式机、读不出来都按插着电源算（宁可照常保持唤醒）
fn on_battery_power() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
        let mut st: SYSTEM_POWER_STATUS = unsafe { std::mem::zeroed() };
        unsafe { GetSystemPowerStatus(&mut st) != 0 && st.ACLineStatus == 0 }
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = crate::process::background_command("/usr/bin/pmset");
        cmd.args(["-g", "batt"]).stdin(std::process::Stdio::null());
        cmd.output()
            .map(|o| pmset_says_battery(&String::from_utf8_lossy(&o.stdout)))
            .unwrap_or(false)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        false
    }
}

/// `pmset -g batt` 首行：`Now drawing from 'Battery Power'` / `'AC Power'`
#[cfg(any(target_os = "macos", test))]
fn pmset_says_battery(out: &str) -> bool {
    out.lines().next().is_some_and(|l| l.contains("'Battery Power'"))
}

struct GuardState {
    leases: usize,
    interactive_runs: usize,
    policy: AwakePolicy,
    on_battery: bool,
    /// 看电源的线程在不在
    #[cfg(not(test))]
    watching_power: bool,
    #[cfg(all(target_os = "macos", not(test)))]
    caffeinate: Option<std::process::Child>,
    #[cfg(all(windows, not(test)))]
    win_keeper: Option<(Arc<(Mutex<bool>, Condvar)>, std::thread::JoinHandle<()>)>,
}

impl GuardState {
    fn new(policy: AwakePolicy) -> Self {
        Self {
            leases: 0,
            interactive_runs: 0,
            policy,
            on_battery: false,
            #[cfg(not(test))]
            watching_power: false,
            #[cfg(all(target_os = "macos", not(test)))]
            caffeinate: None,
            #[cfg(all(windows, not(test)))]
            win_keeper: None,
        }
    }

    fn running(&self) -> bool {
        self.leases > 0 || self.interactive_runs > 0
    }

    fn active(&self) -> bool {
        self.running() && self.policy.allows(self.on_battery)
    }

    /// 有任务在跑且结果取决于电源时，先看一眼电源，并让看电源的线程跑着
    #[cfg(not(test))]
    fn refresh_power(&mut self) {
        if !(self.running() && self.policy.depends_on_power()) {
            return;
        }
        self.on_battery = on_battery_power();
        if !self.watching_power {
            self.watching_power = std::thread::Builder::new()
                .name("mesa-power-watch".into())
                .spawn(watch_power)
                .is_ok();
        }
    }

    fn reconcile(&mut self) {
        #[cfg(not(test))]
        self.refresh_power();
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
    STATE.get_or_init(|| {
        #[cfg(not(test))]
        let policy = AwakePolicy::current();
        #[cfg(test)]
        let policy = AwakePolicy { while_running: true, on_battery: true };
        Mutex::new(GuardState::new(policy))
    })
}

/// 每分钟按电源重算一次；没有任务在跑、或结果不再取决于电源就退出
#[cfg(not(test))]
fn watch_power() {
    loop {
        std::thread::sleep(POWER_POLL);
        let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
        if !(st.running() && st.policy.depends_on_power()) {
            st.watching_power = false;
            return;
        }
        st.reconcile();
    }
}

/// 设置改了：正在跑的任务当场按新设置来
pub(crate) fn set_policy(policy: AwakePolicy) {
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    st.policy = policy;
    st.reconcile();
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

#[cfg(test)]
fn is_active() -> bool {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_decides_whether_running_tasks_keep_awake() {
        let mut st = GuardState::new(AwakePolicy { while_running: true, on_battery: true });
        assert!(!st.active(), "没有任务在跑，不拦");
        st.leases = 1;
        assert!(st.active());
        st.on_battery = true;
        assert!(st.active(), "默认用电池也拦");

        st.policy = AwakePolicy { while_running: true, on_battery: false };
        assert!(!st.active());
        st.on_battery = false;
        assert!(st.active(), "插上电源又拦住");

        st.policy = AwakePolicy { while_running: false, on_battery: true };
        assert!(!st.active(), "总开关关了一律不拦");
        assert!(!st.policy.depends_on_power(), "总开关关着就不用看电源");
    }

    #[test]
    fn policy_reads_settings_and_defaults_to_on() {
        let on = AwakePolicy { while_running: true, on_battery: true };
        assert_eq!(AwakePolicy::from_settings(&Default::default()), on);
        let s = crate::settings::AppSettingsDto { keep_awake_on_battery: Some(false), ..Default::default() };
        assert_eq!(AwakePolicy::from_settings(&s), AwakePolicy { on_battery: false, ..on });
    }

    #[test]
    fn pmset_first_line_tells_power_source() {
        assert!(pmset_says_battery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t63%; discharging"));
        assert!(!pmset_says_battery("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged"));
        assert!(!pmset_says_battery(""));
    }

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
