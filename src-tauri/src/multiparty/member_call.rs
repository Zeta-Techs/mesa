//! 聊天层多人对话的只读成员执行与上下文摘录构建（第一期）。
//!
//! 机械守则：
//! - 说话必只读：仅走 `ai::ai_inspect_readonly`（直连网关/API 走物理只读 `direct_agent`，
//!   官方订阅仅放行 `INSPECT_AGENTS` 进程级只读 CLI），**绝不回落 `ai_prompt_impl_full`**；
//! - 官方登录的 `agy` 在空临时目录里仍可按绝对路径写项目文件，在名单校验与运行时双重拒收；
//! - 星形拓扑：成员回复绝不解析 `@同事`，绝不触发成员间直聊或自动接力；
//! - M1 无状态摘录：读挂入已有会话仅只读抽取尾部有界摘录（≤ 12K 字符），绝不改写原会话文件；
//! - 全量出站内容经 `sessions::redact_sensitive_text` 脱敏。

use super::{
    MultipartyAskReq, MultipartyAskRes, MultipartyMemberDto, MultipartyMessageDto,
    SpeakingEligibilityDto,
};
use crate::profiles::{AccountType, Gateway, Profile};
use crate::sessions::redact_sensitive_text;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Instant;
use tauri::Emitter;

/// M1 挂入已有会话的尾部摘录上限（字符数）
pub(super) const SOURCE_EXCERPT_CAP: usize = 12_000;
/// M1 当前主对话 + 房间近期讨论的摘录上限（字符数）
pub(super) const ROOM_EXCERPT_CAP: usize = 16_000;

/// 正在运行的多人轮次：turn_id -> 各成员底层 run_id 列表，供 `multiparty_cancel` 中止
static ACTIVE_TURNS: LazyLock<Mutex<HashMap<String, Vec<String>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// 已被用户请求中止的 turn_id（防成员线程刚起完、run_id 晚到造成漏杀）
static CANCELLED_TURNS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

struct EmptyDirGuard(Option<PathBuf>);
impl Drop for EmptyDirGuard {
    fn drop(&mut self) {
        if let Some(ref p) = self.0 {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}

/// 按字符边界截断到末尾 `cap` 字符（优先保留最新内容）
pub(super) fn clip_tail_chars(s: &str, cap: usize) -> String {
    let trimmed = s.trim();
    let total = trimmed.chars().count();
    if total <= cap {
        return trimmed.to_string();
    }
    let skip = total - cap;
    let byte_idx = trimmed
        .char_indices()
        .nth(skip)
        .map(|(idx, _)| idx)
        .unwrap_or(0);
    format!("…（更早内容已省略）\n{}", trimmed[byte_idx..].trim_start())
}

/// 校验单个 Profile 是否允许作为多人对话的「只读说话成员」。
/// 返回 `Ok("direct")`（内置物理只读直连引擎）或 `Ok("readonly")`（进程级只读 CLI），
/// 不支持物理只读的连接（含官方登录 `agy`）返回明确中文原因。
pub(super) fn check_profile_speaking_eligibility_with(
    profile: &Profile,
    model: Option<&str>,
    has_binary: bool,
) -> Result<&'static str, String> {
    if profile.account_type == AccountType::Official {
        if profile.agent == "agy" {
            return Err(
                "官方登录的 Antigravity CLI 暂无法保证物理只读，不可作为说话成员（可使用 API Key / 直连网关，或将其作为主对话统筹）"
                    .into(),
            );
        }
        if crate::consult::INSPECT_AGENTS.contains(&profile.agent.as_str()) {
            if has_binary {
                return Ok("readonly");
            }
            return Err(format!("本机未检测到 {} 可执行程序", profile.agent));
        }
        return Err(format!(
            "官方账号的 {} 暂不支持物理只读模式，不可作为说话成员（可改用直连网关或按量 API 连接）",
            profile.agent
        ));
    }

    // 非官方账号（按量 API / 自配连接）：优先走内置物理只读直连引擎（0 冷启动）
    match crate::direct_llm::target_from_profile(profile, model, None, false) {
        Ok(Some(_)) => Ok("direct"),
        Ok(None) => {
            if crate::consult::INSPECT_AGENTS.contains(&profile.agent.as_str()) {
                if has_binary {
                    Ok("readonly")
                } else {
                    Err(format!("本机未检测到 {} 可执行程序", profile.agent))
                }
            } else {
                Err(format!(
                    "连接「{}」当前无法走直连只读引擎，且 {} CLI 不支持物理只读模式",
                    profile.name, profile.agent
                ))
            }
        }
        Err(e) => Err(e),
    }
}

pub(super) fn check_gateway_speaking_eligibility(
    gw: &Gateway,
    model: Option<&str>,
) -> Result<&'static str, String> {
    crate::direct_llm::target_from_gateway(gw, model, None, false).map(|_| "direct")
}

