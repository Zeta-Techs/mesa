//! M4a 长跑托管规格、不可变代次目录、资源键冲突判定与窄表账本。

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::probe::ProbeSpec;

/// 正交维度 1：执行形态（不另建平行任务系统，与 `runs` 账本合一）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionKind {
    InteractiveCli,
    HeadlessAgent,
    HostJob,
}

impl ExecutionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::InteractiveCli => "interactive_cli",
            Self::HeadlessAgent => "headless_agent",
            Self::HostJob => "host_job",
        }
    }
}

/// 正交维度 2：执行目标位置（本机或静态登记 SSH 节点）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExecutionTarget {
    Local,
    SshNode { node_id: String },
}

impl ExecutionTarget {
    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::SshNode { .. } => "ssh_node",
        }
    }

    pub fn node_id(&self) -> Option<&str> {
        match self {
            Self::Local => None,
            Self::SshNode { node_id } => Some(node_id.as_str()),
        }
    }
}

/// 长作业单次执行代次（Attempt）状态机
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptState {
    Launching,
    Running,
    Stopping,
    StopUnconfirmed,
    Succeeded,
    Failed,
    Interrupted,
    NeverStarted,
    IdentityMismatch,
    Unknown,
    Archived,
}

impl AttemptState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Launching => "launching",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::StopUnconfirmed => "stop_unconfirmed",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
            Self::NeverStarted => "never_started",
            Self::IdentityMismatch => "identity_mismatch",
            Self::Unknown => "unknown",
            Self::Archived => "archived",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "launching" => Self::Launching,
            "running" => Self::Running,
            "stopping" => Self::Stopping,
            "stop_unconfirmed" => Self::StopUnconfirmed,
            "succeeded" => Self::Succeeded,
            "failed" => Self::Failed,
            "interrupted" => Self::Interrupted,
            "never_started" => Self::NeverStarted,
            "identity_mismatch" => Self::IdentityMismatch,
            "archived" => Self::Archived,
            _ => Self::Unknown,
        }
    }

    /// 凡占用逻辑资源、或尚未确认归零/身份存疑的状态，一律阻断同资源新启动与软件更新
    pub fn blocks_relaunch_or_update(&self) -> bool {
        matches!(
            self,
            Self::Launching
                | Self::Running
                | Self::Stopping
                | Self::StopUnconfirmed
                | Self::IdentityMismatch
                | Self::Unknown
        )
    }

    /// 退出 Mesa 后仍将由独立监工托住的活跃状态
    pub fn continues_after_quit(&self) -> bool {
        matches!(self, Self::Launching | Self::Running | Self::Stopping)
    }

    /// 是否冻结一切破坏性操作（杀进程、重开、自动清理）
    pub fn freezes_destructive_actions(&self) -> bool {
        matches!(
            self,
            Self::Unknown | Self::IdentityMismatch | Self::StopUnconfirmed
        )
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Failed | Self::Interrupted | Self::NeverStarted | Self::Archived
        )
    }
}

/// 写入不可变 `attempts/<seq>-<uuid>/spec.json` 的执行规格卡（监工只读它，不碰 SQLite）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptSpec {
    pub run_id: String,
    pub attempt_id: String,
    pub seq: u32,
    pub nonce: String,
    pub project_root: String,
    pub label: String,
    pub execution_kind: ExecutionKind,
    pub execution_target: ExecutionTarget,
    pub command: Vec<String>,
    #[serde(default)]
    pub env_overrides: BTreeMap<String, String>,
    pub working_dir: String,
    pub attempt_dir: String,
    pub resource_keys: Vec<String>,
    #[serde(default)]
    pub probe_specs: Vec<ProbeSpec>,
    pub spec_digest: String,
    pub created_at_ms: i64,
    #[serde(default)]
    pub stop_grace_ms: Option<u64>,
    #[serde(default)]
    pub managed_scratch_globs: Vec<String>,
}

/// 前端展示用长作业摘要 DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostJobAttemptDto {
    pub attempt_id: String,
    pub run_id: String,
    pub seq: u32,
    pub nonce: String,
    pub spec_digest: String,
    pub project_root: String,
    pub label: String,
    pub state: AttemptState,
    pub target_kind: String,
    pub target_node_id: Option<String>,
    pub attempt_dir: String,
    pub resource_keys: Vec<String>,
    pub supervisor_pid: Option<u32>,
    pub workload_pid: Option<u32>,
    pub exit_code: Option<i32>,
    pub reason: String,
    pub last_probe_summary: Option<String>,
    pub freezes_destructive: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// 退出弹窗专用的长作业状态汇总（严禁在退出窗放高危停算按钮）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuitHostJobSummaryDto {
    pub continuing_count: usize,
    pub unknown_count: usize,
    pub stop_unconfirmed_count: usize,
    pub launching_count: usize,
    pub summary_line: String,
}

