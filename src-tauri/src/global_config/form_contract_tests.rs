//! 连接表单规格 ↔ 启动注入 / 设为全局 的互锁：每家每一项「设了」和「没设」各算一遍两条路的产物，
//! 变没变必须和 `connection_form` 写的一致，变了的那条路里还要找得到设的值。

use super::*;
use crate::agent_specs::all_agent_specs;
use crate::connection_form::{connection_form, Reach};

/// 用不会和别的文字撞上的值，产物里搜得准。模型名都在名单里：名单外的分工本来就不算
const MAIN: &str = "zz-main";
const PICKED: &str = "zz-picked";
const NAME: &str = "改过的显示名";

fn base(agent: &str) -> Profile {
    let mut p = super::tests::profile(agent);
    p.base_url = Some("https://relay.example.com/v1".into());
    p.models = vec![MAIN.into(), PICKED.into()];
    // 没有显式映射的旧 Claude 连接按名单顺序占别名槽，拿它当「没设」比不准
    p.role_models.slots = Some(Default::default());
    match agent {
        // Cursor 只认自家云的地址，第三方地址直接拒绝启动
        "cursor" => p.base_url = None,
        "qwen" | "kimi" => p.protocol = Some("openai".into()),
        _ => {}
    }
    p
}

/// 在 Mesa 里启动：环境变量 + 参数 + 临时覆盖文件（dry-run，密钥已脱敏、文件名固定），一项一行
fn launched(p: &Profile) -> String {
    let plan = agents::launch_plan_dry_run(p, Some("sk-contract".into()), Some(MAIN))
        .unwrap_or_else(|e| panic!("{} 启动计划失败: {e}", p.agent));
    let mut lines: Vec<String> = plan.env.iter().map(|(k, v)| format!("{k}={v}")).collect();
    lines.sort();
    lines.extend(plan.args.iter().cloned());
    for (name, body) in &plan.virtual_files {
        let json = serde_json::from_str::<Value>(body).ok().and_then(|v| serde_json::to_string_pretty(&v).ok());
        lines.push(format!("{name}\n{}", json.as_deref().unwrap_or(body)));
    }
    lines.join("\n")
}

/// 设为全局：要落盘的全部文本；这家不支持设为全局时为空
fn written(p: &Profile) -> String {
    let home = std::env::temp_dir().join("mesa-form-contract-home");
    match plan_writes(&home, p, Some("sk-contract"), &p.models) {
        Ok(plans) => plans.iter().map(|w| format!("{}\n{}\n", w.tag, w.content)).collect(),
        Err(e) => {
            assert!(["cursor", "agy"].contains(&p.agent.as_str()), "{} 写计划失败: {e}", p.agent);
            String::new()
        }
    }
}

/// 返回和规格对不上的地方（攒齐一起报，不改一处跑一轮）
fn check(agent: &str, field: &str, expected: Option<Reach>, value: &str, set: impl Fn(&mut Profile)) -> Vec<String> {
    let off = base(agent);
    let mut on = off.clone();
    set(&mut on);
    let global = expected.is_some();
    let launch = expected == Some(Reach::Both);
    let mut wrong = Vec::new();
    for (path, expect, before, after) in [
        ("在 Mesa 里启动", launch, launched(&off), launched(&on)),
        ("设为全局", global, written(&off), written(&on)),
    ] {
        let changed = before != after;
        // 变了的那几行里要有设的值：光是「变了」可能是别的连带改动
        let old: std::collections::HashSet<&str> = before.lines().collect();
        let written_value = after.lines().any(|l| !old.contains(l) && l.contains(value));
        if changed != expect {
            let (say, got) = (if expect { "" } else { "不" }, if changed { "变了" } else { "没变" });
            wrong.push(format!("{agent} 的 {field}：规格说「{path}」{say}生效，实际产物{got}\n--- 没设\n{before}\n--- 设了\n{after}"));
        } else if expect && !written_value {
            wrong.push(format!("{agent} 的 {field}：「{path}」的产物里没有设的值\n--- 没设\n{before}\n--- 设了\n{after}"));
        }
    }
    wrong
}

