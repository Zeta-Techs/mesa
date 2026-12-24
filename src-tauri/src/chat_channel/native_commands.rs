//! Codex 与 OpenCode 1.x 原生模式里的斜杠命令、`!` 命令与快速模式（2026-12-24 本机假网关实测）。
//! 其余几家的命令清单由协议自己推来（ACP `available_commands_update`、Claude `initialize`），当正文发过去就会执行。
//!
//! - Codex 0.180.0：`skills/list` 列技能，发送时在 `turn/start` 的 input 里加一项 `{type: skill, name, path}`；
//!   `thread/shellCommand` 跑 `!` 命令（同它自己的终端：按你的权限直接执行，不经沙箱）；快速模式是
//!   `thread/settings/update` 的 `serviceTier: priority`，`model/list` 里写着哪些模型有。
//! - OpenCode 1.19.6：`GET /command` 列命令与技能，`POST /session/{id}/command` 执行（回包要等整轮跑完）；
//!   `POST /session/{id}/shell` 跑 `!` 命令；`GET /config/providers` 的 `variants` 是各模型的思考档。

use super::session_options::FAST_MODE;
use super::*;
use std::collections::{HashMap, HashSet};

/// 一整轮都在这个请求里等：给足时间，真断了由事件流收尾
const TURN_TIMEOUT: Duration = Duration::from_secs(6 * 3600);
const FAST_TIER: &str = "priority";

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn command(name: &str, description: Option<&str>) -> ChannelCommandDto {
    let short = |d: &str| crate::sessions::redact_sensitive_text(d).chars().take(160).collect::<String>();
    ChannelCommandDto { name: name.to_string(), description: description.map(short), input_hint: None }
}

/// 「/名字 参数」→（名字，参数）
fn split_command(message: &str) -> Option<(&str, &str)> {
    let rest = message.trim().strip_prefix('/')?;
    let (name, args) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    (!name.is_empty()).then_some((name, args.trim()))
}

/// 「!命令」→ 命令
pub(super) fn shell_line(message: &str) -> Option<&str> {
    message.trim().strip_prefix('!').map(str::trim).filter(|c| !c.is_empty())
}

// ===== Codex =====

/// 技能名 → SKILL.md 路径、有快速档的模型、开没开
#[derive(Debug, Clone, Default)]
pub(crate) struct CodexCatalog {
    skills: HashMap<String, String>,
    fast_models: HashSet<String>,
    pub(super) fast: bool,
}

/// `skills/list` 回包 → 菜单与路径表；关掉的不列
fn codex_skills(r: &Value) -> (Vec<ChannelCommandDto>, HashMap<String, String>) {
    let entries = r.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut menu: Vec<ChannelCommandDto> = Vec::new();
    let mut paths = HashMap::new();
    for s in entries.iter().filter_map(|e| e.get("skills")?.as_array()).flatten() {
        let (Some(name), Some(path)) = (text(s, "name"), text(s, "path")) else { continue };
        if s.get("enabled").and_then(Value::as_bool) == Some(false) || paths.contains_key(name) {
            continue;
        }
        paths.insert(name.to_string(), path.to_string());
        menu.push(command(name, text(s, "description")));
    }
    (menu, paths)
}

fn codex_fast_models(r: &Value) -> HashSet<String> {
    let list = r.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
    let fast = |m: &Value| {
        m.get("serviceTiers").and_then(Value::as_array).is_some_and(|t| t.iter().any(|t| text(t, "id") == Some(FAST_TIER)))
    };
    list.iter().filter(|m| fast(m)).filter_map(|m| text(m, "model").or_else(|| text(m, "id"))).map(String::from).collect()
}

/// 对话开好之后问一次技能与模型目录（`skills/changed` 时重问技能）；问不到就少一份菜单，不影响聊天
pub(super) fn refresh_codex(ch: &Arc<Channel>, models: bool) {
    let ch = ch.clone();
    std::thread::spawn(move || {
        if let Ok(r) = codex_request(&ch, "skills/list", |_| json!({})) {
            let (menu, paths) = codex_skills(&r);
            if let Ok(mut st) = ch.codex.lock() {
                st.catalog.skills = paths;
            }
            feed(&ch, vec![ChannelEvent::Commands(menu), ChannelEvent::Extras(ExtrasPatch::CanShell)]);
        }
        if !models {
            return;
        }
        if let Ok(r) = codex_request(&ch, "model/list", |_| json!({})) {
            if let Ok(mut st) = ch.codex.lock() {
                st.catalog.fast_models = codex_fast_models(&r);
            }
            report_codex_options(&ch);
        }
    });
}

/// 快速模式跟着模型走：换了模型重报一次
pub(super) fn report_codex_options(ch: &Channel) {
    let Some(options) = ch.codex.lock().ok().map(|st| {
        let offered = st.current_model.as_ref().is_some_and(|m| st.catalog.fast_models.contains(m));
        offered.then(|| session_options::fast_mode(st.catalog.fast)).into_iter().collect::<Vec<_>>()
    }) else {
        return;
    };
    feed(ch, vec![ChannelEvent::Extras(ExtrasPatch::Options { options, model_notes: Default::default() })]);
}

