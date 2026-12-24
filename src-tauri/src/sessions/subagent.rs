//! 子 Agent 的完整对话（2026-12-24）：右栏「子 Agent」里点开看它每一步做了什么。
//!
//! 主对话的会话文件只有派它那一次工具调用和最后的结果，它自己的过程另外存着，按那次调用的编号找过去：
//! - Claude Code：`<会话 id>/subagents/agent-<id>.jsonl`，旁边 `.meta.json` 的 `toolUseId` 就是那次调用；
//!   没有 meta 的旧版从主对话的 `toolUseResult.agentId` 找；
//! - Codex：自己一个会话文件，开头 `parent_thread_id` 指回主对话，`agent_path` 等于派出时回的 `task_name`；
//! - OpenCode：子会话在同一个库里，编号在那一步的 `state.metadata.sessionId`；
//! - Grok Build：自己一个会话目录，与主对话同级，编号写在结果的 `subagent_id: …`。
//!
//! 其余几家没有可靠的对应关系，不猜。

use super::*;

/// 一次最多回多少条：子 Agent 一般几十条，再多只看最近的
const MESSAGES_CAP: usize = 400;

fn read_lines(path: &Path) -> Option<Vec<String>> {
    read_session_bytes(path).map(|b| to_lines(&String::from_utf8_lossy(&b)))
}

fn values<'a>(lines: &'a [String], needle: &'a str) -> impl Iterator<Item = Value> + 'a {
    lines.iter().filter(move |l| l.contains(needle)).filter_map(|l| serde_json::from_str(l).ok())
}

// ===== Claude Code =====

fn claude_child(main: &Path, call_id: &str) -> Option<PathBuf> {
    let dir = main.with_extension("").join("subagents");
    for e in fs::read_dir(&dir).ok()?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(stem) = name.strip_suffix(".meta.json") else { continue };
        if read_json_file(&e.path()).is_some_and(|m| get_str(&m, "toolUseId") == Some(call_id)) {
            return Some(dir.join(format!("{stem}.jsonl")));
        }
    }
    let lines = read_lines(main)?;
    let id = values(&lines, call_id).find_map(|v| Some(get_str(v.get("toolUseResult")?, "agentId")?.to_string()))?;
    is_plain_id(&id).then(|| dir.join(format!("agent-{id}.jsonl")))
}

/// 拼进路径的编号只收字母数字和 - _
fn is_plain_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

/// 支线记录去掉「支线」标记，按普通对话解析
fn claude_messages(lines: &[String]) -> Vec<ChatMessageDto> {
    let plain: Vec<String> = lines
        .iter()
        .filter_map(|l| {
            let mut v: Value = serde_json::from_str(l).ok()?;
            v.as_object_mut()?.remove("isSidechain");
            Some(v.to_string())
        })
        .collect();
    parse_claude(&plain)
}

// ===== Codex =====

/// 派出那一步的回包 → 子线程的 `agent_path`（新版）或线程 id（旧版）
fn codex_child_key(lines: &[String], call_id: &str) -> Option<(String, String)> {
    values(lines, call_id).find_map(|v| {
        let p = v.get("payload")?;
        if get_str(p, "type") != Some("function_call_output") || get_str(p, "call_id") != Some(call_id) {
            return None;
        }
        let out: Value = serde_json::from_str(get_str(p, "output")?).ok()?;
        let key = get_str(&out, "task_name").or_else(|| get_str(&out, "agent_id"))?;
        Some((key.to_string(), get_str(&v, "timestamp").unwrap_or_default().to_string()))
    })
}

fn codex_first_line(path: &Path) -> Option<Value> {
    use std::io::BufRead;
    let (body, _) = open_session_body(path).ok()?;
    let mut line = String::new();
    std::io::BufReader::new(body).read_line(&mut line).ok()?;
    serde_json::from_str::<Value>(&line).ok()?.get("payload").cloned()
}

fn codex_is_child(meta: &Value, parent: &str, key: &str) -> bool {
    let spawn = meta.pointer("/source/subagent/thread_spawn").unwrap_or(&Value::Null);
    let of = |k: &str| get_str(meta, k).or_else(|| get_str(spawn, k));
    of("parent_thread_id") == Some(parent) && (of("agent_path") == Some(key) || get_str(meta, "id") == Some(key))
}

