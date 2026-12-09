//! 统一后台 Git 子进程执行器。
//!
//! 收敛全仓各模块分散拉起 `git` 子进程时的四项环境与生命周期加固：
//! 1. 二进制解析统一走 `agents::resolve_binary("git")`（兼容 macOS/Linux 短 PATH 与 Windows 新装 Git 注册表 PATH）；
//! 2. 环境加固：统一注入 `GIT_TERMINAL_PROMPT=0`（防后台卡在凭据交互）、只读命令自动注入 `GIT_OPTIONAL_LOCKS=0`（防与用户/Agent 争抢 `index.lock`）；
//! 3. 跨平台与 UTF-8 路径：统一注入 `-c core.quotepath=false`（防中文文件名转义成八进制）与 Windows `-c core.longpaths=true`；
//! 4. Windows 无黑窗（经 `process::background_command` 设 `CREATE_NO_WINDOW`）及限时执行 + 超时进程树回收（经 `process::capture_command`）。

use std::path::Path;
use std::process::Output;
use std::time::Duration;

/// 每次后台调用的上限输出（32 MB），防异常超大 diff 撑爆内存
const DEFAULT_MAX_OUTPUT_BYTES: usize = 32 * 1024 * 1024;

/// Windows 打开 `core.longpaths`（突破 MAX_PATH 260 限制），只作用于单次命令行调用，不改用户全局 gitconfig。
pub(crate) const PLATFORM_GIT_CONFIG: &[&str] = if cfg!(windows) {
    &["-c", "core.longpaths=true"]
} else {
    &[]
};

/// 判定本次 git 参数是否严格只读：只读命令自动带上 `GIT_OPTIONAL_LOCKS=0`。
pub(crate) fn is_readonly_git_args(args: &[&str]) -> bool {
    let mut i = 0;
    while i < args.len() {
        let a = args[i];
        if a == "-c" || a == "-C" || a == "--git-dir" || a == "--work-tree" || a == "--namespace" {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        let rest = &args[i + 1..];
        return match a {
            "status" | "diff" | "diff-files" | "diff-index" | "diff-tree" | "rev-parse"
            | "rev-list" | "log" | "show" | "for-each-ref" | "merge-base" | "merge-tree"
            | "cat-file" | "ls-files" | "symbolic-ref" | "describe" | "shortlog" | "blame" => true,
            "worktree" => rest.first().copied() == Some("list"),
            "branch" => {
                !rest.iter().any(|x| {
                    matches!(
                        *x,
                        "-d" | "-D" | "-m" | "-M" | "-c" | "-C" | "--delete" | "--move" | "--copy"
                    )
                }) && rest.iter().any(|x| matches!(*x, "--show-current" | "--list" | "-l"))
            }
            "config" => rest
                .iter()
                .any(|x| matches!(*x, "--get" | "--get-all" | "--list" | "-l")),
            "remote" => rest
                .iter()
                .any(|x| matches!(*x, "get-url" | "-v" | "--verbose" | "show")),
            _ => false,
        };
    }
    false
}

/// 构造已完成全部环境、编码与平台加固的 `BackgroundCommand`（供需要追加 `GIT_INDEX_FILE` / `LC_MESSAGES` / `stdin` 的调用方定制）。
pub(crate) fn git_command<P, I, S>(
    cwd: P,
    args: I,
) -> Result<crate::process::BackgroundCommand, String>
where
    P: AsRef<Path>,
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let git = crate::agents::resolve_binary("git").ok_or("找不到 git 可执行文件，请先安装 git")?;
    let collected: Vec<String> = args.into_iter().map(|s| s.as_ref().to_string()).collect();
    let borrowed: Vec<&str> = collected.iter().map(String::as_str).collect();

    let mut cmd = crate::process::background_command(git);
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    if is_readonly_git_args(&borrowed) {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    cmd.arg("-C")
        .arg(cwd.as_ref())
        .args(["-c", "core.quotepath=false"])
        .args(PLATFORM_GIT_CONFIG)
        .args(&collected);
    Ok(cmd)
}

/// 同步执行后台 git 并返回标准 `Output`。
pub(crate) fn run_output<P: AsRef<Path>>(cwd: P, args: &[&str]) -> Result<Output, String> {
    git_command(cwd, args)?
        .output()
        .map_err(|e| format!("执行 git 失败: {e}"))
}

/// 限时执行后台 git，超时自动回收整个子进程树。
pub(crate) fn run_timed<P, I, S>(
    cwd: P,
    args: I,
    timeout: Duration,
) -> Result<crate::process::CapturedOutput, String>
where
    P: AsRef<Path>,
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut cmd = git_command(cwd, args)?;
    crate::process::capture_command(&mut cmd, timeout, DEFAULT_MAX_OUTPUT_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn readonly_detection_distinguishes_queries_from_mutations() {
        assert!(is_readonly_git_args(&["status", "--porcelain"]));
        assert!(is_readonly_git_args(&["-c", "foo=bar", "diff", "HEAD"]));
        assert!(is_readonly_git_args(&["merge-tree", "--write-tree", "a", "b"]));
        assert!(is_readonly_git_args(&["worktree", "list", "--porcelain"]));
        assert!(is_readonly_git_args(&["branch", "--show-current"]));
        assert!(is_readonly_git_args(&["config", "--get", "user.name"]));

        assert!(!is_readonly_git_args(&["add", "."]));
        assert!(!is_readonly_git_args(&["commit", "-m", "msg"]));
        assert!(!is_readonly_git_args(&["worktree", "add", "/tmp/x"]));
        assert!(!is_readonly_git_args(&["branch", "-D", "feat"]));
        assert!(!is_readonly_git_args(&["config", "user.name", "Alice"]));
    }

    #[test]
    fn run_timed_keeps_utf8_chinese_paths_unescaped() {
        if crate::agents::resolve_binary("git").is_none() {
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "mesa-git-exec-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let init = run_timed(&dir, ["init"], Duration::from_secs(10)).unwrap();
        assert!(!init.timed_out && init.status.is_some_and(|s| s.success()));

        fs::write(dir.join("中文图表说明.md"), "hello\n").unwrap();
        let st = run_timed(&dir, ["status", "--porcelain"], Duration::from_secs(10)).unwrap();
        let out = String::from_utf8_lossy(&st.stdout);
        assert!(
            out.contains("中文图表说明.md"),
            "status 输出不应把中文转义成八进制: {out}"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
