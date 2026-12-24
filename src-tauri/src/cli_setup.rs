//! 「插件、钩子与规则」一览（2026-12-24）：一家 CLI 现在带着哪些插件、钩子、记忆文件和权限规则。
//!
//! 只读它自己的配置文件与目录，不写、不启动 CLI；改动仍走「编辑配置文件」或 CLI 自己的命令。
//! 用户级与项目级都列；项目级从当前目录往上找到仓库根。各家写法见 docs/agent-integration-matrix.md。

use crate::sessions::redact_sensitive_text;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSetupItemDto {
    /// plugin / hook / memory / rule
    pub kind: &'static str,
    pub name: String,
    pub detail: String,
    pub project: bool,
    pub path: String,
    pub enabled: bool,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSetupDto {
    pub items: Vec<CliSetupItemDto>,
    /// 在但读不懂的文件：说出来，不当成「没有」
    pub unreadable: Vec<String>,
}

/// 一格最多显示多少字：钩子命令可能是整段脚本
const DETAIL_CHARS: usize = 300;
/// 往上找仓库根最多几层
const PARENTS: usize = 12;

struct Reader {
    agent: String,
    out: CliSetupDto,
}

impl Reader {
    fn push(&mut self, kind: &'static str, name: &str, detail: &str, at: (&Path, bool), enabled: bool) {
        let clip = |s: &str| redact_sensitive_text(s).chars().take(DETAIL_CHARS).collect::<String>();
        self.out.items.push(CliSetupItemDto {
            kind,
            name: clip(name),
            detail: clip(detail),
            project: at.1,
            path: at.0.to_string_lossy().into_owned(),
            enabled,
        });
    }

    /// 不存在 = None；存在但读不懂记一笔
    fn doc(&mut self, path: &Path) -> Option<Value> {
        if !path.is_file() {
            return None;
        }
        let text = fs::read_to_string(path).ok();
        let toml = path.extension().is_some_and(|e| e == "toml");
        let parsed = text.and_then(|t| {
            if t.trim().is_empty() {
                Some(Value::Object(Default::default()))
            } else if toml {
                toml::from_str(&t).ok()
            } else {
                serde_json::from_str(&crate::mcp::strip_jsonc(&t)).ok()
            }
        });
        if parsed.is_none() {
            self.out.unreadable.push(path.to_string_lossy().into_owned());
        }
        parsed
    }

    /// 一份配置里的全部三样
    fn config(&mut self, path: PathBuf, project: bool) {
        let Some(v) = self.doc(&path) else { return };
        let at = (path.as_path(), project);
        let hooks_on = v.get("disableAllHooks").and_then(Value::as_bool) != Some(true);
        self.hooks(v.get("hooks").unwrap_or(&Value::Null), at, hooks_on);
        self.rules(v.get("permissions").or_else(|| v.get("permission")).unwrap_or(&Value::Null), at);
        for (key, decision) in [("allowed", "allow"), ("exclude", "deny")] {
            for r in list(v.pointer(&format!("/tools/{key}"))) {
                self.push("rule", decision, &one_line(r), at, true);
            }
        }
        for (name, on) in v.get("enabledPlugins").and_then(Value::as_object).into_iter().flatten() {
            self.push("plugin", name, "", at, on.as_bool() != Some(false));
        }
        match v.get("plugins") {
            // Grok：两个名单；Codex 与 Antigravity：一个插件一张表
            Some(p) if self.agent == "grok" => {
                for (key, on) in [("enabled", true), ("disabled", false)] {
                    for n in list(p.get(key)) {
                        self.push("plugin", &one_line(n), "", at, on);
                    }
                }
            }
            Some(Value::Object(map)) => {
                for (name, p) in map.iter().filter(|(_, p)| p.is_object()) {
                    self.push("plugin", name, "", at, p.get("enabled").and_then(Value::as_bool) != Some(false));
                }
            }
            _ => {}
        }
        // OpenCode：npm 包名，或 [包名, 选项]
        for p in list(v.get("plugin")) {
            self.push("plugin", &one_line(p.get(0).unwrap_or(p)), "", at, true);
        }
    }

    /// `{事件: [{matcher, hooks: [处理]}]}`、`{事件: [处理]}`（Cursor）、`[{event, …}]`（Kimi）
    fn hooks(&mut self, v: &Value, at: (&Path, bool), on: bool) {
        for h in v.as_array().into_iter().flatten() {
            self.hook(h.get("event").and_then(Value::as_str).unwrap_or("钩子"), h, h, at, on);
        }
        for (event, groups) in v.as_object().into_iter().flatten() {
            for g in list(Some(groups)) {
                match g.get("hooks").and_then(Value::as_array) {
                    Some(handlers) => handlers.iter().for_each(|h| self.hook(event, g, h, at, on)),
                    None => self.hook(event, g, g, at, on),
                }
            }
        }
    }

    fn hook(&mut self, event: &str, group: &Value, handler: &Value, at: (&Path, bool), on: bool) {
        let run = ["command", "url", "prompt", "tool"].iter().find_map(|k| handler.get(k)).map(one_line);
        let Some(run) = run else { return };
        let matcher = group.get("matcher").and_then(Value::as_str).filter(|m| !m.is_empty() && *m != "*");
        let name = matcher.map_or(event.to_string(), |m| format!("{event} · {m}"));
        self.push("hook", &name, &run, at, on);
    }

    /// `{allow|ask|deny: [规则]}`、Kimi 的 `rules: [{decision, pattern}]`、OpenCode 的 `{工具: 决定 | {模式: 决定}}`
    fn rules(&mut self, v: &Value, at: (&Path, bool)) {
        if self.agent == "opencode" {
            if let Some(all) = v.as_str() {
                self.push("rule", all, "*", at, true);
            }
            for (tool, r) in v.as_object().into_iter().flatten() {
                match r {
                    Value::Object(m) => m.iter().for_each(|(p, d)| self.push("rule", &one_line(d), &format!("{tool}({p})"), at, true)),
                    d => self.push("rule", &one_line(d), tool, at, true),
                }
            }
            return;
        }
        for key in ["deny", "ask", "allow"] {
            for r in list(v.get(key)) {
                self.push("rule", key, &rule_text(r), at, true);
            }
        }
        for r in list(v.get("rules")) {
            let decision = r.get("decision").or_else(|| r.get("action")).map(one_line).unwrap_or_default();
            self.push("rule", &decision, &rule_text(r), at, true);
        }
    }

    /// Codex 的 `rules/*.rules`：一行一个 `prefix_rule(pattern=[…], decision="…")`
    fn codex_rules(&mut self, dir: &Path, project: bool) {
        for path in files(dir, &["rules"]) {
            let Ok(text) = fs::read_to_string(&path) else { continue };
            for body in text.split("prefix_rule(").skip(1) {
                let decision = body.split("decision").nth(1).and_then(|s| s.split('"').nth(1)).unwrap_or("allow");
                let pattern = body.split_once("pattern").map_or(body, |(_, p)| p.trim_start_matches([' ', '=']));
                let pattern = pattern.split_once(']').map_or(pattern, |(p, _)| p).trim_start_matches('[');
                self.push("rule", decision, &pattern.split_whitespace().collect::<Vec<_>>().join(" "), (&path, project), true);
            }
        }
    }

    /// Gemini 的 `policies/*.toml`
    fn gemini_policies(&mut self, dir: &Path) {
        for path in files(dir, &["toml"]) {
            let Some(v) = self.doc(&path) else { continue };
            for r in list(v.get("rule")) {
                let text = ["toolName", "mcpName", "commandPrefix", "commandRegex", "argsPattern"]
                    .iter()
                    .filter_map(|k| r.get(k).map(one_line))
                    .collect::<Vec<_>>()
                    .join(" ");
                self.push("rule", &r.get("decision").map(one_line).unwrap_or_default(), &text, (&path, false), true);
            }
        }
    }

    /// 一个插件一个目录，里面有清单文件（Gemini、Qwen 的扩展）
    fn extensions(&mut self, dir: &Path, manifest: &str, project: bool) {
        for e in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = e.path().join(manifest);
            let Some(v) = self.doc(&path) else { continue };
            let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
            self.push("plugin", &s("name"), format!("{} {}", s("version"), s("description")).trim(), (&path, project), true);
        }
    }

    fn memory(&mut self, path: &Path, project: bool) {
        if let Ok(text) = fs::read_to_string(path) {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            self.push("memory", &name, &format!("{} 行", text.lines().count()), (path, project), true);
        }
    }
}

