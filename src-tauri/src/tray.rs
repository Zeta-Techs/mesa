//! 系统托盘：按 Agent 列出绑定，一点「设为全局」。不改启动栏默认。
//! 有 cc-switch 挡路时托盘不写盘，转到连接页弹二次确认（`tray:set-global` 事件）。

use crate::agent_specs;
use crate::global_config;
use crate::profiles::{AccountType, ProfileStore};
use crate::settings;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

pub(crate) const TRAY_ID: &str = "ccode-tray";

static COST_CACHE: Mutex<Option<(Instant, HashMap<String, Option<f64>>)>> = Mutex::new(None);

fn month_costs() -> HashMap<String, Option<f64>> {
    if let Ok(g) = COST_CACHE.lock() {
        if let Some((at, map)) = g.as_ref() {
            if at.elapsed() < Duration::from_secs(60) {
                return map.clone();
            }
        }
    }
    let map = crate::usage::month_cost_usd_by_gateway();
    if let Ok(mut g) = COST_CACHE.lock() {
        *g = Some((Instant::now(), map.clone()));
    }
    map
}

pub fn setup(app: &AppHandle) -> Result<(), String> {
    rebuild(app)
}

#[tauri::command]
pub async fn rebuild_tray(app: AppHandle) -> Result<(), String> {
    rebuild_and_wait(app).await
}

pub async fn rebuild_and_wait(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || rebuild(&app))
        .await
        .map_err(|e| format!("托盘刷新失败: {e}"))?
}

pub fn rebuild(app: &AppHandle) -> Result<(), String> {
    // Windows 启动时托盘在后台线程建（lib.rs），与前端触发的刷新可能同时跑：排队，免得两边都看到「还没有托盘」各建一个
    static REBUILD: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = REBUILD.lock().unwrap_or_else(|e| e.into_inner());
    let menu = build_menu(app)?;
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let icon = tray_icon(app)?;
    let app2 = app.clone();
    let builder = TrayIconBuilder::with_id(TRAY_ID).icon(icon);
    // 模板图：系统按菜单栏深浅自动着色，和其他菜单栏图标一样是单色
    #[cfg(target_os = "macos")]
    let builder = builder.icon_as_template(true);
    builder
        .tooltip("Mesa")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |_tray, event| {
            let id = event.id.0;
            handle_menu(&app2, &id);
        })
        // Windows 习惯双击托盘图标打开窗口（Mac 菜单栏图标没有双击事件）
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::DoubleClick { .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// macOS 菜单栏用单色模板图（源 `icons/source/mesa-tray-template.svg`，只认透明度）；
/// 其他平台托盘沿用应用图标，深浅由「应用图标」设置换（app_icon.rs）
#[cfg(target_os = "macos")]
fn tray_icon(_app: &AppHandle) -> Result<tauri::image::Image<'static>, String> {
    Ok(tauri::include_image!("icons/runtime/tray-template.png"))
}

#[cfg(not(target_os = "macos"))]
fn tray_icon(app: &AppHandle) -> Result<tauri::image::Image<'static>, String> {
    // cloned() 出来的 Image 仍借着 app，要拷出一份才能当 'static 返回（Windows CI 编译失败过）；
    // 写全路径：icon.to_owned() 会先命中 ToOwned（&Image → Image<'_>），不是 Image 自己的 to_owned
    app.default_window_icon()
        .map(|icon| tauri::image::Image::to_owned(icon.clone()))
        .ok_or_else(|| "无窗口图标，无法建托盘".to_string())
}

struct TrayCheckSpec {
    id: String,
    label: String,
    enabled: bool,
    checked: bool,
}

struct TrayAgentSubmenuSpec {
    agent: &'static str,
    display_name: &'static str,
    conflict_line: Option<String>,
    current_line: Option<String>,
    unsupported_hint: Option<&'static str>,
    stale_line: Option<String>,
    checks: Vec<TrayCheckSpec>,
}

struct TrayMenuSpec {
    desk_pet_enabled: bool,
    agents: Vec<TrayAgentSubmenuSpec>,
}

/// 复用 `drift_status` 已做完的磁盘比对结果，避免对同一条激活连接再跑一遍 `dry_run_matches`
fn cached_dry_run_from_drift(
    profile_id: &str,
    recorded_id: Option<&str>,
    drift_status: &str,
    external_match: Option<&str>,
) -> Option<bool> {
    if external_match == Some(profile_id) {
        return Some(true);
    }
    if external_match.is_none() && recorded_id == Some(profile_id) {
        if drift_status == "matches" {
            return Some(true);
        }
        if drift_status == "drifted" {
            return Some(false);
        }
    }
    None
}

