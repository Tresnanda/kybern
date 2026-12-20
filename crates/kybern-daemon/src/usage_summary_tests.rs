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

/// A Claude row recorded since v37 sets `model_calls`; without a one-hour split (Bedrock, Vertex, a proxy, an older
/// CLI, merged segments) its cache writes are priced at the five-minute rate. Only pre-v37 rows get the hour.
#[tokio::test]
async fn new_claude_rows_without_a_split_price_their_cache_writes_for_five_minutes() {
    let table = shipped_table().await;
    let counted = || TurnUsage::counted(TurnUsageStatus::Complete, 60_000, Some(20_000), Some(30_000), 500, None);
    let five_minutes = table.estimate(&PriceUsage::new(
        "claude-opus-5-5",
        Tokens { input: 60_000, cached_input: 20_000, cache_creation: 30_000, cache_creation_1h: 0, output: 500, reasoning: 0 },
    ));
    let five_minutes = five_minutes.cost_usd.unwrap();
    let priced = |usage: TurnUsage| {
        let rows = [row(Uuid::now_v7(), ProviderKind::ClaudeCode, "claude-opus-5-5", usage, "2026-12-19")];
        usd(&summarize(&table, &rows, &[], UsageGroup::Provider).total.figures.unwrap())
    };
    for calls in [Some(3), Some(0)] {
        let mut usage = counted();
        usage.model_calls = calls;
        assert!((priced(usage) - five_minutes).abs() < 1e-12, "model_calls {calls:?}: five-minute writes");
    }
    assert!(priced(counted()) > five_minutes * 1.1, "a pre-v37 row (no model_calls) writes for an hour");
}

/// A turn with no counts (an old row recorded with nothing) is unpriced, never $0.
#[tokio::test]
async fn a_turn_without_counts_is_unpriced() {
    let table = shipped_table().await;
    let empty = TurnUsage::from_legacy(&Usage::default(), TurnUsageStatus::Partial);
    assert_eq!(empty.status, TurnUsageStatus::Unavailable);
    let rows = [row(Uuid::now_v7(), ProviderKind::Codex, "gpt-5.5", empty, "2026-12-19")];
    let total = summarize(&table, &rows, &[], UsageGroup::Provider).total.figures.unwrap();
    assert_eq!((total.turns, total.cost.unpriced_turns, usd(&total)), (1, 1, 0.0));
}

/// How each grouping counts turns (`UsageRow`'s notes): a turn that ran two models counts in both model rows, so
/// model rows' turns add up to more than the total while their tokens still add up; a subagent thread has no row.
#[tokio::test]
async fn model_rows_count_a_turn_per_model_and_subagent_threads_have_no_row() {
    let table = shipped_table().await;
    let (parent, child) = (Uuid::now_v7(), Uuid::now_v7());
    let ledger = |model: &str, input: u64, output: u64| ModelTokenUsage {
        model: model.into(),
        input_tokens: input,
        cached_input_tokens: 0,
        cache_creation_tokens: 0,
        cache_creation_1h_tokens: None,
        output_tokens: output,
        calls: Some(1),
        reported_cost_usd: None,
    };
    let mut usage = TurnUsage::counted(TurnUsageStatus::Complete, 1_000, Some(0), Some(0), 100, None);
    usage.model_usage = vec![ledger("claude-opus-5-5", 1_000, 100), ledger("claude-haiku-5-5", 3_000, 300)];
    usage.other_usage = Some(kybern_protocol::OtherTokenUsage { input_tokens: 3_000, output_tokens: 300 });
    usage.has_subagents = true;
    usage.model_calls = Some(1);
    let mut inside = TurnUsage::counted(TurnUsageStatus::Complete, 3_000, Some(0), Some(0), 300, None);
    inside.counted_in_parent = true;
    let rows = [
        row(parent, ProviderKind::ClaudeCode, "claude-opus-5-5", usage, "2026-12-19"),
        row(child, ProviderKind::ClaudeCode, "claude-haiku-5-5", inside, "2026-12-19"),
    ];
    let threads =
        [thread(parent, "Fix login", ProviderKind::ClaudeCode, None), thread(child, "Explore", ProviderKind::ClaudeCode, Some(parent))];
    let by_model = summarize(&table, &rows, &threads, UsageGroup::Model);
    assert_eq!(by_model.total.turns, 1);
    let turns: Vec<u64> = by_model.rows.iter().map(|row| row.turns).collect();
    assert_eq!(turns, [1, 1], "one turn in each model's row");
    let tokens: u64 = by_model.rows.iter().map(|row| row.figures.as_ref().map_or(0, |f| f.tokens.input + f.tokens.output)).sum();
    assert_eq!(tokens, 4_400, "the tokens still add up to the total");
    let by_thread = summarize(&table, &rows, &threads, UsageGroup::Thread);
    assert_eq!(by_thread.rows.iter().map(|row| row.key.clone()).collect::<Vec<_>>(), [parent.to_string()]);
    assert_eq!(by_thread.rows[0].with_subagents.as_ref().map(|all| all.subagents), Some(1));
}

