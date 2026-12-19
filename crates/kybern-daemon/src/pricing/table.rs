//! LiteLLM's price document read into per-model rates: a port of `parseRateTable` and `lookupRate` in T3 Code's
//! `apps/server/src/usage/usagePricing.ts`. Iteration follows the document's key order, as JavaScript's `Map`
//! does, because bare-name aliases depend on it.
use indexmap::IndexMap;
use serde_json::{Map, Value};
use std::sync::Arc;

/// USD per token for each kind of token one request bills.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TokenRates {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    /// Cache writes with the 5-minute TTL.
    pub cache_write: f64,
    /// Cache writes with a 1-hour TTL; the 5-minute rate when unpublished.
    pub cache_write_1h: f64,
}

impl TokenRates {
    fn scaled(self, multiple: f64) -> Self {
        Self {
            input: self.input * multiple,
            output: self.output * multiple,
            cache_read: self.cache_read * multiple,
            cache_write: self.cache_write * multiple,
            cache_write_1h: self.cache_write_1h * multiple,
        }
    }
}

/// The standard rates and, where published, the fast (priority) and ultrafast ones.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SpeedRates {
    pub standard: TokenRates,
    pub fast: Option<TokenRates>,
    pub ultrafast: Option<TokenRates>,
}

/// A request whose prompt exceeds `threshold_tokens` bills every token at this tier.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ContextTier {
    pub threshold_tokens: u64,
    pub rate: SpeedRates,
}

/// One model's rates. LiteLLM's flex and batch variants are left out: harnesses do not record them.
#[derive(Clone, Debug, PartialEq)]
pub struct ModelRate {
    pub(crate) speeds: SpeedRates,
    /// Sorted by descending threshold.
    pub(crate) context_tiers: Vec<ContextTier>,
}

impl ModelRate {
    pub fn standard(&self) -> TokenRates {
        self.speeds.standard
    }
}

/// Every model LiteLLM prices, under its lowercased name, its bare name and its `alias_of` names.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RateTable {
    rates: IndexMap<String, Arc<ModelRate>>,
}

/// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS: [&str; 10] =
    ["anthropic", "deepseek", "gemini", "meta", "minimax", "mistral", "moonshot", "openai", "xai", "zai"];

/// Synthetic messages are unbilled; bare family names are generation-ambiguous and stay unpriced.
const UNPRICEABLE_MODELS: [&str; 6] = ["<synthetic>", "synthetic", "opus", "sonnet", "haiku", "fable"];

/// The rate fields [`RateTable::parse`] reads, each with an optional `_above_<N>k_tokens` tier and an optional
/// `_priority` / `_ultrafast` speed after it.
const RATE_FIELDS: [&str; 5] = [
    "input_cost_per_token",
    "output_cost_per_token",
    "cache_read_input_token_cost",
    "cache_creation_input_token_cost",
    "cache_creation_input_token_cost_above_1hr",
];

fn number(entry: &Map<String, Value>, key: &str) -> Option<f64> {
    entry.get(key).and_then(Value::as_f64).filter(|value| value.is_finite())
}

/// Missing cache rates fall back to input pricing, or to the standard rates' ratio for a tier or speed, and a
/// missing 1-hour write rate to the 5-minute one.
fn read_token_rates(
    entry: &Map<String, Value>,
    suffix: &str,
    standard: Option<&TokenRates>,
    output_fallback: Option<f64>,
) -> Option<TokenRates> {
    let input = number(entry, &format!("input_cost_per_token{suffix}"))?;
    let output = number(entry, &format!("output_cost_per_token{suffix}")).or(output_fallback)?;
    let cache_rate = |name: &str, field: fn(&TokenRates) -> f64, fallback: f64| {
        number(entry, &format!("{name}{suffix}")).unwrap_or_else(|| match standard {
            Some(standard) if standard.input > 0.0 => field(standard) / standard.input * input,
            _ => fallback,
        })
    };
    let cache_write = cache_rate("cache_creation_input_token_cost", |rates| rates.cache_write, input);
    Some(TokenRates {
        input,
        output,
        cache_read: cache_rate("cache_read_input_token_cost", |rates| rates.cache_read, input),
        cache_write,
        cache_write_1h: cache_rate("cache_creation_input_token_cost_above_1hr", |rates| rates.cache_write_1h, cache_write),
    })
}

/// Anthropic's fast mode: a multiple of the standard rates in `provider_specific_entry.fast`.
fn fast_multiplier(entry: &Map<String, Value>) -> Option<f64> {
    entry.get("provider_specific_entry").and_then(Value::as_object).and_then(|specific| number(specific, "fast")).filter(|fast| *fast > 0.0)
}

fn read_speed_rates(entry: &Map<String, Value>, standard: TokenRates, suffix: &str) -> SpeedRates {
    let fast = match fast_multiplier(entry) {
        Some(multiple) => Some(standard.scaled(multiple)),
        None => read_token_rates(entry, &format!("{suffix}_priority"), Some(&standard), None),
    };
    SpeedRates { standard, fast, ultrafast: read_token_rates(entry, &format!("{suffix}_ultrafast"), Some(&standard), None) }
}

