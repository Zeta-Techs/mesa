//! 前后端双端镜像纯逻辑共读对账测试（读取 `../tests/fixtures/mirror-contracts.json`）。

use serde::Deserialize;
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MirrorContracts {
    collapse_cr: Vec<CollapseCrCase>,
    cite_keys: Vec<CiteKeysCase>,
    routine_failures: Vec<RoutineFailureCase>,
    param_problems: Vec<ParamProblemCase>,
    short_step_names: Vec<ShortStepCase>,
    member_avatars: Vec<MemberAvatarCase>,
    step_kind_orders: Vec<StepKindOrderCase>,
    lit_watch_filter: Vec<LitWatchFilterCase>,
    reader_reuse_keys: Vec<ReaderReuseKeyCase>,
    image_gen_directives: Vec<ImageGenDirectiveCase>,
    launch_packs: Vec<LaunchPackCase>,
    peer_notices: Vec<LaunchPackCase>,
    pricing_entries: Vec<PricingEntryCase>,
    probe_ranks: Vec<ProbeRankCase>,
    caps_context: Vec<CapsContextCase>,
    start_flows: Vec<StartFlowCase>,
    start_covered: Vec<StartCoveredCase>,
}

#[derive(Deserialize)]
struct StartFlowCase {
    template: String,
    workspaces: Vec<String>,
}

#[derive(Deserialize)]
struct StartCoveredCase {
    note: String,
    /// （步骤名，工作区名）
    steps: Vec<(String, String)>,
    settings: Vec<String>,
    covered: Vec<usize>,
}

#[derive(Deserialize)]
struct CollapseCrCase {
    input: String,
    expect: String,
}

#[derive(Deserialize)]
struct CiteKeysCase {
    text: String,
    keys: Vec<String>,
}

#[derive(Deserialize)]
struct RoutineFailureCase {
    message: String,
    routine: bool,
}

#[derive(Deserialize)]
struct ParamProblemCase {
    kind: String,
    value: String,
    ok: bool,
}

#[derive(Deserialize)]
struct ShortStepCase {
    name: String,
    short: String,
}

