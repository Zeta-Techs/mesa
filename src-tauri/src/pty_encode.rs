//! 写进 PTY 的字节怎么编码：bracketed paste 包裹、Windows（ConPTY）的 win32 按键记录、程序状态探询的应答。
//!
//! win32 按键记录只在 ConPTY 宣告支持（输出流里的 `ESC[?9001h`）之后用：老的 ConPTY（Windows 10 自带的可能就是）
//! 不认这种写法，会把记录当普通字符打进输入框——没宣告就照原样写字节。

use std::sync::atomic::{AtomicBool, Ordering};

const BRACKETED_PASTE_ON: &[u8] = b"\x1b[?2004h";
const WIN32_INPUT_ON: &[u8] = b"\x1b[?9001h";

/// 从输出流里认出来的输入模式；一旦见过就记住
#[derive(Default)]
pub(crate) struct InputModes {
    /// 子进程开了 bracketed paste：多行粘贴据此包裹
    bracketed_paste: AtomicBool,
    /// ConPTY 认 win32 按键记录
    win32_input: AtomicBool,
}

impl InputModes {
    pub(crate) fn paste_on(&self) -> bool {
        self.bracketed_paste.load(Ordering::Relaxed)
    }
    pub(crate) fn win32_input(&self) -> bool {
        self.win32_input.load(Ordering::Relaxed)
    }
}

/// 逐块扫描输出找模式开关；tail 留着上一块末尾的 N-1 字节，防止序列恰好跨读取块被漏检
#[derive(Default)]
pub(crate) struct ModeScanner {
    tail: Vec<u8>,
}

impl ModeScanner {
    /// `windows`：只有 ConPTY 的宣告算数；别的平台上是子进程自己写的，不代表终端认
    pub(crate) fn feed(&mut self, modes: &InputModes, chunk: &[u8], windows: bool) {
        let want_win32 = windows && !modes.win32_input();
        if modes.paste_on() && !want_win32 {
            return;
        }
        let mut hay = std::mem::take(&mut self.tail);
        hay.extend_from_slice(chunk);
        let has = |seq: &[u8]| hay.windows(seq.len()).any(|w| w == seq);
        if !modes.paste_on() && has(BRACKETED_PASTE_ON) {
            modes.bracketed_paste.store(true, Ordering::Relaxed);
        }
        if want_win32 && has(WIN32_INPUT_ON) {
            modes.win32_input.store(true, Ordering::Relaxed);
        }
        let keep = BRACKETED_PASTE_ON.len() - 1;
        self.tail = hay[hay.len().saturating_sub(keep)..].to_vec();
    }
}

/// 多行输入在子进程已开 bracketed paste 时包裹为一次粘贴（ESC[200~ … ESC[201~），
/// 避免多行被目标程序逐行提交；单行输入或未开粘贴模式时原样返回——
/// 未开 2004 的程序会把控制序列原样显示出来，绝不能包裹
pub(crate) fn wrap_bracketed_paste(data: &str, paste_mode_on: bool) -> std::borrow::Cow<'_, str> {
    if paste_mode_on && data.contains('\n') {
        format!("\x1b[200~{data}\x1b[201~").into()
    } else {
        data.into()
    }
}

/// 聊天发送的正文：照 bracketed paste 规则包好；`cr_newlines` = 包里的换行改写成 CR。
/// Windows（ConPTY）上 Grok 收到粘贴包里的 LF 会把换行丢掉（两行连成一行），CR 才算换行；
/// 其余几家 CR 会被当成提交或把字写错位（2026-10-20 八家逐个实测），所以只按调用方点名改，没包的不动
pub(crate) fn chat_paste_body(text: &str, paste_mode_on: bool, cr_newlines: bool) -> String {
    let body = wrap_bracketed_paste(text, paste_mode_on);
    if cr_newlines && body.starts_with("\x1b[200~") {
        body.replace("\r\n", "\r").replace('\n', "\r")
    } else {
        body.into_owned()
    }
}