/// `input_cost_per_token_above_<N>k_tokens`, optionally with `_priority` or `_ultrafast`: the `<N>` digits.
fn context_tier_threshold(key: &str) -> Option<&str> {
    let rest = key.strip_prefix("input_cost_per_token_above_")?;
    let (digits, tail) = rest.split_once("k_tokens")?;
    let valid = (1..=7).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_digit());
    (valid && matches!(tail, "" | "_priority" | "_ultrafast")).then_some(digits)
}

/// Fields a tier omits fall back to base rates, so a priority-only tier still prices standard requests at base.
fn read_context_tiers(entry: &Map<String, Value>, base: TokenRates) -> Vec<ContextTier> {
    let mut thresholds: Vec<&str> = Vec::new();
    for key in entry.keys() {
        if let Some(digits) = context_tier_threshold(key)
            && !thresholds.contains(&digits)
        {
            thresholds.push(digits);
        }
    }
    let mut tiers: Vec<ContextTier> = thresholds
        .into_iter()
        .map(|digits| {
            let suffix = format!("_above_{digits}k_tokens");
            let standard = read_token_rates(entry, &suffix, Some(&base), Some(base.output)).unwrap_or(base);
            ContextTier { threshold_tokens: digits.parse::<u64>().unwrap_or(0) * 1_000, rate: read_speed_rates(entry, standard, &suffix) }
        })
        .collect();
    tiers.sort_by_key(|tier| std::cmp::Reverse(tier.threshold_tokens));
    tiers
}

fn normalize_rate_key(model: &str) -> String {
    model.trim().to_lowercase()
}

fn bare_model_name(key: &str) -> &str {
    key.rfind('/').map_or(key, |slash| &key[slash + 1..])
}

/// Only Bedrock's base ID gives a bare alias; its regional (us., eu.) and GovCloud IDs carry markups.
fn bedrock_base_model_name(key: &str) -> &str {
    key.strip_prefix("anthropic.").unwrap_or(key)
}

/// Claude's bracketed context variants (`claude-opus-5-5[1m]`) price at the base name, the only one LiteLLM lists.
fn strip_variant_suffix(key: &str) -> &str {
    key.find('[').map_or(key, |bracket| &key[..bracket])
}

/// Resellers often omit speed and context tiers, so a missing tier fills from the other entry instead of conflicting.
fn merge_speed_rates(a: &SpeedRates, b: &SpeedRates) -> Option<SpeedRates> {
    let fast = a.fast.or(b.fast);
    let ultrafast = a.ultrafast.or(b.ultrafast);
    let same = a.standard == b.standard && fast == b.fast.or(fast) && ultrafast == b.ultrafast.or(ultrafast);
    same.then_some(SpeedRates { standard: a.standard, fast, ultrafast })
}

fn merge_context_tiers(a: &[ContextTier], b: &[ContextTier]) -> Option<Vec<ContextTier>> {
    if a.is_empty() {
        return Some(b.to_vec());
    }
    if b.is_empty() {
        return Some(a.to_vec());
    }
    if a.len() != b.len() {
        return None;
    }
    a.iter()
        .zip(b)
        .map(|(tier, other)| {
            let rate = merge_speed_rates(&tier.rate, &other.rate)?;
            (tier.threshold_tokens == other.threshold_tokens).then_some(ContextTier { threshold_tokens: tier.threshold_tokens, rate })
        })
        .collect()
}

fn merge_alias_rate(a: &ModelRate, b: &ModelRate) -> Option<ModelRate> {
    Some(ModelRate {
        speeds: merge_speed_rates(&a.speeds, &b.speeds)?,
        context_tiers: merge_context_tiers(&a.context_tiers, &b.context_tiers)?,
    })
}

/// Gives each provider-qualified name its bare name (`anthropic/claude-x` → `claude-x`) unless one exists: a
/// first-party provider's rate wins, and providers that disagree leave the bare name unpriced.
fn add_bare_names(table: &mut IndexMap<String, Arc<ModelRate>>) {
    struct Candidate {
        rate: Option<Arc<ModelRate>>,
        first_party: bool,
    }
    let mut candidates: IndexMap<String, Candidate> = IndexMap::new();
    for (key, rate) in table.iter() {
        let slash = key.find('/');
        let alias = match slash {
            None => bedrock_base_model_name(key),
            Some(_) => bare_model_name(key),
        };
        if alias.is_empty() || alias == key || table.contains_key(alias) {
            continue;
        }
        let first_party = slash.is_some_and(|slash| FIRST_PARTY_PROVIDERS.contains(&&key[..slash]));
        match candidates.get(alias) {
            None => {
                candidates.insert(alias.to_string(), Candidate { rate: Some(rate.clone()), first_party });
            }
            Some(held) if first_party && !held.first_party => {
                candidates.insert(alias.to_string(), Candidate { rate: Some(rate.clone()), first_party });
            }
            Some(Candidate { rate: Some(held), first_party: held_first_party }) if first_party == *held_first_party => {
                let merged = merge_alias_rate(held, rate).map(Arc::new);
                candidates.insert(alias.to_string(), Candidate { rate: merged, first_party });
            }
            Some(_) => {}
        }
    }
    for (alias, candidate) in candidates {
        if let Some(rate) = candidate.rate {
            table.insert(alias, rate);
        }
    }
}