fn list(v: Option<&Value>) -> impl Iterator<Item = &Value> {
    v.and_then(Value::as_array).into_iter().flatten()
}

fn one_line(v: &Value) -> String {
    v.as_str().map_or_else(|| v.to_string(), |s| s.split_whitespace().collect::<Vec<_>>().join(" "))
}

fn rule_text(r: &Value) -> String {
    let part = |k: &str| r.get(k).map(one_line);
    match (r.as_str(), part("pattern"), part("tool"), part("match")) {
        (Some(s), ..) => s.to_string(),
        (_, Some(p), ..) => p,
        (_, _, Some(t), Some(m)) => format!("{t}({m})"),
        (_, _, Some(t), None) => t,
        _ => one_line(r),
    }
}

fn files(dir: &Path, exts: &[&str]) -> Vec<PathBuf> {
    let ok = |p: &PathBuf| p.is_file() && p.extension().is_some_and(|e| exts.iter().any(|x| e == *x));
    let mut out: Vec<PathBuf> = fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(ok).collect();
    out.sort();
    out
}

/// 当前目录往上到仓库根；不在仓库里就只看当前目录
fn project_dirs(cwd: &Path) -> Vec<PathBuf> {
    let up: Vec<PathBuf> = cwd.ancestors().take(PARENTS).map(Path::to_path_buf).collect();
    let n = up.iter().position(|d| d.join(".git").exists()).unwrap_or(0);
    up[..=n].to_vec()
}

