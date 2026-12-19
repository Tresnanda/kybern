//! Claude Code's token counts, read the way T3 Code reads them (`ClaudeTurnTokenUsage.ts`,
//! `ClaudeAdapter.ts`).
//!
//! A `result` frame's `usage` covers the main agent's own requests only: never a subagent's, a compaction's
//! or a side request's (title, suggestions). Claude Code's model ledger covers all of them. Since 2.1.337
//! every result carries the ledger's growth since the previous result (`model_usage_since_last_result`,
//! with each model's `costUSD`); before that only the process-wide running total (`modelUsage`,
//! `total_cost_usd`) was there, which Claude Code 2.1.280 and later also restore on `--resume`, so the first
//! result of a resumed process counts every earlier turn again. `/clear` sets both back to zero.

use std::collections::BTreeMap;

use kybern_protocol::{CostSource, ModelTokenUsage, OtherTokenUsage, ReportedCost, TurnUsage, TurnUsageStatus};
use serde_json::Value;

/// Claude compacts this many tokens short of its window (T3's `CLAUDE_AUTO_COMPACT_RESERVE_TOKENS`;
/// `/context` reports it as the "Autocompact buffer").
pub(crate) const AUTO_COMPACT_RESERVE_TOKENS: u64 = 33_000;

fn count(value: Option<&Value>) -> Option<u64> {
    let value = value?.as_f64()?;
    (value.is_finite() && value >= 0.0).then(|| value.round() as u64)
}

/// One model's ledger entry. `input` includes cache reads and writes.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct LedgerEntry {
    pub input: u64,
    pub cached: u64,
    pub creation: u64,
    /// The one-hour part of `creation`, when reported.
    pub creation_1h: Option<u64>,
    pub output: u64,
    pub cost_usd: Option<f64>,
}

/// Per-model ledger counts.
pub(crate) type Ledger = BTreeMap<String, LedgerEntry>;

/// Read a `modelUsage`-shaped object. `None` (unknown) when it is absent, empty or malformed: a process that did
/// model work never reports an empty ledger (T3's `claudeModelLedger`).
pub(crate) fn ledger(value: Option<&Value>) -> Option<Ledger> {
    let models = value?.as_object()?;
    if models.is_empty() {
        return None;
    }
    let mut ledger = Ledger::new();
    for (model, entry) in models {
        let uncached = count(entry.get("inputTokens"))?;
        let output = count(entry.get("outputTokens"))?;
        let cached = count(entry.get("cacheReadInputTokens")).unwrap_or(0);
        let creation = count(entry.get("cacheCreationInputTokens")).unwrap_or(0);
        let cost_usd = entry.get("costUSD").and_then(Value::as_f64).filter(|cost| cost.is_finite() && *cost >= 0.0);
        let creation_1h = count(entry.get("cacheCreationEphemeral1hInputTokens")).map(|tokens| tokens.min(creation));
        ledger.insert(model.clone(), LedgerEntry { input: uncached + cached + creation, cached, creation, creation_1h, output, cost_usd });
    }
    Some(ledger)
}

/// The window each model in `modelUsage` is measured against.
pub(crate) fn context_windows(value: Option<&Value>) -> BTreeMap<String, u64> {
    let mut windows = BTreeMap::new();
    for (model, entry) in value.and_then(Value::as_object).into_iter().flatten() {
        if let Some(window) = count(entry.get("contextWindow")).filter(|window| *window > 0) {
            windows.insert(model.clone(), window);
        }
    }
    windows
}

/// The window reported for `model`. Claude Code drops a `[1m]` suffix before it sends the id, so the
/// usage of `claude-opus-5-5[1m]` is reported under `claude-opus-5-5`.
pub(crate) fn context_window(windows: &BTreeMap<String, u64>, model: &str) -> Option<u64> {
    windows.get(model).copied().or_else(|| {
        let base = model.strip_suffix("[1m]").or_else(|| model.strip_suffix("[1M]"))?;
        windows.get(base).copied()
    })
}

