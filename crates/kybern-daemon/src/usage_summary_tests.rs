use super::*;
use crate::network::testutil::TempDir;
use crate::pricing::PriceBook;
use chrono::{DateTime, Utc};
use kybern_protocol::{ReportedCost, TurnUsage};
use std::sync::Arc;
use uuid::Uuid;

/// The records the Claude driver produced from real Claude Code 2.1.337 runs (`claude_usage_replay_tests.rs` keeps
/// this file equal to its replays). Each carries Claude Code's own cost for the turn as `reported_cost`.
const CLAUDE_RECORDS: &str = include_str!("../../kybern-drivers/tests/fixtures/claude-usage-records.json");

async fn shipped_table() -> Arc<RateTable> {
    let dir = TempDir::new("usage-summary");
    PriceBook::new(dir.path()).table().await
}

fn at(day: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(&format!("{day}T12:00:00Z")).unwrap().with_timezone(&Utc)
}

fn row(thread_id: ThreadId, provider: ProviderKind, model: &str, usage: TurnUsage, day: &str) -> TurnUsageRow {
    TurnUsageRow {
        turn_id: Uuid::now_v7(),
        thread_id,
        provider,
        model: Some(model.into()),
        turn_usage: usage,
        cost_usd: None,
        cost_source: None,
        duration_ms: 0,
        at: at(day),
    }
}

fn thread(id: ThreadId, title: &str, provider: ProviderKind, root: Option<ThreadId>) -> UsageThread {
    UsageThread { id, title: title.into(), provider: Some(provider), root_thread_id: root }
}

fn usd(figures: &UsageFigures) -> f64 {
    figures.cost.model_priced_usd + figures.cost.provider_reported_usd
}

/// The acceptance bar: priced from tokens, each real Claude turn is within 2% of what Claude Code itself charged.
#[tokio::test]
async fn claude_turns_price_within_two_percent_of_claude_codes_own_cost() {
    let table = shipped_table().await;
    let records: BTreeMap<String, Vec<TurnUsage>> = serde_json::from_str(CLAUDE_RECORDS).unwrap();
    let mut checked = 0;
    for (fixture, turns) in &records {
        for (i, usage) in turns.iter().enumerate() {
            let Some(reported) = usage.reported_cost else { continue };
            if reported.usd == 0.0 {
                continue;
            }
            let rows = [row(Uuid::now_v7(), ProviderKind::ClaudeCode, "claude-haiku-5-5", usage.clone(), "2026-12-19")];
            let summary = summarize(&table, &rows, &[], UsageGroup::Provider);
            let figures = summary.total.figures.unwrap();
            assert_eq!((figures.cost.unpriced_turns, figures.cost.provider_reported_usd), (0, 0.0), "{fixture} {i}: priced from tokens");
            let estimate = figures.cost.model_priced_usd;
            let gap = (estimate - reported.usd) / reported.usd;
            println!("{fixture} turn {i}: Claude Code ${:.8}, estimate ${estimate:.8} ({:+.3}%)", reported.usd, gap * 100.0);
            assert!(gap.abs() <= 0.02, "{fixture} turn {i}: estimate ${estimate} against Claude Code's ${}", reported.usd);
            checked += 1;
        }
    }
    assert!(checked >= 8, "every fixture's priced turns are checked ({checked})");
}

