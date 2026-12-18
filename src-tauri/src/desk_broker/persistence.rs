//! 多栏协作桌在途派活单 `0600` 落盘持久化与重启恢复（`<config_root>/desk-deliveries.json`）。
//!
//! 解决痛点：原先 `PendingDelivery` 仅存进程内存，Mesa 关窗、热重启或异常退出后在途派活单丢失。
//! 遵循产品约定（`product-decisions.md` §一「重启不静默立刻开跑，出合并确认条由人点重派或忽略」）：
//! - 派发/放行/完工/拒绝/暂停时在锁外将内存快照原子写入 `0600` 文件（全字段均已通过密钥硬拒收与脱敏）；
//! - `shutdown()` 应用退出时将未完结派活单转入 `interrupted` 保留落盘（不随退出清空）；
//! - 下次启动加载进 `BrokerInner.interrupted`，前端协作桌顶条亮出合并恢复条，点「重新派发」即重捕 Git 基线、新开 `runs` 账本并走标准 `desk:deliver` 投递与完工机械核验。

use super::support::{resolve_target};
use super::{
    wake_delivery, BrokerInner, DeliveryOutcome, PendingDelivery, UNLIMITED_MAX_ROUNDS,
};
use crate::agent_dispatch::{
    capture_git_baseline, classify_readonly_capability, close_dispatch_run_ledger,
    open_dispatch_run_ledger, ReadonlyCapability,
};
use crate::sessions::redact_sensitive_text;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::Instant;

