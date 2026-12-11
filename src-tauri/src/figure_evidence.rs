//! 图表证据包与合规声明汇总（供 `research_export` 导出 AI 使用声明、复现包与研究过程报告时按图聚合）。
//!
//! 只读项目内 `figures/manifest.json`、`figures/*/render.json`（配 `figure.json`）与 `**/blender-manifest.json`，
//! 与 `figure-forge/scripts/fig_evidence.py` 同口径；没有登记图表证据时静默返回 None，不影响旧项目导出。
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

const SKIP_DIRS: [&str; 6] = [".git", "node_modules", "target", "__pycache__", ".venv", "venv"];

#[derive(Debug, Default)]
struct FigureRow {
    file: String,
    category: String,
    generative_ai: bool,
    generative_note: String,
    inputs_summary: String,
    source_data: String,
    decisions_summary: String,
    ai_roles: Vec<String>,
    ai_models: Vec<String>,
}

#[derive(Debug, Default)]
struct CollectedEvidence {
    rows: Vec<FigureRow>,
    software: BTreeSet<String>,
    photo_edits: Vec<String>,
    scripts: BTreeSet<String>,
    source_data_paths: BTreeSet<String>,
    raw_inputs: Vec<(String, String, String)>,
}

fn is_safe_rel(rel: &str) -> bool {
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return false;
    }
    let p = Path::new(trimmed);
    if p.is_absolute() {
        return false;
    }
    p.components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

fn norm_rel(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn find_blender_manifests(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if meta.is_dir() {
            if !SKIP_DIRS.contains(&name.as_str()) {
                find_blender_manifests(root, &path, out);
            }
        } else if name == "blender-manifest.json" {
            out.push(path);
        }
    }
}

