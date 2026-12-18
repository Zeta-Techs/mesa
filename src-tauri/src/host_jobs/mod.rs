//! M4 长跑托管子系统（`HostJob`）：
//! - 与既有 `runs` 账本合一（`task_kind = "host_job"`），不建平行页面与第二套签字台；
//! - 独立轻量监工（`--mesa-hostjob <attempt_id>`）负责脱离 Mesa 存活、自持防休眠与受控停机；
//! - 独立永久资源锁（`ccode/hostjobs/locks/`）、不可变执行目录（`attempts/<seq>-<uuid>/`）、声明式只读探针（0 子进程）。

pub(crate) mod artifacts;
pub(crate) mod authoring;
pub(crate) mod identity;
pub(crate) mod probe;
#[cfg(test)]
pub(crate) mod remote_agent;
pub(crate) mod remote_ssh;
pub(crate) mod spec;
pub(crate) mod supervisor;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_m4b;
#[cfg(test)]
mod tests_m4c;

use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use identity::{
    current_boot_id, hostjob_control_dir, hostjob_locks_dir, probe_resource_locks_held,
    query_native_process_identity, reconcile_attempt_facts, stop_signal_path, write_json_atomic,
    ExitReceipt, IdentityRecord,
};
use probe::{read_latest_probe_headline, run_probes_bounded, ProbeSnapshot, ProbeSpec};
use spec::{
    compute_quit_summary, compute_spec_digest, create_exclusive_attempt_dir, list_attempts, list_open_attempts,
    load_attempt_by_id, next_seq_for_run, normalize_resource_keys, open_db, reserve_attempt_in_db,
    update_attempt_state, AttemptSpec, AttemptState, ExecutionKind, ExecutionTarget,
    HostJobAttemptDto, QuitHostJobSummaryDto,
};
use supervisor::{prune_unused_shims_from_attempts, spawn_detached_supervisor, write_stop_signal};

pub use supervisor::{parse_cli_arg, run_supervisor};