/// Ledger growth from `previous` to `current`. Unknown without a baseline or when a counter went backwards.
pub(crate) fn ledger_delta(previous: Option<&Ledger>, current: Option<&Ledger>) -> Option<Ledger> {
    let (previous, current) = (previous?, current?);
    for (model, before) in previous {
        let after = current.get(model)?;
        if after.input < before.input || after.output < before.output {
            return None;
        }
    }
    let mut growth = Ledger::new();
    for (model, after) in current {
        let before = previous.get(model).copied().unwrap_or_default();
        let entry = LedgerEntry {
            input: after.input - before.input,
            cached: after.cached.saturating_sub(before.cached),
            creation: after.creation.saturating_sub(before.creation),
            creation_1h: after.creation_1h.zip(before.creation_1h.or(Some(0))).map(|(after, before)| after.saturating_sub(before)),
            output: after.output - before.output,
            cost_usd: match (after.cost_usd, before.cost_usd) {
                (Some(after), before) => Some((after - before.unwrap_or(0.0)).max(0.0)),
                (None, _) => None,
            },
        };
        if entry != LedgerEntry::default() && !(entry.input == 0 && entry.output == 0 && entry.cost_usd == Some(0.0)) {
            growth.insert(model.clone(), entry);
        }
    }
    Some(growth)
}

/// What one `result` says about the turn's tokens and cost, beyond the main agent's own `usage`.
#[derive(Debug, Clone, Default)]
pub(crate) struct ResultLedger {
    /// Everything the process ran since the previous result, by model.
    pub growth: Option<Ledger>,
    pub cost: Option<ReportedCost>,
}

/// Running totals carried between results of one Claude Code process. The default is a fresh process.
#[derive(Debug, Clone)]
pub(crate) struct LedgerBaseline {
    /// `modelUsage` at the previous result. `None` when unknown: a resumed process restored totals Kybern
    /// never saw, or a counter went backwards.
    pub ledger: Option<Ledger>,
    /// `total_cost_usd` at the previous result, with the same unknown.
    pub total_cost: Option<f64>,
}

impl Default for LedgerBaseline {
    fn default() -> Self {
        Self::zero()
    }
}

impl LedgerBaseline {
    /// A fresh process, or one `/clear` reset: every counter starts at zero.
    pub fn zero() -> Self {
        Self { ledger: Some(Ledger::new()), total_cost: Some(0.0) }
    }

    /// A resumed process: Claude Code may have restored totals Kybern never saw.
    pub fn unknown() -> Self {
        Self { ledger: None, total_cost: None }
    }

    /// Read a result's ledger, preferring the per-result growth, and move the baseline to it.
    pub fn observe(&mut self, result: &Value) -> ResultLedger {
        let current = ledger(result.get("modelUsage"));
        let total_cost = result.get("total_cost_usd").and_then(Value::as_f64).filter(|cost| cost.is_finite() && *cost >= 0.0);
        let since = result.get("model_usage_since_last_result");
        let out = match since.and_then(Value::as_object) {
            Some(models) => {
                let growth = if models.is_empty() { Ledger::new() } else { ledger(since).unwrap_or_default() };
                let cost = growth.values().map(|entry| entry.cost_usd).sum::<Option<f64>>();
                ResultLedger { cost: cost.map(|usd| ReportedCost { usd, source: CostSource::ClaudeResultLedger }), growth: Some(growth) }
            }
            None => {
                let growth = ledger_delta(self.ledger.as_ref(), current.as_ref());
                let cost = match (self.total_cost, total_cost) {
                    // Counters that went down were reset (`/clear`): everything since counts.
                    (Some(before), Some(after)) => Some(if after >= before { after - before } else { after }),
                    _ => None,
                };
                ResultLedger { growth, cost: cost.map(|usd| ReportedCost { usd, source: CostSource::ClaudeTotalCost }) }
            }
        };
        // A ledger that went backwards (or turned unknown) cannot anchor the next result's growth.
        let regressed = self.ledger.is_some() && ledger_delta(self.ledger.as_ref(), current.as_ref()).is_none();
        self.ledger = if regressed { None } else { current };
        self.total_cost = total_cost.or(self.total_cost);
        out
    }
}

