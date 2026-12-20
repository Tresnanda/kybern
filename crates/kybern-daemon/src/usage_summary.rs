//! `usage.summary`: every turn's `turn_usage` row priced when it is read and summed by agent, model, UTC day or
//! thread, the way T3 Code's Usage page sums its turn records.
//!
//! **Pricing.** A harness's own per-turn cost wins (OpenCode, Pi, Grok Build, ACP agents: `cost_source` or
//! `reported_cost_source` = `harness`). Claude Code's own figures (`claude_result_ledger`, `claude_total_cost`) are
//! only a reference: Claude and Codex are priced from their tokens with the [`RateTable`]. A turn with a per-model
//! split (`model_usage`) is priced model by model, with each model's request count and the turn's speed; an older row
//! is priced from its columns and its one model. A turn whose model has no price counts as unpriced, never as $0.
//!
//! **Counting once.** A turn's whole usage is its own counts plus `other_usage` (subagents, compaction, side
//! requests), which `model_usage` already splits by model. A row with `counted_in_parent` (a Claude subagent's turn)
//! is inside its parent turn and is never added again. A thread row's own figures are the thread alone; its "with
//! subagents" figures add the `other_usage` of turns that started subagents and the subagent threads' own rows.
use crate::pricing::{CostSource as PriceSource, RateTable, Speed, Tokens, Usage as PriceUsage};
use kybern_protocol::methods::{
    UsageAgent, UsageCost, UsageDay, UsageFigures, UsageGroup, UsageRow, UsageSummaryParams, UsageSummaryResult, UsageTokens,
    UsageWithSubagents,
};
use kybern_protocol::{CostSource, ModelTokenUsage, ProviderKind, ThreadId, TurnUsageStatus, Usage};
use kybern_store::{TurnUsageRow, UsageThread};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// What a slice of a turn costs.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Cost {
    Priced(f64),
    Reported(f64),
    Unpriced,
}

/// One model's share of a turn, or a turn's own share: tokens in T3's convention and their price.
#[derive(Clone, Debug)]
struct Slice {
    model: String,
    input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    reasoning: Option<u64>,
    cost: Cost,
    /// What cache reads saved, when the slice was priced from a rate and read the cache.
    savings: Option<f64>,
}

impl Slice {
    fn usd(&self) -> f64 {
        match self.cost {
            Cost::Priced(usd) | Cost::Reported(usd) => usd,
            Cost::Unpriced => 0.0,
        }
    }
}

/// A row priced: the whole turn split by model, and the thread's own share of it.
struct PricedTurn<'a> {
    row: &'a TurnUsageRow,
    partial: bool,
    whole: Vec<Slice>,
    /// The thread alone: the whole turn unless the turn started subagents.
    own: Vec<Slice>,
    /// The turn's subagents and side requests, when it started subagents.
    rest: Vec<Slice>,
}

/// Sums of figures.
#[derive(Clone, Debug, Default)]
struct Acc {
    turns: u64,
    partial: u64,
    input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    reasoning: Option<u64>,
    priced: f64,
    reported: f64,
    reported_by: BTreeSet<ProviderKind>,
    unpriced: u64,
    savings: Option<f64>,
}

impl Acc {
    /// Adds one turn made of `slices` (one turn, however many models it ran).
    fn add_turn(&mut self, provider: ProviderKind, partial: bool, slices: &[Slice]) {
        self.turns += 1;
        self.partial += u64::from(partial);
        if slices.iter().any(|slice| slice.cost == Cost::Unpriced) {
            self.unpriced += 1;
        }
        self.add_tokens(provider, slices);
    }

    /// Adds tokens and dollars without counting a turn: the subagent share of a turn already counted.
    fn add_tokens(&mut self, provider: ProviderKind, slices: &[Slice]) {
        for slice in slices {
            self.input += slice.input;
            self.cache_read += slice.cache_read;
            self.cache_write += slice.cache_write;
            self.output += slice.output;
            if let Some(reasoning) = slice.reasoning {
                self.reasoning = Some(self.reasoning.unwrap_or(0) + reasoning);
            }
            match slice.cost {
                Cost::Priced(usd) => self.priced += usd,
                Cost::Reported(usd) => {
                    self.reported += usd;
                    self.reported_by.insert(provider);
                }
                Cost::Unpriced => {}
            }
            if let Some(savings) = slice.savings {
                self.savings = Some(self.savings.unwrap_or(0.0) + savings);
            }
        }
    }

