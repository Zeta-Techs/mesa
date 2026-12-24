//! 登录时启动（设置 → 通用，2026-12-24）：在系统的登录启动项里登记 Mesa，只写 / 只删自己这一条。
//! - Windows：`HKCU\…\CurrentVersion\Run` 的 `Mesa` 值。任务管理器「启动应用」里禁用后这个值还在，
//!   另有 `StartupApproved\Run` 的同名值记着禁用，两处合起来才是真实状态。
//! - macOS：`~/Library/LaunchAgents/com.ccode.dev.login.plist`，登录时用 `open` 打开应用包——走 LaunchServices，
//!   系统「重新打开窗口」已经把 Mesa 叫起来时不会再开第二个。只写文件、不 `launchctl load`，下次登录才生效。
//! - Linux：`$XDG_CONFIG_HOME/autostart/com.ccode.dev.desktop`。
//! 真实状态在系统里，不写 settings.json：用户在系统设置里删了，这里就显示为关。
//! 开发版与正式版身份不同，不登记，免得把构建目录里的程序设成登录启动。

use serde::Serialize;

const RELEASE_IDENTIFIER: &str = "com.ccode.dev";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStartDto {
    pub enabled: bool,
    /// 这份 Mesa 不能登记的原因；空 = 可以开关
    pub unavailable: Option<String>,
}

fn status_of(identifier: &str) -> LoginStartDto {
    if identifier != RELEASE_IDENTIFIER {
        return LoginStartDto { enabled: false, unavailable: Some("开发版不登记登录启动，请在正式版里开".into()) };
    }
    match sys::target() {
        Ok(target) => LoginStartDto { enabled: sys::enabled(&target), unavailable: None },
        Err(why) => LoginStartDto { enabled: false, unavailable: Some(why) },
    }
}

#[tauri::command]
pub async fn login_start_status(app: tauri::AppHandle) -> Result<LoginStartDto, String> {
    let identifier = app.config().identifier.clone();
    tauri::async_runtime::spawn_blocking(move || status_of(&identifier))
        .await
        .map_err(|e| format!("读取登录启动状态失败: {e}"))
}

#[tauri::command]
pub async fn login_start_set(app: tauri::AppHandle, enabled: bool) -> Result<LoginStartDto, String> {
    let identifier = app.config().identifier.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let before = status_of(&identifier);
        if let Some(why) = before.unavailable {
            return Err(why);
        }
        if enabled {
            sys::enable(&sys::target()?)?;
        } else {
            sys::disable()?;
        }
        let after = status_of(&identifier);
        if after.enabled != enabled {
            return Err("系统没有保存这项设置，请在系统的登录启动项里检查".into());
        }
        Ok(after)
    })
    .await
    .map_err(|e| format!("设置登录启动失败: {e}"))?
}

/// 任务管理器 / 系统设置里的启用标记：首字节偶数 = 启用，奇数 = 用户禁用；没有记录 = 启用
#[cfg(any(windows, test))]
fn startup_approved(raw: Option<&[u8]>) -> bool {
    raw.and_then(|b| b.first()).is_none_or(|b| b % 2 == 0)
}

#[cfg(any(target_os = "macos", test))]
fn launch_agent_plist(app_bundle: &str) -> String {
    let path = app_bundle.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>{RELEASE_IDENTIFIER}.login</string>
	<key>AssociatedBundleIdentifiers</key>
	<string>{RELEASE_IDENTIFIER}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/bin/open</string>
		<string>{path}</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
</dict>
</plist>
"#
    )
}

/// 可执行文件所在的应用包（`…/Mesa.app`）。隔离区里随机路径下的那份下次登录就不在了，不能登记
#[cfg(any(target_os = "macos", test))]
fn app_bundle_of(exe: &str) -> Result<String, String> {
    if exe.contains("/AppTranslocation/") {
        return Err("请先把 Mesa 移到「应用程序」文件夹再打开".into());
    }
    exe.rfind(".app/Contents/")
        .map(|i| exe[..i + 4].to_string())
        .ok_or_else(|| "这份 Mesa 不在应用包里，不能登记登录启动".to_string())
}

#[cfg(any(target_os = "linux", test))]
fn desktop_entry(exe: &str) -> String {
    let mut quoted = String::with_capacity(exe.len() + 2);
    for c in exe.chars() {
        if matches!(c, '"' | '`' | '$' | '\\') {
            quoted.push('\\');
        }
        quoted.push(c);
    }
    // 桌面项里的 % 是占位符，字面的要写两个；反斜杠还要过一遍字符串转义
    let quoted = quoted.replace('\\', "\\\\").replace('%', "%%");
    format!("[Desktop Entry]\nType=Application\nName=Mesa\nExec=\"{quoted}\"\nX-GNOME-Autostart-enabled=true\n")
}

