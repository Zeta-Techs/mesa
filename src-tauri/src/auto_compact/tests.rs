use super::*;
use std::collections::BTreeMap;

thread_local! {
    pub(super) static TEST_PREFS: std::cell::RefCell<BTreeMap<String, i64>> =
        const { std::cell::RefCell::new(BTreeMap::new()) };
}

fn profile(agent: &str, account: AccountType) -> Profile {
    let api = account == AccountType::Api;
    Profile {
        id: "t".into(),
        agent: agent.into(),
        name: "测试".into(),
        account_type: account,
        no_auth: false,
        protocol: None,
        api_backend: None,
        base_url: api.then(|| "http://127.0.0.1:9".into()),
        models: if api { vec!["probe-x".into()] } else { vec![] },
        role_models: Default::default(),
        extra_env: Default::default(),
        request_policy: Default::default(),
        key_hint: None,
        model: None,
        last_used_at: None,
        has_key: false,
        gateway_id: None,
        slot_missing: false,
        connection_status: String::new(),
        model_sync_status: String::new(),
        model_sync_note: None,
        provider_override: None,
        official_ref: None,
        runtime_overrides: Default::default(),
    }
}

fn with_pref<T>(key: &str, n: i64, f: impl FnOnce() -> T) -> T {
    TEST_PREFS.with(|p| p.borrow_mut().insert(key.into(), n));
    let out = f();
    TEST_PREFS.with(|p| p.borrow_mut().clear());
    out
}

fn applied(agent: &str, account: AccountType, mut plan: LaunchPlan) -> LaunchPlan {
    let p = profile(agent, account);
    let key = pref_key(&p, None);
    with_pref(&key, 200_000, || apply(&mut plan, &p, None, true).unwrap());
    plan
}

fn env<'a>(plan: &'a LaunchPlan, key: &str) -> Vec<&'a str> {
    plan.env.iter().filter(|(k, _)| k == key).map(|(_, v)| v.as_str()).collect()
}

