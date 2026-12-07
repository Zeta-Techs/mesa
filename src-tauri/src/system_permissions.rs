//! 系统级隐私权限探测、原生授权拉起与系统设置直达跳转（2026-12-07）：
//!
//! - 统一覆盖 Mesa 会用到的系统权限：麦克风（语音口述）、语音识别（macOS 实时转文字）、
//!   录屏与系统录音（随手抓屏）、辅助功能（抓屏顺带读取目标窗口文字）、自动化（外部终端/EndNote）、系统通知；
//! - 只读探测一律走非阻塞系统 API，绝不静默弹窗；
//! - macOS 拉起麦克风/语音识别原生授权框前必须确认主包 Info.plist 含有对应 UsageDescription 键，
//!   避免未打包的 dev 二进制触发 TCC `SIGABRT` 闪退，缺失时直接跳对应系统设置页；
//! - 测试态严禁触碰系统授权弹窗或外部系统设置窗口。

use serde::Serialize;

pub const ALL_PERMISSION_KINDS: &[&str] = &[
    "microphone",
    "speech",
    "screen_recording",
    "accessibility",
    "automation",
    "notifications",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemPermissionItemDto {
    pub kind: String,
    /// `"granted" | "denied" | "not_determined" | "restricted" | "on_demand" | "not_needed" | "unsupported"`
    pub status: String,
    /// 当前运行环境是否可安全弹出原生系统授权框（例如 macOS 已打包且尚未决定时为 true）
    pub can_request_in_app: bool,
    /// 当前平台是否支持一键跳转到对应系统设置页
    pub can_open_settings: bool,
    /// 未打包开发态缺少 Info.plist 声明等场景下的简短说明（前端仅按需展示）
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemPermissionRequestResultDto {
    pub kind: String,
    pub status: String,
    pub prompted: bool,
    pub opened_settings: bool,
}

/// 纯逻辑：把权限项 + 平台名映射为系统设置深链 URL（单测可直接验证三平台表）
pub(crate) fn settings_url_for(kind: &str, platform: &str) -> Option<&'static str> {
    match platform {
        "macos" => match kind {
            "microphone" => {
                Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
            }
            "speech" => Some(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
            ),
            "screen_recording" => Some(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            ),
            "accessibility" => Some(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            ),
            "automation" => {
                Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Automation")
            }
            "notifications" => Some("x-apple.systempreferences:com.apple.preference.notifications"),
            _ => None,
        },
        "windows" => match kind {
            "microphone" => Some("ms-settings:privacy-microphone"),
            "speech" => Some("ms-settings:privacy-speech"),
            "notifications" => Some("ms-settings:notifications"),
            "screen_recording" | "accessibility" | "automation" => Some("ms-settings:privacy"),
            _ => None,
        },
        _ => None,
    }
}

pub(crate) fn current_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::SystemPermissionItemDto;
    use block2::RcBlock;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2_foundation::NSString;
    use std::ffi::c_void;
    use std::sync::mpsc;
    use std::time::Duration;

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {}

    #[link(name = "Speech", kind = "framework")]
    extern "C" {}

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
        static kAXTrustedCheckOptionPrompt: *const AnyObject;
    }

    /// 检查当前运行包 Info.plist 是否声明了指定隐私键。
    /// macOS TCC 规定：未声明对应 UsageDescription 时调用原生请求接口会直接 SIGABRT，
    /// 因此未打包的开发态（cargo run / tauri dev）必须先验键，缺键时改为跳系统设置。
    fn has_bundle_plist_key(key: &str) -> bool {
        if cfg!(test) {
            return false;
        }
        autoreleasepool(|_| unsafe {
            let Some(cls) = AnyClass::get(c"NSBundle") else {
                return false;
            };
            let bundle: *mut AnyObject = objc2::msg_send![cls, mainBundle];
            if bundle.is_null() {
                return false;
            }
            let ns_key = NSString::from_str(key);
            let val: *mut AnyObject = objc2::msg_send![bundle, objectForInfoDictionaryKey: &*ns_key];
            !val.is_null()
        })
    }

    pub(super) fn microphone_status() -> (&'static str, bool, Option<String>) {
        if cfg!(test) {
            return ("not_determined", false, None);
        }
        let status = autoreleasepool(|_| unsafe {
            let Some(cls) = AnyClass::get(c"AVCaptureDevice") else {
                return "unsupported";
            };
            let media = NSString::from_str("soun");
            let code: isize = objc2::msg_send![cls, authorizationStatusForMediaType: &*media];
            match code {
                0 => "not_determined",
                1 => "restricted",
                2 => "denied",
                3 => "granted",
                _ => "not_determined",
            }
        });
        let has_plist = has_bundle_plist_key("NSMicrophoneUsageDescription");
        let can_req = status == "not_determined" && has_plist;
        let note = if status != "granted" && !has_plist {
            Some("当前为热更新开发窗口，需在系统设置里给启动终端或已安装版 Mesa 授权".into())
        } else {
            None
        };
        (status, can_req, note)
    }

    pub(super) fn speech_status() -> (&'static str, bool, Option<String>) {
        if cfg!(test) {
            return ("not_determined", false, None);
        }
        let status = autoreleasepool(|_| unsafe {
            let Some(cls) = AnyClass::get(c"SFSpeechRecognizer") else {
                return "unsupported";
            };
            let code: isize = objc2::msg_send![cls, authorizationStatus];
            match code {
                0 => "not_determined",
                1 => "denied",
                2 => "restricted",
                3 => "granted",
                _ => "not_determined",
            }
        });
        let has_plist = has_bundle_plist_key("NSSpeechRecognitionUsageDescription");
        let can_req = status == "not_determined" && has_plist;
        let note = if status != "granted" && !has_plist {
            Some("热更新开发窗口未附带完整应用签名，请在系统设置里开启权限或使用已打包的 Mesa.app".into())
        } else {
            None
        };
        (status, can_req, note)
    }

    pub(super) fn screen_recording_status() -> &'static str {
        if cfg!(test) {
            return "not_determined";
        }
        if unsafe { CGPreflightScreenCaptureAccess() } {
            "granted"
        } else {
            "denied"
        }
    }

    pub(super) fn accessibility_status() -> &'static str {
        if cfg!(test) {
            return "not_determined";
        }
        if unsafe { AXIsProcessTrusted() } {
            "granted"
        } else {
            "denied"
        }
    }

    pub(super) fn check_one(kind: &str) -> SystemPermissionItemDto {
        match kind {
            "microphone" => {
                let (status, can_request_in_app, note) = microphone_status();
                SystemPermissionItemDto {
                    kind: kind.into(),
                    status: status.into(),
                    can_request_in_app,
                    can_open_settings: true,
                    note,
                }
            }
            "speech" => {
                let (status, can_request_in_app, note) = speech_status();
                SystemPermissionItemDto {
                    kind: kind.into(),
                    status: status.into(),
                    can_request_in_app,
                    can_open_settings: true,
                    note,
                }
            }
            "screen_recording" => {
                let status = screen_recording_status();
                SystemPermissionItemDto {
                    kind: kind.into(),
                    status: status.into(),
                    can_request_in_app: status != "granted",
                    can_open_settings: true,
                    note: None,
                }
            }
            "accessibility" => {
                let status = accessibility_status();
                SystemPermissionItemDto {
                    kind: kind.into(),
                    status: status.into(),
                    can_request_in_app: status != "granted",
                    can_open_settings: true,
                    note: None,
                }
            }
            "automation" => SystemPermissionItemDto {
                kind: kind.into(),
                status: "on_demand".into(),
                can_request_in_app: false,
                can_open_settings: true,
                note: None,
            },
            "notifications" => SystemPermissionItemDto {
                kind: kind.into(),
                status: "on_demand".into(),
                can_request_in_app: false,
                can_open_settings: true,
                note: None,
            },
            _ => SystemPermissionItemDto {
                kind: kind.into(),
                status: "unsupported".into(),
                can_request_in_app: false,
                can_open_settings: false,
                note: None,
            },
        }
    }

    /// 尝试触发原生系统授权弹窗；返回 `true` 表示确实发出了系统授权调用，`false` 表示无法弹窗应改跳系统设置
    pub(super) fn request_native_prompt(kind: &str) -> bool {
        if cfg!(test) {
            return false;
        }
        match kind {
            "microphone" => {
                let (status, can_req, _) = microphone_status();
                if status != "not_determined" || !can_req {
                    return false;
                }
                let (tx, rx) = mpsc::channel::<bool>();
                autoreleasepool(|_| unsafe {
                    let Some(cls) = AnyClass::get(c"AVCaptureDevice") else {
                        return;
                    };
                    let media = NSString::from_str("soun");
                    let block = RcBlock::new(move |granted: Bool| {
                        let _ = tx.send(granted.as_bool());
                    });
                    let _: () = objc2::msg_send![
                        cls,
                        requestAccessForMediaType: &*media,
                        completionHandler: &*block
                    ];
                });
                let _ = rx.recv_timeout(Duration::from_secs(30));
                true
            }
            "speech" => {
                let (status, can_req, _) = speech_status();
                if status != "not_determined" || !can_req {
                    return false;
                }
                let (tx, rx) = mpsc::channel::<isize>();
                autoreleasepool(|_| unsafe {
                    let Some(cls) = AnyClass::get(c"SFSpeechRecognizer") else {
                        return;
                    };
                    let block = RcBlock::new(move |auth: isize| {
                        let _ = tx.send(auth);
                    });
                    let _: () = objc2::msg_send![cls, requestAuthorization: &*block];
                });
                let _ = rx.recv_timeout(Duration::from_secs(30));
                true
            }
            "screen_recording" => {
                if screen_recording_status() == "granted" {
                    return false;
                }
                let _ = unsafe { CGRequestScreenCaptureAccess() };
                true
            }
            "accessibility" => {
                if accessibility_status() == "granted" {
                    return false;
                }
                autoreleasepool(|_| unsafe {
                    let yes: *mut AnyObject =
                        objc2::msg_send![objc2::class!(NSNumber), numberWithBool: true];
                    let dict: *mut AnyObject = objc2::msg_send![
                        objc2::class!(NSDictionary),
                        dictionaryWithObject: yes,
                        forKey: kAXTrustedCheckOptionPrompt
                    ];
                    let _ = AXIsProcessTrustedWithOptions(dict as *const c_void);
                });
                true
            }
            _ => false,
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn check_one_non_mac(kind: &str) -> SystemPermissionItemDto {
    let platform = current_platform_name();
    let can_open = settings_url_for(kind, platform).is_some();
    let status = match (platform, kind) {
        ("windows", "microphone" | "speech" | "notifications") => "on_demand",
        ("windows", "screen_recording" | "accessibility" | "automation") => "not_needed",
        (_, "screen_recording" | "accessibility" | "automation") => "not_needed",
        _ => "unsupported",
    };
    SystemPermissionItemDto {
        kind: kind.into(),
        status: status.into(),
        can_request_in_app: false,
        can_open_settings: can_open,
        note: None,
    }
}

fn check_one(kind: &str) -> SystemPermissionItemDto {
    #[cfg(target_os = "macos")]
    {
        mac::check_one(kind)
    }
    #[cfg(not(target_os = "macos"))]
    {
        check_one_non_mac(kind)
    }
}

fn open_settings_blocking(kind: &str) -> Result<bool, String> {
    let platform = current_platform_name();
    let Some(url) = settings_url_for(kind, platform) else {
        return Ok(false);
    };
    if cfg!(test) {
        return Ok(true);
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = crate::process::background_command("open");
        cmd.arg(url);
        let status = cmd
            .status()
            .map_err(|e| format!("无法打开系统设置：{e}"))?;
        if !status.success() {
            return Err("打开系统设置失败，请手动打开「系统设置 → 隐私与安全性」".into());
        }
        Ok(true)
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri_plugin_opener::open_url(url, None::<&str>)
            .map_err(|e| format!("无法打开系统设置：{e}"))?;
        Ok(true)
    }
}

/// 批量探测 Mesa 会用到的系统权限状态（纯只读、非阻塞、不弹窗）
#[tauri::command]
pub async fn check_system_permissions(
    kinds: Option<Vec<String>>,
) -> Result<Vec<SystemPermissionItemDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let targets: Vec<String> = match kinds {
            Some(list) if !list.is_empty() => list,
            _ => ALL_PERMISSION_KINDS.iter().map(|s| (*s).into()).collect(),
        };
        targets.into_iter().map(|k| check_one(&k)).collect()
    })
    .await
    .map_err(|e| format!("读取系统权限状态失败：{e}"))
}