    fn figures(&self) -> UsageFigures {
        UsageFigures {
            turns: self.turns,
            partial_turns: self.partial,
            tokens: UsageTokens {
                input: self.input,
                cache_read: self.cache_read,
                cache_write: self.cache_write,
                output: self.output,
                reasoning: self.reasoning,
            },
            cost: UsageCost {
                model_priced_usd: self.priced,
                provider_reported_usd: self.reported,
                reported_by: self.reported_by.iter().copied().collect(),
                unpriced_turns: self.unpriced,
                cache_savings_usd: self.savings,
            },
        }
    }

    fn row(&self, key: String) -> UsageRow {
        let uncached = self.input.saturating_sub(self.cache_read).saturating_sub(self.cache_write);
        UsageRow {
            key,
            turns: self.turns,
            usage: Usage {
                input_tokens: uncached,
                output_tokens: self.output,
                cache_read_tokens: self.cache_read,
                cache_write_tokens: self.cache_write,
            },
            cost_usd: self.priced + self.reported,
            figures: Some(self.figures()),
            label: None,
            provider: None,
            with_subagents: None,
        }
    }
}

/// The harness's own cost for the turn; never Claude Code's reference figures.
fn harness_cost(row: &TurnUsageRow) -> Option<f64> {
    let from_column = row.cost_usd.filter(|_| row.cost_source == Some(CostSource::Harness));
    let reported = row.turn_usage.reported_cost.filter(|cost| cost.source == CostSource::Harness).map(|cost| cost.usd);
    from_column.or(reported).filter(|usd| usd.is_finite() && *usd >= 0.0)
}

/// The model the turn's main agent ran: the one model it reported, else the row's model.
fn main_model(row: &TurnUsageRow) -> String {
    let models = &row.turn_usage.models;
    if models.len() == 1 {
        return models[0].clone();
    }
    row.model.clone().or_else(|| models.first().cloned()).unwrap_or_else(|| "(default)".into())
}

/// The prefix of the model ids older Cursor rows recorded: base64url JSON of the SDK's model selection.
const CURSOR_MODEL: &str = "cursor-model:";

/// A recorded model id as it is shown and priced: an older Cursor row's `cursor-model:<base64url JSON>` is its
/// selection's `id` (`claude-opus-5-5`, `grok-4.7`), with `fast` when its params chose the fast mode. An id that
/// doesn't decode stays as recorded, and is never priced (`undecoded`).
fn model_id(raw: &str) -> ModelId {
    let Some(encoded) = raw.strip_prefix(CURSOR_MODEL) else {
        return ModelId { name: raw.to_string(), fast: false, undecoded: false };
    };
    decode_cursor_model(encoded).unwrap_or_else(|| ModelId { name: raw.to_string(), fast: false, undecoded: true })
}

struct ModelId {
    name: String,
    fast: bool,
    undecoded: bool,
}

fn decode_cursor_model(encoded: &str) -> Option<ModelId> {
    use base64::Engine as _;
    use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
    let bare = encoded.trim().trim_end_matches('=');
    let bytes = URL_SAFE_NO_PAD.decode(bare).or_else(|_| STANDARD_NO_PAD.decode(bare)).ok()?;
    let selection: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let name = selection.get("id")?.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    let on = |value: &serde_json::Value| value.as_bool().unwrap_or_else(|| value.as_str() == Some("true"));
    let fast = selection.get("params").and_then(serde_json::Value::as_array).is_some_and(|params| {
        params.iter().any(|param| param.get("id").and_then(serde_json::Value::as_str) == Some("fast") && param.get("value").is_some_and(on))
    });
    Some(ModelId { name: name.to_string(), fast, undecoded: false })
}

/// Tokens and request count of one slice before it is priced.
struct Counts {
    model: String,
    tokens: Tokens,
    calls: u64,
    /// The model was chosen in its fast mode (a Cursor selection): priced at the fast rate where the table has one.
    fast: bool,
    /// An older Cursor id that didn't decode: kept as its name, never priced.
    undecoded: bool,
}