/// The counts of one API usage block (a `result`'s `usage` or a request's).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct RequestTokens {
    pub uncached: u64,
    pub cached: u64,
    pub creation: u64,
    pub output: u64,
}

impl RequestTokens {
    pub fn input(&self) -> u64 {
        self.uncached + self.cached + self.creation
    }

    /// Read a usage block; after an advisor call the totals can count the same context twice, so the last
    /// `iterations` entry of type `message` stands for the request when there is one.
    pub fn sample(usage: &Value) -> Self {
        let sample = usage
            .get("iterations")
            .and_then(Value::as_array)
            .and_then(|iterations| {
                iterations.iter().rev().find(|iteration| iteration.get("type").and_then(Value::as_str) == Some("message"))
            })
            .unwrap_or(usage);
        Self {
            uncached: count(sample.get("input_tokens")).unwrap_or(0),
            cached: count(sample.get("cache_read_input_tokens")).unwrap_or(0),
            creation: count(sample.get("cache_creation_input_tokens")).unwrap_or(0),
            output: count(sample.get("output_tokens")).unwrap_or(0),
        }
    }
}

/// The root request now streaming (T3's `streamUsage`): what the context meter measures.
#[derive(Debug, Clone)]
pub(crate) struct StreamUsage {
    pub message_id: String,
    pub model: String,
    pub usage: Value,
}

/// Merge a `message_delta` usage into the request's (T3's `mergeClaudeStreamUsage`): a count (zero included)
/// replaces the earlier one and anything else keeps it. `iterations` is replaced when present.
pub(crate) fn merge_stream_usage(current: &mut Value, delta: &Value) {
    let Some(current) = current.as_object_mut() else { return };
    for key in ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"] {
        if let Some(tokens) = count(delta.get(key)) {
            current.insert(key.into(), tokens.into());
        }
    }
    if let Some(iterations) = delta.get("iterations").filter(|iterations| !iterations.is_null()) {
        current.insert("iterations".into(), iterations.clone());
    }
}

/// What the turn's root frames showed, beyond its `result`.
#[derive(Debug, Clone, Default)]
pub(crate) struct TurnObservations {
    /// Models on the turn's root assistant messages, in first-use order.
    pub root_models: Vec<String>,
    pub has_subagents: bool,
    /// The main agent's requests (API message ids) this turn.
    pub root_requests: std::collections::BTreeSet<String>,
    /// Every request seen this turn, the subagents' included, by model.
    pub requests: BTreeMap<String, std::collections::BTreeSet<String>>,
}

impl TurnObservations {
    /// A request the stream showed: `root` for the main agent's own.
    pub fn request(&mut self, id: &str, model: &str, root: bool) {
        if root {
            self.root_requests.insert(id.to_string());
        }
        self.requests.entry(model.to_string()).or_default().insert(id.to_string());
    }
}

