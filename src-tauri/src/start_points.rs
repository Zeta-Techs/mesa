//! 手上已有材料、从中间某一步做起的项目：起点前面那几步算「手上已有」，不当成没开始。
//! 读的是项目设定里的那一行（前端 src/start-points.ts 写入）；只影响给人和 AI 看的进展，不参与流程判定。

use std::collections::BTreeMap;

use crate::projects::StepDto;

const KEY: &str = "从哪步做起";

/// 会问「手上已有什么」的内置模板（名称、各步工作区名）；与前端 pipeline-presets.ts 同口径，
/// `tests/fixtures/mirror-contracts.json` 的 startFlows / startCovered 两端共读对账。
pub(crate) const START_FLOWS: &[(&str, &[&str])] = &[
    ("英文综述", &["lit-search", "lit-notes", "outline", "draft", "polish"]),
    (
        "科研论文",
        &[
            "lit-survey-search",
            "lit-survey-gap",
            "exp-design",
            "exp-run",
            "exp-analysis",
            "paper-outline",
            "paper-draft",
            "research-paper-polish",
        ],
    ),
    (
        "毕业论文",
        &[
            "lit-search",
            "lit-notes",
            "proposal",
            "methodology",
            "thesis-exp-run",
            "thesis-exp-analysis",
            "thesis-draft",
            "thesis-final",
        ],
    ),
];

/// 撞名时工作区名会加 -2、-3
fn same_workspace(actual: &str, wanted: &str) -> bool {
    actual == wanted
        || actual
            .strip_prefix(wanted)
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// 「科研论文从哪步做起：「结果分析」。…」→（模板名，步骤名）
fn chosen_start(line: &str) -> Option<(&str, &str)> {
    let (template, rest) = line.trim().split_once(KEY)?;
    let rest = rest.strip_prefix('：').or_else(|| rest.strip_prefix(':'))?;
    let (step, _) = rest.trim_start().strip_prefix('「')?.split_once('」')?;
    (!template.is_empty() && !step.is_empty()).then_some((template, step))
}

/// 手上已有材料、不用做的步骤 → 它们从哪一步做起（都是 0 起的序号）
pub(crate) fn covered_by_start(steps: &[StepDto], settings: &[String]) -> BTreeMap<usize, usize> {
    let mut covered = BTreeMap::new();
    for (template, step_name) in settings.iter().filter_map(|line| chosen_start(line)) {
        let Some((_, flow)) = START_FLOWS.iter().find(|(name, _)| *name == template) else {
            continue;
        };
        let own_index = |step: &StepDto| flow.iter().position(|w| same_workspace(&step.workspace_name, w));
        let Some((at, own)) = steps
            .iter()
            .enumerate()
            .filter(|(_, step)| step.name == step_name)
            .find_map(|(i, step)| Some((i, own_index(step)?)))
        else {
            continue;
        };
        // 同一套模板的步骤是连着加进来的：往前走到不属于它的那步为止
        for i in (0..at).rev() {
            if own_index(&steps[i]).is_none_or(|k| k >= own) {
                break;
            }
            covered.insert(i, at);
        }
    }
    covered
}