impl Counts {
    fn new(raw_model: &str, tokens: Tokens, calls: u64) -> Self {
        let id = model_id(raw_model);
        Counts { model: id.name, tokens, calls, fast: id.fast, undecoded: id.undecoded }
    }
}

fn price(table: &RateTable, counts: &Counts, speed: Speed) -> (Cost, Option<f64>) {
    if counts.undecoded {
        return (Cost::Unpriced, None);
    }
    let calls = u32::try_from(counts.calls).unwrap_or(u32::MAX);
    let speed = if counts.fast { Speed::Fast } else { speed };
    let estimate = table.estimate(&PriceUsage::new(&counts.model, counts.tokens).speed(speed).model_calls(calls));
    let savings = (estimate.source != PriceSource::Unpriced && counts.tokens.cached_input > 0).then_some(estimate.cache_savings_usd);
    match estimate.cost_usd {
        Some(usd) if estimate.source == PriceSource::ModelPriced => (Cost::Priced(usd), savings),
        _ => (Cost::Unpriced, None),
    }
}

/// The list price of `counts`, for sharing a reported cost among slices; `None` without a rate.
fn list_usd(table: &RateTable, counts: &Counts, speed: Speed) -> Option<f64> {
    match price(table, counts, speed) {
        (Cost::Priced(usd), _) => Some(usd),
        _ => None,
    }
}

fn slice(counts: &Counts, reasoning: Option<u64>, cost: Cost, savings: Option<f64>) -> Slice {
    Slice {
        model: counts.model.clone(),
        input: counts.tokens.input,
        cache_read: counts.tokens.cached_input,
        cache_write: counts.tokens.cache_creation,
        output: counts.tokens.output,
        reasoning,
        cost,
        savings,
    }
}

/// Prices `parts` as one turn: from the rate table, or by sharing the harness's reported cost among them (by list
/// price when every part has one, else by tokens).
fn price_parts(table: &RateTable, parts: &[Counts], reasoning: &[Option<u64>], speed: Speed, reported: Option<f64>) -> Vec<Slice> {
    let priced: Vec<(Cost, Option<f64>)> = parts.iter().map(|counts| price(table, counts, speed)).collect();
    let Some(reported) = reported else {
        return parts
            .iter()
            .zip(priced)
            .zip(reasoning)
            .map(|((counts, (cost, savings)), reasoning)| slice(counts, *reasoning, cost, savings))
            .collect();
    };
    let lists: Option<Vec<f64>> = parts.iter().map(|counts| list_usd(table, counts, speed)).collect();
    let weights: Vec<f64> = match lists.filter(|lists| lists.iter().sum::<f64>() > 0.0) {
        Some(lists) => lists,
        None => parts.iter().map(|counts| (counts.tokens.input + counts.tokens.output) as f64).collect(),
    };
    let sum: f64 = weights.iter().sum();
    parts
        .iter()
        .zip(priced)
        .zip(reasoning)
        .zip(weights)
        .map(|(((counts, (_, savings)), reasoning), weight)| {
            let share = if sum > 0.0 { weight / sum } else { 1.0 / parts.len() as f64 };
            slice(counts, *reasoning, Cost::Reported(reported * share), savings)
        })
        .collect()
}

/// The one-hour part of `creation` cache writes when the record doesn't say. Only Claude Code rows migrated from
/// before v37 (no `model_calls`: every newer Claude record sets it) are assumed to write for an hour: Claude Code's
/// main agent writes its cache for an hour (every main-agent write in the real replays is one-hour), and those rows
/// priced at the one-hour rate match Claude Code's own figure within 0.1%, against 19-37% under at the five-minute
/// rate. A newer row without the split (Bedrock, Vertex, a proxy, an older CLI, merged segments) and every other
/// harness count at the five-minute rate.
fn assumed_one_hour(row: &TurnUsageRow, creation: u64) -> u64 {
    let before_split = row.provider == ProviderKind::ClaudeCode && row.turn_usage.model_calls.is_none();
    if before_split { creation } else { 0 }
}

