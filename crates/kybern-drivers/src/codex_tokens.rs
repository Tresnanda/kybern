//! Codex's token counts, read the way T3 Code reads them (`CodexTurnTokenUsage.ts`).
//!
//! `thread/tokenUsage/updated` carries the thread's running `total` and the newest response's `last`.
//! `inputTokens` includes `cachedInputTokens` (and `cacheWriteInputTokens` when Codex sends it) and
//! `outputTokens` includes `reasoningOutputTokens`. A turn's tokens are the growth of `total` while it runs.

use kybern_protocol::{ModelTokenUsage, TurnUsage, TurnUsageStatus};
use serde_json::Value;

/// One `total` or `last` breakdown.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct CodexTokens {
    pub input: u64,
    pub cached: u64,
    pub creation: Option<u64>,
    pub output: u64,
    pub reasoning: u64,
}

impl CodexTokens {
    pub fn parse(value: &Value) -> Self {
        let field = |key: &str| value.get(key).and_then(Value::as_u64);
        Self {
            input: field("inputTokens").unwrap_or(0),
            cached: field("cachedInputTokens").unwrap_or(0),
            creation: field("cacheWriteInputTokens"),
            output: field("outputTokens").unwrap_or(0),
            reasoning: field("reasoningOutputTokens").unwrap_or(0),
        }
    }

    fn regressed_from(&self, previous: &Self) -> bool {
        self.input < previous.input || self.cached < previous.cached || self.output < previous.output || self.reasoning < previous.reasoning
    }

    fn is_zero(&self) -> bool {
        self.input == 0 && self.cached == 0 && self.output == 0 && self.reasoning == 0
    }
}

/// What one turn (the root's or a subagent's) has used so far.
#[derive(Debug, Clone, Default)]
pub(crate) struct TurnTokens {
    input: u64,
    cached: u64,
    creation: Option<u64>,
    output: u64,
    reasoning: u64,
    /// Updates that added tokens: one per model response.
    calls: u64,
    /// An update added tokens to this turn.
    pub observed: bool,
}

/// A Codex thread's running total and the turn it is counting for.
#[derive(Debug, Clone, Default)]
pub(crate) struct TokenLedger {
    /// `total` at the previous update. `None` until the first one after a spawn, resume or fork.
    baseline: Option<CodexTokens>,
    /// `last` at the previous update: a total that went backwards with the same `last` is no new response.
    last: Option<CodexTokens>,
    turn: TurnTokens,
    /// The turn spawned subagents.
    pub has_subagents: bool,
}

impl TokenLedger {
    /// A new turn starts counting from the current total.
    pub fn start_turn(&mut self) {
        self.turn = TurnTokens { creation: Some(0), ..TurnTokens::default() };
        self.has_subagents = false;
    }

    /// An update from a turn that is not the one counting (a turn that already ended, or another one):
    /// it moves the baseline only. Once the current turn has counted tokens, a lower total from another
    /// turn is stale (T3 #54918), not a reset of the current turn, and is ignored.
    pub fn observe_other_turn(&mut self, total: CodexTokens, last: CodexTokens) {
        if self.turn.observed && self.baseline.is_some_and(|baseline| total.regressed_from(&baseline)) {
            return;
        }
        self.baseline = Some(total);
        self.last = Some(last);
    }

    /// An update for the turn counting now. Its tokens are the growth of `total`; without a baseline (the
    /// first update after a resume) or when the total went backwards (a rollback), the newest response
    /// `last` stands for it, unless `last` is the response already counted.
    pub fn observe(&mut self, total: CodexTokens, last: CodexTokens) {
        let delta = match self.baseline {
            Some(previous) if !total.regressed_from(&previous) => CodexTokens {
                input: total.input - previous.input,
                cached: total.cached - previous.cached,
                creation: match (total.creation, previous.creation) {
                    (Some(after), Some(before)) if after >= before => Some(after - before),
                    _ => None,
                },
                output: total.output - previous.output,
                reasoning: total.reasoning - previous.reasoning,
            },
            Some(_) if self.last == Some(last) => CodexTokens::default(),
            _ => last,
        };
        self.baseline = Some(total);
        self.last = Some(last);
        let turn = &mut self.turn;
        if !delta.is_zero() {
            turn.observed = true;
            turn.calls += 1;
        }
        turn.input += delta.input;
        turn.cached += delta.cached;
        turn.output += delta.output;
        turn.reasoning += delta.reasoning;
        turn.creation = match (turn.creation, delta.creation) {
            (Some(sum), Some(more)) => Some(sum + more),
            _ => None,
        };
    }

    /// The counting turn's tokens so far. `completed`: it ended normally. `model` and `speed` are the
    /// thread's model and service tier as Codex last reported them (a reroute replaces the model).
    pub fn usage(&self, completed: bool, model: Option<&str>, speed: Option<&str>) -> TurnUsage {
        let turn = &self.turn;
        let mut usage = if turn.observed {
            let status = if completed { TurnUsageStatus::Complete } else { TurnUsageStatus::Partial };
            let mut usage = TurnUsage::counted(status, turn.input, Some(turn.cached), turn.creation, turn.output, Some(turn.reasoning));
            usage.model_calls = Some(turn.calls);
            // Codex's thread ledger is the main agent's alone: its one model carries the whole turn.
            usage.model_usage = model
                .map(|model| ModelTokenUsage {
                    model: model.to_string(),
                    input_tokens: turn.input,
                    cached_input_tokens: usage.cached_input_tokens.unwrap_or(0),
                    cache_creation_tokens: usage.cache_creation_tokens.unwrap_or(0),
                    cache_creation_1h_tokens: None,
                    output_tokens: turn.output,
                    calls: Some(turn.calls),
                    reported_cost_usd: None,
                })
                .into_iter()
                .collect();
            usage
        } else {
            TurnUsage::unavailable()
        };
        usage.models = model.map(str::to_string).into_iter().collect();
        usage.speed = speed.map(str::to_string);
        usage.has_subagents = self.has_subagents;
        usage
    }

    /// End the counting turn and give its tokens.
    pub fn finish(&mut self, completed: bool, model: Option<&str>, speed: Option<&str>) -> TurnUsage {
        let usage = self.usage(completed, model, speed);
        self.start_turn();
        usage
    }

    /// Whether the current turn has counted anything.
    #[cfg(test)]
    pub fn counting(&self) -> bool {
        self.turn.observed
    }
}