fn collect_evidence(root: &Path) -> CollectedEvidence {
    let mut ev = CollectedEvidence::default();

    // 1. figures/manifest.json（数据图、实拍/转载登记与扩展证据包）
    if let Some(val) = read_json(&root.join("figures/manifest.json")) {
        let figs = val
            .get("figures")
            .and_then(|v| v.as_array())
            .or_else(|| val.as_array());
        if let Some(list) = figs {
            for fig in list.iter().filter_map(|v| v.as_object()) {
                let file = fig
                    .get("file")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim_start_matches("./")
                    .to_string();
                if file.is_empty() {
                    continue;
                }
                let kind = fig
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or_else(|| if fig.contains_key("spec") { "schematic" } else { "data" });

                let mut panel_cats = BTreeSet::new();
                let mut has_gen = kind == "ai_generated";
                if let Some(panels) = fig.get("panels").and_then(|v| v.as_array()) {
                    for p in panels.iter().filter_map(|v| v.as_object()) {
                        let cat = p.get("category").and_then(|v| v.as_str()).unwrap_or("data");
                        panel_cats.insert(cat.to_string());
                        let ai_model = p.get("ai_model").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if cat == "ai_generated" || !ai_model.is_empty() {
                            has_gen = true;
                        }
                        if cat == "photo" {
                            let lbl = p.get("label").and_then(|v| v.as_str()).unwrap_or("?");
                            let edits: Vec<String> = p
                                .get("edits")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|e| e.as_str().map(|s| s.trim().to_string()))
                                        .filter(|s| !s.is_empty())
                                        .collect()
                                })
                                .unwrap_or_default();
                            let desc = if edits.is_empty() {
                                "未登记裁剪/缩放细节，请核对".to_string()
                            } else {
                                edits.join(", ")
                            };
                            ev.photo_edits.push(format!("{file} panel {lbl}: {desc}"));
                        }
                    }
                }
                let category = if panel_cats.is_empty() {
                    kind.to_string()
                } else {
                    let cats: Vec<_> = panel_cats.into_iter().collect();
                    format!("{kind}（面板：{}）", cats.join(", "))
                };

                let mut ai_roles = Vec::new();
                let mut ai_models = Vec::new();
                if let Some(ai_obj) = fig.get("ai_used").and_then(|v| v.as_object()) {
                    if ai_obj.get("generative_pixels").and_then(|v| v.as_bool()) == Some(true) {
                        has_gen = true;
                    }
                    if let Some(arr) = ai_obj.get("roles").and_then(|v| v.as_array()) {
                        ai_roles = arr
                            .iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect();
                    }
                    if let Some(arr) = ai_obj.get("models").and_then(|v| v.as_array()) {
                        ai_models = arr
                            .iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect();
                    }
                }

                let mut inputs_total = 0usize;
                let mut inputs_hashed = 0usize;
                if let Some(inputs) = fig.get("inputs").and_then(|v| v.as_array()) {
                    for inp in inputs {
                        if let Some(path_s) = inp.as_str() {
                            inputs_total += 1;
                            ev.raw_inputs.push((file.clone(), path_s.to_string(), String::new()));
                        } else if let Some(obj) = inp.as_object() {
                            if let Some(path_s) = obj.get("path").and_then(|v| v.as_str()) {
                                inputs_total += 1;
                                let sha = obj.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
                                if !sha.is_empty() {
                                    inputs_hashed += 1;
                                }
                                ev.raw_inputs.push((file.clone(), path_s.to_string(), sha.to_string()));
                            }
                        }
                    }
                }
                let inputs_summary = if inputs_total == 0 {
                    "未登记".to_string()
                } else {
                    format!("{inputs_total} 个（{inputs_hashed} 个含 SHA-256）")
                };

                let source_data = fig
                    .get("source_data")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim_start_matches("./").to_string())
                    .unwrap_or_default();
                if !source_data.is_empty() && is_safe_rel(&source_data) {
                    ev.source_data_paths.insert(source_data.clone());
                }

                if let Some(script) = fig.get("script").and_then(|v| v.as_str()) {
                    if !script.trim().is_empty() {
                        ev.scripts.insert(script.trim_start_matches("./").to_string());
                    }
                }

                let decisions_summary = fig
                    .get("decisions")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .take(3)
                            .filter_map(|d| d.as_object())
                            .map(|d| {
                                let t = d.get("topic").and_then(|v| v.as_str()).unwrap_or("");
                                let v = d.get("decision").and_then(|v| v.as_str()).unwrap_or("");
                                format!("{t}: {v}")
                            })
                            .collect::<Vec<_>>()
                            .join("；")
                    })
                    .unwrap_or_default();

                if let Some(sw) = fig.get("software").and_then(|v| v.as_object()) {
                    if let Some(py) = sw.get("python").and_then(|v| v.as_str()) {
                        let pkgs = sw
                            .get("packages")
                            .and_then(|v| v.as_object())
                            .map(|m| {
                                ["matplotlib", "numpy", "scipy", "pandas"]
                                    .iter()
                                    .filter_map(|k| m.get(*k).and_then(|v| v.as_str()).map(|ver| format!("{k} {ver}")))
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            })
                            .unwrap_or_default();
                        if pkgs.is_empty() {
                            ev.software.insert(format!("Python {py}"));
                        } else {
                            ev.software.insert(format!("Python {py} ({pkgs})"));
                        }
                    }
                    if let Some(orig) = sw.get("origin").and_then(|v| v.as_str()) {
                        if !orig.trim().is_empty() {
                            ev.software.insert(format!("Origin {orig}"));
                        }
                    }
                }

                ev.rows.push(FigureRow {
                    file,
                    category,
                    generative_ai: has_gen,
                    generative_note: if has_gen {
                        "有（须按期刊政策披露）".to_string()
                    } else {
                        "无（0%）".to_string()
                    },
                    inputs_summary,
                    source_data: if source_data.is_empty() { "—".to_string() } else { source_data },
                    decisions_summary: if decisions_summary.is_empty() {
                        "—".to_string()
                    } else {
                        decisions_summary
                    },
                    ai_roles,
                    ai_models,
                });
            }
        }
    }

    // 2. figures/*/render.json + figure.json（示意图）
    let fig_root = root.join("figures");
    if let Ok(entries) = fs::read_dir(&fig_root) {
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir() && p.join("render.json").is_file())
            .collect();
        dirs.sort();
        for dir in dirs {
            let rel_dir = norm_rel(root, &dir);
            let spec = read_json(&dir.join("figure.json"));
            let mut ai_models = Vec::new();
            if let Some(els) = spec.as_ref().and_then(|s| s.get("elements")).and_then(|v| v.as_array()) {
                for el in els.iter().filter_map(|v| v.as_object()) {
                    if let Some(src) = el.get("source").and_then(|v| v.as_object()) {
                        if src.get("kind").and_then(|v| v.as_str()) == Some("image-model") {
                            let m = src.get("model").and_then(|v| v.as_str()).unwrap_or("unknown");
                            ai_models.push(m.to_string());
                        }
                    }
                }
            }
            let has_gen = !ai_models.is_empty();
            // 若 manifest 已登记同目录 schematic，只补标 AI 像素状态而不重复列行
            let prefix = format!("{rel_dir}/");
            if let Some(existing) = ev.rows.iter_mut().find(|r| r.file.starts_with(&prefix)) {
                if has_gen {
                    existing.generative_ai = true;
                    existing.generative_note = format!("有 {} 处（{}）", ai_models.len(), ai_models.join(", "));
                }
                continue;
            }
            ev.rows.push(FigureRow {
                file: rel_dir,
                category: "schematic（图纸）".to_string(),
                generative_ai: has_gen,
                generative_note: if has_gen {
                    format!("有 {} 处（{}）", ai_models.len(), ai_models.join(", "))
                } else {
                    "无（纯矢量/3D 零 AI）".to_string()
                },
                inputs_summary: "图纸 figure.json".to_string(),
                source_data: "—".to_string(),
                decisions_summary: "—".to_string(),
                ai_roles: Vec::new(),
                ai_models,
            });
        }
    }

    // 3. blender-manifest.json（零 AI 像素 3D 素材）
    let mut blenders = Vec::new();
    find_blender_manifests(root, root, &mut blenders);
    for bp in blenders {
        let Some(val) = read_json(&bp) else {
            continue;
        };
        if let Some(ver) = val
            .get("blender_version")
            .or_else(|| val.get("version"))
            .and_then(|v| v.as_str())
        {
            if !ver.trim().is_empty() {
                ev.software.insert(format!("Blender {ver}"));
            }
        }
        let has_gen = val.get("generative_ai_pixels").and_then(|v| v.as_bool()) == Some(true);
        ev.rows.push(FigureRow {
            file: norm_rel(root, &bp),
            category: "3D 素材（Blender）".to_string(),
            generative_ai: has_gen,
            generative_note: if has_gen { "有".to_string() } else { "无（0%）".to_string() },
            inputs_summary: "脚本与 .blend".to_string(),
            source_data: "—".to_string(),
            decisions_summary: "—".to_string(),
            ai_roles: Vec::new(),
            ai_models: Vec::new(),
        });
    }

    ev
}