/// 纯数据准备阶段：全部磁盘/SQLite 比对在后台线程一口气做完，再统一交给 Tauri 切主线程建菜单，
/// 避免边扫描磁盘边反复跨线程构造单个菜单项。
fn prepare_menu_spec(store: &ProfileStore) -> TrayMenuSpec {
    let profiles = store.list().unwrap_or_default();
    let settings = settings::read_current();
    let active = settings.active_global_profiles.unwrap_or_default();
    let costs = month_costs();
    let rate = settings.rate_usd_cny.filter(|r| *r > 0.0).unwrap_or(7.2);
    let switchers = crate::dirs::home_dir()
        .map(|h| global_config::other_switchers_present(&h))
        .unwrap_or_default();

    let mut agents = Vec::new();
    for spec in agent_specs::all_agent_specs() {
        let agent = spec.id;
        let list: Vec<_> = profiles
            .iter()
            .filter(|p| p.agent == agent)
            .cloned()
            .collect();
        if list.is_empty() {
            continue;
        }
        let set_global_ok = matches!(spec.set_global, crate::agent_specs::SetGlobalCap::Supported);
        // 已在连接页确认过「以后不再提醒」的 Agent 托盘直接写，不再挂挡路首行
        let conflict = set_global_ok
            && global_config::set_global_conflict_message(agent).is_some()
            && !crate::settings::global_conflict_acked(agent);
        let recorded = active.get(agent).cloned();
        let drift = global_config::drift_status(store, agent);
        let drifted = drift.status == "drifted";
        let external_match = drift.active_profile_id.clone();
        let effective_recorded = external_match.as_deref().or(recorded.as_deref());
        let mut dry_any_ok = false;
        let mut dry_failed = false;
        let mut checks = Vec::with_capacity(list.len());
        for p in &list {
            let agy_api_only_launch = p.agent == "agy" && p.account_type != AccountType::Official;
            // 官方账号能 dry-run 的（Codex：只改几行）同样按磁盘比对出勾选；
            // 已由 drift_status 比对过的激活连接直接复用结果，避免二次读盘
            let matched = if set_global_ok && !agy_api_only_launch {
                cached_dry_run_from_drift(
                    &p.id,
                    recorded.as_deref(),
                    &drift.status,
                    external_match.as_deref(),
                )
                .or_else(|| global_config::dry_run_matches(store, p))
            } else {
                None
            };
            match matched {
                Some(true) => dry_any_ok = true,
                Some(false) => dry_failed = true,
                None => {}
            }
            // 用户在 Codex 客户端里切到 Mesa 已知连接时，dry-run 完整计划可能因辅助项未同步而返回 false，
            // 但 drift.active_profile_id 已准确认出当前生效的连接，这里同步勾选
            let ext_hit = external_match.as_deref() == Some(p.id.as_str());
            if ext_hit {
                dry_any_ok = true;
            }
            let checked = matched == Some(true)
                || ext_hit
                || (matched.is_none() && effective_recorded == Some(p.id.as_str()));
            let mut label = if p.slot_missing && p.account_type != AccountType::Official {
                format!("{}（缺槽）", p.name)
            } else if agy_api_only_launch {
                format!("{}（仅官方账号可设为全局）", p.name)
            } else {
                p.name.clone()
            };
            if drifted && effective_recorded == Some(p.id.as_str()) {
                label.push_str("（已被外部修改）");
            }
            let enabled = set_global_ok && !p.slot_missing && !agy_api_only_launch;
            checks.push(TrayCheckSpec {
                id: format!("bind:{}", p.id),
                label,
                enabled,
                checked,
            });
        }

        let current_line = effective_recorded.and_then(|pid| {
            list.iter().find(|x| x.id == pid).map(|p| {
                let cost_txt = p
                    .gateway_id
                    .as_deref()
                    .and_then(|gid| costs.get(gid).copied().flatten())
                    .map(|usd| format!(" · 网关近 30 天 ¥{:.1}", usd * rate))
                    .unwrap_or_default();
                format!("当前：{}{cost_txt}", p.name)
            })
        });
        let unsupported_hint = match spec.set_global {
            crate::agent_specs::SetGlobalCap::Unsupported(reason) if !set_global_ok => Some(reason),
            _ => None,
        };
        let stale_msg = if set_global_ok && !dry_any_ok && dry_failed {
            Some(stale_line(&switchers))
        } else {
            None
        };
        agents.push(TrayAgentSubmenuSpec {
            agent,
            display_name: spec.display_name,
            conflict_line: conflict.then(|| conflict_line(&switchers)),
            current_line,
            unsupported_hint,
            stale_line: stale_msg,
            checks,
        });
    }

    TrayMenuSpec {
        desk_pet_enabled: settings.desk_pet_enabled.unwrap_or(false),
        agents,
    }
}

