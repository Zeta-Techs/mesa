//! 子 Agent：它自己的对话号、要的审批、在跑的步骤（Codex 0.180.0、OpenCode 1.19.6 本机假网关实测，2026-12-24）。
//!
//! 两家都把子 Agent 放在另一个对话号下，事件却发到同一条连接。审批不接的话它会一直等着，所以：
//! - 审批照主对话的出卡，卡上写明是哪个子 Agent 要的；
//! - Codex 的子 Agent 与主对话并行，常在主对话这一轮结束之后才来要审批：这时替它开一轮（不然卡片没处挂），答完再收；
//! - 主对话结束时还没答的，卡片会随回合一起撤掉，要重新挂上。

use super::*;

const TITLE_MAX: usize = 60;

#[derive(Debug, Clone, Default)]
pub(crate) struct Child {
    /// 起它的那次工具调用（右栏按它归到同一行）；孙辈归到最上面那一层
    pub(super) call: Option<String>,
    pub(super) title: String,
    /// 正在跑的那一轮（Codex 单独停它时要带）
    pub(super) turn: Option<String>,
    /// 最近一段回复：结束时当它的结果
    pub(super) said: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct Children {
    map: HashMap<String, Child>,
    /// 还没答的审批：（请求 id, 哪个子 Agent, 出卡的事件）
    held: Vec<(String, String, Vec<ChannelEvent>)>,
    /// 主对话没在跑，这一轮是替子 Agent 开的
    borrowed: bool,
}

impl Children {
    pub(super) fn get(&self, sid: &str) -> Option<&Child> {
        self.map.get(sid)
    }

    pub(super) fn get_mut(&mut self, sid: &str) -> Option<&mut Child> {
        self.map.get_mut(sid)
    }

    pub(super) fn ids(&self) -> impl Iterator<Item = (&String, &Child)> {
        self.map.iter()
    }

    /// 认下一个子 Agent；`parent` 自己也是子 Agent 时归到同一次工具调用。已经认识的只补缺的
    pub(super) fn adopt(&mut self, sid: &str, parent: Option<&str>, call: Option<&str>, title: Option<&str>) {
        let inherited = parent.and_then(|p| self.map.get(p)).and_then(|c| c.call.clone());
        let child = self.map.entry(sid.to_string()).or_default();
        if child.call.is_none() {
            child.call = inherited.or_else(|| call.map(String::from));
        }
        if child.title.is_empty() {
            let first = title.unwrap_or_default().lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default();
            child.title = first.chars().take(TITLE_MAX).collect();
        }
    }

    /// 步骤归到哪一行：起它的工具调用，认不出就用它自己的对话号
    pub(super) fn row(&self, sid: &str) -> String {
        self.map.get(sid).and_then(|c| c.call.clone()).unwrap_or_else(|| sid.to_string())
    }

    fn origin(&self, sid: &str) -> String {
        match self.map.get(sid).map(|c| c.title.as_str()).filter(|t| !t.is_empty()) {
            Some(t) => format!("子 Agent「{t}」"),
            None => "子 Agent".to_string(),
        }
    }

    /// 子 Agent 要审批：在出卡的事件后面标上是谁；`busy` = 主对话正在跑
    pub(super) fn ask(&mut self, sid: &str, busy: bool, mut cards: Vec<ChannelEvent>) -> Vec<ChannelEvent> {
        let key = cards.iter().find_map(|e| match e {
            ChannelEvent::ApprovalAsked { request_id, .. } => request_id.clone(),
            _ => None,
        });
        let Some(key) = key else { return cards };
        cards.push(ChannelEvent::ApprovalOrigin { request_id: key.clone(), from: self.origin(sid) });
        self.held.retain(|(k, ..)| *k != key);
        self.held.push((key, sid.to_string(), cards.clone()));
        if !busy && !self.borrowed {
            self.borrowed = true;
            cards.insert(0, ChannelEvent::TurnStart);
        }
        cards
    }

    /// 某条审批答完了。替它开的那一轮没有别的要等就收掉
    pub(super) fn answered(&mut self, key: &str) -> Vec<ChannelEvent> {
        let before = self.held.len();
        self.held.retain(|(k, ..)| k != key);
        if before == self.held.len() || !self.held.is_empty() || !std::mem::take(&mut self.borrowed) {
            return Vec::new();
        }
        vec![ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }]
    }

