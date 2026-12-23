//! `global_sync` 的单测：全部在临时目录里读写，绝不碰本机真实的全局指令文件。

use super::*;
use crate::agent_instructions::{
    compose_effective_instruction_in, save_connection_override_in, save_personal_in,
    ConnectionInstructionMode, InstructionPathKind,
};

struct Lab {
    dir: PathBuf,
    ctx: SyncCtx,
}

impl Lab {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("mesa-inst-sync-{}", uuid::Uuid::new_v4()));
        let isolated_root = dir.join("iso");
        fs::create_dir_all(dir.join("home")).unwrap();
        fs::create_dir_all(dir.join("store")).unwrap();
        let ctx = SyncCtx {
            home: dir.join("home"),
            backups: dir.join("backups"),
            kimi_legacy: false,
            isolated: Box::new(move |_| vec![isolated_root.clone()]),
        };
        Self { dir, ctx }
    }

    fn root(&self) -> PathBuf {
        self.dir.join("store")
    }

    fn file(&self, rel: &str) -> PathBuf {
        self.dir.join("home").join(rel)
    }

    fn put(&self, rel: &str, bytes: &[u8]) {
        let path = self.file(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn bytes(&self, rel: &str) -> Vec<u8> {
        fs::read(self.file(rel)).unwrap()
    }

    fn text(&self, rel: &str) -> String {
        String::from_utf8(self.bytes(rel)).unwrap()
    }

    fn state(&self, agent: &str) -> InstructionSyncState {
        status_in(&self.ctx, &read_store_in(&self.root()).unwrap(), agent).state
    }

    fn covers(&self, agent: &str) -> bool {
        covers_in(&self.ctx, &read_store_in(&self.root()).unwrap(), agent, None)
    }

    fn set(&self, agent: &str, on: bool) -> Result<AgentInstructionRecordDto, String> {
        set_sync_in(&self.ctx, &self.root(), agent, on)
    }

    fn personal(&self, text: &str) {
        save_personal_in(&self.root(), text).unwrap();
        resync_in(&self.ctx, &self.root(), None).unwrap();
    }

    fn body(&self, agent: &str, text: &str) {
        save_agent_in(&self.root(), agent, text, true, false, None).unwrap();
        resync_in(&self.ctx, &self.root(), Some(agent)).unwrap();
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

const CODEX: &str = ".codex/AGENTS.md";

#[test]
fn on_then_off_restores_every_byte() {
    let originals: [&[u8]; 8] = [
        b"mine",
        b"mine\n",
        b"mine\n\n\n",
        b"a\r\nb\r\n",
        b"a\r\nb",
        b"\xEF\xBB\xBFwith bom\n",
        b"",
        "中文规则\n- 一\n".as_bytes(),
    ];
    for original in originals {
        let lab = Lab::new();
        lab.put(CODEX, original);
        lab.personal("用中文回答\n少说废话");
        lab.body("codex", "先跑测试");
        lab.set("codex", true).unwrap();
        let written = lab.text(CODEX);
        assert!(written.starts_with(std::str::from_utf8(original).unwrap()), "原内容原样在前");
        assert_eq!(split(&written).unwrap().block.unwrap(), "用中文回答\n少说废话\n\n先跑测试");
        if original.windows(2).any(|w| w == b"\r\n") {
            assert!(!written.replace("\r\n", "").contains('\n'), "跟着原文件用 CRLF");
        }
        assert_eq!(lab.state("codex"), InstructionSyncState::Synced);
        // 改几次再关，照样还原
        lab.body("codex", "改一版");
        lab.personal("");
        lab.set("codex", false).unwrap();
        assert_eq!(lab.bytes(CODEX), original);
        assert_eq!(lab.state("codex"), InstructionSyncState::Off);
    }
}

#[test]
fn file_mesa_created_is_deleted_only_when_nothing_else_is_left() {
    let lab = Lab::new();
    lab.personal("共用");
    lab.set("opencode", true).unwrap();
    let rel = ".config/opencode/AGENTS.md";
    assert!(lab.file(rel).is_file());
    lab.set("opencode", false).unwrap();
    assert!(!lab.file(rel).exists());

    lab.set("opencode", true).unwrap();
    let grown = format!("{}我后来写的\n", lab.text(rel));
    lab.put(rel, grown.as_bytes());
    lab.set("opencode", false).unwrap();
    assert_eq!(lab.text(rel), "我后来写的\n");
}

#[test]
fn text_around_the_block_survives_updates_and_never_glues() {
    let lab = Lab::new();
    lab.put(CODEX, b"head");
    lab.personal("v1");
    lab.set("codex", true).unwrap();
    lab.put(CODEX, format!("{}tail\n", lab.text(CODEX)).as_bytes());
    lab.personal("v2");
    let text = lab.text(CODEX);
    assert!(text.starts_with("head\n\n") && text.ends_with("tail\n") && !text.contains("v1"));
    lab.set("codex", false).unwrap();
    assert_eq!(lab.text(CODEX), "head\ntail\n");
}

#[test]
fn external_edit_is_never_overwritten_until_the_user_picks() {
    let lab = Lab::new();
    lab.personal("共用规则");
    lab.body("codex", "专属规则");
    lab.set("codex", true).unwrap();
    let edited = lab.text(CODEX).replace("专属规则", "在 Codex App 里改过");
    lab.put(CODEX, edited.as_bytes());
    assert_eq!(lab.state("codex"), InstructionSyncState::Edited);
    assert!(!lab.covers("codex"), "对不上就照旧由 Mesa 附带");

    lab.body("codex", "Mesa 里又改了");
    assert_eq!(lab.text(CODEX), edited, "保存不覆盖别处的改动");
    assert!(lab.set("codex", false).is_err(), "没选之前不能关掉，免得丢改动");
    assert_eq!(lab.text(CODEX), edited);

    let rec = resolve_in(&lab.ctx, &lab.root(), "codex", SyncKeep::File).unwrap();
    assert_eq!((rec.body.as_str(), rec.inherit_personal), ("在 Codex App 里改过", true));
    assert_eq!(rec.versions.last().unwrap().label, "从全局指令文件收回");
    assert_eq!(lab.state("codex"), InstructionSyncState::Synced);

    lab.put(CODEX, lab.text(CODEX).replace("共用规则", "整段换掉").as_bytes());
    let rec = resolve_in(&lab.ctx, &lab.root(), "codex", SyncKeep::File).unwrap();
    assert_eq!((rec.body.as_str(), rec.inherit_personal), ("整段换掉\n\n在 Codex App 里改过", false));

    lab.put(CODEX, lab.text(CODEX).replace("整段换掉", "又改").as_bytes());
    resolve_in(&lab.ctx, &lab.root(), "codex", SyncKeep::Mesa).unwrap();
    assert!(lab.text(CODEX).contains("整段换掉") && !lab.text(CODEX).contains("又改"));
    assert_eq!(lab.state("codex"), InstructionSyncState::Synced);
}

#[test]
fn deleted_block_is_not_written_back_silently() {
    let lab = Lab::new();
    lab.put(CODEX, b"mine\n");
    lab.personal("共用");
    lab.set("codex", true).unwrap();
    lab.put(CODEX, b"mine\n");
    assert_eq!(lab.state("codex"), InstructionSyncState::Removed);
    lab.personal("共用 2");
    assert_eq!(lab.text(CODEX), "mine\n");

    let rec = resolve_in(&lab.ctx, &lab.root(), "codex", SyncKeep::File).unwrap();
    assert!(!rec.sync_global, "留文件里的 = 不再同步");
    lab.set("codex", true).unwrap();
    lab.put(CODEX, b"mine\n");
    resolve_in(&lab.ctx, &lab.root(), "codex", SyncKeep::Mesa).unwrap();
    assert!(lab.text(CODEX).contains("共用 2"));
}

#[test]
fn unsafe_files_are_left_alone() {
    let broken = format!("a\n{MARK_START}\n没有结尾\n");
    let twice = format!("{MARK_START}\nx\n{MARK_END}\n{MARK_START}\ny\n{MARK_END}\n");
    let reversed = format!("{MARK_END}\nx\n{MARK_START}\n");
    let cases: [&[u8]; 4] = [broken.as_bytes(), twice.as_bytes(), reversed.as_bytes(), b"\xFF\xFEa\x00"];
    for bytes in cases {
        let lab = Lab::new();
        lab.put(CODEX, bytes);
        lab.personal("共用");
        assert!(lab.set("codex", true).is_err());
        assert_eq!(lab.bytes(CODEX), bytes);
        assert!(!read_store_in(&lab.root()).unwrap().agents["codex"].sync_global);
    }
    // 开着之后才被弄坏：状态说清楚，保存与关闭都不动它
    let lab = Lab::new();
    lab.personal("共用");
    lab.set("codex", true).unwrap();
    let cut = lab.text(CODEX).replace(MARK_END, "");
    lab.put(CODEX, cut.as_bytes());
    lab.personal("共用 2");
    assert_eq!(lab.state("codex"), InstructionSyncState::Broken);
    assert!(lab.set("codex", false).is_err());
    assert_eq!(lab.text(CODEX), cut);

    let lab = Lab::new();
    lab.personal("带 <!-- mesa:instructions:end --> 的正文");
    assert!(lab.set("codex", true).is_err(), "正文里有标记会把段落截断");
    assert!(!lab.file(CODEX).exists());
}

#[test]
fn turning_on_over_a_foreign_block_asks_and_can_be_cancelled() {
    let lab = Lab::new();
    let foreign = format!("mine\n\n\n{MARK_START}\n另一台机器同步来的\n{MARK_END}\n");
    lab.put(CODEX, foreign.as_bytes());
    lab.personal("共用");
    assert!(lab.set("codex", true).unwrap().sync_global);
    assert_eq!(lab.state("codex"), InstructionSyncState::Edited);
    lab.set("codex", false).unwrap();
    assert_eq!(lab.text(CODEX), foreign, "没写过就什么都不撤");
}

#[test]
fn system_level_only_and_sync_exclude_each_other() {
    let lab = Lab::new();
    save_agent_in(&lab.root(), "codex", "x", true, true, None).unwrap();
    assert!(lab.set("codex", true).is_err());
    save_agent_in(&lab.root(), "codex", "x", true, false, None).unwrap();
    lab.set("codex", true).unwrap();
    assert!(save_agent_in(&lab.root(), "codex", "x", true, true, None).is_err());
}

#[test]
fn every_agent_writes_only_its_own_file() {
    let expected = [
        ("claude-code", ".claude/CLAUDE.md"),
        ("codex", ".codex/AGENTS.md"),
        ("gemini", ".gemini/GEMINI.md"),
        ("qwen", ".qwen/QWEN.md"),
        ("opencode", ".config/opencode/AGENTS.md"),
        ("kimi", ".kimi-code/AGENTS.md"),
        ("codebuddy", ".codebuddy/CODEBUDDY.md"),
        ("grok", ".grok/AGENTS.md"),
        ("agy", ".gemini/config/AGENTS.md"),
    ];
    for (agent, rel) in expected {
        let lab = Lab::new();
        lab.personal("共用");
        lab.set(agent, true).unwrap();
        assert!(lab.covers(agent), "{agent}");
        for (_, other) in expected {
            assert_eq!(lab.file(other).exists(), other == rel, "{agent} 不该动 {other}");
        }
    }
    let lab = Lab::new();
    assert!(lab.set("cursor", true).is_err());
    assert_eq!(lab.state("cursor"), InstructionSyncState::Unsupported);
}

#[test]
fn backups_stay_out_of_the_global_default_restore_chain() {
    let lab = Lab::new();
    lab.put(CODEX, b"mine\n");
    lab.personal("共用");
    lab.set("codex", true).unwrap();
    assert!(!lab.dir.join("backups/codex").exists());
    let saved = fs::read_dir(lab.dir.join("backups/codex-instructions"))
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".bak"))
        .map(|e| fs::read(e.path()).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(saved, vec![b"mine\n".to_vec()]);
}

#[test]
fn covers_reads_the_disk_and_respects_codex_override() {
    let lab = Lab::new();
    lab.personal("共用");
    assert!(!lab.covers("codex"), "没开");
    lab.set("codex", true).unwrap();
    assert!(lab.covers("codex"));
    lab.put(".codex/AGENTS.override.md", b"only me");
    assert!(!lab.covers("codex"), "Codex 只读 override，得由 Mesa 附带");
    fs::remove_file(lab.file(".codex/AGENTS.override.md")).unwrap();
    fs::remove_file(lab.file(CODEX)).unwrap();
    assert!(!lab.covers("codex"));
}

#[test]
fn isolated_account_copies_follow_only_when_mesa_wrote_them() {
    let lab = Lab::new();
    lab.personal("v1");
    lab.set("codex", true).unwrap();
    let copy = lab.dir.join("iso/AGENTS.md");
    fs::create_dir_all(copy.parent().unwrap()).unwrap();
    fs::copy(lab.file(CODEX), &copy).unwrap();
    lab.personal("v2");
    assert!(fs::read_to_string(&copy).unwrap().contains("v2"));
    lab.set("codex", false).unwrap();
    assert!(!copy.exists(), "只剩空壳就删掉，之后才能重新共享主目录那份");

    fs::write(&copy, "账号自己的\n").unwrap();
    lab.set("codex", true).unwrap();
    assert_eq!(fs::read_to_string(&copy).unwrap(), "账号自己的\n");
}

#[cfg(unix)]
#[test]
fn symlink_and_permissions_are_kept() {
    use std::os::unix::fs::PermissionsExt;
    let lab = Lab::new();
    lab.put("dotfiles/agents.md", b"mine\n");
    let real = lab.file("dotfiles/agents.md");
    fs::set_permissions(&real, fs::Permissions::from_mode(0o644)).unwrap();
    fs::create_dir_all(lab.file(".codex")).unwrap();
    std::os::unix::fs::symlink(&real, lab.file(CODEX)).unwrap();
    lab.personal("共用");
    lab.set("codex", true).unwrap();
    assert!(fs::symlink_metadata(lab.file(CODEX)).unwrap().file_type().is_symlink());
    assert!(fs::read_to_string(&real).unwrap().contains("共用"));
    assert_eq!(fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o644);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettleCase {
    name: String,
    personal: String,
    agent_body: String,
    connection: String,
    cli_installed: bool,
    expected_text: String,
    expected_mode: InstructionDeliveryMode,
}

#[derive(Deserialize)]
struct SettleFixture {
    cases: Vec<SettleCase>,
}

#[test]
fn settle_matches_the_frontend_fixture() {
    let fixture: SettleFixture =
        serde_json::from_str(include_str!("../../../tests/fixtures/agent-instruction-sync.json")).unwrap();
    for case in fixture.cases {
        let lab = Lab::new();
        lab.personal(&case.personal);
        lab.body("codex", &case.agent_body);
        save_connection_override_in(&lab.root(), "p1", ConnectionInstructionMode::Append, &case.connection)
            .unwrap();
        let store = read_store_in(&lab.root()).unwrap();
        let mut eff = compose_effective_instruction_in(
            &store,
            "codex",
            Some("p1"),
            InstructionPathKind::NewChat,
            "api",
            case.cli_installed,
            Some("0.180.0"),
            true,
            false,
        );
        settle(&mut eff);
        assert_eq!(eff.combined_text, case.expected_text, "{}", case.name);
        assert_eq!(eff.delivery.mode, case.expected_mode, "{}", case.name);
    }
}

/// 真实文件的副本干跑：`MESA_SYNC_DRY_HOME` 指向放了副本的临时家目录，开 → 改 → 关之后必须逐字节还原。
/// 手动：`MESA_SYNC_DRY_HOME=<目录> cargo test --lib dry_run_on_copied_home -- --ignored`
#[test]
#[ignore]
fn dry_run_on_copied_home() {
    let home = PathBuf::from(std::env::var("MESA_SYNC_DRY_HOME").expect("MESA_SYNC_DRY_HOME"));
    assert_ne!(Some(&home), crate::dirs::home_dir().as_ref(), "只能对副本跑");
    let mut lab = Lab::new();
    lab.ctx.home = home.clone();
    lab.personal("干跑：共用指令");
    let mut checked = 0;
    for agent in KNOWN_INSTRUCTION_AGENTS {
        let Ok(path) = main_file(&lab.ctx, agent) else { continue };
        let before = fs::read(&path).ok();
        lab.set(agent, true).unwrap();
        lab.body(agent, "干跑：专属指令");
        assert!(lab.covers(agent), "{agent}");
        lab.set(agent, false).unwrap();
        assert_eq!(fs::read(&path).ok(), before, "{agent} 没有逐字节还原");
        checked += usize::from(before.is_some());
    }
    println!("逐字节还原的已有文件：{checked} 份");
}
