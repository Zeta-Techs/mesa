//! 多栏协作桌中途提问与上报通道（`mesa_helper desk ask` / `desk answer` + 界面一键代答）。
//!
//! 解决无人值守子栏干活遇到需求歧义或阻塞时「要么盲猜、要么提前结束整轮」的痛点：
//! - 任意同伴栏可在当前工具回合内调用 `desk ask "<问题>"`，默认阻塞等待指挥栏或用户答复（超时优雅回落异步补投）；
//! - 严格复用 `agent_dispatch::ensure_no_embedded_secrets`（HTTP 400 硬拒收密钥），并设每任务最多 3 次提问防死循环；
//! - 指挥栏可通过 `desk answer [<单号或昵称>] "<答复>"` 作答，用户也可直接在栏头横幅一键输入答复。

use super::auth::{authenticate_pane_request, ensure_target_allowed, DeskOp};
use super::support::{clip_chars, emit_history_entry, json_resp, resolve_target};
use super::{
    BrokerInner, EventEmitter, MAX_MESSAGE_CHARS, UNLIMITED_MAX_ROUNDS,
};
use crate::agent_dispatch::ensure_no_embedded_secrets;
use crate::sessions::redact_sensitive_text;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub(super) const MAX_QUESTIONS_PER_TASK: usize = 3;
pub(super) const DEFAULT_ASK_TIMEOUT_SECS: u64 = 180;
const MAX_ASK_TIMEOUT_SECS: u64 = 600;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AskRequestBody {
    #[serde(default)]
    pub target: Option<String>,
    pub question: String,
    #[serde(default = "default_true")]
    pub wait: bool,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AnswerRequestBody {
    #[serde(default)]
    pub question_id: Option<String>,
    pub answer: String,
}

#[derive(Debug, Clone)]
pub(super) struct QuestionAnswerOutcome {
    pub ok: bool,
    pub status: String,
    pub answered_by: String,
    pub answer: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) struct PendingQuestion {
    pub id: String,
    pub desk_id: String,
    pub from_tab_id: String,
    pub from_alias: String,
    pub target_tab_id: String,
    pub target_alias: String,
    pub question: String,
    pub round_number: usize,
    pub wait_timed_out: bool,
    pub started_at: Instant,
    pub waiter: Arc<(Mutex<Option<QuestionAnswerOutcome>>, Condvar)>,
}

pub(super) fn wake_question(q: &PendingQuestion, outcome: QuestionAnswerOutcome) {
    let (lock, cvar) = &*q.waiter;
    let mut slot = lock.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        *slot = Some(outcome);
    }
    cvar.notify_all();
}

fn emit_question_event(emitter: Option<&EventEmitter>, event: &str, payload: serde_json::Value) {
    if let Some(emit) = emitter {
        emit(event, payload);
    }
}