/// A Claude turn with a subagent (whose own thread's rows are inside the parent's ledger), and a Codex thread
/// with a subagent thread of its own ledger: every figure counts each token once.
#[tokio::test]
async fn subagents_are_counted_once() {
    let table = shipped_table().await;
    let (claude, claude_child, codex, codex_child) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    let records: BTreeMap<String, Vec<TurnUsage>> = serde_json::from_str(CLAUDE_RECORDS).unwrap();
    // The real parent turn: 104,728 in and 406 out of its own, 144,343 and 544 more by its subagent and side requests.
    let parent = records["subagent"][0].clone();
    assert!(parent.has_subagents);
    let mut child = TurnUsage::counted(TurnUsageStatus::Partial, 140_000, Some(100_000), Some(37_000), 500, None);
    child.counted_in_parent = true;
    let codex_turn = TurnUsage::counted(TurnUsageStatus::Complete, 20_000, Some(15_000), None, 1_000, Some(300));
    let codex_child_turn = TurnUsage::counted(TurnUsageStatus::Complete, 8_000, Some(4_000), None, 400, Some(100));
    let rows = [
        row(claude, ProviderKind::ClaudeCode, "claude-haiku-5-5", parent.clone(), "2026-12-18"),
        row(claude_child, ProviderKind::ClaudeCode, "claude-haiku-5-5", child, "2026-12-18"),
        row(codex, ProviderKind::Codex, "gpt-5.5", codex_turn, "2026-12-19"),
        row(codex_child, ProviderKind::Codex, "gpt-5.5", codex_child_turn, "2026-12-19"),
    ];
    let threads = [
        thread(claude, "Claude parent", ProviderKind::ClaudeCode, None),
        thread(claude_child, "Explore", ProviderKind::ClaudeCode, Some(claude)),
        thread(codex, "Codex parent", ProviderKind::Codex, None),
        thread(codex_child, "Worker", ProviderKind::Codex, Some(codex)),
    ];
    let whole_claude = 104_728 + 144_343 + 406 + 544;
    let whole = whole_claude + 21_000 + 8_400;
    for group in [UsageGroup::Provider, UsageGroup::Model, UsageGroup::Day, UsageGroup::Thread] {
        let summary = summarize(&table, &rows, &threads, group);
        let total = summary.total.figures.clone().unwrap();
        assert_eq!((total.turns, total.tokens.input + total.tokens.output), (3, whole), "{group:?}: the child's partial row is skipped");
        let processed: u64 = summary.days.iter().map(|day| day.tokens).sum();
        assert_eq!(processed, whole, "{group:?}");
        let (rows_tokens, rows_usd) = summary.rows.iter().fold((0, 0.0), |(tokens, dollars), row| {
            let figures = row.with_subagents.as_ref().map(|all| &all.figures).or(row.figures.as_ref()).unwrap();
            (tokens + figures.tokens.input + figures.tokens.output, dollars + usd(figures))
        });
        assert_eq!(rows_tokens, whole, "{group:?}: the rows add up to the total");
        assert!((rows_usd - usd(&total)).abs() < 1e-9, "{group:?}: ${rows_usd} against ${}", usd(&total));
    }
    let by_thread = summarize(&table, &rows, &threads, UsageGroup::Thread);
    let get = |id: ThreadId| by_thread.rows.iter().find(|row| row.key == id.to_string()).unwrap();
    let claude_row = get(claude);
    let own = claude_row.figures.as_ref().unwrap();
    assert_eq!((own.turns, own.tokens.input, own.tokens.output), (1, 104_728, 406), "the thread alone");
    assert_eq!(claude_row.label.as_deref(), Some("Claude parent"));
    let all = claude_row.with_subagents.as_ref().unwrap();
    assert_eq!((all.subagents, all.figures.turns, all.figures.tokens.input + all.figures.tokens.output), (1, 1, whole_claude));
    assert!(usd(own) > 0.0 && usd(own) < usd(&all.figures));
    let codex_row = get(codex);
    let all = codex_row.with_subagents.as_ref().unwrap();
    assert_eq!((codex_row.figures.as_ref().unwrap().turns, all.subagents, all.figures.turns), (1, 1, 2), "the Codex child's own row adds");
    assert_eq!(by_thread.rows.len(), 2, "subagent threads roll up into their parents");
}