/// 更新检查与新长作业启动的互斥锁，防止更新放行与新作业拉起产生竞态
fn launch_update_mutex() -> &'static Mutex<bool> {
    static LOCK: OnceLock<Mutex<bool>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(false))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReuseArtifactReq {
    pub source_attempt_id: String,
    pub rel_path: String,
    #[serde(default)]
    pub prefer_cow: bool,
    #[serde(default)]
    pub user_approved_copy_budget_bytes: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateHostJobReq {
    pub project_root: String,
    pub label: String,
    pub command: Vec<String>,
    #[serde(default)]
    pub working_dir: Option<String>,
    #[serde(default)]
    pub attempts_base_dir: Option<String>,
    #[serde(default)]
    pub resource_keys: Vec<String>,
    #[serde(default)]
    pub env_overrides: BTreeMap<String, String>,
    #[serde(default)]
    pub probe_specs: Vec<ProbeSpec>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub target_node_id: Option<String>,
    #[serde(default)]
    pub freeze_scripts: Vec<String>,
    #[serde(default)]
    pub heavy_bins: Vec<String>,
    #[serde(default)]
    pub hot_patch_from_attempt_id: Option<String>,
    #[serde(default)]
    pub reuse_artifacts: Vec<ReuseArtifactReq>,
    #[serde(default)]
    pub managed_scratch_files: Vec<String>,
    #[serde(default)]
    pub candidate_files: BTreeMap<String, String>,
    #[serde(default)]
    pub managed_scratch_globs: Vec<String>,
}

/// 开机启动时执行一次零 Token 对账与闲置旧 shim 清理（绝不自动补跑、绝不误标存活长作业为 failed）。
pub fn reconcile_on_startup() {
    let result = (|| {
        let _guard = lock_launch_update()?;
        let conn = open_db()?;
        let list = reconcile_open_local_attempts(&conn, None)?;
        prune_unused_shims_from_attempts(&list);
        Ok::<_, String>(())
    })();
    if let Err(e) = result {
        crate::logbuf::record("warn", "host_jobs", &format!("启动对账长作业失败: {e}"));
    }
}

pub(crate) fn active_blocking_run_ids(project_root: Option<&str>) -> Result<Vec<String>, String> {
    let _guard = lock_launch_update()?;
    let conn = open_db()?;
    let mut ids: Vec<_> = reconcile_open_local_attempts(&conn, project_root)?
        .into_iter()
        .map(|a| a.run_id)
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

pub(crate) fn quit_summary_sync() -> QuitHostJobSummaryDto {
    let result = (|| {
        let _guard = lock_launch_update()?;
        let conn = open_db()?;
        Ok::<_, String>(compute_quit_summary(&reconcile_open_local_attempts(&conn, None)?))
    })();
    result.unwrap_or_else(|e| QuitHostJobSummaryDto {
        unknown_count: 1,
        summary_line: format!("长作业状态核对失败：{e}"),
        ..Default::default()
    })
}

fn lock_launch_update() -> Result<std::sync::MutexGuard<'static, bool>, String> {
    launch_update_mutex().lock().map_err(|_| "长作业启动锁异常".into())
}

pub(crate) fn update_block_reason_sync() -> Result<Option<String>, String> {
    let _guard = lock_launch_update()?;
    block_reason_locked()
}

fn block_reason_locked() -> Result<Option<String>, String> {
    let conn = open_db()?;
    let blocking = reconcile_open_local_attempts(&conn, None)?;
    if blocking.is_empty() {
        return Ok(None);
    }
    let names: Vec<_> = blocking.iter().take(3)
        .map(|a| if a.label.is_empty() { a.attempt_id.as_str() } else { a.label.as_str() })
        .collect();
    Ok(Some(format!(
        "当前有 {} 个本地长作业处于活跃或待确认状态（{}），请等待结束或人工核对后再更新或卸载 Mesa。",
        blocking.len(), names.join("、")
    )))
}

pub(crate) fn begin_app_change() -> Result<(), String> {
    let mut updating = lock_launch_update()?;
    if *updating {
        return Err("正在更新或卸载 Mesa".into());
    }
    if let Some(reason) = block_reason_locked()? {
        return Err(reason);
    }
    *updating = true;
    Ok(())
}

pub(crate) fn end_app_change() -> Result<(), String> {
    *lock_launch_update()? = false;
    Ok(())
}

fn canonicalize_attempts_base(path: &Path) -> Result<PathBuf, String> {
    match fs::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && fs::symlink_metadata(path).is_err() => {
            let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).ok_or_else(|| e.to_string())?;
            let name = path.file_name().ok_or_else(|| e.to_string())?;
            Ok(canonicalize_attempts_base(parent)?.join(name))
        }
        Err(e) => Err(format!("无法复核代次根目录: {e}")),
    }
}

