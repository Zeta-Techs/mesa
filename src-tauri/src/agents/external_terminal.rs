//! 外部终端一次性 0600 启动包装、会话接回命令行与 `mesa_helper launch` 命令格式化。

use super::*;

/// 外部终端初始会话标题：有显式对话标题时优先用它；新建对话或尚未命名的旧对话回退为
/// `<目录名> · <CLI>`（如 `HER催化综述 · agy`），避免不发 OSC 标题的 CLI（如 agy）在
/// Ghostty 等终端里把顶栏与标签显示成默认回退符号 `👻`。
pub(super) fn effective_external_title(title: Option<&str>, agent_id: &str, cwd: &str) -> String {
    if let Some(raw) = title {
        let clean: String = raw.chars().filter(|c| !c.is_control()).collect();
        let trimmed = clean.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let cli = match binary_for(agent_id) {
        Some("cursor-agent") => "cursor",
        Some(b) => b,
        None => agent_id,
    };
    let expanded = expand_home_path(cwd);
    let trimmed_cwd = expanded.trim().trim_end_matches(['/', '\\']);
    let folder: String = trimmed_cwd
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let folder = folder.trim();
    if folder.is_empty() {
        cli.to_string()
    } else {
        format!("{folder} · {cli}")
    }
}

pub(super) fn open_external_profiled(
    store: &ProfileStore,
    agent_id: &str,
    profile_id: Option<&str>,
    provider: Option<&str>,
    base_url: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    cwd: &str,
    resume_session_id: Option<&str>,
    prompt: Option<&str>,
    title: Option<&str>,
    full_access: Option<bool>,
) -> Result<(), String> {
    let mut profile = external_profile(store, agent_id, profile_id, provider, base_url, model)?;
    if let Some(eff) = effort.map(str::trim).filter(|e| !e.is_empty()) {
        profile.request_policy.reasoning_effort = Some(eff.to_string());
    }
    let selected_model = model
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_string)
        .or_else(|| profile.models.first().cloned());
    crate::combo::apply_to_profile(&mut profile, selected_model.as_deref());
    let key = crate::profiles::get_key_for_profile(&profile)?;
    ensure_launch_credentials(&profile, key.as_deref())?;
    let use_full_access = full_access.unwrap_or_else(|| {
        crate::settings::read_current()
            .external_terminal_full_access
            .unwrap_or(false)
    });
    let (args, env, env_remove) = external_launch_args(
        agent_id,
        &profile,
        key,
        selected_model.as_deref(),
        resume_session_id,
        provider,
        prompt,
        use_full_access,
    )?;
    let binary =
        resolve_binary(binary_for(agent_id).ok_or_else(|| format!("未知 agent: {agent_id}"))?)
            .ok_or_else(|| format!("未找到 {agent_id} 的 CLI 二进制"))?;
    if agent_id == "gemini" {
        crate::projects::ensure_geminiignore(std::path::Path::new(cwd));
    }
    let pref = crate::settings::read_current()
        .external_terminal
        .unwrap_or_else(|| "auto".into());
    let expanded_cwd = expand_home_path(cwd);
    let effective_title = effective_external_title(title, agent_id, &expanded_cwd);
    let title_ref = Some(effective_title.as_str());
    let agy_snapshot = if agent_id == "agy" && resume_session_id.is_none() {
        snapshot_agy_external_before(&profile)
    } else {
        None
    };
    let opened: Result<(), String> = {
        #[cfg(windows)]
        {
            open_windows_external(
                &pref,
                cwd,
                &binary.to_string_lossy(),
                &args,
                &env,
                &env_remove,
                title_ref,
            )
        }
        // macOS：终端经 launchd 拉起（open/AppleScript/已运行的 Ghostty 实例），父进程 env
        // 到不了新窗口，密钥只能随一次性包装脚本传递（0600 + 首行自删 + 60s 兜底清理）。
        #[cfg(target_os = "macos")]
        {
            let wrapper = write_external_wrapper(
                &binary.to_string_lossy(),
                &args,
                &env,
                &env_remove,
                title_ref,
            )?;
            let cmd = external_wrapper_command(cwd, &wrapper);
            match open_external_terminal(&cmd, &pref, cwd, &wrapper) {
                Ok(()) => Ok(()),
                Err(e) => {
                    let _ = std::fs::remove_file(&wrapper);
                    Err(e)
                }
            }
        }
        // Linux：终端由 Mesa 直接 spawn，密钥注入终端进程 env 由窗口 shell 继承
        //（与 Windows start 环境块同口径），包装脚本不含凭证。
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let wrapper =
                write_external_wrapper(&binary.to_string_lossy(), &args, &[], &[], title_ref)?;
            let cmd = external_wrapper_command(cwd, &wrapper);
            match open_external_terminal(&cmd, &pref, cwd, &wrapper, &env, &env_remove) {
                Ok(()) => Ok(()),
                Err(e) => {
                    let _ = std::fs::remove_file(&wrapper);
                    Err(e)
                }
            }
        }
    };
    opened?;
    record_external_session_launch(
        agent_id,
        &profile,
        selected_model.as_deref(),
        resume_session_id,
        &args,
        &expanded_cwd,
        agy_snapshot,
    );
    Ok(())
}

