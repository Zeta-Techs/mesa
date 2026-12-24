use super::*;

/// 四份回包都取自 2026-12-24 的本机实测（假网关），数字照抄、无关字段删去
fn keys(list: &[ContextCategoryDto]) -> Vec<(&str, u64)> {
    list.iter().map(|c| (c.key.as_str(), c.tokens)).collect()
}

fn groups(d: &ContextBreakdownDto) -> Vec<(&str, usize)> {
    d.details.iter().map(|g| (g.key.as_str(), g.items.len())).collect()
}

fn claude(deferred: bool) -> Value {
    let mut cats = vec![
        json!({"id":"system_prompt","name":"System prompt","tokens":2050,"kind":"used"}),
        json!({"id":"system_tools","name":"System tools","tokens":13252,"kind":"used"}),
        json!({"id":"messages","name":"Messages","tokens":42465,"kind":"used"}),
        json!({"id":"autocompact_buffer","name":"Autocompact buffer","tokens":33000,"kind":"buffer"}),
        json!({"id":"free_space","name":"Free space","tokens":907000,"kind":"free"}),
    ];
    cats.push(if deferred {
        json!({"id":"mcp_tools_deferred","name":"MCP tools (deferred)","tokens":372,"isDeferred":true,"kind":"deferred"})
    } else {
        json!({"id":"mcp_tools","name":"MCP tools","tokens":372,"kind":"used"})
    });
    json!({
        "categories": cats, "totalTokens": 60000, "maxTokens": 1000000, "rawMaxTokens": 1000000,
        "autoCompactThreshold": 967000, "isAutoCompactEnabled": true,
        "mcpTools": [
            {"name":"mcp__fake__alpha","serverName":"fake","tokens":183,"isLoaded":false},
            {"name":"mcp__fake__beta","serverName":"fake","tokens":189,"isLoaded":false}],
        "mcpInstructions": [{"serverName":"fake","tokens":86}],
        "memoryFiles": [{"path":"C:/p/CLAUDE.md","type":"Project","tokens":120}],
        "skills": {"skillFrontmatter":[{"name":"dataviz","source":"built-in","tokens":482},{"name":"empty","source":"built-in","tokens":0}]},
        "messageBreakdown": {"toolCallsByType":[{"name":"Read","callTokens":10,"resultTokens":900}]},
        "apiUsage": {"input_tokens":1000,"cache_creation_input_tokens":4000,"cache_read_input_tokens":55000}
    })
}

#[test]
fn claude_splits_deferred_from_used() {
    let d = parse_claude(&claude(true)).unwrap();
    assert_eq!((d.window, d.used, d.until_compact), (1_000_000, 60_000, Some(907_000)));
    assert_eq!(keys(&d.categories), [("System prompt", 2050), ("System tools", 13252), ("Messages", 42465)]);
    assert_eq!(keys(&d.deferred), [("MCP tools", 372)]);
    assert_eq!((d.cache_read, d.fresh_input), (Some(55_000), Some(5_000)));
    assert_eq!(
        groups(&d),
        [("Tool calls", 1), ("MCP tools (deferred)", 2), ("MCP server instructions", 1), ("Skills", 1), ("Memory files", 1)]
    );
    let mcp = &d.details[1].items[0];
    assert_eq!((mcp.name.as_str(), mcp.tokens, mcp.source.as_deref()), ("beta", 189, Some("fake")), "大的在前、去掉服务前缀");
    assert_eq!(d.details[0].items[0].tokens, 910);
}

#[test]
fn claude_without_tool_search_counts_mcp_as_used() {
    // 工具搜索关着时 isLoaded 仍是 false，但分类里 MCP 算已占用
    let d = parse_claude(&claude(false)).unwrap();
    assert!(d.deferred.is_empty());
    assert!(groups(&d).contains(&("MCP tools", 2)));
    let mut off = claude(false);
    off["isAutoCompactEnabled"] = json!(false);
    assert_eq!(parse_claude(&off).unwrap().until_compact, None, "关了自动压缩就没有压缩点");
    assert!(parse_claude(&json!({"categories": []})).is_none());
}

