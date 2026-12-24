use super::*;

// ===== Codex CLI =====

pub(super) fn codex_message_text(p: &Value) -> Option<String> {
    if get_str(p, "type") != Some("message") {
        return None;
    }
    let parts = p.get("content")?.as_array()?;
    let text = parts
        .iter()
        .filter_map(|c| match get_str(c, "type") {
            Some("input_text") | Some("output_text") => get_str(c, "text"),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    if text.trim().is_empty() {
        None
    } else {
        Some(text)
    }
}

/// Codex 推理条目里看得见的字：有摘要（官方模型的 `**小标题**` 摘要）用摘要，没有用原始推理（第三方模型）；
/// 只有加密内容的返回 None
pub(super) fn codex_reasoning_text(p: &Value) -> Option<String> {
    let collect = |key: &str| {
        p.get(key)
            .and_then(|v| v.as_array())
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|c| get_str(c, "text"))
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n\n")
            })
            .unwrap_or_default()
    };
    let summary = collect("summary");
    let text = if summary.is_empty() { collect("content") } else { summary };
    (!text.is_empty()).then_some(text)
}

/** Codex 会把工作区规则/导入历史作为 user response_item 写入会话；这类上下文不是用户对话，不能展示在聊天层。
 *  中途换权限 / 目录时它还会再补一条 `<environment_context>`（2026-10-26 审查：显示成了一条用户气泡） */
pub(crate) fn is_injected_context_message(text: &str) -> bool {
    let trimmed = text.trim_start();
    trimmed.starts_with("# AGENTS.md")
        || trimmed.starts_with("\\# AGENTS.md")
        || trimmed.starts_with("<environment_context>")
        || trimmed.starts_with("<user_instructions>")
        // 点技能时它把 SKILL.md 全文当一条用户消息补进去
        || trimmed.starts_with("<skill>\n<name>")
        || trimmed.starts_with("The following is the Codex agent history")
        || trimmed.starts_with("The following is the Claude Code history")
}

/// `!` 命令：`<user_shell_command><command>…</command><result>Exit code: 0\nDuration: …\nOutput:\n…</result>` → 命令 + 输出
fn codex_shell_blocks(text: &str) -> Option<Vec<BlockDto>> {
    let inner = claude::tag_inner(text.trim_start().strip_prefix("<user_shell_command>")?, "<command>", "</command>")?;
    let result = claude::tag_inner(text, "<result>", "</result>").unwrap_or("");
    let output = result.split_once("Output:").map(|(_, o)| o).unwrap_or(result);
    let failed = result.trim_start().strip_prefix("Exit code:").is_some_and(|r| !r.trim_start().starts_with("0\n"));
    let block = |kind: &str, text: String, is_error| BlockDto { kind: kind.into(), text, tool_name: None, is_error, call_id: None, task_status: None };
    let mut out = vec![block("command", format!("! {}", inner.trim()), false)];
    let output = crate::updater::strip_ansi(output).trim().to_string();
    if !output.is_empty() {
        out.push(block("command_output", output, failed));
    }
    Some(out)
}

pub(super) fn codex_token_usage(v: &Value) -> Option<TokenUsageDto> {
    if get_str(v, "type") != Some("event_msg") {
        return None;
    }
    let p = v.get("payload")?;
    if get_str(p, "type") != Some("token_count") {
        return None;
    }
    let t = p.get("info")?.get("total_token_usage")?;
    let num = |k: &str| t.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
    Some(TokenUsageDto {
        // input_tokens 含缓存读、output_tokens 含推理（实机 total_tokens = input + output）：拆缓存、推理不另加
        input: crate::usage::uncached_input(num("input_tokens"), num("cached_input_tokens"), 0),
        output: num("output_tokens"),
        cache_read: num("cached_input_tokens"),
        cache_write: num("cache_write_input_tokens"),
    })
}