pub(super) fn handle_ask(
    inner: &Mutex<BrokerInner>,
    bearer: &str,
    wake_token: &str,
    mut rq: tiny_http::Request,
) {
    let mut body_str = String::new();
    if rq.as_reader().take(128 * 1024).read_to_string(&mut body_str).is_err() {
        let _ = rq.respond(json_resp(
            400,
            serde_json::json!({ "ok": false, "error": "读取提问请求失败" }),
        ));
        return;
    }
    let req_body: AskRequestBody = match serde_json::from_str(&body_str) {
        Ok(v) => v,
        Err(e) => {
            let _ = rq.respond(json_resp(
                400,
                serde_json::json!({ "ok": false, "error": format!("提问格式无效: {e}") }),
            ));
            return;
        }
    };
    let raw_trimmed = req_body.question.trim();
    if raw_trimmed.is_empty() {
        let _ = rq.respond(json_resp(
            400,
            serde_json::json!({ "ok": false, "error": "提问内容不能为空" }),
        ));
        return;
    }
    if let Err(secret_err) = ensure_no_embedded_secrets(&[("提问内容", raw_trimmed)]) {
        let _ = rq.respond(json_resp(
            400,
            serde_json::json!({ "ok": false, "error": secret_err }),
        ));
        return;
    }
    let clean_q = redact_sensitive_text(&clip_chars(raw_trimmed, MAX_MESSAGE_CHARS));

    let (question_id, waiter, target_alias, raised_payload, emitter, desk_id, next_round, from_tab, from_alias, target_tab) = {
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        let auth_caller = match authenticate_pane_request(&guard, bearer, wake_token, DeskOp::Ask) {
            Ok(c) => c,
            Err((code, msg)) => {
                let _ = rq.respond(json_resp(code, serde_json::json!({ "ok": false, "error": msg })));
                return;
            }
        };
        let caller = auth_caller.pane.clone();
        if guard.state.paused {
            let _ = rq.respond(json_resp(
                409,
                serde_json::json!({ "ok": false, "error": "多栏协作桌当前已暂停" }),
            ));
            return;
        }
        if let Some(cap) = guard.state.budget_usd.filter(|&b| b > 0.0) {
            if guard.current_cost_usd >= cap {
                let _ = rq.respond(json_resp(
                    429,
                    serde_json::json!({
                        "ok": false,
                        "error": format!(
                            "本桌累计 API 花费已达预算护栏（${:.2} / ${:.2}），请将剩余疑问汇总在本轮回复中交给用户",
                            guard.current_cost_usd, cap
                        ),
                    }),
                ));
                return;
            }
        }
        if guard.state.max_rounds < UNLIMITED_MAX_ROUNDS
            && guard.state.round_count >= guard.state.max_rounds
        {
            let _ = rq.respond(json_resp(
                429,
                serde_json::json!({
                    "ok": false,
                    "error": format!("本桌跨栏互动已达上限（{}/{} 次），请先在本轮汇报给用户决定", guard.state.round_count, guard.state.max_rounds),
                }),
            ));
            return;
        }
        if guard.questions.values().any(|q| q.from_tab_id == caller.tab_id) {
            let _ = rq.respond(json_resp(
                409,
                serde_json::json!({ "ok": false, "error": "你已有一条中途提问正在等待答复，请勿重复发送" }),
            ));
            return;
        }
        let asked_so_far = guard.question_counts.get(&caller.tab_id).copied().unwrap_or(0);
        if asked_so_far >= MAX_QUESTIONS_PER_TASK {
            let _ = rq.respond(json_resp(
                429,
                serde_json::json!({
                    "ok": false,
                    "error": format!("当前任务中途提问已达 {} 次上限，请将剩余待确认项汇总在本轮结论中交给指挥栏或用户", MAX_QUESTIONS_PER_TASK),
                }),
            ));
            return;
        }

        // 目标指挥栏解析：显式 --to > 当前派给本栏的在途派活发起方 > 第一位带指挥权的同伴 > 第一位其他同伴
        let target = if let Some(ref explicit_to) = req_body.target.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            match resolve_target(&guard.state, explicit_to) {
                Ok(p) => p.clone(),
                Err(e) => {
                    let _ = rq.respond(json_resp(400, serde_json::json!({ "ok": false, "error": e })));
                    return;
                }
            }
        } else if let Some(commander_tab) = guard
            .deliveries
            .values()
            .find(|d| d.target_tab_id == caller.tab_id)
            .map(|d| d.from_tab_id.clone())
            .and_then(|fid| guard.state.panes.iter().find(|p| p.tab_id == fid && p.tab_id != caller.tab_id).cloned())
        {
            commander_tab
        } else if let Some(cmd_pane) = guard
            .state
            .panes
            .iter()
            .find(|p| p.can_command && p.tab_id != caller.tab_id)
            .cloned()
        {
            cmd_pane
        } else if let Some(any_peer) = guard
            .state
            .panes
            .iter()
            .find(|p| p.tab_id != caller.tab_id)
            .cloned()
        {
            any_peer
        } else {
            let _ = rq.respond(json_resp(
                400,
                serde_json::json!({ "ok": false, "error": "同桌没有可接收提问的同伴栏位" }),
            ));
            return;
        };

        if target.tab_id == caller.tab_id {
            let _ = rq.respond(json_resp(
                400,
                serde_json::json!({ "ok": false, "error": "不能向当前自己的栏位提问" }),
            ));
            return;
        }
        if let Err((code, msg)) = ensure_target_allowed(&auth_caller, &target.tab_id) {
            let _ = rq.respond(json_resp(code, serde_json::json!({ "ok": false, "error": msg })));
            return;
        }
        if let Err(barrier_err) = super::review_barrier::check_and_record_review_send_barrier(
            &guard.state.desk_id,
            &caller,
            &target,
            &clean_q,
            false,
        ) {
            let _ = rq.respond(json_resp(
                403,
                serde_json::json!({ "ok": false, "error": barrier_err }),
            ));
            return;
        }

        let next_round = guard.state.round_count + 1;
        guard.state.round_count = next_round;
        *guard.question_counts.entry(caller.tab_id.clone()).or_insert(0) += 1;
        let max_rounds = guard.state.max_rounds;
        let auto_forward = guard.state.mode == "auto";
        let desk_id = guard.state.desk_id.clone();
        let short_hex = &uuid::Uuid::new_v4().simple().to_string()[..6];
        let question_id = format!("q-{short_hex}");
        let waiter = Arc::new((Mutex::new(None), Condvar::new()));

        let pq = PendingQuestion {
            id: question_id.clone(),
            desk_id: desk_id.clone(),
            from_tab_id: caller.tab_id.clone(),
            from_alias: caller.alias.clone(),
            target_tab_id: target.tab_id.clone(),
            target_alias: target.alias.clone(),
            question: clean_q.clone(),
            round_number: next_round,
            wait_timed_out: !req_body.wait,
            started_at: Instant::now(),
            waiter: waiter.clone(),
        };
        guard.questions.insert(question_id.clone(), pq);

        let payload = serde_json::json!({
            "questionId": question_id,
            "deskId": desk_id,
            "fromTabId": caller.tab_id,
            "fromAlias": caller.alias,
            "targetTabId": target.tab_id,
            "targetAlias": target.alias,
            "question": clean_q,
            "autoForward": auto_forward,
            "roundNumber": next_round,
            "maxRounds": max_rounds,
        });
        (
            question_id,
            waiter,
            target.alias.clone(),
            payload,
            guard.emitter.clone(),
            desk_id,
            next_round,
            caller.tab_id,
            caller.alias,
            target.tab_id,
        )
    };

    emit_question_event(emitter.as_ref(), "desk:question-raised", raised_payload);
    emit_history_entry(
        emitter.as_ref(),
        &question_id,
        &desk_id,
        next_round,
        &from_tab,
        &from_alias,
        &target_tab,
        &target_alias,
        "question",
        &format!("[中途提问 #{question_id}] {clean_q}"),
        "",
        "",
        None,
        None,
        0,
    );

    if !req_body.wait {
        let _ = rq.respond(json_resp(
            200,
            serde_json::json!({
                "ok": true,
                "status": "queued",
                "questionId": question_id,
                "targetAlias": target_alias,
            }),
        ));
        return;
    }

    let timeout = Duration::from_secs(
        req_body
            .timeout_secs
            .unwrap_or(DEFAULT_ASK_TIMEOUT_SECS)
            .clamp(5, MAX_ASK_TIMEOUT_SECS),
    );
    let (lock, cvar) = &*waiter;
    let mut slot = lock.lock().unwrap_or_else(|e| e.into_inner());
    let deadline = Instant::now() + timeout;
    while slot.is_none() {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let (next_slot, res) = cvar
            .wait_timeout(slot, deadline - now)
            .unwrap_or_else(|e| e.into_inner());
        slot = next_slot;
        if res.timed_out() {
            break;
        }
    }

    match slot.take() {
        Some(done) => {
            let code = if done.ok { 200 } else { 409 };
            let _ = rq.respond(json_resp(
                code,
                serde_json::json!({
                    "ok": done.ok,
                    "status": done.status,
                    "questionId": question_id,
                    "answeredBy": done.answered_by,
                    "answer": done.answer,
                    "error": done.error,
                }),
            ));
        }
        None => {
            // 超时保留 PendingQuestion 并置 wait_timed_out=true，稍后指挥栏或用户作答时仍自动投递进发起栏
            {
                let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(q) = g.questions.get_mut(&question_id) {
                    q.wait_timed_out = true;
                }
            }
            let _ = rq.respond(json_resp(
                504,
                serde_json::json!({
                    "ok": false,
                    "status": "timeout",
                    "questionId": question_id,
                    "targetAlias": target_alias,
                    "autoNotifyFallback": true,
                    "error": format!("等待「{target_alias}」即时答复超时；对方或用户稍后作答时会自动送进你的对话"),
                }),
            ));
        }
    }
}

