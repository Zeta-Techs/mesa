use super::member_call::{
    build_member_prompt, check_gateway_speaking_eligibility, check_profile_speaking_eligibility_with,
    clip_tail_chars, dedupe_target_members, ROOM_EXCERPT_CAP, SOURCE_EXCERPT_CAP,
};
use super::*;
use crate::profiles::{AccountType, Gateway, GatewayModel, Profile, ProtocolSlots};

fn make_profile(id: &str, agent: &str, account_type: AccountType, no_auth: bool) -> Profile {
    let mut p: Profile = serde_json::from_value(serde_json::json!({
        "id": id,
        "agent": agent,
        "name": format!("{agent}-{id}"),
        "accountType": account_type,
        "noAuth": no_auth,
        "baseUrl": if account_type == AccountType::Official { serde_json::Value::Null } else { serde_json::json!("https://example.invalid/v1") },
        "models": ["model-a"],
        "hasKey": !no_auth,
    }))
    .expect("construct test profile");
    p.account_type = account_type;
    p
}

fn make_gateway(id: &str, name: &str, openai_url: Option<&str>, no_auth: bool) -> Gateway {
    let mut gw: Gateway = serde_json::from_value(serde_json::json!({
        "id": id,
        "name": name,
        "noAuth": no_auth,
        "hasKey": !no_auth,
        "slots": ProtocolSlots {
            anthropic: None,
            openai: openai_url.map(str::to_string),
            responses: None,
            gemini: None,
            cursor: None,
        },
        "models": [
            GatewayModel {
                id: "gpt-5.4".into(),
                source: "manual".into(),
                status: "available".into(),
                last_seen_at: None,
                catalog_slot: Some("openai".into()),
                temperature: None,
                top_p: None,
                max_output_tokens: None,
                reasoning_effort: None,
            }
        ],
    }))
    .expect("construct test gateway");
    gw.no_auth = no_auth;
    gw
}

fn make_member(id: &str, name: &str, agent: &str, profile_id: &str) -> MultipartyMemberDto {
    MultipartyMemberDto {
        id: id.into(),
        name: name.into(),
        agent: agent.into(),
        profile_id: profile_id.into(),
        model: "model-a".into(),
        effort: None,
        note: None,
        source_session: None,
    }
}

#[test]
fn official_agy_is_strictly_rejected_from_speaking_roster() {
    let agy_official = make_profile("p-agy-off", "agy", AccountType::Official, false);
    let err = check_profile_speaking_eligibility_with(&agy_official, None, true)
        .expect_err("官方登录 agy 绝不能进入说话成员名单");
    assert!(
        err.contains("物理只读") && err.contains("Antigravity"),
        "拒绝理由应明确说明原因: {err}"
    );

    // 其他不在 INSPECT_AGENTS 里的官方 CLI（如 gemini、cursor、qwen）同样拦截
    for agent in ["gemini", "cursor", "qwen", "codebuddy", "opencode"] {
        let p = make_profile("p-off", agent, AccountType::Official, false);
        assert!(
            check_profile_speaking_eligibility_with(&p, None, true).is_err(),
            "官方账号 {agent} 不可作为只读说话成员"
        );
    }

    // INSPECT_AGENTS 官方订阅（有本机可执行文件时）允许走进程级只读
    for agent in ["claude-code", "codex", "kimi", "grok"] {
        let p = make_profile("p-insp", agent, AccountType::Official, false);
        assert_eq!(
            check_profile_speaking_eligibility_with(&p, None, true).unwrap(),
            "readonly"
        );
        assert!(check_profile_speaking_eligibility_with(&p, None, false).is_err());
    }
}