/// 各家：配置文件（相对配置目录 / 相对项目目录）、规则文件名、规则目录
struct Layout {
    user_configs: &'static [&'static str],
    project_dir: &'static str,
    project_configs: &'static [&'static str],
    memory: &'static [&'static str],
}

fn layout(agent: &str) -> Option<Layout> {
    const SETTINGS: &[&str] = &["settings.json"];
    const LOCAL: &[&str] = &["settings.json", "settings.local.json"];
    let l = |user_configs, project_dir, project_configs, memory| Some(Layout { user_configs, project_dir, project_configs, memory });
    match agent {
        "claude-code" => l(SETTINGS, ".claude", LOCAL, &["CLAUDE.md", "CLAUDE.local.md"]),
        "codebuddy" => l(SETTINGS, ".codebuddy", LOCAL, &["CODEBUDDY.md", "CODEBUDDY.local.md", "AGENTS.md"]),
        "qwen" => l(SETTINGS, ".qwen", SETTINGS, &["QWEN.md", "AGENTS.md"]),
        "gemini" => l(SETTINGS, ".gemini", SETTINGS, &["GEMINI.md"]),
        "codex" => l(&["config.toml", "hooks.json"], ".codex", &["config.toml", "hooks.json"], &["AGENTS.override.md", "AGENTS.md"]),
        "opencode" => l(&["opencode.json", "opencode.jsonc"], ".opencode", &["opencode.json", "opencode.jsonc"], &["AGENTS.md"]),
        "kimi" => l(&["config.toml"], ".kimi-code", &[], &["AGENTS.md"]),
        "grok" => l(&["config.toml"], ".grok", &["config.toml"], &["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"]),
        "cursor" => l(&["cli-config.json", "hooks.json"], ".cursor", &["cli.json", "hooks.json"], &["AGENTS.md", "CLAUDE.md"]),
        "agy" => l(SETTINGS, ".agents", &[], &["AGENTS.md", "GEMINI.md"]),
        _ => None,
    }
}

