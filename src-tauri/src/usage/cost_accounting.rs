//! 用量统计、多栏协作桌与任务会话的统一费用拆账（R15 · V15A / V15B，关闭 M10）：
//! - 与统计页（`UsageCardsDto` / `build_stats_filtered`）共用同一条定价链（用户 `pricing.json` > 公共能力库 > 内置表）与汇率；
//! - 严格区分三类范围：
//!   1. **官方订阅额度内**（`official != 0`）：只统计 token 与会话数，不计入按量 API 美元花费；
//!   2. **按量已计价 API**（`official == 0 && internal == 0` 且命中定价表）：按模型精确累计 `api_cost_usd` / `api_cost_cny`；
//!   3. **未知计价范围**（`official == 0 && internal == 0` 且缺价格）：记录 `unpriced_models` 与 `api_unpriced_tokens`，
//!      标记 `cost_partial = true` 及 `pricing_completeness`（`partial_unknown` / `all_unknown`），**绝不把缺价格当作 `$0.00` 免费**；
//! - 供协作桌预算护栏、会话状态栏与任务摘要对账使用。

use super::{
    cost_of, full_price_of, pricing_table_and_rate, usage_db, PriceChain, SessionUsageDto, TokenAcc,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CostAccountingSummaryDto {
    /// 按量计费（非官方订阅、非内部无头）且命中定价表的累计美元金额；无任何已计价按量行时为 None（绝不用 0.0 冒充未知价格）
    pub api_cost_usd: Option<f64>,
    pub api_cost_cny: Option<f64>,
    pub rate_usd_cny: f64,
    /// 是否存在缺少定价的按量 API 用量（费用应标注 ≥ 或「价格未知」）
    pub cost_partial: bool,
    /// complete | partial_unknown | all_unknown | subscription_only | empty
    pub pricing_completeness: String,
    /// 官方订阅账号（`official != 0`）的输入+输出 token（与统计页 `UsageCardsDto.official_tokens` 同口径）
    pub official_tokens: u64,
    /// 官方订阅账号含缓存读写的全量 token
    pub official_all_tokens: u64,
    pub official_sessions: usize,
    /// 按量已计价模型的输入+输出 token
    pub api_priced_tokens: u64,
    /// 按量但缺少价格模型的输入+输出 token
    pub api_unpriced_tokens: u64,
    /// 缺少价格的按量模型清单（排序去重）
    pub unpriced_models: Vec<String>,
}

/// 按指定定价链聚合单个会话的用量（分离官方订阅与按量 API，并标记缺价格 `cost_partial`）。
pub(super) fn session_usage_with_chain(
    conn: &Connection,
    agent: &str,
    session_id: &str,
    pricing: &PriceChain,
) -> Result<SessionUsageDto, String> {
    let mut stmt = conn
        .prepare(
            "SELECT model, official, internal, SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(cache_write_1h)
             FROM usage_daily WHERE agent = ?1 AND session_id = ?2 GROUP BY model, official, internal",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![agent, session_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)? != 0,
                r.get::<_, i64>(2)? != 0,
                r.get::<_, i64>(3)?.max(0) as u64,
                r.get::<_, i64>(4)?.max(0) as u64,
                r.get::<_, i64>(5)?.max(0) as u64,
                r.get::<_, i64>(6)?.max(0) as u64,
                r.get::<_, i64>(7)?.max(0) as u64,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut out = SessionUsageDto::default();
    for row in rows {
        let (model, is_official, is_internal, i, o, cr, cw, cw1h) =
            row.map_err(|e| e.to_string())?;
        out.input += i;
        out.output += o;
        out.cache_read += cr;
        out.cache_write += cw;
        if is_internal {
            continue;
        }
        if is_official {
            out.official_tokens += i + o;
            continue;
        }
        let has_tokens = (i + o + cr + cw) > 0;
        if let Some(price) = full_price_of(&model, pricing) {
            out.priced = true;
            out.cost_usd += cost_of(
                &TokenAcc {
                    input: i,
                    output: o,
                    cache_read: cr,
                    cache_write: cw,
                    cache_write_1h: cw1h,
                },
                price,
            );
        } else if has_tokens {
            out.cost_partial = true;
        }
    }
    Ok(out)
}

/// 聚合一组会话（协作桌多栏或任务关联会话）的完整费用拆账（与统计页同口径，测试可注入内存库与自定义定价链）。
pub(super) fn sessions_cost_summary_from(
    conn: &Connection,
    sessions: &[(String, String)],
    pricing: &PriceChain,
    rate_usd_cny: f64,
) -> Result<CostAccountingSummaryDto, String> {
    let mut seen_pairs: HashSet<(&str, &str)> = HashSet::new();
    let mut priced_sum = 0.0_f64;
    let mut has_priced_api = false;
    let mut official_tokens = 0_u64;
    let mut official_all_tokens = 0_u64;
    let mut official_session_set: HashSet<(String, String)> = HashSet::new();
    let mut api_priced_tokens = 0_u64;
    let mut api_unpriced_tokens = 0_u64;
    let mut unpriced_models_set: BTreeSet<String> = BTreeSet::new();
    let mut any_non_internal_row = false;

    let mut stmt = conn
        .prepare(
            "SELECT model, official, internal, SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(cache_write_1h)
             FROM usage_daily WHERE agent = ?1 AND session_id = ?2 GROUP BY model, official, internal",
        )
        .map_err(|e| e.to_string())?;

    for (agent, sid) in sessions {
        let a = agent.trim();
        let s = sid.trim();
        if a.is_empty() || s.is_empty() || !seen_pairs.insert((a, s)) {
            continue;
        }
        let rows = stmt
            .query_map(params![a, s], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)? != 0,
                    r.get::<_, i64>(2)? != 0,
                    r.get::<_, i64>(3)?.max(0) as u64,
                    r.get::<_, i64>(4)?.max(0) as u64,
                    r.get::<_, i64>(5)?.max(0) as u64,
                    r.get::<_, i64>(6)?.max(0) as u64,
                    r.get::<_, i64>(7)?.max(0) as u64,
                ))
            })
            .map_err(|e| e.to_string())?;

        for row in rows {
            let (model, is_official, is_internal, i, o, cr, cw, cw1h) =
                row.map_err(|e| e.to_string())?;
            if is_internal {
                continue;
            }
            let total_all = i + o + cr + cw;
            if total_all == 0 {
                continue;
            }
            any_non_internal_row = true;
            if is_official {
                official_tokens += i + o;
                official_all_tokens += total_all;
                official_session_set.insert((a.to_string(), s.to_string()));
                continue;
            }
            if let Some(price) = full_price_of(&model, pricing) {
                has_priced_api = true;
                api_priced_tokens += i + o;
                priced_sum += cost_of(
                    &TokenAcc {
                        input: i,
                        output: o,
                        cache_read: cr,
                        cache_write: cw,
                        cache_write_1h: cw1h,
                    },
                    price,
                );
            } else {
                api_unpriced_tokens += i + o;
                if !model.trim().is_empty() {
                    unpriced_models_set.insert(model);
                }
            }
        }
    }

    let cost_partial = !unpriced_models_set.is_empty() || api_unpriced_tokens > 0;
    let pricing_completeness = if !any_non_internal_row {
        "empty"
    } else if !has_priced_api && !cost_partial && official_all_tokens > 0 {
        "subscription_only"
    } else if has_priced_api && !cost_partial {
        "complete"
    } else if has_priced_api && cost_partial {
        "partial_unknown"
    } else {
        "all_unknown"
    }
    .to_string();

    let api_cost_usd = has_priced_api.then_some(priced_sum);
    let effective_rate = if rate_usd_cny.is_finite() && rate_usd_cny > 0.0 {
        rate_usd_cny
    } else {
        7.2
    };
    let api_cost_cny = api_cost_usd.map(|u| u * effective_rate);

    Ok(CostAccountingSummaryDto {
        api_cost_usd,
        api_cost_cny,
        rate_usd_cny: effective_rate,
        cost_partial,
        pricing_completeness,
        official_tokens,
        official_all_tokens,
        official_sessions: official_session_set.len(),
        api_priced_tokens,
        api_unpriced_tokens,
        unpriced_models: unpriced_models_set.into_iter().collect(),
    })
}

