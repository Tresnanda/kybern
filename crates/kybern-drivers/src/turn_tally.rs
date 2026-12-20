//! A turn's model requests summed into `kybern_protocol::TurnUsage` for harnesses that report tokens
//! request by request (OpenCode steps, Pi messages, Cursor model calls, Antigravity steps).
//!
//! The convention is the protocol's: `input` includes cache reads and writes, `output` includes
//! reasoning. Each harness states in its own module how its fields map onto [`Request`].

use kybern_protocol::{CostSource, ModelTokenUsage, ReportedCost, TurnUsage, TurnUsageStatus, Usage};

/// One model request, already in Kybern's convention.
#[derive(Debug, Clone, Default)]
pub(crate) struct Request {
    /// The model that answered, as the harness named it.
    pub model: Option<String>,
    /// Input tokens including `cache_read` and `cache_write`.
    pub input: u64,
    /// Cache reads; `None` when the harness does not say.
    pub cache_read: Option<u64>,
    /// Cache writes; `None` when the harness does not say.
    pub cache_write: Option<u64>,
    /// Output tokens including `reasoning`.
    pub output: u64,
    /// Reasoning tokens; `None` when the harness does not say.
    pub reasoning: Option<u64>,
    /// The harness's own cost for this request in USD; `None` when it reported none (a reported 0 is `Some(0.0)`).
    pub cost_usd: Option<f64>,
}

