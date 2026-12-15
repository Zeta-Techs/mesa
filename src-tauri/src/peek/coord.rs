//! 同项目多对话文件领地登记（`mesa_helper peek claim`）与文件改动/领地撞车快照（`project_peer_coord_snapshot`）。
//!
//! 落盘位置：各工作目录自身的 `.ccode/local/peer-claims.json`（天然处于 `git_exemptions` 豁免目录下，不污染 Git，
//! 且在 Codex `workspace-write` 离线沙箱内可直接写入）。

use super::{agent_name, changed_files_of, label_of, place_of, short_id, Worker};
use crate::runs::RunDto;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) const CLAIMS_REL: &str = ".ccode/local/peer-claims.json";
const CLAIMS_LOCK_REL: &str = ".ccode/local/.peer-claims.lock";
const MAX_CLAIMS_PER_RUN: usize = 32;
const MAX_CLAIM_PATH_CHARS: usize = 240;
const CLAIM_KEEP_DAYS: i64 = 7;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ClaimsFile {
    #[serde(default)]
    claims: BTreeMap<String, ClaimEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ClaimEntry {
    updated_at: String,
    paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerWorkerSummaryDto {
    pub run_id: String,
    pub label: String,
    pub agent_id: String,
    pub agent_name: String,
    pub place: String,
    pub branch: Option<String>,
    pub shared_dir: bool,
    pub claimed_paths: Vec<String>,
    pub modified_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerFileOverlapDto {
    pub path: String,
    pub peer_run_id: String,
    pub peer_label: String,
    pub peer_agent_name: String,
    /// `"modified"` | `"claimed"`
    pub source: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerHeldMailDto {
    pub id: String,
    pub at: String,
    pub from_run: String,
    pub from_label: String,
    pub from_agent: String,
    pub to_run: String,
    pub to_label: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerCoordSnapshotDto {
    pub me_run_id: Option<String>,
    pub me_label: Option<String>,
    pub peers: Vec<PeerWorkerSummaryDto>,
    pub overlapping_files: Vec<PeerFileOverlapDto>,
    pub held_mails: Vec<PeerHeldMailDto>,
}

/// 将用户/AI 传入的路径规整为仓库相对路径（允许末尾带一个 `*` 通配前缀，如 `src/components/CollabDesk*`）。
pub(crate) fn normalize_claim_path(raw: &str, project_root: &Path) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("领地路径不能为空".into());
    }
    if trimmed.chars().count() > MAX_CLAIM_PATH_CHARS {
        return Err(format!("单条领地路径不能超过 {MAX_CLAIM_PATH_CHARS} 个字符"));
    }

    let root_str = project_root.to_string_lossy();
    let candidate = Path::new(trimmed);
    // Windows 上 `/repo/x` 这种无盘符的根路径 is_absolute 为假，不能当相对路径拼进项目
    let rooted = candidate.is_absolute() || trimmed.starts_with('/') || trimmed.starts_with('\\');
    let rel = if rooted {
        if !crate::paths::path_within(trimmed, &root_str) {
            return Err(format!("路径「{trimmed}」不在当前项目目录内"));
        }
        let norm_root = root_str.replace('\\', "/").trim_end_matches('/').to_string();
        let norm_raw = trimmed.replace('\\', "/");
        if norm_raw.len() <= norm_root.len() {
            return Err("不能将整个项目根目录登记为独占领地，请填写具体文件或子目录".into());
        }
        norm_raw[norm_root.len()..].trim_start_matches('/').to_string()
    } else {
        trimmed.replace('\\', "/")
    };

    let has_wildcard = rel.ends_with('*');
    let core = rel.trim_end_matches('*');
    let mut parts: Vec<&str> = Vec::new();
    for seg in core.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("领地路径不允许包含 `..`：{trimmed}"));
        }
        if seg.contains('*') {
            return Err(format!("通配符 `*` 仅支持放在路径末尾：{trimmed}"));
        }
        parts.push(seg);
    }
    if parts.is_empty() && !has_wildcard {
        return Err(format!("无效的领地路径：{trimmed}"));
    }
    if parts.first().copied() == Some(".ccode") {
        return Err("`.ccode/` 为工作台内部目录，无需登记为代码领地".into());
    }
    let joined = parts.join("/");
    let out = if has_wildcard {
        if core.ends_with('/') && !joined.is_empty() {
            format!("{joined}/*")
        } else {
            format!("{joined}*")
        }
    } else {
        joined
    };
    if out == "*" || out.is_empty() {
        return Err("不能登记全项目通配 `*`，请填写具体文件或模块前缀".into());
    }
    Ok(out)
}