pub(crate) fn collect(agent: &str, root: &Path, cwd: Option<&Path>) -> CliSetupDto {
    let Some(l) = layout(agent) else { return CliSetupDto::default() };
    let mut r = Reader { agent: agent.into(), out: CliSetupDto::default() };
    for f in l.user_configs {
        r.config(root.join(f), false);
    }
    // Antigravity 的插件、钩子与全局规则在 `~/.gemini/config`，不在自己的目录
    let shared = if agent == "agy" { root.with_file_name("config") } else { root.to_path_buf() };
    for f in l.memory {
        r.memory(&shared.join(f), false);
    }
    for f in files(&shared.join("rules"), &["md", "mdc"]) {
        r.memory(&f, false);
    }
    match agent {
        "codex" => r.codex_rules(&root.join("rules"), false),
        "gemini" => {
            r.gemini_policies(&root.join("policies"));
            r.extensions(&root.join("extensions"), "gemini-extension.json", false);
        }
        "qwen" => {
            r.extensions(&root.join("extensions"), "qwen-extension.json", false);
            r.memory(&root.join("memories").join("MEMORY.md"), false);
        }
        "grok" => files(&root.join("hooks"), &["json"]).into_iter().for_each(|f| r.config(f, false)),
        "opencode" => ["plugin", "plugins"].iter().for_each(|d| r.opencode_files(&root.join(d), false)),
        "kimi" => {
            let path = root.join("plugins").join("installed.json");
            let v = r.doc(&path).unwrap_or_default();
            for p in list(v.get("plugins")) {
                let name = p.get("id").or_else(|| p.get("name")).map(one_line).unwrap_or_default();
                r.push("plugin", &name, "", (&path, false), p.get("enabled").and_then(Value::as_bool) != Some(false));
            }
        }
        "agy" => {
            r.config(shared.join("config.json"), false);
            let path = shared.join("hooks.json");
            // 顶层是一组组命名的钩子
            for group in r.doc(&path).iter().filter_map(Value::as_object).flat_map(|m| m.values()) {
                r.hooks(group, (&path, false), true);
            }
        }
        _ => {}
    }
    let Some(cwd) = cwd else { return r.out };
    if agent == "claude-code" {
        let enc: String = cwd.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        r.memory(&root.join("projects").join(enc).join("memory").join("MEMORY.md"), true);
    }
    for dir in project_dirs(cwd) {
        let own = dir.join(l.project_dir);
        // 在家目录里开的对话：`~/.claude` 已经按用户级列过
        if crate::paths::same_path(&own.to_string_lossy(), &root.to_string_lossy()) {
            continue;
        }
        l.project_configs.iter().for_each(|f| r.config(own.join(f), true));
        for f in l.memory {
            r.memory(&dir.join(f), true);
            r.memory(&own.join(f), true);
        }
        files(&own.join("rules"), &["md", "mdc"]).iter().for_each(|f| r.memory(f, true));
        match agent {
            "codex" => r.codex_rules(&own.join("rules"), true),
            "grok" => files(&own.join("hooks"), &["json"]).into_iter().for_each(|f| r.config(f, true)),
            "gemini" => r.extensions(&own.join("extensions"), "gemini-extension.json", true),
            "qwen" => r.extensions(&own.join("extensions"), "qwen-extension.json", true),
            "opencode" => {
                l.project_configs.iter().for_each(|f| r.config(dir.join(f), true));
                ["plugin", "plugins"].iter().for_each(|d| r.opencode_files(&own.join(d), true));
            }
            _ => {}
        }
    }
    r.out
}

impl Reader {
    fn opencode_files(&mut self, dir: &Path, project: bool) {
        for f in files(dir, &["ts", "js"]) {
            let name = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            self.push("plugin", &name, "", (&f, project), true);
        }
    }
}