pub(super) fn set_codex_option(ch: &Channel, id: &str, value: &str) -> Result<(), String> {
    if id != FAST_MODE {
        return Err("这个选项现在不能这样设".into());
    }
    let on = value == "true";
    let tier = if on { json!(FAST_TIER) } else { Value::Null };
    codex_request(ch, "thread/settings/update", |t| json!({ "threadId": t, "serviceTier": tier }))?;
    if let Ok(mut st) = ch.codex.lock() {
        st.catalog.fast = on;
    }
    Ok(())
}

/// 这句是在点某个技能：给 input 加的那一项
pub(super) fn codex_skill_input(ch: &Channel, message: &str) -> Option<Value> {
    let (name, _) = split_command(message)?;
    let st = ch.codex.lock().ok()?;
    let path = st.catalog.skills.get(name)?;
    Some(json!({ "type": "skill", "name": name, "path": path }))
}

pub(super) fn codex_shell(ch: &Channel, line: &str) -> Result<(), String> {
    codex_request(ch, "thread/shellCommand", |t| json!({ "threadId": t, "command": line })).map(|_| ())
}

// ===== OpenCode 1.x =====

/// 命令名单、模型 → 思考档、当前思考档
#[derive(Debug, Clone, Default)]
pub(crate) struct OpenCodeCatalog {
    commands: HashSet<String>,
    variants: HashMap<String, Vec<String>>,
    pub(super) effort: Option<String>,
}

impl OpenCodeCatalog {
    /// 这个模型有哪些思考档（开头补「默认」）；没有的返回空
    pub(super) fn levels(&self, provider: Option<&str>, model: Option<&str>) -> Vec<String> {
        let key = format!("{}/{}", provider.unwrap_or_default(), model.unwrap_or_default());
        let levels = self.variants.get(&key).filter(|l| !l.is_empty());
        levels.map(|l| std::iter::once("default".to_string()).chain(l.iter().cloned()).collect()).unwrap_or_default()
    }

    /// 发送时带的思考档：换到没有这一档的模型就不带
    pub(super) fn variant(&self, provider: Option<&str>, model: Option<&str>) -> Option<&str> {
        let effort = self.effort.as_deref()?;
        self.levels(provider, model).iter().any(|l| l == effort).then_some(effort)
    }
}

fn opencode_menu(r: &Value) -> Vec<ChannelCommandDto> {
    let list = r.as_array().map(Vec::as_slice).unwrap_or_default();
    list.iter().filter_map(|c| Some(command(text(c, "name")?, text(c, "description")))).collect()
}

fn opencode_variants(r: &Value) -> HashMap<String, Vec<String>> {
    let mut out = HashMap::new();
    for p in r.get("providers").and_then(Value::as_array).into_iter().flatten() {
        let Some(pid) = text(p, "id") else { continue };
        for (mid, m) in p.get("models").and_then(Value::as_object).into_iter().flatten() {
            let levels = m.get("variants").and_then(Value::as_object).map(|v| v.keys().cloned().collect::<Vec<_>>());
            out.insert(format!("{pid}/{mid}"), sort_levels(levels.unwrap_or_default()));
        }
    }
    out
}

/// 从低到高排；不认识的放最后
fn sort_levels(mut levels: Vec<String>) -> Vec<String> {
    const ORDER: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    levels.sort_by_key(|l| ORDER.iter().position(|o| o == l).unwrap_or(ORDER.len()));
    levels
}

/// 对话开好之后问一次命令与思考档
pub(super) fn refresh_opencode(ch: &Arc<Channel>) {
    let ch = ch.clone();
    std::thread::spawn(move || {
        let Some((base, password)) = mcp_live::opencode_base(&ch) else { return };
        let ask = |segments: &[&str]| mcp_live::opencode(&base, &password, segments, None, CODEX_CALL_TIMEOUT);
        let menu = ask(&["command"]).map(|r| opencode_menu(&r)).unwrap_or_default();
        let variants = ask(&["config", "providers"]).map(|r| opencode_variants(&r)).unwrap_or_default();
        let Some(cfg) = ch.opencode.lock().ok().map(|mut rt| {
            rt.catalog.commands = menu.iter().map(|c| c.name.clone()).collect();
            rt.catalog.variants = variants;
            opencode_native_config(&rt)
        }) else {
            return;
        };
        feed(
            &ch,
            vec![ChannelEvent::Commands(menu), ChannelEvent::Extras(ExtrasPatch::CanShell), ChannelEvent::NativeConfig(cfg)],
        );
    });
}