fn path_cmp_key(p: &str) -> String {
    let s = p.replace('\\', "/");
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

/// 判断两条规整后的仓库相对路径（或末尾带 `*` 的前缀 / 目录）是否存在重叠。
pub(crate) fn claim_paths_overlap(a: &str, b: &str) -> bool {
    let ka = path_cmp_key(a);
    let kb = path_cmp_key(b);
    if ka.is_empty() || kb.is_empty() {
        return false;
    }
    if ka == kb {
        return true;
    }
    if let Some(prefix) = ka.strip_suffix('*') {
        let bare = kb.trim_end_matches('*');
        if bare.starts_with(prefix) || prefix.starts_with(bare) && kb.ends_with('*') {
            return true;
        }
    }
    if let Some(prefix) = kb.strip_suffix('*') {
        let bare = ka.trim_end_matches('*');
        if bare.starts_with(prefix) {
            return true;
        }
    }
    let clean_a = ka.trim_end_matches('/').trim_end_matches('*').trim_end_matches('/');
    let clean_b = kb.trim_end_matches('/').trim_end_matches('*').trim_end_matches('/');
    if clean_a.is_empty() || clean_b.is_empty() {
        return false;
    }
    clean_b.starts_with(&format!("{clean_a}/")) || clean_a.starts_with(&format!("{clean_b}/"))
}

fn recent_claim(at: &str, now: chrono::DateTime<chrono::Utc>) -> bool {
    chrono::DateTime::parse_from_rfc3339(at)
        .map(|t| now.signed_duration_since(t.with_timezone(&chrono::Utc)).num_days() < CLAIM_KEEP_DAYS)
        .unwrap_or(false)
}

fn read_claims_file(dir: &Path) -> ClaimsFile {
    fs::read_to_string(dir.join(CLAIMS_REL))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

pub(crate) fn write_run_claims(
    isolation_dir: &Path,
    project_root: &Path,
    run_id: &str,
    raw_paths: &[String],
    clear: bool,
) -> Result<Vec<String>, String> {
    let mut normalized: Vec<String> = Vec::new();
    if !clear {
        for raw in raw_paths {
            let p = normalize_claim_path(raw, project_root)?;
            if !normalized.iter().any(|x| path_cmp_key(x) == path_cmp_key(&p)) {
                normalized.push(p);
            }
        }
        if normalized.len() > MAX_CLAIMS_PER_RUN {
            return Err(format!("单次最多登记 {MAX_CLAIMS_PER_RUN} 条领地路径（子目录可用前缀合并）"));
        }
    }

    let lock_path = isolation_dir.join(CLAIMS_LOCK_REL);
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .ccode/local 目录失败：{e}"))?;
    }
    let _lock = crate::storage::lock_at(&lock_path)?;
    let mut data = read_claims_file(isolation_dir);
    let now = chrono::Utc::now();
    data.claims.retain(|_, v| recent_claim(&v.updated_at, now));
    if clear || normalized.is_empty() {
        data.claims.remove(run_id);
    } else {
        data.claims.insert(
            run_id.to_string(),
            ClaimEntry {
                updated_at: crate::sessions::now_iso(),
                paths: normalized.clone(),
            },
        );
    }
    let target = isolation_dir.join(CLAIMS_REL);
    let serialized = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&target, &serialized)?;
    crate::project_mail::poke_mail_wake_best_effort();
    Ok(normalized)
}

/// 汇总同项目所有未结束 Run 的领地声明（严格校验 `run_id` 对应的工作目录就是该文件所在目录，防越权冒充）。
pub(crate) fn collect_open_claims(runs: &[RunDto]) -> HashMap<String, Vec<String>> {
    let now = chrono::Utc::now();
    let open_runs: Vec<&RunDto> = runs
        .iter()
        .filter(|r| r.closed_at.is_none() && !r.internal && r.task_kind != "login")
        .collect();
    let mut seen_dirs: Vec<String> = Vec::new();
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for run in &open_runs {
        if seen_dirs
            .iter()
            .any(|d| crate::paths::same_path(d, &run.isolation_path))
        {
            continue;
        }
        seen_dirs.push(run.isolation_path.clone());
        let file = read_claims_file(Path::new(&run.isolation_path));
        for (rid, entry) in file.claims {
            if !recent_claim(&entry.updated_at, now) || entry.paths.is_empty() {
                continue;
            }
            let valid_owner = open_runs
                .iter()
                .any(|r| r.id == rid && crate::paths::same_path(&r.isolation_path, &run.isolation_path));
            if valid_owner {
                out.insert(rid, entry.paths);
            }
        }
    }
    out
}