fn create_attempt_sync(req: CreateHostJobReq) -> Result<HostJobAttemptDto, String> {
    let updating = lock_launch_update()?;
    if *updating {
        return Err("正在更新或卸载 Mesa，暂时无法启动长作业".into());
    }
    if req.target_node_id.as_deref().is_some_and(|id| !id.trim().is_empty()) {
        return Err("SSH 远端托管执行尚未完成真机全链路闭环，当前已开放静态导入、10 秒只读体检与路径诊断".into());
    }

    if req.command.is_empty() || req.command[0].trim().is_empty() {
        return Err("启动命令不能为空".into());
    }
    let project_root = crate::sessions::expand_tilde(req.project_root.trim());
    if project_root.is_empty() || !Path::new(&project_root).is_dir() {
        return Err("项目目录不存在，无法启动长作业".into());
    }
    let working_dir = req
        .working_dir
        .as_deref()
        .map(|s| crate::sessions::expand_tilde(s.trim()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| project_root.clone());
    if !Path::new(&working_dir).is_dir() {
        return Err("工作目录不存在".into());
    }

    let target = ExecutionTarget::Local;

    let run_id = req.run_id.unwrap_or_else(|| format!("hj-{}", uuid::Uuid::new_v4().simple()));
    if run_id.is_empty() || !run_id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')) {
        return Err("长作业 run_id 仅允许 ASCII 字母、数字、下划线和短横线".into());
    }
    let config_root = crate::storage::config_root().ok_or("无法确定平台配置目录")?;
    let attempts_base = if let Some(base) = &req.attempts_base_dir {
        let requested = PathBuf::from(crate::sessions::expand_tilde(base.trim()));
        if !requested.is_absolute() || requested.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
            return Err("代次根目录必须为不含父级段的绝对路径".into());
        }
        let requested = canonicalize_attempts_base(&requested)?;
        let project = fs::canonicalize(&project_root).map_err(|e| e.to_string())?;
        let config = canonicalize_attempts_base(&config_root)?;
        let inside = |root: &Path| {
            crate::paths::path_within_path(&requested, root)
                && (cfg!(windows) || requested.starts_with(root))
                || root == Path::new("/") && requested.starts_with(root)
        };
        if !inside(&project) && !inside(&config) {
            return Err("代次根目录必须位于项目目录或 Mesa 配置目录内".into());
        }
        requested
    } else {
        config_root.join("hostjobs").join("attempts").join(&run_id)
    };

    let mut conn = artifacts::open_artifacts_db()?;
    let open_attempts = reconcile_open_local_attempts(&conn, None)?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| format!("开启长作业代次事务失败: {e}"))?;
    let seq = next_seq_for_run(&tx, &run_id)?;
    let attempt_id = format!("att-{}", uuid::Uuid::new_v4().simple());
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let attempt_dir = create_exclusive_attempt_dir(&attempts_base, seq, &attempt_id)?;

    let prepared = (|| {
        let mut command = req.command;
        let mut env_overrides = req.env_overrides;
        // 冻结运行期脚本副本（边算边写不污染在跑脚本）
        if !req.freeze_scripts.is_empty() {
            let manifest = authoring::freeze_scripts_for_attempt(
                Path::new(&working_dir),
                &attempt_dir,
                &attempt_id,
                &req.freeze_scripts,
            )?;
            let frozen_dir = attempt_dir.join("frozen-scripts");
            env_overrides.insert("MESA_FROZEN_SCRIPTS_DIR".into(), frozen_dir.to_string_lossy().into_owned());
            for arg in &mut command {
                let spelling = arg.replace('\\', "/");
                let rel = spelling.trim_start_matches("./");
                if !arg.starts_with('-') {
                    if let Some(path) = manifest.files.keys().find(|p| {
                        crate::paths::same_path(p.trim_start_matches("./"), rel)
                    }) {
                        *arg = crate::paths::strip_verbatim(frozen_dir.join(path)).to_string_lossy().into_owned();
                    }
                }
            }
        }

        // 二档代理安全写入候选配置（经 path_within 与活跃计算目录互斥核验）
        if !req.candidate_files.is_empty() {
            let protected: Vec<String> = open_attempts.iter()
                .flat_map(|a| std::iter::once(&a.attempt_dir).chain(&a.resource_keys))
                .cloned()
                .collect();
            for (rel, body) in &req.candidate_files {
                authoring::proxy_write_candidate_file(&attempt_dir, rel, body.as_bytes(), &protected)?;
            }
        }

        // 若声明 heavy_bins，生成防误操作 PATH 提醒桩（明确非硬隔离，仅作提醒）
        if !req.heavy_bins.is_empty() {
            let stubs = authoring::generate_advisory_heavy_bin_stubs(
                &attempt_dir.join("advisory-stubs"),
                &req.heavy_bins,
            )?;
            let inherited = crate::process::child_path().or_else(|| std::env::var_os("PATH"));
            let configured = env_overrides.remove("PATH").map(std::ffi::OsString::from).or(inherited);
            let paths = configured.as_deref().map(std::env::split_paths).into_iter().flatten();
            let path = std::env::join_paths(std::iter::once(PathBuf::from(stubs.stub_dir)).chain(paths))
                .map_err(|e| format!("构造重型命令提醒桩 PATH 失败: {e}"))?;
            env_overrides.insert("PATH".into(), path.into_string().map_err(|_| "PATH 包含无效字符")?);
        }

        // 跨代次大产物复用（严格校 CheckpointReceipt + 原生 clonefile / ArtifactRef 关联表）
        for reuse in &req.reuse_artifacts {
            let src_att = load_attempt_by_id(&tx, &reuse.source_attempt_id)?
                .ok_or_else(|| format!("复用来源代次不存在：{}", reuse.source_attempt_id))?;
            artifacts::reuse_artifact_across_attempts(
                &tx,
                &src_att.attempt_id,
                Path::new(&src_att.attempt_dir),
                &attempt_id,
                &attempt_dir,
                &reuse.rel_path,
                reuse.prefer_cow,
                reuse.user_approved_copy_budget_bytes,
            )?;
        }

        let attempt_dir_str = attempt_dir.to_string_lossy().into_owned();
        let resource_keys = normalize_resource_keys(&req.resource_keys, &working_dir);
        let spec_digest = compute_spec_digest(
            &command,
            &working_dir,
            &attempt_dir_str,
            &resource_keys,
            &target,
            &env_overrides,
        );
        let now_ms = chrono::Utc::now().timestamp_millis();
        let spec = AttemptSpec {
            run_id: run_id.clone(),
            attempt_id: attempt_id.clone(),
            seq,
            nonce: nonce.clone(),
            project_root: project_root.clone(),
            label: if req.label.trim().is_empty() {
                "长跑计算作业".into()
            } else {
                req.label.trim().to_string()
            },
            execution_kind: ExecutionKind::HostJob,
            execution_target: target.clone(),
            command,
            env_overrides,
            working_dir,
            attempt_dir: attempt_dir_str.clone(),
            resource_keys: resource_keys.clone(),
            probe_specs: req.probe_specs,
            spec_digest: spec_digest.clone(),
            created_at_ms: now_ms,
            stop_grace_ms: None,
            managed_scratch_globs: req.managed_scratch_files.into_iter()
                .chain(req.managed_scratch_globs).collect(),
        };
        write_json_atomic(&attempt_dir.join("spec.json"), &spec)?;
        reserve_attempt_in_db(&tx, &spec, req.hot_patch_from_attempt_id.as_deref())?;
        tx.commit().map_err(|e| format!("提交长作业代次事务失败: {e}"))
    })();
    if let Err(e) = prepared {
        artifacts::discard_unreserved_attempt(&attempt_dir);
        return Err(e);
    }

    {
        match spawn_detached_supervisor(&attempt_id, &attempt_dir) {
            Ok(sup_pid) => {
                let _ = update_attempt_state(
                    &conn,
                    &attempt_id,
                    AttemptState::Launching,
                    Some(sup_pid),
                    None,
                    None,
                    "已拉起独立监工，等待持锁写入身份凭证",
                );
            }
            Err(e) => {
                let _ = update_attempt_state(
                    &conn,
                    &attempt_id,
                    AttemptState::NeverStarted,
                    None,
                    None,
                    None,
                    &e,
                );
                return Err(e);
            }
        }
    }

    let mut dto = load_attempt_by_id(&conn, &attempt_id)?
        .ok_or("刚创建的长作业记录读取失败")?;
    dto.last_probe_summary = read_latest_probe_headline(&attempt_dir);
    Ok(dto)
}