#[test]
fn api_key_profiles_and_direct_gateways_are_eligible_via_direct_readonly() {
    // 非官方 API / 无鉴权本地端点（含 gemini / agy 槽位）可走直连物理只读引擎
    let gemini_api = make_profile("p-gem-api", "gemini", AccountType::Api, true);
    assert_eq!(
        check_profile_speaking_eligibility_with(&gemini_api, Some("model-a"), false).unwrap(),
        "direct"
    );
    let agy_api = make_profile("p-agy-api", "agy", AccountType::Api, true);
    assert_eq!(
        check_profile_speaking_eligibility_with(&agy_api, Some("model-a"), false).unwrap(),
        "direct"
    );

    // 直连网关（无鉴权本地端点）走 direct
    let gw = make_gateway("gw1", "本地直连", Some("http://127.0.0.1:8080/v1"), true);
    assert_eq!(
        check_gateway_speaking_eligibility(&gw, Some("gpt-5.4")).unwrap(),
        "direct"
    );

    // 无可用直连槽位的网关必须被拒
    let bad_gw = make_gateway("gw-empty", "空网关", None, true);
    assert!(check_gateway_speaking_eligibility(&bad_gw, Some("gpt-5.4")).is_err());
}

#[test]
fn validate_roster_enforces_limit_uniqueness_and_readonly_eligibility() {
    let gw = make_gateway("gw1", "直连", Some("http://127.0.0.1:8080/v1"), true);
    let agy_off = make_profile("p-agy", "agy", AccountType::Official, false);
    let profiles = vec![agy_off];
    let gateways = vec![gw];

    // 官方 agy 进名单必须报错
    let res = validate_and_normalize_members(
        vec![make_member("m1", "AGY", "agy", "p-agy")],
        &profiles,
        &gateways,
    );
    assert!(res.is_err());

    // 超过 4 位必须报错
    let five = (1..=5)
        .map(|i| make_member(&format!("m{i}"), &format!("成员{i}"), "direct", "gw:gw1"))
        .collect();
    assert!(validate_and_normalize_members(five, &profiles, &gateways).is_err());

    // 昵称重复（忽略大小写）必须报错
    let dup_name = vec![
        make_member("m1", "Claude", "direct", "gw:gw1"),
        make_member("m2", "claude", "direct", "gw:gw1"),
    ];
    assert!(validate_and_normalize_members(dup_name, &profiles, &gateways).is_err());

    // 合法 2 位通过
    let ok = validate_and_normalize_members(
        vec![
            make_member("m1", "Claude", "direct", "gw:gw1"),
            make_member("m2", "GPT", "direct", "gw:gw1"),
        ],
        &profiles,
        &gateways,
    )
    .expect("合法直连成员应通过");
    assert_eq!(ok.len(), 2);
}

#[test]
fn dedupe_targets_caps_each_member_to_one_round_per_turn() {
    let roster = vec![
        make_member("m1", "Claude", "direct", "gw:gw1"),
        make_member("m2", "GPT", "direct", "gw:gw1"),
    ];
    let picked = dedupe_target_members(
        &[
            "m2".into(),
            "m1".into(),
            "m2".into(),
            "m1".into(),
            "ghost".into(),
        ],
        &roster,
    );
    let ids: Vec<&str> = picked.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, vec!["m2", "m1"]);
}

#[test]
fn prompt_builder_bounds_excerpts_and_redacts_secrets() {
    let m = make_member("m1", "Claude", "direct", "gw:gw1");
    let huge_src = format!("{}sk-ant-api03-SECRETSECRETSECRET1234567890", "甲".repeat(SOURCE_EXCERPT_CAP + 500));
    let huge_room = format!("{}sk-proj-ANOTHERSECRETVALUE9876543210", "乙".repeat(ROOM_EXCERPT_CAP + 500));

    let prompt = build_member_prompt(
        &m,
        &["GPT".into()],
        Some(&huge_src),
        Some(&huge_room),
        &[],
        "帮我看看 token=sk-live-1234567890abcdef1234567890 这个设计有没有问题",
    );

    // 密钥全部脱敏
    assert!(!prompt.contains("SECRETSECRETSECRET"));
    assert!(!prompt.contains("ANOTHERSECRETVALUE"));
    assert!(!prompt.contains("sk-live-1234567890abcdef"));
    // 严格遵守字符上限 + 只读星形声明
    assert!(prompt.contains("严格只读模式"));
    assert!(prompt.contains("成员之间不直接互聊"));
    assert!(prompt.contains("更早内容已省略"));
    assert!(clip_tail_chars(&huge_src, 50).chars().count() <= 70);
}