fn modified_paths_for(run: &RunDto, root: &Path) -> Vec<String> {
    let Ok((files, untracked)) = changed_files_of(run, root) else {
        return Vec::new();
    };
    let mut out: Vec<String> = files.into_iter().map(|(p, _, _)| p).collect();
    for u in untracked {
        if !out.contains(&u) {
            out.push(u);
        }
    }
    out
}

/// 计算当前 `me` 与同项目其他未结束同伴之间的文件重叠：
/// - 不同工作目录（如主仓 vs worktree，或两个独立 worktree）：比对 `(我方改动 ∪ 我方领地)` vs `(对方改动 ∪ 对方领地)`；
/// - 共用同一工作目录（如两个普通对话都在主仓根目录）：`git diff` 无法区分未认领脏文件归谁，只比对双方显式 `peek claim` 领地（避免把原有未提交文件误报成双方撞车）。
pub(crate) fn compute_overlaps_for_me(
    me: &RunDto,
    me_claims: &[String],
    me_modified: &[String],
    peers: &[(&RunDto, &str, Vec<String>, Vec<String>)],
) -> Vec<PeerFileOverlapDto> {
    let mut out: Vec<PeerFileOverlapDto> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();

    for (peer_run, peer_label, peer_claims, peer_modified) in peers {
        if peer_run.closed_at.is_some() || peer_run.id == me.id {
            continue;
        }
        let shared_dir = crate::paths::same_path(&me.isolation_path, &peer_run.isolation_path);
        let peer_agent = agent_name(&peer_run.agent);

        // 1) 领地 vs 领地（无论是否同目录，双方认领同一路径必属撞车）
        for mc in me_claims {
            for pc in peer_claims {
                if claim_paths_overlap(mc, pc) {
                    let display = if mc.len() >= pc.len() { mc.clone() } else { pc.clone() };
                    if seen.insert((peer_run.id.clone(), path_cmp_key(&display))) {
                        out.push(PeerFileOverlapDto {
                            path: display,
                            peer_run_id: peer_run.id.clone(),
                            peer_label: (*peer_label).to_string(),
                            peer_agent_name: peer_agent.clone(),
                            source: "claimed".into(),
                        });
                    }
                }
            }
        }

        if !shared_dir {
            // 2) 不同隔离目录：我方实际改动 vs (对方实际改动 ∪ 对方领地)
            for mm in me_modified {
                let hit_mod = peer_modified.iter().any(|pm| claim_paths_overlap(mm, pm));
                let hit_claim = !hit_mod && peer_claims.iter().any(|pc| claim_paths_overlap(mm, pc));
                if (hit_mod || hit_claim) && seen.insert((peer_run.id.clone(), path_cmp_key(mm))) {
                    out.push(PeerFileOverlapDto {
                        path: mm.clone(),
                        peer_run_id: peer_run.id.clone(),
                        peer_label: (*peer_label).to_string(),
                        peer_agent_name: peer_agent.clone(),
                        source: if hit_mod { "modified".into() } else { "claimed".into() },
                    });
                }
            }
            // 3) 不同隔离目录：我方领地 vs 对方实际改动
            for mc in me_claims {
                for pm in peer_modified {
                    if claim_paths_overlap(mc, pm)
                        && seen.insert((peer_run.id.clone(), path_cmp_key(pm)))
                    {
                        out.push(PeerFileOverlapDto {
                            path: pm.clone(),
                            peer_run_id: peer_run.id.clone(),
                            peer_label: (*peer_label).to_string(),
                            peer_agent_name: peer_agent.clone(),
                            source: "claimed".into(),
                        });
                    }
                }
            }
        }
    }
    out
}