fn ledger_counts(part: &ModelTokenUsage, single: bool, row: &TurnUsageRow) -> Counts {
    let usage = &row.turn_usage;
    // Ledgers without the one-hour split: a single-model turn's main-agent split is the best guess.
    let one_hour = part
        .cache_creation_1h_tokens
        .or(if single { usage.cache_creation_1h_tokens } else { None })
        .unwrap_or_else(|| assumed_one_hour(row, part.cache_creation_tokens));
    Counts::new(
        &part.model,
        Tokens {
            input: part.input_tokens,
            cached_input: part.cached_input_tokens,
            cache_creation: part.cache_creation_tokens,
            cache_creation_1h: one_hour,
            output: part.output_tokens,
            reasoning: 0,
        },
        part.calls.or(if single { usage.model_calls } else { None }).unwrap_or(1),
    )
}

fn main_counts(row: &TurnUsageRow) -> Counts {
    let usage = &row.turn_usage;
    Counts::new(
        &main_model(row),
        Tokens {
            input: usage.input_tokens.unwrap_or(0),
            cached_input: usage.cached_input_tokens.unwrap_or(0),
            cache_creation: usage.cache_creation_tokens.unwrap_or(0),
            cache_creation_1h: usage
                .cache_creation_1h_tokens
                .unwrap_or_else(|| assumed_one_hour(row, usage.cache_creation_tokens.unwrap_or(0))),
            output: usage.output_tokens.unwrap_or(0),
            reasoning: usage.reasoning_tokens.unwrap_or(0),
        },
        usage.model_calls.unwrap_or(1),
    )
}

/// Prices one row: the whole turn by model, the thread's own share, and the rest.
fn price_turn<'a>(table: &RateTable, row: &'a TurnUsageRow) -> PricedTurn<'a> {
    let usage = &row.turn_usage;
    let speed = Speed::from_tier(usage.speed.as_deref());
    let reported = harness_cost(row);
    let main = main_counts(row);
    let other = usage.other_usage.filter(|other| other.input_tokens > 0 || other.output_tokens > 0);
    let uncounted = usage.status == TurnUsageStatus::Unavailable || (usage.input_tokens.is_none() && usage.output_tokens.is_none());
    let whole = if usage.model_usage.is_empty() && uncounted && other.is_none() && reported.is_none() {
        // No counts and no reported cost: unknown, never $0.
        vec![slice(&main, usage.reasoning_tokens, Cost::Unpriced, None)]
    } else if usage.model_usage.is_empty() {
        // An older or simpler record: the main agent's counts, plus any other work as plain input and output.
        let mut counts = main_counts(row);
        if let Some(other) = other {
            counts.tokens.input += other.input_tokens;
            counts.tokens.output += other.output_tokens;
        }
        price_parts(table, &[counts], &[usage.reasoning_tokens], speed, reported)
    } else {
        let single = usage.model_usage.len() == 1;
        let parts: Vec<Counts> = usage.model_usage.iter().map(|part| ledger_counts(part, single, row)).collect();
        // The ledger has no reasoning split: the main agent's reasoning goes with its model.
        let at = parts.iter().position(|counts| counts.model == main.model).unwrap_or(0);
        let reasoning: Vec<Option<u64>> = (0..parts.len()).map(|i| if i == at { usage.reasoning_tokens } else { None }).collect();
        price_parts(table, &parts, &reasoning, speed, reported)
    };
    let (own, rest) = if usage.has_subagents && (other.is_some() || !usage.model_usage.is_empty()) {
        split_own(table, &main, usage.reasoning_tokens, speed, reported, &whole)
    } else {
        (whole.clone(), Vec::new())
    };
    PricedTurn { row, partial: usage.status != TurnUsageStatus::Complete, whole, own, rest }
}