/// 外部终端新建 agy 会话的目录对齐结果（纯快照判定，供单测直接断各分支）
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AgyExternalMatch {
    /// `conversation_summaries.db` 或 `last_conversations.json` 已确认工作目录与本次启动目录相同
    Matched(String),
    /// 仅发现唯一一条尚无目录记录的新 CLI 会话（SQLite 尚未刷出 workspace_uris），复核仍唯一再绑定
    PendingSingle(String),
    /// 尚无新会话，或同时有多个无目录新会话（不猜）
    None,
}

pub(crate) fn detect_new_agy_external_session(
    agy_root: &Path,
    known_before: &std::collections::HashSet<String>,
    target_cwd: &str,
    started_at: std::time::SystemTime,
) -> AgyExternalMatch {
    let candidates = crate::sessions::agy_collect_session_files(agy_root);
    let floor = started_at
        .checked_sub(std::time::Duration::from_secs(3))
        .unwrap_or(std::time::UNIX_EPOCH);
    let fresh: Vec<(String, std::time::SystemTime)> = candidates
        .into_iter()
        .filter(|(cid, _)| !known_before.contains(cid))
        .filter_map(|(cid, path)| {
            let mut mtime = std::fs::metadata(&path).and_then(|m| m.modified()).ok()?;
            if path.extension().and_then(|s| s.to_str()) == Some("db") {
                let mut wal = path.as_os_str().to_os_string();
                wal.push("-wal");
                if let Ok(wal_mtime) = std::fs::metadata(&wal).and_then(|m| m.modified()) {
                    if wal_mtime > mtime {
                        mtime = wal_mtime;
                    }
                }
            }
            (mtime >= floor).then_some((cid, mtime))
        })
        .collect();
    if fresh.is_empty() {
        return AgyExternalMatch::None;
    }
    let meta = crate::sessions::agy_load_meta_map(agy_root);
    let mut cwd_hits: Vec<(String, std::time::SystemTime)> = Vec::new();
    let mut unknown_cwd: Vec<String> = Vec::new();
    for (cid, mtime) in fresh {
        if meta.get(&cid).is_some_and(|e| e.excluded) {
            continue;
        }
        match meta.get(&cid).and_then(|e| e.cwd.as_deref()) {
            Some(c) if crate::paths::same_path(c, target_cwd) => {
                cwd_hits.push((cid, mtime));
            }
            Some(_) => {}
            None => unknown_cwd.push(cid),
        }
    }
    if !cwd_hits.is_empty() {
        cwd_hits.sort_by_key(|(_, mtime)| *mtime);
        return AgyExternalMatch::Matched(cwd_hits.remove(0).0);
    }
    if unknown_cwd.len() == 1 {
        return AgyExternalMatch::PendingSingle(unknown_cwd.remove(0));
    }
    AgyExternalMatch::None
}

pub(super) fn snapshot_agy_external_before(
    profile: &Profile,
) -> Option<(PathBuf, std::collections::HashSet<String>, std::time::SystemTime)> {
    let agy_root = profile
        .extra_env
        .get("ANTIGRAVITY_APP_DATA_DIR")
        .filter(|d| !d.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let home = profile
                .extra_env
                .get("HOME")
                .filter(|d| !d.trim().is_empty())
                .map(PathBuf::from)
                .or_else(crate::dirs::home_dir)?;
            Some(home.join(".gemini/antigravity-cli"))
        })?;
    let known: std::collections::HashSet<String> =
        crate::sessions::agy_collect_session_files(&agy_root)
            .into_iter()
            .map(|(cid, _)| cid)
            .collect();
    Some((agy_root, known, std::time::SystemTime::now()))
}