/// The main agent's tokens from a `result`, with the ledger's growth beyond them as `other_usage`
/// (T3's `normalizeClaudeTurnTokenUsage`). `completed` is whether the turn ended normally.
pub(crate) fn turn_usage(result: &Value, completed: bool, ledger: &ResultLedger, observed: &TurnObservations) -> TurnUsage {
    let usage = result.get("usage").unwrap_or(&Value::Null);
    let field = |key: &str| count(usage.get(key));
    let (uncached, cached, creation, output) =
        (field("input_tokens"), field("cache_read_input_tokens"), field("cache_creation_input_tokens"), field("output_tokens"));
    let thinking = count(usage.pointer("/output_tokens_details/thinking_tokens"));
    let creation_1h = count(usage.pointer("/cache_creation/ephemeral_1h_input_tokens"));
    let success = result.get("subtype").and_then(Value::as_str) == Some("success");
    let known = uncached.is_some() || cached.is_some() || creation.is_some() || output.is_some();
    let positive = uncached.unwrap_or(0) + cached.unwrap_or(0) + creation.unwrap_or(0) + output.unwrap_or(0) > 0;
    let mut record = if !known || (!success && !positive) {
        TurnUsage::unavailable()
    } else {
        let input = uncached.map(|uncached| uncached + cached.unwrap_or(0) + creation.unwrap_or(0));
        let complete = completed && success && input.is_some() && output.is_some();
        let status = if complete { TurnUsageStatus::Complete } else { TurnUsageStatus::Partial };
        let mut record = TurnUsage::counted(status, input.unwrap_or(0), cached, creation, output.unwrap_or(0), thinking);
        if input.is_none() {
            (record.input_tokens, record.cached_input_tokens, record.cache_creation_tokens) = (None, cached, creation);
        }
        if output.is_none() {
            (record.output_tokens, record.reasoning_tokens) = (None, thinking);
        }
        if let (Some(input), Some(output), Some(growth)) = (input, output, ledger.growth.as_ref()) {
            let (all_input, all_output) = growth.values().fold((0, 0), |(i, o), entry| (i + entry.input, o + entry.output));
            if all_input >= input && all_output >= output {
                record.other_usage = Some(OtherTokenUsage { input_tokens: all_input - input, output_tokens: all_output - output })
                    .filter(|other| other.input_tokens > 0 || other.output_tokens > 0);
            }
        }
        record
    };
    if record.status != TurnUsageStatus::Unavailable {
        record.cache_creation_1h_tokens = creation_1h.map(|tokens| tokens.min(record.cache_creation_tokens.unwrap_or(tokens)));
        record.model_calls = Some(observed.root_requests.len() as u64);
    }
    record.speed = usage.get("speed").and_then(Value::as_str).map(str::to_string);
    record.models = observed.root_models.clone();
    record.has_subagents = observed.has_subagents;
    record.model_usage = ledger
        .growth
        .iter()
        .flatten()
        .map(|(model, entry)| ModelTokenUsage {
            model: model.clone(),
            input_tokens: entry.input,
            cached_input_tokens: entry.cached,
            cache_creation_tokens: entry.creation,
            cache_creation_1h_tokens: entry.creation_1h,
            output_tokens: entry.output,
            calls: observed.requests.get(model).map(|requests| requests.len() as u64),
            reported_cost_usd: entry.cost_usd,
        })
        .collect();
    record.reported_cost = ledger.cost;
    record
}

/// A subagent's requests, as the parent's stream showed them. Claude Code reports each request's input
/// exactly but its output only as far as the snapshot it sent, so the sum is partial.
#[derive(Debug, Clone, Default)]
pub(crate) struct ChildRequests {
    requests: Vec<(Option<String>, RequestTokens)>,
    model: Option<String>,
    /// The subagent's task ended.
    pub finished: bool,
    /// When it was first seen, among the session's subagents.
    pub order: u64,
}

impl ChildRequests {
    /// One of the subagent's assistant frames. Frames of the same message repeat its request.
    pub fn observe(&mut self, message_id: Option<&str>, model: Option<&str>, usage: &Value) {
        let tokens = RequestTokens::sample(usage);
        if tokens.input() == 0 {
            return;
        }
        if let Some(model) = model.filter(|model| *model != "<synthetic>") {
            self.model = Some(model.to_string());
        }
        if let Some(id) = message_id
            && let Some((_, seen)) = self.requests.iter_mut().find(|(seen, _)| seen.as_deref() == Some(id))
        {
            seen.output = seen.output.max(tokens.output);
            return;
        }
        self.requests.push((message_id.map(str::to_string), tokens));
    }