#[test]
fn qwen_uses_the_auto_threshold() {
    let r = json!({"usage": {"totalTokens":100000,"contextWindowSize":200000,"breakdown":{
        "systemPrompt":2789,"builtinTools":4924,"mcpTools":0,"instructionFiles":211,"memoryFiles":749,"skills":1375,
        "startupContext":702,"messages":151,"cachedTokens":60000,"freeSpace":67000,"autocompactBuffer":33000,
        "thresholds":{"warn":147000,"auto":167000,"hard":177000,"effectiveWindow":180000}},
        "builtinTools":[{"name":"edit","tokens":408},{"name":"glob","tokens":190}],"mcpTools":[],
        "instructionFiles":[{"path":"~\\.qwen\\output-language.md","tokens":211}],"memoryFiles":[],
        "skills":[{"name":"autofix-pr","tokens":0,"loaded":false},{"name":"loop","tokens":87,"loaded":false}]}});
    let d = parse_qwen(&r).unwrap();
    assert_eq!((d.window, d.used, d.until_compact), (200_000, 100_000, Some(67_000)));
    assert_eq!((d.cache_read, d.fresh_input), (Some(60_000), Some(40_000)));
    assert_eq!(d.categories.iter().map(|c| c.tokens).sum::<u64>(), 100_000, "对不上的部分单列一行");
    assert!(d.categories.iter().all(|c| c.key != "MCP tools"), "0 的不列");
    assert_eq!(groups(&d), [("Built-in tools", 2), ("Skills", 1), ("Instruction files", 1)]);
    let mut fresh = r.clone();
    fresh["usage"]["totalTokens"] = json!(0);
    let f = parse_qwen(&fresh).unwrap();
    assert_eq!((f.used, f.cache_read), (10_901, None), "还没发过话时按估算之和");
}

#[test]
fn grok_reads_the_nested_result() {
    let r = json!({"result": {"model":"probe-model","context":{"used":100005,"total":200000,"systemPromptTokens":1364,
        "toolDefinitionsTokens":9517,"compactionCount":2,"messageTokens":689,"autoCompactThresholdPercent":85,
        "usageCategories":[{"label":"Workflows","tokens":116,"detail":"1 workflow"}]}}});
    let d = parse_grok(&r).unwrap();
    assert_eq!((d.window, d.used, d.until_compact, d.compactions), (200_000, 100_005, Some(69_995), Some(2)));
    assert_eq!(d.categories.iter().map(|c| c.tokens).sum::<u64>(), 100_005);
    assert_eq!(d.details[0].items[0].source.as_deref(), Some("1 workflow"));
}

#[test]
fn codebuddy_reads_the_usage_frame() {
    let u = json!({"sessionUpdate":"usage_update","used":100000,"size":300000,"_meta":{
        "usage":{"prompt_tokens_details":{"cached_tokens":60000}},
        "codebuddy.ai/usageByCategory":{"systemPrompt":5995,"conversation":4053,"tools":89886,"mcp":0,"skills":66,"version":1}}});
    let d = parse_codebuddy(&u).unwrap();
    assert_eq!((d.window, d.used, d.until_compact), (300_000, 100_000, None));
    assert_eq!(keys(&d.categories), [("Messages", 4053), ("Built-in tools", 89886), ("System prompt", 5995), ("Skills", 66)]);
    assert_eq!((d.cache_read, d.fresh_input), (Some(60_000), Some(40_000)));
    assert!(parse_codebuddy(&json!({"sessionUpdate":"usage_update","used":5,"size":10})).is_none(), "认不出的模型不带分类");
}

#[test]
fn codex_usage_event_carries_the_window() {
    let msg = |last: u64, window: Value| {
        json!({"method": "thread/tokenUsage/updated", "params": {"threadId": "t", "turnId": "u",
            "tokenUsage": {"total": {"inputTokens": 900_000}, "last": {"inputTokens": last}, "modelContextWindow": window}}})
    };
    let mut st = CodexState { thread: Some("t".into()), ..Default::default() };
    assert_eq!(
        map_codex(&msg(42_000, json!(272_000)), &mut st).0,
        vec![ChannelEvent::Usage(ChannelUsageDto { used: 42_000, size: Some(272_000) })],
        "取最近一次请求的输入，不是累计"
    );
    assert!(map_codex(&msg(0, Value::Null), &mut st).0.is_empty(), "两样都没有就不报");
    st.thread = Some("other".into());
    assert!(map_codex(&msg(42_000, json!(272_000)), &mut st).0.is_empty(), "别的对话的用量不收");
}