/// 换思考档：下一句起带上（OpenCode 按句指定，不用重开）
pub(super) fn set_opencode_effort(ch: &Channel, effort: &str) -> Result<String, String> {
    let want = effort.trim().to_lowercase();
    let cfg = {
        let mut rt = ch.opencode.lock().map_err(|_| "实时通道不可用")?;
        let level = (!want.is_empty() && want != "default").then_some(want);
        let levels = rt.catalog.levels(rt.provider_id.as_deref(), rt.model_id.as_deref());
        if level.as_ref().is_some_and(|l| !levels.contains(l)) {
            return Err("这个模型没有这一档".into());
        }
        rt.catalog.effort = level;
        opencode_native_config(&rt)
    };
    let now = cfg.effort.clone();
    feed(ch, vec![ChannelEvent::NativeConfig(cfg)]);
    Ok(now.unwrap_or_else(|| "default".into()))
}

/// `!` 命令与斜杠命令 → 请求地址末段与请求体；都不是就 None（当普通的一句话发）
fn opencode_call(message: &str, rt: &OpenCodeRuntime) -> Option<(&'static str, Value)> {
    let agent = if rt.discuss { "plan" } else { "build" };
    let (pid, mid) = (rt.provider_id.as_deref(), rt.model_id.as_deref());
    if let Some(line) = shell_line(message) {
        let mut body = json!({ "agent": agent, "command": line });
        if let (Some(p), Some(m)) = (pid, mid) {
            body["model"] = json!({ "providerID": p, "modelID": m });
        }
        return Some(("shell", body));
    }
    let (name, args) = split_command(message)?;
    if !rt.catalog.commands.contains(name) {
        return None;
    }
    let mut body = json!({ "command": name, "arguments": args });
    if rt.discuss {
        body["agent"] = json!(agent);
    }
    if let (Some(p), Some(m)) = (pid, mid) {
        body["model"] = json!(format!("{p}/{m}"));
    }
    if let Some(v) = rt.catalog.variant(pid, mid) {
        body["variant"] = json!(v);
    }
    Some(("command", body))
}

/// 这句是命令就执行并返回 true。请求要等整轮跑完才回，放到后台等，出错再说一声
pub(super) fn run_opencode(ch: &Channel, sid: &str, message: &str, running: bool) -> Result<bool, String> {
    let rt = ch.opencode.lock().map(|r| r.clone()).unwrap_or_default();
    let Some((action, body)) = opencode_call(message, &rt) else { return Ok(false) };
    let Some((base, password)) = mcp_live::opencode_base(ch) else { return Ok(false) };
    if running {
        return Err("这一轮还没结束，等它结束再用命令".into());
    }
    let (tab, sid) = (ch.tab_id.clone(), sid.to_string());
    std::thread::spawn(move || {
        if let Err(e) = mcp_live::opencode(&base, &password, &["session", &sid, action], Some(body), TURN_TIMEOUT) {
            if let Some(ch) = channel_for_tab(&tab) {
                feed(&ch, vec![ChannelEvent::Notice(format!("命令没有执行成功：{e}"))]);
            }
        }
    });
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_skills_and_fast_models_come_from_its_catalog() {
        let (menu, paths) = codex_skills(&json!({ "data": [{ "cwd": "/w", "skills": [
            { "name": "hello", "description": "say hello", "path": "/s/hello/SKILL.md", "enabled": true },
            { "name": "off", "path": "/s/off/SKILL.md", "enabled": false } ] }] }));
        assert_eq!((menu.len(), menu[0].name.as_str(), paths["hello"].as_str()), (1, "hello", "/s/hello/SKILL.md"));
        let fast = codex_fast_models(&json!({ "data": [
            { "id": "a", "model": "a", "serviceTiers": [{ "id": "priority", "name": "Fast" }] }, { "id": "b", "model": "b", "serviceTiers": [] } ] }));
        assert!(fast.contains("a") && !fast.contains("b"));
    }

    /// OpenCode 1.19.6 实录的请求形状
    #[test]
    fn opencode_commands_shell_lines_and_levels() {
        let mut rt = OpenCodeRuntime { provider_id: Some("mesa".into()), model_id: Some("gpt-5.5".into()), ..Default::default() };
        rt.catalog.commands = ["hello".to_string()].into();
        rt.catalog.variants = opencode_variants(&json!({ "providers": [{ "id": "mesa", "models": {
            "gpt-5.5": { "variants": { "high": {}, "low": {}, "medium": {} } }, "plain": {} } }] }));
        rt.catalog.effort = Some("high".into());
        assert_eq!(rt.catalog.levels(Some("mesa"), Some("gpt-5.5")), ["default", "low", "medium", "high"]);
        assert_eq!(rt.catalog.variant(Some("mesa"), Some("plain")), None);
        assert_eq!(
            opencode_call("/hello Bob Li", &rt),
            Some(("command", json!({ "command": "hello", "arguments": "Bob Li", "model": "mesa/gpt-5.5", "variant": "high" })))
        );
        assert_eq!(
            opencode_call("! echo hi", &rt),
            Some(("shell", json!({ "agent": "build", "command": "echo hi", "model": { "providerID": "mesa", "modelID": "gpt-5.5" } })))
        );
        assert_eq!(opencode_call("/models", &rt), None);
        assert_eq!(opencode_call("说说 /hello", &rt), None);
    }
}
