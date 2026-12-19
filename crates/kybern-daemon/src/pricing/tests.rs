use super::*;
use crate::network::testutil::TempDir;
use serde_json::json;

/// LiteLLM-shaped entries copied from the document of 2026-12-19, so regenerating the shipped copy never moves the
/// prices asserted here.
fn fixture_document() -> Value {
    json!({
        "claude-opus-5-5": { "input_cost_per_token": 4e-6, "output_cost_per_token": 2e-5,
            "cache_read_input_token_cost": 2e-7, "cache_creation_input_token_cost": 5e-6,
            "cache_creation_input_token_cost_above_1hr": 8e-6, "provider_specific_entry": { "fast": 2.0 } },
        "claude-opus-latest": { "alias_of": "claude-opus-5-5" },
        "claude-sonnet-5-5": { "input_cost_per_token": 2e-6, "output_cost_per_token": 1e-5,
            "cache_read_input_token_cost": 1e-7, "cache_creation_input_token_cost": 2.5e-6,
            "cache_creation_input_token_cost_above_1hr": 4e-6 },
        "claude-haiku-5-5": { "input_cost_per_token": 1e-7, "output_cost_per_token": 5e-7,
            "cache_read_input_token_cost": 1e-8, "cache_creation_input_token_cost": 1.25e-7,
            "cache_creation_input_token_cost_above_1hr": 2e-7,
            "input_cost_per_token_above_100k_tokens": 5e-7, "output_cost_per_token_above_100k_tokens": 2.5e-6,
            "cache_read_input_token_cost_above_100k_tokens": 5e-8,
            "cache_creation_input_token_cost_above_100k_tokens": 6.25e-7,
            "cache_creation_input_token_cost_above_1hr_above_100k_tokens": 1e-6 },
        "anthropic/claude-haiku-4-5-20251001": { "input_cost_per_token": 1e-6, "output_cost_per_token": 5e-6 },
        "gpt-5.5": { "input_cost_per_token": 5e-6, "output_cost_per_token": 3e-5, "cache_read_input_token_cost": 5e-7,
            "input_cost_per_token_above_272k_tokens": 1e-5, "output_cost_per_token_above_272k_tokens": 4.5e-5,
            "cache_read_input_token_cost_above_272k_tokens": 1e-6,
            "input_cost_per_token_priority": 1.25e-5, "output_cost_per_token_priority": 7.5e-5,
            "cache_read_input_token_cost_priority": 1.25e-6 },
        "gpt-5.3-codex": { "input_cost_per_token": 1.75e-6, "output_cost_per_token": 1.4e-5,
            "cache_read_input_token_cost": 1.75e-7, "input_cost_per_token_priority": 3.5e-6,
            "output_cost_per_token_priority": 2.8e-5, "cache_read_input_token_cost_priority": 3.5e-7 },
    })
}

fn fixture() -> RateTable {
    RateTable::parse(&fixture_document())
}

fn close(actual: f64, expected: f64) {
    assert!((actual - expected).abs() <= 1e-9 * expected.abs().max(1.0), "{actual} != {expected}");
}

fn tokens(uncached: u64, cache_read: u64, cache_write: u64, output: u64) -> Tokens {
    Tokens {
        input: uncached + cache_read + cache_write,
        cached_input: cache_read,
        cache_creation: cache_write,
        output,
        ..Tokens::default()
    }
}

#[test]
fn the_shipped_copy_is_trimmed_and_prices_thousands_of_models() {
    let saved = read_saved(&shipped_bytes().unwrap()).unwrap();
    assert_eq!(trim_document(&saved.document), saved.document, "regenerate it with the ignored test");
    assert!(RateTable::parse(&saved.document).len() > 1_000);
    assert_eq!(saved.fetched_at_ms, SHIPPED_FETCHED_AT_MS, "the regenerate test writes both");
}