/// 一家 CLI 的插件、钩子、记忆文件与权限规则（只读）
#[tauri::command]
pub async fn cli_setup_overview(agent: String, cwd: Option<String>) -> Result<CliSetupDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::agent_specs::agent_config_root(&agent).ok_or("没找到这家的配置目录")?;
        let cwd = cwd.filter(|c| !c.trim().is_empty()).map(PathBuf::from);
        Ok(collect(&agent, &root, cwd.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new() -> Self {
            let d = std::env::temp_dir().join(format!("ccode-test-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(d.join("proj").join(".git")).unwrap();
            Dir(d)
        }
        fn put(&self, rel: &str, text: &str) {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
        /// `种类 名字 | 内容`，项目级前面带 P，关掉的末尾带 off
        fn rows(&self, agent: &str) -> Vec<String> {
            let got = collect(agent, &self.0.join("root"), Some(&self.0.join("proj").join("sub")));
            let mut rows: Vec<String> = got
                .items
                .iter()
                .map(|i| format!("{}{} {} | {}{}", if i.project { "P " } else { "" }, i.kind, i.name, i.detail, if i.enabled { "" } else { " off" }))
                .collect();
            rows.sort();
            rows
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).ok();
        }
    }

    #[test]
    fn claude_lists_user_and_project_setup_and_hides_secrets() {
        let d = Dir::new();
        d.put("root/settings.json", r#"{"enabledPlugins":{"lsp@m":true,"old@m":false},"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"check --key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}]}]}}"#);
        d.put("root/CLAUDE.md", "一\n二\n");
        d.put("proj/.claude/settings.local.json", r#"{"permissions":{"allow":["Bash(npm test)"],"deny":["Read(.env)"]}}"#);
        d.put("proj/CLAUDE.md", "x");
        d.put("proj/.claude/settings.json", "{坏的");
        let rows = d.rows("claude-code");
        assert!(rows.iter().any(|r| r.starts_with("hook PreToolUse · Bash | check") && !r.contains("AbCdEfGh")), "{rows:?}");
        for want in ["plugin lsp@m | ", "plugin old@m |  off", "memory CLAUDE.md | 2 行", "P memory CLAUDE.md | 1 行", "P rule allow | Bash(npm test)", "P rule deny | Read(.env)"] {
            assert!(rows.iter().any(|r| r == want), "{want}：{rows:?}");
        }
        assert_eq!(collect("claude-code", &d.0.join("root"), Some(&d.0.join("proj"))).unreadable.len(), 1, "读不懂的文件要说出来");
    }

    #[test]
    fn other_layouts() {
        let d = Dir::new();
        d.put("root/config.toml", "[plugins.\"pdf@x\"]\nenabled = false\n");
        d.put("root/rules/default.rules", "prefix_rule(pattern=[\"git\", \"push\"], decision=\"prompt\")\nprefix_rule(pattern=[\"ls\"])\n");
        assert_eq!(d.rows("codex"), ["plugin pdf@x |  off", "rule allow | \"ls\"", "rule prompt | \"git\", \"push\""]);

        let d = Dir::new();
        d.put("root/config.toml", "[[hooks]]\nevent = \"Stop\"\ncommand = \"beep\"\n[[permission.rules]]\ndecision = \"deny\"\npattern = \"Bash(rm *)\"\n");
        d.put("root/plugins/installed.json", r#"{"version":1,"plugins":[{"id":"team","enabled":true}]}"#);
        assert_eq!(d.rows("kimi"), ["hook Stop | beep", "plugin team | ", "rule deny | Bash(rm *)"]);

        let d = Dir::new();
        d.put("proj/opencode.jsonc", "{ // 注释\n \"plugin\": [\"a\", [\"b\", {}]], \"permission\": {\"bash\": {\"git *\": \"allow\"}, \"edit\": \"ask\"} }");
        assert_eq!(d.rows("opencode"), ["P plugin a | ", "P plugin b | ", "P rule allow | bash(git *)", "P rule ask | edit"]);

        let d = Dir::new();
        d.put("root/config.toml", "[plugins]\nenabled = [\"t\"]\ndisabled = [\"u\"]\n[permission]\nallow = [\"Bash(ls)\"]\n");
        d.put("proj/.grok/hooks/a.json", r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x"}]}]}}"#);
        assert_eq!(d.rows("grok"), ["P hook Stop | x", "plugin t | ", "plugin u |  off", "rule allow | Bash(ls)"]);

        let d = Dir::new();
        d.put("config/hooks.json", r#"{"mine":{"Stop":[{"command":"a"}],"PreToolUse":[{"matcher":"*","hooks":[{"command":"b"}]}]}}"#);
        d.put("config/config.json", r#"{"plugins":{"swarm":{"enabled":true}}}"#);
        assert_eq!(d.rows("agy"), ["hook PreToolUse | b", "hook Stop | a", "plugin swarm | "]);

        let d = Dir::new();
        d.put("root/hooks.json", r#"{"version":1,"hooks":{"stop":[{"command":"c"}]}}"#);
        d.put("proj/.cursor/rules/a.mdc", "x");
        assert_eq!(d.rows("cursor"), ["P memory a.mdc | 1 行", "hook stop | c"]);

        let d = Dir::new();
        d.put("root/policies/a.toml", "[[rule]]\ntoolName = \"run_shell_command\"\ncommandPrefix = \"rm\"\ndecision = \"deny\"\n");
        d.put("root/extensions/e/gemini-extension.json", r#"{"name":"e","version":"1.0"}"#);
        assert_eq!(d.rows("gemini"), ["plugin e | 1.0", "rule deny | run_shell_command rm"]);
    }
}
