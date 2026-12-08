//! Codex app-server 本机最小 RFC 6455 WebSocket 客户端（不另引外部依赖）。

use super::*;

// ===== 最小 WebSocket 客户端（Codex app-server；不另引依赖） =====

pub(super) fn ws_handshake(stream: &mut TcpStream, port: u16, token: &str) -> Result<(), String> {
    use base64::Engine;
    let key = base64::engine::general_purpose::STANDARD.encode(uuid::Uuid::new_v4().as_bytes());
    let req = format!(
        "GET /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
         Authorization: Bearer {token}\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("握手失败: {e}"))?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 {
            return Err("握手响应过长".into());
        }
        stream
            .read_exact(&mut byte)
            .map_err(|e| format!("握手失败: {e}"))?;
        head.push(byte[0]);
    }
    let status = String::from_utf8_lossy(&head);
    if !status.starts_with("HTTP/1.1 101") {
        return Err(format!(
            "握手被拒: {}",
            status.lines().next().unwrap_or_default()
        ));
    }
    Ok(())
}

/// 客户端发帧必须加掩码（RFC 6455 5.3）
pub(crate) fn ws_encode_text(payload: &[u8]) -> Vec<u8> {
    let mask: [u8; 4] = uuid::Uuid::new_v4().as_bytes()[..4].try_into().unwrap();
    let mut frame = vec![0x81u8];
    let n = payload.len();
    if n < 126 {
        frame.push(0x80 | n as u8);
    } else if n < 65536 {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(n as u16).to_be_bytes());
    } else {
        frame.push(0x80 | 127);
        frame.extend_from_slice(&(n as u64).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    frame.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    frame
}

pub(super) fn ws_send(stream: &Mutex<TcpStream>, msg: &Value) -> Result<(), String> {
    let frame = ws_encode_text(msg.to_string().as_bytes());
    stream
        .lock()
        .map_err(|_| "连接已关闭".to_string())?
        .write_all(&frame)
        .map_err(|e| format!("发送失败: {e}"))
}

/// 读一条完整消息（拼接分片；ping 回 pong；close 返回 None）
pub(crate) fn ws_read_message(
    stream: &mut impl Read,
    pong: &mut dyn FnMut(&[u8]),
) -> std::io::Result<Option<Vec<u8>>> {
    let mut message = Vec::new();
    loop {
        let mut head = [0u8; 2];
        stream.read_exact(&mut head)?;
        let fin = head[0] & 0x80 != 0;
        let op = head[0] & 0x0F;
        let masked = head[1] & 0x80 != 0;
        let mut len = (head[1] & 0x7F) as u64;
        if len == 126 {
            let mut b = [0u8; 2];
            stream.read_exact(&mut b)?;
            len = u16::from_be_bytes(b) as u64;
        } else if len == 127 {
            let mut b = [0u8; 8];
            stream.read_exact(&mut b)?;
            len = u64::from_be_bytes(b);
        }
        if len > 64 * 1024 * 1024 {
            return Err(std::io::Error::other("帧过大"));
        }
        let mut mask = [0u8; 4];
        if masked {
            stream.read_exact(&mut mask)?;
        }
        let mut payload = vec![0u8; len as usize];
        stream.read_exact(&mut payload)?;
        if masked {
            for (i, b) in payload.iter_mut().enumerate() {
                *b ^= mask[i % 4];
            }
        }
        match op {
            0x8 => return Ok(None),
            0x9 => pong(&payload),
            0xA => {}
            _ => {
                message.extend_from_slice(&payload);
                if fin {
                    return Ok(Some(message));
                }
            }
        }
    }
}
