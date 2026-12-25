//! CLI 路径漂移只读自检：报告常用命令的安装位置是否缺失、是否存在多份副本，不改任何 CLI 配置。

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliDriftItem {
    pub binary: String,
    pub status: String,
    pub resolved_path: Option<String>,
    pub candidates: Vec<String>,
    pub note: String,
}

/// 只读 CLI 路径漂移诊断（不改任何 CLI 配置文件，只报告可信安装位置是否搬家或出现多副本冲突）
pub(super) fn diagnose_cli_path_drift() -> Vec<CliDriftItem> {
    let binaries = ["codex", "claude", "gemini", "git", "python", "ssh"];
    let mut out = Vec::with_capacity(binaries.len());
    for bin in binaries {
        let (primary, candidates) = if bin == "python" {
            let primary = crate::dep_check::usable_python();
            let candidates = primary.iter().cloned().collect::<Vec<_>>();
            (primary, candidates)
        } else {
            (crate::agents::resolve_binary(bin), crate::agents::resolve_binary_all(bin))
        };
        let all: Vec<String> = candidates
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        let (status, note) = match (&primary, all.len()) {
            (None, _) => (
                "missing".to_string(),
                format!("未在可信路径中找到 {bin}（只读诊断，未修改任何配置）"),
            ),
            (Some(p), n) if n > 1 => (
                "multi_install_drift".to_string(),
                format!(
                    "检测到 {n} 份 {bin} 安装副本（当前解析优先 {}），若刚升级过工具请留意版本漂移",
                    p.display()
                ),
            ),
            (Some(p), _) => ("ok".to_string(), format!("定位清晰：{}", p.display())),
        };
        out.push(CliDriftItem {
            binary: bin.to_string(),
            status,
            resolved_path: primary.map(|p| p.to_string_lossy().into_owned()),
            candidates: all,
            note,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::diagnose_cli_path_drift;

    #[test]
    fn reports_every_known_binary_with_a_status() {
        let items = diagnose_cli_path_drift();
        let names: Vec<&str> = items.iter().map(|i| i.binary.as_str()).collect();
        assert_eq!(names, ["codex", "claude", "gemini", "git", "python", "ssh"]);
        for item in &items {
            assert!(matches!(item.status.as_str(), "ok" | "missing" | "multi_install_drift"));
            assert_eq!(item.status == "missing", item.resolved_path.is_none());
        }
    }
}