/// 从已有用量索引直接生成多会话费用拆账（加载用户 `pricing.json` 与汇率，不触发全量会话重扫）。
pub(crate) fn sessions_cost_summary_cached(
    sessions: &[(String, String)],
) -> Option<CostAccountingSummaryDto> {
    if sessions.is_empty() {
        return None;
    }
    let conn = usage_db().ok()?;
    let (chain, rate) = pricing_table_and_rate();
    sessions_cost_summary_from(&conn, sessions, &chain, rate).ok()
}

#[tauri::command]
pub async fn summarize_sessions_cost(
    sessions: Vec<(String, String)>,
) -> Result<CostAccountingSummaryDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = usage_db()?;
        let (chain, rate) = pricing_table_and_rate();
        sessions_cost_summary_from(&conn, &sessions, &chain, rate)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage::{build_stats_filtered, ensure_usage_schema, load_pricing, load_rate_with, StoredUsageRow};

    #[test]
    fn r15_v15a_v15b_mixed_runs_reconcile_between_stats_and_desk_and_missing_price_never_free() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_usage_schema(&conn).unwrap();

        // 创建含自定义模型定价与汇率 7.35 的临时 pricing.json
        let tmp_dir =
            std::env::temp_dir().join(format!("mesa-r15-pricing-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let pricing_file = tmp_dir.join("pricing.json");
        std::fs::write(
            &pricing_file,
            r#"{"_rate": 7.35, "lab-custom-pro": {"input": 4.0, "output": 12.0}}"#,
        )
        .unwrap();
        let chain = load_pricing(Some(&pricing_file));
        // 不读本机汇率设置：改过汇率的机器上也要得到 pricing.json 里的 7.35
        let rate = load_rate_with(None, Some(&pricing_file));
        assert!((rate - 7.35).abs() < 1e-9);

        // 插入同一组混合运行：
        // 1) 官方订阅 Claude Code（official=1）：虽然模型名是 claude-sonnet-4，但属于订阅内，不应计入 API USD 花费
        // 2) 内置定价按量 Codex（official=0，gpt-5）
        // 3) 用户 pricing.json 自定义定价按量会话（official=0，lab-custom-pro）
        // 4) 缺少价格的按量会话（official=0，unpriced-mystery-v2）
        let raw_rows: Vec<(&str, &str, &str, i64, i64, bool)> = vec![
            ("claude-code", "claude-sonnet-4", "sess-sub", 1_000_000, 200_000, true),
            ("codex", "gpt-5", "sess-api-builtin", 500_000, 100_000, false),
            ("kimi", "lab-custom-pro", "sess-api-custom", 1_000_000, 500_000, false),
            ("qwen", "unpriced-mystery-v2", "sess-api-unpriced", 300_000, 100_000, false),
        ];

        let mut stored_for_stats: Vec<StoredUsageRow> = Vec::new();
        let mut session_pairs: Vec<(String, String)> = Vec::new();
        for (agent, model, sid, inp, out, official) in &raw_rows {
            conn.execute(
                "INSERT INTO usage_daily(day, agent, model, project_path, session_id,
                 input, output, cache_read, cache_write, official, internal, cache_write_1h)
                 VALUES ('2026-12-16', ?1, ?2, '/proj', ?3, ?4, ?5, 0, 0, ?6, 0, 0)",
                params![agent, model, sid, inp, out, if *official { 1 } else { 0 }],
            )
            .unwrap();
            stored_for_stats.push((
                "2026-12-16".into(),
                (*agent).into(),
                (*model).into(),
                "/proj".into(),
                (*sid).into(),
                *inp,
                *out,
                0,
                0,
                "cli".into(),
                false,
                String::new(),
                *official,
                0,
            ));
            session_pairs.push(((*agent).into(), (*sid).into()));
        }

        // V15A：同一组混合运行在「统计页 build_stats_filtered」与「协作桌/任务 sessions_cost_summary_from」精确对账
        let stats = build_stats_filtered(stored_for_stats, &chain, rate, None, None);
        let desk_summary =
            sessions_cost_summary_from(&conn, &session_pairs, &chain, rate).unwrap();

        let stats_usd = stats.cards.cost_usd.expect("has priced API usage");
        let desk_usd = desk_summary.api_cost_usd.expect("has priced API usage");
        // gpt-5: 0.5M * 1.25 + 0.1M * 10 = 1.625; lab-custom-pro: 1M * 4 + 0.5M * 12 = 10.0 -> 11.625 USD
        assert!((stats_usd - 11.625).abs() < 1e-9, "stats_usd={stats_usd}");
        assert!((desk_usd - stats_usd).abs() < 1e-9, "desk_usd={desk_usd} != stats_usd={stats_usd}");
        assert_eq!(desk_summary.official_tokens, stats.cards.official_tokens);
        assert_eq!(desk_summary.official_tokens, 1_200_000);
        assert_eq!(desk_summary.cost_partial, stats.cards.cost_partial);
        assert!(desk_summary.cost_partial);
        assert_eq!(desk_summary.pricing_completeness, "partial_unknown");
        assert_eq!(desk_summary.unpriced_models, vec!["unpriced-mystery-v2".to_string()]);

        // V15B：仅含缺价格按量模型时，api_cost_usd 必须为 None（绝不返回 Some(0.0) 记作免费！）
        let unpriced_only = sessions_cost_summary_from(
            &conn,
            &[("qwen".into(), "sess-api-unpriced".into())],
            &chain,
            rate,
        )
        .unwrap();
        assert_eq!(unpriced_only.api_cost_usd, None, "缺价格绝不能记作 $0.00 免费");
        assert!(unpriced_only.cost_partial);
        assert_eq!(unpriced_only.pricing_completeness, "all_unknown");
        assert_eq!(unpriced_only.api_unpriced_tokens, 400_000);

        // 仅含官方订阅会话时，标为 subscription_only 且 api_cost_usd 为 None
        let sub_only = sessions_cost_summary_from(
            &conn,
            &[("claude-code".into(), "sess-sub".into())],
            &chain,
            rate,
        )
        .unwrap();
        assert_eq!(sub_only.api_cost_usd, None);
        assert!(!sub_only.cost_partial);
        assert_eq!(sub_only.pricing_completeness, "subscription_only");
        assert_eq!(sub_only.official_tokens, 1_200_000);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