pub(super) fn handle_answer(
    inner: &Mutex<BrokerInner>,
    bearer: &str,
    wake_token: &str,
    mut rq: tiny_http::Request,
) {
    let mut body_str = String::new();
    if rq.as_reader().take(128 * 1024).read_to_string(&mut body_str).is_err() {
        let _ = rq.respond(json_resp(
            400,
            serde_json::json!({ "ok": false, "error": "读取答复请求失败" }),
        ));
        return;
    }
    let req_body: AnswerRequestBody = match serde_json::from_str(&body_str) {
        Ok(v) => v,
        Err(e) => {
            let _ = rq.respond(json_resp(
                400,
                serde_json::json!({ "ok": false, "error": format!("答复格式无效: {e}") }),
            ));
            return;
        }
    };
    let caller = {
        let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        match authenticate_pane_request(&guard, bearer, wake_token, DeskOp::Answer) {
            Ok(c) => c,
            Err((code, msg)) => {
                let _ = rq.respond(json_resp(code, serde_json::json!({ "ok": false, "error": msg })));
                return;
            }
        }
    };

    match answer_question_in_checked(
        inner,
        req_body.question_id.as_deref(),
        &req_body.answer,
        &caller.pane.alias,
        Some(&caller),
    ) {
        Ok((qid, to_alias)) => {
            let _ = rq.respond(json_resp(
                200,
                serde_json::json!({
                    "ok": true,
                    "questionId": qid,
                    "targetAlias": to_alias,
                }),
            ));
        }
        Err((code, e)) => {
            let _ = rq.respond(json_resp(
                code,
                serde_json::json!({ "ok": false, "error": e }),
            ));
        }
    }
}