fn md_cell(s: &str) -> String {
    s.replace('|', "\\|").replace('\n', " ")
}

fn html_esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// 供 `research_export` 追加到 AI 使用声明草稿末尾的图级合规段落；项目无图表登记时返回 None。
pub(crate) fn render_figure_compliance_markdown(root: &Path) -> Option<String> {
    let ev = collect_evidence(root);
    if ev.rows.is_empty() {
        return None;
    }
    let any_gen = ev.rows.iter().any(|r| r.generative_ai);
    let mut out = String::from(
        "\n## 图表与图像合规明细（按图汇总）\n\n\
         | 图文件 | 类别 / 面板来源 | 生成式 AI 像素 | 原始输入指纹 | 源数据表 | 人工科学决策 |\n\
         |---|---|---|---|---|---|\n",
    );
    for r in &ev.rows {
        out.push_str(&format!(
            "| `{}` | {} | {} | {} | `{}` | {} |\n",
            md_cell(&r.file),
            md_cell(&r.category),
            md_cell(&r.generative_note),
            md_cell(&r.inputs_summary),
            md_cell(&r.source_data),
            md_cell(&r.decisions_summary),
        ));
    }

    let fig_ai: Vec<String> = ev
        .rows
        .iter()
        .filter(|r| !r.ai_roles.is_empty() || !r.ai_models.is_empty())
        .map(|r| {
            let roles = if r.ai_roles.is_empty() { "—".to_string() } else { r.ai_roles.join(", ") };
            let models = if r.ai_models.is_empty() { "—".to_string() } else { r.ai_models.join(", ") };
            format!(
                "- `{}`：环节 `{}`，模型 `{}`，生成式像素 `{}`",
                r.file,
                roles,
                models,
                if r.generative_ai { "是" } else { "否" }
            )
        })
        .collect();
    if !fig_ai.is_empty() {
        out.push_str("\n### 逐图 AI 参与记录\n\n");
        for line in fig_ai {
            out.push_str(&line);
            out.push('\n');
        }
    }

    let sw_zh = if ev.software.is_empty() {
        "项目登记的可复现出图脚本（请核对具体软件版本）".to_string()
    } else {
        ev.software.iter().cloned().collect::<Vec<_>>().join("；")
    };
    let sw_en = if ev.software.is_empty() {
        "the documented reproducible plotting scripts (verify software versions)".to_string()
    } else {
        ev.software.iter().cloned().collect::<Vec<_>>().join("; ")
    };
    let gen_zh = if any_gen {
        "上表标有生成式 AI 图像元素的非数据面板须按目标期刊政策逐项披露，不得用于实验数据图或实拍显微照片。"
    } else {
        "成品图表未包含任何生成式 AI 生成或篡改的实验数据与图像像素。"
    };
    let gen_en = if any_gen {
        "Non-data panels flagged above as containing generative AI elements must be disclosed according to journal policy and are not used for experimental data or microscopy."
    } else {
        "No generative AI tools were used to generate, alter, or manipulate experimental data or image pixels in the final figures."
    };

    out.push_str(&format!(
        "\n## 方法部分绘图与图像处理说明草稿\n\n\
         ### 中文\n\n本研究图表使用 {sw_zh} 通过可复现脚本制作。关键数据处理参数与科学判断均由作者确认并记录于 `figures/manifest.json`。{gen_zh}\n"
    ));
    if !ev.photo_edits.is_empty() {
        out.push_str(&format!(
            "实拍/显微面板仅进行了有记录的整体处理：{}。\n",
            ev.photo_edits.join("；")
        ));
    }
    out.push_str(&format!(
        "\n### English\n\nFigures were generated using reproducible scripts with {sw_en}. Key processing parameters and scientific decisions were confirmed by the authors and logged in `figures/manifest.json`. {gen_en}\n"
    ));
    if !ev.photo_edits.is_empty() {
        out.push_str(&format!(
            "Photographic/microscopy panels underwent only logged global adjustments or cropping: {}.\n",
            ev.photo_edits.join("; ")
        ));
    }

    let sd_zh = if ev.source_data_paths.is_empty() {
        "（尚未导出逐面板 Source Data 表，投稿前可用 `fig_evidence.py source-data` 补齐。）".to_string()
    } else {
        format!(
            "配套期刊格式源数据表（共 {} 份）已随项目与复现包归档。",
            ev.source_data_paths.len()
        )
    };
    let sd_en = if ev.source_data_paths.is_empty() {
        " (Source Data workbooks have not yet been exported.)".to_string()
    } else {
        format!(
            " Source Data workbooks ({} file(s), organized by figure and panel) are archived for submission.",
            ev.source_data_paths.len()
        )
    };
    out.push_str(&format!(
        "\n## 代码与源数据可用性声明草稿\n\n\
         - **中文**：用于复现本文数据图的脚本（共 {} 个）与原始输入数据 SHA-256 指纹清单（共 {} 条）已随项目留档。{sd_zh}\n\
         - **English**: Reproducible plotting scripts ({} file(s)) and raw-input SHA-256 checksums ({} entry/entries) are archived with this study.{sd_en}\n",
        ev.scripts.len(),
        ev.raw_inputs.len(),
        ev.scripts.len(),
        ev.raw_inputs.len(),
    ));
    Some(out)
}