#[cfg(windows)]
mod sys {
    use windows_sys::Win32::System::Registry::{
        RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_BINARY, RRF_RT_REG_SZ,
    };

    /// 登录启动项的两个子键：Run 记命令行，StartupApproved 记用户在任务管理器里的开关
    struct Keys<'a> {
        run: &'a str,
        approved: &'a str,
    }
    const SYSTEM: Keys = Keys {
        run: r"Software\Microsoft\Windows\CurrentVersion\Run",
        approved: r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
    };
    const NAME: &str = "Mesa";
    const ERROR_FILE_NOT_FOUND: u32 = 2;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    fn read(subkey: &str, flags: u32) -> Option<Vec<u8>> {
        let (key, name) = (wide(subkey), wide(NAME));
        let mut buf = vec![0u8; 4096];
        let mut size = buf.len() as u32;
        let rc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ptr(),
                flags,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut size,
            )
        };
        (rc == 0).then(|| {
            buf.truncate(size as usize);
            buf
        })
    }

    fn delete(subkey: &str) -> Result<(), String> {
        let (key, name) = (wide(subkey), wide(NAME));
        match unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) } {
            0 | ERROR_FILE_NOT_FOUND => Ok(()),
            rc => Err(format!("写不进系统的登录启动项（错误码 {rc}）")),
        }
    }

    /// 登记的命令行：路径里有空格，要带引号
    pub fn target() -> Result<String, String> {
        let exe = std::env::current_exe().map_err(|e| format!("找不到 Mesa 自己的位置: {e}"))?;
        Ok(format!("\"{}\"", exe.display()))
    }

    pub fn enabled(target: &str) -> bool {
        enabled_in(&SYSTEM, target)
    }

    pub fn enable(target: &str) -> Result<(), String> {
        enable_in(&SYSTEM, target)
    }

    pub fn disable() -> Result<(), String> {
        delete(SYSTEM.run)
    }

    fn enabled_in(keys: &Keys, target: &str) -> bool {
        let Some(raw) = read(keys.run, RRF_RT_REG_SZ) else { return false };
        let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        let value = String::from_utf16_lossy(&units);
        value.trim_end_matches('\0').to_lowercase() == target.to_lowercase()
            && super::startup_approved(read(keys.approved, RRF_RT_REG_BINARY).as_deref())
    }

    fn write(subkey: &str, kind: u32, data: &[u8]) -> Result<(), String> {
        let (key, name) = (wide(subkey), wide(NAME));
        let rc = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ptr(),
                kind,
                data.as_ptr().cast(),
                data.len() as u32,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(format!("写不进系统的登录启动项（错误码 {rc}）"))
        }
    }

    fn enable_in(keys: &Keys, target: &str) -> Result<(), String> {
        let data: Vec<u8> = wide(target).into_iter().flat_map(u16::to_le_bytes).collect();
        write(keys.run, REG_SZ, &data)?;
        // 之前在任务管理器里禁用过：清掉那条记录才会真的启动
        delete(keys.approved)
    }

    /// 在自己的临时子键里走一遍，不碰真正的登录启动项
    #[cfg(test)]
    #[test]
    fn registry_round_trip() {
        use windows_sys::Win32::System::Registry::{RegDeleteTreeW, REG_BINARY};
        let root = format!(r"Software\com.ccode.dev.test-{}", std::process::id());
        let (run, approved) = (format!(r"{root}\Run"), format!(r"{root}\Approved"));
        let keys = Keys { run: &run, approved: &approved };
        let target = "\"C:\\程序 Files\\Mesa\\Mesa.exe\"";

        let before = enabled_in(&keys, target);
        let turned_on = enable_in(&keys, target).map(|()| enabled_in(&keys, target));
        let moved = enabled_in(&keys, "\"D:\\Mesa.exe\"");
        let blocked = write(&approved, REG_BINARY, &[3, 0, 0, 0]).map(|()| enabled_in(&keys, target));
        let again = enable_in(&keys, target).map(|()| enabled_in(&keys, target));
        let turned_off = delete(&run).map(|()| enabled_in(&keys, target));
        let twice = delete(&run);
        // 先清干净再断言，失败也不留东西
        unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(&root).as_ptr()) };

        assert!(!before);
        assert_eq!(turned_on, Ok(true));
        assert!(!moved, "登记的是别的位置，不算开着");
        assert_eq!(blocked, Ok(false), "任务管理器里禁用");
        assert_eq!(again, Ok(true), "重新打开会清掉禁用记录");
        assert_eq!(turned_off, Ok(false));
        assert_eq!(twice, Ok(()), "本来就没有也算关成功");
    }
}

