//! What a turn's tokens cost at list price: a port of `priceUsageWithCacheSavings` in T3 Code's
//! `apps/server/src/usage/usagePricing.ts`.
use super::table::{ModelRate, RateTable, TokenRates};
use serde::Serialize;

/// Tokens of one request or turn, in T3 Code's `TurnTokenUsage` convention: each total includes its parts, as
/// Claude Code's turn totals and Codex count them.
///
/// **`input` is the whole prompt, cache included.** Anthropic's raw API `usage.input_tokens` counts only the
/// uncached part (cache reads and writes are reported beside it in `cache_read_input_tokens` and
/// `cache_creation_input_tokens`), so it must not be passed as `input`: add the three. OpenAI's and Codex's
/// `input_tokens` already include `cached_tokens` and pass as is. A record whose parts exceed their total is
/// clamped and logged when priced, never charged as negative input.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Tokens {
    /// Every prompt token: uncached input plus `cached_input` plus `cache_creation`.
    pub input: u64,
    /// Prompt tokens read from the cache.
    pub cached_input: u64,
    /// Prompt tokens written to the cache, at either TTL.
    pub cache_creation: u64,
    /// The part of `cache_creation` written with a 1-hour TTL; 0 when unknown.
    pub cache_creation_1h: u64,
    /// Every generated token, reasoning included.
    pub output: u64,
    /// The part of `output` spent reasoning. Already billed in `output`; never charged again.
    pub reasoning: u64,
}

impl Tokens {
    /// Prompt tokens neither read from nor written to the cache.
    pub fn uncached_input(&self) -> u64 {
        self.input.saturating_sub(self.cached_input.saturating_add(self.cache_creation))
    }

    fn prompt(&self) -> u64 {
        self.uncached_input() + self.cached_input + self.cache_creation
    }

    /// These tokens with every part inside its total. A part larger than its total is a caller bug (most often
    /// Anthropic's cache-exclusive `input_tokens` passed as `input`): the total is raised to the parts and the
    /// first such record is logged.
    fn clamped(self) -> Self {
        let prompt_parts = self.cached_input.saturating_add(self.cache_creation);
        if prompt_parts <= self.input && self.cache_creation_1h <= self.cache_creation && self.reasoning <= self.output {
            return self;
        }
        static WARNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
            tracing::warn!(tokens = ?self, "token parts exceed their totals; is `input` missing the cache tokens?");
        }
        Self {
            input: self.input.max(prompt_parts),
            cache_creation_1h: self.cache_creation_1h.min(self.cache_creation),
            reasoning: self.reasoning.min(self.output),
            ..self
        }
    }
}

/// The service tier a request ran at.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Speed {
    #[default]
    Standard,
    /// Claude Code's fast mode, Codex's `priority` (shown as Fast) tier.
    Fast,
    Ultrafast,
}

impl Speed {
    /// The tier a harness names: Claude Code's `usage.speed` or Codex's `service_tier`. Missing, `default`,
    /// `flex` and unknown tiers bill as standard, as in T3 Code.
    pub fn from_tier(tier: Option<&str>) -> Self {
        match tier {
            Some("fast" | "priority") => Self::Fast,
            Some("ultrafast") => Self::Ultrafast,
            _ => Self::Standard,
        }
    }
}

/// Where a cost came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CostSource {
    /// The model's list price from the rate table.
    ModelPriced,
    /// The harness's own figure for the turn (Claude Code's `total_cost_usd`).
    ProviderReported,
    /// No rate for this model and no reported figure: show it as unpriced, never as $0.
    Unpriced,
}

/// The cost split by token kind. Sums to the estimate's cost.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
pub struct CategoryCost {
    pub input: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub output: f64,
}

impl CategoryCost {
    fn at(tokens: &Tokens, rates: &TokenRates) -> Self {
        let one_hour = tokens.cache_creation_1h.min(tokens.cache_creation);
        Self {
            input: tokens.uncached_input() as f64 * rates.input,
            cache_read: tokens.cached_input as f64 * rates.cache_read,
            cache_write: (tokens.cache_creation - one_hour) as f64 * rates.cache_write + one_hour as f64 * rates.cache_write_1h,
            output: tokens.output as f64 * rates.output,
        }
    }

    fn total(&self) -> f64 {
        self.input + self.cache_read + self.cache_write + self.output
    }

    fn scaled(self, scale: f64) -> Self {
        Self {
            input: self.input * scale,
            cache_read: self.cache_read * scale,
            cache_write: self.cache_write * scale,
            output: self.output * scale,
        }
    }
}

