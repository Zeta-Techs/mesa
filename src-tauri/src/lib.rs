use tauri::{Emitter, Manager};

mod about;
mod conflict_hint;
mod desk_pet;
mod file_window;
pub use mesa_session_parse::dirs;
mod attach_grants;
mod agent_dispatch;
mod agent_dispatch_git;
mod agent_specs;
mod cli_verified;
mod client_open;
mod app_icon;
mod feedback;
mod agents;
mod agy_readonly;
mod ai;
mod direct_agent;
mod direct_llm;
mod artifacts;
mod citation;
mod cli_permission;
mod clipboard;
mod terminal_replay;
mod ccode_home;
mod coding;
mod combo;
mod config_dump;
mod cli_setup;
mod config_editor;
mod connection_form;
mod connection_snippet;
mod custom_runtime;
mod dep_check;
mod diagnostics;
mod drift;
mod effect_preview;
mod fonts;
mod fs_tree;
mod gateway_store;
mod git_exec;
mod git_exemptions;
mod git_info;
mod global_config;
mod grok_login;
mod handoff;
mod net;
pub use net::ensure_crypto_provider;
pub(crate) use mesa_session_parse::util;
mod relay;
mod relay_brief;
mod relay_facts;
mod research_followup;
mod research_impact;
mod review_writeback;
mod session_builtin_tools;
mod hooks;
mod html_preview;
mod inbox_snapshot;
mod local_speech;
#[cfg(test)]
mod mirror_contracts_tests;
#[cfg(test)]
mod ts_bindings;

/// helper 出图子命令（`mesa_helper image …`）：Agent 经 MESA_IMAGE_TOOL 调用，返回退出码
pub fn helper_image(args: &[String]) -> i32 {
    image_gen::helper_image_cli(args)
}

/// helper 看一眼（`mesa_helper peek agents|runs|changes`）：Agent 经 MESA_PEEK_TOOL 调用，只读看同项目的其他工作，返回退出码
pub fn helper_peek(args: &[String]) -> i32 {
    peek::helper_peek_cli(args)
}

/// helper 查期刊影响因子 / 分区（`mesa_helper journal <papers/included.json>`）：检索技能经 MESA_JOURNAL_TOOL 调用，返回退出码
pub fn helper_journal(args: &[String]) -> i32 {
    journal_metrics::helper_journal_cli(args)
}

/// helper 科研做图（`mesa_helper svg-render --in 图纸.svg --out 图.png|图.pdf`）：Agent 经 MESA_FIGURE_TOOL 调用，返回退出码
pub fn helper_svg_render(args: &[String]) -> i32 {
    svg_render::helper_svg_render_cli(args)
}

/// helper 取 Codex 渠道密钥（`mesa_helper codex-token <网关 id>`）：Codex 渠道 `auth.command` 调用，返回退出码
pub fn helper_codex_token(args: &[String]) -> i32 {
    codex_continuity::helper_token_cli(args)
}

/// helper 按连接启动 CLI（`mesa_helper launch <连接 ID 或名称> [-- <CLI 参数…>]`）：外部终端不开 Mesa 现取密钥直接跑
pub fn helper_launch(args: &[String]) -> i32 {
    agents::helper_launch_cli(args)
}

/// helper 原生模式的 stdio 桥（`mesa_helper stdio-bridge -- <CLI> <参数…>`）：PTY 里起它，它连回 Mesa、把协议模式 CLI 的
/// 标准输入输出接过去（stdio_bridge.rs，docs/design-chat-native-mode.md）
pub fn helper_stdio_bridge(args: &[String]) -> i32 {
    stdio_bridge::helper_stdio_bridge_cli(args)
}

/// helper 项目助手专属只读/提议 MCP Server（`mesa_helper assistant-mcp --project <path> [--proposals <file>]`）
pub fn helper_assistant_mcp(args: &[String]) -> i32 {
    assistant_mcp::helper_mcp_cli(args)
}

/// helper 负责人私聊商量收口出开工卡信号（`mesa_helper kickoff-ready --project <path> --step <name>`）
pub fn helper_kickoff_ready(args: &[String]) -> i32 {
    project_group::helper_kickoff_ready_cli(args)
}

/// helper 负责人私聊提议任务卡信号（`mesa_helper propose-task --project <path> --step <name> --title … --task …`）
pub fn helper_propose_task(args: &[String]) -> i32 {
    project_group::helper_propose_task_cli(args)
}

/// helper 负责人提上游补料单（`mesa_helper rework --to <上游步骤> --topic … --reason …`）
pub fn helper_rework(args: &[String]) -> i32 {
    delegation::helper_rework_cli(args)
}
/// helper 多栏协作桌跨栏收发与指挥（`mesa_helper desk list|read|send …`）
pub fn helper_desk(args: &[String]) -> i32 {
    desk_broker::helper_desk_cli(args)
}
mod codex_continuity;
mod delegation;
mod desk_broker;
mod unified_delivery;
mod experts;
mod reviewer;
mod sleep_guard;
mod login_start;
mod stdio_bridge;
mod image_gen;
mod image_gen_chat;
mod peek;
mod grant;
mod svg_render;
mod project_mail;
mod project_assistant;
mod project_group;
mod owner_inbox;
mod assistant_state;
mod assistant_mcp;
mod consult;
mod ask_aside;
mod fan_out;
mod feishu;
mod guest_share;
mod mobile_workbench;

mod capability_golden;
// 只供测试核对「哪个 agent × 哪个键按什么政策写」，不驱动写入，正式构建不编译
#[cfg(test)]
mod capability_manifest;
mod download_inbox;
mod endnote;
mod gateway_balance;
mod inst_access;
mod journal_metrics;
mod library_attach;
mod lit_watch;
mod logbuf;
mod main_window;
#[cfg(target_os = "macos")]
mod mac_fullscreen;
mod mcp;
mod mcp_blender;
mod mcp_browser;
mod model_aliases;
mod model_registry;
mod models;
pub(crate) use mesa_session_parse::paths;
mod pdf;
mod office_view;
mod docx_comments;
mod phone_drop;
mod portwatch;
mod pricing;
mod process;
mod profile_validation;
mod profiles;
mod project_memory;
mod projects;
mod project_upgrade;
mod agent_instructions;
mod prompts;
mod provider_id;
mod pty;
mod pty_encode;
mod pty_input;
mod term_query;
mod title_status;
mod program_status;
mod chat_channel;
mod context_breakdown;
mod auto_compact;
mod reader;
mod research_quality;
mod candidate_checks;
mod recovery_tickets;
mod research_record;
mod sci_diff;
mod figure_evidence;
mod research_export;
mod research_profile;
mod local_stats;
mod research_tools;
mod review_contract;
mod route_check;
mod runs;
mod scan_persist;
mod runtime;
mod scheduler;
mod followup;
pub mod background_core;
pub mod host_jobs;
mod session_search;
mod session_slim;
mod session_transfer;
mod sessions;
mod settings;
#[cfg(unix)]
mod shell_env;
mod sheet_preview;
mod skills;
mod storage;
mod subscription_quota;
mod official_accounts;
mod official_quota;
mod official_cli;
mod official_login;
mod screen_capture;
mod session_secrets;
mod system_permissions;
mod task_drafts;
mod main_chat_receipts;
mod main_chat_actions;
mod main_chat_handoff;
mod review_records;
mod outline_claim_decisions;
mod task_review;
mod tray;
mod ui_zoom;
mod uninstall;
mod updater;
mod usage;
mod watch_review;
mod win_snap;
mod window_close;
mod step_loop;
mod file_versions;
mod turn_checkpoints;
mod workspaces;
mod help_requests;
mod schedule_events;
mod task_packs;
mod internal_sessions;
mod ws_settings;
mod zotero;

/// 退出收尾只做一次：正常退出（ExitRequested）与应用更新安装前（prepare_app_exit）共用
static EXIT_STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static EXIT_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 退出前收尾：停后台捕获、关终端、关聊天旁路服务（Mac 上 Codex app-server 自成进程组，
/// 不收就成孤儿）、停手机收件；后台捕获线程最多等 5 秒
fn shutdown_for_exit(app: &tauri::AppHandle) {
    process::shutdown_captures();
    app.state::<pty::PtyManager>().shutdown();
    chat_channel::shutdown_all();
    phone_drop::shutdown();
    desk_broker::shutdown();
    feishu::shutdown();
    mobile_workbench::shutdown();
    official_login::shutdown();
    session_secrets::shutdown();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while process::capture_count() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    EXIT_READY.store(true, std::sync::atomic::Ordering::Release);
}

