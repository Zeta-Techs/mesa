//! 前后端共享 DTO TypeScript 类型绑定生成与防漂移校验（`ts-rs`）。
//!
//! - 更新生成文件：`MESA_WRITE_TS=1 cargo test --lib ts_bindings`（或 `npm run gen:contracts`）。
//! - 常规 `cargo test`（含 CI）：只读比对 `src/generated/dto.gen.ts`，绝不在测试期间写工作区文件；
//!   若修改了带 `#[derive(ts_rs::TS)]` 的后端结构体却未重新生成，测试当场报错提示刷新。

use std::path::PathBuf;

use ts_rs::{Config, TS};

fn dto_gen_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src/generated/dto.gen.ts")
}

fn export_decl<T: TS>(cfg: &Config, out: &mut String) {
    let decl = T::decl(cfg);
    out.push_str("export ");
    out.push_str(decl.trim());
    out.push_str("\n\n");
}

fn render_dto_gen_ts() -> String {
    let cfg = Config::new().with_large_int("number");
    let mut out = String::from(
        "// 本文件由 `src-tauri/src/ts_bindings.rs` 经 ts-rs 自动生成，请勿手改。\n\
         // 刷新命令：`npm run gen:contracts`（或 `cd src-tauri && MESA_WRITE_TS=1 cargo test --lib ts_bindings`）。\n\n",
    );
    export_decl::<crate::agents::ModelSwitchDto>(&cfg, &mut out);
    export_decl::<crate::agents::EffortSpecDto>(&cfg, &mut out);
    export_decl::<crate::agents::DetectResult>(&cfg, &mut out);
    export_decl::<crate::git_info::GitFileDto>(&cfg, &mut out);
    export_decl::<crate::git_info::GitStatusDto>(&cfg, &mut out);
    export_decl::<crate::git_info::WorkspaceDiffDto>(&cfg, &mut out);
    export_decl::<crate::git_info::HistoryEntryDto>(&cfg, &mut out);
    export_decl::<crate::logbuf::LogEntryDto>(&cfg, &mut out);
    export_decl::<crate::portwatch::PortInfoDto>(&cfg, &mut out);
    export_decl::<crate::prompts::PromptDto>(&cfg, &mut out);
    export_decl::<crate::session_secrets::SessionSecretSummaryDto>(&cfg, &mut out);
    export_decl::<crate::session_secrets::SessionSecretSetResultDto>(&cfg, &mut out);
    export_decl::<crate::official_login::OfficialLoginSessionDto>(&cfg, &mut out);
    out.trim_end().to_string() + "\n"
}

#[test]
fn ts_rs_generated_dtos_stay_in_sync() {
    let expected = render_dto_gen_ts();
    let path = dto_gen_path();
    if std::env::var("MESA_WRITE_TS").ok().as_deref() == Some("1") {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("创建 src/generated 目录失败");
        }
        std::fs::write(&path, &expected).expect("写入 src/generated/dto.gen.ts 失败");
        return;
    }
    let actual = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| {
            panic!(
                "读取 {} 失败: {e}（请运行 `npm run gen:contracts` 生成）",
                path.display()
            )
        })
        .replace("\r\n", "\n");
    assert_eq!(
        actual,
        expected,
        "src/generated/dto.gen.ts 与 Rust DTO 定义不一致，请运行 `npm run gen:contracts` 刷新"
    );
}