/// One record to price.
#[derive(Clone, Copy, Debug)]
pub struct Usage<'a> {
    /// The model id the harness reports for the tokens, such as `claude-opus-5-5[1m]` or `gpt-5.5`.
    pub model: &'a str,
    pub tokens: Tokens,
    pub speed: Speed,
    /// Model requests summed into `tokens`. Context tiers apply per request, so a turn of several calls is
    /// compared by its average prompt. 0 and 1 both mean one.
    pub model_calls: u32,
    /// The harness's own cost for exactly these tokens, preferred over list price when given.
    pub reported_cost_usd: Option<f64>,
}

impl<'a> Usage<'a> {
    pub fn new(model: &'a str, tokens: Tokens) -> Self {
        Self { model, tokens, speed: Speed::Standard, model_calls: 1, reported_cost_usd: None }
    }

    pub fn speed(self, speed: Speed) -> Self {
        Self { speed, ..self }
    }

    pub fn model_calls(self, model_calls: u32) -> Self {
        Self { model_calls, ..self }
    }

    pub fn reported_cost(self, reported_cost_usd: Option<f64>) -> Self {
        Self { reported_cost_usd, ..self }
    }
}

/// The price of one [`Usage`].
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Estimate {
    /// USD; `None` exactly when `source` is [`CostSource::Unpriced`].
    pub cost_usd: Option<f64>,
    pub source: CostSource,
    /// The split by token kind, scaled to a reported cost; `None` without a rate for the model.
    pub categories: Option<CategoryCost>,
    /// What the fast or ultrafast tier added over standard, in the same scale as `cost_usd`.
    pub speed_premium_usd: f64,
    /// What the cache reads saved: their cost at the uncached input rate minus their cost as cache reads.
    pub cache_savings_usd: f64,
}

impl Estimate {
    fn unsplit(cost_usd: Option<f64>, source: CostSource, cache_savings_usd: f64) -> Self {
        Self { cost_usd, source, categories: None, speed_premium_usd: 0.0, cache_savings_usd }
    }
}

/// The rates a request pays: its context tier (by average prompt per call) at its speed. A tier without the
/// speed keeps the base tier's rate for that speed, then the tier's standard rate.
fn rates_at(rate: &ModelRate, speed: Speed, tokens: &Tokens, model_calls: u32) -> TokenRates {
    let prompt = tokens.prompt() as f64 / f64::from(model_calls.max(1));
    let tier = rate.context_tiers.iter().find(|tier| prompt > tier.threshold_tokens as f64).map(|tier| &tier.rate);
    let pick = |speeds: &super::table::SpeedRates| match speed {
        Speed::Standard => Some(speeds.standard),
        Speed::Fast => speeds.fast,
        Speed::Ultrafast => speeds.ultrafast,
    };
    match speed {
        Speed::Standard => tier.unwrap_or(&rate.speeds).standard,
        _ => tier.and_then(pick).or_else(|| pick(&rate.speeds)).unwrap_or(tier.unwrap_or(&rate.speeds).standard),
    }
}

impl RateTable {
    /// Prices `usage`. A valid reported cost (finite, not negative) wins and the list-price split is scaled to
    /// it; otherwise the model's list price; otherwise unpriced.
    pub fn estimate(&self, usage: &Usage) -> Estimate {
        let tokens = &usage.tokens.clamped();
        let reported = usage.reported_cost_usd.filter(|cost| cost.is_finite() && *cost >= 0.0);
        let Some(rate) = self.lookup(usage.model) else {
            return match reported {
                Some(cost) => Estimate::unsplit(Some(cost), CostSource::ProviderReported, 0.0),
                None => Estimate::unsplit(None, CostSource::Unpriced, 0.0),
            };
        };
        let rates = rates_at(rate, usage.speed, tokens, usage.model_calls);
        let cache_savings_usd = tokens.cached_input as f64 * (rates.input - rates.cache_read);
        let list = CategoryCost::at(tokens, &rates);
        let list_usd = list.total();
        if let Some(cost) = reported
            && list_usd <= 0.0
        {
            return Estimate::unsplit(Some(cost), CostSource::ProviderReported, cache_savings_usd);
        }
        let premium_usd = match usage.speed {
            Speed::Standard => 0.0,
            _ => list_usd - CategoryCost::at(tokens, &rates_at(rate, Speed::Standard, tokens, usage.model_calls)).total(),
        };
        let scale = reported.map_or(1.0, |cost| cost / list_usd);
        Estimate {
            cost_usd: Some(reported.unwrap_or(list_usd)),
            source: if reported.is_some() { CostSource::ProviderReported } else { CostSource::ModelPriced },
            categories: Some(list.scaled(scale)),
            speed_premium_usd: premium_usd * scale,
            cache_savings_usd,
        }
    }
}