#[test]
fn claude_writes_process_env_and_settings_overlay() {
    // API 连接：覆盖层是文件（预览里是虚拟文件），原来成对写的声明窗口要被换掉，别的键不动
    let plan = LaunchPlan {
        args: vec!["--settings".into(), "<f>".into()],
        env: vec![(CLAUDE_ENV.into(), "1048576".into()), ("CLAUDE_CODE_MAX_CONTEXT_TOKENS".into(), "1048576".into())],
        virtual_files: vec![("<f>".into(), json!({"env": {CLAUDE_ENV: "1048576", "A": "1"}}).to_string())],
        ..Default::default()
    };
    let plan = applied("claude-code", AccountType::Api, plan);
    assert_eq!(env(&plan, CLAUDE_ENV), ["200000"]);
    assert_eq!(env(&plan, "CLAUDE_CODE_MAX_CONTEXT_TOKENS"), ["1048576"]);
    let v: Value = serde_json::from_str(&plan.virtual_files[0].1).unwrap();
    assert_eq!(v, json!({"env": {CLAUDE_ENV: "200000", "A": "1"}}));

    // 官方账号：内联覆盖层就地改；没有覆盖层就加一个
    let inline = LaunchPlan { args: vec!["--settings".into(), r#"{"env":{"X":""}}"#.into()], ..Default::default() };
    let inline = applied("claude-code", AccountType::Official, inline);
    assert_eq!(serde_json::from_str::<Value>(&inline.args[1]).unwrap(), json!({"env": {"X": "", CLAUDE_ENV: "200000"}}));
    let bare = applied("claude-code", AccountType::Official, LaunchPlan::default());
    assert_eq!(bare.args[0], "--settings");
    assert_eq!(serde_json::from_str::<Value>(&bare.args[1]).unwrap(), json!({"env": {CLAUDE_ENV: "200000"}}));
}

#[test]
fn codex_replaces_the_existing_limit() {
    let plan = LaunchPlan {
        args: ["-c", "model_context_window=1000000", "-c", "model_auto_compact_token_limit=950000"].map(String::from).to_vec(),
        ..Default::default()
    };
    let plan = applied("codex", AccountType::Api, plan);
    assert_eq!(plan.args, ["-c", "model_context_window=1000000", "-c", "model_auto_compact_token_limit=200000"]);
    let bare = applied("codex", AccountType::Official, LaunchPlan::default());
    assert_eq!(bare.args, ["-c", "model_auto_compact_token_limit=200000"]);
}

#[test]
fn env_agents_and_overlays() {
    assert_eq!(env(&applied("codebuddy", AccountType::Api, LaunchPlan::default()), CODEBUDDY_ENV), ["200000"]);
    assert_eq!(env(&applied("agy", AccountType::Official, LaunchPlan::default()), AGY_ENV), ["200000"]);
    // Kimi 没注入模型时变量不起作用，就不写
    assert!(env(&applied("kimi", AccountType::Api, LaunchPlan::default()), KIMI_ENV).is_empty());
    let kimi = LaunchPlan {
        env: vec![("KIMI_MODEL_NAME".into(), "m".into()), (KIMI_ENV.into(), "262144".into())],
        ..Default::default()
    };
    assert_eq!(env(&applied("kimi", AccountType::Api, kimi), KIMI_ENV), ["200000"]);
    let qwen = LaunchPlan {
        env: vec![("QWEN_CODE_SYSTEM_SETTINGS_PATH".into(), "<q>".into())],
        virtual_files: vec![("<q>".into(), json!({"context": {"a": 1}, "model": {"name": "m"}}).to_string())],
        ..Default::default()
    };
    let qwen = applied("qwen", AccountType::Api, qwen);
    let v: Value = serde_json::from_str(&qwen.virtual_files[0].1).unwrap();
    assert_eq!(v, json!({"context": {"a": 1, "autoCompactTokenLimit": 200000}, "model": {"name": "m"}}));
}

#[test]
fn opencode_needs_a_declared_limit() {
    let cfg = json!({"provider": {"p": {"models": {"m": {"limit": {"context": 400000, "output": 32000}}, "n": {}}}}, "compaction": {"auto": true}});
    let v: Value = serde_json::from_str(&opencode_with_limit(&cfg.to_string(), "m", 200_000).unwrap()).unwrap();
    assert_eq!(v["provider"]["p"]["models"]["m"]["limit"], json!({"context": 400000, "output": 32000, "input": 200000}));
    assert_eq!(v["compaction"], json!({"auto": true, "reserved": 0}));
    assert!(opencode_with_limit(&cfg.to_string(), "n", 200_000).is_none(), "没声明窗口的不硬造 limit");
}

#[test]
fn user_env_and_unset_preference_win() {
    let mut p = profile("codebuddy", AccountType::Api);
    let mut plan = LaunchPlan::default();
    apply(&mut plan, &p, None, true).unwrap();
    assert!(plan.env.is_empty() && plan.args.is_empty(), "没定过就什么都不带");
    p.extra_env.insert(CODEBUDDY_ENV.into(), "150000".into());
    with_pref("codebuddy/probe-x", 200_000, || apply(&mut plan, &p, None, true).unwrap());
    assert!(plan.env.is_empty(), "附加环境变量里自己写了就不动");
    assert!(state(&p, None, Path::new("C:/none")).is_none(), "也不给下拉框，免得显示成别的值");
}

#[test]
fn preference_is_per_model() {
    let p = profile("codex", AccountType::Api);
    with_pref("codex/probe-x", 200_000, || {
        assert_eq!(preferred(&p, None), Some(200_000), "没选模型按连接第一个算");
        assert_eq!(preferred(&p, Some(" probe-x ")), Some(200_000));
        assert_eq!(preferred(&p, Some("other")), None);
    });
    with_pref("codex/probe-x", 5, || assert_eq!(preferred(&p, None), None, "手改坏的值不带"));
}

#[test]
fn trigger_points_match_the_measurements() {
    assert_eq!(trigger_tokens("claude-code", 300_000), 267_000);
    assert_eq!(trigger_tokens("codebuddy", 100_000), 80_000);
    assert_eq!(trigger_tokens("kimi", 200_000), 170_000);
    assert_eq!(trigger_tokens("codex", 200_000), 200_000);
}

fn rule(agent: &str) -> FileRule {
    file_rule(&profile(agent, AccountType::Official)).unwrap()
}

#[test]
fn toml_edit_touches_one_key() {
    let grok = rule("grok");
    let src = "# 我的注释\n[models]\ndefault = \"grok-4\"\n\n[session]\nauto_compact_threshold_percent = 60 # 旧值\nother = 1\n";
    assert_eq!(read_percent(&grok, src), Some(60));
    let next = write_percent(&grok, Some(src), Some(70)).unwrap();
    assert!(next.contains("# 我的注释") && next.contains("other = 1"));
    assert_eq!(read_percent(&grok, &next), Some(70));
    let off = write_percent(&grok, Some(src), None).unwrap();
    assert_eq!(read_percent(&grok, &off), None);
    assert!(off.contains("[session]") && off.contains("other = 1"));
    // 只为这个键建的表，去掉时一起收回
    let fresh = write_percent(&grok, None, Some(70)).unwrap();
    assert_eq!(write_percent(&grok, Some(&fresh), None).unwrap().trim(), "");

    let kimi = rule("kimi");
    let k = write_percent(&kimi, None, Some(60)).unwrap();
    assert!(k.contains("compaction_trigger_ratio = 0.6"), "{k}");
    assert_eq!(read_percent(&kimi, &k), Some(60));
    assert!(write_percent(&kimi, Some("loop_control = 3\n"), Some(60)).is_err(), "结构不对就不写");
}

#[test]
fn gemini_settings_keep_comments() {
    let g = rule("gemini");
    let src = "{\n  // 我的主题\n  \"ui\": { \"theme\": \"x\" },\n  \"model\": { \"name\": \"gemini-3-pro\" }\n}\n";
    let next = write_percent(&g, Some(src), Some(70)).unwrap();
    assert!(next.contains("// 我的主题"), "{next}");
    assert_eq!(read_percent(&g, &next), Some(70));
    let off = write_percent(&g, Some(&next), None).unwrap();
    assert!(off.contains("gemini-3-pro") && read_percent(&g, &off).is_none());
    assert_eq!(write_percent(&g, Some("{\"model\":{\"compressionThreshold\":0.7}}"), None).unwrap().trim(), "{}");
    assert!(write_percent(&g, Some("[1]"), Some(70)).is_err());
    assert!(write_percent(&g, Some("{oops"), Some(70)).is_err(), "读不懂的文件不覆盖");
}

#[test]
fn state_reports_scope_and_range() {
    let home = std::env::temp_dir().join(format!("mesa-ac-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(home.join(".grok")).unwrap();
    std::fs::write(home.join(".grok/config.toml"), "[session]\nauto_compact_threshold_percent = 60\n").unwrap();
    let grok = state(&profile("grok", AccountType::Api), None, &home).unwrap();
    assert_eq!((grok.scope, grok.unit, grok.value, grok.default_percent), ("cli", "percent", Some(60), Some(85)));
    assert_eq!(grok.config_path.as_deref(), Some("~/.grok/config.toml"));
    let kimi = state(&profile("kimi", AccountType::Api), None, &home).unwrap();
    assert_eq!((kimi.scope, kimi.unit, kimi.min), ("launch", "tokens", MIN_TOKENS));
    assert_eq!(state(&profile("kimi", AccountType::Official), None, &home).unwrap().scope, "cli");
    for none in [profile("cursor", AccountType::Official), profile("qwen", AccountType::Official), profile("opencode", AccountType::Api)] {
        assert!(state(&none, None, &home).is_none(), "{}", none.agent);
    }
    assert!(set(&profile("grok", AccountType::Api), None, Some(5), &home).is_err(), "超出范围不写");
    let _ = std::fs::remove_dir_all(&home);
}