fn build_menu(app: &AppHandle) -> Result<Menu<tauri::Wry>, String> {
    let store = app.state::<ProfileStore>();
    let spec = prepare_menu_spec(&store);

    let show = MenuItem::with_id(app, "show", "打开 Mesa", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let capture = MenuItem::with_id(app, "screen-capture", "随手抓一屏进对话", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit =
        MenuItem::with_id(app, "quit", "退出 Mesa", true, None::<&str>).map_err(|e| e.to_string())?;
    let sep = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;

    // 桌宠开关（2026-11-09）：勾上在桌面上显示小桌，与设置 → 通用「桌宠」同一项
    let pet = CheckMenuItem::with_id(
        app,
        "desk-pet",
        "在桌面上显示小桌",
        true,
        spec.desk_pet_enabled,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<tauri::Wry>>> =
        vec![Box::new(show), Box::new(capture), Box::new(pet)];

    for ag in spec.agents {
        let mut sub_items: Vec<Box<dyn tauri::menu::IsMenuItem<tauri::Wry>>> = Vec::new();
        if let Some(line_txt) = ag.conflict_line {
            let line = MenuItem::with_id(
                app,
                format!("conflict:{}", ag.agent),
                line_txt,
                true,
                None::<&str>,
            )
            .map_err(|e| e.to_string())?;
            sub_items.push(Box::new(line));
        }
        if let Some(cur_txt) = ag.current_line {
            let status = MenuItem::with_id(
                app,
                format!("cur:{}", ag.agent),
                cur_txt,
                false,
                None::<&str>,
            )
            .map_err(|e| e.to_string())?;
            sub_items.push(Box::new(status));
        }
        if let Some(reason) = ag.unsupported_hint {
            let hint = MenuItem::with_id(
                app,
                format!("hint:{}", ag.agent),
                reason,
                false,
                None::<&str>,
            )
            .map_err(|e| e.to_string())?;
            sub_items.push(Box::new(hint));
        } else if let Some(stale_txt) = ag.stale_line {
            let hint = MenuItem::with_id(
                app,
                format!("stale:{}", ag.agent),
                stale_txt,
                false,
                None::<&str>,
            )
            .map_err(|e| e.to_string())?;
            sub_items.push(Box::new(hint));
        }
        for c in ag.checks {
            let item = CheckMenuItem::with_id(
                app,
                c.id,
                c.label,
                c.enabled,
                c.checked,
                None::<&str>,
            )
            .map_err(|e| e.to_string())?;
            sub_items.push(Box::new(item));
        }
        let refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> =
            sub_items.iter().map(|b| b.as_ref()).collect();
        let sub = Submenu::with_id_and_items(
            app,
            format!("ag:{}", ag.agent),
            ag.display_name,
            true,
            &refs,
        )
        .map_err(|e| e.to_string())?;
        items.push(Box::new(sub));
    }

    items.push(Box::new(sep));
    items.push(Box::new(quit));
    let refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> =
        items.iter().map(|b| b.as_ref()).collect();
    Menu::with_items(app, &refs).map_err(|e| e.to_string())
}

fn show_main(app: &AppHandle) {
    crate::window_close::show_main(app);
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayGlobalRequest {
    agent: String,
    profile_id: Option<String>,
}

/// 托盘挡路后转交连接页：打开窗口，profile_id 有值时前端弹该连接的「设为全局」确认。
fn open_connections(app: &AppHandle, agent: &str, profile_id: Option<String>) {
    show_main(app);
    let _ = app.emit(
        "tray:set-global",
        TrayGlobalRequest {
            agent: agent.to_string(),
            profile_id,
        },
    );
}

fn handle_menu(app: &AppHandle, id: &str) {
    if id == "show" {
        show_main(app);
        return;
    }
    if id == "screen-capture" {
        crate::screen_capture::trigger_from_tray(app.clone());
        return;
    }
    if id == "desk-pet" {
        let on = !settings::read_current().desk_pet_enabled.unwrap_or(false);
        if let Err(e) = settings::set_desk_pet_enabled(on) {
            crate::logbuf::record("warn", "desk-pet", &format!("托盘开关没存上: {e}"));
        }
        // 放后台：这里在主线程，建窗本身要主线程，同步锁也不能在主线程上等
        crate::desk_pet::sync_in_background(app.clone());
        // 设置页开着时跟着刷新
        let _ = app.emit_to("main", "desk-pet:hidden", ());
        return;
    }
    if id == "quit" {
        // 关窗口只是藏到后台，退出走退出确认（还有对话在跑时先问）
        crate::window_close::request_quit(app);
        return;
    }
    if let Some(agent) = id.strip_prefix("conflict:") {
        open_connections(app, agent, None);
        return;
    }
    let Some(bind_id) = id.strip_prefix("bind:") else {
        return;
    };
    let bind_id = bind_id.to_string();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let store = app.state::<ProfileStore>();
        if let Ok(p) = store.get(&bind_id) {
            // Codex 官方账号也要改 config.toml 顶层，与 cc-switch 抢同一行，一样挡
            if (p.account_type != AccountType::Official
                || global_config::official_global_is_patch(&p.agent))
                && global_config::set_global_conflict_message(&p.agent).is_some()
                && !crate::settings::global_conflict_acked(&p.agent)
            {
                // 托盘不替人过二次确认：不写盘，转到连接页弹确认。
                // 重绘把 macOS 点击自带的勾选翻转撤回来
                crate::logbuf::record(
                    "info",
                    "tray",
                    &format!(
                        "{} 设为全局「{}」被挡（检测到别的配置切换工具），已转到连接页确认，未写文件",
                        p.agent, p.name
                    ),
                );
                let _ = crate::tray::rebuild_and_wait(app.clone()).await;
                open_connections(&app, &p.agent, Some(p.id.clone()));
                return;
            }
        }
        // 托盘不展示复检结果，写完即返回
        let result =
            global_config::apply_profile_global(app.clone(), store, bind_id, Some(false)).await;
        // 成功或失败都重绘：失败时勾选态不能停在错误项上
        let _ = crate::tray::rebuild_and_wait(app.clone()).await;
        if let Err(e) = result {
            crate::logbuf::record("error", "tray", &e);
            let _ = app
                .notification()
                .builder()
                .title("Mesa 设为全局失败")
                .body(e)
                .show();
        }
    });
}

/// 挡路首行：本机装着别家切换工具（cc-switch / magpie），或（只有 Codex）config.toml 里留着 cc-switch 的渠道。
fn conflict_line(switchers: &[&str]) -> String {
    if switchers.is_empty() {
        "config.toml 里有 cc-switch 的渠道 · 在 Mesa 里设为全局…".to_string()
    } else {
        format!("本机装了 {} · 在 Mesa 里设为全局…", switchers.join("、"))
    }
}

/// 外改提示：装着别家切换工具时点名它；比对只知道文件变了，不知道是谁改的，所以说「多半」。
fn stale_line(switchers: &[&str]) -> String {
    if switchers.is_empty() {
        "全局文件已在 Mesa 外改过".to_string()
    } else {
        format!("全局文件已在 Mesa 外改过，多半是 {}", switchers.join(" 或 "))
    }
}

/// 托盘提示行：有文件被外改（Some(false)）且没有仍匹配的绑定才显示。
/// None（官方 / dry-run 失败）不算「外改」。
#[cfg(test)]
fn show_stale_hint(matches: &[Option<bool>]) -> bool {
    let any_live = matches.iter().any(|m| *m == Some(true));
    let any_diverged = matches.iter().any(|m| *m == Some(false));
    !any_live && any_diverged
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_hint_only_when_files_diverged() {
        assert!(!show_stale_hint(&[Some(true), Some(false)]));
        assert!(show_stale_hint(&[Some(false), None]));
        assert!(!show_stale_hint(&[None, None]));
        assert!(!show_stale_hint(&[Some(true)]));
    }

    #[test]
    fn hint_lines_name_switchers_only_when_present() {
        assert!(conflict_line(&["cc-switch"]).contains("本机装了 cc-switch"));
        assert!(conflict_line(&["cc-switch", "magpie"]).contains("本机装了 cc-switch、magpie"));
        assert!(conflict_line(&[]).contains("config.toml"));
        assert!(stale_line(&["magpie"]).ends_with("多半是 magpie"));
        assert!(stale_line(&["cc-switch", "magpie"]).ends_with("多半是 cc-switch 或 magpie"));
        assert!(!stale_line(&[]).contains("多半"));
    }

    #[test]
    fn drift_result_reuses_active_profile_match_without_hiding_others() {
        assert_eq!(cached_dry_run_from_drift("p1", Some("p1"), "matches", None), Some(true));
        assert_eq!(cached_dry_run_from_drift("p1", Some("p1"), "drifted", None), Some(false));
        assert_eq!(cached_dry_run_from_drift("p2", Some("p1"), "matches", None), None);
        assert_eq!(cached_dry_run_from_drift("p2", Some("p1"), "matches", Some("p2")), Some(true));
        assert_eq!(cached_dry_run_from_drift("p1", Some("p1"), "never_written", None), None);
    }
}