/// 校验一条成员配置的只读说话资格（供保存名单与发起问答双重把关）
pub(super) fn validate_member_speaking_eligibility(
    member: &MultipartyMemberDto,
    profiles: &[Profile],
    gateways: &[Gateway],
) -> Result<&'static str, String> {
    let model = if member.model.trim().is_empty() {
        None
    } else {
        Some(member.model.trim())
    };
    if let Some(gw_id) = member.profile_id.strip_prefix("gw:") {
        let gw = gateways
            .iter()
            .find(|g| g.id == gw_id)
            .ok_or_else(|| format!("找不到直连网关「{}」", member.name))?;
        return check_gateway_speaking_eligibility(gw, model);
    }
    let prof = profiles
        .iter()
        .find(|p| p.id == member.profile_id)
        .ok_or_else(|| format!("成员「{}」绑定的连接已不存在", member.name))?;
    let has_bin = crate::agents::resolve_binary(&prof.agent).is_some();
    check_profile_speaking_eligibility_with(prof, model, has_bin)
}

/// 列出全部连接与直连网关的只读说话资格（前端选人弹窗直接消费，保证前后端 100% 同口径）
pub(super) fn list_speaking_eligibility(
    profiles: &[Profile],
    gateways: &[Gateway],
) -> Vec<SpeakingEligibilityDto> {
    let mut out = Vec::with_capacity(profiles.len() + gateways.len());
    for prof in profiles {
        let has_bin = crate::agents::resolve_binary(&prof.agent).is_some();
        match check_profile_speaking_eligibility_with(prof, None, has_bin) {
            Ok(mode) => out.push(SpeakingEligibilityDto {
                id: prof.id.clone(),
                kind: "profile".into(),
                agent: prof.agent.clone(),
                name: prof.name.clone(),
                eligible: true,
                reason: None,
                mode: Some(mode.into()),
            }),
            Err(reason) => out.push(SpeakingEligibilityDto {
                id: prof.id.clone(),
                kind: "profile".into(),
                agent: prof.agent.clone(),
                name: prof.name.clone(),
                eligible: false,
                reason: Some(reason),
                mode: None,
            }),
        }
    }
    for gw in gateways {
        let gw_id = format!("gw:{}", gw.id);
        match check_gateway_speaking_eligibility(gw, None) {
            Ok(mode) => out.push(SpeakingEligibilityDto {
                id: gw_id,
                kind: "gateway".into(),
                agent: "direct".into(),
                name: gw.name.clone(),
                eligible: true,
                reason: None,
                mode: Some(mode.into()),
            }),
            Err(reason) => out.push(SpeakingEligibilityDto {
                id: gw_id,
                kind: "gateway".into(),
                agent: "direct".into(),
                name: gw.name.clone(),
                eligible: false,
                reason: Some(reason),
                mode: None,
            }),
        }
    }
    out
}