pub(super) fn record_external_session_launch(
    agent_id: &str,
    profile: &Profile,
    selected_model: Option<&str>,
    resume_session_id: Option<&str>,
    args: &[String],
    cwd: &str,
    agy_snapshot: Option<(PathBuf, std::collections::HashSet<String>, std::time::SystemTime)>,
) {
    #[cfg(test)]
    {
        let _ = (
            agent_id,
            profile,
            selected_model,
            resume_session_id,
            args,
            cwd,
            agy_snapshot,
        );
    }
    #[cfg(not(test))]
    {
        let effort = profile
            .request_policy
            .reasoning_effort
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string();
        let model_str = selected_model
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_string);
        let direct_sid = resume_session_id.map(str::to_string).or_else(|| {
            args.windows(2)
                .find(|w| w[0] == "--session-id")
                .map(|w| w[1].clone())
        });
        if let Some(sid) = direct_sid {
            let launch = model_str.as_deref().map(|m| (m, effort.as_str()));
            let _ = crate::sessions::set_session_profile(agent_id, &sid, &profile.id, launch);
            return;
        }
        let Some((agy_root, known_before, started_at)) = agy_snapshot else {
            return;
        };
        let profile_id = profile.id.clone();
        let target_cwd = cwd.to_string();
        std::thread::spawn(move || {
            let mut last_pending: Option<String> = None;
            for _ in 0..400 {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                match detect_new_agy_external_session(
                    &agy_root,
                    &known_before,
                    &target_cwd,
                    started_at,
                ) {
                    AgyExternalMatch::Matched(cid) => {
                        let launch = model_str.as_deref().map(|m| (m, effort.as_str()));
                        let _ = crate::sessions::set_session_profile(
                            "agy",
                            &cid,
                            &profile_id,
                            launch,
                        );
                        return;
                    }
                    AgyExternalMatch::PendingSingle(cid) => {
                        if last_pending.as_deref() == Some(cid.as_str()) {
                            let launch = model_str.as_deref().map(|m| (m, effort.as_str()));
                            let _ = crate::sessions::set_session_profile(
                                "agy",
                                &cid,
                                &profile_id,
                                launch,
                            );
                            return;
                        }
                        last_pending = Some(cid);
                    }
                    AgyExternalMatch::None => {
                        last_pending = None;
                    }
                }
            }
        });
    }
}

