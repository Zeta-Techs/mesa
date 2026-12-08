//! 外部终端跨平台拉起与命令转义（macOS Ghostty/iTerm/Terminal.app、Windows cmd/PowerShell、Linux）。

use super::*;

/// 「◈ 提炼接力」外部续作命令行：cd 到项目目录 + 新会话首条指令（读简报续作，非 resume）。
/// 注入形态读注册表 prompt_inject：Positional → 位置参数，Flag → `-i '<prompt>'`；
/// Unsupported（目前仅 kimi）报错，由前端改为复制指令文本。
/// 与 resume 命令同一口径：不带 profile env，外部用的是用户全局配置。
// 运行路径仅 unix（sh 引号口径）；Windows 仅测试调用

/// PowerShell 方言的提炼接力命令行（镜像 windows_resume_command_line）
#[cfg(any(windows, test))]
pub(super) fn windows_digest_command_line(
    agent_id: &str,
    cwd: &str,
    prompt: &str,
    binary: &str,
) -> Result<String, String> {
    let extra: Vec<String> = match agent_spec(agent_id).map(|s| s.prompt_inject) {
        Some(crate::agent_specs::PromptInject::Positional) => vec![prompt.to_string()],
        Some(crate::agent_specs::PromptInject::Flag(flag)) => {
            vec![flag.to_string(), prompt.to_string()]
        }
        Some(crate::agent_specs::PromptInject::Unsupported) => {
            return Err(format!(
                "{agent_id} 无启动注入参数，简报指令需启动后手动发送"
            ));
        }
        None => return Err(format!("未知 agent: {agent_id}")),
    };
    Ok(windows_ps_invoke(cwd, binary, extra))
}

/// 应用装在哪：/Applications 或用户自己的 ~/Applications（不用管理员权限装的 iTerm / Ghostty 常在后者，
/// 原先只认 /Applications，装在 ~/Applications 的报「未安装」）
#[cfg(target_os = "macos")]
pub(super) fn mac_app_installed(bundle: &str) -> bool {
    std::path::Path::new("/Applications").join(bundle).exists()
        || crate::dirs::home_dir().is_some_and(|h| h.join("Applications").join(bundle).exists())
}

#[cfg(target_os = "macos")]
pub(super) fn open_external_terminal(cmd: &str, pref: &str, cwd: &str, wrapper: &Path) -> Result<(), String> {
    match pref {
        "ghostty" => open_ghostty(cmd, cwd, wrapper),
        "iterm" => open_iterm(cmd),
        "terminal" => open_terminal_app(cmd),
        // auto：Ghostty → iTerm → Terminal.app
        _ if mac_app_installed("Ghostty.app") => open_ghostty(cmd, cwd, wrapper),
        _ if mac_app_installed("iTerm.app") => open_iterm(cmd),
        _ => open_terminal_app(cmd),
    }
}