#[cfg(not(windows))]
mod sys {
    use std::path::PathBuf;

    #[cfg(target_os = "macos")]
    fn entry_path() -> Result<PathBuf, String> {
        let home = crate::dirs::home_dir().ok_or("找不到家目录")?;
        Ok(home.join("Library/LaunchAgents").join(format!("{}.login.plist", super::RELEASE_IDENTIFIER)))
    }

    #[cfg(not(target_os = "macos"))]
    fn entry_path() -> Result<PathBuf, String> {
        let config = crate::dirs::config_dir().ok_or("找不到配置目录")?;
        Ok(config.join("autostart").join(format!("{}.desktop", super::RELEASE_IDENTIFIER)))
    }

    /// 登记文件的内容：内容对得上才算开着，换了安装位置会显示为关
    pub fn target() -> Result<String, String> {
        let exe = std::env::current_exe().map_err(|e| format!("找不到 Mesa 自己的位置: {e}"))?;
        #[cfg(target_os = "macos")]
        {
            Ok(super::launch_agent_plist(&super::app_bundle_of(&exe.to_string_lossy())?))
        }
        #[cfg(not(target_os = "macos"))]
        {
            // AppImage 每次挂载到不同的临时目录，要登记它本身的位置
            let exe = std::env::var_os("APPIMAGE").map(PathBuf::from).unwrap_or(exe);
            Ok(super::desktop_entry(&exe.to_string_lossy()))
        }
    }

    pub fn enabled(target: &str) -> bool {
        entry_path().ok().and_then(|p| std::fs::read_to_string(p).ok()).is_some_and(|s| s == target)
    }

    pub fn enable(target: &str) -> Result<(), String> {
        let path = entry_path()?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("写不进系统的登录启动项: {e}"))?;
        }
        std::fs::write(&path, target).map_err(|e| format!("写不进系统的登录启动项: {e}"))
    }

    pub fn disable() -> Result<(), String> {
        match std::fs::remove_file(entry_path()?) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("删不掉登录启动项: {e}")),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dev_builds_never_register() {
        for id in ["com.ccode.dev.hmr", "com.ccode.dev.sandbox"] {
            let s = status_of(id);
            assert!(!s.enabled);
            assert!(s.unavailable.is_some(), "{id}");
        }
    }

    #[test]
    fn task_manager_disable_mark_is_honored() {
        assert!(startup_approved(None), "没有记录就是启用");
        assert!(startup_approved(Some(&[2, 0, 0, 0])));
        assert!(startup_approved(Some(&[6, 0, 0, 0])));
        assert!(!startup_approved(Some(&[3, 0, 0, 0, 1, 2])), "任务管理器里禁用");
        assert!(startup_approved(Some(&[])));
    }

    #[test]
    fn launch_agent_opens_the_bundle_and_escapes_path() {
        let p = launch_agent_plist("/Applications/A & B/Mesa.app");
        assert!(p.contains("<string>/usr/bin/open</string>\n\t\t<string>/Applications/A &amp; B/Mesa.app</string>"));
        assert!(p.contains("<string>com.ccode.dev.login</string>"));
        assert!(p.contains("<key>RunAtLoad</key>\n\t<true/>"));
    }

    #[test]
    fn app_bundle_is_found_and_translocated_copy_rejected() {
        assert_eq!(app_bundle_of("/Applications/Mesa.app/Contents/MacOS/ccode").as_deref(), Ok("/Applications/Mesa.app"));
        assert!(app_bundle_of("/private/var/folders/x/AppTranslocation/ID/d/Mesa.app/Contents/MacOS/ccode").is_err());
        assert!(app_bundle_of("/Users/me/target/release/ccode").is_err());
    }

    #[test]
    fn desktop_entry_quotes_exec() {
        assert!(desktop_entry("/opt/My Apps/Mesa.AppImage").contains("\nExec=\"/opt/My Apps/Mesa.AppImage\"\n"));
        assert!(desktop_entry("/a$b/100%/m").contains("\nExec=\"/a\\\\$b/100%%/m\"\n"));
    }
}