/// 子线程的文件在派出那天的目录里（跨零点与时区各放宽一天）；同名派过多次的取派出之后最早的一个
fn codex_child(main: &Path, call_id: &str) -> Option<(PathBuf, u64)> {
    let lines = read_lines(main)?;
    let (key, at) = codex_child_key(&lines, call_id)?;
    let parent = codex_first_line(main).and_then(|m| get_str(&m, "id").map(String::from))?;
    let root = main.ancestors().nth(4)?;
    let day = chrono::DateTime::parse_from_rfc3339(&at).ok()?.date_naive();
    let mut found: Vec<(String, PathBuf, u64)> = Vec::new();
    for offset in -1..=1 {
        let d = day + chrono::Duration::days(offset);
        for e in fs::read_dir(root.join(d.format("%Y/%m/%d").to_string())).into_iter().flatten().flatten() {
            let Some(meta) = codex_first_line(&e.path()).filter(|m| codex_is_child(m, &parent, &key)) else { continue };
            let own_from = meta.get("subagent_history_start_ordinal").and_then(Value::as_u64).unwrap_or(0);
            found.push((get_str(&meta, "timestamp").unwrap_or_default().to_string(), e.path(), own_from));
        }
    }
    // 子线程先建好、回包后写，差一点点：拿回包前一分钟当界
    let floor = (chrono::DateTime::parse_from_rfc3339(&at).ok()? - chrono::Duration::minutes(1)).to_rfc3339();
    let floor = &floor[..19];
    found.sort();
    let hit = found.iter().find(|(t, ..)| t.get(..19).is_some_and(|t| t >= floor)).or(found.last())?;
    Some((hit.1.clone(), hit.2))
}

/// 带着主对话历史派出去的，开头那段是抄来的，不是它自己做的
fn codex_own_lines(lines: Vec<String>, from: u64) -> Vec<String> {
    if from == 0 {
        return lines;
    }
    let own = |l: &String| {
        serde_json::from_str::<Value>(l).ok().and_then(|v| v.get("ordinal")?.as_u64()).is_none_or(|n| n >= from)
    };
    lines.into_iter().filter(own).collect()
}

// ===== OpenCode =====

fn opencode_child(db: &Path, sid: &str, call_id: &str) -> Option<String> {
    let conn = open_opencode_db(db)?;
    let like = format!("%{}%", call_id.replace(['%', '_'], "_"));
    ["part", "session_part"].iter().find_map(|table| {
        let sql = format!("SELECT data FROM {table} WHERE session_id=?1 AND data LIKE ?2");
        query_rows(&conn, &sql, &[&sid, &like]).into_iter().find_map(|(names, vals)| {
            let v: Value = serde_json::from_str(&DbRow { names, vals }.as_str("data")?).ok()?;
            Some(v.pointer("/state/metadata/sessionId")?.as_str()?.to_string())
        })
    })
}

// ===== Grok Build =====

fn grok_child(main: &Path, call_id: &str) -> Option<PathBuf> {
    let lines = read_lines(main)?;
    let id = values(&lines, call_id).find_map(|v| {
        let raw = v.to_string();
        let rest = raw.split("subagent_id: ").nth(1)?;
        let id: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
        is_plain_id(&id).then_some(id)
    })?;
    Some(main.parent()?.parent()?.join(id).join(main.file_name()?))
}

/// None = 没找到（这家没有单独存，或者还没落盘）
pub(crate) fn subagent_messages(agent: &str, file_path: &str, call_id: &str) -> Option<Vec<ChatMessageDto>> {
    let main = resolve_live_session_file(Path::new(file_path));
    let mut msgs = match agent {
        "claude-code" => claude_messages(&read_lines(&claude_child(&main, call_id)?)?),
        "codex" => {
            let (path, from) = codex_child(&main, call_id)?;
            parse_session_lines(agent, &codex_own_lines(read_lines(&path)?, from))
        }
        "opencode" => {
            let (db, sid) = file_path.split_once('#')?;
            let child = opencode_child(Path::new(db), sid, call_id)?;
            opencode_parse_db(Path::new(db), &child)
        }
        "grok" => parse_session_lines(agent, &read_lines(&grok_child(&main, call_id)?)?),
        _ => return None,
    };
    let extra = msgs.len().saturating_sub(MESSAGES_CAP);
    msgs.drain(..extra);
    redact_conversation(&mut msgs);
    (!msgs.is_empty()).then_some(msgs)
}