/// 前端 Tauri 命令 `desk_answer_question`（用户亲自拍板答复）入口。
pub(super) fn answer_question_in(
    inner: &Mutex<BrokerInner>,
    selector: Option<&str>,
    raw_answer: &str,
    answered_by: &str,
    _caller_tab_id: Option<&str>,
) -> Result<(String, String), String> {
    answer_question_in_checked(inner, selector, raw_answer, answered_by, None).map_err(|(_, e)| e)
}

fn answer_question_in_checked(
    inner: &Mutex<BrokerInner>,
    selector: Option<&str>,
    raw_answer: &str,
    answered_by: &str,
    auth_caller: Option<&super::auth::AuthenticatedCaller>,
) -> Result<(String, String), (u16, String)> {
    let trimmed = raw_answer.trim();
    if trimmed.is_empty() {
        return Err((400, "答复内容不能为空".into()));
    }
    ensure_no_embedded_secrets(&[("答复内容", trimmed)]).map_err(|e| (400, e))?;
    let clean_answer = redact_sensitive_text(&clip_chars(trimmed, MAX_MESSAGE_CHARS));
    let caller_tab_id = auth_caller.map(|c| c.pane.tab_id.as_str());

    let (q, emitter) = {
        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.questions.is_empty() {
            return Err((400, "当前没有待回答的同伴提问".into()));
        }
        let sel = selector
            .map(str::trim)
            .map(|s| s.trim_start_matches('#'))
            .filter(|s| !s.is_empty());

        let matched_id = if let Some(s) = sel {
            if g.questions.contains_key(s) {
                Some(s.to_string())
            } else {
                let s_low = s.to_lowercase();
                g.questions
                    .values()
                    .find(|q| {
                        q.id.to_lowercase() == s_low
                            || q.from_alias.to_lowercase() == s_low
                    })
                    .map(|q| q.id.clone())
            }
        } else {
            // 未指定单号时：优先匹配发给当前回答栏的唯一待答提问，否则若全桌仅 1 条待答提问则直接命中
            let for_me: Vec<String> = g
                .questions
                .values()
                .filter(|q| caller_tab_id.is_some_and(|tid| q.target_tab_id == tid))
                .map(|q| q.id.clone())
                .collect();
            if for_me.len() == 1 {
                Some(for_me[0].clone())
            } else if g.questions.len() == 1 {
                g.questions.keys().next().cloned()
            } else {
                return Err((400, "当前有多条待答提问，请指定提问单号（如 q-xxxxxx）或提问方昵称".into()));
            }
        };

        let Some(qid) = matched_id else {
            return Err((
                400,
                format!(
                    "找不到待回答的提问「{}」（可能已由用户或同伴回答）",
                    sel.unwrap_or("")
                ),
            ));
        };
        if let Some(caller) = auth_caller {
            if let Some(q_ref) = g.questions.get(&qid) {
                if q_ref.from_tab_id == caller.pane.tab_id {
                    return Err((403, "不能自己答复自己发起的中途提问".into()));
                }
                if q_ref.target_tab_id != caller.pane.tab_id
                    && !caller.pane.can_command
                    && !g.state.allow_all_command
                {
                    return Err((403, "当前栏位不是该提问的受理指挥栏，无权代答".into()));
                }
                ensure_target_allowed(caller, &q_ref.from_tab_id)?;
                if let Some(target_pane) = g.state.panes.iter().find(|p| p.tab_id == q_ref.from_tab_id) {
                    if let Err(barrier_err) = super::review_barrier::check_and_record_review_send_barrier(
                        &g.state.desk_id,
                        &caller.pane,
                        target_pane,
                        &clean_answer,
                        false,
                    ) {
                        return Err((403, barrier_err));
                    }
                }
            }
        }
        let q = g.questions.remove(&qid).ok_or_else(|| (400, "提问已结案".into()))?;
        (q, g.emitter.clone())
    };

    let elapsed_ms = q.started_at.elapsed().as_millis() as u64;
    emit_question_event(
        emitter.as_ref(),
        "desk:question-resolved",
        serde_json::json!({
            "questionId": q.id,
            "deskId": q.desk_id,
            "answeredBy": answered_by,
        }),
    );
    emit_history_entry(
        emitter.as_ref(),
        &q.id,
        &q.desk_id,
        q.round_number,
        &q.from_tab_id,
        &q.from_alias,
        &q.target_tab_id,
        &q.target_alias,
        "completed",
        &format!("[中途提问 #{}] {}", q.id, q.question),
        &format!("[{} 答复] {}", answered_by, clean_answer),
        "",
        None,
        None,
        elapsed_ms,
    );

    if q.wait_timed_out {
        emit_question_event(
            emitter.as_ref(),
            "desk:question-late-answer",
            serde_json::json!({
                "deskId": q.desk_id,
                "questionId": q.id,
                "toTabId": q.from_tab_id,
                "fromAlias": answered_by,
                "question": q.question,
                "answer": clean_answer,
            }),
        );
    }

    wake_question(
        &q,
        QuestionAnswerOutcome {
            ok: true,
            status: "answered".into(),
            answered_by: answered_by.to_string(),
            answer: clean_answer,
            error: None,
        },
    );
    Ok((q.id, q.from_alias))
}