impl Request {
    /// A request from a harness whose input excludes the cache (OpenCode, Pi): the total is rebuilt.
    pub fn from_uncached_input(
        model: Option<String>,
        input: u64,
        cache_read: Option<u64>,
        cache_write: Option<u64>,
        output: u64,
        reasoning: Option<u64>,
        cost_usd: Option<f64>,
    ) -> Self {
        let total = input + cache_read.unwrap_or(0) + cache_write.unwrap_or(0);
        Self { model, input: total, cache_read, cache_write, output, reasoning, cost_usd }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct TurnTally {
    calls: u64,
    input: u64,
    output: u64,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    reasoning: Option<u64>,
    cost_usd: Option<f64>,
    /// Per model, in the order first used.
    models: Vec<ModelTokenUsage>,
}

impl Default for TurnTally {
    fn default() -> Self {
        Self {
            calls: 0,
            input: 0,
            output: 0,
            cache_read: Some(0),
            cache_write: Some(0),
            reasoning: Some(0),
            cost_usd: None,
            models: Vec::new(),
        }
    }
}

fn add_known(total: Option<u64>, part: Option<u64>) -> Option<u64> {
    Some(total? + part?)
}

impl TurnTally {
    pub fn add(&mut self, request: Request) {
        self.calls += 1;
        self.input += request.input;
        self.output += request.output;
        self.cache_read = add_known(self.cache_read, request.cache_read);
        self.cache_write = add_known(self.cache_write, request.cache_write);
        self.reasoning = add_known(self.reasoning, request.reasoning);
        if let Some(cost) = request.cost_usd {
            self.cost_usd = Some(self.cost_usd.unwrap_or(0.0) + cost);
        }
        let Some(model) = request.model.as_deref().filter(|model| !model.is_empty()) else { return };
        let index = match self.models.iter().position(|part| part.model == model) {
            Some(index) => index,
            None => {
                self.models.push(ModelTokenUsage { model: model.to_owned(), calls: Some(0), ..ModelTokenUsage::default() });
                self.models.len() - 1
            }
        };
        let part = &mut self.models[index];
        part.input_tokens += request.input;
        part.cached_input_tokens += request.cache_read.unwrap_or(0);
        part.cache_creation_tokens += request.cache_write.unwrap_or(0);
        part.output_tokens += request.output;
        part.calls = Some(part.calls.unwrap_or(0) + 1);
        if let Some(cost) = request.cost_usd {
            part.reported_cost_usd = Some(part.reported_cost_usd.unwrap_or(0.0) + cost);
        }
    }

    /// Nothing was counted.
    pub fn is_empty(&self) -> bool {
        self.calls == 0
    }

    /// The requests counted.
    pub fn calls(&self) -> u64 {
        self.calls
    }

    /// The harness's own cost summed over the requests that had one; `None` when none did.
    pub fn cost_usd(&self) -> Option<f64> {
        self.cost_usd
    }

    /// The record for the turn. `status` is what the caller knows about completeness; a tally with no
    /// request is `unavailable` whatever it is.
    pub fn turn_usage(&self, status: TurnUsageStatus) -> TurnUsage {
        if self.is_empty() {
            return TurnUsage::unavailable();
        }
        let mut usage = TurnUsage::counted(status, self.input, self.cache_read, self.cache_write, self.output, self.reasoning);
        usage.model_calls = Some(self.calls);
        usage.models = self.models.iter().map(|part| part.model.clone()).collect();
        usage.model_usage = self.models.clone();
        usage.reported_cost = self.cost_usd.map(|usd| ReportedCost { usd, source: CostSource::Harness });
        usage
    }

    /// The same counts in the legacy shape (input without cache), for `DriverEvent::TurnCompleted::usage`.
    pub fn legacy(&self) -> Usage {
        self.turn_usage(TurnUsageStatus::Complete).legacy()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_sum_with_input_including_the_cache() {
        let mut tally = TurnTally::default();
        tally.add(Request::from_uncached_input(Some("anthropic/sonnet".into()), 100, Some(900), Some(50), 40, Some(10), Some(0.02)));
        tally.add(Request::from_uncached_input(Some("anthropic/sonnet".into()), 20, Some(1_000), Some(0), 30, Some(0), Some(0.01)));
        tally.add(Request::from_uncached_input(Some("openai/mini".into()), 5, Some(0), Some(0), 6, None, None));
        let usage = tally.turn_usage(TurnUsageStatus::Complete);
        assert_eq!(usage.input_tokens, Some(100 + 900 + 50 + 20 + 1_000 + 5));
        assert_eq!(usage.cached_input_tokens, Some(1_900));
        assert_eq!(usage.cache_creation_tokens, Some(50));
        assert_eq!(usage.output_tokens, Some(76));
        // One request did not say how much was reasoning, so the figure stays unknown.
        assert_eq!(usage.reasoning_tokens, None);
        assert_eq!(usage.model_calls, Some(3));
        assert_eq!(usage.models, ["anthropic/sonnet", "openai/mini"]);
        assert_eq!(usage.model_usage[0].calls, Some(2));
        assert_eq!(usage.model_usage[0].reported_cost_usd, Some(0.03));
        let cost = usage.reported_cost.expect("a request reported a cost");
        assert!((cost.usd - 0.03).abs() < 1e-12);
        assert_eq!(cost.source, CostSource::Harness);
        let legacy = usage.legacy();
        assert_eq!((legacy.input_tokens, legacy.cache_read_tokens, legacy.cache_write_tokens, legacy.output_tokens), (125, 1_900, 50, 76));
    }

    #[test]
    fn a_reported_zero_cost_stays_zero_and_a_missing_one_stays_missing() {
        let mut free = TurnTally::default();
        free.add(Request::from_uncached_input(None, 10, Some(0), Some(0), 5, Some(0), Some(0.0)));
        assert_eq!(free.cost_usd(), Some(0.0));
        let mut unknown = TurnTally::default();
        unknown.add(Request::from_uncached_input(None, 10, Some(0), Some(0), 5, Some(0), None));
        assert_eq!(unknown.cost_usd(), None);
        assert_eq!(unknown.turn_usage(TurnUsageStatus::Complete).reported_cost, None);
    }

    #[test]
    fn an_empty_tally_is_unavailable() {
        assert_eq!(TurnTally::default().turn_usage(TurnUsageStatus::Complete), TurnUsage::unavailable());
    }
}