/// The main agent's share of a turn that started subagents, and everything else, so the two add up to the turn.
fn split_own(
    table: &RateTable,
    main: &Counts,
    reasoning: Option<u64>,
    speed: Speed,
    reported: Option<f64>,
    whole: &[Slice],
) -> (Vec<Slice>, Vec<Slice>) {
    let whole_usd: f64 = whole.iter().map(Slice::usd).sum();
    let whole_unpriced = whole.iter().any(|slice| slice.cost == Cost::Unpriced);
    let (mut cost, savings) = price(table, main, speed);
    if let Some(reported) = reported {
        // The harness's cost shared by list price against the whole turn's list price.
        let whole_list: f64 = whole.iter().filter_map(|slice| list_usd(table, &slice_counts(slice), speed)).sum();
        cost = match (cost, whole_list > 0.0) {
            (Cost::Priced(usd), true) => Cost::Reported(reported * (usd / whole_list).min(1.0)),
            _ => Cost::Reported(0.0),
        };
    }
    if let Cost::Priced(usd) = cost {
        cost = Cost::Priced(usd.min(whole_usd));
    }
    let own = slice(main, reasoning, cost, savings);
    let total = |field: fn(&Slice) -> u64| whole.iter().map(field).sum::<u64>();
    let rest_cost = match (cost, whole_unpriced) {
        (_, true) => Cost::Unpriced,
        (Cost::Reported(usd), false) => Cost::Reported((whole_usd - usd).max(0.0)),
        (Cost::Priced(usd), false) => Cost::Priced((whole_usd - usd).max(0.0)),
        (Cost::Unpriced, false) => Cost::Priced(whole_usd),
    };
    let whole_savings: Option<f64> = whole.iter().filter_map(|slice| slice.savings).reduce(|a, b| a + b);
    let rest = Slice {
        model: main.model.clone(),
        input: total(|s| s.input).saturating_sub(own.input),
        cache_read: total(|s| s.cache_read).saturating_sub(own.cache_read),
        cache_write: total(|s| s.cache_write).saturating_sub(own.cache_write),
        output: total(|s| s.output).saturating_sub(own.output),
        reasoning: None,
        cost: rest_cost,
        savings: whole_savings.map(|all| (all - own.savings.unwrap_or(0.0)).max(0.0)),
    };
    (vec![own], vec![rest])
}

fn slice_counts(slice: &Slice) -> Counts {
    Counts {
        model: slice.model.clone(),
        tokens: Tokens {
            input: slice.input,
            cached_input: slice.cache_read,
            cache_creation: slice.cache_write,
            cache_creation_1h: 0,
            output: slice.output,
            reasoning: 0,
        },
        calls: 1,
        fast: false,
        undecoded: false,
    }
}

/// The models the table does not list, for a forced refresh of the table.
pub fn unlisted_models(table: &RateTable, rows: &[TurnUsageRow]) -> Vec<String> {
    let mut models = BTreeSet::new();
    for row in rows {
        for raw in row.turn_usage.model_usage.iter().map(|part| part.model.clone()).chain([main_model(row)]) {
            let id = model_id(&raw);
            if !id.undecoded && table.is_unlisted(&id.name) {
                models.insert(id.name);
            }
        }
    }
    models.into_iter().collect()
}

/// Answers `usage.summary`: reads the rows and prices them off the async workers. The first `usage.*` call loads
/// the price table; this one waits for it.
pub async fn answer(state: &crate::state::AppState, params: UsageSummaryParams) -> anyhow::Result<UsageSummaryResult> {
    let table = state.pricing.table().await;
    let store = state.store.clone();
    let book = state.pricing.clone();
    let (summary, unlisted) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let read = store.usage_rows_since(params.since)?;
        let threads = if params.group_by == UsageGroup::Thread { store.usage_threads(params.since)? } else { Vec::new() };
        let mut summary = summarize(&table, &read.rows, &threads, params.group_by);
        summary.unreadable_turns = read.unreadable;
        Ok((summary, unlisted_models(&table, &read.rows)))
    })
    .await??;
    // A model released after the table was fetched: fetch it again once, in the background.
    book.refresh_for_unlisted(&unlisted);
    Ok(summary)
}