pub(crate) fn run_claim_cli(
    args: &[String],
    me: &RunDto,
    workers: &[Worker],
    root: &Path,
    all_runs: &[RunDto],
) -> Result<String, String> {
    let mut clear = false;
    let mut raw_paths: Vec<String> = Vec::new();
    for a in args {
        match a.as_str() {
            "--clear" | "-c" => clear = true,
            "--add" | "--paths" => {}
            other if other.starts_with('-') => {
                return Err(format!(
                    "不认识的参数：{other}。用法：peek claim <相对路径...>（或 peek claim --clear 释放领地）"
                ));
            }
            other => raw_paths.push(other.to_string()),
        }
    }

    let iso = Path::new(&me.isolation_path);
    if clear {
        write_run_claims(iso, root, &me.id, &[], true)?;
        return Ok("已释放当前对话登记的全部负责文件领地。".into());
    }

    if !raw_paths.is_empty() {
        write_run_claims(iso, root, &me.id, &raw_paths, false)?;
    }

    let claims_map = collect_open_claims(all_runs);
    let me_claims = claims_map.get(&me.id).cloned().unwrap_or_default();
    let me_modified = modified_paths_for(me, root);

    let mut peer_tuples: Vec<(&RunDto, &str, Vec<String>, Vec<String>)> = Vec::new();
    for w in workers.iter().filter(|w| !w.is_me && w.run.closed_at.is_none()) {
        let pc = claims_map.get(&w.run.id).cloned().unwrap_or_default();
        let pm = if crate::paths::same_path(&me.isolation_path, &w.run.isolation_path) {
            Vec::new()
        } else {
            modified_paths_for(&w.run, root)
        };
        peer_tuples.push((&w.run, w.label.as_str(), pc, pm));
    }

    let overlaps = compute_overlaps_for_me(me, &me_claims, &me_modified, &peer_tuples);
    let mut out = String::new();
    if me_claims.is_empty() {
        out.push_str("当前对话尚未登记负责文件（用法：peek claim <相对路径...>；完工释放：peek claim --clear）。\n");
    } else {
        out.push_str(&format!(
            "当前对话已登记负责文件 {} 项：{}\n",
            me_claims.len(),
            me_claims.join("、")
        ));
    }

    let peer_claim_lines: Vec<String> = workers
        .iter()
        .filter(|w| !w.is_me && w.run.closed_at.is_none())
        .filter_map(|w| {
            let pc = claims_map.get(&w.run.id)?;
            if pc.is_empty() {
                return None;
            }
            Some(format!(
                "  - 「{}」（{} · {}）：{}",
                w.label,
                agent_name(&w.run.agent),
                short_id(&w.run.id),
                pc.join("、")
            ))
        })
        .collect();
    if !peer_claim_lines.is_empty() {
        out.push_str("同项目其他对话已登记的负责文件：\n");
        out.push_str(&peer_claim_lines.join("\n"));
        out.push('\n');
    }

    if !overlaps.is_empty() {
        out.push_str("\n⚠️ 文件撞车预警（与同项目并行对话存在路径重叠）：\n");
        for ov in &overlaps {
            out.push_str(&format!(
                "  - {} ↔ 「{}」（{}）\n",
                ov.path, ov.peer_label, ov.peer_agent_name
            ));
        }
        out.push_str("请立即用 tell --to \"对方标题或编号\" 协商分工，或避开对方领地以免代码互相覆盖。");
    }
    Ok(out.trim_end().to_string())
}

