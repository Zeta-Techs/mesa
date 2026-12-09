//! `mesa_helper desk` 子命令客户端（标准库直连 `127.0.0.1`，不受系统代理干扰）。

use super::{discovery_path, DiscoveryRecord, SendRequestBody, DEFAULT_WAIT_TIMEOUT_SECS, TAB_ENV};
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
  \"$MESA_DESK_TOOL\" desk list                                    查看同桌全部栏位与状态
  \"$MESA_DESK_TOOL\" desk read <对方昵称>                          只读查看对方最新回复与改动摘要
  \"$MESA_DESK_TOOL\" desk send <对方昵称> \"<消息>\" [--no-wait]     向对方发消息并默认同步等待对方回复与改动摘要
  \"$MESA_DESK_TOOL\" desk send --to <对方昵称> --file <文件路径>    从文件读取长消息发送";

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
                println!(
                    "Mesa 多栏协作桌（{} · 跨栏 {cap_str}{}）：",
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
                        let status = p.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        let me_tag = if is_me { "（当前栏）" } else { "" };
                        let role_tag = if can_cmd { "指挥" } else { "成员" };
                        let br_tag = if branch.is_empty() {
                            String::new()
                        } else {
                            format!(" · 分支 {branch}")
                        };
                        println!("- {alias}{me_tag} [{role_tag}] {agent}/{model}{br_tag} · {status}");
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
            let Some(target) = args.get(1).map(String::as_str).filter(|s| !s.trim().is_empty()) else {
                eprintln!("缺少对方昵称。\n{DESK_USAGE}");
                return 2;
            };
            let path = format!("/read?target={}", url_encode_simple(target));
            match loopback_http_json(rec.port, &rec.token, "GET", &path, tab_id.as_deref(), cwd.as_deref(), None, 20) {
                Ok((_, val)) if val.get("ok").and_then(|v| v.as_bool()) == Some(true) => {
                    let alias = val.get("alias").and_then(|v| v.as_str()).unwrap_or(target);
                    let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
                    let reply = val.get("lastReply").and_then(|v| v.as_str()).unwrap_or("");
                    let diff = val.get("changedFiles").and_then(|v| v.as_str()).unwrap_or("");
                    println!("[{alias} · {status}]");
                    if reply.is_empty() {
                        println!("（暂无回复）");
                    } else {
                        println!("{reply}");
                    }
                    if !diff.is_empty() {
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
            let mut wait = true;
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
                    "--no-wait" => {
                        wait = false;
                        i += 1;
                    }
                    "--wait" => {
                        wait = true;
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
                timeout_secs,
            })
            .unwrap_or_default();
            let read_timeout = timeout_secs.unwrap_or(DEFAULT_WAIT_TIMEOUT_SECS) + 15;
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
                    let mr = val.get("maxRounds").and_then(|v| v.as_u64()).unwrap_or(6);
                    let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("completed");
                    if !wait {
                        println!("已向「{alias}」发出跨栏指令（状态：{status} · 第 {rc}/{mr} 轮）");
                        return 0;
                    }
                    let reply = val.get("reply").and_then(|v| v.as_str()).unwrap_or("");
                    let diff = val.get("changedFiles").and_then(|v| v.as_str()).unwrap_or("");
                    println!("[来自 {alias} 的回复 · 第 {rc}/{mr} 轮]");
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

        _ => {
            eprintln!("未知子命令：{sub}\n{DESK_USAGE}");
            2
        }
    }
}
