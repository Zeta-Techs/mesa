//! 从窗口标题（OSC 0 / 2）读「在干活 / 等你处理 / 空闲」：没有别的旁路时用。
//!
//! Gemini 不报程序状态 OSC 7501（program_status.rs），Grok 在 Windows 上不问也不报；两家都把状态写在标题里，不用改任何配置。
//! 标题能被用户关掉或改写，所以认出第一条带状态的标题之前这条旁路不出声（chat_channel.rs `awaiting_status`），
//! 标签照旧按读屏来。两家标题的写法见 docs/agent-integration-matrix.md §14.1「窗口标题里的状态」。

use crate::program_status::{BlockedKind, Report, ReportScanner, State};
use std::time::{Duration, Instant};

/// PTY 读线程从哪里读程序状态
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StatusSource {
    /// CLI 写 OSC 7501（终端先答探询）
    Osc7501,
    /// 窗口标题，按家认
    Title(&'static str),
}

/// 标题最长读这么多字节；更长的不是状态
const MAX_TITLE: usize = 1024;
/// 「等你处理」之后见到「在干活」，隔这么久没再见到「等你处理」才当真：Grok 失焦时标题会闪，
/// 「! Action required」每亮半秒灭半秒，灭的那半秒写的就是在干活的标题（它自己的说明书：低帧率时 250 毫秒一跳）
const BLINK_GRACE: Duration = Duration::from_millis(1200);

pub(crate) enum StatusScanner {
    Osc7501(ReportScanner),
    Title(TitleScanner),
}

impl StatusScanner {
    pub(crate) fn new(source: StatusSource) -> Self {
        match source {
            StatusSource::Osc7501 => Self::Osc7501(ReportScanner::default()),
            StatusSource::Title(agent) => Self::Title(TitleScanner::new(agent)),
        }
    }

    pub(crate) fn feed(&mut self, chunk: &[u8]) -> Vec<Report> {
        match self {
            Self::Osc7501(s) => s.feed(chunk),
            Self::Title(s) => s.feed(chunk),
        }
    }
}

/// 这家的标题里有没有状态；有就给出读标题用的名字
pub(crate) fn supported(agent: &str) -> Option<&'static str> {
    ["gemini", "grok"].into_iter().find(|a| *a == agent)
}

fn state(state: State) -> Option<Report> {
    let kind = (state == State::Blocked).then_some(BlockedKind::Permission);
    Some(Report { state, kind, msg: None })
}

/// 一条标题说的状态；认不出返回 None
pub(crate) fn parse_title(agent: &str, title: &str) -> Option<Report> {
    let t = title.trim();
    match agent {
        // Gemini `ui.dynamicWindowTitle`（默认开）：◇ Ready / ✦ 在做 / ⏲ 命令跑着没输出 / ✋ 等你处理
        "gemini" => match t.chars().next()? {
            '◇' => state(State::Idle),
            '✦' | '⏲' => state(State::Working),
            '✋' => state(State::Blocked),
            _ => None,
        },
        // Grok：`! Action required - - - 写文件… - 会话名 - grok` 等你处理 / `\ - Responding - 会话名 - grok` 在做（开头是转圈符号）/
        // `会话名 - grok`、`grok` 空闲。它改标题前是系统写的 exe 路径，不算
        "grok" => {
            if t != "grok" && !t.ends_with(" - grok") {
                return None;
            }
            if t.starts_with("! Action required") {
                return state(State::Blocked);
            }
            let mut head = t.chars();
            let spinner = head.next().is_some_and(|c| !c.is_alphanumeric()) && head.as_str().starts_with(" - ");
            state(if spinner { State::Working } else { State::Idle })
        }
        _ => None,
    }
}

/// 跨读取块找标题；同一状态连着报只出一次
pub(crate) struct TitleScanner {
    agent: &'static str,
    tail: Vec<u8>,
    last: Option<State>,
    /// 最近一次见到「等你处理」的标题
    blocked_at: Option<Instant>,
}

impl TitleScanner {
    pub(crate) fn new(agent: &'static str) -> Self {
        Self { agent, tail: Vec::new(), last: None, blocked_at: None }
    }

    pub(crate) fn feed(&mut self, chunk: &[u8]) -> Vec<Report> {
        self.feed_at(chunk, Instant::now())
    }

    fn feed_at(&mut self, chunk: &[u8], now: Instant) -> Vec<Report> {
        let mut out = Vec::new();
        for title in self.titles(chunk) {
            let Some(r) = parse_title(self.agent, &title) else { continue };
            if r.state == State::Blocked {
                self.blocked_at = Some(now);
            } else if self.agent == "grok"
                && r.state == State::Working
                && self.last == Some(State::Blocked)
                && self.blocked_at.is_some_and(|t| now.duration_since(t) < BLINK_GRACE)
            {
                // 转圈时每 0.14 秒改一次标题：真答完了，过一会儿自然会再来一条
                continue;
            }
            if self.last != Some(r.state) {
                self.last = Some(r.state);
                out.push(r);
            }
        }
        out
    }