pub(crate) fn snapshot_sync(
    project_root: &str,
    current_run_id: Option<&str>,
) -> Result<PeerCoordSnapshotDto, String> {
    let root = PathBuf::from(project_root);
    let runs = crate::runs::run_list_sync(Some(project_root.to_string()))?;
    let open_runs: Vec<RunDto> = runs
        .iter()
        .filter(|r| r.closed_at.is_none() && !r.internal && r.task_kind != "login")
        .cloned()
        .collect();

    let me = current_run_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|id| open_runs.iter().find(|r| r.id == id).cloned());
    let me_label = me.as_ref().map(|r| label_of(r, &root));

    // 检查是否有被 RELAY_CAP 扣住的待确认留话
    let mails = crate::project_mail::collect(&root, &runs);
    let held_mails: Vec<PeerHeldMailDto> = mails
        .into_iter()
        .filter(|m| {
            m.held
                && m.status == "pending"
                && me
                    .as_ref()
                    .map(|r| m.to_run == r.id || m.from_run == r.id)
                    .unwrap_or(true)
        })
        .map(|m| PeerHeldMailDto {
            id: m.id,
            at: m.at,
            from_run: m.from_run,
            from_label: m.from_label,
            from_agent: m.from_agent,
            to_run: m.to_run,
            to_label: m.to_label,
            text: m.text,
        })
        .collect();

    // 单对话独自运行时零 Git 子进程开销，毫秒级直返空快照
    let peers_runs: Vec<RunDto> = open_runs
        .into_iter()
        .filter(|r| me.as_ref().map(|m| m.id != r.id).unwrap_or(true))
        .collect();
    if peers_runs.is_empty() {
        return Ok(PeerCoordSnapshotDto {
            me_run_id: me.map(|r| r.id),
            me_label,
            peers: Vec::new(),
            overlapping_files: Vec::new(),
            held_mails,
        });
    }

    let claims_map = collect_open_claims(&runs);
    let mut modified_by_dir: HashMap<String, Vec<String>> = HashMap::new();
    let mut get_mod = |r: &RunDto| -> Vec<String> {
        let key = crate::paths::path_key(&r.isolation_path);
        if let Some(cached) = modified_by_dir.get(&key) {
            return cached.clone();
        }
        let m = modified_paths_for(r, &root);
        modified_by_dir.insert(key, m.clone());
        m
    };

    let me_mod = me.as_ref().map(&mut get_mod).unwrap_or_default();
    let me_claims = me
        .as_ref()
        .and_then(|r| claims_map.get(&r.id).cloned())
        .unwrap_or_default();

    let mut peers: Vec<PeerWorkerSummaryDto> = Vec::new();
    let mut peer_tuples_owned: Vec<(RunDto, String, Vec<String>, Vec<String>)> = Vec::new();

    for pr in peers_runs {
        let lbl = label_of(&pr, &root);
        let shared_dir = me
            .as_ref()
            .is_some_and(|m| crate::paths::same_path(&m.isolation_path, &pr.isolation_path));
        let p_claims = claims_map.get(&pr.id).cloned().unwrap_or_default();
        let p_mod = if shared_dir { Vec::new() } else { get_mod(&pr) };
        let dir = PathBuf::from(&pr.isolation_path);
        let branch = if dir.is_dir() { super::branch_of(&dir) } else { None };
        peers.push(PeerWorkerSummaryDto {
            run_id: pr.id.clone(),
            label: lbl.clone(),
            agent_id: pr.agent.clone(),
            agent_name: agent_name(&pr.agent),
            place: place_of(&pr, &root),
            branch,
            shared_dir,
            claimed_paths: p_claims.clone(),
            modified_count: p_mod.len(),
        });
        peer_tuples_owned.push((pr, lbl, p_claims, p_mod));
    }

    let overlapping_files = if let Some(ref m) = me {
        let refs: Vec<(&RunDto, &str, Vec<String>, Vec<String>)> = peer_tuples_owned
            .iter()
            .map(|(r, l, c, md)| (r, l.as_str(), c.clone(), md.clone()))
            .collect();
        compute_overlaps_for_me(m, &me_claims, &me_mod, &refs)
    } else {
        Vec::new()
    };

    Ok(PeerCoordSnapshotDto {
        me_run_id: me.map(|r| r.id),
        me_label,
        peers,
        overlapping_files,
        held_mails,
    })
}