/// 把文本编码成 win32-input-mode 按键记录（`ESC [ Vk;Sc;Uc;Kd;Cs;Rc _`），每字符一条 key-down。
///
/// Windows/ConPTY 会把写进 PTY 输入的**成形 OSC 序列整段剥掉**（ST / BEL 收尾都一样），
/// 子进程收到空；同一时刻写纯文本却能原样送达。ConPTY 启动时发的 `ESC[?9001h` 宣告了
/// win32-input-mode，按这个格式编码后 ConPTY 会在输入侧还原成原始字节交给子进程——
/// 这是把 OSC 底色回报送进 agent 的唯一通道（2026-08-29 本机 portable-pty 实测）。
///
/// 逐条投递、条与条之间必须留间隔：一次性灌进去时 ConPTY 的输入解析器会丢同步，
/// 把中间某条记录原样漏成可见文本（投递间隔见 `WIN32_INPUT_RECORD_GAP`）。
/// 按 UTF-16 码元出记录：BMP 以外的字（emoji）出高、低两条代理记录。
pub(crate) fn win32_input_records(text: &str) -> Vec<String> {
    text.encode_utf16()
        .map(|unit| format!("\x1b[0;0;{unit};1;0;1_"))
        .collect()
}

/// Windows 上写进 PTY 的输入：BMP 以外的字（emoji 等）改送只按下的 win32 按键记录，其余字节原样，按段依次写。
///
/// ConPTY 把 UTF-8 里的 emoji 拆成「高位按下、高位抬起、低位按下、低位抬起」四条按键事件；Codex 用的 crossterm
/// 把抬起也当代理对的一半去拼（windows/parse.rs handle_surrogate），高配高、低配低都拼不成字，整个 emoji 丢掉
/// （2026-10-21 用户实测：Codex 会话里「"引号" 😀」落成「"引号" 」；探针复现：同一版 crossterm 收 `a😀b` 只剩 `ab`，
/// 改送只按下的两条记录后收到完整的 U+1F600）。忽略抬起的读法（Node / .NET / prompt_toolkit）收到的不变；
/// 开了 VT 输入的程序在粘贴包里照样收到原字，粘贴包首尾也不变（同日探针实测）。
fn conpty_input_pieces(bytes: &str) -> Vec<Vec<u8>> {
    let mut pieces = Vec::new();
    let mut text = String::new();
    for ch in bytes.chars() {
        if (ch as u32) <= 0xFFFF {
            text.push(ch);
            continue;
        }
        if !text.is_empty() {
            pieces.push(std::mem::take(&mut text).into_bytes());
        }
        let mut buf = [0u8; 4];
        pieces.extend(win32_input_records(ch.encode_utf8(&mut buf)).into_iter().map(String::into_bytes));
    }
    if !text.is_empty() || pieces.is_empty() {
        pieces.push(text.into_bytes());
    }
    pieces
}

/// 写进 PTY 的分段：ConPTY 认 win32 按键记录时改送 emoji（见 conpty_input_pieces），否则整块写
pub(crate) fn pty_input_pieces(bytes: &str, win32_input: bool) -> Vec<Vec<u8>> {
    if win32_input {
        conpty_input_pieces(bytes)
    } else {
        vec![bytes.as_bytes().to_vec()]
    }
}

/// 一次写几条按键记录。`OSC 7501` 的应答要够快（子进程等不及就把半截序列当按键）又不能一次灌进去（丢同步）：
/// 2026-12-25 本机对 Antigravity CLI 1.6.4 各测 4–5 次——WezTerm 那套 ConPTY 整串一次写 0/4、16 条一写 3/4、
/// 4 条或 8 条一写都全中，逐条写收不到；系统自带那套 4、8、16 条一写都全中
const QUERY_REPLY_RECORDS: usize = 4;

/// 终端查询的应答怎么写：程序状态（OSC 7501）的应答会被 ConPTY 整段剥掉，改送按键记录；其余原样
pub(crate) fn query_reply_pieces(reply: &[u8], win32_input: bool) -> Vec<Vec<u8>> {
    match std::str::from_utf8(reply) {
        Ok(text) if win32_input && text.starts_with("\x1b]7501;") => win32_input_records(text)
            .chunks(QUERY_REPLY_RECORDS)
            .map(|c| c.concat().into_bytes())
            .collect(),
        _ => vec![reply.to_vec()],
    }
}

/// win32 按键记录之间的投递间隔——低于此值 ConPTY 输入解析器会丢同步漏出字面记录
pub(crate) const WIN32_INPUT_RECORD_GAP: std::time::Duration = std::time::Duration::from_millis(2);