/// 去重目标成员列表（保序，按 `id` 去重，确保每轮每位成员最多被问 1 次）
pub(super) fn dedupe_target_members<'a>(
    target_ids: &[String],
    roster: &'a [MultipartyMemberDto],
) -> Vec<&'a MultipartyMemberDto> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out: Vec<&'a MultipartyMemberDto> = Vec::new();
    for raw_id in target_ids {
        let id = raw_id.trim();
        if id.is_empty() || !seen.insert(id) {
            continue;
        }
        if let Some(m) = roster.iter().find(|m| m.id == id) {
            out.push(m);
        }
    }
    out
}

/// 从挂入的已有会话只读抽取尾部有界摘录（M1：绝不改写原会话文件，全部脱敏）
pub(super) fn extract_source_session_excerpt(member: &MultipartyMemberDto) -> Option<String> {
    let src = member.source_session.as_ref()?;
    let fp = src.file_path.trim();
    if fp.is_empty() || !Path::new(fp).exists() {
        return None;
    }
    let msgs = crate::sessions::conversation_impl_raw(&src.agent, fp);
    if msgs.is_empty() {
        return None;
    }
    let mut lines: Vec<String> = Vec::new();
    for msg in msgs.iter().rev().take(24).rev() {
        let role_label = if msg.role == "user" { "用户" } else { "助手" };
        let text = msg
            .blocks
            .iter()
            .filter(|b| b.kind == "text")
            .map(|b| b.text.trim())
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if !text.is_empty() {
            lines.push(format!("[{role_label}] {text}"));
        }
    }
    if lines.is_empty() {
        return None;
    }
    let joined = lines.join("\n\n");
    Some(redact_sensitive_text(&clip_tail_chars(
        &joined,
        SOURCE_EXCERPT_CAP,
    )))
}

/// 构建发给单个只读成员的提示词（有界、全量脱敏、明示星形与只读边界）
pub(super) fn build_member_prompt(
    member: &MultipartyMemberDto,
    other_names: &[String],
    source_excerpt: Option<&str>,
    host_recent: Option<&str>,
    prior_room_messages: &[MultipartyMessageDto],
    question: &str,
) -> String {
    let along = if other_names.is_empty() {
        String::new()
    } else {
        format!("同时被用户点名的还有：{}。", other_names.join("、"))
    };
    let angle = member
        .note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|n| format!("\n你的侧重视角：{}", redact_sensitive_text(n)))
        .unwrap_or_default();

    let mut room_chunks: Vec<String> = Vec::new();
    if let Some(host_txt) = host_recent.map(str::trim).filter(|s| !s.is_empty()) {
        room_chunks.push(format!("【当前主对话近期记录】\n{host_txt}"));
    }
    let recent_mp: Vec<String> = prior_room_messages
        .iter()
        .rev()
        .take(12)
        .rev()
        .filter(|m| m.status == "ok" && !m.text.trim().is_empty())
        .map(|m| {
            if m.role == "user_ask" {
                format!("[用户点名] {}", m.text.trim())
            } else {
                let who = m.member_name.as_deref().unwrap_or("成员");
                format!("[{who}] {}", m.text.trim())
            }
        })
        .collect();
    if !recent_mp.is_empty() {
        room_chunks.push(format!("【本对话已有成员发言】\n{}", recent_mp.join("\n\n")));
    }
    let room_block = if room_chunks.is_empty() {
        String::new()
    } else {
        let clipped = clip_tail_chars(&room_chunks.join("\n\n"), ROOM_EXCERPT_CAP);
        format!("\n\n{}\n", redact_sensitive_text(&clipped))
    };

    let source_block = source_excerpt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|ex| {
            format!(
                "\n\n【你原本所在历史会话的近期摘录（只读参考）】\n{}\n",
                redact_sensitive_text(&clip_tail_chars(ex, SOURCE_EXCERPT_CAP))
            )
        })
        .unwrap_or_default();

    let clean_question = redact_sensitive_text(question.trim());
    format!(
        "你是当前多人对话中的只读成员「{}」。{along}{angle}\n\
         规则：\n\
         1. 你处于严格只读模式，只能阅读核对当前项目文件，绝不修改任何文件。\n\
         2. 只回答用户点名问你的问题，第一句先给明确结论；如引用项目文件，请写出准确相对路径。\n\
         3. 成员之间不直接互聊，不要替其他成员代答，也不要向其他成员发指令或尝试自动接力。\
         {source_block}{room_block}\n用户提问：\n{clean_question}",
        redact_sensitive_text(&member.name),
    )
}