#[tauri::command]
pub async fn project_peer_coord_snapshot(
    project_root: String,
    current_run_id: Option<String>,
) -> Result<PeerCoordSnapshotDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        snapshot_sync(&project_root, current_run_id.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_run(id: &str, iso: &str, agent: &str) -> RunDto {
        RunDto {
            id: id.into(),
            project_root: Some("/repo".into()),
            task_kind: "scratch".into(),
            task_ref: None,
            isolation_path: iso.into(),
            runtime: "local_cli".into(),
            agent: agent.into(),
            profile_id: None,
            permission: "write_tree".into(),
            reuse_key: None,
            session_id: None,
            internal: false,
            sentinel: false,
            created_at: "2026-12-09T10:00:00Z".into(),
            closed_at: None,
            status: "running".into(),
            exit_code: None,
            close_reason: None,
            task_id: String::new(),
            custom_runtime_id: None,
            project_id: None,
            capabilities: crate::runtime::capabilities(crate::runtime::RuntimeKind::LocalCli),
        }
    }

    #[test]
    fn normalize_claim_path_handles_relative_wildcard_and_rejects_traversal() {
        let root = Path::new("/repo");
        assert_eq!(
            normalize_claim_path("./src-tauri/src/peek.rs", root).unwrap(),
            "src-tauri/src/peek.rs"
        );
        assert_eq!(
            normalize_claim_path("src/components/CollabDesk*", root).unwrap(),
            "src/components/CollabDesk*"
        );
        assert_eq!(
            normalize_claim_path("/repo/src/peek.ts", root).unwrap(),
            "src/peek.ts"
        );
        assert!(normalize_claim_path("../outside.rs", root).is_err());
        assert!(normalize_claim_path(".ccode/project.toml", root).is_err());
        assert!(normalize_claim_path("*", root).is_err());
    }

    #[test]
    fn claim_paths_overlap_matches_exact_directory_and_wildcard_prefixes() {
        assert!(claim_paths_overlap("src/peek.ts", "src/peek.ts"));
        assert!(claim_paths_overlap(
            "src/components/CollabDesk*",
            "src/components/CollabDeskBar.tsx"
        ));
        assert!(claim_paths_overlap(
            "src-tauri/src/desk_broker",
            "src-tauri/src/desk_broker/http.rs"
        ));
        assert!(!claim_paths_overlap(
            "src-tauri/src/peek.rs",
            "src-tauri/src/project_mail.rs"
        ));
    }

    #[test]
    fn write_and_collect_claims_isolates_runs_in_same_dir_and_detects_overlaps() {
        let tmp = std::env::temp_dir().join(format!("mesa-claims-{}", uuid::Uuid::new_v4()));
        let root = tmp.join("repo");
        let wt = tmp.join("wt-opt");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&wt).unwrap();

        let r1 = sample_run("run-main-1", &root.to_string_lossy(), "agy");
        let r2 = sample_run("run-main-2", &root.to_string_lossy(), "claude-code");
        let r3 = sample_run("run-wt-3", &wt.to_string_lossy(), "codex");

        write_run_claims(
            &root,
            &root,
            &r1.id,
            &["src-tauri/src/peek.rs".into(), "src/components/CollabDesk*".into()],
            false,
        )
        .unwrap();
        write_run_claims(
            &root,
            &root,
            &r2.id,
            &["src/components/CollabDeskBar.tsx".into()],
            false,
        )
        .unwrap();
        write_run_claims(&wt, &root, &r3.id, &["src-tauri/src/git_exec.rs".into()], false).unwrap();

        let runs = vec![r1.clone(), r2.clone(), r3.clone()];
        let claims = collect_open_claims(&runs);
        assert_eq!(claims.get("run-main-1").unwrap().len(), 2);
        assert_eq!(claims.get("run-main-2").unwrap(), &["src/components/CollabDeskBar.tsx"]);

        // 同目录的 r1 与 r2 因认领重叠被检出；异目录的 r3 若实际改了 peek.rs 也会被检出
        let overlaps = compute_overlaps_for_me(
            &r1,
            claims.get("run-main-1").unwrap(),
            &["CHANGELOG.md".into()],
            &[
                (&r2, "对话：前端审计", claims.get("run-main-2").unwrap().clone(), vec!["CHANGELOG.md".into()]),
                (&r3, "对话：Git 执行器抽取", claims.get("run-wt-3").unwrap().clone(), vec!["src-tauri/src/peek.rs".into()]),
            ],
        );
        // 同目录 r2 的未认领 CHANGELOG.md 不误报，只报显式认领撞车 CollabDesk*；异目录 r3 改了 peek.rs 必报
        assert_eq!(overlaps.len(), 2, "{overlaps:?}");
        assert!(overlaps.iter().any(|o| o.peer_run_id == "run-main-2" && o.path.contains("CollabDesk")));
        assert!(overlaps.iter().any(|o| o.peer_run_id == "run-wt-3" && o.path == "src-tauri/src/peek.rs"));

        // --clear 只清 r1，不伤同目录的 r2
        write_run_claims(&root, &root, &r1.id, &[], true).unwrap();
        let after = collect_open_claims(&runs);
        assert!(!after.contains_key("run-main-1"));
        assert!(after.contains_key("run-main-2"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