pub(super) fn stop_all_questions(
    questions: &mut HashMap<String, PendingQuestion>,
    emitter: Option<&EventEmitter>,
    reason: &str,
) -> usize {
    let drained: Vec<PendingQuestion> = questions.drain().map(|(_, v)| v).collect();
    let count = drained.len();
    for q in drained {
        emit_question_event(
            emitter,
            "desk:question-resolved",
            serde_json::json!({
                "questionId": q.id,
                "deskId": q.desk_id,
                "answeredBy": "",
            }),
        );
        wake_question(
            &q,
            QuestionAnswerOutcome {
                ok: false,
                status: "stopped".into(),
                answered_by: String::new(),
                answer: String::new(),
                error: Some(reason.to_string()),
            },
        );
    }
    count
}

pub(super) fn sweep_orphaned_questions(
    questions: &mut HashMap<String, PendingQuestion>,
    same_desk: bool,
    remaining_tabs: &HashSet<String>,
    emitter: Option<&EventEmitter>,
) {
    let orphan_ids: Vec<String> = questions
        .iter()
        .filter_map(|(id, q)| {
            if !same_desk
                || !remaining_tabs.contains(&q.from_tab_id)
                || !remaining_tabs.contains(&q.target_tab_id)
            {
                Some(id.clone())
            } else {
                None
            }
        })
        .collect();
    for id in orphan_ids {
        if let Some(q) = questions.remove(&id) {
            emit_question_event(
                emitter,
                "desk:question-resolved",
                serde_json::json!({
                    "questionId": q.id,
                    "deskId": q.desk_id,
                    "answeredBy": "",
                }),
            );
            wake_question(
                &q,
                QuestionAnswerOutcome {
                    ok: false,
                    status: "error".into(),
                    answered_by: String::new(),
                    answer: String::new(),
                    error: Some("相关栏位已离桌或协作桌已重置".into()),
                },
            );
        }
    }
}