#[cfg(target_os = "macos")]
pub(super) fn open_ghostty(cmd: &str, cwd: &str, wrapper: &Path) -> Result<(), String> {
    if !mac_app_installed("Ghostty.app") {
        return Err("未安装 Ghostty（设置页改选其他终端）".into());
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    // -a：macOS pgrep 默认不算自己的祖先进程。Mesa 从 Ghostty 里的命令行拉起时（开发态 tauri:dev），
    // Ghostty 是祖先，不加 -a 会被判成没在运行、走 open -a，而 open 对已运行的实例丢掉 --args，点了没反应
    let running = Command::new("pgrep")
        .args(["-aix", "ghostty"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !running {
        // 未运行：open -a 拉起唯一主实例（勿用 -na，否则后续 AppleScript 或 Dock 打开会另起第二个进程）；
        // Ghostty -e 之后的参数整体作为命令执行；-l -i 交互登录 shell
        return spawn_status(
            Command::new("open").args([
                "-a", "Ghostty", "--args", "-e", &shell, "-l", "-i", "-c", cmd,
            ]),
            "Ghostty",
        );
    }
    let mut args = Vec::new();
    for line in ghostty_script(cwd, wrapper) {
        args.push("-e".to_string());
        args.push(line);
    }
    spawn_status(Command::new("osascript").args(&args), "Ghostty")
}

/// Ghostty AppleScript：已有窗口时在同一窗口新建标签页（`new tab in w with configuration cfg`），
/// 没有打开窗口时才建新窗口。原生 `new surface configuration` 不需要 System Events 辅助功能权限，
/// 也不经过剪贴板；`command` 会被 Ghostty 自动包成 `exec -l <command>` 且对 `Application Support`
/// 空格路径不保留 POSIX 引号，因此先启动 `/bin/sh`，再由 `initial input` 交 shell 解析 wrapper 路径。
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn ghostty_script(cwd: &str, wrapper: &Path) -> Vec<String> {
    let initial_working_directory = expand_home_path(cwd);
    let initial_input = format!(
        "exec /bin/sh {}\n",
        sh_quote_if_needed(&wrapper.to_string_lossy())
    );
    let escaped_cwd = applescript_escape(&initial_working_directory);
    let escaped_input = applescript_escape(&initial_input);
    vec![
        "tell application \"Ghostty\"".into(),
        "set cfg to new surface configuration".into(),
        format!("set initial working directory of cfg to \"{escaped_cwd}\""),
        "set command of cfg to \"/bin/sh\"".into(),
        format!("set initial input of cfg to \"{escaped_input}\""),
        "if exists front window then".into(),
        "set w to front window".into(),
        "new tab in w with configuration cfg".into(),
        "activate window w".into(),
        "else if (count of windows) > 0 then".into(),
        "set w to window 1".into(),
        "new tab in w with configuration cfg".into(),
        "activate window w".into(),
        "else".into(),
        "new window with configuration cfg".into(),
        "end if".into(),
        "activate".into(),
        "end tell".into(),
    ]
}

#[cfg(target_os = "macos")]
pub(super) fn open_iterm(cmd: &str) -> Result<(), String> {
    if !mac_app_installed("iTerm.app") {
        return Err("未安装 iTerm2（设置页改选其他终端）".into());
    }
    // iTerm2 的进程名是 iTerm2（应用名 iTerm）；-a 同 open_ghostty
    let running = Command::new("pgrep")
        .args(["-ax", "iTerm2"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    let mut args = Vec::new();
    for line in iterm_script(cmd, running) {
        args.push("-e".to_string());
        args.push(line);
    }
    spawn_status(Command::new("osascript").args(&args), "iTerm")
}

/// iTerm2 AppleScript：已在运行且有窗口时，在当前窗口新建标签页并把命令写进**刚建的标签页**
///（用 `create tab` 返回的 `t`，绝不直接写用户正在用的当前会话）；无打开窗口时才建新窗口。
/// iTerm 没在运行时，拉起后它自己会开一个窗口：等它出来直接用，免得一次出现两个窗口（等 3 秒还没有再自己建）。
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn iterm_script(cmd: &str, running: bool) -> Vec<String> {
    let escaped = applescript_escape(cmd);
    let mut lines = vec!["tell application \"iTerm\"".to_string(), "activate".to_string()];
    if running {
        lines.extend([
            "if (count of windows) > 0 then".to_string(),
            "tell current window to set t to (create tab with default profile)".to_string(),
            format!("tell current session of t to write text \"{escaped}\""),
            "else".to_string(),
            "set w to (create window with default profile)".to_string(),
            format!("tell current session of w to write text \"{escaped}\""),
            "end if".to_string(),
        ]);
    } else {
        lines.extend(
            [
                "repeat 30 times",
                "if (count of windows) > 0 then exit repeat",
                "delay 0.1",
                "end repeat",
                "if (count of windows) > 0 then",
                "set w to current window",
                "else",
                "set w to (create window with default profile)",
                "end if",
            ]
            .map(String::from),
        );
        lines.push(format!("tell current session of w to write text \"{escaped}\""));
    }
    lines.push("end tell".into());
    lines
}

/// 系统自带 Terminal.app 兜底（do script 本身跑在 login shell 里）
#[cfg(target_os = "macos")]
pub(super) fn open_terminal_app(cmd: &str) -> Result<(), String> {
    spawn_status(
        Command::new("osascript").args([
            "-e",
            "tell application \"Terminal\"",
            "-e",
            "activate",
            "-e",
            &format!("do script \"{}\"", applescript_escape(cmd)),
            "-e",
            "end tell",
        ]),
        "Terminal",
    )
}

/// AppleScript 字符串字面量转义（\ 和 "）
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn applescript_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(target_os = "macos")]
pub(super) fn spawn_status(cmd: &mut Command, what: &str) -> Result<(), String> {
    let status = cmd.status().map_err(|e| format!("启动 {what} 失败: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("启动 {what} 失败: {status}"))
    }
}

/// cmd.exe 参数引用：无特殊字符原样；否则双引号包裹，内嵌 `"` 加倍。
/// 不处理 `%`：命令行上（非批处理）`%%` 不是转义、原样留两个 %，也挡不住 %VAR% 展开——
/// 含 `%`/换行的参数不走内联命令行，改写批处理包装（batch_quote_arg）。
#[cfg(any(windows, test))]
pub(super) fn cmd_quote_arg(s: &str) -> String {
    let special = s.is_empty()
        || s.bytes().any(|b| {
            matches!(
                b,
                b' ' | b'\t' | b'"' | b'&' | b'|' | b'<' | b'>' | b'^' | b'%' | b'!' | b'(' | b')'
            )
        });
    if !special {
        return s.to_string();
    }
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\"\""),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// .cmd 批处理正文里的参数：批处理里 `%%` 才是字面 `%`（防 %VAR% 展开）；
/// 换行在 cmd 里无法表示（批处理按行执行），折成空格保住其余内容
#[cfg(any(windows, test))]
pub(super) fn batch_quote_arg(s: &str) -> String {
    let flat = s.replace("\r\n", " ").replace(['\r', '\n'], " ");
    cmd_quote_arg(&flat).replace('%', "%%")
}

/// 内联 `cmd /K` 命令行放不下的参数：`%` 会被两层 cmd 各展开一次，换行会截断命令行
#[cfg(any(windows, test))]
pub(super) fn cmd_inline_unsafe(s: &str) -> bool {
    s.contains(['%', '\n', '\r'])
}

/// 外层 `cmd /C start …` 对内层 `/S /K "<inner>"` 的转义：外层看来引号奇偶与内层相反
///（多包了一对引号），内层引号里的 `& | < > ^ ( )` 在外层是裸露的，要加 `^` 让外层原样交给 start
#[cfg(any(windows, test))]
pub(super) fn cmd_outer_escape(inner: &str) -> String {
    let mut out = String::with_capacity(inner.len() + 8);
    // 进入 inner 之前已有一个开引号：外层视角初始在引号内
    let mut quoted = true;
    for c in inner.chars() {
        if c == '"' {
            quoted = !quoted;
        } else if !quoted && matches!(c, '&' | '|' | '<' | '>' | '^' | '(' | ')') {
            out.push('^');
        }
        out.push(c);
    }
    out
}

#[cfg(any(windows, test))]
pub(super) fn windows_start_title(title: Option<&str>) -> String {
    // cmd /C start "<title>" 引号内不能带 `"`（提前闭引号）和 `%`（触发环境变量展开）；
    // 空或全被洗掉时必须回落 "Mesa"，避免空标题触发旧版 libuv assert(process_title)（见下）
    let cleaned = title
        .map(|raw| {
            raw.chars()
                .filter(|c| !c.is_control() && *c != '%')
                .map(|c| if c == '"' { '\'' } else { c })
                .take(200)
                .collect::<String>()
        })
        .unwrap_or_default();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Mesa".into()
    } else {
        trimmed.to_string()
    }
}

#[cfg(any(windows, test))]
pub(super) fn windows_start_prefix(cwd: &str, title: Option<&str>) -> String {
    // 标题必须非空：start "" 会给新控制台留下空标题，GetConsoleTitleW 对空标题返回 0，
    // 旧版 libuv（<1.52，kimi 等自带运行时的 CLI 可能内嵌）uv_get_process_title
    // 把 0 当成功、process_title 缓存仍是 NULL，随后 assert(process_title) 直接 abort
    // （win/util.c:412，start "" 场景 100% 复现，见 nodejs/node#58695）。
    let mut line = format!("start \"{}\"", windows_start_title(title));
    if !cwd.trim().is_empty() {
        line.push_str(&format!(" /D \"{}\"", cwd.replace('"', "")));
    }
    line
}

/// 设置「命令提示符」：可见宿主是 cmd，密钥走父进程环境块经 start 继承，不经 PowerShell。
///
/// 必须 `/S /K "<整行>"`：不带 /S 时，只要整行引号多于两个（程序路径含空格、
/// 参数也要引号），cmd 会剥掉首尾两个引号把路径拆坏（`C:\Program Files (x86)\…`、
/// `C:\Users\John Smith\…` 实证）；/S 语义固定为只剥最外一对。
#[cfg(any(windows, test))]
pub(super) fn windows_external_start_line_cmd(
    cwd: &str,
    binary: &str,
    args: &[String],
    title: Option<&str>,
) -> String {
    windows_cmd_start_line_with(cwd, "", "/K", binary, args, title)
}

/// start_flags / switch 只为测试可换成 `/B /WAIT` + `/C`（不开可见窗口、跑完即退）
#[cfg(any(windows, test))]
pub(super) fn windows_cmd_start_line_with(
    cwd: &str,
    start_flags: &str,
    switch: &str,
    binary: &str,
    args: &[String],
    title: Option<&str>,
) -> String {
    let mut inner = cmd_quote_arg(binary);
    for a in args {
        inner.push(' ');
        inner.push_str(&cmd_quote_arg(a));
    }
    let mut line = windows_start_prefix(cwd, title);
    if !start_flags.is_empty() {
        line.push(' ');
        line.push_str(start_flags);
    }
    line.push_str(&format!(" cmd.exe /S {switch} \"{}\"", cmd_outer_escape(&inner)));
    line
}

/// cmd 宿主的启动行：能内联就内联；含 `%`/换行或超长时返回 None，由调用方改写批处理包装
#[cfg(any(windows, test))]
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) fn windows_external_cmd_inline(
    cwd: &str,
    binary: &str,
    args: &[String],
    title: Option<&str>,
) -> Option<String> {
    if cmd_inline_unsafe(binary) || args.iter().any(|a| cmd_inline_unsafe(a)) {
        return None;
    }
    let line = windows_external_start_line_cmd(cwd, binary, args, title);
    (line.len() <= WINDOWS_START_LINE_MAX).then_some(line)
}

/// 设置「PowerShell」：可见宿主是 powershell -NoExit -File wrapper；
/// 密钥经 start 环境块继承进会话（与 cmd 路径同口径），ps1 只含启动命令。
#[cfg(any(windows, test))]
pub(super) fn windows_external_start_line_ps(cwd: &str, wrapper: &Path, title: Option<&str>) -> String {
    let mut line = windows_start_prefix(cwd, title);
    line.push_str(" powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -NoExit -File ");
    line.push_str(&format!(
        "\"{}\"",
        wrapper.to_string_lossy().replace('"', "")
    ));
    line
}

/// cmd 命令行上限约 8191；超了改写无密钥的 .cmd 再 /K 它。
#[cfg(any(windows, test))]
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) const WINDOWS_START_LINE_MAX: usize = 7000;

/// .cmd 包装器正文。批处理必须是单字节编码（UTF-16 会被读成乱码）；前两行 ASCII，chcp 65001 之后
/// cmd 按 UTF-8 解码后续行——命令行里的中文 prompt 靠这个存活，别写成 UTF-16/带 BOM
#[cfg(any(windows, test))]
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) fn external_cmd_wrapper_body(binary: &str, args: &[String]) -> String {
    let mut body = String::from("@echo off\r\nchcp 65001 >nul\r\n");
    body.push_str(&batch_quote_arg(binary));
    for a in args {
        body.push(' ');
        body.push_str(&batch_quote_arg(a));
    }
    body.push_str("\r\n");
    body
}

#[cfg(windows)]
pub(super) fn write_external_cmd_wrapper(binary: &str, args: &[String]) -> Result<PathBuf, String> {
    let dir = external_wrapper_dir()?;
    let path = dir.join(format!("launch-{}.cmd", uuid::Uuid::new_v4()));
    let body = external_cmd_wrapper_body(binary, args);
    std::fs::write(&path, body.as_bytes()).map_err(|e| format!("写入外部启动包装器失败: {e}"))?;
    // 只含 binary+args（密钥走环境块不经这里），无需额外 ACL；60s 兜底清理
    schedule_wrapper_cleanup(path.clone());
    Ok(path)
}

#[cfg(target_os = "windows")]
pub(super) fn spawn_windows_start(
    line: &str,
    env: &[(String, String)],
    env_remove: &[String],
) -> Result<(), String> {
    // 两个坑都别改回去：
    // 1) 预加引号的复合命令不能走 Command::args——Rust 会把 " 加壳成 \"，而 cmd 对 /C
    //    之后的文本不认反斜杠转义，start 会把引号标题当程序名。必须 raw_arg 原文直投。
    // 2) 不能直接 spawn powershell/cmd + CREATE_NEW_CONSOLE：dev 实例从 npm/Git Bash
    //    链路继承的 std 句柄是管道不是控制台，会原样遗传给子进程。start 经 ShellExecute
    //    拉起，子进程的 std 挂到它自己的新控制台。外层 cmd CREATE_NO_WINDOW 不可见，
    //    可见窗口由 start 创建——符合「只有用户明确打开的外部终端允许可见窗口」。
    // 3) 更不能 output()/pipe 收尾：start 的子进程继承 cmd 的管道句柄，read-to-EOF
    //    会阻塞到用户关掉外部窗口——同步 command 堵死、整个应用「未响应」（实测复现）。
    //    start 立即返回、cmd 随即退出，wait 只收 cmd 自己，毫秒级。
    let mut c = crate::process::background_command("cmd");
    for (k, v) in env {
        if valid_env_name(k) {
            c.env(k, v);
        }
    }
    for k in env_remove {
        if valid_env_name(k) {
            c.env_remove(k);
        }
    }
    c.arg("/C");
    c.raw_arg(line);
    let mut child = c.spawn().map_err(|e| format!("启动外部终端失败: {e}"))?;
    let status = child.wait().map_err(|e| format!("启动外部终端失败: {e}"))?;
    if !status.success() {
        return Err(format!("启动外部终端失败: {status}"));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub(super) fn open_windows_external(
    pref: &str,
    cwd: &str,
    binary: &str,
    args: &[String],
    env: &[(String, String)],
    env_remove: &[String],
    title: Option<&str>,
) -> Result<(), String> {
    let cwd = expand_home_path(cwd);
    if pref == "powershell" {
        // 密钥放父进程环境块经 start 继承（与 cmd 路径同口径），ps1 只含启动命令与窗口标题
        let wrapper = write_external_wrapper(binary, args, title)?;
        let line = windows_external_start_line_ps(&cwd, &wrapper, title);
        return spawn_windows_start(&line, env, env_remove).map_err(|e| {
            let _ = std::fs::remove_file(&wrapper);
            e
        });
    }
    // cmd / auto：密钥放在父进程环境块，start 继承进可见 cmd。不经 PowerShell，
    // 避免 5.1 当 conhost 把 TUI 卡住，也避免 AMSI 扫描每次新写的 ps1。
    let line = match windows_external_cmd_inline(&cwd, binary, args, title) {
        Some(line) => line,
        None => {
            let wrapper = write_external_cmd_wrapper(binary, args)?;
            windows_external_start_line_cmd(&cwd, &wrapper.to_string_lossy(), &[], title)
        }
    };
    spawn_windows_start(&line, env, env_remove)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(super) fn open_external_terminal(
    cmd: &str,
    pref: &str,
    _cwd: &str,
    _wrapper: &Path,
    env: &[(String, String)],
    env_remove: &[String],
) -> Result<(), String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    // auto 按优先级探测；显式选择只试指定终端，未装则报错（设置页可改选）
    let candidates: Vec<&str> = match pref {
        "auto" | "" => vec![
            "gnome-terminal",
            "konsole",
            "xfce4-terminal",
            "x-terminal-emulator",
            "xterm",
        ],
        other => vec![other],
    };
    for term in candidates {
        if let Some(bin) = resolve_binary(term) {
            let mut c = Command::new(bin);
            // 密钥经 spawn env 由终端进程继承进窗口 shell（与 Windows start 环境块
            // 同口径），包装脚本本体不含凭证
            for (k, v) in env {
                if valid_env_name(k) {
                    c.env(k, v);
                }
            }
            for k in env_remove {
                if valid_env_name(k) {
                    c.env_remove(k);
                }
            }
            // -l -i 交互登录 shell：非交互模式不加载 .zshrc/.bashrc，用户 PATH 会丢
            if term == "gnome-terminal" {
                c.args(["--", &shell, "-l", "-i", "-c", cmd]);
            } else {
                c.args(["-e", &shell, "-l", "-i", "-c", cmd]);
            }
            c.spawn().map_err(|e| format!("启动 {term} 失败: {e}"))?;
            return Ok(());
        }
    }
    Err(match pref {
        "auto" | "" => "未找到可用的终端模拟器（gnome-terminal/konsole/xterm）".into(),
        other => format!("未安装所选终端 {other}（设置页改选其他终端）"),
    })
}

/// 落入 `external-launch/` 的全部临时文件前缀：任何新增写手必须登记在此，
/// 否则进程在 60s 兜底清理前退出时会成为永久滞留文件。
const EXTERNAL_WRAPPER_PREFIXES: &[&str] = &[
    "launch-",
    "claude-settings-",
    "codebuddy-settings-",
    "qwen-settings-",
    "claude-grant-",
];

pub(super) fn external_wrapper_dir_path() -> Result<PathBuf, String> {
    #[cfg(test)]
    {
        if let Some(redirected) = crate::storage::test_config_root() {
            return Ok(redirected.join("external-launch"));
        }
        let thread = format!("{:?}", std::thread::current().id())
            .replace(|c: char| !c.is_ascii_alphanumeric(), "");
        return Ok(std::env::temp_dir()
            .join(format!("ccode-test-config-{thread}"))
            .join("ccode")
            .join("external-launch"));
    }
    #[cfg(not(test))]
    Ok(crate::storage::config_root()
        .ok_or("无法确定平台配置目录")?
        .join("external-launch"))
}

pub(super) fn external_wrapper_dir() -> Result<PathBuf, String> {
    let dir = external_wrapper_dir_path()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建外部启动临时目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("收紧外部启动临时目录权限失败: {e}"))?;
    }
    // Windows：目录在 %APPDATA%\ccode 下，默认 ACL 已是当前用户；不要在启动热路径
    // 同步跑 icacls（Defender 下可卡数秒，表现为「在外部继续」点了很久才弹出窗口）。
    sweep_stale_external_wrappers(&dir);
    Ok(dir)
}

/// 启动时在后台补扫一次 `external-launch/` 与 `agy-settings/` 遗留文件：
/// 60s 兜底线程若在应用退出前未及运行，下次打开 Mesa 立刻回收，不等下一次启动外部终端。
pub(crate) fn sweep_stale_launch_artifacts_at_startup() {
    if let Ok(dir) = external_wrapper_dir_path() {
        if dir.is_dir() {
            sweep_stale_external_wrappers(&dir);
        }
    }
    if let Some(dir) = agy_settings_dir() {
        if dir.is_dir() {
            sweep_stale_agy_settings(&dir);
        }
    }
}

/// 清扫遗留的启动包装器与临时 `--settings` 覆盖文件（best-effort）：
/// 正常寿命 = 脚本首行自删 + 60s 兜底线程；兜底线程没跑到进程就退出时，
/// 靠应用启动与下一次写入前回收，不让旧配置滞留磁盘。
pub(super) fn sweep_stale_external_wrappers(dir: &std::path::Path) {
    let Some(cutoff) =
        std::time::SystemTime::now().checked_sub(std::time::Duration::from_secs(120))
    else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !EXTERNAL_WRAPPER_PREFIXES.iter().any(|p| name.starts_with(p)) {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|mtime| mtime < cutoff);
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

pub(super) fn schedule_wrapper_cleanup(path: PathBuf) {
    #[cfg(test)]
    {
        let _ = path;
        return;
    }
    #[cfg(not(test))]
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(60));
        let _ = std::fs::remove_file(path);
    });
}