/// 聊天消息上挂的用量：最后一次请求（last_token_usage），口径同别家——input 只算没命中缓存的部分、
/// 命中的记 cache_read（codex 的 input_tokens 已经含 cached_input_tokens）。聊天层上下文圆环取
/// 「input + cache」= 这一次请求塞进上下文的量。原先挂的是整场累计（total），会话一长就超过窗口，
/// 圆环一下满到 100%（2026-10-19 用户截图：1.1M / 1M；codex /status 写 40.9K / 996K）。
/// 会话列表的整场用量仍走 codex_token_usage（累计）。旧版没有 last_token_usage 就不挂
pub(super) fn codex_last_request_usage(v: &Value) -> Option<TokenUsageDto> {
    if get_str(v, "type") != Some("event_msg") {
        return None;
    }
    let p = v.get("payload")?;
    if get_str(p, "type") != Some("token_count") {
        return None;
    }
    let t = p.get("info")?.get("last_token_usage")?;
    let num = |k: &str| t.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
    let cached = num("cached_input_tokens");
    Some(TokenUsageDto {
        input: num("input_tokens").saturating_sub(cached),
        // output_tokens 已含 reasoning_output_tokens，不另加
        output: num("output_tokens"),
        cache_read: cached,
        cache_write: num("cache_write_input_tokens"),
    })
}

/// 跳过注入的指令块和粘贴的导出历史，取真实提问作标题
fn codex_prompt_title(v: &Value) -> Option<String> {
    let p = v.get("payload").filter(|p| get_str(v, "type") == Some("response_item") && get_str(p, "role") == Some("user"))?;
    let text = codex_message_text(p)?;
    let t = text.trim();
    let skip = t.starts_with('<') || is_injected_context_message(t) || t.starts_with("The following is the ");
    if skip { None } else { usable_title(t) }
}