#[test]
fn every_form_field_reaches_the_cli_and_nothing_else_does() {
    let tmp = std::env::temp_dir().join(format!("mesa-form-contract-{}", uuid::Uuid::new_v4()));
    let _root = crate::storage::TestConfigRoot::redirect_to(&tmp);
    agents::set_test_codex_version(Some((0, 180, 0)));
    let mut wrong = Vec::new();
    for s in all_agent_specs() {
        let form = connection_form(s.id);
        let role = |key: &str| form.roles.iter().find(|r| r.key == key).map(|r| r.reach);
        wrong.extend(check(s.id, "后台小模型", role("small"), PICKED, |p| p.role_models.small = Some(PICKED.into())));
        wrong.extend(check(s.id, "子 Agent 模型", role("subagent"), PICKED, |p| p.role_models.subagent = Some(PICKED.into())));
        let slots = (!form.alias_slots.is_empty()).then_some(Reach::Both);
        wrong.extend(check(s.id, "别名槽", slots, PICKED, |p| {
            p.role_models.slots = Some([("fable".to_string(), PICKED.to_string())].into())
        }));
        wrong.extend(check(s.id, "显示名", form.display_names.map(|d| d.reach), NAME, |p| {
            p.role_models.display_names = [(MAIN.to_string(), NAME.to_string())].into()
        }));
        let backend = form.api_backend.map(|b| b.options[0]).unwrap_or("responses");
        wrong.extend(check(s.id, "API 后端", form.api_backend.map(|b| b.reach), backend, |p| p.api_backend = Some(backend.into())));
        let protocol = s.protocols.last().copied().unwrap_or("anthropic");
        let expected = (!s.protocols.is_empty()).then_some(Reach::Both);
        wrong.extend(check(s.id, "接口协议", expected, protocol, |p| p.protocol = Some(protocol.into())));
    }
    agents::set_test_codex_version(None);
    let _ = std::fs::remove_dir_all(&tmp);
    assert!(wrong.is_empty(), "{} 处对不上：\n{}", wrong.len(), wrong.join("\n\n"));
}

/// 换到没改过这些项的连接：上一条连接写进全局配置的分工、显示名一个都不剩
#[test]
fn switching_connection_leaves_no_trace_of_the_previous_form() {
    let tmp = std::env::temp_dir().join(format!("mesa-form-contract-{}", uuid::Uuid::new_v4()));
    let _root = crate::storage::TestConfigRoot::redirect_to(&tmp);
    agents::set_test_codex_version(Some((0, 180, 0)));
    for s in all_agent_specs() {
        let home = tmp.join(s.id);
        let mut p = base(s.id);
        p.role_models.small = Some(PICKED.into());
        p.role_models.subagent = Some(PICKED.into());
        p.role_models.display_names = [(MAIN.to_string(), NAME.to_string())].into();
        let Ok(plans) = plan_writes(&home, &p, Some("sk-contract"), &p.models) else { continue };
        for w in &plans {
            fs::create_dir_all(w.path.parent().unwrap()).unwrap();
            fs::write(&w.path, &w.content).unwrap();
        }
        let mut next = base(s.id);
        next.models = vec![MAIN.into()];
        let after: String = plan_writes(&home, &next, Some("sk-contract"), &next.models)
            .unwrap()
            .iter()
            .map(|w| w.content.clone())
            .collect();
        assert!(!after.contains(NAME), "{} 留下了上一条连接的显示名\n{after}", s.id);
        for role in connection_form(s.id).roles {
            // 名单条目可以留着（老对话要用），但不能还有哪一项指着它
            for line in after.lines().filter(|l| l.contains(PICKED)) {
                let pointing = ["small", "subagent", "SMALL", "SUBAGENT", "fastModel", "session_summary", "prompt_suggestion"];
                assert!(!pointing.iter().any(|k| line.contains(k)), "{} 的{}还指着上一条连接的模型：{line}", s.id, role.label);
            }
        }
    }
    agents::set_test_codex_version(None);
    let _ = std::fs::remove_dir_all(&tmp);
}
