use super::*;
use serde_json::json;
use std::sync::atomic::Ordering;

fn shipped() -> RateTable {
    RateTable::parse(&serde_json::from_slice::<SavedTable>(&shipped_bytes().unwrap()).unwrap().document)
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
    let saved: SavedTable = serde_json::from_slice(&shipped_bytes().unwrap()).unwrap();
    assert_eq!(trim_document(&saved.document), saved.document, "regenerate it with the ignored test");
    assert!(RateTable::parse(&saved.document).len() > 1_000);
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
}

#[test]
fn prices_claude_ids_as_claude_code_reports_them() {
    let table = shipped();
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
    assert!(table.lookup("claude-haiku-4-5-20251001").is_some(), "dated ids are listed");
}

#[test]
fn a_prompt_above_the_context_tier_bills_every_token_at_the_tier() {
    let table = shipped();
    // Haiku 5.5 doubles past 100K prompt tokens, including the one-hour write rate.
    let at_threshold = Tokens { cache_creation_1h: 10_000, ..tokens(40_000, 50_000, 10_000, 1_000) };
    let base = table.estimate(&Usage::new("claude-haiku-5-5", at_threshold));
    close(base.cost_usd.unwrap(), 40_000.0 * 1e-7 + 50_000.0 * 1e-8 + 10_000.0 * 2e-7 + 1_000.0 * 5e-7);
    let above = Tokens { cache_creation_1h: 10_000, ..tokens(40_001, 50_000, 10_000, 1_000) };
    close(
        table.estimate(&Usage::new("claude-haiku-5-5", above)).cost_usd.unwrap(),
        40_001.0 * 5e-7 + 50_000.0 * 5e-8 + 10_000.0 * 1e-6 + 1_000.0 * 2.5e-6,
    );
    // Two calls of 50K each stay under the tier.
    let two_calls = table.estimate(&Usage::new("claude-haiku-5-5", above).model_calls(2));
    close(two_calls.cost_usd.unwrap(), 40_001.0 * 1e-7 + 50_000.0 * 1e-8 + 10_000.0 * 2e-7 + 1_000.0 * 5e-7);
}

#[test]
fn prices_codex_ids_at_standard_priority_and_long_context_rates() {
    let table = shipped();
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
fn family_names_synthetic_and_unknown_models_are_unpriced_not_free() {
    let table = shipped();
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
    let table = shipped();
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
    let table = shipped();
    let target = table.lookup("claude-opus-latest").expect("claude-opus-latest is an alias_of name");
    assert!(target.standard().input > 0.0);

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

#[tokio::test]
async fn the_table_comes_from_a_fresh_fetch_then_the_cache_then_the_shipped_copy() {
    let dir = crate::network::testutil::TempDir::new("pricing");
    let cache = dir.path().join("cache");
    let now = now_ms();

    // Nothing cached and the feed fails: the shipped copy.
    let book = PriceBook::new(&cache);
    let failing = Arc::new(FakePriceFeed::default());
    book.set_feed(failing.clone());
    assert_eq!(book.status().source, TableSource::Shipped);
    assert!(!book.refresh_at(now, true).await);
    assert_eq!(failing.asked.load(Ordering::SeqCst), 1);
    assert!(!book.refresh_at(now + 30_000, true).await, "a minute between failed attempts");
    assert_eq!(failing.asked.load(Ordering::SeqCst), 1);
    assert!(book.snapshot().lookup("claude-opus-5-5").is_some());

    // A fetch replaces it and is saved, trimmed.
    let feed = Arc::new(FakePriceFeed::new(Some(json!({
        "claude-new-1": { "input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6, "max_tokens": 1 },
    }))));
    book.set_feed(feed.clone());
    assert!(book.refresh_at(now + 60_000, true).await);
    assert_eq!(book.status(), PricingStatus { source: TableSource::Fresh, fetched_at_ms: now + 60_000, known_models: 1 });
    let saved: SavedTable = serde_json::from_slice(&std::fs::read(cache.join(CACHE_FILE)).unwrap()).unwrap();
    assert!(saved.document["claude-new-1"].get("max_tokens").is_none());

    // A restarted daemon reads the cache, and a failed refresh keeps it.
    let restarted = PriceBook::new(&cache);
    restarted.set_feed(failing.clone());
    assert_eq!(restarted.status(), PricingStatus { source: TableSource::Cached, fetched_at_ms: now + 60_000, known_models: 1 });
    assert!(!restarted.refresh_at(now + 60_000 + RATES_TTL_MS, false).await);
    assert_eq!(restarted.status().source, TableSource::Cached);

    // An unreadable cache falls back to the shipped copy.
    std::fs::write(cache.join(CACHE_FILE), b"{").unwrap();
    assert_eq!(PriceBook::new(&cache).status().source, TableSource::Shipped);
}

/// Rewrites `litellm-prices.json.gz` from LiteLLM's current document, or the file `KYBERN_LITELLM_JSON` names.
#[tokio::test]
#[ignore = "downloads LiteLLM's price document and rewrites the shipped copy"]
async fn regenerate_shipped_table() {
    let document: Value = match std::env::var_os("KYBERN_LITELLM_JSON") {
        Some(path) => serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap(),
        None => HttpPriceFeed::new().unwrap().fetch().await.unwrap(),
    };
    let saved = SavedTable { fetched_at_ms: now_ms(), document: trim_document(&document) };
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    std::io::Write::write_all(&mut encoder, &serde_json::to_vec(&saved).unwrap()).unwrap();
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/pricing/litellm-prices.json.gz");
    std::fs::write(path, encoder.finish().unwrap()).unwrap();
}