#[derive(Deserialize)]
struct MemberAvatarCase {
    steps: Vec<String>,
    avatars: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepKindOrderCase {
    step_kind: String,
    classify: String,
}

#[derive(Deserialize)]
struct LitWatchFilterCase {
    metrics: Option<crate::journal_metrics::JournalMetricsDto>,
    filter: crate::projects::LitWatchFilterDto,
    pass: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReaderReuseKeyCase {
    project_root: String,
    pdf_path: String,
}

#[derive(Deserialize)]
struct ImageGenDirectiveCase {
    models: Vec<String>,
    edit: bool,
    said: String,
}

#[derive(Deserialize)]
struct LaunchPackCase {
    raw: String,
    said: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PricingEntryCase {
    key: String,
    raw: serde_json::Value,
    ok: bool,
    #[serde(default)]
    cny: bool,
    #[serde(default)]
    input: f64,
    #[serde(default)]
    output: f64,
    #[serde(default)]
    cache_read: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeRankCase {
    id: String,
    status: String,
    catalog_slot: Option<String>,
    slot: String,
    rank: u8,
}

#[derive(Deserialize)]
struct CapsContextCase {
    context: String,
    ok: bool,
    #[serde(default)]
    value: Option<i64>,
}

#[test]
fn shared_mirror_contracts_match_frontend() {
    let raw = std::fs::read_to_string("../tests/fixtures/mirror-contracts.json")
        .expect("read mirror-contracts.json");
    let doc: MirrorContracts = serde_json::from_str(&raw).expect("parse mirror-contracts.json");

    for c in &doc.collapse_cr {
        assert_eq!(crate::updater::collapse_cr(&c.input), c.expect);
    }

    for c in &doc.cite_keys {
        let expected: BTreeSet<String> = c.keys.iter().cloned().collect();
        assert_eq!(crate::citation::extract_cite_keys(&c.text), expected, "{}", c.text);
    }

    for c in &doc.routine_failures {
        assert_eq!(
            crate::project_assistant::is_routine_failure(&c.message),
            c.routine,
            "{}",
            c.message
        );
    }

    for c in &doc.param_problems {
        assert_eq!(
            crate::projects::param_value_problem(&c.kind, &c.value).is_none(),
            c.ok,
            "{}:{}",
            c.kind,
            c.value
        );
    }

    for c in &doc.short_step_names {
        assert_eq!(crate::project_group::short_step_name(&c.name), c.short, "{}", c.name);
    }

    for c in &doc.member_avatars {
        let pairs: Vec<(String, String)> = c
            .steps
            .iter()
            .map(|full| (crate::project_group::short_step_name(full), full.clone()))
            .collect();
        assert_eq!(crate::project_group::assign_avatars(&pairs), c.avatars);
    }

    for c in &doc.step_kind_orders {
        assert_eq!(
            crate::delegation::classify_order_kind(&c.step_kind),
            c.classify,
            "{}",
            c.step_kind
        );
    }

    for c in &doc.lit_watch_filter {
        assert_eq!(
            crate::lit_watch::metrics_pass_filter(c.metrics.as_ref(), &c.filter),
            c.pass
        );
    }

    for c in &doc.reader_reuse_keys {
        let key = format!("reader:{}\n{}", c.project_root, c.pdf_path);
        assert_eq!(
            crate::runs::reader_pdf_of_key(&key).as_deref(),
            Some(c.pdf_path.as_str())
        );
    }

    for c in &doc.image_gen_directives {
        let named = if c.models.len() > 1 {
            format!("{} 各出一版对比", c.models.join("、"))
        } else {
            c.models[0].clone()
        };
        let verb = if c.edit { "改图" } else { "出图" };
        let full = format!(
            "使用 image-gen 技能{verb}（出图模型 {named}，用 $MESA_IMAGE_TOOL 出图工具）：\n{}",
            c.said
        );
        assert_eq!(crate::sessions::strip_image_gen_directive(&full), c.said);
        assert_eq!(crate::sessions::strip_mesa_launch_pack(&full), c.said);
    }

    for c in doc.launch_packs.iter().chain(&doc.peer_notices) {
        assert_eq!(crate::sessions::strip_mesa_launch_pack(&c.raw), c.said);
    }

    for c in &doc.pricing_entries {
        let res = crate::pricing::parse_entry(&c.key, &c.raw);
        assert_eq!(res.is_ok(), c.ok, "{}", c.key);
        if let Ok(price) = res {
            assert_eq!(price.cny, c.cny);
            assert!((price.input - c.input).abs() < 1e-9);
            assert!((price.output - c.output).abs() < 1e-9);
            assert_eq!(price.cache_read, c.cache_read);
        }
    }

    for c in &doc.probe_ranks {
        let slot = match c.slot.as_str() {
            "anthropic" => crate::gateway_store::Slot::Anthropic,
            "openai" => crate::gateway_store::Slot::Openai,
            "responses" => crate::gateway_store::Slot::Responses,
            "gemini" => crate::gateway_store::Slot::Gemini,
            _ => crate::gateway_store::Slot::Cursor,
        };
        let model = crate::profiles::GatewayModel {
            id: c.id.clone(),
            source: "fetched".into(),
            status: c.status.clone(),
            last_seen_at: None,
            catalog_slot: c.catalog_slot.clone(),
            temperature: None,
            top_p: None,
            max_output_tokens: None,
            reasoning_effort: None,
        };
        assert_eq!(
            crate::profile_validation::probe_candidate_rank(&model, slot),
            c.rank,
            "{}@{}",
            c.id,
            c.slot
        );
    }

    for c in &doc.caps_context {
        let parsed = c.context.trim().parse::<i64>().expect("parse i64");
        let mut dto = crate::model_registry::ModelCapsOverrideDto {
            prefix: "demo-model".into(),
            thinking: None,
            context: Some(parsed),
            output: None,
            vision: None,
            api_backend: None,
        };
        let res = crate::model_registry::validate_override(&mut dto);
        assert_eq!(res.is_ok(), c.ok, "{}", c.context);
        if c.ok {
            assert_eq!(dto.context, c.value);
        }
    }

    let flows: Vec<(String, Vec<String>)> = crate::start_points::START_FLOWS
        .iter()
        .map(|(name, own)| (name.to_string(), own.iter().map(|w| w.to_string()).collect()))
        .collect();
    assert_eq!(flows, doc.start_flows.into_iter().map(|f| (f.template, f.workspaces)).collect::<Vec<_>>());
    for c in &doc.start_covered {
        let steps: Vec<crate::projects::StepDto> = c
            .steps
            .iter()
            .map(|(name, workspace_name)| crate::projects::StepDto {
                name: name.clone(),
                workspace_name: workspace_name.clone(),
                ..Default::default()
            })
            .collect();
        let covered: Vec<usize> = crate::start_points::covered_by_start(&steps, &c.settings).into_keys().collect();
        assert_eq!(covered, c.covered, "{}", c.note);
    }
}
