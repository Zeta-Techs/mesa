//! 用量增量索引与单会话刷新：全量增量重建（`rebuild_locked`）与终端状态栏单会话刷新
//! （`refresh_single_session_in`）共用同一写锁与原子落库事务。

use super::{
    aggregate, agy_launch_models, extract_events, extract_file_events, fill_agy_launch_model,
    kimi_config_toml, kimi_launch_models, kimi_prior_day_models, meta_get, meta_set,
    official_profile_ids, prune_stale_provenance, resolve_kimi_events, session_meta_flags,
    session_provenance, usage_db, SessionContrib, UsageBuildResult, SOURCE_CLI,
};
use rusqlite::{params, Connection};
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// 快照与活会话可共用 session_id：marker 键必须区分来源，
/// 否则来源切换时两边 marker 互顶，每轮都全量重解析
pub(super) fn seen_key(s: &crate::sessions::SessionMetaDto) -> String {
    format!(
        "seen:{}:{}:{}",
        s.agent,
        s.session_id,
        if s.alive { "live" } else { "snap" }
    )
}

/// 从 seen 键反解 (agent, session_id)，供清理已消失会话的行；旧格式/损坏键返回 None
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn parse_seen_key(key: &str) -> Option<(String, String)> {
    let rest = key.strip_prefix("seen:")?;
    let (agent_sid, _kind) = rest.rsplit_once(':')?;
    let (agent, sid) = agent_sid.split_once(':')?;
    Some((agent.to_string(), sid.to_string()))
}

fn load_seen_map(conn: &Connection) -> HashMap<String, String> {
    let Ok(mut stmt) = conn.prepare("SELECT key, value FROM usage_meta WHERE key LIKE 'seen:%'")
    else {
        return HashMap::new();
    };
    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
}

fn replace_session_usage_rows(
    conn: &Connection,
    contrib: SessionContrib,
    seen_k: &str,
    marker: &str,
) -> Result<(), String> {
    let agent = contrib.agent.clone();
    let session_id = contrib.session_id.clone();
    let rows = aggregate(&[contrib]);
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM usage_daily WHERE agent=?1 AND session_id=?2",
        params![agent, session_id],
    )
    .map_err(|e| e.to_string())?;
    for row in rows {
        tx.execute(
            "INSERT INTO usage_daily(day, agent, model, project_path, session_id,
                                    input, output, cache_read, cache_write, cache_write_1h, source, internal, workspace, official)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(day, agent, model, project_path, session_id) DO UPDATE SET
               input=input+excluded.input, output=output+excluded.output,
               cache_read=cache_read+excluded.cache_read, cache_write=cache_write+excluded.cache_write,
               cache_write_1h=cache_write_1h+excluded.cache_write_1h,
               source=excluded.source, internal=excluded.internal, workspace=excluded.workspace,
               official=excluded.official",
            params![
                row.day, row.agent, row.model, row.project_path, row.session_id,
                row.input as i64, row.output as i64, row.cache_read as i64, row.cache_write as i64,
                row.cache_write_1h as i64, row.source, i64::from(row.internal), row.workspace, i64::from(row.official),
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    meta_set(&tx, seen_k, marker);
    tx.commit().map_err(|e| e.to_string())
}

fn session_marker(
    s: &crate::sessions::SessionMetaDto,
    is_agy_desktop: bool,
    meta_profile: Option<&str>,
    launch_model: Option<&str>,
) -> String {
    // 快照补出的会话（alive=false）file_path 指向快照，内容稳定；
    // updated_at 缺失时用 created_at 兜底，保持 marker 恒定可跳过
    let base_marker = if s.alive {
        s.updated_at.clone().unwrap_or_default()
    } else {
        s.updated_at
            .clone()
            .or_else(|| s.created_at.clone())
            .unwrap_or_default()
    };
    if s.agent == "kimi" && !base_marker.is_empty() {
        match launch_model.filter(|m| !m.is_empty()) {
            Some(m) => format!("{base_marker}|{m}"),
            None => base_marker,
        }
    } else if s.agent == "agy" && !base_marker.is_empty() {
        let db_tag = if crate::sessions::agy_split_db_target(&s.file_path).is_some() {
            "|db"
        } else {
            ""
        };
        let desktop_tag = if is_agy_desktop { "|desktop" } else { "" };
        let prof_tag = meta_profile.unwrap_or("");
        let model_tag = launch_model.unwrap_or("");
        format!("{base_marker}{db_tag}{desktop_tag}|{prof_tag}|{model_tag}")
    } else {
        base_marker
    }
}

fn file_stamp(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!("{}:{mtime}", meta.len()))
}