/// 应用更新安装前先收尾。更新后的重启（relaunch → request_restart）会无视 prevent_exit，
/// Windows 上更新插件拉起安装包后直接 process::exit——两条路都等不到 ExitRequested 里的收尾线程
#[tauri::command]
async fn prepare_app_exit(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        host_jobs::begin_app_change()?;
        if let Err(e) = background_core::stop_for_exit() {
            let _ = host_jobs::end_app_change();
            return Err(e);
        }
        Ok::<_, String>(())
    }).await.map_err(|error| error.to_string())??;
    if EXIT_STARTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return Ok(()); // 已在收尾（正常退出进行中或已收过）
    }
    tauri::async_runtime::spawn_blocking(move || shutdown_for_exit(&app))
        .await
        .map_err(|e| format!("退出收尾失败: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 从访达 / 程序坞打开时环境是 launchd 给的最小一份，以下几步都必须在起任何线程之前：
    // 先把 launchd 默认 256 的软文件描述符上限抬到 10240（防多工作区并发 git 撞 EMFILE，见 process::raise_nofile_limit），
    // 再补 UTF-8 的 LANG（shell 也要看到它，见 process::ensure_utf8_locale），
    // 再读一次登录 shell 的环境（conda、Homebrew、PATH 顺序与终端一致，凭据不带，见 shell_env），
    // 去掉继承的 conda「已激活」状态，子进程的 shell 才会重新激活（见 shell_env::clear_conda_activation），
    // 最后把 shell PATH 里没有的候选目录补在末尾兜底（见 agents::extend_process_path）
    #[cfg(target_os = "macos")]
    process::raise_nofile_limit();
    #[cfg(target_os = "macos")]
    process::ensure_utf8_locale();
    #[cfg(unix)]
    shell_env::import_login_shell_env();
    #[cfg(unix)]
    shell_env::clear_conda_activation();
    #[cfg(unix)]
    agents::extend_process_path();
    net::ensure_crypto_provider();
    diagnostics::start_process_monitor();
    let builder = tauri::Builder::default();
    // 单实例（Windows / Linux）：关窗收进托盘后再从开始菜单 / 桌面打开，会起第二个进程、托盘出两个图标，
    // 两份进程还会抢同一批配置与终端。第二次打开只把已开的主窗口叫回来，自己退出。必须是第一个插件。
    // macOS 不挂：访达 / 程序坞打开同一个 .app 由系统交给已开的进程（RunEvent::Reopen），本就只有一份；
    // 那边的插件按 identifier 在临时目录建套接字，会挡住同 identifier 的第二开发实例与打包沙盒（environment.md）
    #[cfg(any(windows, target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        window_close::show_main(app);
    }));
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // 应用自更新（tauri-plugin-updater）+ 安装后重启（tauri-plugin-process）
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // 长任务 OS 通知（注意力跃迁：工作中→待确认/已完成，窗口未聚焦时）
        .plugin(tauri_plugin_notification::init())
        // 产物文件 OS 级拖出（v3.97：把 to-fetch.ris / PDF 从产物核验清单直接拖进 Zotero 等外部应用；
        // WebView 的 HTML5 拖拽出不了窗口，必须走系统拖拽会话）
        .plugin(tauri_plugin_drag::init())
        // 本地 HTML 预览页走自己的协议与 CSP，脚本在不透明源沙箱里跑（html_preview.rs）
        .register_uri_scheme_protocol(html_preview::SCHEME, |_ctx, request| {
            html_preview::serve(&request)
        })
        .manage(profiles::ProfileStore::new().expect("初始化 ProfileStore 失败"))
        .manage(pty::PtyManager::default())
        // 内置技能种子：启动时把库里没有的内置技能补进去（幂等，不覆盖用户已有同名技能）
        .setup(|app| {
            // 主窗口最先建（配置里 create:false）：Windows 建窗即无标题栏，见 main_window.rs
            project_group::mark_process_started();
            main_window::create(app)?;
            // 聊天层旁路：清上次崩溃留下的旁路目录；改为每次启动注入的几家，收回以前写进全局配置的 hooks
            chat_channel::prune_on_startup();
            mcp_browser::prune_old_captures();
            office_view::prune_old_doc_visuals();
            session_secrets::prune_stale_files();
            hooks::migrate_launch_injected();
            // Windows 普通 shell 标签的目录记录文件：上次崩溃 / 强杀没删成的清掉
            pty::purge_cwd_track_files();
            // 旧版 Antigravity 托管多号（复制凭据、切号写钥匙串、自己刷新令牌）2026-12-01 撤下：删快照库、清残留引用（幂等）
            official_accounts::retire_agy_snapshots(&app.state::<profiles::ProfileStore>());
            match runs::reconcile_stale_runs_detail() {
                // 锁还被上一个实例没退干净的进程占着的，30 秒后再收一次
                Ok((_, busy)) => runs::reconcile_busy_later(busy, std::time::Duration::from_secs(30)),
                Err(e) => logbuf::record("warn", "runs", &format!("收口上次未完成 Run 失败: {e}")),
            }
            std::thread::spawn(host_jobs::reconcile_on_startup);
            if let Err(e) = skills::seed_builtin_skills() {
                logbuf::record("warn", "skills", &format!("内置技能播种失败: {e}"));
            }
            if let Err(e) = task_packs::seed_builtin_adversarial_review_pack() {
                logbuf::record("warn", "task_packs", &format!("内置双模型对抗会审模板播种失败: {e}"));
            }
            // 定时雷达：60s tick 调度，启动首 tick 自动补跑关闭期间漏掉的任务
            tauri::async_runtime::spawn_blocking(|| {
                if let Err(error) = background_core::start_if_enabled() { logbuf::record("error", "background", &error); }
            });
            scheduler::start_scheduler(Some(app.handle().clone()));
            // 内部对话保留期清理：开机两分钟后起，每天至多一次（设置页可关 / 改天数）
            internal_sessions::spawn_auto_cleanup();
            // 补扫上次异常退出/60s 内退出留下的临时启动包装器与覆盖层（后台不阻塞）
            std::thread::spawn(agents::sweep_stale_launch_artifacts_at_startup);
            // 一次性清理旧库中已停写的 run.output 冗余行（后台不阻塞，空表零写锁秒退）
            std::thread::spawn(runs::prune_legacy_run_output_at_startup);
            // 启动后台回收已归档/孤儿工作区遗留的验收快照并去重活跃工作区跨快照副本
            std::thread::spawn(workspaces::prune_stale_delivery_reviews_at_startup);
            // 启动后台清理历史遗留哈希锁与已完结运行租约（仅 try_lock 成功且超 24 小时才删）
            std::thread::spawn(|| {
                storage::prune_stale_locks_at_startup();
                runs::prune_stale_run_leases_at_startup();
            });
            // 启动后台每日至多一次清理已删会话留下的孤儿全文索引并整理 FTS5 分片（不缩搜索范围）
            std::thread::spawn(session_search::prune_orphans_at_startup);
            // 公共模型能力库：没下过或超过 14 天就后台下一次（失败不打扰，连接页 ⋯ 照旧能手动下）
            model_registry::spawn_auto_refresh();
            // 期刊指标表：没下过或距上次检查超 14 天有新版时后台静默同步（失败不打扰，界面照旧能手动更新或导入本地 CSV）
            journal_metrics::spawn_auto_refresh(app.handle().clone());
            // 收货监听：启动即恢复（盘上登记在重启前留下的也要有人接）
            download_inbox::ensure_watcher_at_startup(app.handle());
            // 飞书机器人：开着就在后台连上长连接（读配置也在后台线程）
            feishu::start_at_setup(app.handle().clone());
            // 手机工作台（127.0.0.1 本地加密 PWA 服务）：开着就按配置自启
            mobile_workbench::start_at_setup(app.handle().clone());
            // 桌宠：设置里开着就建小窗（desk_pet.rs）
            desk_pet::setup(app.handle());
            // 托盘菜单要逐个连接比对磁盘配置并读近 30 天汇总（含 SQLite 与多份 CLI 配置）。
            // 三平台统一放后台线程建，避免 setup 阶段阻塞主线程与首屏窗口出现；
            // 托盘与菜单项创建由 Tauri 自动切回主线程，app_icon::apply_saved 在 macOS 同样通过
            // run_on_main_thread 执行，tray::rebuild 内置静态互斥锁保证与前端手动刷新串行不重影。
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    if let Err(e) = tray::setup(&handle) {
                        logbuf::record("warn", "tray", &format!("托盘初始化失败: {e}"));
                    }
                    // 托盘建好后再挂：非 macOS 应用图标外观要连托盘一起换
                    app_icon::apply_saved(&handle);
                });
            }
            // Windows 老用户：已开的精确注意力钩子若还是旧版内联写法（从不生效），后台换成新写法；
            // 之后（三平台）给开着的 Gemini 钩子补上名字（hooks::refresh_gemini_hook_name）
            #[cfg(windows)]
            std::thread::spawn(|| {
                hooks::migrate_legacy_windows_hooks();
                hooks::refresh_gemini_hook_name();
            });
            #[cfg(not(windows))]
            std::thread::spawn(hooks::refresh_gemini_hook_name);
            // Codex 全局模型目录（Mesa 自己的文件）跟着本机官方模型表刷新；helper 拷贝换成这一版
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    codex_continuity::refresh_on_startup(&handle.state::<profiles::ProfileStore>());
                });
            }
            // macOS 菜单栏：应用子菜单带 About 面板（版权 / 许可入口）。set_menu 会
            // 整体替换默认菜单——编辑子菜单的复制粘贴等预置项必须显式带上，否则
            // 文本框的系统快捷键全失灵。仅 macOS：Windows 无菜单栏惯例。
            // v3.259 起按 HIG 补命令覆盖：设置/命令面板归 app 菜单，窗口/帮助子菜单，
            // 菜单事件经 "menu:action" 转给前端（App.tsx 监听）。
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{
                    AboutMetadata, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder,
                };
                let about = PredefinedMenuItem::about(
                    app.handle(),
                    None,
                    Some(AboutMetadata {
                        name: Some("Mesa".into()),
                        copyright: Some("Copyright 2026 泽塔前沿科技（杭州）有限公司".into()),
                        credits: Some(
                            "按 Apache-2.0 开源；第三方组件与字体许可见 设置 → 关于 → 开源许可。\n\
                             设计参考 cc-switch / waveterm / VS Code"
                                .into(),
                        ),
                        ..Default::default()
                    }),
                )?;
                let settings_item = MenuItemBuilder::with_id("settings", "设置…")
                    .accelerator("CmdOrCtrl+Comma")
                    .build(app)?;
                let palette_item = MenuItemBuilder::with_id("palette", "命令面板")
                    .accelerator("CmdOrCtrl+K")
                    .build(app)?;
                // 预置 quit() 直接走系统 terminate:，不经 ExitRequested——退出确认与收尾全被跳过。
                // 自建一项：⌘Q 走 window_close::request_quit（关窗口只藏起来后，这是主要的退出路径）
                let quit_item = MenuItemBuilder::with_id("quit", "退出 Mesa")
                    .accelerator("CmdOrCtrl+Q")
                    .build(app)?;
                let app_menu = SubmenuBuilder::new(app, "Mesa")
                    .item(&about)
                    .separator()
                    .item(&settings_item)
                    .item(&palette_item)
                    .separator()
                    .services()
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .item(&quit_item)
                    .build()?;
                // 文件 → 新对话（2026-10-24，HIG：常用命令进菜单；⌘N 与侧栏「新对话」同一出口）。
                // 加速键写死 ⌘N（同命令面板 ⌘K 先例）：设置页改了绑定，菜单这一条照旧
                let new_chat_item = MenuItemBuilder::with_id("new-chat", "新对话")
                    .accelerator("CmdOrCtrl+N")
                    .build(app)?;
                // 文件 → 关闭对话（2026-10-26 用户定）：⌘W 关正看着的这段对话，同浏览器 / VS Code 关标签。
                // 原先 ⌘W 是「关闭窗口」，顺手一按整个应用没了——关窗口改 ⇧⌘W（下方窗口菜单）。
                // 只发事件，前端判断：不在运行页 / 没开着对话时什么也不做（不退回关窗口）
                let close_chat_item = MenuItemBuilder::with_id("close-chat", "关闭对话")
                    .accelerator("CmdOrCtrl+W")
                    .build(app)?;
                let file_menu = SubmenuBuilder::new(app, "文件")
                    .item(&new_chat_item)
                    .item(&close_chat_item)
                    .build()?;
                let edit_menu = SubmenuBuilder::new(app, "编辑")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                // 预置 close_window() 的加速键固定 ⌘W，改不了键，只能自建一项：⇧⌘W，行为与红绿灯关窗相同
                // （走 CloseRequested：主窗口默认藏到后台，见 window_close.rs）
                let close_window_item = MenuItemBuilder::with_id("close-window", "关闭窗口")
                    .accelerator("CmdOrCtrl+Shift+W")
                    .build(app)?;
                let window_menu = SubmenuBuilder::new(app, "窗口")
                    .minimize()
                    .maximize()
                    .separator()
                    .fullscreen()
                    .separator()
                    .item(&close_window_item)
                    .build()?;
                let docs_item =
                    MenuItemBuilder::with_id("docs", "Mesa 文档").build(app)?;
                let feedback_item =
                    MenuItemBuilder::with_id("feedback", "反馈问题").build(app)?;
                let help_menu = SubmenuBuilder::new(app, "帮助")
                    .item(&docs_item)
                    .item(&feedback_item)
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .item(&app_menu)
                    .item(&file_menu)
                    .item(&edit_menu)
                    .item(&window_menu)
                    .item(&help_menu)
                    .build()?;
                app.set_menu(menu)?;
                // settings/palette/feedback 走事件桥交给前端（反馈开应用内表单）；文档直接系统 opener 打开
                app.on_menu_event(|app_handle, event| match event.id().as_ref() {
                    "settings" => {
                        let _ = app_handle.emit("menu:action", "settings");
                    }
                    "palette" => {
                        let _ = app_handle.emit("menu:action", "palette");
                    }
                    "new-chat" => {
                        let _ = app_handle.emit("menu:action", "new-chat");
                    }
                    "close-chat" => {
                        // ⌘W 在别的窗口（机构登录窗 inst-login 等）里照旧关那个窗口：那里没有对话，
                        // 不能把主窗口里正看着的那段关掉
                        let focused = app_handle
                            .webview_windows()
                            .into_values()
                            .find(|w| w.is_focused().unwrap_or(false));
                        match focused {
                            Some(w) if w.label() != "main" => {
                                let _ = w.close();
                            }
                            _ => {
                                let _ = app_handle.emit_to("main", "menu:action", "close-chat");
                            }
                        }
                    }
                    "quit" => window_close::request_quit(app_handle),
                    "close-window" => {
                        // 键盘焦点所在的窗口；取不到就关主窗口
                        let target = app_handle
                            .webview_windows()
                            .into_values()
                            .find(|w| w.is_focused().unwrap_or(false))
                            .or_else(|| app_handle.get_webview_window("main"));
                        if let Some(w) = target {
                            let _ = w.close();
                        }
                    }
                    "docs" => {
                        use tauri_plugin_opener::OpenerExt;
                        let _ = app_handle
                            .opener()
                            .open_url("https://github.com/Zeta-Techs/mesa", None::<&str>);
                    }
                    "feedback" => {
                        // 反馈走应用内表单（2026-10-12 拍板：不跳 GitHub）——
                        // 经事件桥开 FeedbackModal，与帮助菜单同一出口
                        let _ = app_handle.emit("menu:action", "feedback");
                    }
                    _ => {}
                });
            }
            // 配置里的 windowEffects 在建窗时就会套。这里再挂一次，兜住没带上的情况。
            if let Some(window) = app.get_webview_window("main") {
                // 界面缩放与最小窗口尺寸（ui_zoom.rs）：开机先套存下的缩放，首帧就是对的大小
                ui_zoom::apply(&window, settings::current_ui_zoom());
                // Windows：去掉原生标题栏，前端自绘拖拽区与窗口按钮（与 macOS Overlay 同构）。
                // 建窗时 main_window.rs 已去掉；这里兜住配置漏写 create:false、由 tauri 建窗的情况。
                #[cfg(target_os = "windows")]
                if let Err(e) = window.set_decorations(false) {
                    logbuf::record("warn", "window", &format!("原生标题栏未去掉: {e}"));
                }
                // 窗口外观必须先于材质定下来：macOS 材质是 NSVisualEffectView，
                // 底色由 NSAppearance 决定，不跟应用主题走。系统深色 + 应用浅色时材质本体
                // 是近黑的，浅色那层罩色压不住，四周缝与圆角处就渗黑边。
                //
                // 放在 set_effects 之前而不是之后：材质是按当前外观渲染的，先定外观再挂材质，
                // 首帧就是对的；反过来的话启动瞬间还会闪一下深色材质。
                // 跟随系统深浅时外观本就是系统的（前端把主题校正成同深浅的 twin），不强制
                if !settings::current_theme_follows_system() {
                    let light = settings::current_theme_is_light();
                    let appearance = if light {
                        tauri::utils::Theme::Light
                    } else {
                        tauri::utils::Theme::Dark
                    };
                    // Linux / macOS 上主题是应用级（不受 this window 局限，见 tauri Window::set_theme 文档），
                    // 保持单一主窗与 tray 的一致性正是我们要的。
                    if let Err(e) = window.set_theme(Some(appearance)) {
                        logbuf::record("warn", "window", &format!("窗口外观未挂上: {e}"));
                    }
                }

                // macOS 用菜单材质（Menu），不用 UnderWindowBackground（2026-10-23，对照 Codex 客户端）：
                // 后者只模糊不压色，全屏时整面都是桌面壁纸，彩色壁纸的色相直接透上来；
                // 菜单材质本身更实、饱和度压得低，壁纸只剩一层偏灰的明暗。必须与各份 tauri*.conf.json 同步。
                let effects = tauri::utils::config::WindowEffectsConfig {
                    effects: vec![
                        tauri::utils::WindowEffect::Menu,
                        tauri::utils::WindowEffect::Mica,
                    ],
                    state: Some(tauri::utils::WindowEffectState::FollowsWindowActiveState),
                    radius: None,
                    color: None,
                };
                if let Err(e) = window.set_effects(effects) {
                    logbuf::record("warn", "window", &format!("桌面磨砂未挂上: {e}"));
                }
                // WKWebView 即使窗口 transparent，网页层仍会铺实心底。
                // 关掉 drawsBackground，侧栏罩色才能透出桌面磨砂。
                #[cfg(target_os = "macos")]
                {
                    // 全屏切换一开始就告诉前端，壳的实心底跟着系统动画淡变（mac_fullscreen.rs）
                    mac_fullscreen::observe(&window);
                    let _ = window.with_webview(|webview| unsafe {
                        use objc2::runtime::AnyObject;
                        let wk = &*(webview.inner() as *mut AnyObject);
                        let no: *mut AnyObject = objc2::msg_send![
                            objc2::class!(NSNumber),
                            numberWithBool: false
                        ];
                        let key: *mut AnyObject = objc2::msg_send![
                            objc2::class!(NSString),
                            stringWithUTF8String: b"drawsBackground\0".as_ptr()
                        ];
                        let _: () = objc2::msg_send![wk, setValue: no, forKey: key];
                        let clear: *mut AnyObject = objc2::msg_send![
                            objc2::class!(NSColor),
                            clearColor
                        ];
                        let color_key: *mut AnyObject = objc2::msg_send![
                            objc2::class!(NSString),
                            stringWithUTF8String: b"underPageBackgroundColor\0".as_ptr()
                        ];
                        let _: () = objc2::msg_send![wk, setValue: clear, forKey: color_key];
                        eprintln!("[window] webview background cleared");
                    });
                    // 清底发生在首屏绘制前。WKWebView 随后还会自己铺一层不透明底，
                    // 晚一拍再清一次，侧栏罩色才能稳住透出的桌面。
                    let again = window.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(400));
                        let _ = again.with_webview(|webview| unsafe {
                            use objc2::runtime::AnyObject;
                            let wk = &*(webview.inner() as *mut AnyObject);
                            let no: *mut AnyObject = objc2::msg_send![
                                objc2::class!(NSNumber),
                                numberWithBool: false
                            ];
                            let key: *mut AnyObject = objc2::msg_send![
                                objc2::class!(NSString),
                                stringWithUTF8String: b"drawsBackground\0".as_ptr()
                            ];
                            let _: () = objc2::msg_send![wk, setValue: no, forKey: key];
                        });
                    });
                }
            }
            Ok(())
        })
        .on_webview_event(|_webview, event| {
            // 拖进窗口的文件登记为「用户交给 Mesa 的」，附件卡据此出缩略图（attach_grants.rs）
            if let tauri::WebviewEvent::DragDrop(drop) = event {
                attach_grants::grant_drop(drop);
            }
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drop) = event {
                attach_grants::grant_drop(drop);
            }
            // 主窗口关窗：默认藏到后台，设置改成直接退出时走退出确认（window_close.rs）。
            // 别的窗口（机构登录窗等）照常关
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    window_close::on_main_close_requested(window, api);
                }
            }
            if let tauri::WindowEvent::Destroyed = event {
                if window.label() == file_window::LABEL {
                    file_window::on_destroyed();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            profiles::list_profiles,
            profiles::create_profile,
            profiles::update_profile,
            profiles::delete_profile,
            profiles::profile_usage_refs,
            profiles::duplicate_profile,
            profiles::copy_profile_to_agent,
            profiles::import_profiles,
            profiles::export_gateways_v2,
            profiles::import_gateways_v2,
            profiles::list_gateways,
            profiles::save_gateway,
            profiles::delete_gateway,
            profiles::gateway_impact::inspect_gateway_consumers,
            profiles::gateway_impact::remove_gateway_with_options,
            profiles::bind_gateway,
            profiles::unbind_split_merge,
            profiles::clear_gateway_key,
            profiles::clear_gateway_wallet_token,
            combo::combo_surface,
            combo::combo_surface_for_gateway_batch,
            tray::rebuild_tray,
            window_close::quit_ack,
            window_close::quit_background_count,
            window_close::show_main_window,
            desk_pet::desk_pet_save_position,
            desk_pet::desk_pet_hide,
            desk_pet::desk_pet_open,
            file_window::file_viewer_open,
            file_window::file_viewer_state,
            file_window::file_viewer_is_open,
            window_close::confirm_quit,
            window_close::release_single_instance,
            app_icon::apply_app_icon,
            cli_permission::cli_default_permission,
            profile_validation::validate_profile,
            profile_validation::probe_gateway_slot,
            agents::detect_agents,
            agents::preview_launch_plan,
            effect_preview::preview_effect,
            agents::official_account_status,
            official_accounts::official_create_account,
            official_accounts::official_bindings_status,
            official_login::official_login_start,
            official_login::official_login_poll,
            official_login::official_login_send_input,
            official_login::official_login_cancel,
            grok_login::grok_login_check,
            grok_login::grok_logout,
            agents::clear_account_conflicts,
            agents::profile_terminal_command,
            agents::session_resume_command,
            agents::resume_external_terminal,
            agents::new_external_terminal,
            models::fetch_models,
            models::fetch_gateway_catalog,
            image_gen::image_gen_candidates,
            image_gen::image_gen_status,
            image_gen::image_gen_test,
            image_gen_chat::image_gen_chat_sync,
            image_gen_chat::image_gen_chat_set,
            image_gen_chat::image_gen_chat_calls,
            model_registry::model_db_status,
            model_registry::download_model_db,
            model_aliases::official_model_aliases,
            global_config::check_global_drift,
            global_config::preview_profile_global,
            global_config::apply_profile_global,
            global_config::validate_global_profile,
            global_config::global_drift_detail,
            global_config::forget_active_global,
            global_config::set_global_conflict,
            cli_verified::cli_verified_advanced,
            client_open::client_open_list,
            client_open::client_open_plan,
            client_open::client_open_launch,
            client_open::client_restart,
            global_config::restore_global_backup,
            cli_setup::cli_setup_overview,
            config_editor::config_files_read,
            config_editor::config_file_save,
            connection_snippet::connection_snippet_render,
            connection_snippet::connection_snippet_parse,
            global_config::gemini_use_api_key_auth,
            global_config::codex_client_continuity,
            global_config::fix_codex_client_continuity,
            global_config::has_global_backup,
            global_config::has_original_backup,
            global_config::restore_original_backup,
            pty::pty_spawn,
            pty::pty_spawn_custom,
            pty::pty_attach_lazy_tui,
            pty::pty_id_for_run,
            pty::pty_adopt_tab,
            runs::run_open_custom,
            runs::run_close,
            runs::run_cancel,
            runs::task_run_headless,
            runs::active_background_runs,
            runs::run_attach_session,
            artifacts::run_artifacts,
            runs::run_get,
            runs::run_list,
            runs::run_find,
            runs::task_goal_events,
            runs::task_get,
            runs::task_list,
            runs::task_create,
            runs::task_set_launch,
            runs::task_update,
            runs::task_delete,
            runs::task_unarchive,
            runs::task_purge_archived,
            runs::goal_storage::task_storage_review,
            runs::goal_storage::task_cleanup,
            runs::task_prepare_run,
            runs::task_input_estimate,
            runs::task_output_changes,
            runs::task_run_context,
            runs::task_freeze_turn,
            runs::task_freeze_large_outputs,
            projects::read_project_memory,
            project_memory::project_memory_read,
            project_memory::project_memory_for_ai,
            project_memory::project_memory_update,
            project_memory::lifecycle::project_memory_propose,
            project_memory::lifecycle::project_memory_resolve_candidate,
            project_memory::lifecycle::project_get_session_injection_backup,
            projects::read_acceptance_log,
            runs::task_adopt_outputs,
            runs::task_recover_outputs,
            custom_runtime::list_custom_runtimes,
            custom_runtime::save_custom_runtime,
            custom_runtime::delete_custom_runtime,
            coding::coding_upsert_lane,
            pty::shell_spawn,
            pty::pty_write,
            pty::pty_write_submit,
            pty::pty_report_terminal_colors,
            pty::pty_resize,
            pty::pty_kill,
            pty::terminal_link_target,
            clipboard::save_clipboard_image,
            screen_capture::capture_screen_context,
            system_permissions::check_system_permissions,
            system_permissions::request_system_permission,
            system_permissions::open_system_permission_settings,
            session_secrets::session_secret_set,
            session_secrets::session_secret_list,
            session_secrets::session_secret_remove,
            session_secrets::session_secret_clear_scope,
            guest_share::guest_share_list,
            guest_share::guest_share_preview_outbound,
            guest_share::guest_share_create,
            guest_share::guest_share_revoke,
            guest_share::guest_share_mark_comment,
            clipboard::read_clipboard_files,
            terminal_replay::save_terminal_replay,
            terminal_replay::load_terminal_replay,
            terminal_replay::drop_terminal_replay,
            terminal_replay::prune_terminal_replays,
            pty::pty_set_visible,
            pty::pty_subscribe,
            pty::pty_native_log,
            pty::pty_ack,
            pty::pty_get_cwd,
            pty::terminal_shell_options,
            pty::pty_cd,
            win_snap::window_show_snap_layouts,
            main_window::boot_window_painted,
            pty::pty_has_running_process,
            pty::pty_shell_busy,
            sessions::list_sessions,
            sessions::find_session,
            session_search::search_sessions,
            session_search::locate_session_matches,
            sessions::claim_session_for,
            sessions::claim_session_successor,
            sessions::release_session_claim,
            sessions::get_session_conversation_page,
            sessions::get_session_conversation_rest,
            sessions::subagent::get_subagent_conversation,
            sessions::session_file_sig,
            sessions::watch_session,
            sessions::unwatch_session,
            sessions::pin_session,
            sessions::unpin_session,
            sessions::set_session_meta,
            sessions::set_session_profile_command,
            sessions::session_resume_config,
            sessions::assign_session_task,
            sessions::claim_next_session_for_card,
            sessions::claim_next_session_for_step,
            sessions::set_session_step,
            sessions::delete_session,
            sessions::record_session_fork,
            internal_sessions::internal_sessions_stats,
            internal_sessions::cleanup_internal_sessions,
            sessions::delete_project_sessions,
            sessions::session_tail_state,
            sessions::session_permission_mode,
            sessions::export_session_markdown,
            sessions::session_image_bytes,
            session_slim::session_slim_inspect,
            session_slim::session_slim_apply,
            session_transfer::export_sessions,
            session_transfer::import_sessions_inspect,
            session_transfer::import_sessions_apply,
            handoff::handoff_targets,
            handoff::build_handoff_brief,
            handoff::list_legacy_briefs,
            handoff::mark_handoff,
            relay::relay_prepare,
            relay::relay_attach,
            relay::relay_options,
            relay::relay_segment,
            logbuf::get_app_log,
            logbuf::clear_app_log,
            logbuf::export_app_log,
            logbuf::log_event,
            diagnostics::export_diagnostics_bundle,
            diagnostics::preview_compact_diagnostics,
            diagnostics::export_compact_diagnostics_bundle,
            config_dump::export_effective_config,
            agent_specs::agent_capabilities,
            agent_specs::codex_win_sandbox_state,
            model_registry::model_capabilities,
            model_registry::list_model_capability_overrides,
            model_registry::set_model_capability_override,
            model_registry::clear_model_capability_override,
            mcp::list_mcp_servers,
            mcp::save_mcp_server,
            mcp::set_mcp_server_app,
            mcp::set_mcp_server_enabled,
            mcp::delete_mcp_server,
            mcp::check_mcp_server,
            mcp::check_all_mcp_servers,
            mcp::mcp_missing_env_refs,
            mcp::list_mcp_env_secrets,
            mcp::academic_mcp_login_status,
            mcp::mcp_oauth_status,
            mcp::discover_mcp_servers,
            mcp::import_mcp_from_agent,
            mcp::import_mcp_json,
            mcp::parse_mcp_json,
            mcp::mcp_command_path_status,
            mcp::resolve_mcp_command_fix,
            mcp::config_safety::preview_mcp_target_diff,
            mcp::config_safety::list_mcp_config_backups,
            mcp::config_safety::restore_mcp_config_backup,
            mcp::config_safety::export_mcp_server_template,
            mcp_blender::probe_blender_mcp_setup,
            mcp_browser::probe_browser_mcp_setup,
            mcp_browser::probe_node_mcp_setup,
            fs_tree::list_dir,
            fs_tree::read_file_preview,
            research_tools::research_tool_preflight,
            research_quality::research_source,
            research_quality::research_run_reproduce,
            research_quality::research_get_run,
            research_quality::research_read_run_file,
            research_quality::research_save_acceptance,
            research_quality::research_get_acceptance,
            research_quality::research_upstream_acceptances,
            research_record::research_checks_read,
            candidate_checks::candidate_verify_run,
            candidate_checks::probe_candidate_live,
            recovery_tickets::recovery_ticket_schedule,
            recovery_tickets::recovery_ticket_list,
            recovery_tickets::recovery_ticket_resolve,
            research_record::research_run_producer,
            research_export::research_record_read,
            research_export::research_export,
            research_export::research_delivery_manifest,
            research_export::research_verify_delivery_dir,
            research_profile::research_profile_read,
            research_profile::research_profile_context,
            research_profile::research_profile_update,
            research_profile::research_profile_set_inject,
            research_profile::research_profile_papers,
            research_profile::research_profile_suggestions,
            research_profile::research_profile_ignore,
            local_stats::local_stats_read,
            fs_tree::save_file_preview,
            fs_tree::watch_dir,
            fs_tree::unwatch_dir,
            fs_tree::watch_file,
            fs_tree::read_text_document,
            fs_tree::search_files,
            fs_tree::list_recent_files,
            fs_tree::existing_files,
            fs_tree::list_office_docs,
            fs_tree::open_in_system,
            fs_tree::reveal_in_folder,
            fs_tree::list_external_editors,
            fs_tree::open_in_external_editor,
            fs_tree::fs_create_dir,
            fs_tree::fs_create_file,
            fs_tree::fs_create_file_with_content,
            fs_tree::fs_save_as_file,
            fs_tree::fs_inspect_import_sources,
            fs_tree::fs_execute_material_import,
            fs_tree::fs_inspect_external_links,
            fs_tree::project_unlink_resource,
            fs_tree::project_relocate_resource,
            fs_tree::fs_inspect_path_move_impact,
            fs_tree::fs_apply_move_with_rewrites,
            fs_tree::fs_rename_path,
            fs_tree::fs_move_path,
            fs_tree::fs_duplicate_path,
            fs_tree::fs_import_paths,
            fs_tree::fs_delete_path,
            fs_tree::home_dir,
            fs_tree::default_project_parent,
            fs_tree::cloud_sync_provider,
            pdf::read_pdf_bytes,
            pdf::read_docx_bytes,
            pdf::file_stamp,
            pdf::grant_media_url,
            office_view::docx_features,
            docx_comments::docx_comments_import,
            office_view::slides_outline,
            office_view::office_converter,
            office_view::office_to_pdf,
            office_view::render_doc_visual_pages,
            office_view::peek_data_file,
            html_preview::html_preview_put,
            html_preview::html_preview_release,
            sheet_preview::read_sheet_preview,
            citation::check_citation_health,
            citation::cite_lookup,
            citation::evidence::cite_evidence,
            git_info::git_status,
            git_info::git_file_diff,
            git_info::git_file_hunks,
            git_info::apply_hunk,
            git_info::git_unstage_file,
            git_info::git_discard_file,
            git_info::git_image_pair,
            git_info::git_commit,
            git_info::git_push,
            git_info::git_list_branches,
            git_info::git_switch_branch,
            git_info::git_create_branch,
            git_info::git_branch_diff_summary,
            git_info::git_recent_commits,
            git_info::git_commit_files,
            git_info::git_scoped_file_diff,
            git_info::git_abort_merge,
            git_info::git_status_map,
            git_info::project_history,
            git_info::workspace_diff,
            git_info::workspace_file_diff,
            updater::update_agent,
            updater::update_agents_batch,
            updater::cancel_agent_update,
            updater::install_agent,
            updater::install_method_preview,
            updater::updater_write,
            updater::check_agent_updates,
            dep_check::check_dependencies,
            dep_check::install_dependency,
            fonts::font_status,
            fonts::install_font,
            workspaces::create_workspace,
            workspaces::list_workspaces,
            workspaces::archive_workspace,
            workspaces::restore_workspace,
            workspaces::delete_workspace,
            workspaces::workspace_env_for,
            workspaces::register_artifact,
            workspaces::read_artifacts_manifest,
            workspaces::workspace_health,
            workspaces::workspace_review_deliverables,
            workspaces::workspace_delivery_skip,
            workspaces::pending_artifact_checks,
            inbox_snapshot::app_inbox_snapshot,
            workspaces::list_human_task_states,
            workspaces::set_human_task_check,
            workspaces::clear_human_task_checks,
            workspaces::import_human_deliverable,
            help_requests::list_help_requests,
            help_requests::help_request_answer,
            help_requests::help_delivery_prepare,
            help_requests::help_delivery_take,
            help_requests::help_delivery_ack,
            background_core::background_core_status,
            background_core::background_core_set,
            background_core::background_core_active_runs,
            workspaces::write_review_notes,
            workspaces::workspace_drift,
            workspaces::workspace_repair_remount,
            workspaces::workspace_repair_main,
            workspaces::doctor::workspace_doctor,
            workspaces::doctor::workspace_doctor_fix,
            workspaces::workspace_relocate_repo,
            workspaces::workspace_mark_archived,
            workspaces::workspace_clean_record,
            workspaces::merge_workspace,
            workspaces::writing_gate::writing_draft_gate_read,
            workspaces::writing_gate::writing_draft_gate_save,
            workspaces::workspace_sync_base,
            workspaces::workspace_incoming,
            workspaces::workspace_unmerged_files,
            workspaces::workspace_conflict_content,
            workspaces::workspace_resolve_file,
            workspaces::workspace_finish_merge,
            workspaces::path_context,
            workspaces::create_pr,
            workspaces::list_repos,
            portwatch::list_listening_ports,
            portwatch::kill_port_process,
            ws_settings::workspace_settings,
            ws_settings::upsert_project_run_scripts,
            ws_settings::delete_project_run_script,
            projects::list_projects,
            projects::register_project,
            projects::inspect_project_dir,
            projects::relocate_project,
            projects::cleanup_empty_new_project_dir,
            projects::inspect_project_exit_status,
            projects::set_project_archived,
            projects::copy_project_to_dir,
            projects::move_project_dir,
            projects::preview_project_transfer_export,
            projects::export_project_transfer_bundle,
            projects::inspect_project_transfer_import,
            projects::apply_project_transfer_import,
            projects::set_project_default_agent,
            projects::set_project_default_profile,
            projects::set_project_default_preset,
            projects::get_project_default_presets,
            projects::set_project_agent_binding,
            projects::get_project_agent_binding,
            projects::remove_project,
            projects::delete_project_dir,
            projects::read_project_config,
            projects::project_set_session_injection,
            projects::read_project_status,
            projects::write_project_config,
            projects::update_step_skills,
            task_drafts::read_task_draft,
            projects::append_step_draft,
            projects::discover_resources,
            projects::ensure_git_repo,
            projects::commit_project_bootstrap,
            projects::commit_project_ledger,
            projects::write_workspace_task_md,
            projects::inspect_step_inputs,
            zotero::zotero_inspect,
            zotero::zotero_import,
            zotero::zotero_open_import,
            endnote::endnote_export_xml,
            endnote::endnote_library_choices,
            endnote::endnote_library_legacy,
            zotero::zotero_open_papers,
            projects::pdf_owner_project,
            projects::append_notes_excerpt,
            projects::append_project_clip,
            task_packs::list_task_packs,
            task_packs::save_task_pack,
            task_packs::delete_task_pack,
            task_packs::add_task_pack_to_project,
            task_packs::check_task_pack,
            task_packs::start_task_pack_draft,
            task_packs::list_task_pack_drafts,
            task_packs::check_task_pack_draft,
            task_packs::install_task_pack_draft,
            task_packs::discard_task_pack_draft,
            task_packs::export_task_pack,
            task_packs::normalize_pack_steps,
            project_mail::mail_list,
            project_mail::mail_take,
            project_mail::mail_requeue,
            project_mail::mail_send,
            project_mail::mail_watch_dirs,
            peek::coord::project_peer_coord_snapshot,
            project_assistant::mesa_error_record,
            project_assistant::assistant_log_read,
            project_assistant::assistant_log_clear,
            project_assistant::project_assistant_chat,
            project_assistant::project_assistant_cancel,
            project_assistant::assistant_missing_paths,
            project_group::project_group_overview,
            owner_inbox::owner_inbox_list,
            owner_inbox::owner_inbox_add,
            owner_inbox::owner_inbox_claim,
            owner_inbox::owner_inbox_release,
            delegation::delegation_read,
            delegation::delegation_write,
            delegation::delegation_activate_recommended,
            delegation::delegation_toggle_paused,
            reviewer::reviewer_read,
            reviewer::reviewer_run,
            reviewer::reviewer_set_auto,
            reviewer::reviewer_remember_rule,
            reviewer::reviewer_scan_figure_permits,
            reviewer::submission::reviewer_submission_read,
            reviewer::submission::reviewer_submission_run,
            reviewer::submission::reviewer_submission_decide,
            reviewer::submission::reviewer_submission_mark_unreceived,
            experts::experts_builtin_catalog,
            experts::experts_list,
            experts::experts_save,
            experts::experts_delete,
            experts::experts_import_file,
            experts::specialist_task_resolve,
            sleep_guard::sleep_guard_set_interactive,
            login_start::login_start_status,
            login_start::login_start_set,
            consult::consult_read,
            consult::consult_list,
            consult::consult_send,
            consult::consult_stop,
            consult::consult_retry,
            consult::consult_rename,
            consult::consult_existing_files,
            consult::consult_attach_session,
            consult::consult_record_adoption,
            ask_aside::chat_ask_aside,
            ask_aside::chat_ask_aside_cancel,
            ask_aside::aside_threads_load,
            ask_aside::aside_threads_save,
            ask_aside::aside_threads_delete,
            consult::consult_delete,
            project_assistant::assistant_log_append,
            project_assistant::assistant_mark_dispatched,
            project_assistant::assistant_claim_dispatch,
            project_assistant::assistant_resolve_dispatch_claim,
            project_assistant::assistant_guide_section,
            fan_out::fan_out_plan,
            fan_out::fan_out_done,
            task_packs::preview_task_pack_import,
            task_packs::install_task_pack_import,
            task_packs::discard_task_pack_import,
            project_assistant::project_file_map,
            project_assistant::assistant_open_dispatches,
            project_assistant::assistant_echo,
            assistant_state::assistant_project_brief,
            projects::ensure_scratch_dir,
            projects::apply_pipeline_template,
            projects::set_pipeline_opt_out,
            projects::set_work_mode,
            coding::coding_overview,
            coding::coding_create_worktree,
            coding::coding_remove_worktree,
            coding::coding_fetch,
            coding::coding_pull,
            coding::coding_push,
            coding::coding_merge_into_base,
            coding::coding_delete_branch,
            coding::coding_add_origin,
            coding::coding_open_desktop,
            coding::coding_open_pr,
            coding::git_is_repo,
            projects::fuse_card_into_draft,
            task_drafts::write_task_draft,
            task_drafts::task_draft_history,
            task_drafts::undo_task_draft,
            task_drafts::read_task_proposals,
            task_drafts::resolve_task_proposal,
            task_drafts::read_workspace_task_md,
            main_chat_receipts::record_main_chat_receipts,
            main_chat_receipts::list_main_chat_receipts,
            main_chat_receipts::main_chat_state_delta,
            main_chat_receipts::record_adoption_invite,
            main_chat_receipts::get_active_adoption_invite,
            main_chat_receipts::resolve_adoption_invite,
            main_chat_actions::main_chat_project_context,
            main_chat_actions::list_main_chat_action_cards,
            main_chat_actions::prepare_main_chat_action_execution,
            main_chat_actions::record_main_chat_action_outcome,
            main_chat_actions::dismiss_main_chat_action_card,
            main_chat_handoff::main_chat_handoff_items,
            research_impact::research_version_diff,
            research_impact::research_downstream_impact,
            research_followup::research_followup_create_chain,
            research_followup::research_followup_status,
            research_followup::research_followup_start_step,
            research_followup::research_followup_resolve_drift,
            research_followup::research_followup_validate_action,
            research_followup::research_followup_complete_check_step,
            research_followup::research_followup_stop_chain,
            review_records::read_review_record,
            review_records::record_review_version,
            review_records::upsert_review_annotation,
            review_records::update_review_annotations_batch,
            review_records::delete_review_annotation,
            review_records::mark_review_annotations_sent,
            outline_claim_decisions::outline_claim_decisions_read,
            outline_claim_decisions::outline_claim_decision_save,
            review_records::save_review_send_draft,
            projects::list_task_cards,
            projects::create_task_card,
            projects::rename_task_card,
            projects::delete_task_card,
            skills::list_skills,
            skills::set_skill_category,
            skills::set_skill_tags,
            skills::apply_skill,
            skills::delete_skill,
            skills::import_skills_from_dir,
            skills::import_skills_from_zip,
            skills::import_skills_from_github,
            skills::check_skill_updates,
            skills::apply_skill_update,
            skills::check_builtin_skill_updates,
            skills::apply_builtin_skill_update,
            skills::preview_builtin_skill_update,
            skills::backfill_skill_categories,
            skills::discover_unmanaged,
            skills::import_discovered,
            skills::export_skills,
            skills::read_skill_md,
            skills::create_skill,
            skills::update_skill_content,
            skills::write_skill_md,
            skills::adapt_skill_to_pipeline,
            skills::optimize_skills_draft,
            skills::create_user_skill,
            skills::optimize_review::begin_skill_optimize,
            skills::optimize_review::skill_optimize_review,
            skills::optimize_review::finish_skill_optimize,
            skills::resync_skill_copies,
            skills::distribution::preview_skill_import,
            skills::distribution::inspect_skill_targets,
            skills::distribution::distribute_or_repair_skill_targets,
            skills::project_binding::inspect_project_tool_bindings,
            skills::project_binding::mutate_project_tool_bindings,
            skills::project_binding::project_pinned_skills_context,
            skills::upgrade_impact::preview_tool_upgrade_or_delete_impact,
            skills::upgrade_impact::apply_selective_tool_upgrade_or_unbind,
            session_builtin_tools::inspect_session_builtin_tools,
            session_builtin_tools::submit_session_proposal_preview,
            usage::rebuild_usage_index,
            usage::cost_accounting::summarize_sessions_cost,
            usage::get_usage_stats,
            usage::usage_trend,
            subscription_quota::plan_quota_overview,
            subscription_quota::plan_use_reset_card,
            gateway_balance::gateway_balance_overview,
            usage::top_sessions,
            usage::session_usage,
            usage::usage_by_gateway,
            usage::usage_unpriced_models,
            usage::usage_pricing_preview,
            usage::model_input_prices,
            usage::usage_activity,
            usage::usage_day_detail,
            usage::usage_activity_agents,
            settings::get_settings,
            settings::detect_outbound_proxy,
            route_check::route_check,
            route_check::route_check_agents,
            route_check::route_accept_region,
            route_check::route_proxy_apps,
            route_check::route_open_proxy_app,
            route_check::route_exit_type,
            settings::app_storage_usage,
            settings::clear_storage_entry,
            local_speech::local_speech_status,
            local_speech::local_speech_select,
            local_speech::local_speech_download,
            local_speech::local_speech_cancel,
            local_speech::local_speech_remove,
            local_speech::local_speech_transcribe,
            settings::scan_orphan_worktrees,
            settings::prune_orphan_worktrees,
            uninstall::uninstall_mesa,
            mcp::mcp_distribution_status,
            settings::update_settings,
            settings::set_workspace_root,
            hooks::set_hooks_attention,
            hooks::hooks_attention_support,
            hooks::session_confirm_detail,
            chat_channel::chat_channel_snapshot,
            chat_channel::chat_channel_settle_from_transcript,
            chat_channel::chat_channel_settle_interrupted,
            chat_channel::chat_channel_reply,
            chat_channel::chat_channel_interrupt,
            chat_channel::chat_channel_send,
            chat_channel::chat_channel_set_permission,
            chat_channel::chat_channel_set_model,
            chat_channel::chat_channel_set_effort,
            context_breakdown::context_breakdown,
            chat_channel::context_usage::chat_channel_context_usage,
            chat_channel::extras::chat_channel_stop_task,
            chat_channel::goal::chat_channel_goal,
            chat_channel::rewind::chat_channel_rewind,
            chat_channel::session_options::chat_channel_set_option,
            chat_channel::mcp_live::chat_channel_mcp_status,
            chat_channel::mcp_live::chat_channel_mcp_reconnect,
            chat_channel::mcp_live::chat_channel_mcp_login,
            auto_compact::auto_compact_state,
            auto_compact::auto_compact_set,
            ai::ai_prompt,
            ai::ai_commit_message,
            ai::ai_summarize_session,
            ai::ai_auto_title_session,
            ai::ai_retitle_all_sessions,
            ai::ai_draft_pr,
            ai::ai_conflict_advice,
            pricing::read_pricing_file,
            pricing::write_pricing_file,
            scheduler::list_schedules,
            scheduler::create_schedule,
            scheduler::update_schedule,
            scheduler::delete_schedule,
            scheduler::run_schedule_now,
            scheduler::cancel_schedule_run,
            scheduler::adopt_watch_run,
            scheduler::schedule_run_delete,
            watch_review::watch_run_snapshot,
            watch_review::watch_run_entries,
            watch_review::watch_run_decide,
            scheduler::start_watch_skill_draft,
            scheduler::list_watch_skill_drafts,
            scheduler::read_watch_skill_draft,
            scheduler::write_watch_skill_draft,
            scheduler::discard_watch_skill_draft,
            scheduler::commit_watch_skill_draft,
            scheduler::create_paused_schedule,
            research_record::last_step_run_cost,
            grant::grant_preview,
            scheduler::schedule_grant_once,
            scheduler::schedule_grant_dismiss,
            scheduler::schedule_missed_resolve,
            scheduler::ensure_schedule_skill_distributed,
            scheduler::schedule_memory_read,
            scheduler::schedule_memory_write,
            lit_watch::list_watch_entries,
            lit_watch::repair_watch_batch_dates,
            lit_watch::save_watch_explain,
            lit_watch::list_watch_subscriptions,
            lit_watch::save_watch_subscriptions,
            lit_watch::ensure_watch_subscriptions_file,
            lit_watch::list_included_entries,
            lit_watch::list_reading_list_entries,
            lit_watch::add_reading_list_entry,
            lit_watch::remove_reading_list_entry,
            lit_watch::freeze_reading_list_intake,
            lit_watch::attach_paper_pdf,
            lit_watch::match_dropped_paper,
            lit_watch::to_fetch_progress,
            lit_watch::to_fetch_progress_readonly,
            inst_access::inst_session_status,
            download_inbox::inst_browser_open,
            download_inbox::inst_browser_cancel,
            inst_access::inst_open_login,
            inst_access::inst_open_url,
            inst_access::inst_save_relayed_pdf,
            inst_access::inst_capture_session,
            inst_access::inst_clear_session,
            fs_tree::drop_fetch_line,
            fs_tree::set_fetch_abstract_only,
            fs_tree::drop_ris_record,
            fs_tree::read_research_ledger,
            step_loop::rework_create,
            step_loop::rework_list,
            step_loop::rework_chain_claim,
            step_loop::rework_chain_release,
            step_loop::rework_chain_skip,
            step_loop::rework_chain_stop,
            step_loop::step_round_record,
            step_loop::step_followup_scope,
            file_versions::file_versions,
            file_versions::file_version_update,
            file_versions::file_version_preview,
            file_versions::file_version_compare,
            file_versions::file_version_export,
            turn_checkpoints::checkpoint_capture,
            turn_checkpoints::checkpoint_list,
            turn_checkpoints::checkpoint_preview,
            turn_checkpoints::checkpoint_restore,
            fs_tree::save_research_ledger,
            journal_metrics::lookup_journal_metrics,
            journal_metrics::journal_metrics_status,
            journal_metrics::download_journal_metrics,
            journal_metrics::check_journal_metrics_update,
            projects::update_lit_watch_filter,
            reader::ensure_paper_note,
            reader::list_paper_notes,
            reader::reader_for_note,
            reader::spot_check_item,
            reader::read_image_bytes,
            reader::read_image_raw,
            attach_grants::pick_attachment_files,
            reader::read_audio_bytes,
            reader::save_reader_capture,
            reader::append_note_image,
            reader::list_glossary,
            reader::append_glossary,
            reader::append_note_translation,
            reader::reader_tl_cache_load,
            reader::reader_tl_cache_put,
            reader::append_note_annotation,
            reader::remove_note_annotation,
            reader::reader_paper_title,
            about::read_third_party_notices,
            about::build_info,
            feedback::feedback_endpoint,
            feedback::feedback_error_log,
            feedback::submit_feedback,
            feedback::test_feedback_smtp,
            feedback::save_feedback_images,
            feedback::set_feedback_smtp_secret,
            feedback::clear_feedback_smtp_secret,
            feedback::send_feedback_smtp,
            settings::clear_feedback_smtp_config,
            prompts::list_prompts,
            prompts::save_prompt,
            prompts::delete_prompt,
            prompts::reorder_prompts,
            agent_instructions::get_agent_instructions,
            agent_instructions::save_personal_instruction,
            agent_instructions::save_agent_instruction,
            agent_instructions::fork_agent_instruction_version,
            agent_instructions::reset_agent_instruction_prev,
            agent_instructions::save_connection_instruction,
            agent_instructions::global_sync::get_instruction_sync_status,
            agent_instructions::global_sync::set_instruction_sync,
            agent_instructions::global_sync::resolve_instruction_sync,
            agent_instructions::global_sync::instruction_sync_covers,
            agent_instructions::layering::freeze_task_instruction_snapshot,
            agent_instructions::layering::get_task_instruction_snapshot,
            agent_instructions::layering::queue_task_instruction_supplement,
            agent_instructions::layering::record_instruction_delivery,
            agent_instructions::layering::verify_instruction_delivery_before_retry,
            agent_instructions::capability::inspect_main_chat_runtime_capability,
            phone_drop::phone_drop_start,
            phone_drop::phone_drop_stop,
            phone_drop::phone_drop_list,
            phone_drop::phone_drop_set_status,
            phone_drop::phone_drop_place,
            phone_drop::phone_drop_save_as,
            phone_drop::phone_drop_delete,
            phone_drop::phone_drop_devices,
            phone_drop::phone_drop_remove_device,
            phone_drop::phone_drop_sync,
            phone_drop::phone_drop_set_standby,
            feishu::feishu_ack_inbound,
            feishu::feishu_config_get,
            feishu::feishu_config_set,
            feishu::feishu_prefs_set,
            feishu::feishu_reconnect,
            feishu::feishu_pair_start,
            feishu::feishu_unbind,
            feishu::feishu_send_text,
            feishu::feishu_send_card,
            feishu::feishu_update_card,
            feishu::feishu_send_test_card,
            feishu::feishu_test,
            mobile_workbench::mobile_workbench_status,
            mobile_workbench::mobile_workbench_public_url,
            mobile_workbench::mobile_workbench_set_config,
            mobile_workbench::mobile_workbench_tailscale_serve,
            mobile_workbench::mobile_workbench_cloudflare_tunnel,
            mobile_workbench::mobile_workbench_pair_start,
            mobile_workbench::mobile_workbench_pair_cancel,
            mobile_workbench::mobile_workbench_remove_device,
            mobile_workbench::mobile_workbench_bridge_reply,
            desk_broker::desk_sync_state,
            desk_broker::desk_adjudicate_tier_change,
            desk_broker::desk_approve_delivery,
            desk_broker::desk_reject_delivery,
            desk_broker::desk_complete_delivery,
            desk_broker::desk_stop_all,
            desk_broker::desk_answer_question,
            desk_broker::desk_list_interrupted_deliveries,
            desk_broker::desk_clear_interrupted_deliveries,
            desk_broker::desk_requeue_interrupted_delivery,
            desk_broker::desk_save_summary_note,
            desk_broker::review::independent_review_create,
            desk_broker::review::independent_review_list,
            desk_broker::review::independent_review_record_submission,
            desk_broker::review::independent_review_advance_stage,
            desk_broker::review::independent_review_save_outcome,
            desk_broker::review::independent_review_check_forward,
            desk_broker::review_launch_guard::independent_review_claim_and_launch,
            desk_broker::review_launch_guard::preview_manual_review_launch,
            desk_broker::auto_collab::followup::preview_independent_review_followup,
            desk_broker::auto_collab::followup::send_independent_review_followup,
            desk_broker::auto_collab::followup::resolve_independent_review_followup,
            desk_broker::review_launch_guard::independent_review_lookup_association,
            desk_broker::auto_collab::get_project_auto_collab_state,
            desk_broker::auto_collab::set_project_collaboration_mode,
            desk_broker::auto_collab::save_bounded_auto_authorization,
            desk_broker::auto_collab::evaluate_and_record_auto_collab_dispatch,
            desk_broker::auto_collab::revoke_or_stop_auto_collab_activity,
            desk_broker::review_reconcile::independent_review_reconcile_execution,
            desk_broker::review_reconcile::independent_review_record_attempt_event,
            desk_broker::review_reconcile::independent_review_retry_seat,
            review_writeback::independent_review_preview_writeback,
            review_writeback::independent_review_apply_writeback,
            unified_delivery::unified_delivery_send,
            unified_delivery::unified_delivery_mark_outcome,
            unified_delivery::unified_delivery_withdraw,
            unified_delivery::unified_delivery_list,
            host_jobs::host_job_create_attempt,
            host_jobs::host_job_list,
            host_jobs::host_job_reconcile,
            host_jobs::host_job_stop,
            host_jobs::host_job_probe,
            host_jobs::host_job_ack_manual_recheck,
            host_jobs::host_job_quit_summary,
            host_jobs::host_job_update_block_reason,
            host_jobs::host_job_finish_update,
            host_jobs::host_job_check_writer_isolation,
            host_jobs::host_job_plan_cleanup,
            host_jobs::host_job_execute_cleanup,
            host_jobs::ssh_node_import_preview,
            host_jobs::ssh_node_save,
            host_jobs::ssh_node_list,
            host_jobs::ssh_node_remove,
            host_jobs::ssh_node_preflight,
            host_jobs::host_job_diagnose_cli_drift,
            prepare_app_exit,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // macOS 开发态 tauri 在 Ready 时自设一次程序坞图标，按设置再压一遍
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Ready = event {
                app_icon::apply_saved(app);
            }
            // 窗口藏在后台时点程序坞图标：叫回主窗口
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                window_close::show_main(app);
            }
            // 程序坞右键「退出」、注销关机走系统 terminate:，等不到 ExitRequested，这里补一次收尾
            if let tauri::RunEvent::Exit = event {
                if !EXIT_STARTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    shutdown_for_exit(app);
                }
            }
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if EXIT_READY.load(std::sync::atomic::Ordering::Acquire) {
                    return;
                }
                api.prevent_exit();
                if EXIT_STARTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    return;
                }
                let app = app.clone();
                std::thread::spawn(move || {
                    // 先让前端各标签存一版终端回放，等它落盘（关窗存盘挪到这里：关窗口不再等于退出）
                    let _ = app.emit("mesa:flush-before-close", ());
                    std::thread::sleep(std::time::Duration::from_millis(350));
                    shutdown_for_exit(&app);
                    app.exit(code.unwrap_or(0));
                });
            }
        });
}