fn reconcile_one_in_db(
    conn: &rusqlite::Connection,
    attempt: &HostJobAttemptDto,
) -> Result<HostJobAttemptDto, String> {
    if attempt.target_kind == "ssh_node" && attempt.state == AttemptState::Launching
        && attempt.supervisor_pid.is_none() && attempt.workload_pid.is_none()
    {
        update_attempt_state(conn, &attempt.attempt_id, AttemptState::NeverStarted,
            None, None, None, "旧版 SSH 托管占位记录未启动远端负载")?;
        return load_attempt_by_id(conn, &attempt.attempt_id)?.ok_or("读取长作业状态失败".into());
    }
    if attempt.target_kind != "local" || attempt.state.is_terminal() {
        let mut out = attempt.clone();
        out.last_probe_summary = read_latest_probe_headline(Path::new(&attempt.attempt_dir));
        return Ok(out);
    }

    let attempt_dir = Path::new(&attempt.attempt_dir);
    let locks_dir = hostjob_locks_dir()?;
    let control_dir = hostjob_control_dir()?;
    let lock_state = probe_resource_locks_held(&locks_dir, &attempt.resource_keys);

    let identity: Option<IdentityRecord> = fs::read_to_string(attempt_dir.join("identity.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let exit_receipt: Option<ExitReceipt> = fs::read_to_string(attempt_dir.join("exit.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let stop_exists = stop_signal_path(&control_dir, &attempt.attempt_id, &attempt.nonce).exists();

    let live_sup = identity
        .as_ref()
        .and_then(|i| query_native_process_identity(i.supervisor_pid));
    let live_work = identity
        .as_ref()
        .and_then(|i| i.workload_pid)
        .and_then(query_native_process_identity);

    let created_ms = chrono::DateTime::parse_from_rfc3339(&attempt.created_at)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0);
    let now_ms = chrono::Utc::now().timestamp_millis();
    let boot = current_boot_id();

    let dec = reconcile_attempt_facts(
        attempt,
        created_ms,
        &lock_state,
        identity.as_ref(),
        exit_receipt.as_ref(),
        stop_exists,
        live_sup.as_ref(),
        live_work.as_ref(),
        &boot,
        now_ms,
    );

    if dec.new_state != attempt.state
        || dec.reason != attempt.reason
        || dec.supervisor_pid != attempt.supervisor_pid
        || dec.workload_pid != attempt.workload_pid
        || dec.exit_code != attempt.exit_code
    {
        update_attempt_state(
            conn,
            &attempt.attempt_id,
            dec.new_state,
            dec.supervisor_pid,
            dec.workload_pid,
            dec.exit_code,
            &dec.reason,
        )?;
    }

    let mut refreshed = load_attempt_by_id(conn, &attempt.attempt_id)?.unwrap_or_else(|| attempt.clone());
    refreshed.last_probe_summary = read_latest_probe_headline(attempt_dir);
    Ok(refreshed)
}

fn reconcile_open_local_attempts(
    conn: &rusqlite::Connection,
    project_root: Option<&str>,
) -> Result<Vec<HostJobAttemptDto>, String> {
    let mut open = Vec::new();
    for attempt in list_open_attempts(conn, project_root)? {
        let attempt = reconcile_one_in_db(conn, &attempt)?;
        if attempt.state.blocks_relaunch_or_update() {
            open.push(attempt);
        }
    }
    Ok(open)
}

fn reconcile_attempts_sync(attempt_id: Option<&str>) -> Result<Vec<HostJobAttemptDto>, String> {
    let _guard = lock_launch_update()?;
    let conn = open_db()?;
    let items = if let Some(id) = attempt_id.filter(|s| !s.trim().is_empty()) {
        match load_attempt_by_id(&conn, id)? {
            Some(item) => vec![item],
            None => return Err("找不到指定长作业记录".into()),
        }
    } else {
        return reconcile_open_local_attempts(&conn, None);
    };
    let mut out = Vec::with_capacity(items.len());
    for item in &items {
        out.push(reconcile_one_in_db(&conn, item)?);
    }
    Ok(out)
}

fn list_attempts_sync(project_root: Option<&str>) -> Result<Vec<HostJobAttemptDto>, String> {
    let _guard = lock_launch_update()?;
    let conn = open_db()?;
    let mut out = reconcile_open_local_attempts(&conn, project_root)?;
    for mut item in list_attempts(&conn, project_root)? {
        if item.state.is_terminal() {
            item.last_probe_summary = read_latest_probe_headline(Path::new(&item.attempt_dir));
            out.push(item);
        }
    }
    Ok(out)
}

fn stop_attempt_sync(attempt_id: &str) -> Result<HostJobAttemptDto, String> {
    let _guard = lock_launch_update()?;
    let conn = open_db()?;
    let current = load_attempt_by_id(&conn, attempt_id)?.ok_or("长作业不存在")?;
    let reconciled = reconcile_one_in_db(&conn, &current)?;
    if reconciled.state.freezes_destructive_actions() {
        return Err(format!(
            "当前作业状态为 {}，已冻结停止与清理操作，请先人工确认进程后点击「我已手动处理，重新核对」",
            reconciled.state.as_str()
        ));
    }
    if reconciled.state.is_terminal() {
        return Ok(reconciled);
    }
    // 唯一受控停止路径：原子写入 stop-<attempt_id>-<nonce> 文件信号，GUI 永不按 PID 强杀
    write_stop_signal(&reconciled.attempt_id, &reconciled.nonce)?;
    update_attempt_state(
        &conn,
        &reconciled.attempt_id,
        AttemptState::Stopping,
        reconciled.supervisor_pid,
        reconciled.workload_pid,
        None,
        "已写入受控停止信号，等待独立监工回收进程树并确认归零",
    )?;
    load_attempt_by_id(&conn, &reconciled.attempt_id)?.ok_or("读取长作业状态失败".into())
}

/// 人工处理异常/未知状态后的显式「我已手动处理，重新核对」：仅在资源锁已释放且原负载确已消失时解除冻结。
fn ack_manual_recheck_sync(attempt_id: &str) -> Result<HostJobAttemptDto, String> {
    let _guard = lock_launch_update()?;
    let conn = open_db()?;
    let current = load_attempt_by_id(&conn, attempt_id)?.ok_or("长作业不存在")?;
    if !current.state.freezes_destructive_actions() {
        return Err("只有状态待确认的长作业可以人工解除冻结".into());
    }
    let locks_dir = hostjob_locks_dir()?;
    let lock_state = probe_resource_locks_held(&locks_dir, &current.resource_keys);
    if !matches!(lock_state, identity::LockProbeState::AllFree) {
        return Err("重新核对未通过：目标资源锁仍被占用，请确认对应计算进程已完全退出后再试".into());
    }
    let attempt_dir = Path::new(&current.attempt_dir);
    let exit = fs::read(attempt_dir.join("exit.json"));
    match exit {
        Ok(bytes) => {
            let receipt: ExitReceipt = serde_json::from_slice(&bytes).map_err(|e| format!("无法读取退出回执：{e}"))?;
            if receipt.attempt_id != current.attempt_id || receipt.nonce != current.nonce
                || receipt.spec_digest != current.spec_digest
            {
                return Err("退出回执与当前长作业代次不符".into());
            }
            ensure_descendants_gone(&receipt, query_native_process_identity)?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && current.state != AttemptState::StopUnconfirmed => {}
        Err(e) => return Err(format!("无法核对退出回执：{e}")),
    }
    if let Ok(raw) = fs::read_to_string(attempt_dir.join("identity.json")) {
        if let Ok(id) = serde_json::from_str::<IdentityRecord>(&raw) {
            if let (Some(wpid), Some(wstart)) = (id.workload_pid, id.workload_start.as_ref()) {
                if let Some(live) = query_native_process_identity(wpid) {
                    if live.matches_expected(
                        wpid,
                        wstart,
                        id.workload_exe.as_deref().unwrap_or(""),
                        &id.boot_id,
                    ) {
                        return Err(format!(
                            "重新核对未通过：原负载进程 PID {wpid} 仍在运行，禁止解除冻结"
                        ));
                    }
                }
            }
        }
    }
    update_attempt_state(
        &conn,
        attempt_id,
        AttemptState::Interrupted,
        current.supervisor_pid,
        current.workload_pid,
        current.exit_code,
        "人工确认并重新核对通过：资源锁已释放且原负载已不存在",
    )?;
    load_attempt_by_id(&conn, attempt_id)?.ok_or("读取长作业状态失败".into())
}

fn ensure_descendants_gone(
    receipt: &ExitReceipt,
    query: impl Fn(u32) -> Option<identity::NativeProcessIdentity>,
) -> Result<(), String> {
    for descendant in &receipt.remaining_descendants {
        if let Some(pid) = descendant.live_pid(&query) {
            return Err(format!("重新核对未通过：退出回执中的进程 PID {pid} 仍存活，禁止解除冻结"));
        }
    }
    Ok(())
}

fn probe_attempt_sync(attempt_id: &str) -> Result<ProbeSnapshot, String> {
    let _guard = lock_launch_update()?;
    let conn = open_db()?;
    let attempt = load_attempt_by_id(&conn, attempt_id)?.ok_or("长作业不存在")?;
    let attempt_dir = Path::new(&attempt.attempt_dir);
    let specs = fs::read_to_string(attempt_dir.join("spec.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<AttemptSpec>(&s).ok())
        .map(|s| s.probe_specs)
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| {
            vec![
                ProbeSpec::ProcStats,
                ProbeSpec::FileTail {
                    path: "workload.log".into(),
                    pattern: None,
                    max_bytes: Some(8 * 1024),
                },
                ProbeSpec::DiskFree {
                    path: ".".into(),
                },
            ]
        });
    let mut pids = Vec::new();
    if let Some(w) = attempt.workload_pid {
        pids.push(w);
    }
    if let Ok(raw) = fs::read_to_string(attempt_dir.join("identity.json")) {
        if let Ok(id) = serde_json::from_str::<IdentityRecord>(&raw) {
            for d in id.descendant_pids {
                if !pids.contains(&d) {
                    pids.push(d);
                }
            }
        }
    }
    Ok(run_probes_bounded(attempt_dir, &specs, &pids))
}

#[tauri::command]
pub async fn host_job_create_attempt(req: CreateHostJobReq) -> Result<HostJobAttemptDto, String> {
    tauri::async_runtime::spawn_blocking(move || create_attempt_sync(req))
        .await
        .map_err(|e| format!("创建长作业失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_list(project_root: Option<String>) -> Result<Vec<HostJobAttemptDto>, String> {
    tauri::async_runtime::spawn_blocking(move || list_attempts_sync(project_root.as_deref()))
        .await
        .map_err(|e| format!("查询长作业失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_reconcile(
    attempt_id: Option<String>,
) -> Result<Vec<HostJobAttemptDto>, String> {
    tauri::async_runtime::spawn_blocking(move || reconcile_attempts_sync(attempt_id.as_deref()))
        .await
        .map_err(|e| format!("对账长作业失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_stop(attempt_id: String) -> Result<HostJobAttemptDto, String> {
    tauri::async_runtime::spawn_blocking(move || stop_attempt_sync(&attempt_id))
        .await
        .map_err(|e| format!("停止长作业失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_probe(attempt_id: String) -> Result<ProbeSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || probe_attempt_sync(&attempt_id))
        .await
        .map_err(|e| format!("探针采样失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_ack_manual_recheck(attempt_id: String) -> Result<HostJobAttemptDto, String> {
    tauri::async_runtime::spawn_blocking(move || ack_manual_recheck_sync(&attempt_id))
        .await
        .map_err(|e| format!("重新核对失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_quit_summary() -> Result<QuitHostJobSummaryDto, String> {
    tauri::async_runtime::spawn_blocking(quit_summary_sync)
        .await
        .map_err(|e| format!("查询退出长作业摘要失败: {e}"))
}

#[tauri::command]
pub async fn host_job_update_block_reason() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(update_block_reason_sync)
        .await
        .map_err(|e| format!("检查更新阻断状态失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_finish_update() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(end_app_change).await.map_err(|e| e.to_string())?
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriterIsolationReq {
    pub project_root: String,
    pub agent_id: String,
    pub has_verified_os_sandbox: bool,
    pub sandbox_excludes_active_dirs: bool,
    pub shell_enabled: bool,
    #[serde(default)]
    pub human_override: bool,
    #[serde(default)]
    pub verify_cmd: Option<String>,
    #[serde(default)]
    pub human_approved_verify: bool,
}

#[tauri::command]
pub async fn host_job_check_writer_isolation(
    req: WriterIsolationReq,
) -> Result<authoring::WriterIsolationAssessment, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let list = list_attempts_sync(Some(&req.project_root))?;
        Ok(authoring::assess_writer_isolation(
            &req.agent_id,
            req.has_verified_os_sandbox,
            req.sandbox_excludes_active_dirs,
            req.shell_enabled,
            req.human_override,
            req.verify_cmd.as_deref(),
            req.human_approved_verify,
            &list,
        ))
    })
    .await
    .map_err(|e| format!("检查边算边写隔离失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_plan_cleanup(attempt_id: String) -> Result<artifacts::CleanupPlan, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_launch_update()?;
        let conn = artifacts::open_artifacts_db()?;
        reconcile_open_local_attempts(&conn, None)?;
        let att = load_attempt_by_id(&conn, &attempt_id)?.ok_or("找不到指定长作业代次")?;
        if att.state.blocks_relaunch_or_update() {
            return Err("该长作业仍在运行或状态待确认，冻结暂存清理".into());
        }
        let dir = Path::new(&att.attempt_dir);
        match fs::read(dir.join("spec.json")) {
            Ok(bytes) => {
                let spec: AttemptSpec = serde_json::from_slice(&bytes).map_err(|e| format!("读取长作业规格失败：{e}"))?;
                if spec.attempt_id != att.attempt_id || spec.nonce != att.nonce || spec.spec_digest != att.spec_digest {
                    return Err("暂存登记的长作业规格不匹配".into());
                }
                artifacts::register_declared_scratch(&conn, &att.attempt_id, dir, &spec.managed_scratch_globs)?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("读取长作业规格失败：{e}")),
        }
        artifacts::build_cleanup_plan(&conn, &att.attempt_id, dir)
    })
    .await
    .map_err(|e| format!("生成清理计划失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_execute_cleanup(
    plan: artifacts::CleanupPlan,
    confirmed_digest: String,
) -> Result<(artifacts::CleanupReceipt, artifacts::RetainedManifest), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_launch_update()?;
        let conn = artifacts::open_artifacts_db()?;
        let att = load_attempt_by_id(&conn, &plan.attempt_id)?.ok_or("找不到指定长作业代次")?;
        if att.state.blocks_relaunch_or_update() {
            return Err("该长作业仍在运行或状态待确认，禁止执行清理".into());
        }
        artifacts::execute_cleanup_plan(&conn, &att.attempt_dir, &plan, &confirmed_digest)
    })
    .await
    .map_err(|e| format!("执行精确清理失败: {e}"))?
}

#[tauri::command]
pub async fn ssh_node_import_preview(
    config_path: Option<String>,
) -> Result<remote_ssh::SshImportPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        remote_ssh::preview_default_ssh_config(config_path.as_deref())
    })
    .await
    .map_err(|e| format!("静态解析 SSH 配置失败: {e}"))?
}

#[tauri::command]
pub async fn ssh_node_save(
    node: remote_ssh::SshNodeConfig,
) -> Result<Vec<remote_ssh::SshNodeConfig>, String> {
    tauri::async_runtime::spawn_blocking(move || remote_ssh::save_ssh_node(node))
        .await
        .map_err(|e| format!("保存 SSH 节点失败: {e}"))?
}

#[tauri::command]
pub async fn ssh_node_list() -> Result<Vec<remote_ssh::SshNodeConfig>, String> {
    tauri::async_runtime::spawn_blocking(remote_ssh::list_saved_ssh_nodes)
        .await
        .map_err(|e| format!("读取 SSH 节点列表失败: {e}"))?
}

#[tauri::command]
pub async fn ssh_node_remove(node_id: String) -> Result<Vec<remote_ssh::SshNodeConfig>, String> {
    tauri::async_runtime::spawn_blocking(move || remote_ssh::remove_ssh_node(&node_id))
        .await
        .map_err(|e| format!("移除 SSH 节点失败: {e}"))?
}

#[tauri::command]
pub async fn ssh_node_preflight(
    node_id: String,
    required_bins: Vec<String>,
    min_free_gb: Option<f64>,
) -> Result<remote_ssh::SshPreflightReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let nodes = remote_ssh::list_saved_ssh_nodes()?;
        let node = nodes
            .into_iter()
            .find(|n| n.node_id == node_id)
            .ok_or_else(|| format!("找不到 SSH 节点：{node_id}"))?;
        remote_ssh::run_ssh_preflight(&node, &required_bins, min_free_gb)
    })
    .await
    .map_err(|e| format!("执行 SSH 10 秒只读体检失败: {e}"))?
}

#[tauri::command]
pub async fn host_job_diagnose_cli_drift() -> Result<Vec<remote_ssh::CliDriftItem>, String> {
    tauri::async_runtime::spawn_blocking(remote_ssh::diagnose_cli_path_drift)
        .await
        .map_err(|e| format!("诊断 CLI 路径漂移失败: {e}"))
}
