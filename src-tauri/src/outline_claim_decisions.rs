use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use crate::{paths, projects, sessions, storage, task_drafts::ensure_no_symlink_along};

const LEDGER: &str = ".ccode/local/outline-claim-decisions.json";
const OUTLINE: &str = "outline.md";
const MAX_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutlineDecisionAction {
    PreserveDisagreement,
    NarrowClaim,
    RequestFulltext,
    RewriteManually,
    Approve,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineDecisionDto {
    pub action: OutlineDecisionAction,
    pub decided_at: String,
}

type OutlineDecisions = BTreeMap<String, OutlineDecisionDto>;

fn scope(project_root: &str, outline_root: &str) -> Result<(PathBuf, PathBuf), String> {
    let project =
        projects::ensure_task_project_root(Path::new(&sessions::expand_tilde(project_root)))?;
    let outline = paths::canonicalize_plain(Path::new(&sessions::expand_tilde(outline_root)))
        .map_err(|_| "大纲来源文件夹无法读取")?;
    let project_path = project.to_string_lossy();
    let outline_path = outline.to_string_lossy();
    if !paths::same_path(&project_path, &outline_path) {
        let conn = crate::workspaces::db()?;
        let registered = crate::workspaces::query_workspaces(&conn)?
            .iter()
            .any(|workspace| {
                workspace.status == "active"
                    && paths::same_path_canonical(&workspace.worktree_path, &outline_path)
                    && paths::same_path_canonical(
                        &crate::workspaces::live_repo_in(Some(&conn), workspace).to_string_lossy(),
                        &project_path,
                    )
            });
        if !registered {
            return Err("大纲来源不属于本项目的活跃工作副本".into());
        }
        crate::workspaces::gitdir_matches_repo(&outline, &project)?;
    }
    Ok((project, outline))
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn verify_outline(root: &Path, revision: &str) -> Result<String, String> {
    ensure_no_symlink_along(root, OUTLINE)?;
    let file = fs::File::open(root.join(OUTLINE)).map_err(|_| "大纲无法读取")?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "大纲读取失败")?;
    if bytes.len() as u64 > MAX_BYTES
        || !crate::util::sha256_hex(&bytes).eq_ignore_ascii_case(revision)
    {
        return Err("大纲版本已变化或超出读取上限，请重新核对后裁决".into());
    }
    String::from_utf8(bytes).map_err(|_| "大纲不是可核对的 UTF-8 文本".into())
}

fn verify_claim(text: &str, line: usize, fingerprint: &str, identity: &str) -> Result<(), String> {
    let invalid = || "论断或证据绑定与当前大纲不符".to_string();
    if identity.len() > MAX_BYTES as usize || crate::util::sha256_hex(identity) != fingerprint.to_ascii_lowercase() {
        return Err(invalid());
    }
    let (statement, bindings): (String, Vec<String>) = serde_json::from_str(identity).map_err(|_| invalid())?;
    let statement = statement.trim();
    let line = text.lines().nth(line.checked_sub(1).ok_or_else(invalid)?).ok_or_else(invalid)?;
    let normalized = line.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    if statement.is_empty() || !normalized.contains(statement) || bindings.is_empty() {
        return Err(invalid());
    }
    let cites = crate::sci_diff::extract_citations(Path::new(OUTLINE), text);
    for binding in bindings {
        let evidence: Vec<serde_json::Value> = serde_json::from_str(&binding).map_err(|_| invalid())?;
        let key = evidence.first().and_then(serde_json::Value::as_str).ok_or_else(invalid)?;
        if !cites.contains(key) {
            return Err(invalid());
        }
    }
    Ok(())
}

fn read_at(project: &Path) -> Result<OutlineDecisions, String> {
    ensure_no_symlink_along(project, LEDGER)?;
    match fs::read(project.join(LEDGER)) {
        Ok(data) => serde_json::from_slice(&data).map_err(|_| "大纲作者裁决记录格式损坏".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(format!("读取大纲作者裁决失败：{e}")),
    }
}

fn save_at(
    project: &Path,
    outline: &Path,
    revision: &str,
    fingerprint: &str,
    identity: &str,
    line: usize,
    action: OutlineDecisionAction,
) -> Result<OutlineDecisions, String> {
    if !is_digest(fingerprint) || !is_digest(revision) {
        return Err("大纲或论断版本签名无效".into());
    }
    verify_claim(&verify_outline(outline, revision)?, line, fingerprint, identity)?;
    let mut state = read_at(project)?;
    state.insert(
        fingerprint.to_ascii_lowercase(),
        OutlineDecisionDto {
            action,
            decided_at: sessions::now_iso(),
        },
    );
    verify_outline(outline, revision)?;
    ensure_no_symlink_along(project, LEDGER)?;
    storage::atomic_write(
        &project.join(LEDGER),
        &serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?,
        true,
    )?;
    Ok(state)
}

#[tauri::command]
pub async fn outline_claim_decisions_read(
    project_root: String,
    outline_root: String,
    outline_revision: String,
) -> Result<OutlineDecisions, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (project, outline) = scope(&project_root, &outline_root)?;
        verify_outline(&outline, &outline_revision)?;
        read_at(&project)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn outline_claim_decision_save(
    project_root: String,
    outline_root: String,
    outline_revision: String,
    fingerprint: String,
    claim_identity: String,
    line: usize,
    action: OutlineDecisionAction,
) -> Result<OutlineDecisions, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (project, outline) = scope(&project_root, &outline_root)?;
        let _guard = projects::project_config_lock(&project)?;
        save_at(&project, &outline, &outline_revision, &fingerprint, &claim_identity, line, action)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outline_claim_decisions_bind_current_disk_and_retain_only_matching_fingerprints() {
        struct TestRoot(PathBuf);
        impl Drop for TestRoot {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let temporary =
            TestRoot(std::env::temp_dir().join(format!("mesa-outline-{}", uuid::Uuid::new_v4())));
        let root = &temporary.0;
        fs::create_dir(root).unwrap();
        let old = "C2：观察到 A 条件下的差异。[@A2024]";
        let replacement = "C2：B 条件下的结果。[@B2025]";
        let identity = serde_json::to_string(&("观察到 a 条件下的差异。", [r#"["A2024","v1"]"#])).unwrap();
        let signature = crate::util::sha256_hex(&identity);
        fs::write(root.join(OUTLINE), old).unwrap();
        let old_revision = crate::util::sha256_hex(old);
        save_at(
            root,
            root,
            &old_revision,
            &signature,
            &identity,
            1,
            OutlineDecisionAction::Approve,
        )
        .unwrap();
        let persisted = fs::read(root.join(LEDGER)).unwrap();
        fs::write(root.join(OUTLINE), replacement).unwrap();
        assert!(save_at(
            root,
            root,
            &old_revision,
            &signature,
            &identity,
            1,
            OutlineDecisionAction::NarrowClaim
        )
        .is_err());
        assert!(save_at(root, root, &crate::util::sha256_hex(replacement), &signature, &identity, 1, OutlineDecisionAction::Approve).is_err());
        assert_eq!(fs::read(root.join(LEDGER)).unwrap(), persisted);
        let signatures = read_at(root).unwrap();
        assert_eq!(
            signatures[&signature].action,
            OutlineDecisionAction::Approve
        );
        assert!(!signatures.contains_key(&crate::util::sha256_hex("B 条件下的结果。[@B]@v2")));
    }
}