/// shell 单引号转义（POSIX）；仅含安全字符时不加引号，保持 cc-switch 风格的干净命令行
// 运行路径仅 unix；Windows 仅测试调用
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub(super) fn sh_quote_if_needed(s: &str) -> String {
    if s.chars()
        .all(|c| c.is_ascii_alphanumeric() || "-._/".contains(c))
    {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// 会话恢复的完整命令行（cd 到项目目录 + CLI resume 参数）。
/// 刻意不带 profile env——密钥只在 Mesa 自家拉起时注入（关键约定），
/// 外部恢复用的是用户全局配置。binary 参数允许外部拉起时传绝对路径（见下）。
// 运行路径仅 unix（Windows 走 windows_resume_command_line）；测试跨平台校验命令文本
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub(super) fn resume_command_line_with(
    agent_id: &str,
    session_id: &str,
    cwd: &str,
    binary: &str,
    extra_args: &[String],
) -> Result<String, String> {
    let (_, args) = resume_args(agent_id, session_id);
    if args.is_empty() {
        return Err(format!("{agent_id} 不支持按 ID 恢复"));
    }
    // binary 可能是含空格的绝对路径（外部拉起场景），与 cwd 一样必须 shell 转义
    let mut cmd = format!(
        "cd {} && {}",
        sh_quote_if_needed(cwd),
        sh_quote_if_needed(binary)
    );
    for a in args.iter().chain(extra_args) {
        cmd.push(' ');
        cmd.push_str(&sh_quote_if_needed(a));
    }
    Ok(cmd)
}

/// PowerShell 单引号包裹（内嵌 ' 加倍）。复制命令给用户粘贴到 Windows 默认交互 shell。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn ps_arg(a: &str) -> String {
    if a.starts_with('-')
        && !a
            .chars()
            .any(|c| c.is_whitespace() || c == '\'' || c == '"')
    {
        a.to_string()
    } else {
        ps_quote(a)
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn windows_ps_invoke(
    cwd: &str,
    binary: &str,
    args: impl IntoIterator<Item = impl AsRef<str>>,
) -> String {
    let mut cmd = format!("Set-Location {}; & {}", ps_quote(cwd), ps_quote(binary));
    for a in args {
        cmd.push(' ');
        cmd.push_str(&ps_arg(a.as_ref()));
    }
    cmd
}

#[cfg(any(windows, test))]
pub(super) fn windows_resume_command_line(
    agent_id: &str,
    session_id: &str,
    cwd: &str,
    binary: &str,
    extra_args: &[String],
) -> Result<String, String> {
    let (_, args) = resume_args(agent_id, session_id);
    if args.is_empty() {
        return Err(format!("{agent_id} 不支持按 ID 恢复"));
    }
    Ok(windows_ps_invoke(
        cwd,
        binary,
        args.iter().chain(extra_args),
    ))
}

/// 复制用命令行：裸命令名（用户真实交互终端 rc 齐全，且 cc-switch 风格干净）
// 测试便捷包装：生产入口 session_resume_command 直接走 _with（带 extra args）
#[cfg_attr(not(test), allow(dead_code))]
pub fn resume_command_line(agent_id: &str, session_id: &str, cwd: &str) -> Result<String, String> {
    let binary = binary_for(agent_id).ok_or_else(|| format!("未知 agent: {agent_id}"))?;
    resume_command_line_with(agent_id, session_id, cwd, binary, &[])
}

/// Codex 桌面客户端可识别的 provider 名单：客户端打开会话时按 rollout 记录的
/// model_provider 在 config.toml 里找定义，缺失即报「Model provider `X` not found」
/// 拒绝继续（2026-08-31 实测）。内置 "openai" 恒可用、不在表内；
/// 文件缺失/损坏返回空表（client_open 预检据此判断渠道是否需要补写）。
/// 返回（客户端能用的名字，写了 http_headers、客户端加载不了的名字）。
pub fn codex_client_config_providers() -> (Vec<String>, Vec<String>) {
    let Some(home) = crate::dirs::home_dir() else {
        return (Vec::new(), Vec::new());
    };
    let base = std::env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    let Ok(text) = std::fs::read_to_string(base.join("config.toml")) else {
        return (Vec::new(), Vec::new());
    };
    (
        codex_config_provider_names(&text, false),
        codex_config_provider_names(&text, true),
    )
}

/// `with_headers = false` 列客户端能用的定义块；`true` 只列带 http_headers 的。
/// ChatGPT 自带 Codex 不认 provider 上的 http_headers（MCP 字段），整段加载失败后查找即报
/// not found，所以这类块不算已定义，预检据此提示改写。
pub(super) fn codex_config_provider_names(text: &str, with_headers: bool) -> Vec<String> {
    let Ok(doc) = text.parse::<toml_edit::DocumentMut>() else {
        return Vec::new();
    };
    doc.get("model_providers")
        .and_then(|i| i.as_table())
        .map(|t| {
            t.iter()
                .filter(|(_, item)| {
                    let has_headers = item
                        .as_table()
                        .is_some_and(|tbl| tbl.get("http_headers").is_some());
                    has_headers == with_headers
                })
                .map(|(k, _)| k.to_string())
                .collect()
        })
        .unwrap_or_default()
}

/// 复制给用户粘贴进自己 PowerShell 的命令：裸名 `codex` 会先命中 npm 生成的 codex.ps1，
/// 被 Windows 客户端默认执行策略（Restricted）拦下「禁止运行脚本」。改写成解析出的
/// .exe / .cmd 绝对路径，不经 .ps1；解析不到（或解析到无扩展名的 shell 脚本）退回裸名
#[cfg(windows)]
pub(super) fn windows_paste_binary(binary: &str) -> String {
    resolve_binary(binary)
        .filter(|p| {
            p.extension().is_some_and(|e| {
                e.eq_ignore_ascii_case("exe")
                    || e.eq_ignore_ascii_case("cmd")
                    || e.eq_ignore_ascii_case("bat")
            })
        })
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| binary.to_string())
}

/// 生成粘贴到外部终端直接跑的 `mesa_helper launch` 命令（不含明文密钥；Mesa 关闭时也能直接运行）
pub(crate) fn format_helper_launch_command_for(
    is_windows: bool,
    helper: &Path,
    profile_id: &str,
    full_access: bool,
    cwd: Option<&str>,
    extra_args: &[String],
) -> String {
    let helper_str = helper.to_string_lossy();
    let mut invoke_args: Vec<&str> = Vec::with_capacity(3 + extra_args.len());
    invoke_args.push("launch");
    if full_access {
        invoke_args.push("--full-access");
    }
    invoke_args.push(profile_id);
    for a in extra_args {
        invoke_args.push(a.as_str());
    }
    if is_windows {
        if let Some(dir) = cwd.filter(|d| !d.trim().is_empty()) {
            return windows_ps_invoke(dir, &helper_str, invoke_args);
        }
        let mut cmd = format!("& {}", ps_quote(&helper_str));
        for a in invoke_args {
            cmd.push(' ');
            cmd.push_str(&ps_arg(a));
        }
        return cmd;
    }
    let mut cmd = if let Some(dir) = cwd.filter(|d| !d.trim().is_empty()) {
        format!(
            "cd {} && {}",
            sh_quote_if_needed(dir),
            sh_quote_if_needed(&helper_str)
        )
    } else {
        sh_quote_if_needed(&helper_str)
    };
    for a in invoke_args {
        cmd.push(' ');
        cmd.push_str(&sh_quote_if_needed(a));
    }
    cmd
}