fn live_session_stamp(s: &crate::sessions::SessionMetaDto) -> Option<String> {
    if !s.alive {
        return None;
    }
    if s.agent == "opencode" {
        let (db, _) = s.file_path.split_once('#')?;
        let wal = std::path::PathBuf::from(format!("{db}-wal"));
        return Some(format!(
            "oc:{}|{}",
            file_stamp(Path::new(db)).unwrap_or_default(),
            file_stamp(&wal).unwrap_or_default()
        ));
    }
    if s.agent == "agy" {
        if let Some((db, cid)) = crate::sessions::agy_split_db_target(&s.file_path) {
            return Some(match crate::sessions::agy_resolve_live_transcript(db, cid) {
                Some(p) => format!("agy-tr:{}", file_stamp(&p).unwrap_or_default()),
                None => "agy-empty".into(),
            });
        }
    }
    file_stamp(Path::new(&s.file_path))
}

fn single_session_meta(
    conn: &Connection,
    agent: &str,
    session_id: &str,
) -> (bool, Option<String>, Option<String>) {
    conn.query_row(
        "SELECT COALESCE(internal, 0), profile_id, launch_model FROM session_meta WHERE agent=?1 AND session_id=?2",
        params![agent, session_id],
        |row| {
            let internal = row.get::<_, i64>(0).unwrap_or(0) != 0;
            let profile = row
                .get::<_, Option<String>>(1)
                .ok()
                .flatten()
                .filter(|s| !s.is_empty());
            let model = row
                .get::<_, Option<String>>(2)
                .ok()
                .flatten()
                .filter(|s| !s.is_empty());
            Ok((internal, profile, model))
        },
    )
    .unwrap_or((false, None, None))
}

fn index_one_session(
    conn: &Connection,
    s: &crate::sessions::SessionMetaDto,
    meta_internal: bool,
    meta_official: bool,
    launch_model: Option<&String>,
    kimi_cfg: &str,
    seen_k: &str,
    marker: &str,
) -> Result<(), String> {
    let (source, internal, official) = session_provenance(
        conn,
        &s.agent,
        &s.project_path,
        &s.session_id,
        s.created_at.as_deref(),
        meta_internal,
        meta_official,
    );
    let mut events = extract_events(s);
    if s.agent == "kimi" {
        let prior = kimi_prior_day_models(conn, &s.session_id);
        resolve_kimi_events(&mut events, launch_model, kimi_cfg, &prior);
    } else if s.agent == "agy" {
        fill_agy_launch_model(&mut events, launch_model);
    }
    for event in &mut events {
        event.source.clone_from(&source);
        event.internal = internal;
        event.official = official;
    }
    replace_session_usage_rows(
        conn,
        SessionContrib {
            agent: s.agent.clone(),
            session_id: s.session_id.clone(),
            project_path: s.project_path.clone(),
            workspace: s.workspace.clone().unwrap_or_default(),
            events,
        },
        seen_k,
        marker,
    )
}