/// 尝试弹出系统原生授权框；若当前平台/状态不可弹窗（如已拒绝或开发态无 plist），直接打开对应系统设置页
#[tauri::command]
pub async fn request_system_permission(
    kind: String,
) -> Result<SystemPermissionRequestResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let prompted = mac::request_native_prompt(&kind);
        #[cfg(not(target_os = "macos"))]
        let prompted = false;

        let opened_settings = if !prompted {
            open_settings_blocking(&kind)?
        } else {
            false
        };
        let latest = check_one(&kind);
        Ok(SystemPermissionRequestResultDto {
            kind,
            status: latest.status,
            prompted,
            opened_settings,
        })
    })
    .await
    .map_err(|e| format!("申请系统权限失败：{e}"))?
}

/// 直接跳转到对应隐私或通知的系统设置页面
#[tauri::command]
pub async fn open_system_permission_settings(kind: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || open_settings_blocking(&kind))
        .await
        .map_err(|e| format!("打开系统设置失败：{e}"))?
}

/// 在当前聚焦输入框直接触发系统原生听写（macOS 走 AppKit `startDictation:`，即「编辑 → 开始听写」同源引擎：
/// 支持 Apple 神经网络语音模型、自动标点，实时淡色字直接进输入框、停止自动恢复正文色）。
/// 非 macOS 或未命中响应链时返回 false，前端平滑回退到内置语音识别。
#[tauri::command]
pub async fn trigger_system_dictation(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        if cfg!(test) {
            return Ok(false);
        }
        tauri::async_runtime::spawn_blocking(move || {
            let (tx, rx) = std::sync::mpsc::channel::<bool>();
            let send_res = app.run_on_main_thread(move || {
                use objc2::runtime::{AnyObject, Bool};
                let handled = unsafe {
                    let ns_app: *mut AnyObject =
                        objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
                    if ns_app.is_null() {
                        false
                    } else {
                        let ok: Bool = objc2::msg_send![
                            ns_app,
                            sendAction: objc2::sel!(startDictation:),
                            to: std::ptr::null::<AnyObject>(),
                            from: std::ptr::null::<AnyObject>()
                        ];
                        ok.as_bool()
                    }
                };
                let _ = tx.send(handled);
            });
            if send_res.is_err() {
                return Ok(false);
            }
            Ok(rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap_or(false))
        })
        .await
        .map_err(|e| format!("拉起 macOS 系统听写失败：{e}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_urls_cover_macos_and_windows_and_reject_unknown() {
        assert_eq!(
            settings_url_for("microphone", "macos"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        );
        assert_eq!(
            settings_url_for("speech", "macos"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition")
        );
        assert_eq!(
            settings_url_for("screen_recording", "macos"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        );
        assert_eq!(
            settings_url_for("accessibility", "macos"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        );
        assert_eq!(
            settings_url_for("automation", "macos"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Automation")
        );
        assert_eq!(
            settings_url_for("notifications", "macos"),
            Some("x-apple.systempreferences:com.apple.preference.notifications")
        );

        assert_eq!(
            settings_url_for("microphone", "windows"),
            Some("ms-settings:privacy-microphone")
        );
        assert_eq!(
            settings_url_for("speech", "windows"),
            Some("ms-settings:privacy-speech")
        );
        assert_eq!(
            settings_url_for("notifications", "windows"),
            Some("ms-settings:notifications")
        );

        assert_eq!(settings_url_for("microphone", "linux"), None);
        assert_eq!(settings_url_for("unknown_kind", "macos"), None);
    }

    #[test]
    fn test_mode_never_touches_system_ui() {
        let items: Vec<SystemPermissionItemDto> =
            ALL_PERMISSION_KINDS.iter().map(|k| check_one(k)).collect();
        assert_eq!(items.len(), ALL_PERMISSION_KINDS.len());
        assert_eq!(open_settings_blocking("microphone").unwrap(), true);
        assert_eq!(open_settings_blocking("unknown").unwrap(), false);
    }
}
