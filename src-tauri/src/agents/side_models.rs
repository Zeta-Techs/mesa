//! 主对话以外点名的模型：Codex、OpenCode 的子 Agent 与后台小任务。启动注入与「设为全局」共用一份键表。
//!
//! 两家都会读磁盘上的全局配置：别的连接设为全局时留下的子 Agent / 标题模型，不盖掉就会在这次的会话里
//! 报「模型不存在」（Codex）或把请求发到那条连接的网关（OpenCode）。两种都是假网关实测，2026-12-24。

use crate::profiles::Profile;
use serde_json::{json, Value};

/// Codex 派子 Agent 时默认用的模型
const CODEX_SUBAGENT_KEY: &[&str] = &["agents", "default_subagent_model"];

/// Codex 里另外点名模型的几处（`/review`、子 agent、记忆整理）：磁盘上常是官方模型名，走中转时照发就报模型不存在
/// （0.164 二进制里都有这几个键；cc-switch 把它们算作连接键）。全局写入与启动同一张表
pub(crate) const CODEX_SIDE_MODEL_KEYS: &[&[&str]] = &[
    &["review_model"],
    CODEX_SUBAGENT_KEY,
    &["memories", "extract_model"],
    &["memories", "consolidation_model"],
];

/// 二进制里有 `agents.default_subagent_model` 的最低版本。更早的版本把 `[agents]` 下不认识的键当成角色定义，
/// 写进去整份配置可能读不了，所以查不到版本也不写
const CODEX_SUBAGENT_MIN: (u32, u32, u32) = (0, 164, 0);

/// 连接指定的 Codex 子 Agent 模型。必须在名单里：Codex 只认模型目录里有的，目录就是这份名单
pub(crate) fn codex_subagent(profile: &Profile) -> Option<&str> {
    profile
        .listed_subagent()
        .filter(|_| super::codex_cli_version().is_some_and(|v| v >= CODEX_SUBAGENT_MIN))
}