/// Older Cursor rows recorded the SDK's selection as `cursor-model:<base64url JSON>`: they are shown and priced as
/// the selection's `id` (padding or not), at the fast rate when its params chose fast; an id that doesn't decode
/// keeps its name and stays unpriced.
#[tokio::test]
async fn old_cursor_model_ids_are_decoded_shown_and_priced() {
    use base64::Engine as _;
    let table = shipped_table().await;
    let encode = |selection: serde_json::Value, pad: bool| {
        let bytes = serde_json::to_vec(&selection).unwrap();
        let engine = if pad { base64::engine::general_purpose::URL_SAFE } else { base64::engine::general_purpose::URL_SAFE_NO_PAD };
        format!("cursor-model:{}", engine.encode(bytes))
    };
    let fast = encode(
        serde_json::json!({"id": "claude-opus-5-5", "params": [{"id": "context", "value": "200k"}, {"id": "fast", "value": "true"}]}),
        true,
    );
    let standard = encode(serde_json::json!({"id": "claude-opus-5-5", "params": [{"id": "fast", "value": "false"}]}), false);
    let broken = "cursor-model:not*base64";
    let counted = || TurnUsage::counted(TurnUsageStatus::Complete, 40_000, Some(30_000), None, 800, None);
    let tokens = Tokens { input: 40_000, cached_input: 30_000, cache_creation: 0, cache_creation_1h: 0, output: 800, reasoning: 0 };
    let list = |speed: Speed| table.estimate(&PriceUsage::new("claude-opus-5-5", tokens).speed(speed)).cost_usd.unwrap();
    let thread = Uuid::now_v7();
    let rows = [
        row(thread, ProviderKind::Cursor, &fast, counted(), "2026-12-19"),
        row(thread, ProviderKind::Cursor, &standard, counted(), "2026-12-19"),
        row(thread, ProviderKind::Cursor, broken, counted(), "2026-12-19"),
    ];
    let by_model = summarize(&table, &rows, &[], UsageGroup::Model);
    let keys: Vec<&str> = by_model.rows.iter().map(|row| row.key.as_str()).collect();
    assert_eq!(keys, ["claude-opus-5-5", broken]);
    let opus = by_model.rows[0].figures.as_ref().unwrap();
    assert_eq!((opus.turns, opus.cost.unpriced_turns), (2, 0));
    assert!((usd(opus) - (list(Speed::Fast) + list(Speed::Standard))).abs() < 1e-9, "one fast turn, one standard");
    let undecoded = by_model.rows[1].figures.as_ref().unwrap();
    assert_eq!((undecoded.cost.unpriced_turns, usd(undecoded)), (1, 0.0));
    assert!(unlisted_models(&table, &rows).is_empty(), "an undecoded id never forces a refresh of the table");
}

/// Rows arrive in no particular order: a model two agents ran is shown with the agent that ran most of its tokens,
/// whatever the order.
#[tokio::test]
async fn a_model_row_takes_the_agent_that_ran_most_of_it() {
    let table = shipped_table().await;
    let counted = |input: u64| TurnUsage::counted(TurnUsageStatus::Complete, input, Some(0), None, 10, None);
    let mut rows = vec![
        row(Uuid::now_v7(), ProviderKind::Codex, "gpt-5.5", counted(1_000), "2026-12-19"),
        row(Uuid::now_v7(), ProviderKind::Cursor, "gpt-5.5", counted(9_000), "2026-12-19"),
    ];
    for _ in 0..2 {
        let by_model = summarize(&table, &rows, &[], UsageGroup::Model);
        assert_eq!(by_model.rows[0].provider, Some(ProviderKind::Cursor));
        rows.reverse();
    }
}