/// 某次派出的子 Agent 从头到尾做了什么；None = 找不到它的记录
#[tauri::command]
pub async fn get_subagent_conversation(
    agent: String,
    file_path: String,
    call_id: String,
) -> Result<Option<Vec<ChatMessageDto>>, String> {
    tauri::async_runtime::spawn_blocking(move || subagent_messages(&agent, &file_path, &call_id))
        .await
        .map_err(|e| format!("读取子 Agent 记录失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ccode-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 2.1.357 的落盘形状：meta 里带那次调用的编号
    #[test]
    fn claude_child_is_found_by_the_call_that_spawned_it() {
        let dir = temp();
        let main = dir.join("sid.jsonl");
        fs::write(&main, "{\"type\":\"user\",\"toolUseResult\":{\"agentId\":\"old1\"},\"message\":{\"content\":[{\"tool_use_id\":\"toolu_old\"}]}}\n").unwrap();
        let sub = dir.join("sid").join("subagents");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("agent-a1.meta.json"), r#"{"toolUseId":"toolu_1"}"#).unwrap();
        let line = |t: &str| format!("{{\"type\":\"assistant\",\"isSidechain\":true,\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"text\",\"text\":\"{t}\"}}]}}}}\n");
        fs::write(sub.join("agent-a1.jsonl"), line("新版 sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")).unwrap();
        fs::write(sub.join("agent-old1.jsonl"), line("旧版")).unwrap();
        let text = |id: &str| subagent_messages("claude-code", &main.to_string_lossy(), id).map(|m| m[0].blocks[0].text.clone());
        let new = text("toolu_1").unwrap();
        assert!(new.starts_with("新版") && !new.contains("AbCdEfGhIjKl"), "密钥要打码：{new}");
        assert_eq!(text("toolu_old").as_deref(), Some("旧版"));
        assert_eq!(text("toolu_none"), None);
        fs::remove_dir_all(&dir).ok();
    }

    /// 0.180.0 的落盘形状：回包给 task_name，子线程开头写着主线程与 agent_path；抄来的历史不算它做的
    #[test]
    fn codex_child_is_found_by_parent_and_path() {
        let dir = temp();
        let day = dir.join("sessions").join("2026").join("12").join("24");
        fs::create_dir_all(&day).unwrap();
        let main = day.join("rollout-main.jsonl");
        fs::write(&main, concat!(
            r#"{"type":"session_meta","payload":{"id":"p1"}}"#, "\n",
            r#"{"timestamp":"2026-12-24T09:00:00.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"{\"task_name\":\"/root/look\"}"}}"#, "\n"
        )).unwrap();
        let child = |name: &str, parent: &str, at: &str, said: &str| fs::write(day.join(name), format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{name}\",\"timestamp\":\"{at}\",\"parent_thread_id\":\"{parent}\",\"agent_path\":\"/root/look\",\"subagent_history_start_ordinal\":5}}}}\n\
             {{\"ordinal\":2,\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"user\",\"content\":[{{\"type\":\"input_text\",\"text\":\"抄来的\"}}]}}}}\n\
             {{\"ordinal\":6,\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{{\"type\":\"output_text\",\"text\":\"{said}\"}}]}}}}\n"
        )).unwrap();
        child("a.jsonl", "p1", "2026-12-24T08:00:00.000Z", "上一次的");
        child("b.jsonl", "p1", "2026-12-24T08:59:59.900Z", "这一次的");
        child("c.jsonl", "p2", "2026-12-24T09:00:00.000Z", "别人的");
        let msgs = subagent_messages("codex", &main.to_string_lossy(), "c1").unwrap();
        assert_eq!((msgs.len(), msgs[0].blocks[0].text.as_str()), (1, "这一次的"));
        fs::remove_dir_all(&dir).ok();
    }

    /// Grok 1.0.116 实录：结果尾部写着 subagent_id，它的会话目录与主对话同级
    #[test]
    fn grok_child_sits_next_to_the_main_session() {
        let dir = temp();
        for id in ["main", "child-1"] {
            fs::create_dir_all(dir.join(id)).unwrap();
        }
        let main = dir.join("main").join("chat_history.jsonl");
        fs::write(&main, "{\"type\":\"tool_result\",\"tool_call_id\":\"c1\",\"content\":\"ok\\n\\n<subagent_result>\\nsubagent_id: child-1\\nTo continue\"}\n").unwrap();
        assert_eq!(grok_child(&main, "c1"), Some(dir.join("child-1").join("chat_history.jsonl")));
        assert_eq!(grok_child(&main, "c2"), None);
        fs::remove_dir_all(&dir).ok();
    }
}