/// 取消指定轮次正在运行的全部成员调用
pub(super) fn cancel_turn(turn_id: &str) -> usize {
    let tid = turn_id.trim();
    if tid.is_empty() {
        return 0;
    }
    if let Ok(mut cancelled) = CANCELLED_TURNS.lock() {
        cancelled.insert(tid.to_string());
    }
    let run_ids = ACTIVE_TURNS
        .lock()
        .map(|map| map.get(tid).cloned().unwrap_or_default())
        .unwrap_or_default();
    let mut hit = 0usize;
    for rid in &run_ids {
        if crate::process::cancel_capture(rid).is_ok() {
            hit += 1;
        }
    }
    hit
}

fn is_turn_cancelled(turn_id: &str) -> bool {
    CANCELLED_TURNS
        .lock()
        .map(|set| set.contains(turn_id))
        .unwrap_or(false)
}

fn register_turn_run(turn_id: &str, run_id: &str) {
    if let Ok(mut map) = ACTIVE_TURNS.lock() {
        map.entry(turn_id.to_string())
            .or_default()
            .push(run_id.to_string());
    }
    if is_turn_cancelled(turn_id) {
        let _ = crate::process::cancel_capture(run_id);
    }
}

fn cleanup_turn_state(turn_id: &str) {
    if let Ok(mut map) = ACTIVE_TURNS.lock() {
        map.remove(turn_id);
    }
    if let Ok(mut set) = CANCELLED_TURNS.lock() {
        set.remove(turn_id);
    }
}