/// Sums `rows` by `group`. `threads` names the threads and says which are subagents of which.
pub fn summarize(table: &RateTable, rows: &[TurnUsageRow], threads: &[UsageThread], group: UsageGroup) -> UsageSummaryResult {
    let threads: HashMap<ThreadId, &UsageThread> = threads.iter().map(|thread| (thread.id, thread)).collect();
    let turns: Vec<PricedTurn> = rows.iter().map(|row| price_turn(table, row)).collect();
    let mut total = Acc::default();
    let mut agents: BTreeMap<ProviderKind, Acc> = BTreeMap::new();
    let mut days: BTreeMap<String, u64> = BTreeMap::new();
    let mut groups: BTreeMap<String, Acc> = BTreeMap::new();
    // Model grouping: the tokens each agent ran on each model, so a model two agents ran is shown with the one that
    // ran most of it (rows arrive in no particular order).
    let mut providers: BTreeMap<String, BTreeMap<ProviderKind, u64>> = BTreeMap::new();
    // Thread grouping: the subagent threads seen under each thread, and its total with them.
    let mut with: BTreeMap<String, Acc> = BTreeMap::new();
    let mut children: BTreeMap<String, BTreeSet<ThreadId>> = BTreeMap::new();
    let mut started_subagents: BTreeSet<String> = BTreeSet::new();
    for turn in &turns {
        let row = turn.row;
        let root = threads.get(&row.thread_id).and_then(|thread| thread.root_thread_id);
        if let Some(root) = root {
            children.entry(root.to_string()).or_default().insert(row.thread_id);
        }
        if row.turn_usage.counted_in_parent {
            continue;
        }
        total.add_turn(row.provider, turn.partial, &turn.whole);
        agents.entry(row.provider).or_default().add_turn(row.provider, turn.partial, &turn.whole);
        let day = row.at.format("%Y-%m-%d").to_string();
        *days.entry(day.clone()).or_default() += turn.whole.iter().map(|slice| slice.input + slice.output).sum::<u64>();
        match group {
            UsageGroup::Provider => {
                groups.entry(row.provider.as_str().to_string()).or_default().add_turn(row.provider, turn.partial, &turn.whole)
            }
            UsageGroup::Day => groups.entry(day).or_default().add_turn(row.provider, turn.partial, &turn.whole),
            UsageGroup::Model => {
                let mut by_model: BTreeMap<&str, Vec<Slice>> = BTreeMap::new();
                for slice in &turn.whole {
                    by_model.entry(slice.model.as_str()).or_default().push(slice.clone());
                }
                for (model, slices) in by_model {
                    groups.entry(model.to_string()).or_default().add_turn(row.provider, turn.partial, &slices);
                    let tokens: u64 = slices.iter().map(|slice| slice.input + slice.output).sum();
                    *providers.entry(model.to_string()).or_default().entry(row.provider).or_default() += tokens;
                }
            }
            UsageGroup::Thread => match root {
                Some(root) => {
                    let key = root.to_string();
                    groups.entry(key.clone()).or_default();
                    with.entry(key).or_default().add_turn(row.provider, turn.partial, &turn.whole);
                }
                None => {
                    let key = row.thread_id.to_string();
                    groups.entry(key.clone()).or_default().add_turn(row.provider, turn.partial, &turn.own);
                    let all = with.entry(key.clone()).or_default();
                    all.add_turn(row.provider, turn.partial, &turn.own);
                    all.add_tokens(row.provider, &turn.rest);
                    if row.turn_usage.has_subagents {
                        started_subagents.insert(key);
                    }
                }
            },
        }
    }
    let rows = groups
        .into_iter()
        .map(|(key, acc)| {
            let mut out = acc.row(key.clone());
            match group {
                UsageGroup::Model => {
                    // Most tokens wins; a tie goes to the first agent in `ProviderKind` order.
                    let by_agent = providers.get(&key).into_iter().flatten();
                    out.provider = by_agent.max_by_key(|(kind, tokens)| (**tokens, std::cmp::Reverse(**kind))).map(|(kind, _)| *kind);
                }
                UsageGroup::Thread => {
                    let thread = key.parse().ok().and_then(|id: ThreadId| threads.get(&id));
                    out.label = thread.map(|thread| thread.title.clone());
                    out.provider = thread.and_then(|thread| thread.provider);
                    let subagents = children.get(&key).map_or(0, BTreeSet::len) as u64;
                    if subagents > 0 || started_subagents.contains(&key) {
                        let all = with.remove(&key).unwrap_or_default();
                        out.with_subagents = Some(UsageWithSubagents { subagents: subagents.max(1), figures: all.figures() });
                    }
                }
                _ => {}
            }
            out
        })
        .collect();
    let first_day = days.keys().next().cloned();
    UsageSummaryResult {
        rows,
        total: total.row("total".into()),
        days: days.into_iter().map(|(day, tokens)| UsageDay { day, tokens }).collect(),
        first_day,
        agents: agents.into_iter().map(|(provider, acc)| UsageAgent { provider, figures: acc.figures() }).collect(),
        unreadable_turns: 0,
    }
}

#[cfg(test)]
#[path = "usage_summary_tests.rs"]
mod tests;