/// An alias model of an old row and a model the table doesn't list stay unpriced, never $0; a harness's own cost
/// wins; Claude Code's own figure is only a reference.
#[tokio::test]
async fn unpriced_and_reported_turns() {
    let table = shipped_table().await;
    let old = TurnUsage::from_legacy(
        &Usage { input_tokens: 1_000, output_tokens: 200, cache_read_tokens: 5_000, cache_write_tokens: 0 },
        TurnUsageStatus::Partial,
    );
    let mut claude = TurnUsage::counted(TurnUsageStatus::Complete, 50_000, Some(40_000), Some(9_000), 300, None);
    claude.reported_cost = Some(ReportedCost { usd: 99.0, source: CostSource::ClaudeTotalCost });
    let mut opencode = TurnUsage::counted(TurnUsageStatus::Complete, 10_000, Some(2_000), Some(0), 500, None);
    opencode.reported_cost = Some(ReportedCost { usd: 0.25, source: CostSource::Harness });
    let mut opencode_row = row(Uuid::now_v7(), ProviderKind::Opencode, "anthropic/claude-sonnet-5-5", opencode, "2026-12-19");
    (opencode_row.cost_usd, opencode_row.cost_source) = (Some(0.25), Some(CostSource::Harness));
    let rows = [
        row(Uuid::now_v7(), ProviderKind::ClaudeCode, "opus", old.clone(), "2026-11-02"),
        row(Uuid::now_v7(), ProviderKind::Codex, "made-up-model-9", old, "2026-11-03"),
        row(Uuid::now_v7(), ProviderKind::ClaudeCode, "claude-haiku-5-5", claude, "2026-12-19"),
        opencode_row,
    ];
    let summary = summarize(&table, &rows, &[], UsageGroup::Model);
    let total = summary.total.figures.unwrap();
    assert_eq!((total.turns, total.partial_turns, total.cost.unpriced_turns), (4, 2, 2));
    assert_eq!((total.cost.provider_reported_usd, total.cost.reported_by.as_slice()), (0.25, [ProviderKind::Opencode].as_slice()));
    assert!(total.cost.model_priced_usd > 0.0 && total.cost.model_priced_usd < 1.0, "Claude's $99 reference is not used");
    let alias = summary.rows.iter().find(|row| row.key == "opus").unwrap().figures.clone().unwrap();
    assert_eq!((alias.cost.unpriced_turns, usd(&alias)), (1, 0.0));
    assert_eq!((alias.tokens.input, alias.tokens.cache_read), (6_000, 5_000), "old rows count the cache in the input");
    assert_eq!(summary.first_day.as_deref(), Some("2026-11-02"));
}

/// Claude Code rows from before the one-hour cache split (real rows from this machine, migrated by v37, with Claude
/// Code's own figure kept as `claude_total_cost`): their cache writes are priced as one-hour writes.
#[tokio::test]
async fn old_claude_rows_price_their_cache_writes_for_an_hour() {
    let table = shipped_table().await;
    // (uncached input, output, cache reads, cache writes, Claude Code's cost)
    let old = [
        (2, 14, 8_338, 22_021, 0.1781236),
        (14, 3_651, 185_453, 24_234, 0.304376),
        (16, 1_435, 206_277, 25_421, 0.2735172),
        (50, 12_545, 1_409_729, 66_978, 1.0690029),
    ];
    for (input, output, read, write, reported) in old {
        let usage = TurnUsage::from_legacy(
            &Usage { input_tokens: input, output_tokens: output, cache_read_tokens: read, cache_write_tokens: write },
            TurnUsageStatus::Partial,
        );
        let rows = [row(Uuid::now_v7(), ProviderKind::ClaudeCode, "claude-opus-5-5", usage, "2026-11-10")];
        let estimate = usd(&summarize(&table, &rows, &[], UsageGroup::Provider).total.figures.unwrap());
        assert!(((estimate - reported) / reported).abs() <= 0.02, "${estimate} against Claude Code's ${reported}");
    }
}