    /// The launch call's result reports the subagent's last request, which no frame showed when its input
    /// differs from the last one seen.
    pub fn observe_final(&mut self, usage: &Value) {
        let tokens = RequestTokens::sample(usage);
        match self.requests.last_mut() {
            Some((_, last)) if last.input() == tokens.input() => last.output = last.output.max(tokens.output),
            _ if tokens.input() > 0 => self.requests.push((None, tokens)),
            _ => {}
        }
    }

    pub fn turn_usage(&self) -> Option<TurnUsage> {
        if self.requests.is_empty() {
            return None;
        }
        let sum = self.requests.iter().fold(RequestTokens::default(), |sum, (_, request)| RequestTokens {
            uncached: sum.uncached + request.uncached,
            cached: sum.cached + request.cached,
            creation: sum.creation + request.creation,
            output: sum.output + request.output,
        });
        let mut usage = TurnUsage::counted(TurnUsageStatus::Partial, sum.input(), Some(sum.cached), Some(sum.creation), sum.output, None);
        usage.models = self.model.iter().cloned().collect();
        usage.counted_in_parent = true;
        Some(usage)
    }
}

/// The auto-compact trigger for a `window`, when Kybern or the account set Claude's auto-compact window below
/// it (T3's `claudeAutoCompactThreshold`): Claude compacts the reserve short of the setting. A setting at or
/// above the window never applies, and then nothing is known.
pub(crate) fn auto_compact_tokens(setting: Option<u64>, window: u64) -> Option<u64> {
    let setting = setting.filter(|setting| *setting > 0 && *setting < window)?;
    Some(setting.saturating_sub(AUTO_COMPACT_RESERVE_TOKENS))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_1m_model_reads_the_window_claude_code_reported_under_its_base_id() {
        let windows = context_windows(Some(&json!({
            "claude-opus-5-5": {"inputTokens": 1, "outputTokens": 1, "contextWindow": 1_000_000},
            "claude-haiku-5-5": {"inputTokens": 1, "outputTokens": 1, "contextWindow": 200_000},
        })));
        assert_eq!(context_window(&windows, "claude-opus-5-5[1m]"), Some(1_000_000));
        assert_eq!(context_window(&windows, "claude-haiku-5-5"), Some(200_000));
        assert_eq!(context_window(&windows, "claude-sonnet-5-5[1m]"), None);
    }

    #[test]
    fn an_auto_compact_window_at_or_above_the_models_says_nothing() {
        assert_eq!(auto_compact_tokens(Some(150_000), 200_000), Some(117_000));
        assert_eq!(auto_compact_tokens(Some(200_000), 200_000), None);
        assert_eq!(auto_compact_tokens(Some(400_000), 200_000), None);
        assert_eq!(auto_compact_tokens(None, 200_000), None);
    }

    #[test]
    fn an_empty_model_ledger_is_unknown_and_cannot_anchor_the_next_result() {
        let mut baseline = LedgerBaseline::zero();
        let ledger = |input: u64| json!({"claude-haiku-5-5": {"inputTokens": input, "outputTokens": 1}});
        assert!(baseline.observe(&json!({"modelUsage": {}})).growth.is_none());
        // An older CLI resumed with restored totals: they are not this turn's.
        assert!(baseline.observe(&json!({"modelUsage": ledger(90_000)})).growth.is_none());
        let growth = baseline.observe(&json!({"modelUsage": ledger(91_000)})).growth.expect("known again");
        assert_eq!(growth["claude-haiku-5-5"].input, 1_000);
    }

    #[test]
    fn a_message_delta_replaces_counts_and_keeps_the_rest() {
        let mut usage = json!({"input_tokens": 5, "cache_read_input_tokens": 40, "output_tokens": 1});
        merge_stream_usage(&mut usage, &json!({"input_tokens": null, "cache_read_input_tokens": 0, "output_tokens": 30}));
        assert_eq!(usage, json!({"input_tokens": 5, "cache_read_input_tokens": 0, "output_tokens": 30}));
    }
}
