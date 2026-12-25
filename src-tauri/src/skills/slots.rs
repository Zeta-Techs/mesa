//! 让自己的技能顶替内置技能位（人在步骤的技能芯片上点选，2026-12-25）。
//! 记在 skills.json，不改用户的 SKILL.md：外部技能更新时整份覆盖，写进 frontmatter 会丢。
//! 作者在 frontmatter 写的 provides 照旧有效，两处合在一起给前端。

use super::*;

/// 技能库目录。内置技能被顶替后，任务书点名的检查脚本按 `$MESA_SKILLS/<内置技能>/scripts/…` 找
const SKILLS_DIR_ENV: &str = "MESA_SKILLS";

/// 开 Agent 时一起注入的两个技能路径：文献脚本与技能库目录
pub(crate) fn agent_env() -> Vec<(&'static str, PathBuf)> {
    let library = SkillStore::default_paths().ok().map(|s| s.lib).filter(|p| p.is_dir());
    lit_records_script_path()
        .map(|script| (LIT_RECORDS_ENV, script))
        .into_iter()
        .chain(library.map(|dir| (SKILLS_DIR_ENV, dir)))
        .collect()
}

pub(super) fn merged(mut declared: Vec<String>, picked: &[String]) -> Vec<String> {
    for slot in picked {
        if !declared.contains(slot) {
            declared.push(slot.clone());
        }
    }
    declared
}

pub(super) fn set_slot_at(store: &SkillStore, name: &str, slot: &str, on: bool) -> Result<(), String> {
    if !PIPELINE_SLOTS.contains(&slot) {
        return Err(format!("没有「{slot}」这个内置技能位"));
    }
    let _lock = store.lock()?;
    let mut skills = store.read();
    let skill = skills
        .iter_mut()
        .find(|s| s.name == name)
        .ok_or_else(|| format!("技能不存在: {name}"))?;
    if skill.source == "builtin" {
        return Err("内置技能各有自己的位置，不能顶替别的".into());
    }
    skill.picked_slots.retain(|s| s != slot);
    if on {
        skill.picked_slots.push(slot.to_string());
    }
    store.write(&skills)
}

#[tauri::command]
pub async fn set_skill_slot(name: String, slot: String, on: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        set_slot_at(&SkillStore::default_paths()?, name.trim(), slot.trim(), on)
    })
    .await
    .map_err(|e| e.to_string())?
}