impl RateTable {
    /// Reads LiteLLM's `model_prices_and_context_window.json`. Models without both an input and an output rate are
    /// dropped rather than priced low; `alias_of` names take their target's rate.
    pub fn parse(document: &Value) -> Self {
        let mut table: IndexMap<String, Arc<ModelRate>> = IndexMap::new();
        let Some(document) = document.as_object() else {
            return Self::default();
        };
        let mut alias_targets: IndexMap<String, String> = IndexMap::new();
        for (name, entry) in document {
            let Some(entry) = entry.as_object() else { continue };
            let key = normalize_rate_key(name);
            if key.is_empty() {
                continue;
            }
            let Some(standard) = read_token_rates(entry, "", None, None) else {
                if let Some(target) = entry.get("alias_of").and_then(Value::as_str) {
                    alias_targets.insert(key, normalize_rate_key(target));
                }
                continue;
            };
            let rate = ModelRate { speeds: read_speed_rates(entry, standard, ""), context_tiers: read_context_tiers(entry, standard) };
            table.insert(key, Arc::new(rate));
        }
        add_bare_names(&mut table);

        // Aliases come after priced entries so they cannot void or replace a bare name a priced entry supplies.
        let mut aliases: IndexMap<String, Arc<ModelRate>> = IndexMap::new();
        for (key, target) in &alias_targets {
            if table.contains_key(key) {
                continue;
            }
            let mut next = Some(target);
            // Bounded so a cyclic alias_of chain cannot loop forever.
            let mut hops = 0;
            while let Some(name) = next
                && hops <= alias_targets.len()
            {
                if let Some(rate) = table.get(name) {
                    aliases.insert(key.clone(), rate.clone());
                    break;
                }
                next = alias_targets.get(name);
                hops += 1;
            }
        }
        table.extend(aliases);
        add_bare_names(&mut table);
        Self { rates: table }
    }

    /// How many names (with aliases) have a rate.
    pub fn len(&self) -> usize {
        self.rates.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rates.is_empty()
    }

    /// The rate for a model id as a harness reports it: case and whitespace ignored, a `[1m]`-style suffix
    /// dropped. `<synthetic>` and bare family names (`opus`, `sonnet`) have none.
    pub fn lookup(&self, model: &str) -> Option<&ModelRate> {
        let key = normalize_rate_key(model);
        let key = strip_variant_suffix(&key);
        let bare = bare_model_name(key);
        if bare.is_empty() || UNPRICEABLE_MODELS.contains(&bare) {
            return None;
        }
        self.rates.get(key).map(Arc::as_ref)
    }

    /// A priceable model this table has no rate for; a newer table may list it.
    pub fn is_unlisted(&self, model: &str) -> bool {
        let key = normalize_rate_key(model);
        let bare = bare_model_name(strip_variant_suffix(&key));
        !bare.is_empty() && !UNPRICEABLE_MODELS.contains(&bare) && self.lookup(model).is_none()
    }
}

/// LiteLLM's document cut down to what [`RateTable::parse`] reads, which parses to the same table: the rate fields
/// (all tiers, `_priority` and `_ultrafast`), `provider_specific_entry.fast`, and `alias_of` for unpriced names.
/// Entries with neither rates nor an alias are dropped. Key order is kept.
pub fn trim_document(document: &Value) -> Value {
    let mut trimmed = Map::new();
    let Some(document) = document.as_object() else {
        return Value::Object(trimmed);
    };
    for (name, entry) in document {
        let Some(entry) = entry.as_object() else { continue };
        let mut kept = Map::new();
        for (field, value) in entry {
            if is_rate_field(field) && value.as_f64().is_some_and(f64::is_finite) {
                kept.insert(field.clone(), value.clone());
            }
        }
        if let Some(fast) = fast_multiplier(entry) {
            kept.insert("provider_specific_entry".into(), serde_json::json!({ "fast": fast }));
        }
        if kept.contains_key("input_cost_per_token") && kept.contains_key("output_cost_per_token") {
            trimmed.insert(name.clone(), Value::Object(kept));
        } else if let Some(target) = entry.get("alias_of").and_then(Value::as_str) {
            trimmed.insert(name.clone(), serde_json::json!({ "alias_of": target }));
        }
    }
    Value::Object(trimmed)
}

/// `<rate field>[_above_<N>k_tokens][_priority|_ultrafast]`.
fn is_rate_field(field: &str) -> bool {
    RATE_FIELDS.iter().any(|base| {
        let Some(rest) = field.strip_prefix(base) else { return false };
        let rest = rest.strip_suffix("_priority").or_else(|| rest.strip_suffix("_ultrafast")).unwrap_or(rest);
        if rest.is_empty() {
            return true;
        }
        rest.strip_prefix("_above_")
            .and_then(|tier| tier.strip_suffix("k_tokens"))
            .is_some_and(|digits| (1..=7).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_digit()))
    })
}