#[test]
fn trimming_keeps_every_rate_the_parser_reads() {
    let document = json!({
        "Provider-A/Example": { "input_cost_per_token": 1e-6, "output_cost_per_token": 5e-6, "mode": "chat",
            "input_cost_per_token_batches": 5e-7, "cache_read_input_token_cost_flex": 1e-8,
            "cache_creation_input_token_cost_above_1hr_above_200k_tokens": 4e-6,
            "input_cost_per_token_above_200k_tokens_priority": 3e-6, "output_cost_per_token_above_200k_tokens_priority": 9e-6,
            "provider_specific_entry": { "us": 1.1, "fast": 6 } },
        "provider-b/example": { "alias_of": "provider-a/example", "max_tokens": 10 },
        "image-only": { "output_cost_per_image": 0.04 },
    });
    let trimmed = trim_document(&document);
    assert_eq!(RateTable::parse(&trimmed), RateTable::parse(&document));
    assert!(trimmed.get("image-only").is_none());
    assert!(trimmed["Provider-A/Example"].get("input_cost_per_token_batches").is_none());
    assert_eq!(trim_document(&fixture_document()), fixture_document(), "the fixture is LiteLLM-shaped and trimmed");
}

#[test]
fn prices_claude_ids_as_claude_code_reports_them() {
    let table = fixture();
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 five-minute and $8 one-hour cache write per million.
    let opus = Tokens { cache_creation_1h: 40_000, ..tokens(400_000, 500_000, 100_000, 50_000) };
    let estimate = table.estimate(&Usage::new("claude-opus-5-5", opus));
    assert_eq!(estimate.source, CostSource::ModelPriced);
    let split = estimate.categories.unwrap();
    close(split.input, 1.6);
    close(split.cache_read, 0.1);
    close(split.cache_write, 0.3 + 0.32);
    close(split.output, 1.0);
    close(estimate.cost_usd.unwrap(), 3.32);
    close(estimate.cache_savings_usd, 500_000.0 * (4e-6 - 2e-7));
    assert_eq!(table.estimate(&Usage::new("claude-opus-5-5[1m]", opus)), estimate, "the context variant prices at the base");
    assert_eq!(table.estimate(&Usage::new(" Claude-Opus-5-5 ", opus)), estimate);

    // Fast mode bills twice the standard rates; the premium is the standard cost.
    let fast = table.estimate(&Usage::new("claude-opus-5-5", opus).speed(Speed::Fast));
    close(fast.cost_usd.unwrap(), 6.64);
    close(fast.speed_premium_usd, 3.32);

    let sonnet = table.estimate(&Usage::new("claude-sonnet-5-5", tokens(1_000_000, 0, 0, 1_000_000)));
    close(sonnet.cost_usd.unwrap(), 2.0 + 10.0);
    assert!(table.lookup("claude-haiku-4-5-20251001").is_some(), "a provider-qualified id gives its bare name");
}

#[test]
fn anthropic_usage_counts_the_cache_in_the_input_total() {
    let table = fixture();
    // Anthropic's API reports `input_tokens` without the cache: 1,200 uncached, 80,000 read, 5,000 written
    // (2,000 of them for an hour), 900 out. `input` is the sum of the three.
    let (input_tokens, cache_read_input_tokens, cache_creation_input_tokens, ephemeral_1h_input_tokens, output_tokens) =
        (1_200, 80_000, 5_000, 2_000, 900);
    let right = Tokens {
        input: input_tokens + cache_read_input_tokens + cache_creation_input_tokens,
        cached_input: cache_read_input_tokens,
        cache_creation: cache_creation_input_tokens,
        cache_creation_1h: ephemeral_1h_input_tokens,
        output: output_tokens,
        reasoning: 0,
    };
    // Sonnet 5.5: $2 in, $0.10 read, $2.50 five-minute and $4 one-hour write, $10 out per million.
    let priced = table.estimate(&Usage::new("claude-sonnet-5-5", right));
    close(priced.cost_usd.unwrap(), 1_200.0 * 2e-6 + 80_000.0 * 1e-7 + 3_000.0 * 2.5e-6 + 2_000.0 * 4e-6 + 900.0 * 1e-5);
    close(priced.cost_usd.unwrap(), 0.0349);

    // Passing the raw `input_tokens` as `input` loses the uncached part; it is clamped, never negative.
    let wrong = table.estimate(&Usage::new("claude-sonnet-5-5", Tokens { input: input_tokens, ..right }));
    close(wrong.categories.unwrap().input, 0.0);
    close(wrong.cost_usd.unwrap(), 0.0349 - 1_200.0 * 2e-6);
}