/// 供 `research_export` 追加到 HTML 研究过程报告的图表溯源表；无图表登记时返回 None。
pub(crate) fn render_figure_evidence_html(root: &Path) -> Option<String> {
    let ev = collect_evidence(root);
    if ev.rows.is_empty() {
        return None;
    }
    let mut html = String::from(
        "<h2>图表溯源与图像合规明细</h2>\
         <table><tr><th>图文件</th><th>类别 / 面板来源</th><th>生成式 AI 像素</th><th>原始输入指纹</th><th>源数据表</th><th>人工科学决策</th></tr>",
    );
    for r in &ev.rows {
        html.push_str(&format!(
            "<tr><td><code>{}</code></td><td>{}</td><td>{}</td><td>{}</td><td><code>{}</code></td><td>{}</td></tr>",
            html_esc(&r.file),
            html_esc(&r.category),
            html_esc(&r.generative_note),
            html_esc(&r.inputs_summary),
            html_esc(&r.source_data),
            html_esc(&r.decisions_summary),
        ));
    }
    html.push_str("</table>");
    Some(html)
}

/// 供 `research_export::write_repro_pack` 额外纳入复现包的图级合规与 Source Data 文件（均做路径穿越保护）。
pub(crate) fn extra_repro_pack_files(root: &Path) -> Vec<String> {
    let mut set = BTreeSet::new();
    for rel in [
        "figures/style-profile.json",
        "figures/group-style.mplstyle",
        "figures/sources.md",
        "figures/README.md",
    ] {
        if root.join(rel).is_file() {
            set.insert(rel.to_string());
        }
    }
    // 示意图图纸与渲染记录
    if let Ok(entries) = fs::read_dir(root.join("figures")) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            for name in ["figure.json", "render.json"] {
                let f = p.join(name);
                if f.is_file() {
                    set.insert(norm_rel(root, &f));
                }
            }
        }
    }
    // Blender 3D 清单
    let mut blenders = Vec::new();
    find_blender_manifests(root, root, &mut blenders);
    for bp in blenders {
        set.insert(norm_rel(root, &bp));
    }
    // manifest 中登记的期刊 Source Data 工作簿（如 .xlsx / .csv）
    let ev = collect_evidence(root);
    for sd in ev.source_data_paths {
        if is_safe_rel(&sd) && root.join(&sd).is_file() {
            set.insert(sd);
        }
    }
    set.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ccode-fig-ev-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("figures/fig1")).unwrap();
        dir
    }

    #[test]
    fn empty_project_returns_none_for_figure_sections() {
        let dir = std::env::temp_dir().join(format!("ccode-fig-ev-empty-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        assert!(render_figure_compliance_markdown(&dir).is_none());
        assert!(render_figure_evidence_html(&dir).is_none());
        assert!(extra_repro_pack_files(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn aggregates_manifest_schematic_blender_and_source_data() {
        let root = temp_root("full");
        fs::create_dir_all(root.join("figures/source-data")).unwrap();
        fs::write(root.join("figures/source-data/fig5.xlsx"), b"PK\x03\x04fake-xlsx").unwrap();
        fs::write(root.join("figures/style-profile.json"), r#"{"theme":{}}"#).unwrap();
        fs::write(
            root.join("figures/manifest.json"),
            r#"{
              "figures": [
                {
                  "file": "figures/fig5.svg",
                  "script": "figures/plot_fig5.py",
                  "kind": "data",
                  "inputs": [{"path": "data/xanes.csv", "sha256": "abcdef123456"}],
                  "decisions": [{"topic": "拟合区间", "decision": "2468-2480 eV", "reason": "避开边前噪声"}],
                  "panels": [
                    {"label": "a", "category": "data"},
                    {"label": "b", "category": "photo", "edits": ["global contrast", "crop [0,0,500,500]"]}
                  ],
                  "source_data": "figures/source-data/fig5.xlsx",
                  "software": {"python": "3.12.1", "packages": {"matplotlib": "3.9.0", "numpy": "2.0.0"}},
                  "ai_used": {"roles": ["plotting_script"], "models": ["claude-opus-4"], "generative_pixels": false}
                }
              ]
            }"#,
        )
        .unwrap();
        fs::write(root.join("figures/fig1/render.json"), r#"{"outputs":{}}"#).unwrap();
        fs::write(root.join("figures/fig1/figure.json"), r#"{"name":"fig1","elements":[]}"#).unwrap();
        fs::write(
            root.join("figures/blender-manifest.json"),
            r#"{"blender_version":"5.1.0","generative_ai_pixels":false}"#,
        )
        .unwrap();

        let md = render_figure_compliance_markdown(&root).unwrap();
        assert!(md.contains("figures/fig5.svg"));
        assert!(md.contains("无（0%）"));
        assert!(md.contains("Python 3.12.1 (matplotlib 3.9.0, numpy 2.0.0)"));
        assert!(md.contains("Blender 5.1.0"));
        assert!(md.contains("crop [0,0,500,500]"));
        assert!(md.contains("figures/source-data/fig5.xlsx"));
        assert!(md.contains("claude-opus-4"));
        assert!(md.contains("No generative AI tools were used"));

        let html = render_figure_evidence_html(&root).unwrap();
        assert!(html.contains("图表溯源与图像合规明细"));
        assert!(html.contains("figures/fig5.svg"));

        let extras = extra_repro_pack_files(&root);
        assert!(extras.contains(&"figures/source-data/fig5.xlsx".to_string()));
        assert!(extras.contains(&"figures/style-profile.json".to_string()));
        assert!(extras.contains(&"figures/fig1/figure.json".to_string()));
        assert!(extras.contains(&"figures/blender-manifest.json".to_string()));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_parent_traversal_in_source_data() {
        let root = temp_root("trav");
        fs::write(
            root.join("figures/manifest.json"),
            r#"{"figures":[{"file":"figures/fig1.svg","source_data":"../secret.xlsx"}]}"#,
        )
        .unwrap();
        let extras = extra_repro_pack_files(&root);
        assert!(!extras.iter().any(|p| p.contains("secret")));
        let _ = fs::remove_dir_all(&root);
    }
}