    pub(super) fn main_started(&mut self) {
        self.borrowed = false;
    }

    /// 主对话这一轮结束：没答的审批重新挂上
    pub(super) fn main_ended(&mut self) -> Vec<ChannelEvent> {
        if self.held.is_empty() {
            return Vec::new();
        }
        self.borrowed = true;
        std::iter::once(ChannelEvent::TurnStart).chain(self.held.iter().flat_map(|(_, _, cards)| cards.clone())).collect()
    }

    /// 正在等人答的那个子 Agent（点「停止」时停它）
    pub(super) fn waiting(&self) -> Option<&str> {
        self.held.first().map(|(_, sid, _)| sid.as_str())
    }
}

/// 子 Agent 的一步 → 实时工具条目
pub(super) fn step(
    call_id: &str,
    row: &str,
    name: Option<String>,
    input: Option<Value>,
    status: &'static str,
) -> ChannelEvent {
    ChannelEvent::LiveToolPatch {
        call_id: call_id.to_string(),
        parent_id: Some(row.to_string()),
        name,
        input,
        status: Some(status),
        output_delta: None,
        diff: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(id: &str) -> Vec<ChannelEvent> {
        vec![ChannelEvent::ApprovalAsked {
            request_id: Some(id.into()),
            call_id: None,
            name: Some("bash".into()),
            input: json!({ "command": "ls" }),
            replyable: true,
            detail: None,
        }]
    }

    fn run(t: &mut Tracker, evs: Vec<ChannelEvent>, now: i64) {
        evs.into_iter().for_each(|e| {
            t.apply(e, now);
        });
    }

    /// 主对话先结束、子 Agent 后要审批：卡片要挂得住，答完这一轮要收掉（不收就一直转圈）
    #[test]
    fn approval_after_the_main_turn_borrows_one_and_gives_it_back() {
        let mut t = Tracker::new("t", "codex", "codex");
        let mut c = Children::default();
        c.adopt("sub", None, Some("call"), Some("\n 查文献 \n第二行"));
        run(&mut t, vec![ChannelEvent::TurnStart], 1);
        run(&mut t, vec![ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }], 5_000);
        run(&mut t, c.ask("sub", false, card("1")), 9_000);
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "awaiting_approval");
        assert_eq!(t.snap.approval.as_ref().unwrap().origin.as_deref(), Some("子 Agent「查文献」"));
        run(&mut t, c.ask("sub", false, card("2")), 9_001);
        run(&mut t, vec![ChannelEvent::ApprovalResolved { request_id: Some("1".into()) }], 9_100);
        assert!(c.answered("1").is_empty(), "还有一张没答");
        assert_eq!(t.snap.approval.as_ref().unwrap().origin.as_deref(), Some("子 Agent「查文献」"), "排队的那张也标着是谁");
        run(&mut t, vec![ChannelEvent::ApprovalResolved { request_id: Some("2".into()) }], 9_200);
        run(&mut t, c.answered("2"), 9_200);
        assert_eq!(t.snap.turn.as_ref().unwrap().status, "completed");
    }

    /// 卡片还没答、主对话先结束了：回合收尾会撤卡，要重新挂上
    #[test]
    fn main_turn_ending_first_puts_the_card_back() {
        let mut t = Tracker::new("t", "codex", "codex");
        let mut c = Children::default();
        run(&mut t, vec![ChannelEvent::TurnStart], 1);
        run(&mut t, c.ask("sub", true, card("1")), 2);
        run(&mut t, vec![ChannelEvent::TurnEnd { reason: Some("end_turn".into()) }], 3);
        assert!(t.snap.approval.is_none());
        run(&mut t, c.main_ended(), 3);
        let a = t.snap.approval.as_ref().unwrap();
        assert_eq!((a.command.as_deref(), a.origin.as_deref()), (Some("ls"), Some("子 Agent")));
        assert_eq!(c.waiting(), Some("sub"));
        c.main_started();
        assert!(c.answered("1").is_empty(), "主对话又开始了，这一轮不归它收");
    }

    #[test]
    fn grandchildren_land_on_the_top_row() {
        let mut c = Children::default();
        c.adopt("a", Some("main"), Some("call-a"), Some("甲"));
        c.adopt("b", Some("a"), Some("call-b"), Some("乙"));
        assert_eq!((c.row("a").as_str(), c.row("b").as_str(), c.row("x").as_str()), ("call-a", "call-a", "x"));
    }
}
