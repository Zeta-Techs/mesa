//! `mesa_helper desk` 子命令客户端（标准库直连 `127.0.0.1`，不受系统代理干扰）。

use super::questions::{AnswerRequestBody, AskRequestBody, DEFAULT_ASK_TIMEOUT_SECS};
use super::support::{discovery_path, DiscoveryRecord, SendRequestBody};
use super::{DEFAULT_WAIT_TIMEOUT_SECS, TAB_ENV};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

fn url_encode_simple(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub(super) fn url_decode_simple(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(super) fn loopback_http_json(
    port: u16,
    token: &str,
    method: &str,
    path: &str,
    tab_id: Option<&str>,
    cwd: Option<&str>,
    body: Option<&[u8]>,
    read_timeout_secs: u64,
) -> Result<(u16, serde_json::Value), String> {
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().map_err(|e| format!("{e}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
        .map_err(|e| format!("无法连接 Mesa 协作桌本机服务（127.0.0.1:{port}）: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(read_timeout_secs)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let payload = body.unwrap_or(&[]);
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n"
    );
    if let Some(tid) = tab_id.filter(|s| !s.is_empty()) {
        req.push_str(&format!("X-Mesa-Tab-Id: {tid}\r\n"));
    }
    if let Some(c) = cwd.filter(|s| !s.is_empty()) {
        req.push_str(&format!("X-Mesa-Cwd: {c}\r\n"));
    }
    if !payload.is_empty() {
        req.push_str("Content-Type: application/json; charset=utf-8\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("发送请求头失败: {e}"))?;
    if !payload.is_empty() {
        stream
            .write_all(payload)
            .map_err(|e| format!("发送请求体失败: {e}"))?;
    }
    let _ = stream.flush();

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取协作桌响应失败: {e}"))?;
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "协作桌响应格式异常".to_string())?;
    let head = String::from_utf8_lossy(&raw[..sep]);
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(500);
    let body_bytes = &raw[sep + 4..];
    let decoded = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        decode_chunked(body_bytes)
    } else {
        body_bytes.to_vec()
    };
    let json = serde_json::from_slice(&decoded)
        .unwrap_or_else(|_| serde_json::json!({ "ok": false, "error": String::from_utf8_lossy(&decoded).to_string() }));
    Ok((status, json))
}

fn decode_chunked(mut input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let Some(pos) = input.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_str = String::from_utf8_lossy(&input[..pos]);
        let size = usize::from_str_radix(size_str.trim().split(';').next().unwrap_or("0"), 16).unwrap_or(0);
        input = &input[pos + 2..];
        if size == 0 || input.len() < size {
            break;
        }
        out.extend_from_slice(&input[..size]);
        input = if input.len() >= size + 2 {
            &input[size + 2..]
        } else {
            &[]
        };
    }
    out
}

fn read_discovery() -> Result<DiscoveryRecord, String> {
    let path = discovery_path()?;
    let raw = fs::read_to_string(&path)
        .map_err(|_| "当前未开启 Mesa 多栏协作桌（请先在 Mesa 顶栏打开多栏协作桌）".to_string())?;
    serde_json::from_str(&raw).map_err(|e| format!("读取协作桌连接信息失败: {e}"))
}

fn caller_identity() -> (Option<String>, Option<String>) {
    let tab = std::env::var(TAB_ENV)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var(crate::image_gen_chat::TAB_ENV).ok().filter(|s| !s.trim().is_empty()))
        .or_else(|| std::env::var("CCODE_TAB_ID").ok().filter(|s| !s.trim().is_empty()));
    let cwd = std::env::current_dir()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    (tab, cwd)
}

const DESK_USAGE: &str = "用法（Mesa 多栏协作桌跨栏指挥工具）：
  \"$MESA_DESK_TOOL\" desk list                                                   查看同桌全部栏位（含只读/可写权限、独立分支/共享目录与状态）
  \"$MESA_DESK_TOOL\" desk read <对方昵称> [--diff] [--file <路径>]                只读查看对方最新回复、改动摘要或限流代码片段
  \"$MESA_DESK_TOOL\" desk send <昵称> \"<消息>\" [--scope <路径>] [--verify \"<命令>\"] [--batch <批次名>]
                                                                                  异步派发并登记完工自动回信（Mesa 完工后自动核查越界与运行验收命令）
  \"$MESA_DESK_TOOL\" desk send <昵称> \"<消息>\" --wait [--scope <路径>] [--verify \"<命令>\"]
                                                                                  同步阻塞等待对方回复与机械核验后再返回
  \"$MESA_DESK_TOOL\" desk send <昵称> \"<消息>\" --no-wait                          仅投递不自动回信
  \"$MESA_DESK_TOOL\" desk send --to <昵称> --file <文件路径> [--scope <路径>] [--verify \"<命令>\"]
                                                                                  从文件读取长消息发送
  \"$MESA_DESK_TOOL\" desk ask \"<问题>\" [--to <指挥昵称>] [--no-wait]               施工中遇歧义或阻塞时向指挥栏中途提问并等待答复（无需结束整轮）
  \"$MESA_DESK_TOOL\" desk answer [<单号或昵称>] \"<答复>\"                           指挥栏答复同伴的中途提问并立刻唤醒对方继续干活";

pub(crate) fn helper_desk_cli(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some("--probe") {
        println!("ok");
        return 0;
    }
    let Some(sub) = args.first().map(String::as_str) else {
        eprintln!("{DESK_USAGE}");
        return 2;
    };
    let rec = match read_discovery() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let (tab_id, cwd) = caller_identity();

    match sub {
        "list" => match loopback_http_json(rec.port, &rec.token, "GET", "/list", tab_id.as_deref(), cwd.as_deref(), None, 15) {
            Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                let mode = val.get("mode").and_then(|v| v.as_str()).unwrap_or("confirm");
                let paused = val.get("paused").and_then(|v| v.as_bool()).unwrap_or(false);
                let rc = val.get("roundCount").and_then(|v| v.as_u64()).unwrap_or(0);
                let mr = val.get("maxRounds").and_then(|v| v.as_u64()).unwrap_or(20);
                let cap_str = if mr >= 999 {
                    format!("{rc} 次")
                } else {
                    format!("{rc}/{mr} 次")
                };
                let cost_part = match (
                    val.get("costUsd").and_then(|v| v.as_f64()),
                    val.get("budgetUsd").and_then(|v| v.as_f64()).filter(|&b| b > 0.0),
                ) {
                    (Some(c), Some(b)) => format!(" · 花费 ${c:.2}/${b:.2}"),
                    (Some(c), None) => format!(" · 花费 ${c:.2}"),
                    (None, Some(b)) => format!(" · 预算上限 ${b:.2}"),
                    (None, None) => String::new(),
                };
                println!(
                    "Mesa 多栏协作桌（{} · 跨栏 {cap_str}{cost_part}{}）：",
                    if mode == "auto" { "自动指挥" } else { "先放行" },
                    if paused { " · 已暂停" } else { "" }
                );
                if let Some(arr) = val.get("panes").and_then(|v| v.as_array()) {
                    for p in arr {
                        let alias = p.get("alias").and_then(|v| v.as_str()).unwrap_or("?");
                        let is_me = p.get("isMe").and_then(|v| v.as_bool()).unwrap_or(false);
                        let can_cmd = p.get("canCommand").and_then(|v| v.as_bool()).unwrap_or(false);
                        let agent = p.get("agent").and_then(|v| v.as_str()).unwrap_or("");
                        let model = p.get("model").and_then(|v| v.as_str()).unwrap_or("");
                        let branch = p.get("branch").and_then(|v| v.as_str()).unwrap_or("");
                        let ro_label = p.get("readonlyLabel").and_then(|v| v.as_str()).unwrap_or("可写");
                        let isolation = p.get("isolation").and_then(|v| v.as_str()).unwrap_or("shared");
                        let shared_with: Vec<&str> = p
                            .get("sharedWith")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str()).collect())
                            .unwrap_or_default();
                        let status = p.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        let quota_blocked = p
                            .get("quotaBlocked")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty());
                        let quota_tag = quota_blocked
                            .map(|q| format!(" · ⚠️ 额度受阻({q})"))
                            .unwrap_or_default();
                        let me_tag = if is_me { "（当前栏）" } else { "" };
                        let role_tag = if can_cmd { "指挥" } else { "成员" };
                        let iso_tag = if isolation == "worktree" {
                            if branch.is_empty() {
                                " · 独立分支".to_string()
                            } else {
                                format!(" · 独立分支 {branch}")
                            }
                        } else if !shared_with.is_empty() {
                            let br = if branch.is_empty() { String::new() } else { format!(" {branch}") };
                            format!(" · 共享目录{br}(与 {} 共用)", shared_with.join("、"))
                        } else if !branch.is_empty() {
                            format!(" · 主目录 {branch}")
                        } else {
                            String::new()
                        };
                        println!("- {alias}{me_tag} [{role_tag} · {ro_label}] {agent}/{model}{iso_tag} · {status}{quota_tag}");
                    }
                }
                0
            }
            Ok((_, val)) => {
                eprintln!("{}", val.get("error").and_then(|v| v.as_str()).unwrap_or("查询协作桌失败"));
                1
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        },

        "read" => {
            let mut target = String::new();
            let mut want_diff = false;
            let mut file_filter: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--diff" => {
                        want_diff = true;
                        i += 1;
                    }
                    "--file" => {
                        let Some(val) = args.get(i + 1) else {
                            eprintln!("--file 缺少文件路径参数");
                            return 2;
                        };
                        file_filter = Some(val.clone());
                        want_diff = true;
                        i += 2;
                    }
                    "--to" => {
                        let Some(val) = args.get(i + 1) else {
                            eprintln!("--to 缺少目标栏昵称");
                            return 2;
                        };
                        target = val.clone();
                        i += 2;
                    }
                    other if other.starts_with("--") => {
                        eprintln!("未知选项: {other}\n{DESK_USAGE}");
                        return 2;
                    }
                    pos => {
                        if target.is_empty() {
                            target = pos.to_string();
                        }
                        i += 1;
                    }
                }
            }
            if target.trim().is_empty() {
                eprintln!("缺少对方昵称。\n{DESK_USAGE}");
                return 2;
            }
            let mut path = format!("/read?target={}", url_encode_simple(target.trim()));
            if want_diff {
                path.push_str("&diff=1");
            }
            if let Some(ref f) = file_filter {
                path.push_str(&format!("&file={}", url_encode_simple(f)));
            }
            match loopback_http_json(rec.port, &rec.token, "GET", &path, tab_id.as_deref(), cwd.as_deref(), None, 25) {
                Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                    let alias = val.get("alias").and_then(|v| v.as_str()).unwrap_or(&target);
                    let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
                    let reply = val.get("lastReply").and_then(|v| v.as_str()).unwrap_or("");
                    let diff = val.get("changedFiles").and_then(|v| v.as_str()).unwrap_or("");
                    let diff_preview = val.get("diffPreview").and_then(|v| v.as_str()).unwrap_or("");
                    println!("[{alias} · {status}]");
                    if reply.is_empty() {
                        println!("（暂无回复）");
                    } else {
                        println!("{reply}");
                    }
                    if !diff_preview.is_empty() {
                        println!("\n[工作区改动详情]\n{diff_preview}");
                    } else if !diff.is_empty() {
                        println!("\n[工作区改动摘要]\n{diff}");
                    }
                    0
                }
                Ok((_, val)) => {
                    eprintln!("{}", val.get("error").and_then(|v| v.as_str()).unwrap_or("读取栏位失败"));
                    1
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }

        "send" => {
            let mut target = String::new();
            let mut msg_parts: Vec<String> = Vec::new();
            let mut file_path: Option<String> = None;
            // 默认异步投递 + 完工自动回信唤醒发起栏，彻底避免死等阻塞主栏；传 --wait 可同步等待
            let mut wait = false;
            let mut notify_on_finish = true;
            let mut batch: Option<String> = None;
            let mut scope: Vec<String> = Vec::new();
            let mut verify: Option<String> = None;
            let mut timeout_secs: Option<u64> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--to" => {
                        if let Some(v) = args.get(i + 1) {
                            target = v.clone();
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    "--file" => {
                        if let Some(v) = args.get(i + 1) {
                            file_path = Some(v.clone());
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    "--batch" => {
                        if let Some(v) = args.get(i + 1) {
                            let clean = v.trim();
                            if !clean.is_empty() {
                                batch = Some(clean.to_string());
                            }
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    "--scope" => {
                        if let Some(v) = args.get(i + 1) {
                            let clean = v.trim();
                            if !clean.is_empty() {
                                scope.push(clean.to_string());
                            }
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    "--verify" => {
                        if let Some(v) = args.get(i + 1) {
                            let clean = v.trim();
                            if !clean.is_empty() {
                                verify = Some(clean.to_string());
                            }
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    "--no-wait" => {
                        wait = false;
                        notify_on_finish = false;
                        i += 1;
                    }
                    "--async" => {
                        wait = false;
                        notify_on_finish = true;
                        i += 1;
                    }
                    "--wait" => {
                        wait = true;
                        notify_on_finish = false;
                        i += 1;
                    }
                    "--timeout" => {
                        if let Some(v) = args.get(i + 1) {
                            timeout_secs = v.parse().ok();
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    other => {
                        if target.is_empty() {
                            target = other.to_string();
                        } else {
                            msg_parts.push(other.to_string());
                        }
                        i += 1;
                    }
                }
            }
            let message = if let Some(fp) = file_path {
                match fs::read_to_string(&fp) {
                    Ok(t) => t,
                    Err(e) => {
                        eprintln!("读取消息文件失败（{fp}）: {e}");
                        return 1;
                    }
                }
            } else {
                msg_parts.join(" ")
            };
            if target.trim().is_empty() || message.trim().is_empty() {
                eprintln!("缺少对方昵称或消息正文。\n{DESK_USAGE}");
                return 2;
            }
            let body = serde_json::to_vec(&SendRequestBody {
                target: target.clone(),
                message,
                wait,
                notify_on_finish,
                batch: batch.clone(),
                scope,
                verify,
                timeout_secs,
            })
            .unwrap_or_default();
            let read_timeout = if wait {
                timeout_secs.unwrap_or(DEFAULT_WAIT_TIMEOUT_SECS) + 15
            } else {
                15
            };
            match loopback_http_json(
                rec.port,
                &rec.token,
                "POST",
                "/send",
                tab_id.as_deref(),
                cwd.as_deref(),
                Some(&body),
                read_timeout,
            ) {
                Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                    let alias = val.get("targetAlias").and_then(|v| v.as_str()).unwrap_or(&target);
                    let rc = val.get("roundCount").and_then(|v| v.as_u64()).unwrap_or(0);
                    let mr = val.get("maxRounds").and_then(|v| v.as_u64()).unwrap_or(20);
                    let cap_str = if mr >= 999 {
                        format!("第 {rc} 次")
                    } else {
                        format!("第 {rc}/{mr} 次")
                    };
                    let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("completed");
                    if !wait {
                        if notify_on_finish {
                            let batch_hint = batch
                                .as_deref()
                                .map(|b| format!(" · 批次 {b}（同批齐活后合并回信）"))
                                .unwrap_or_default();
                            println!(
                                "已异步投递给「{alias}」并登记完工自动回信（状态：{status} · {cap_str}{batch_hint}）。\n你可以继续给其他同伴并行派活，或直接结束本轮等待对方完工后 Mesa 自动把回信送回本栏；无需设闹钟轮询。"
                            );
                        } else {
                            println!("已向「{alias}」发出跨栏指令（状态：{status} · {cap_str}）");
                        }
                        return 0;
                    }
                    let reply = val.get("reply").and_then(|v| v.as_str()).unwrap_or("");
                    let diff = val.get("changedFiles").and_then(|v| v.as_str()).unwrap_or("");
                    println!("[来自 {alias} 的回复 · {cap_str}]");
                    println!("{reply}");
                    if !diff.is_empty() {
                        println!("\n[工作区改动摘要]\n{diff}");
                    }
                    0
                }
                Ok((_, val)) => {
                    eprintln!("{}", val.get("error").and_then(|v| v.as_str()).unwrap_or("跨栏发送被拒绝或失败"));
                    1
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }

        "ask" => {
            let mut target: Option<String> = None;
            let mut wait = true;
            let mut timeout_secs: Option<u64> = None;
            let mut q_parts: Vec<String> = Vec::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--to" => {
                        let Some(val) = args.get(i + 1) else {
                            eprintln!("--to 缺少指挥栏昵称");
                            return 2;
                        };
                        target = Some(val.clone());
                        i += 2;
                    }
                    "--no-wait" | "--async" => {
                        wait = false;
                        i += 1;
                    }
                    "--wait" => {
                        wait = true;
                        i += 1;
                    }
                    "--timeout" => {
                        let Some(val) = args.get(i + 1).and_then(|s| s.parse::<u64>().ok()) else {
                            eprintln!("--timeout 需要秒数整数");
                            return 2;
                        };
                        timeout_secs = Some(val);
                        i += 2;
                    }
                    other if other.starts_with("--") => {
                        eprintln!("未知选项: {other}\n{DESK_USAGE}");
                        return 2;
                    }
                    pos => {
                        q_parts.push(pos.to_string());
                        i += 1;
                    }
                }
            }
            let question = q_parts.join(" ");
            if question.trim().is_empty() {
                eprintln!("缺少提问内容。\n{DESK_USAGE}");
                return 2;
            }
            let body = serde_json::to_vec(&AskRequestBody {
                target,
                question,
                wait,
                timeout_secs,
            })
            .unwrap_or_default();
            let read_timeout = if wait {
                timeout_secs.unwrap_or(DEFAULT_ASK_TIMEOUT_SECS) + 15
            } else {
                15
            };
            match loopback_http_json(
                rec.port,
                &rec.token,
                "POST",
                "/ask",
                tab_id.as_deref(),
                cwd.as_deref(),
                Some(&body),
                read_timeout,
            ) {
                Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                    let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("answered");
                    if status == "queued" {
                        let alias = val.get("targetAlias").and_then(|v| v.as_str()).unwrap_or("指挥栏");
                        let qid = val.get("questionId").and_then(|v| v.as_str()).unwrap_or("");
                        println!("提问 #{qid} 已上报给「{alias}」，对方或用户答复后会自动送进本栏对话。");
                    } else {
                        let who = val.get("answeredBy").and_then(|v| v.as_str()).unwrap_or("指挥栏");
                        let ans = val.get("answer").and_then(|v| v.as_str()).unwrap_or("");
                        println!("[来自「{who}」的答复]\n{ans}");
                    }
                    0
                }
                Ok((504, val)) => {
                    let msg = val
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("等待即时答复超时；对方稍后答复时会自动送进本栏对话");
                    println!("[提示] {msg}\n建议先暂停涉及该歧义项的修改，把已完成部分汇报或等待下一轮答复。");
                    0
                }
                Ok((_, val)) => {
                    eprintln!("{}", val.get("error").and_then(|v| v.as_str()).unwrap_or("提问被拒绝或失败"));
                    1
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }

        "answer" => {
            let mut selector: Option<String> = None;
            let mut ans_parts: Vec<String> = Vec::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--id" | "--to" => {
                        let Some(val) = args.get(i + 1) else {
                            eprintln!("{} 缺少单号或昵称参数", args[i]);
                            return 2;
                        };
                        selector = Some(val.clone());
                        i += 2;
                    }
                    other if other.starts_with("--") => {
                        eprintln!("未知选项: {other}\n{DESK_USAGE}");
                        return 2;
                    }
                    pos => {
                        ans_parts.push(pos.to_string());
                        i += 1;
                    }
                }
            }
            // 支持 `desk answer q-123456 "答复"` / `desk answer Codex "答复"` / `desk answer "唯一待答问题的答复"`
            let answer = if selector.is_none() && ans_parts.len() >= 2 {
                selector = Some(ans_parts.remove(0));
                ans_parts.join(" ")
            } else {
                ans_parts.join(" ")
            };
            if answer.trim().is_empty() {
                eprintln!("缺少答复正文。\n{DESK_USAGE}");
                return 2;
            }
            let body = serde_json::to_vec(&AnswerRequestBody {
                question_id: selector,
                answer,
            })
            .unwrap_or_default();
            match loopback_http_json(
                rec.port,
                &rec.token,
                "POST",
                "/answer",
                tab_id.as_deref(),
                cwd.as_deref(),
                Some(&body),
                15,
            ) {
                Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                    let qid = val.get("questionId").and_then(|v| v.as_str()).unwrap_or("");
                    let to_alias = val.get("targetAlias").and_then(|v| v.as_str()).unwrap_or("同伴");
                    println!("已答复「{to_alias}」的提问（#{qid}），对方已收到并继续执行。");
                    0
                }
                Ok((_, val)) => {
                    eprintln!("{}", val.get("error").and_then(|v| v.as_str()).unwrap_or("答复失败"));
                    1
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }

        _ => {
            eprintln!("未知子命令：{sub}\n{DESK_USAGE}");
            2
        }
    }
}