/// Shift+Enter 的 win32 按键记录（VK_RETURN、扫描码 28、字符 CR、按下、SHIFT_PRESSED）
const SHIFT_ENTER_RECORD: &str = "\x1b[13;28;13;1;16;1_";

/// Windows 上发给 Codex 的多行正文：每个换行改送一条 Shift+Enter 按键记录（Codex 的换行键），其余同 conpty_input_pieces。
///
/// Codex（crossterm）在 Windows 上读的是按键事件，ConPTY 把粘贴包里的 LF 转成它认不出的键，换行整个丢掉、几行连成一行；
/// 改写 CR 则每行各自发出去（2026-10-21 ConPTY 探针，Codex 0.163：LF → 「多行第二行第三行」、CR → 拆成三条消息、
/// Shift+Enter / Ctrl+J 记录 → 三行原样；docs 里 10-20「Codex 保留 LF」的结论已不成立）
pub(crate) fn shift_enter_pieces(body: &str) -> Vec<Vec<u8>> {
    let mut pieces = Vec::new();
    for (i, line) in body.split('\n').enumerate() {
        if i > 0 {
            pieces.push(SHIFT_ENTER_RECORD.as_bytes().to_vec());
        }
        let line = line.strip_suffix('\r').unwrap_or(line);
        if !line.is_empty() {
            pieces.extend(conpty_input_pieces(line));
        }
    }
    if pieces.is_empty() {
        pieces.push(Vec::new());
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mode_scan_detects_across_chunk_boundary() {
        let (modes, mut scan) = (InputModes::default(), ModeScanner::default());
        // 普通输出不命中
        scan.feed(&modes, b"hello \x1b[1mworld", true);
        assert!(!modes.paste_on() && !modes.win32_input());
        // 序列跨两块切开也应命中；同一块里两个都认
        scan.feed(&modes, b"\x1b[?900", true);
        scan.feed(&modes, b"1h\x1b[?20", true);
        assert!(modes.win32_input() && !modes.paste_on());
        scan.feed(&modes, b"04h rest", true);
        assert!(modes.paste_on());
        // 别的平台上 ?9001h 是子进程自己写的，不算
        let unix = InputModes::default();
        ModeScanner::default().feed(&unix, b"\x1b[?9001h\x1b[?2004h", false);
        assert!(unix.paste_on() && !unix.win32_input());
    }

    #[test]
    fn program_status_reply_goes_as_records_only_when_conpty_takes_them() {
        let reply = crate::program_status::QUERY_REPLY.as_bytes();
        let pieces = query_reply_pieces(reply, true);
        assert_eq!(pieces.len(), reply.len().div_ceil(QUERY_REPLY_RECORDS));
        assert_eq!(pieces.concat(), win32_input_records(crate::program_status::QUERY_REPLY).concat().into_bytes());
        // ConPTY 没宣告：原样写；别的应答（DA1）任何时候都原样
        assert_eq!(query_reply_pieces(reply, false), vec![reply.to_vec()]);
        assert_eq!(query_reply_pieces(b"\x1b[?62;c", true), vec![b"\x1b[?62;c".to_vec()]);
    }

    #[test]
    fn emoji_stay_raw_until_conpty_announces_key_records() {
        assert_eq!(pty_input_pieces("a😀", false), vec!["a😀".as_bytes().to_vec()]);
        assert_eq!(pty_input_pieces("a😀", true).len(), 3);
    }

    #[test]
    fn chat_paste_body_cr_only_when_named_and_wrapped() {
        // 点名 CR：只改粘贴包里的换行（含 CRLF），包标记不动
        assert_eq!(
            chat_paste_body("一\n二\r\n三", true, true),
            "\x1b[200~一\r二\r三\x1b[201~"
        );
        // 没点名：与原规则一致
        assert_eq!(chat_paste_body("一\n二", true, false), "\x1b[200~一\n二\x1b[201~");
        // 子进程没开粘贴模式（不包）：换行原样，不能改成 CR——那就成了逐行提交
        assert_eq!(chat_paste_body("一\n二", false, true), "一\n二");
        assert_eq!(chat_paste_body("单行", true, true), "单行");
    }

    #[test]
    fn wrap_bracketed_paste_only_multiline_and_only_when_on() {
        // 已开 2004 + 多行 → 包裹
        let wrapped = wrap_bracketed_paste("line1\nline2", true);
        assert_eq!(wrapped, "\x1b[200~line1\nline2\x1b[201~");
        // 未开 2004 → 原样直写（否则控制序列会被原样显示）
        assert_eq!(wrap_bracketed_paste("line1\nline2", false), "line1\nline2");
        // 单行 → 行为不变，即使已开 2004 也不包裹
        assert_eq!(wrap_bracketed_paste("one-liner", true), "one-liner");
    }

    #[test]
    fn win32_input_records_encode_one_key_down_per_char() {
        let recs = win32_input_records("ab");
        // 每字符一条 key-down 记录：Vk/Sc 留 0，Uc 用码点，Kd=1，Cs=0，Rc=1
        assert_eq!(recs, vec!["\x1b[0;0;97;1;0;1_", "\x1b[0;0;98;1;0;1_"]);
    }

    #[test]
    fn shift_enter_pieces_replace_newlines_with_key_records() {
        let text: Vec<String> = shift_enter_pieces("\x1b[200~第一行\r\n第二行\n😀\x1b[201~")
            .into_iter()
            .map(|p| String::from_utf8(p).unwrap())
            .collect();
        assert_eq!(
            text,
            vec![
                "\x1b[200~第一行",
                SHIFT_ENTER_RECORD,
                "第二行",
                SHIFT_ENTER_RECORD,
                "\x1b[0;0;55357;1;0;1_",
                "\x1b[0;0;56832;1;0;1_",
                "\x1b[201~",
            ]
        );
        assert_eq!(shift_enter_pieces("单行"), vec!["单行".as_bytes().to_vec()]);
    }

    #[test]
    fn conpty_input_sends_emoji_as_key_down_surrogate_records() {
        // 😀 = U+1F600 = D83D DE00：拆成两条只按下的记录，前后文字（含粘贴包首尾）原样
        let pieces = conpty_input_pieces("\x1b[200~\"引号\" 😀\n第四行\x1b[201~");
        let text: Vec<String> = pieces
            .iter()
            .map(|p| String::from_utf8(p.clone()).unwrap())
            .collect();
        assert_eq!(
            text,
            vec![
                "\x1b[200~\"引号\" ",
                "\x1b[0;0;55357;1;0;1_",
                "\x1b[0;0;56832;1;0;1_",
                "\n第四行\x1b[201~",
            ]
        );
        // 连着两个 emoji 中间没有空文字段；没有 emoji 时整块一段（空输入也留一段）
        assert_eq!(conpty_input_pieces("😀😀").len(), 4);
        assert_eq!(conpty_input_pieces("中文 abc"), vec!["中文 abc".as_bytes().to_vec()]);
        assert_eq!(conpty_input_pieces(""), vec![Vec::<u8>::new()]);
    }

    #[test]
    fn win32_input_records_carry_esc_and_osc_payload_intact() {
        // ESC(27) 是关键：裸 OSC 会被 ConPTY 剥掉，编码成记录后才能送进子进程
        let report = "\x1b]11;rgb:fdfd/fdfd/fefe\x1b\\";
        let recs = win32_input_records(report);
        assert_eq!(recs.len(), report.chars().count());
        assert_eq!(recs[0], "\x1b[0;0;27;1;0;1_");
        assert_eq!(recs[1], "\x1b[0;0;93;1;0;1_"); // ']'
        assert_eq!(recs[recs.len() - 1], "\x1b[0;0;92;1;0;1_"); // ST 的 '\'
                                                                // 把码点解回去应当还原成原文——ConPTY 输入侧做的就是这一步
        let decoded: String = recs
            .iter()
            .map(|r| {
                let uc: u32 = r
                    .trim_start_matches("\x1b[0;0;")
                    .split(';')
                    .next()
                    .unwrap()
                    .parse()
                    .unwrap();
                char::from_u32(uc).unwrap()
            })
            .collect();
        assert_eq!(decoded, report);
    }

    #[test]
    fn win32_input_record_gap_is_nonzero() {
        // 间隔为 0 时 ConPTY 输入解析器会丢同步、把记录原样漏成可见文本（实测）
        assert!(WIN32_INPUT_RECORD_GAP > std::time::Duration::ZERO);
    }
}