/// 返回值附带 forked_from_id（resume/fork 链的父线程 id，可能不存在），供扫描时合并链
pub(super) fn codex_file_meta(
    path: &Path,
    alive: bool,
    archived: bool,
) -> Option<(SessionMetaDto, Option<String>)> {
    // Codex 开头的 user_instructions 块可能很大，头部放宽到 256KB 才更常拿到真实首条提问。
    // 归档 zst 懒解压（2026-10-16）：只读头窗、不解剩余流——尾窗只为 token_usage，
    // 归档会话给 None，换取冷启动不整流解码归档
    let archived_lazy = archived && path.extension().and_then(|e| e.to_str()) == Some("zst");
    let (head, tail) = if archived_lazy {
        (read_head_only(path, 256 * 1024)?, Vec::new())
    } else {
        read_head_tail(path, 256 * 1024)?
    };
    let (mut cwd, mut created, mut session_id, mut version, mut title) =
        (None, None, None, None, None);
    let mut forked_from_id = None;
    // rollout 元信息的 model_provider：恢复会话时按它挑兼容 profile（"ccode" = 内联 provider）
    let mut provider = None;
    for line in &head {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if created.is_none() {
            created = get_str(&v, "timestamp").map(String::from);
        }
        if get_str(&v, "type") == Some("session_meta") {
            if let Some(p) = v.get("payload") {
                cwd = get_str(p, "cwd").map(String::from);
                session_id = get_str(p, "id")
                    .or_else(|| get_str(p, "session_id"))
                    .map(String::from);
                version = get_str(p, "cli_version").map(String::from);
                forked_from_id = get_str(p, "forked_from_id").map(String::from);
                provider = get_str(p, "model_provider").map(String::from);
                if let Some(t) = get_str(p, "timestamp") {
                    created = Some(t.to_string());
                }
            }
        }
        if title.is_none() {
            title = codex_prompt_title(&v);
        }
    }
    // 退回过的对话换了新文件，标题仍取最初那句；分叉出来的只在自己还没说话时借原对话的
    if forked_from_id.is_none() || title.is_none() {
        let first = super::body::codex_first_segment(path).and_then(|p| read_head_only(&p, 256 * 1024));
        let asked = first.and_then(|l| l.iter().find_map(|l| codex_prompt_title(&serde_json::from_str(l).ok()?)));
        title = asked.or(title);
    }
    // 归档懒解压路径没有尾窗：token_usage 宁缺毋滥给 None（head 里翻出来的是
    // 会话中段的旧计数，不是最终值，展示出来是错数据）
    let token_usage = if archived_lazy {
        None
    } else {
        // 小文件全在头部、tail 为空，此时从头部找最后一条 token_count
        let tail_src = if tail.is_empty() { &head } else { &tail };
        tail_src.iter().rev().find_map(|line| {
            serde_json::from_str::<Value>(line)
                .ok()
                .and_then(|v| codex_token_usage(&v))
        })
    };
    let session_id = session_id
        .or_else(|| path.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_default();
    Some((
        SessionMetaDto {
            agent: "codex".into(),
            session_id,
            project_path: cwd.clone().unwrap_or_default(),
            cwd,
            title,
            created_at: created,
            updated_at: mtime_iso(path),
            file_path: path.to_string_lossy().into_owned(),
            token_usage,
            cli_version: version,
            pinned: false,
            archived,
            custom_title: None,
            tags: Vec::new(),
            alive,
            chain_count: 1,
            workspace: None,
            step_name: None,
            summary: None,
            live: alive && mtime_fresh(path, 60),
            source: default_session_source(),
            internal: false,
            handoff_from_agent: None,
            handoff_from_session: None,
            task_id: None,
            task_name: None,
            provider,
            profile_id: None,
            forked_from: None,
            reader: false,
            reader_pdf: None,
            step_meta: Default::default(),
            relay: Default::default(),
            title_by_user: false,
        },
        forked_from_id,
    ))
}

/// 回放用正文提取：除 `input_text` / `output_text` 外，按需还原 `input_image` / `output_image`
/// 的内嵌 `data:image/...;base64,...` 为缓存路径并防重合并（`codex_message_text` 仅取纯文本供扫描标题）
fn codex_message_content(p: &Value) -> Option<String> {
    if get_str(p, "type") != Some("message") {
        return None;
    }
    let parts = p.get("content")?.as_array()?;
    let body = codex_message_text(p);
    let inline_paths: Vec<String> = parts
        .iter()
        .filter_map(|c| match get_str(c, "type") {
            Some("input_image") | Some("output_image") | Some("image") => {
                let raw = get_str(c, "image_url")
                    .or_else(|| c.get("image_url").and_then(|u| get_str(u, "url")))
                    .or_else(|| get_str(c, "url"))
                    .or_else(|| get_str(c, "data"))?;
                let mime = get_str(c, "mime_type").or_else(|| get_str(c, "media_type"));
                crate::clipboard::materialize_inline_image(mime, raw)
            }
            _ => None,
        })
        .collect();
    merge_inline_image_paths(body, inline_paths)
}

/// 搜索条目的 action → 与实时通道同形的参数（关键词 / 打开的网页 / 页内查找）
fn codex_web_search_input(action: Option<&Value>) -> Value {
    let mut out = serde_json::Map::new();
    if let Some(a) = action {
        let first = a.pointer("/queries/0").and_then(Value::as_str);
        out.extend(get_str(a, "query").or(first).map(|q| ("query".to_string(), serde_json::json!(q))));
        for k in ["url", "pattern"] {
            out.extend(get_str(a, k).map(|v| (k.to_string(), serde_json::json!(v))));
        }
    }
    Value::Object(out)
}

/// Codex 工具返回若为含 `input_image` 的数组，把里面的内嵌 base64 还原成路径行，避免把几 MB base64 乱码塞进 tool_result
fn codex_tool_output_text(output: Option<&Value>) -> String {
    if let Some(Value::Array(arr)) = output {
        let has_img = arr
            .iter()
            .any(|item| matches!(get_str(item, "type"), Some("input_image" | "output_image" | "image")));
        if has_img {
            let mut lines = Vec::new();
            for item in arr {
                match get_str(item, "type") {
                    Some("input_image") | Some("output_image") | Some("image") => {
                        let raw = get_str(item, "image_url")
                            .or_else(|| item.get("image_url").and_then(|u| get_str(u, "url")))
                            .or_else(|| get_str(item, "url"))
                            .or_else(|| get_str(item, "data"));
                        if let Some(path) = raw.and_then(|r| {
                            crate::clipboard::materialize_inline_image(
                                get_str(item, "mime_type"),
                                r,
                            )
                        }) {
                            lines.push(path);
                        }
                    }
                    _ => {
                        let t = get_str(item, "text")
                            .map(str::to_string)
                            .unwrap_or_else(|| stringify_payload(Some(item)));
                        if !t.trim().is_empty() {
                            lines.push(t);
                        }
                    }
                }
            }
            return lines.join("\n");
        }
    }
    stringify_payload(output)
}

pub(super) fn parse_codex(lines: &[String]) -> Vec<ChatMessageDto> {
    let mut msgs = Vec::new();
    let mut legacy = Vec::new();
    let mut has_response_message = false;
    let mut last_usage = None;
    let mut current_model: Option<String> = None;
    for line in lines {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let ts = get_str(&v, "timestamp").map(String::from);
        match get_str(&v, "type") {
            Some("turn_context") => {
                if let Some(m) = clean_model_name(v.get("payload").and_then(|p| get_str(p, "model"))) {
                    current_model = Some(m);
                }
            }
            Some("response_item") => {
                let Some(p) = v.get("payload") else {
                    continue;
                };
                match get_str(p, "type") {
                    Some("message") => {
                        let role = get_str(p, "role").unwrap_or("");
                        if role != "user" && role != "assistant" {
                            continue; // developer/system 指令不进对话视图
                        }
                        if let Some(text) = codex_message_content(p) {
                            if role == "user" && is_injected_context_message(&text) {
                                continue;
                            }
                            has_response_message = true;
                            let shell = (role == "user").then(|| codex_shell_blocks(&text)).flatten();
                            msgs.push(ChatMessageDto {
                                role: role.into(),
                                blocks: shell.unwrap_or_else(|| vec![text_block(text)]),
                                timestamp: ts,
                                usage: None,
                                id: get_str(p, "id").map(String::from),
                                cwd: None,
                                model: (role == "assistant").then(|| current_model.clone()).flatten(),
                            });
                        }
                    }
                    Some("function_call") | Some("custom_tool_call") => msgs.push(ChatMessageDto {
                        role: "assistant".into(),
                        blocks: vec![BlockDto {
                            kind: "tool_use".into(),
                            text: get_str(p, "arguments")
                                .or_else(|| get_str(p, "input"))
                                .unwrap_or("")
                                .to_string(),
                            tool_name: get_str(p, "name").map(String::from),
                            is_error: false,
                            call_id: get_str(p, "call_id").map(String::from),
                            task_status: None,
                        }],
                        timestamp: ts,
                        usage: None,
                        id: get_str(p, "id").map(String::from),
                        cwd: None,
                        model: current_model.clone(),
                    }),
                    // 思考：别家的思考都进「思考」过程行，Codex 原先整条丢了（2026-10-26 审查：本机 71 条有正文的推理一条没显示）
                    Some("reasoning") => {
                        if let Some(text) = codex_reasoning_text(p) {
                            msgs.push(ChatMessageDto {
                                role: "assistant".into(),
                                blocks: vec![BlockDto {
                                    kind: "thinking".into(),
                                    text,
                                    tool_name: None,
                                    is_error: false,
                                    call_id: None,
                                    task_status: None,
                                }],
                                timestamp: ts,
                                usage: None,
                                id: get_str(p, "id").map(String::from),
                                cwd: None,
                                model: current_model.clone(),
                            });
                        }
                    }
                    // CLI 自带的联网搜索与画图：不走 function_call，调用和结果在同一条里
                    Some(kind @ ("web_search_call" | "image_generation_call")) => {
                        let id = get_str(p, "id").map(String::from);
                        let block = |kind: &str, text: String, tool: Option<&str>| BlockDto {
                            kind: kind.into(),
                            text,
                            tool_name: tool.map(String::from),
                            is_error: kind == "tool_result" && get_str(p, "status") == Some("failed"),
                            call_id: id.clone(),
                            task_status: None,
                        };
                        let (name, input) = if kind == "web_search_call" {
                            ("web_search", codex_web_search_input(p.get("action")))
                        } else {
                            ("image_generation", serde_json::json!({ "prompt": get_str(p, "revised_prompt").unwrap_or("") }))
                        };
                        msgs.push(ChatMessageDto {
                            role: "assistant".into(),
                            blocks: vec![block("tool_use", input.to_string(), Some(name))],
                            timestamp: ts.clone(),
                            usage: None,
                            id: id.clone(),
                            cwd: None,
                            model: current_model.clone(),
                        });
                        let image = get_str(p, "result").filter(|_| kind == "image_generation_call");
                        let image = image.and_then(|raw| crate::clipboard::materialize_inline_image(None, raw));
                        push_tool_result(&mut msgs, vec![block("tool_result", String::new(), None)], ts.clone());
                        // 画好的图是给人看的回答，放进正文，不收在过程里
                        if let Some(path) = image {
                            msgs.push(ChatMessageDto {
                                role: "assistant".into(),
                                blocks: vec![text_block(path)],
                                timestamp: ts,
                                usage: None,
                                id: None,
                                cwd: None,
                                model: current_model.clone(),
                            });
                        }
                    }
                    Some("function_call_output") | Some("custom_tool_call_output") => {
                        let text = codex_tool_output_text(p.get("output"));
                        push_tool_result(
                            &mut msgs,
                            vec![BlockDto {
                                kind: "tool_result".into(),
                                text,
                                tool_name: None,
                                is_error: false,
                                call_id: get_str(p, "call_id").map(String::from),
                                task_status: None,
                            }],
                            ts,
                        );
                    }
                    _ => {}
                }
            }
            Some("event_msg") => {
                let Some(p) = v.get("payload") else {
                    continue;
                };
                match get_str(p, "type") {
                    // 旧格式兜底：新文件里它与 response_item 重复，只在没有 response_item 消息时采用
                    Some("user_message") | Some("agent_message") => {
                        if let Some(t) = get_str(p, "message") {
                            if get_str(p, "type") == Some("user_message")
                                && is_injected_context_message(t)
                            {
                                continue;
                            }
                            let role = if get_str(p, "type") == Some("user_message") {
                                "user"
                            } else {
                                "assistant"
                            };
                            legacy.push(ChatMessageDto {
                                role: role.into(),
                                blocks: vec![text_block(t.to_string())],
                                timestamp: ts,
                                usage: None,
                                id: None,
                                cwd: None,
                                model: (role == "assistant").then(|| current_model.clone()).flatten(),
                            });
                        }
                    }
                    Some("token_count") => {
                        if let Some(u) = codex_last_request_usage(&v) {
                            last_usage = Some(u);
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    let mut msgs = if has_response_message { msgs } else { legacy };
    // 最后一次请求的用量挂在最后一条 assistant 消息上（聊天层上下文圆环读它）
    if let Some(u) = last_usage {
        if let Some(m) = msgs.iter_mut().rev().find(|m| m.role == "assistant") {
            if m.usage.is_none() {
                m.usage = Some(u);
            }
        }
    }
    msgs
}