/// 仅对单个会话做增量用量刷新（供终端状态栏 `session_usage` 调用，不扫描其余 CLI 会话）。
/// 活会话按底层文件 `(len, mtime_nanos)` 拼接实时指纹，文件未变时直接跳过零磁盘读。
pub(super) fn refresh_single_session_in(
    conn: &Connection,
    s: &crate::sessions::SessionMetaDto,
    official_profiles_override: Option<&HashSet<String>>,
) -> Result<bool, String> {
    let key = seen_key(s);
    let is_agy_desktop =
        s.agent == "agy" && crate::sessions::is_agy_desktop_session_file(&s.file_path);
    let (meta_internal, meta_profile, launch_model) =
        single_session_meta(conn, &s.agent, &s.session_id);
    let base = session_marker(
        s,
        is_agy_desktop,
        meta_profile.as_deref(),
        launch_model.as_deref(),
    );
    let marker = match live_session_stamp(s) {
        Some(stamp) => format!("{base}|live:{stamp}"),
        None => base,
    };
    if !marker.is_empty() && meta_get(conn, &key).as_deref() == Some(marker.as_str()) {
        return Ok(false);
    }
    let meta_official = is_agy_desktop
        || meta_profile.as_deref().is_some_and(|p| match official_profiles_override {
            Some(set) => set.contains(p),
            None => official_profile_ids().contains(p),
        });
    let kimi_cfg = if s.agent == "kimi" {
        kimi_config_toml()
    } else {
        String::new()
    };
    index_one_session(
        conn,
        s,
        meta_internal,
        meta_official,
        launch_model.as_ref(),
        &kimi_cfg,
        &key,
        &marker,
    )?;
    Ok(true)
}

/// 将 Antigravity 桌面客户端（`~/.gemini/antigravity/`）会话增量并入 `usage_daily`（`agent="agy"`, `official=1`）：
/// - 跳过已由 CLI 扫描收进的 `session_id`，防重复记账
/// - 以 `seen:agy:<cid>:desktop` 与文件 `(mtime, size, project, workspace)` 标记做增量跳过
/// - 官方订阅客户端统一记 `official = true`（算进 Token / 活跃度 / 模型与项目分布，不虚增 API 花费）
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn index_agy_desktop_sessions(
    conn: &Connection,
    seen: &mut HashSet<String>,
    cli_agy_cids: &HashSet<String>,
    desktop_sessions: &[crate::sessions::AgyDesktopUsageSession],
) -> Result<usize, String> {
    let existing = load_seen_map(conn);
    index_agy_desktop_sessions_with_seen(conn, seen, cli_agy_cids, desktop_sessions, &existing)
}

fn index_agy_desktop_sessions_with_seen(
    conn: &Connection,
    seen: &mut HashSet<String>,
    cli_agy_cids: &HashSet<String>,
    desktop_sessions: &[crate::sessions::AgyDesktopUsageSession],
    existing_seen: &HashMap<String, String>,
) -> Result<usize, String> {
    let mut indexed = 0usize;
    for d in desktop_sessions {
        if cli_agy_cids.contains(&d.session_id) {
            continue;
        }
        let key = format!("seen:agy:{}:desktop", d.session_id);
        seen.insert(key.clone());
        let marker = format!("{}|desktop", d.marker);
        if existing_seen.get(&key).map(String::as_str) == Some(marker.as_str()) {
            continue;
        }
        let mut events = extract_file_events("agy", &d.file_path, Some(&d.session_id));
        for event in &mut events {
            event.source = SOURCE_CLI.into();
            event.internal = false;
            event.official = true;
        }
        replace_session_usage_rows(
            conn,
            SessionContrib {
                agent: "agy".into(),
                session_id: d.session_id.clone(),
                project_path: d.project_path.clone(),
                workspace: d.workspace.clone().unwrap_or_default(),
                events,
            },
            &key,
            &marker,
        )?;
        indexed += 1;
    }
    Ok(indexed)
}