#[test]
fn parts_larger_than_their_totals_are_clamped() {
    let table = fixture();
    let odd = Tokens { input: 100, cached_input: 300, cache_creation: 0, cache_creation_1h: 50, output: 10, reasoning: 20 };
    let estimate = table.estimate(&Usage::new("claude-sonnet-5-5", odd));
    let split = estimate.categories.unwrap();
    assert_eq!((split.input, split.cache_write), (0.0, 0.0));
    close(split.cache_read, 300.0 * 1e-7);
    close(estimate.cost_usd.unwrap(), 300.0 * 1e-7 + 10.0 * 1e-5);
}

#[test]
fn a_prompt_above_the_context_tier_bills_every_token_at_the_tier() {
    let table = fixture();
    // Haiku 5.5 doubles past 100K prompt tokens, including the one-hour write rate.
    let at_threshold = Tokens { cache_creation_1h: 10_000, ..tokens(40_000, 50_000, 10_000, 1_000) };
    let base = table.estimate(&Usage::new("claude-haiku-5-5", at_threshold));
    close(base.cost_usd.unwrap(), 40_000.0 * 1e-7 + 50_000.0 * 1e-8 + 10_000.0 * 2e-7 + 1_000.0 * 5e-7);
    let above = Tokens { cache_creation_1h: 10_000, ..tokens(40_001, 50_000, 10_000, 1_000) };
    let tier = table.estimate(&Usage::new("claude-haiku-5-5", above));
    close(tier.cost_usd.unwrap(), 40_001.0 * 5e-7 + 50_000.0 * 5e-8 + 10_000.0 * 1e-6 + 1_000.0 * 2.5e-6);
    // Two calls of 50K each stay under the tier; 0 calls count as one.
    let two_calls = table.estimate(&Usage::new("claude-haiku-5-5", above).model_calls(2));
    close(two_calls.cost_usd.unwrap(), 40_001.0 * 1e-7 + 50_000.0 * 1e-8 + 10_000.0 * 2e-7 + 1_000.0 * 5e-7);
    assert_eq!(table.estimate(&Usage::new("claude-haiku-5-5", above).model_calls(0)), tier);
}

#[test]
fn prices_codex_ids_at_standard_priority_and_long_context_rates() {
    let table = fixture();
    let usage = tokens(100_000, 100_000, 0, 10_000);
    close(table.estimate(&Usage::new("gpt-5.5", usage)).cost_usd.unwrap(), 100_000.0 * 5e-6 + 100_000.0 * 5e-7 + 10_000.0 * 3e-5);
    let priority = table.estimate(&Usage::new("gpt-5.5", usage).speed(Speed::from_tier(Some("priority"))));
    close(priority.cost_usd.unwrap(), 100_000.0 * 1.25e-5 + 100_000.0 * 1.25e-6 + 10_000.0 * 7.5e-5);
    let long = tokens(100_000, 200_000, 0, 10_000);
    close(table.estimate(&Usage::new("gpt-5.5", long)).cost_usd.unwrap(), 100_000.0 * 1e-5 + 200_000.0 * 1e-6 + 10_000.0 * 4.5e-5);
    close(
        table.estimate(&Usage::new("gpt-5.3-codex", usage)).cost_usd.unwrap(),
        100_000.0 * 1.75e-6 + 100_000.0 * 1.75e-7 + 10_000.0 * 1.4e-5,
    );
    assert_eq!(Speed::from_tier(Some("flex")), Speed::Standard);
}

#[test]
fn a_speed_without_its_own_rate_falls_back() {
    let table = fixture();
    // The 272K tier publishes no priority rate: a long priority prompt keeps the base priority rate.
    let long = tokens(100_000, 200_000, 0, 10_000);
    let priority = table.estimate(&Usage::new("gpt-5.5", long).speed(Speed::Fast));
    close(priority.cost_usd.unwrap(), 100_000.0 * 1.25e-5 + 200_000.0 * 1.25e-6 + 10_000.0 * 7.5e-5);
    // No rate at that speed at all: standard rates and no premium.
    for (model, speed) in [("claude-sonnet-5-5", Speed::Fast), ("claude-opus-5-5", Speed::Ultrafast)] {
        let usage = tokens(1_000, 2_000, 0, 500);
        let estimate = table.estimate(&Usage::new(model, usage).speed(speed));
        assert_eq!(estimate.cost_usd, table.estimate(&Usage::new(model, usage)).cost_usd, "{model}");
        assert_eq!(estimate.speed_premium_usd, 0.0, "{model}");
    }
}

