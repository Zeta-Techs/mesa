//! 生成中插话（2026-12-24 本机假网关实测）：不打断正在跑的这一轮，下一步就能看到。
//!
//! 标准 ACP 没有这个动作，各家自己加了：
//! - Kimi Code 2.11：`_session/steering`，回 `outcome: injected`；
//! - Grok Build 1.0.116：`_x.ai/interject`；
//! - CodeBuddy Code 2.191：这一轮没完时再发一次 `session/prompt`，它立刻回包并把话并进同一轮——那个回包不是一轮的结束；
//! - Qwen Code 0.31：反过来由它每走一步来取（`craft/drainMidTurnQueue`），再发 `session/prompt` 会把这一轮取消掉。
//!
//! 四家都会把插进去的话当用户消息写进会话文件。Gemini、Cursor、Antigravity 没有接口，仍排队等这一轮结束。

use super::*;

const CALL_TIMEOUT: Duration = Duration::from_secs(8);

pub(super) fn supported(agent: &str) -> bool {
    matches!(agent, "kimi" | "grok" | "codebuddy" | "qwen")
}

pub(super) fn send(ch: &Channel, text: &str) -> Result<(), String> {
    let (agent, sid) = {
        let st = ch.acp.lock().map_err(|_| "实时通道已关闭")?;
        (st.agent.clone(), st.session.clone().ok_or("还没开好这段对话，稍等一下再发")?)
    };
    let ask = |method: &str, params: Value| -> Result<Value, String> {
        let r = acp::call(ch, method, params, CALL_TIMEOUT)?;
        match acp::error_text(&r) {
            Some(e) => Err(format!("没能插进这一轮：{e}")),
            None => Ok(r),
        }
    };
    match agent.as_str() {
        "kimi" => {
            let r = ask("_session/steering", json!({ "sessionId": sid, "prompt": acp::prompt_blocks(ch, text) }))?;
            match r.pointer("/result/outcome").and_then(Value::as_str) {
                None | Some("injected") => Ok(()),
                Some(_) => Err("没能插进这一轮，它可能刚好结束了，请再发一次".into()),
            }
        }
        "grok" => {
            let id = uuid::Uuid::new_v4().to_string();
            ask("_x.ai/interject", json!({ "sessionId": sid, "text": text, "interjectionId": id, "content": acp::prompt_blocks(ch, text) })).map(|_| ())
        }
        "codebuddy" => acp::prompt_into_turn(ch, &sid, acp::prompt_blocks(ch, text)),
        "qwen" => {
            ch.acp.lock().map_err(|_| "实时通道已关闭")?.mid_turn.push(text.to_string());
            Ok(())
        }
        _ => Err("这一轮还没结束，等它结束或先停止再发".into()),
    }
}

/// Qwen 来取：交出攒着的几句。`messages` 是旧形状（只有字），`items` 里带图
pub(super) fn handover(ch: &Channel) -> Value {
    let messages = drain(ch);
    let items: Vec<Value> = messages
        .iter()
        .map(|m| json!({ "messageId": uuid::Uuid::new_v4().to_string(), "displayText": m, "content": acp::prompt_blocks(ch, m) }))
        .collect();
    json!({ "messages": messages, "items": items, "hasQueuedPrompt": false })
}

fn drain(ch: &Channel) -> Vec<String> {
    ch.acp.lock().map(|mut st| std::mem::take(&mut st.mid_turn)).unwrap_or_default()
}

/// 这一轮结束了还有没被取走的（最后一步之后才插的话）：正常结束就当下一句发出去；是人停下的不替人接着发，照实说一声
pub(super) fn flush_leftover(ch: &Channel, stopped: bool) {
    let left = drain(ch).join("\n\n");
    if left.is_empty() {
        return;
    }
    if stopped {
        say_unsent(ch, &left);
    } else {
        send_next(ch, &left);
    }
}

/// 这一轮刚结束，把攒下的话当下一句发出去；发不出去就说一声
pub(super) fn send_next(ch: &Channel, text: &str) {
    if acp::send(ch, text).is_err() {
        say_unsent(ch, text);
    }
}

fn say_unsent(ch: &Channel, text: &str) {
    let short: String = text.chars().take(60).collect();
    feed(ch, vec![ChannelEvent::Notice(format!("这句没来得及插进去，没有发出：{short}"))]);
}