#[test]
fn db_persistence_mark_injected_and_cascade_delete() {
    let tmp = std::env::temp_dir().join(format!("mesa-mp-db-{}", uuid::Uuid::new_v4()));
    {
        let _iso = crate::storage::redirect_config_root(&tmp);
        let mut conn = open_multiparty_db().expect("open isolated multiparty db");

        let members = vec![make_member("m1", "Claude", "direct", "gw:gw1")];
        save_members_in(&conn, "claude-code", "sess-A", &members).unwrap();
        assert_eq!(read_members_in(&conn, "claude-code", "sess-A").unwrap(), members);

        let ask = MultipartyMessageDto {
            id: "msg-ask".into(),
            turn_id: "t1".into(),
            role: "user_ask".into(),
            member_id: None,
            member_name: None,
            member_agent: None,
            member_model: None,
            target_names: vec!["Claude".into()],
            text: "@Claude 看看这步".into(),
            refs: Vec::new(),
            status: "ok".into(),
            error: None,
            how: None,
            cost_usd: None,
            duration_ms: None,
            injected_to_host: true,
            created_at: "2026-12-09T03:00:00Z".into(),
        };
        let reply_a = MultipartyMessageDto {
            id: "msg-r1".into(),
            turn_id: "t1".into(),
            role: "member_reply".into(),
            member_id: Some("m1".into()),
            member_name: Some("Claude".into()),
            member_agent: Some("direct".into()),
            member_model: Some("claude-sonnet-4".into()),
            target_names: Vec::new(),
            text: "结论：可以，密钥 sk-ant-api03-1234567890abcdefghijklmnop 绝不回显".into(),
            refs: Vec::new(),
            status: "ok".into(),
            error: None,
            how: Some("direct".into()),
            cost_usd: Some(0.01),
            duration_ms: Some(420),
            injected_to_host: false,
            created_at: "2026-12-09T03:00:01Z".into(),
        };
        let reply_b = MultipartyMessageDto {
            id: "msg-r2".into(),
            turn_id: "t2".into(),
            role: "member_reply".into(),
            member_id: Some("m1".into()),
            member_name: Some("Claude".into()),
            member_agent: Some("direct".into()),
            member_model: None,
            target_names: Vec::new(),
            text: "另一段会话的回复".into(),
            refs: Vec::new(),
            status: "ok".into(),
            error: None,
            how: Some("direct".into()),
            cost_usd: None,
            duration_ms: None,
            injected_to_host: false,
            created_at: "2026-12-09T03:00:02Z".into(),
        };

        insert_messages_in(&mut conn, "claude-code", "sess-A", &[&ask, &reply_a]).unwrap();
        insert_messages_in(&mut conn, "claude-code", "sess-B", &[&reply_b]).unwrap();

        let loaded = read_messages_in(&conn, "claude-code", "sess-A").unwrap();
        assert_eq!(loaded.len(), 2);
        assert!(!loaded[1].text.contains("1234567890abcdefghijklmnop"));
        assert!(!loaded[1].injected_to_host);

        // 仅标记指定 id 为已带入主对话
        let n = mark_injected_in(&mut conn, "claude-code", "sess-A", &["msg-r1".into()]).unwrap();
        assert_eq!(n, 1);
        let after = read_messages_in(&conn, "claude-code", "sess-A").unwrap();
        assert!(after[1].injected_to_host);

        // 删除 sess-A 同事务级联清理 multiparty_messages，不误伤 sess-B
        let tx = conn.transaction().unwrap();
        forget_in_tx(&tx, "claude-code", "sess-A");
        tx.commit().unwrap();
        assert!(read_messages_in(&conn, "claude-code", "sess-A").unwrap().is_empty());
        assert_eq!(read_messages_in(&conn, "claude-code", "sess-B").unwrap().len(), 1);
    }
    let _ = std::fs::remove_dir_all(&tmp);
}