const DELIVERIES_FILE: &str = "desk-deliveries.json";
static PERSIST_IO_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDeskDeliveryDto {
    pub id: String,
    pub run_id: Option<String>,
    pub desk_id: String,
    pub from_tab_id: String,
    pub from_alias: String,
    pub target_tab_id: String,
    pub target_alias: String,
    pub target_agent: String,
    pub target_cwd: String,
    #[serde(default)]
    pub scope: Vec<String>,
    #[serde(default)]
    pub verify_cmd: Option<String>,
    pub message: String,
    pub approved: bool,
    pub round_number: usize,
    pub max_rounds: usize,
    #[serde(default)]
    pub batch: Option<String>,
    pub saved_at: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedEnvelope {
    #[serde(default)]
    interrupted: Vec<PersistedDeskDeliveryDto>,
    #[serde(default)]
    active: Vec<PersistedDeskDeliveryDto>,
}

pub(super) fn default_deliveries_path() -> Option<PathBuf> {
    crate::storage::config_root().map(|r| r.join(DELIVERIES_FILE))
}

fn dto_from_pending(d: &PendingDelivery, now_iso: &str) -> PersistedDeskDeliveryDto {
    PersistedDeskDeliveryDto {
        id: d.id.clone(),
        run_id: d.run_id.clone(),
        desk_id: d.desk_id.clone(),
        from_tab_id: d.from_tab_id.clone(),
        from_alias: redact_sensitive_text(&d.from_alias),
        target_tab_id: d.target_tab_id.clone(),
        target_alias: redact_sensitive_text(&d.target_alias),
        target_agent: d.target_agent.clone(),
        target_cwd: d.target_cwd.clone(),
        scope: d.scope.clone(),
        verify_cmd: d.verify_cmd.as_ref().map(|v| redact_sensitive_text(v)),
        message: redact_sensitive_text(&d.message),
        approved: d.approved,
        round_number: d.round_number,
        max_rounds: d.max_rounds,
        batch: d.batch.clone(),
        saved_at: now_iso.to_string(),
    }
}

fn snapshot_active(deliveries: &HashMap<String, PendingDelivery>) -> Vec<PersistedDeskDeliveryDto> {
    let now_iso = chrono::Utc::now().to_rfc3339();
    let mut list: Vec<PersistedDeskDeliveryDto> = deliveries
        .values()
        .map(|d| dto_from_pending(d, &now_iso))
        .collect();
    list.sort_by_key(|d| d.round_number);
    list
}

fn write_envelope_at(path: &Path, env: &PersistedEnvelope) {
    let _io = PERSIST_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if env.interrupted.is_empty() && env.active.is_empty() {
        let _ = fs::remove_file(path);
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let Ok(body) = serde_json::to_vec_pretty(env) else {
        return;
    };
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    if fs::write(&tmp, &body).is_err() {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

/// 进程启动时读取上次退出或崩溃留下的派活单，归并入 `interrupted` 待用户拍板，并收尾未关的旧 `runs` 账本。
pub(super) fn load_interrupted_on_boot(path: Option<&Path>) -> Vec<PersistedDeskDeliveryDto> {
    let Some(p) = path else {
        return Vec::new();
    };
    let Ok(raw) = fs::read_to_string(p) else {
        return Vec::new();
    };
    let parsed: PersistedEnvelope = serde_json::from_str(&raw).unwrap_or_default();
    let mut merged = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for mut item in parsed.interrupted.into_iter().chain(parsed.active.into_iter()) {
        if !seen.insert(item.id.clone()) {
            continue;
        }
        if let Some(rid) = item.run_id.take() {
            close_dispatch_run_ledger(
                Some(&rid),
                "stopped",
                None,
                Some("应用上次关闭或重启中断，待用户在协作桌确认是否重派"),
            );
        }
        merged.push(item);
    }
    if merged.len() > 20 {
        merged.drain(0..(merged.len() - 20));
    }
    write_envelope_at(
        p,
        &PersistedEnvelope {
            interrupted: merged.clone(),
            active: Vec::new(),
        },
    );
    merged
}

/// 在不持 `BrokerInner` 锁的情况下把最新 `interrupted + active` 刷盘。
pub(super) fn flush_persisted_deliveries(inner: &Mutex<BrokerInner>) {
    let snap = {
        let g = inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref p) = g.persist_path else {
            return;
        };
        (
            p.clone(),
            g.interrupted.clone(),
            snapshot_active(&g.deliveries),
        )
    };
    write_envelope_at(
        &snap.0,
        &PersistedEnvelope {
            interrupted: snap.1,
            active: snap.2,
        },
    );
}

/// 仅用于 `desk_broker::shutdown()` 应用退出：将未完结派活单保留进 `interrupted` 落盘，再唤醒阻塞等待线程。
pub(super) fn preserve_and_wake_on_shutdown(inner: &Mutex<BrokerInner>) {
    let (persist_path, interrupted_now, drained, round_count, max_rounds) = {
        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
        let now_iso = chrono::Utc::now().to_rfc3339();
        let items: Vec<PendingDelivery> = g.deliveries.drain().map(|(_, v)| v).collect();
        for d in &items {
            if !g.interrupted.iter().any(|x| x.id == d.id) {
                let mut dto = dto_from_pending(d, &now_iso);
                dto.run_id = None;
                g.interrupted.push(dto);
            }
        }
        let emitter = g.emitter.clone();
        let _ = super::questions::stop_all_questions(
            &mut g.questions,
            emitter.as_ref(),
            "Mesa 正在退出",
        );
        g.batch_buffers.clear();
        (
            g.persist_path.clone(),
            g.interrupted.clone(),
            items,
            g.state.round_count,
            g.state.max_rounds,
        )
    };
    for d in &drained {
        close_dispatch_run_ledger(
            d.run_id.as_deref(),
            "stopped",
            None,
            Some("Mesa 退出，跨栏派活单已落盘保留待恢复"),
        );
    }
    if let Some(ref p) = persist_path {
        write_envelope_at(
            p,
            &PersistedEnvelope {
                interrupted: interrupted_now,
                active: Vec::new(),
            },
        );
    }
    for d in drained {
        wake_delivery(
            &d,
            DeliveryOutcome {
                ok: false,
                status: "stopped".into(),
                reply: String::new(),
                changed_files: String::new(),
                verdict: None,
                error: Some("Mesa 正在退出，跨栏派活已保存".into()),
                round_count,
                max_rounds,
            },
        );
    }
}

pub(super) fn list_interrupted_in(inner: &Mutex<BrokerInner>) -> Vec<PersistedDeskDeliveryDto> {
    let g = inner.lock().unwrap_or_else(|e| e.into_inner());
    g.interrupted.clone()
}

pub(super) fn clear_interrupted_in(inner: &Mutex<BrokerInner>, ids: Option<Vec<String>>) {
    {
        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
        match ids {
            Some(list) if !list.is_empty() => {
                let set: std::collections::HashSet<String> = list.into_iter().collect();
                g.interrupted.retain(|x| !set.contains(&x.id));
            }
            _ => g.interrupted.clear(),
        }
    }
    flush_persisted_deliveries(inner);
}

/// 用户点击「重新派发」：按昵称或标签 ID 在当前活跃协作桌上匹配目标栏与指挥栏，重采 Git 基线并建新 `runs` 账本后投出。
pub(super) fn requeue_interrupted_in(
    inner: &Mutex<BrokerInner>,
    interrupted_id: &str,
) -> Result<String, String> {
    let pre = {
        let g = inner.lock().unwrap_or_else(|e| e.into_inner());
        if !g.state.active {
            return Err("请先打开多栏协作桌后再恢复派活单".into());
        }
        if g.state.paused {
            return Err("协作桌当前处于暂停状态，请先恢复后再重派".into());
        }
        let item = g
            .interrupted
            .iter()
            .find(|x| x.id == interrupted_id)
            .cloned()
            .ok_or_else(|| "该中断派活单已处理或不存在".to_string())?;
        let target = resolve_target(&g.state, &item.target_alias)
            .cloned()
            .or_else(|_| {
                g.state
                    .panes
                    .iter()
                    .find(|p| p.tab_id == item.target_tab_id)
                    .cloned()
                    .ok_or_else(|| {
                        format!(
                            "当前协作桌找不到名为「{}」的目标栏，请先补齐该栏或改名后再重派",
                            item.target_alias
                        )
                    })
            })?;
        if target.busy
            || g.deliveries
                .values()
                .any(|d| d.target_tab_id == target.tab_id)
        {
            return Err(format!("目标栏「{}」当前正忙，请等它空闲后再重派", target.alias));
        }
        let from_pane = g
            .state
            .panes
            .iter()
            .find(|p| {
                p.tab_id != target.tab_id
                    && (p.alias.eq_ignore_ascii_case(&item.from_alias)
                        || p.tab_id == item.from_tab_id)
            })
            .or_else(|| {
                g.state
                    .panes
                    .iter()
                    .find(|p| p.can_command && p.tab_id != target.tab_id)
            })
            .or_else(|| g.state.panes.iter().find(|p| p.tab_id != target.tab_id))
            .cloned()
            .ok_or_else(|| "当前协作桌找不到接收完工回信的指挥栏".to_string())?;
        let ro = classify_readonly_capability(
            &target.agent_id,
            &target.permission_tier,
            target.native_mode,
        );
        (item, from_pane, target, ro)
    };

    let (item, from_pane, target, target_readonly) = pre;
    let new_delivery_id = format!("desk-{}", uuid::Uuid::new_v4());
    let git_baseline = capture_git_baseline(&target.cwd);
    let perm = if target_readonly == ReadonlyCapability::Writable {
        "write_tree"
    } else {
        "discuss"
    };
    let run_id = open_dispatch_run_ledger(
        &new_delivery_id,
        &from_pane.alias,
        &target.alias,
        &target.agent_id,
        &target.cwd,
        perm,
    );

    let (emitter, payload) = {
        let mut g = inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.state.max_rounds < UNLIMITED_MAX_ROUNDS
            && g.state.round_count >= g.state.max_rounds
        {
            close_dispatch_run_ledger(run_id.as_deref(), "stopped", None, Some("达轮次上限"));
            return Err("本桌跨栏次数已达上限，请先调高上限后再重派".into());
        }
        g.interrupted.retain(|x| x.id != interrupted_id);
        g.state.round_count += 1;
        g.question_counts.remove(&target.tab_id);
        let round_num = g.state.round_count;
        let max_rounds = g.state.max_rounds;
        let desk_id = g.state.desk_id.clone();

        let pd = PendingDelivery {
            id: new_delivery_id.clone(),
            run_id,
            desk_id: desk_id.clone(),
            from_tab_id: from_pane.tab_id.clone(),
            from_alias: from_pane.alias.clone(),
            target_tab_id: target.tab_id.clone(),
            target_alias: target.alias.clone(),
            target_agent: target.agent_id.clone(),
            target_cwd: target.cwd.clone(),
            target_readonly,
            scope: item.scope.clone(),
            verify_cmd: item.verify_cmd.clone(),
            verify_approved: item.verify_cmd.is_some(),
            git_baseline,
            message: item.message.clone(),
            approved: true,
            wait: false,
            notify_on_finish: true,
            batch: item.batch.clone(),
            round_number: round_num,
            max_rounds,
            started_at: Instant::now(),
            waiter: Arc::new((Mutex::new(None), Condvar::new())),
        };
        g.deliveries.insert(new_delivery_id.clone(), pd);
        let payload = serde_json::json!({
            "deliveryId": new_delivery_id,
            "deskId": desk_id,
            "fromTabId": from_pane.tab_id,
            "fromAlias": from_pane.alias,
            "targetTabId": target.tab_id,
            "targetAlias": target.alias,
            "message": item.message,
            "scope": item.scope,
            "verify": item.verify_cmd,
            "roundNumber": round_num,
            "maxRounds": max_rounds,
            "wait": false,
            "notifyOnFinish": true,
            "batch": item.batch,
        });
        (g.emitter.clone(), payload)
    };

    flush_persisted_deliveries(inner);
    if let Some(ref emit) = emitter {
        emit("desk:deliver", payload);
    }
    Ok(new_delivery_id)
}

/// 按用户显式点击将协作桌决策纪要脱敏后落盘（项目目录写 `.ccode/local/desk-notes/` 免脏 Git；随手聊回落配置目录 `desk-notes/`）。
pub(super) fn save_summary_note_at(
    cwd: Option<&str>,
    raw_markdown: &str,
    config_root_override: Option<&Path>,
) -> Result<String, String> {
    let trimmed = raw_markdown.trim();
    if trimmed.is_empty() {
        return Err("纪要内容不能为空".into());
    }
    let clean_md: String = redact_sensitive_text(trimmed)
        .chars()
        .take(128 * 1024)
        .collect();

    let home = crate::dirs::home_dir();
    let project_dir = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "~")
        .map(crate::sessions::expand_tilde)
        .map(PathBuf::from)
        .filter(|p| {
            p.is_dir()
                && home.as_ref().is_none_or(|h| {
                    !crate::paths::same_path(&p.to_string_lossy(), &h.to_string_lossy())
                })
        });

    let notes_dir = if let Some(proj) = project_dir {
        proj.join(".ccode").join("local").join("desk-notes")
    } else if let Some(cfg) = config_root_override
        .map(Path::to_path_buf)
        .or_else(crate::storage::config_root)
    {
        cfg.join("desk-notes")
    } else {
        return Err("无法确定纪要保存目录".into());
    };

    fs::create_dir_all(&notes_dir).map_err(|e| format!("创建纪要目录失败: {e}"))?;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let short = &uuid::Uuid::new_v4().simple().to_string()[..4];
    let target = notes_dir.join(format!("desk-{stamp}-{short}.md"));
    let tmp = target.with_extension("tmp");
    fs::write(&tmp, format!("{clean_md}\n").as_bytes())
        .map_err(|e| format!("写入协作桌纪要失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存协作桌纪要失败: {e}")
    })?;
    Ok(target.to_string_lossy().into_owned())
}