#[test]
fn family_names_synthetic_and_unknown_models_are_unpriced_not_free() {
    let table = fixture();
    for model in ["opus", "Sonnet", "haiku[1m]", "<synthetic>", "made-up-model-9", ""] {
        let estimate = table.estimate(&Usage::new(model, tokens(1_000, 0, 0, 1_000)));
        assert_eq!((estimate.cost_usd, estimate.source), (None, CostSource::Unpriced), "{model}");
    }
    assert!(table.is_unlisted("made-up-model-9") && !table.is_unlisted("opus") && !table.is_unlisted("claude-opus-5-5"));
    let reported = table.estimate(&Usage::new("made-up-model-9", tokens(1_000, 0, 0, 1_000)).reported_cost(Some(0.5)));
    assert_eq!((reported.cost_usd, reported.source, reported.categories), (Some(0.5), CostSource::ProviderReported, None));
}

#[test]
fn a_reported_cost_wins_and_scales_the_list_split() {
    let table = fixture();
    let opus = tokens(400_000, 500_000, 100_000, 50_000);
    let list = table.estimate(&Usage::new("claude-opus-5-5", opus).speed(Speed::Fast));
    let half = list.cost_usd.unwrap() / 2.0;
    let reported = table.estimate(&Usage::new("claude-opus-5-5", opus).speed(Speed::Fast).reported_cost(Some(half)));
    assert_eq!((reported.cost_usd, reported.source), (Some(half), CostSource::ProviderReported));
    close(reported.categories.unwrap().output, list.categories.unwrap().output / 2.0);
    close(reported.speed_premium_usd, list.speed_premium_usd / 2.0);
    close(reported.cache_savings_usd, list.cache_savings_usd);
    let zero = table.estimate(&Usage::new("claude-opus-5-5", opus).reported_cost(Some(0.0)));
    assert_eq!((zero.cost_usd, zero.source), (Some(0.0), CostSource::ProviderReported));
    let negative = table.estimate(&Usage::new("claude-opus-5-5", opus).reported_cost(Some(-1.0)));
    assert_eq!(negative, table.estimate(&Usage::new("claude-opus-5-5", opus)));
}

#[test]
fn aliases_and_bare_names_prefer_the_model_makers_price() {
    let table = fixture();
    assert_eq!(table.lookup("claude-opus-latest"), table.lookup("claude-opus-5-5"), "an alias_of name");

    let rate = |input: f64| json!({ "input_cost_per_token": input, "output_cost_per_token": input * 5.0 });
    for document in [
        json!({ "kyma/gemini-4-argon": rate(5.4e-6), "gemini/gemini-4-argon": rate(2e-6), "vertex_ai/gemini-4-argon": rate(2e-6) }),
        json!({ "gemini/gemini-4-argon": rate(2e-6), "vertex_ai/gemini-4-argon": rate(2e-6), "kyma/gemini-4-argon": rate(5.4e-6) }),
    ] {
        let table = RateTable::parse(&document);
        assert_eq!(table.lookup("gemini-4-argon").unwrap().standard().input, 2e-6);
    }
    let conflicting = RateTable::parse(&json!({
        "provider-a/example-model": rate(1.0),
        "provider-b/example-model": rate(2.0),
        "provider-c/example-model": { "alias_of": "provider-a/example-model" },
    }));
    assert_eq!(conflicting.lookup("provider-c/example-model"), conflicting.lookup("provider-a/example-model"));
    assert!(conflicting.lookup("example-model").is_none(), "resellers disagree");
    assert!(conflicting.lookup("provider-a/example-model[1m]").is_some());
}

#[test]
fn refreshes_are_due_daily_and_a_minute_after_a_failure() {
    let day = RATES_TTL_MS;
    assert!(!refresh_due(0, None, day - 1, false));
    assert!(refresh_due(0, None, day, false));
    assert!(!refresh_due(0, None, 59_000, true), "forced, but fetched under a minute ago");
    assert!(refresh_due(0, None, 60_000, true));
    assert!(!refresh_due(0, Some(day + 1_000), day + 30_000, false), "failed half a minute ago");
    assert!(refresh_due(0, Some(day), day + 60_000, false));
}