fn rebuild_impl() -> Result<UsageBuildResult, String> {
    let conn = usage_db()?;
    prune_stale_provenance(&conn);
    let existing_seen = load_seen_map(&conn);
    let meta_flags = session_meta_flags(&conn);
    let kimi_models = kimi_launch_models(&conn);
    let kimi_cfg = kimi_config_toml();
    let agy_models = agy_launch_models(&conn);
    let official_profiles = official_profile_ids();
    let scan = crate::sessions::scan_sessions();
    let mut indexed = 0usize;
    let mut seen: HashSet<String> = HashSet::new();
    let mut cli_agy_cids: HashSet<String> = HashSet::new();
    for s in scan.sessions.iter().chain(&scan.hidden_members) {
        if s.agent == "agy" {
            cli_agy_cids.insert(s.session_id.clone());
        }
        let key = seen_key(s);
        seen.insert(key.clone());
        let is_agy_desktop =
            s.agent == "agy" && crate::sessions::is_agy_desktop_session_file(&s.file_path);
        let (meta_internal, meta_profile) = meta_flags
            .get(&(s.agent.clone(), s.session_id.clone()))
            .cloned()
            .unwrap_or((false, None));
        let launch_model = match s.agent.as_str() {
            "kimi" => kimi_models.get(&s.session_id),
            "agy" => agy_models.get(&s.session_id),
            _ => None,
        };
        let marker = session_marker(
            s,
            is_agy_desktop,
            meta_profile.as_deref(),
            launch_model.map(String::as_str),
        );
        if !marker.is_empty() && existing_seen.get(&key).map(String::as_str) == Some(marker.as_str())
        {
            continue;
        }
        let meta_official =
            meta_profile.is_some_and(|p| official_profiles.contains(&p)) || is_agy_desktop;
        index_one_session(
            &conn,
            s,
            meta_internal,
            meta_official,
            launch_model,
            &kimi_cfg,
            &key,
            &marker,
        )?;
        indexed += 1;
    }
    // Antigravity 桌面客户端（~/.gemini/antigravity/）：常规扫描已直接纳入并标官方订阅，
    // 这里保留增量兜底以覆盖可能未被主循环命中的历史记录（已覆盖的 session_id 自动跳过）。
    indexed += index_agy_desktop_sessions_with_seen(
        &conn,
        &mut seen,
        &cli_agy_cids,
        &crate::sessions::agy_desktop_usage_sessions(),
        &existing_seen,
    )?;
    // 已消失的会话：只撤「已索引」标记，**用量行留作历史账**（2026-10-17 用户拍板）。
    // 会话文件会被 CLI 自己清掉（Claude Code 默认只留 30 天）或被 Mesa 的内部对话保留期清理
    // 删掉；原先这里连行一起删，用量页的 Claude Code 历史永远只剩最近 30 天。
    // 只有用户在 Mesa 里亲手删除对话才连用量一起删（forget_session_usage）。
    // 文件以后若又出现（快照恢复等），上面的循环会先按 agent+session 删行再重抽，不会翻倍。
    let stale: Vec<&String> = existing_seen
        .keys()
        .filter(|k| !seen.contains(*k))
        .collect();
    if !stale.is_empty() {
        if let Ok(tx) = conn.unchecked_transaction() {
            for k in stale {
                let _ = tx.execute("DELETE FROM usage_meta WHERE key=?1", params![k]);
            }
            let _ = tx.commit();
        }
    }
    meta_set(&conn, "initialized", &crate::sessions::now_iso());
    let rows: usize = conn
        .query_row("SELECT COUNT(*) FROM usage_daily", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap_or(0) as usize;
    Ok(UsageBuildResult {
        sessions_indexed: indexed,
        rows,
    })
}

/// 串行化 usage_daily 的写入（全量增量重建与单会话状态栏刷新共用同一把锁），
/// 防止交错执行 DELETE→INSERT 触发 ON CONFLICT 累加翻倍；
/// 毒锁按 sessions.rs 既有口径容忍（持锁 panic 不应永久瘫痪终端状态栏轮询）。
pub(super) fn usage_write_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

pub(super) fn rebuild_locked() -> Result<UsageBuildResult, String> {
    let _guard = usage_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    rebuild_impl()
}