/// 将路径或逻辑资源键规范化，统一跨平台斜杠与 Windows 大小写（走 `paths::path_key`）。
pub(crate) fn canonicalize_resource_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let looks_like_path = trimmed.contains('/')
        || trimmed.contains('\\')
        || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':');
    if looks_like_path {
        let p = Path::new(trimmed);
        let canonical = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let mut key = crate::paths::path_key(&canonical.to_string_lossy());
        if cfg!(windows) || (key.len() >= 2 && key.as_bytes()[1] == b':') {
            key = key.to_ascii_lowercase();
        }
        key
    } else {
        trimmed.to_ascii_lowercase()
    }
}

/// 检查两个资源键是否相同或互为祖先/后代目录（含跨平台斜杠与 Windows 大小写变体）。
pub(crate) fn resource_keys_conflict(a: &str, b: &str) -> bool {
    let ka = canonicalize_resource_key(a);
    let kb = canonicalize_resource_key(b);
    if ka.is_empty() || kb.is_empty() {
        return false;
    }
    if ka == kb {
        return true;
    }
    is_path_prefix(&ka, &kb) || is_path_prefix(&kb, &ka)
}

fn is_path_prefix(parent: &str, child: &str) -> bool {
    let p = parent.trim_end_matches('/');
    let c = child.trim_end_matches('/');
    if p.is_empty() || c.len() <= p.len() {
        return false;
    }
    c.starts_with(p) && c.as_bytes().get(p.len()) == Some(&b'/')
}

/// 锁文件名用 64 位 SHA-256 十六进制 + `.lock`（与 `run-leases/` 的 32 位 MD5 命名与目录彻底双隔离）
pub(crate) fn lock_file_name_for_key(canonical_key: &str) -> String {
    let mut h = Sha256::new();
    h.update(canonical_key.as_bytes());
    let digest = h.finalize();
    let mut hex = String::with_capacity(69);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex.push_str(".lock");
    hex
}

pub(crate) fn normalize_resource_keys(raw_keys: &[String], fallback_dir: &str) -> Vec<String> {
    let mut keys: Vec<String> = raw_keys
        .iter()
        .map(|k| canonicalize_resource_key(k))
        .filter(|k| !k.is_empty())
        .collect();
    if keys.is_empty() {
        let fb = canonicalize_resource_key(fallback_dir);
        if !fb.is_empty() {
            keys.push(fb);
        }
    }
    keys.sort();
    keys.dedup();
    keys
}

pub(crate) fn compute_spec_digest(
    command: &[String],
    working_dir: &str,
    attempt_dir: &str,
    resource_keys: &[String],
    target: &ExecutionTarget,
    env_overrides: &BTreeMap<String, String>,
) -> String {
    let mut h = Sha256::new();
    h.update(b"mesa-hostjob-spec-v1\0");
    h.update(target.kind_str().as_bytes());
    h.update([0]);
    if let Some(n) = target.node_id() {
        h.update(n.as_bytes());
    }
    h.update([0]);
    h.update(working_dir.as_bytes());
    h.update([0]);
    h.update(attempt_dir.as_bytes());
    h.update([0]);
    for arg in command {
        h.update(arg.as_bytes());
        h.update([0]);
    }
    h.update(b"|keys|");
    for k in resource_keys {
        h.update(k.as_bytes());
        h.update([0]);
    }
    h.update(b"|env|");
    for (k, v) in env_overrides {
        h.update(k.as_bytes());
        h.update(b"=");
        h.update(v.as_bytes());
        h.update([0]);
    }
    let out = h.finalize();
    let mut hex = String::with_capacity(64);
    for b in out {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// 独占创建 `attempts/<seq>-<uuid>/`（`create_dir` 原子独占，目录已存在立即失败，绝不复用脏目录）。
pub(crate) fn create_exclusive_attempt_dir(
    attempts_base: &Path,
    seq: u32,
    attempt_id: &str,
) -> Result<PathBuf, String> {
    fs::create_dir_all(attempts_base).map_err(|e| format!("创建 attempts 根目录失败: {e}"))?;
    let safe_id: String = attempt_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if safe_id.is_empty() {
        return Err("attempt_id 非法".into());
    }
    let dir = attempts_base.join(format!("{seq:04}-{safe_id}"));
    fs::create_dir(&dir).map_err(|e| format!("独占创建执行代次目录失败（{}）: {e}", dir.display()))?;
    Ok(dir)
}

/// 执行结束后将代次目录内常规文件去写权限封存（不可变代次，保护证据不被后续误改）。
pub(crate) fn seal_attempt_dir_readonly(attempt_dir: &Path) -> Result<(), String> {
    if !attempt_dir.is_dir() {
        return Ok(());
    }
    let mut stack = vec![attempt_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let path = ent.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                let mut perms = meta.permissions();
                perms.set_readonly(true);
                let _ = fs::set_permissions(&path, perms);
            }
        }
    }
    Ok(())
}