fn one_model(name: &str) -> Value {
    json!({ name: { "input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6, "max_tokens": 1 } })
}

#[test]
fn the_newer_of_the_cached_and_shipped_copies_is_used() {
    let dir = TempDir::new("pricing-load");
    let cache_file = dir.path().join(CACHE_FILE);
    let now = SHIPPED_FETCHED_AT_MS + RATES_TTL_MS;
    let save = |fetched_at_ms: i64| {
        let saved = SavedTable { fetched_at_ms, document: trim_document(&one_model("claude-new-1")) };
        std::fs::write(&cache_file, serde_json::to_vec(&saved).unwrap()).unwrap();
    };
    let loaded = |source: TableSource, fetched_at_ms: i64| {
        let loaded = load_table(&cache_file, now);
        assert_eq!((loaded.source, loaded.fetched_at_ms), (source, fetched_at_ms));
        loaded
    };

    assert!(loaded(TableSource::Shipped, SHIPPED_FETCHED_AT_MS).table.len() > 1_000, "nothing cached");
    save(SHIPPED_FETCHED_AT_MS - 1);
    loaded(TableSource::Shipped, SHIPPED_FETCHED_AT_MS);
    save(SHIPPED_FETCHED_AT_MS + 1);
    assert_eq!(loaded(TableSource::Cached, SHIPPED_FETCHED_AT_MS + 1).table.len(), 1);
    save(now + RATES_TTL_MS);
    loaded(TableSource::Cached, now);
    std::fs::write(&cache_file, b"{").unwrap();
    loaded(TableSource::Shipped, SHIPPED_FETCHED_AT_MS);

    // Temporary files from an interrupted save go; anything else stays.
    let stale = dir.path().join(format!("{CACHE_FILE}.tmp-0193"));
    let other = dir.path().join("other.json.tmp-0193");
    std::fs::write(&stale, b"{").unwrap();
    std::fs::write(&other, b"{").unwrap();
    load_table(&cache_file, now);
    assert!(!stale.exists() && other.exists());
}

#[tokio::test]
async fn a_book_reads_files_lazily_refreshes_and_saves() {
    let dir = TempDir::new("pricing-book");
    let cache = dir.path().join("cache");
    let now = SHIPPED_FETCHED_AT_MS + RATES_TTL_MS;

    // Loading reads files only: no feed is built.
    let plain = PriceBook::new(&cache);
    assert_eq!(plain.status().await.source, TableSource::Shipped);
    assert!(plain.inner.feed.get().is_none());

    // The feed fails: the shipped copy stays, and failed attempts are a minute apart.
    let feed = Arc::new(FakePriceFeed::default());
    let book = PriceBook::with_feed(&cache, feed.clone());
    assert!(!book.refresh_at(now, true).await);
    assert!(!book.refresh_at(now + 30_000, true).await);
    assert_eq!(feed.asked(), 1);
    assert_eq!(book.status().await.source, TableSource::Shipped);

    // A fetch replaces it and is saved, trimmed.
    feed.set_document(Some(one_model("claude-new-1")));
    assert!(book.refresh_at(now + 60_000, true).await);
    assert_eq!(book.status().await, PricingStatus { source: TableSource::Fresh, fetched_at_ms: now + 60_000, known_models: 1 });
    let saved = read_saved(&std::fs::read(cache.join(CACHE_FILE)).unwrap()).unwrap();
    assert!(saved.document["claude-new-1"].get("max_tokens").is_none());

    // A restarted daemon reads the cache, and a failed refresh keeps it.
    let restarted = PriceBook::with_feed(&cache, Arc::new(FakePriceFeed::default()));
    restarted.ensure_loaded_at(now + 120_000).await;
    assert_eq!(restarted.status().await, PricingStatus { source: TableSource::Cached, fetched_at_ms: now + 60_000, known_models: 1 });
    assert!(!restarted.refresh_at(now + 60_000 + RATES_TTL_MS, false).await);
    assert_eq!(restarted.status().await.source, TableSource::Cached);
}

/// What [`PriceBook::estimate`] does for a model its table does not list, awaited instead of spawned.
async fn check_unlisted(book: &PriceBook, model: &str, now: i64) {
    if book.note_unlisted(model, now) {
        book.refresh_at(now, true).await;
    }
}

#[tokio::test]
async fn an_unlisted_model_forces_one_fetch_and_retries_a_failure_a_minute_later() {
    let dir = TempDir::new("pricing-unlisted");
    let feed = Arc::new(FakePriceFeed::default());
    let book = PriceBook::with_feed(&dir.path().join("cache"), feed.clone());
    // Half a day after the shipped copy: no daily refresh is due.
    let t = SHIPPED_FETCHED_AT_MS + RATES_TTL_MS / 2;
    book.ensure_loaded_at(t).await;

    check_unlisted(&book, "claude-new-1", t).await;
    check_unlisted(&book, "claude-new-1", t).await;
    check_unlisted(&book, "claude-new-1", t + 59_999).await;
    assert_eq!(feed.asked(), 1, "one forced fetch; the failure waits a minute");
    check_unlisted(&book, "claude-new-1", t + 60_000).await;
    assert_eq!(feed.asked(), 2, "retried a minute after the failure");

    // The new table still lacks the model, but it was checked: no refetch for it.
    feed.set_document(Some(one_model("claude-other-1")));
    check_unlisted(&book, "claude-new-1", t + 120_000).await;
    assert_eq!(feed.asked(), 3);
    assert!(book.read_loaded(|loaded| loaded.table.is_unlisted("claude-new-1")));
    check_unlisted(&book, "claude-new-1", t + 120_000 + RATES_TTL_MS / 4).await;
    assert_eq!(feed.asked(), 3, "checked once a fresh table had it or not");

    // A model first seen within a minute of a fetch is as checked as a refetch would make it.
    check_unlisted(&book, "claude-new-2", t + 150_000).await;
    check_unlisted(&book, "claude-new-2", t + 150_000 + RATES_TTL_MS / 4).await;
    assert_eq!(feed.asked(), 3);
}

#[tokio::test]
async fn concurrent_refreshes_fetch_once() {
    let dir = TempDir::new("pricing-concurrent");
    let feed = Arc::new(FakePriceFeed::gated(Some(one_model("claude-new-1"))));
    let book = PriceBook::with_feed(&dir.path().join("cache"), feed.clone());
    let now = SHIPPED_FETCHED_AT_MS + RATES_TTL_MS;
    book.ensure_loaded_at(now).await;

    let mut first = std::pin::pin!(book.refresh_at(now, true));
    assert!(futures::poll!(first.as_mut()).is_pending(), "the first refresh waits on the feed");
    assert!(!book.refresh_at(now, true).await, "a second forced refresh does not fetch while one runs");
    assert!(!book.refresh_at(now, false).await);
    feed.open();
    assert!(first.await);
    assert_eq!(feed.asked(), 1);

    // The claim is released: the next due refresh fetches.
    feed.open();
    assert!(book.refresh_at(now + 60_000, true).await);
    assert_eq!(feed.asked(), 2);
}

/// Rewrites `litellm-prices.json.gz` and `shipped.rs` from LiteLLM's current document, or the file
/// `KYBERN_LITELLM_JSON` names.
#[tokio::test]
#[ignore = "downloads LiteLLM's price document and rewrites the shipped copy"]
async fn regenerate_shipped_table() {
    let document: Value = match std::env::var_os("KYBERN_LITELLM_JSON") {
        Some(path) => serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap(),
        None => HttpPriceFeed::new().unwrap().fetch().await.unwrap(),
    };
    let fetched_at_ms = now_ms();
    let saved = SavedTable { fetched_at_ms, document: trim_document(&document) };
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    std::io::Write::write_all(&mut encoder, &serde_json::to_vec(&saved).unwrap()).unwrap();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/pricing");
    std::fs::write(dir.join("litellm-prices.json.gz"), encoder.finish().unwrap()).unwrap();
    let constant = format!(
        "//! Written by `pricing::tests::regenerate_shipped_table` together with `litellm-prices.json.gz`; do not edit.\n\n\
         /// When the shipped `litellm-prices.json.gz` was fetched from LiteLLM, in Unix milliseconds. A cached copy fetched\n\
         /// earlier than this is older than the shipped one and is not used.\n\
         pub(super) const SHIPPED_FETCHED_AT_MS: i64 = {fetched_at_ms};\n"
    );
    std::fs::write(dir.join("shipped.rs"), constant).unwrap();
}