/// 中转启动的 -c 参数（只盖本进程）：连接指定了子 Agent 模型就用它；其余几处磁盘设过的改成这次的模型，
/// 没设的不加，让 Codex 自己继承主模型
pub(crate) fn codex_relay_model_args(cfg: Option<&toml::Value>, model: Option<&str>, subagent: Option<&str>) -> Vec<String> {
    let on_disk = |path: &[&str]| {
        path.iter().try_fold(cfg?, |v, seg| v.get(*seg)).and_then(|v| v.as_str())
    };
    let mut out = Vec::new();
    for path in CODEX_SIDE_MODEL_KEYS {
        let chosen = subagent.filter(|_| *path == CODEX_SUBAGENT_KEY);
        let inherited = || model.filter(|m| on_disk(path).is_some_and(|d| d != *m));
        if let Some(m) = chosen.or_else(inherited) {
            out.push("-c".into());
            out.push(format!(r#"{}="{}""#, path.join("."), m.replace('"', "")));
        }
    }
    out
}

/// 「设为全局」：把连接指定的子 Agent 模型写进 config.toml。没指定的不在这里管（patch_codex_config 会把设过的改成主模型）
pub(crate) fn patch_codex_subagent(content: String, profile: &Profile) -> Result<String, String> {
    let Some(sub) = codex_subagent(profile) else {
        return Ok(content);
    };
    let mut doc: toml_edit::DocumentMut = content.parse().map_err(|e| format!("config.toml 解析失败: {e}"))?;
    let agents = doc
        .entry("agents")
        .or_insert_with(toml_edit::table)
        .as_table_like_mut()
        .ok_or("agents 不是表，已停止写入")?;
    agents.insert(CODEX_SUBAGENT_KEY[1], toml_edit::value(sub));
    Ok(doc.to_string())
}

/// OpenCode 自带的两种子 Agent，模型各在 `agent.<名>.model`；不写就跟主对话当时的模型（1.19.6 假网关实测）
const OPENCODE_SUBAGENTS: [&str; 2] = ["general", "explore"];

/// 启动内联配置里的后台小模型与子 Agent 模型。连接指定了就写；没指定时只在磁盘上设过的情况下改成这次的主模型，
/// 都没设就不写，让 OpenCode 自己跟着主模型走
pub(crate) fn opencode_side_models(config: &mut Value, disk: &Value, pid: &str, profile: &Profile, model: Option<&str>) {
    let main_if_set = |pointer: &str| model.filter(|_| disk.pointer(pointer).is_some_and(Value::is_string));
    if let Some(m) = profile.role_models.small.as_deref().or_else(|| main_if_set("/small_model")) {
        config["small_model"] = json!(format!("{pid}/{m}"));
    }
    for name in OPENCODE_SUBAGENTS {
        if let Some(m) = profile.listed_subagent().or_else(|| main_if_set(&format!("/agent/{name}/model"))) {
            config["agent"][name]["model"] = json!(format!("{pid}/{m}"));
        }
    }
}

/// 「设为全局」：子 Agent 模型指向本渠道；没指定就撤掉还指着 Mesa 渠道的，用户自己的不动
pub(crate) fn patch_opencode_subagents(content: String, pid: &str, profile: &Profile) -> Result<String, String> {
    let mut v: Value = serde_json::from_str(&content).map_err(|e| format!("OpenCode 配置解析失败: {e}"))?;
    let root = v.as_object_mut().ok_or("OpenCode 配置根节点不是对象，已停止写入")?;
    let sub = profile.listed_subagent();
    if sub.is_none() && !root.contains_key("agent") {
        return Ok(content);
    }
    let agents = root
        .entry("agent")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("OpenCode 配置的 agent 不是对象，已停止写入")?;
    for name in OPENCODE_SUBAGENTS {
        if let Some(m) = sub {
            let entry = agents.entry(name).or_insert_with(|| json!({}));
            entry
                .as_object_mut()
                .ok_or_else(|| format!("OpenCode 配置的 agent.{name} 不是对象，已停止写入"))?
                .insert("model".into(), json!(format!("{pid}/{m}")));
        } else if let Some(entry) = agents.get_mut(name).and_then(Value::as_object_mut) {
            let ours = entry
                .get("model")
                .and_then(Value::as_str)
                .and_then(|m| m.split_once('/'))
                .is_some_and(|(p, _)| crate::provider_id::is_ccode_provider(p));
            if ours {
                entry.remove("model");
                if entry.is_empty() {
                    agents.remove(name);
                }
            }
        }
    }
    if agents.is_empty() {
        root.remove("agent");
    }
    serde_json::to_string_pretty(&v).map(|t| t + "\n").map_err(|e| e.to_string())
}

/// 用户磁盘上的 OpenCode 全局配置里和模型分工有关的键（只读）：按 config.json → opencode.json → opencode.jsonc 合并，后者盖前者。
/// 目录同 CLI 自己的找法，连接「环境变量」里改过的优先
#[cfg(not(test))]
pub(crate) fn opencode_disk_side_models(profile: &Profile) -> Value {
    let env = |k: &str| {
        profile
            .extra_env
            .get(k)
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::var_os(k).map(std::path::PathBuf::from))
            .filter(|p| !p.as_os_str().is_empty())
    };
    let Some(dir) =
        crate::dirs::home_dir().and_then(|h| crate::agent_specs::agent_config_root_with("opencode", &h, &env))
    else {
        return json!({});
    };
    merge_opencode_side_models(
        ["config.json", "opencode.json", "opencode.jsonc"]
            .iter()
            .filter_map(|n| std::fs::read_to_string(dir.join(n)).ok())
            .filter_map(|t| serde_json::from_str(&crate::mcp::strip_jsonc(&t)).ok()),
    )
}

/// 低优先级在前：只留 small_model 与两种子 Agent 的 model
fn merge_opencode_side_models(layers: impl Iterator<Item = Value>) -> Value {
    let mut out = json!({});
    for layer in layers {
        if let Some(m) = layer.get("small_model") {
            out["small_model"] = m.clone();
        }
        for name in OPENCODE_SUBAGENTS {
            if let Some(m) = layer.pointer(&format!("/agent/{name}/model")) {
                out["agent"][name]["model"] = m.clone();
            }
        }
    }
    out
}

#[cfg(test)]
thread_local! {
    /// 单测里「用户的 OpenCode 全局配置」：默认空，不读本机真实文件
    static TEST_OPENCODE_DISK: std::cell::RefCell<Vec<Value>> = const { std::cell::RefCell::new(Vec::new()) };
}

#[cfg(test)]
pub(crate) fn opencode_disk_side_models(_profile: &Profile) -> Value {
    TEST_OPENCODE_DISK.with(|d| merge_opencode_side_models(d.borrow().iter().cloned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::{launch_plan, tests::profile};

    fn with_sub(agent: &str) -> Profile {
        let mut p = profile(agent, Some("https://relay.example.com/v1"));
        p.models = vec!["main".into(), "sub".into()];
        p.role_models.subagent = Some("sub".into());
        p
    }

    #[test]
    fn codex_subagent_needs_a_known_version_and_a_listed_model() {
        let p = with_sub("codex");
        assert_eq!(codex_subagent(&p), None, "查不到版本不写");
        super::super::CODEX_VERSION_FOR_TEST.with(|c| c.set(Some((0, 163, 9))));
        assert_eq!(codex_subagent(&p), None, "旧版不认这个键");
        super::super::CODEX_VERSION_FOR_TEST.with(|c| c.set(Some((0, 164, 0))));
        assert_eq!(codex_subagent(&p), Some("sub"));
        let mut gone = p.clone();
        gone.models = vec!["main".into()];
        assert_eq!(codex_subagent(&gone), None, "名单外的 Codex 会报模型不存在");
        super::super::CODEX_VERSION_FOR_TEST.with(|c| c.set(None));
    }

    #[test]
    fn codex_subagent_wins_over_the_disk_value_but_other_side_models_follow_main() {
        let cfg: toml::Value =
            toml::from_str("review_model = \"old\"\n[agents]\ndefault_subagent_model = \"old\"\n").unwrap();
        assert_eq!(
            codex_relay_model_args(Some(&cfg), Some("main"), Some("sub")),
            ["-c", "review_model=\"main\"", "-c", "agents.default_subagent_model=\"sub\""]
        );
        assert_eq!(codex_relay_model_args(None, None, Some("sub")), ["-c", "agents.default_subagent_model=\"sub\""]);
        assert!(codex_relay_model_args(Some(&cfg), None, None).is_empty(), "不知道这次的模型就不改");
    }

    fn opencode_config(p: &Profile, disk: Vec<Value>) -> Value {
        TEST_OPENCODE_DISK.with(|d| *d.borrow_mut() = disk);
        let plan = launch_plan(p, Some("sk".into()), Some("main")).unwrap();
        TEST_OPENCODE_DISK.with(|d| d.borrow_mut().clear());
        let text = &plan.env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").unwrap().1;
        serde_json::from_str(text).unwrap()
    }

    #[test]
    fn opencode_launch_covers_what_another_connection_left_on_disk() {
        let mut p = with_sub("opencode");
        let pid = p.provider_name();
        let left = json!({ "small_model": "ccode-other/s", "agent": { "general": { "model": "ccode-other/s" } } });
        let v = opencode_config(&p, vec![left.clone()]);
        assert_eq!(v["agent"]["general"]["model"], json!(format!("{pid}/sub")));
        assert_eq!(v["agent"]["explore"]["model"], json!(format!("{pid}/sub")));
        // 没指定：磁盘设过的改成主模型，没设的（explore）不写
        p.role_models = Default::default();
        let v = opencode_config(&p, vec![left]);
        assert_eq!(v["small_model"], json!(format!("{pid}/main")));
        assert_eq!(v["agent"], json!({ "general": { "model": format!("{pid}/main") } }));
        let v = opencode_config(&p, vec![]);
        assert!(v.get("small_model").is_none() && v.get("agent").is_none(), "磁盘也没设：交给 OpenCode 自己跟主模型");
    }

    #[test]
    fn opencode_disk_layers_merge_low_to_high() {
        let v = merge_opencode_side_models(
            [json!({ "small_model": "a/1", "agent": { "plan": { "model": "a/2" } } }), json!({ "small_model": "b/1", "theme": "x" })]
                .into_iter(),
        );
        assert_eq!(v, json!({ "small_model": "b/1" }), "只留用得上的键，后面的盖前面的");
    }

    #[test]
    fn opencode_global_sets_and_clears_only_mesa_values() {
        let mut p = with_sub("opencode");
        let own = r#"{"agent":{"general":{"prompt":"mine"},"review":{"model":"openai/x"}}}"#.to_string();
        let on = patch_opencode_subagents(own, "ccode-a", &p).unwrap();
        let v: Value = serde_json::from_str(&on).unwrap();
        assert_eq!(v["agent"]["general"], json!({ "prompt": "mine", "model": "ccode-a/sub" }));
        assert_eq!(v["agent"]["explore"], json!({ "model": "ccode-a/sub" }));
        p.role_models = Default::default();
        let off: Value = serde_json::from_str(&patch_opencode_subagents(on, "ccode-b", &p).unwrap()).unwrap();
        assert_eq!(off, json!({ "agent": { "general": { "prompt": "mine" }, "review": { "model": "openai/x" } } }));
        let users = r#"{"agent":{"general":{"model":"openai/x"}}}"#.to_string();
        let kept: Value = serde_json::from_str(&patch_opencode_subagents(users, "ccode-a", &p).unwrap()).unwrap();
        assert_eq!(kept["agent"]["general"]["model"], "openai/x", "用户自己的不动");
        assert_eq!(patch_opencode_subagents("{}".into(), "ccode-a", &p).unwrap(), "{}");
    }

    #[test]
    fn codex_global_writes_subagent_next_to_users_agents_table() {
        super::super::CODEX_VERSION_FOR_TEST.with(|c| c.set(Some((0, 180, 0))));
        let out = patch_codex_subagent("[agents]\nmax_threads = 4\n".into(), &with_sub("codex")).unwrap();
        super::super::CODEX_VERSION_FOR_TEST.with(|c| c.set(None));
        let v: toml::Value = toml::from_str(&out).unwrap();
        assert_eq!(v["agents"]["default_subagent_model"].as_str(), Some("sub"));
        assert_eq!(v["agents"]["max_threads"].as_integer(), Some(4));
    }
}