/// 窄表建表（挂在既有 sessions/runs 同一个 SQLite 连接，不建第二套库）
pub(crate) fn ensure_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS run_execution_attempts (
            attempt_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            nonce TEXT NOT NULL,
            spec_digest TEXT NOT NULL,
            project_root TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            execution_kind TEXT NOT NULL DEFAULT 'host_job',
            target_kind TEXT NOT NULL DEFAULT 'local',
            target_node_id TEXT,
            state TEXT NOT NULL,
            attempt_dir TEXT NOT NULL,
            resource_keys_json TEXT NOT NULL DEFAULT '[]',
            supervisor_pid INTEGER,
            workload_pid INTEGER,
            exit_code INTEGER,
            reason TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            closed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_hea_run ON run_execution_attempts(run_id, seq);
        CREATE INDEX IF NOT EXISTS idx_hea_project ON run_execution_attempts(project_root, state);
        CREATE INDEX IF NOT EXISTS idx_hea_state ON run_execution_attempts(state);",
    )
    .map_err(|e| format!("初始化 run_execution_attempts 表失败: {e}"))
}

pub(crate) fn open_db() -> Result<Connection, String> {
    let conn = crate::runs::db()?;
    crate::storage::ensure_db_schema_once(&conn, "host_jobs_v1", ensure_schema)?;
    Ok(conn)
}