/// 并发执行一轮只读 `@` 问答：先发 `multiparty:turn-plan`，再并行跑每位目标成员（最多 1 轮），落库并返回结果。
pub(super) fn run_ask_members(
    app: &tauri::AppHandle,
    req: MultipartyAskReq,
    roster: &[MultipartyMemberDto],
    prior_messages: &[MultipartyMessageDto],
) -> Result<MultipartyAskRes, String> {
    let question = req.question.trim();
    if question.is_empty() {
        return Err("请输入问题".into());
    }
    let targets = dedupe_target_members(&req.target_member_ids, roster);
    if targets.is_empty() {
        return Err("请先 @ 至少一位已拉入的成员".into());
    }

    let profiles = crate::profiles::ProfileStore::new()?.list()?;
    let gateways = crate::gateway_store::load_gateways().unwrap_or_default();
    let mut target_modes: Vec<(&MultipartyMemberDto, &'static str)> =
        Vec::with_capacity(targets.len());
    for m in &targets {
        let mode = validate_member_speaking_eligibility(m, &profiles, &gateways)?;
        target_modes.push((m, mode));
    }

    // 确定工作目录：真实目录可供只读查文件并做路径核对；随手聊无目录时建空临时目录（仅服务已通过只读校验的引擎）
    let mut empty_guard = EmptyDirGuard(None);
    let (work_root, real_cwd): (PathBuf, Option<PathBuf>) = match req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let expanded = PathBuf::from(crate::sessions::expand_tilde(raw));
            if expanded.is_dir() {
                (expanded.clone(), Some(expanded))
            } else {
                let tmp =
                    std::env::temp_dir().join(format!("mesa-mp-empty-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir_all(&tmp)
                    .map_err(|e| format!("创建临时工作目录失败: {e}"))?;
                empty_guard.0 = Some(tmp.clone());
                (tmp, None)
            }
        }
        None => {
            let tmp =
                std::env::temp_dir().join(format!("mesa-mp-empty-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&tmp).map_err(|e| format!("创建临时工作目录失败: {e}"))?;
            empty_guard.0 = Some(tmp.clone());
            (tmp, None)
        }
    };

    let turn_id = req
        .turn_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("mp-{}", uuid::Uuid::new_v4()));
    let created_at = super::now_iso();
    let target_names: Vec<String> = targets.iter().map(|m| m.name.clone()).collect();

    // 守则 4：动手问之前，先向前端发射「本轮计划条」事件，让用户清楚本轮问谁、共几人
    let _ = app.emit(
        "multiparty:turn-plan",
        serde_json::json!({
            "turnId": turn_id,
            "hostAgent": req.host_agent,
            "hostSessionId": req.host_session_id,
            "createdAt": created_at,
            "targets": targets.iter().map(|m| serde_json::json!({
                "id": m.id,
                "name": m.name,
                "agent": m.agent,
                "model": m.model,
            })).collect::<Vec<_>>(),
        }),
    );

    if let Ok(mut map) = ACTIVE_TURNS.lock() {
        map.entry(turn_id.clone()).or_default();
    }

    let replies: Vec<MultipartyMessageDto> = std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(target_modes.len());
        for (member, mode) in &target_modes {
            let other_names: Vec<String> = targets
                .iter()
                .filter(|o| o.id != member.id)
                .map(|o| o.name.clone())
                .collect();
            let member = (*member).clone();
            let mode = *mode;
            let profiles_ref = &profiles;
            let work_root_ref = &work_root;
            let real_cwd_ref = &real_cwd;
            let turn_id_ref = &turn_id;
            let host_agent_ref = &req.host_agent;
            let host_session_ref = &req.host_session_id;
            let host_recent_ref = req.host_recent_transcript.as_deref();
            let prior_ref = prior_messages;
            let question_ref = question;
            let app_ref = app;

            handles.push(scope.spawn(move || {
                let started = Instant::now();
                let msg_id = format!("mpm-{}", uuid::Uuid::new_v4());
                if is_turn_cancelled(turn_id_ref) {
                    return MultipartyMessageDto {
                        id: msg_id,
                        turn_id: turn_id_ref.clone(),
                        role: "member_reply".into(),
                        member_id: Some(member.id),
                        member_name: Some(member.name),
                        member_agent: Some(member.agent),
                        member_model: (!member.model.is_empty()).then_some(member.model),
                        target_names: Vec::new(),
                        text: String::new(),
                        refs: Vec::new(),
                        status: "cancelled".into(),
                        error: Some("已取消本轮提问".into()),
                        how: Some(mode.into()),
                        cost_usd: None,
                        duration_ms: Some(started.elapsed().as_millis() as u64),
                        injected_to_host: false,
                        created_at: super::now_iso(),
                    };
                }

                let source_excerpt = extract_source_session_excerpt(&member);
                let prompt = build_member_prompt(
                    &member,
                    &other_names,
                    source_excerpt.as_deref(),
                    host_recent_ref,
                    prior_ref,
                    question_ref,
                );

                let mut stream_state = crate::project_assistant::StreamState::new(
                    work_root_ref.to_string_lossy().into_owned(),
                );
                let ev_turn = turn_id_ref.clone();
                let ev_host_agent = host_agent_ref.clone();
                let ev_host_sid = host_session_ref.clone();
                let ev_member_id = member.id.clone();
                let mut on_line = move |line: &str| {
                    if let Some(up) = stream_state.handle_line(line) {
                        if up.text.is_some() || up.step.is_some() {
                            let _ = app_ref.emit(
                                "multiparty:member-stream",
                                serde_json::json!({
                                    "turnId": ev_turn,
                                    "hostAgent": ev_host_agent,
                                    "hostSessionId": ev_host_sid,
                                    "memberId": ev_member_id,
                                    "text": up.text,
                                    "step": up.step,
                                }),
                            );
                        }
                    }
                };

                let tid_for_hook = turn_id_ref.clone();
                let hook: Box<dyn Fn(&str)> = Box::new(move |rid: &str| {
                    register_turn_run(&tid_for_hook, rid);
                });
                let model_opt = if member.model.trim().is_empty() {
                    None
                } else {
                    Some(member.model.clone())
                };
                let effort_opt = member
                    .effort
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let mut cost: Option<f64> = None;

                // 机械守则 3：绝不回落 ai_prompt_impl_full，只允许走物理只读 ai_inspect_readonly
                let result = crate::ai::with_run_hook(hook, || {
                    crate::ai::ai_inspect_readonly(
                        profiles_ref.to_vec(),
                        Some(member.profile_id.clone()),
                        model_opt.clone(),
                        work_root_ref,
                        &[],
                        prompt,
                        effort_opt,
                        Some(&mut on_line),
                        Some(&mut cost),
                        &[],
                    )
                });

                let elapsed_ms = started.elapsed().as_millis() as u64;
                match result {
                    Ok(raw) => {
                        let clean = redact_sensitive_text(raw.trim());
                        let refs = if let Some(ref cwd_path) = real_cwd_ref {
                            let probe_member = crate::consult::Member {
                                id: member.id.clone(),
                                name: member.name.clone(),
                                family: None,
                                agent: member.agent.clone(),
                                profile_id: member.profile_id.clone(),
                                model: member.model.clone(),
                                can_read_project: true,
                                sees_images: false,
                                expert: None,
                                expert_brief: None,
                            };
                            crate::consult::check_refs(cwd_path, &clean, &probe_member, &[])
                        } else {
                            Vec::new()
                        };
                        let cancelled = is_turn_cancelled(turn_id_ref);
                        MultipartyMessageDto {
                            id: msg_id,
                            turn_id: turn_id_ref.clone(),
                            role: "member_reply".into(),
                            member_id: Some(member.id),
                            member_name: Some(member.name),
                            member_agent: Some(member.agent),
                            member_model: (!member.model.is_empty()).then_some(member.model),
                            target_names: Vec::new(),
                            text: clean,
                            refs,
                            status: if cancelled { "cancelled" } else { "ok" }.into(),
                            error: if cancelled { Some("已取消本轮提问".into()) } else { None },
                            how: Some(mode.into()),
                            cost_usd: cost,
                            duration_ms: Some(elapsed_ms),
                            injected_to_host: false,
                            created_at: super::now_iso(),
                        }
                    }
                    Err(err) => {
                        let cancelled = is_turn_cancelled(turn_id_ref);
                        MultipartyMessageDto {
                            id: msg_id,
                            turn_id: turn_id_ref.clone(),
                            role: "member_reply".into(),
                            member_id: Some(member.id),
                            member_name: Some(member.name),
                            member_agent: Some(member.agent),
                            member_model: (!member.model.is_empty()).then_some(member.model),
                            target_names: Vec::new(),
                            text: String::new(),
                            refs: Vec::new(),
                            status: if cancelled { "cancelled" } else { "error" }.into(),
                            error: Some(if cancelled {
                                "已取消本轮提问".into()
                            } else {
                                redact_sensitive_text(&err)
                            }),
                            how: Some(mode.into()),
                            cost_usd: cost,
                            duration_ms: Some(elapsed_ms),
                            injected_to_host: false,
                            created_at: super::now_iso(),
                        }
                    }
                }
            }));
        }
        handles
            .into_iter()
            .filter_map(|h| h.join().ok())
            .collect()
    });

    cleanup_turn_state(&turn_id);
    drop(empty_guard);

    let user_message = MultipartyMessageDto {
        id: format!("mpm-{}", uuid::Uuid::new_v4()),
        turn_id: turn_id.clone(),
        role: "user_ask".into(),
        member_id: None,
        member_name: None,
        member_agent: None,
        member_model: None,
        target_names,
        text: redact_sensitive_text(question),
        refs: Vec::new(),
        status: "ok".into(),
        error: None,
        how: None,
        cost_usd: None,
        duration_ms: None,
        injected_to_host: true,
        created_at,
    };

    let _ = app.emit(
        "multiparty:turn-done",
        serde_json::json!({
            "turnId": turn_id,
            "hostAgent": req.host_agent,
            "hostSessionId": req.host_session_id,
        }),
    );

    Ok(MultipartyAskRes {
        turn_id,
        user_message,
        replies,
    })
}