    fn titles(&mut self, chunk: &[u8]) -> Vec<String> {
        let mut hay = std::mem::take(&mut self.tail);
        hay.extend_from_slice(chunk);
        let mut out = Vec::new();
        let mut i = 0;
        while let Some(off) = hay[i..].iter().position(|&b| b == 0x1b) {
            let at = i + off;
            let rest = &hay[at..];
            // `ESC ] 0 ;` 或 `ESC ] 2 ;`
            if rest.len() < 4 {
                if b"\x1b]0;".starts_with(rest) || b"\x1b]2;".starts_with(rest) {
                    self.tail = rest.to_vec();
                }
                break;
            }
            if !(rest.starts_with(b"\x1b]0;") || rest.starts_with(b"\x1b]2;")) {
                i = at + 1;
                continue;
            }
            // 终止符：BEL 或 ESC \；只见到 ESC 时下一块再看
            let Some(end) = rest[4..].iter().position(|&b| b == 0x07 || b == 0x1b).map(|p| p + 4) else {
                if rest.len() <= MAX_TITLE {
                    self.tail = rest.to_vec();
                }
                break;
            };
            if rest[end] == 0x1b && end + 1 == rest.len() {
                self.tail = rest.to_vec();
                break;
            }
            let complete = rest[end] == 0x07 || rest[end + 1] == b'\\';
            if complete && end <= MAX_TITLE {
                if let Ok(t) = std::str::from_utf8(&rest[4..end]) {
                    out.push(t.to_string());
                }
            }
            i = at + end;
            if rest[end] == 0x07 {
                i += 1;
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_survive_chunk_boundaries_and_repeat_once() {
        let mut s = TitleScanner::new("gemini");
        assert_eq!(s.feed("\x1b]0;◇  Ready (work)   \x07x\x1b[2J".as_bytes()).iter().map(|r| r.state).collect::<Vec<_>>(), [State::Idle]);
        let bytes = "\x1b]0;✦  Working… (work)\x07\x1b]2;✋  Action Required (work)\x1b\\".as_bytes();
        let mut got = Vec::new();
        for b in bytes {
            got.extend(s.feed(&[*b]));
        }
        assert_eq!(got.iter().map(|r| (r.state, r.kind)).collect::<Vec<_>>(), [(State::Working, None), (State::Blocked, Some(BlockedKind::Permission))]);
        assert!(s.feed("\x1b]0;✋  Action Required (work)\x07".as_bytes()).is_empty(), "同一状态只报一次");
    }

    /// 1.0.116 在 ConPTY 里实录的标题（2026-12-25）
    #[test]
    fn grok_titles_cover_a_whole_turn() {
        let of = |t: &str| parse_title("grok", t).map(|r| r.state);
        assert_eq!(of("C:\\Users\\me\\.grok\\bin\\grok.exe"), None);
        assert_eq!(of("grok"), Some(State::Idle));
        assert_eq!(of("- - Waiting for response… - grok"), Some(State::Working));
        assert_eq!(of("\\ - 写一个探针文件… - 跑一下 - grok"), Some(State::Working));
        assert_eq!(of("! Action required - | - 写一个探针文件… - 跑一下 - grok"), Some(State::Blocked));
        assert_eq!(of("/ - Responding - 跑一下 - grok"), Some(State::Working));
        assert_eq!(of("跑一下 - grok"), Some(State::Idle));
    }

    #[test]
    fn grok_blinking_title_is_not_an_answer() {
        let mut s = TitleScanner::new("grok");
        let t0 = Instant::now();
        let mut at = |ms: u64, t: &str| {
            s.feed_at(format!("\x1b]0;{t}\x07").as_bytes(), t0 + Duration::from_millis(ms))
                .iter()
                .map(|r| r.state)
                .collect::<Vec<_>>()
        };
        let (on, off) = ("! Action required - - - 写… - 跑 - grok", "- - 写… - 跑 - grok");
        assert_eq!(at(0, off), [State::Working]);
        assert_eq!(at(100, on), [State::Blocked]);
        // 失焦：半秒亮半秒灭
        for i in 1..6 {
            assert!(at(100 + i * 500, if i % 2 == 0 { on } else { off }).is_empty());
        }
        // 答完：先等一会儿，之后转圈的标题照常算在干活
        assert!(at(2700, off).is_empty());
        assert_eq!(at(3400, off), [State::Working]);
        assert_eq!(at(3500, on), [State::Blocked], "紧接着又问一次");
        assert_eq!(at(3600, "跑 - grok"), [State::Idle], "直接结束的不用等");
    }

    #[test]
    fn ordinary_titles_and_oversized_ones_are_ignored() {
        let mut s = TitleScanner::new("gemini");
        assert!(s.feed("\x1b]0;Gemini CLI (work)\x07".as_bytes()).is_empty());
        assert!(s.feed(format!("\x1b]0;✦{}\x07", "x".repeat(MAX_TITLE * 2)).as_bytes()).is_empty());
        assert_eq!(s.feed("\x1b]0;✦  Working…\x07".as_bytes()).len(), 1, "过长的丢掉后照常往下读");
    }
}