/// 在单次 SQLite IMMEDIATE 事务内检查跨 Run/UUID 的逻辑资源冲突，并原子写入 `launching` 意图与对应 `runs` 记录。
pub(crate) fn reserve_attempt_in_db(
    tx: &rusqlite::Transaction<'_>,
    spec: &AttemptSpec,
    hot_patch_from: Option<&str>,
) -> Result<(), String> {
    if next_seq_for_run(tx, &spec.run_id)? != spec.seq {
        return Err("长作业代次已变化，请重新启动".into());
    }
    if let Some(old_id) = hot_patch_from {
        super::artifacts::hot_patch_archive(tx, old_id, spec)?;
    }

    // 检查所有非终态（含 launching / running / stopping / stop_unconfirmed / unknown / identity_mismatch）是否占用冲突资源
    {
        let mut stmt = tx
            .prepare(
                "SELECT attempt_id, label, state, resource_keys_json, run_id FROM run_execution_attempts
                 WHERE state IN ('launching','running','stopping','stop_unconfirmed','identity_mismatch','unknown')",
            )
            .map_err(|e| e.to_string())?;
        let rows: Vec<(String, String, String, String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;

        for (other_id, other_label, other_state, keys_json, other_run_id) in rows {
            if other_run_id == spec.run_id {
                return Err(format!("长作业仍有活跃或待确认代次 {other_id}"));
            }
            let other_keys: Vec<String> = serde_json::from_str(&keys_json).unwrap_or_default();
            for new_k in &spec.resource_keys {
                for old_k in &other_keys {
                    if resource_keys_conflict(new_k, old_k) {
                        return Err(format!(
                            "目标资源「{new_k}」与活跃或待确认作业「{}」（{}，状态 {other_state}）存在路径重叠或互斥冲突，已拒绝启动",
                            if other_label.is_empty() { &other_id } else { &other_label },
                            other_id
                        ));
                    }
                }
            }
        }
    }

    let existing_project = tx.query_row(
        "SELECT project_root FROM runs WHERE id=?1", [&spec.run_id],
        |row| row.get::<_, Option<String>>(0),
    ).optional().map_err(|e| e.to_string())?;
    if existing_project.is_some_and(|root| root.is_none_or(|root| !crate::paths::same_path(&root, &spec.project_root))) {
        return Err("运行编号已被其他项目占用".into());
    }
    let now = Utc::now().to_rfc3339();
    let keys_json = serde_json::to_string(&spec.resource_keys).unwrap_or_else(|_| "[]".into());

    // 写入统一 runs 账本（task_kind = 'host_job'，与普通运行同源但被 reconcile_stale_runs_detail 排除）
    let reserved = tx.execute(
        "INSERT INTO runs
            (id, project_root, task_kind, task_ref, isolation_path, runtime, agent, permission, status, created_at)
         VALUES (?1, ?2, 'host_job', ?3, ?4, 'host_job', 'mesa-hostjob', 'host_job', 'running', ?5)
         ON CONFLICT(id) DO UPDATE SET status='running', isolation_path=excluded.isolation_path,
             exit_code=NULL, close_reason=NULL, closed_at=NULL
         WHERE runs.task_kind='host_job'",
        params![
            spec.run_id,
            spec.project_root,
            spec.label,
            spec.attempt_dir,
            now,
        ],
    )
    .map_err(|e| format!("写入 runs 账本失败: {e}"))?;
    if reserved != 1 {
        return Err("运行编号已被其他任务占用".into());
    }

    tx.execute(
        "INSERT INTO run_execution_attempts
            (attempt_id, run_id, seq, nonce, spec_digest, project_root, label, execution_kind,
             target_kind, target_node_id, state, attempt_dir, resource_keys_json, reason, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'launching', ?11, ?12, '正在启动独立监工', ?13, ?13)",
        params![
            spec.attempt_id,
            spec.run_id,
            spec.seq as i64,
            spec.nonce,
            spec.spec_digest,
            spec.project_root,
            spec.label,
            spec.execution_kind.as_str(),
            spec.execution_target.kind_str(),
            spec.execution_target.node_id(),
            spec.attempt_dir,
            keys_json,
            now,
        ],
    )
    .map_err(|e| format!("写入 run_execution_attempts 失败: {e}"))?;

    Ok(())
}

pub(crate) fn next_seq_for_run(conn: &Connection, run_id: &str) -> Result<u32, String> {
    let max_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM run_execution_attempts WHERE run_id = ?1",
            params![run_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok((max_seq + 1).max(1) as u32)
}

pub(crate) fn update_attempt_state(
    conn: &Connection,
    attempt_id: &str,
    state: AttemptState,
    supervisor_pid: Option<u32>,
    workload_pid: Option<u32>,
    exit_code: Option<i32>,
    reason: &str,
) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let now = Utc::now().to_rfc3339();
    let closed_at = if state.is_terminal() {
        Some(now.clone())
    } else {
        None
    };
    let updated = tx.execute(
        "UPDATE run_execution_attempts
         SET state = ?2,
             supervisor_pid = COALESCE(?3, supervisor_pid),
             workload_pid = COALESCE(?4, workload_pid),
             exit_code = COALESCE(?5, exit_code),
             reason = ?6,
             updated_at = ?7,
             closed_at = COALESCE(?8, closed_at)
         WHERE attempt_id = ?1 AND state NOT IN ('succeeded','failed','interrupted','never_started','archived')",
        params![
            attempt_id,
            state.as_str(),
            supervisor_pid.map(|p| p as i64),
            workload_pid.map(|p| p as i64),
            exit_code,
            reason,
            now,
            closed_at,
        ],
    )
    .map_err(|e| format!("更新长作业状态失败: {e}"))?;

    // 同步主 runs 账本的完结状态（仅在终态时关闭 run）
    if updated != 0 && state.is_terminal() {
        let run_status = match state {
            AttemptState::Succeeded | AttemptState::Archived => "completed",
            _ => "failed",
        };
        tx.execute(
            "UPDATE runs SET status = ?2, exit_code = ?3, close_reason = ?4, closed_at = ?5
             WHERE id = (SELECT run_id FROM run_execution_attempts WHERE attempt_id = ?1)
               AND isolation_path = (SELECT attempt_dir FROM run_execution_attempts WHERE attempt_id = ?1)
               AND task_kind = 'host_job'",
            params![attempt_id, run_status, exit_code, reason, now],
        ).map_err(|e| format!("同步 runs 完结状态失败: {e}"))?;
    }
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn load_attempt_by_id(
    conn: &Connection,
    attempt_id: &str,
) -> Result<Option<HostJobAttemptDto>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT attempt_id, run_id, seq, nonce, spec_digest, project_root, label, state,
                    target_kind, target_node_id, attempt_dir, resource_keys_json,
                    supervisor_pid, workload_pid, exit_code, reason, created_at, updated_at
             FROM run_execution_attempts WHERE attempt_id = ?1",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query_map(params![attempt_id], map_attempt_row)
        .map_err(|e| e.to_string())?;
    match rows.next() {
        Some(Ok(dto)) => Ok(Some(dto)),
        Some(Err(e)) => Err(e.to_string()),
        None => Ok(None),
    }
}

pub(crate) fn list_attempts(
    conn: &Connection,
    project_root: Option<&str>,
) -> Result<Vec<HostJobAttemptDto>, String> {
    query_attempts(conn, project_root, false)
}

pub(crate) fn list_open_attempts(
    conn: &Connection,
    project_root: Option<&str>,
) -> Result<Vec<HostJobAttemptDto>, String> {
    query_attempts(conn, project_root, true)
}

fn query_attempts(
    conn: &Connection,
    project_root: Option<&str>,
    open_only: bool,
) -> Result<Vec<HostJobAttemptDto>, String> {
    let roots = if let Some(root) = project_root.filter(|s| !s.trim().is_empty()) {
        let mut stmt = conn.prepare("SELECT DISTINCT project_root FROM run_execution_attempts")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
        let mut matching = Vec::new();
        for row in rows {
            let stored = row.map_err(|e| e.to_string())?;
            if crate::paths::same_path(&stored, root) {
                matching.push(stored);
            }
        }
        Some(serde_json::to_string(&matching).map_err(|e| e.to_string())?)
    } else {
        None
    };
    let mut stmt = conn.prepare(
        "SELECT attempt_id, run_id, seq, nonce, spec_digest, project_root, label, state,
                target_kind, target_node_id, attempt_dir, resource_keys_json,
                supervisor_pid, workload_pid, exit_code, reason, created_at, updated_at
         FROM run_execution_attempts
         WHERE (?1 IS NULL OR project_root IN (SELECT value FROM json_each(?1)))
           AND (NOT ?2 OR state NOT IN ('succeeded','failed','interrupted','never_started','archived'))
         ORDER BY created_at DESC, seq DESC
         LIMIT CASE WHEN ?2 THEN -1 ELSE 200 END",
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![roots, open_only], map_attempt_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

fn map_attempt_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<HostJobAttemptDto> {
    let state = AttemptState::parse(&r.get::<_, String>(7)?);
    let keys_json: String = r.get(11)?;
    let resource_keys: Vec<String> = serde_json::from_str(&keys_json).unwrap_or_default();
    Ok(HostJobAttemptDto {
        attempt_id: r.get(0)?,
        run_id: r.get(1)?,
        seq: r.get::<_, i64>(2)?.max(0) as u32,
        nonce: r.get(3)?,
        spec_digest: r.get(4)?,
        project_root: r.get(5)?,
        label: r.get(6)?,
        state,
        target_kind: r.get(8)?,
        target_node_id: r.get(9)?,
        attempt_dir: r.get(10)?,
        resource_keys,
        supervisor_pid: r.get::<_, Option<i64>>(12)?.map(|v| v as u32),
        workload_pid: r.get::<_, Option<i64>>(13)?.map(|v| v as u32),
        exit_code: r.get(14)?,
        reason: r.get(15)?,
        last_probe_summary: None,
        freezes_destructive: state.freezes_destructive_actions(),
        created_at: r.get(16)?,
        updated_at: r.get(17)?,
    })
}

pub(crate) fn compute_quit_summary(attempts: &[HostJobAttemptDto]) -> QuitHostJobSummaryDto {
    let mut continuing = 0usize;
    let mut unknown = 0usize;
    let mut stop_unconfirmed = 0usize;
    let mut launching = 0usize;
    for a in attempts {
        if a.target_kind != "local" {
            continue;
        }
        match a.state {
            AttemptState::Launching => {
                launching += 1;
                continuing += 1;
            }
            AttemptState::Running | AttemptState::Stopping => {
                continuing += 1;
            }
            AttemptState::Unknown | AttemptState::IdentityMismatch => {
                unknown += 1;
            }
            AttemptState::StopUnconfirmed => {
                stop_unconfirmed += 1;
            }
            _ => {}
        }
    }
    let mut parts = Vec::new();
    if continuing > 0 {
        parts.push(format!("{continuing} 个后台计算将继续运行"));
    }
    if unknown + stop_unconfirmed > 0 {
        parts.push(format!("{} 个计算状态待确认", unknown + stop_unconfirmed));
    }
    QuitHostJobSummaryDto {
        continuing_count: continuing,
        unknown_count: unknown,
        stop_unconfirmed_count: stop_unconfirmed,
        launching_count: launching,
        summary_line: parts.join("，"),
    }
}
