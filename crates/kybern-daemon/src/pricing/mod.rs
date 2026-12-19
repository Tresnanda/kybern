//! List-price estimates for the tokens a turn used, the way T3 Code's Usage page prices them
//! (`apps/server/src/usage/usagePricing.ts` and the rate loading in `UsageService.ts`).
//!
//! * [`RateTable`] is LiteLLM's public price document (`model_prices_and_context_window.json`) read into rates
//!   per model: cache read and write rates (with the 1-hour write rate), `above_<N>k_tokens` context tiers,
//!   priority/fast and ultrafast tiers, `alias_of` names and bare names that prefer the model maker's own price.
//! * [`RateTable::estimate`] prices one [`Usage`]: USD, its [`CostSource`], the split by token kind, the speed
//!   premium and what cache reads saved. A harness-reported cost wins when the caller passes one.
//! * [`PriceBook`] is the daemon's handle. It loads nothing until first used, then reads the copy refreshed into
//!   `<data dir>/cache/litellm-prices.json`, or the copy shipped with the daemon. While it is used it refreshes
//!   from LiteLLM's raw GitHub URL at most once a day in the background (sooner, once, for a model the table
//!   does not list), with a minute between failed attempts. The request carries no user data.
//!
//! The shipped copy is `litellm-prices.json.gz`: LiteLLM's document cut down by [`trim_document`] to what the
//! parser reads, which parses to the same table. Regenerate it with
//! `cargo test -p kybern-daemon pricing::tests::regenerate_shipped_table -- --ignored`
//! (it downloads the document, or reads the file `KYBERN_LITELLM_JSON` names).
//!
//! A scratch daemon started with `KYBERN_PRICE_FEED_FAKE=<litellm-shaped.json>` refreshes from that file instead.
mod estimate;
mod table;

pub use estimate::{CategoryCost, CostSource, Estimate, Speed, Tokens, Usage};
pub use table::{ModelRate, RateTable, TokenRates, trim_document};

use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

const LITELLM_RATES_URL: &str = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
/// GitHub's contents API for the same file, asked when the raw URL fails.
const LITELLM_RATES_API_URL: &str = "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";
/// How long a fetched table is used before the next refresh.
const RATES_TTL_MS: i64 = 24 * 60 * 60 * 1000;
/// The least time between two fetches: after a failure, and for a forced refresh.
const RATES_REFRESH_FLOOR_MS: i64 = 60 * 1000;
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
/// The upstream document is about 6 MB.
const MAX_BODY: usize = 64 << 20;
const CACHE_FILE: &str = "litellm-prices.json";
static SHIPPED: &[u8] = include_bytes!("litellm-prices.json.gz");

/// Where LiteLLM's price document comes from.
pub trait PriceFeed: Send + Sync {
    fn fetch(&self) -> BoxFuture<'_, anyhow::Result<Value>>;
}

/// The real feed: a plain GET of the raw file, then of GitHub's contents API.
pub struct HttpPriceFeed {
    client: reqwest::Client,
}

impl HttpPriceFeed {
    pub fn new() -> anyhow::Result<Self> {
        // Only the daemon's own name and version; nothing about the user or this machine.
        let client = reqwest::Client::builder()
            .user_agent(format!("kybernd/{}", env!("CARGO_PKG_VERSION")))
            .timeout(FETCH_TIMEOUT)
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self { client })
    }
}

impl PriceFeed for HttpPriceFeed {
    fn fetch(&self) -> BoxFuture<'_, anyhow::Result<Value>> {
        Box::pin(async move {
            let mut last = None;
            for (url, accept) in [(LITELLM_RATES_URL, "application/json"), (LITELLM_RATES_API_URL, "application/vnd.github.raw+json")] {
                let attempt = async {
                    let response = self.client.get(url).header(reqwest::header::ACCEPT, accept).send().await?.error_for_status()?;
                    let bytes = response.bytes().await?;
                    anyhow::ensure!(bytes.len() <= MAX_BODY, "the answer is larger than a price document");
                    let document: Value = serde_json::from_slice(&bytes)?;
                    anyhow::ensure!(document.as_object().is_some_and(|models| !models.is_empty()), "the answer lists no models");
                    Ok::<_, anyhow::Error>(document)
                };
                match attempt.await {
                    Ok(document) => return Ok(document),
                    Err(error) => last = Some(error.context(url)),
                }
            }
            Err(last.unwrap_or_else(|| anyhow::anyhow!("no price feed answered")))
        })
    }
}

/// A feed that answers with a fixed document, or fails without one: tests, and a scratch daemon started with
/// `KYBERN_PRICE_FEED_FAKE=<fixture.json>`.
#[derive(Default)]
pub struct FakePriceFeed {
    document: Option<Value>,
    pub asked: std::sync::atomic::AtomicUsize,
}

impl FakePriceFeed {
    pub fn new(document: Option<Value>) -> Self {
        Self { document, asked: Default::default() }
    }

    fn from_fixture(path: &Path) -> anyhow::Result<Self> {
        Ok(Self::new(Some(serde_json::from_str(&std::fs::read_to_string(path)?)?)))
    }
}

impl PriceFeed for FakePriceFeed {
    fn fetch(&self) -> BoxFuture<'_, anyhow::Result<Value>> {
        self.asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(async move { self.document.clone().ok_or_else(|| anyhow::anyhow!("the fake price feed has no document")) })
    }
}

fn default_feed() -> Arc<dyn PriceFeed> {
    if cfg!(test) {
        return Arc::new(FakePriceFeed::default());
    }
    if let Some(path) = std::env::var_os("KYBERN_PRICE_FEED_FAKE").filter(|path| !path.is_empty()) {
        return match FakePriceFeed::from_fixture(Path::new(&path)) {
            Ok(feed) => Arc::new(feed),
            Err(error) => {
                tracing::warn!(%error, "KYBERN_PRICE_FEED_FAKE is unreadable; prices stay at the shipped copy");
                Arc::new(FakePriceFeed::default())
            }
        };
    }
    match HttpPriceFeed::new() {
        Ok(feed) => Arc::new(feed),
        Err(error) => {
            tracing::warn!(%error, "could not set up price refreshes; prices stay at the shipped copy");
            Arc::new(FakePriceFeed::default())
        }
    }
}

/// Which copy of the price document the table came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TableSource {
    /// The copy built into this daemon.
    Shipped,
    /// The copy a refresh saved in the cache folder, read at start.
    Cached,
    /// Fetched by this daemon since it started.
    Fresh,
}

/// What the price table is, for a Usage page's "prices as of".
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct PricingStatus {
    pub source: TableSource,
    /// When the document was fetched from LiteLLM, in Unix milliseconds.
    pub fetched_at_ms: i64,
    pub known_models: usize,
}

/// The document as saved in the cache folder and shipped (gzipped) with the daemon.
#[derive(Serialize, Deserialize)]
struct SavedTable {
    fetched_at_ms: i64,
    document: Value,
}

struct Loaded {
    table: Arc<RateTable>,
    source: TableSource,
    fetched_at_ms: i64,
}

#[derive(Default)]
struct RefreshState {
    failed_at_ms: Option<i64>,
    refreshing: bool,
    /// Unlisted models a forced refresh was started for, and those a fresh table was already checked for.
    pending_unlisted: HashSet<String>,
    checked_unlisted: HashSet<String>,
}

/// Whether the table should be fetched again: a day after the last fetch, or a minute for a forced refresh; never
/// within a minute of a failed attempt.
fn refresh_due(fetched_at_ms: i64, failed_at_ms: Option<i64>, now_ms: i64, force: bool) -> bool {
    let max_age = if force { RATES_REFRESH_FLOOR_MS } else { RATES_TTL_MS };
    now_ms - fetched_at_ms >= max_age && failed_at_ms.is_none_or(|failed| now_ms - failed >= RATES_REFRESH_FLOOR_MS)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The daemon-owned price table. Cheap to clone; inert until first used.
#[derive(Clone)]
pub struct PriceBook {
    inner: Arc<BookInner>,
}

struct BookInner {
    cache_file: PathBuf,
    loaded: RwLock<Option<Loaded>>,
    state: Mutex<RefreshState>,
    feed: RwLock<Arc<dyn PriceFeed>>,
}

impl PriceBook {
    /// A book that saves refreshed copies in `cache_dir` (the data dir's `cache/`).
    pub fn new(cache_dir: &Path) -> Self {
        Self {
            inner: Arc::new(BookInner {
                cache_file: cache_dir.join(CACHE_FILE),
                loaded: RwLock::new(None),
                state: Mutex::new(RefreshState::default()),
                feed: RwLock::new(default_feed()),
            }),
        }
    }

    pub fn set_feed(&self, feed: Arc<dyn PriceFeed>) {
        *self.inner.feed.write().unwrap() = feed;
    }

    /// Prices `usage` with the current table, and starts a background refresh when the table is a day old or
    /// does not list a priceable model.
    pub fn estimate(&self, usage: &Usage) -> Estimate {
        let table = self.table();
        if table.is_unlisted(usage.model) {
            self.refresh_for_unlisted(usage.model);
        }
        table.estimate(usage)
    }

    /// The current table, refreshed in the background when it is a day old. Hold it to price many records alike.
    pub fn table(&self) -> Arc<RateTable> {
        let table = self.snapshot();
        self.spawn_refresh(false);
        table
    }

    pub fn status(&self) -> PricingStatus {
        self.snapshot();
        let loaded = self.inner.loaded.read().unwrap();
        let loaded = loaded.as_ref().expect("loaded by snapshot");
        PricingStatus { source: loaded.source, fetched_at_ms: loaded.fetched_at_ms, known_models: loaded.table.len() }
    }

    /// Fetches the document now when it is due: a day old, or with `force` a minute old. Returns whether the
    /// table was replaced. A failure keeps the current table.
    pub async fn refresh(&self, force: bool) -> bool {
        self.refresh_at(now_ms(), force).await
    }

    /// The table without refreshing: loaded on first use from the cache folder, else the shipped copy.
    fn snapshot(&self) -> Arc<RateTable> {
        if let Some(loaded) = self.inner.loaded.read().unwrap().as_ref() {
            return loaded.table.clone();
        }
        let mut slot = self.inner.loaded.write().unwrap();
        slot.get_or_insert_with(|| load_saved(&self.inner.cache_file).unwrap_or_else(load_shipped)).table.clone()
    }

    fn fetched_at_ms(&self) -> i64 {
        self.snapshot();
        self.inner.loaded.read().unwrap().as_ref().map_or(0, |loaded| loaded.fetched_at_ms)
    }

    fn spawn_refresh(&self, force: bool) {
        let fetched_at_ms = self.fetched_at_ms();
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        {
            let mut state = self.inner.state.lock().unwrap();
            if state.refreshing || !refresh_due(fetched_at_ms, state.failed_at_ms, now_ms(), force) {
                return;
            }
            state.refreshing = true;
        }
        let book = self.clone();
        runtime.spawn(async move {
            book.refresh(force).await;
            book.inner.state.lock().unwrap().refreshing = false;
        });
    }

    /// A model released after the table was fetched would stay unpriced for a day; refetch once per such model.
    fn refresh_for_unlisted(&self, model: &str) {
        let fetched_at_ms = self.fetched_at_ms();
        {
            let mut state = self.inner.state.lock().unwrap();
            if state.checked_unlisted.contains(model) {
                return;
            }
            // A table fetched within the last minute is as new as a refetch would be.
            if now_ms() - fetched_at_ms < RATES_REFRESH_FLOOR_MS {
                state.checked_unlisted.insert(model.to_string());
                return;
            }
            state.pending_unlisted.insert(model.to_string());
        }
        self.spawn_refresh(true);
    }

    async fn refresh_at(&self, now_ms: i64, force: bool) -> bool {
        let fetched_at_ms = self.fetched_at_ms();
        if !refresh_due(fetched_at_ms, self.inner.state.lock().unwrap().failed_at_ms, now_ms, force) {
            return false;
        }
        let feed = self.inner.feed.read().unwrap().clone();
        let fetched = feed.fetch().await.and_then(|document| {
            let document = trim_document(&document);
            let table = RateTable::parse(&document);
            anyhow::ensure!(!table.is_empty(), "the price document lists no priced model");
            Ok((document, table))
        });
        let mut state = self.inner.state.lock().unwrap();
        match fetched {
            Ok((document, table)) => {
                let saved = SavedTable { fetched_at_ms: now_ms, document };
                if let Err(error) = serde_json::to_vec(&saved).map_err(anyhow::Error::from).and_then(|bytes| {
                    write_atomic(&self.inner.cache_file, &bytes)?;
                    Ok(())
                }) {
                    tracing::warn!(%error, "could not save the refreshed price table");
                }
                *self.inner.loaded.write().unwrap() =
                    Some(Loaded { table: Arc::new(table), source: TableSource::Fresh, fetched_at_ms: now_ms });
                state.failed_at_ms = None;
                let pending = std::mem::take(&mut state.pending_unlisted);
                state.checked_unlisted.extend(pending);
                true
            }
            Err(error) => {
                tracing::debug!(%error, "could not refresh the price table; keeping the current one");
                state.failed_at_ms = Some(now_ms);
                false
            }
        }
    }
}

fn parse_saved(bytes: &[u8], source: TableSource) -> anyhow::Result<Loaded> {
    let saved: SavedTable = serde_json::from_slice(bytes)?;
    let table = RateTable::parse(&saved.document);
    anyhow::ensure!(!table.is_empty(), "the saved price document lists no priced model");
    Ok(Loaded { table: Arc::new(table), source, fetched_at_ms: saved.fetched_at_ms })
}

fn load_saved(file: &Path) -> Option<Loaded> {
    let bytes = std::fs::read(file).ok()?;
    parse_saved(&bytes, TableSource::Cached)
        .inspect_err(|error| tracing::warn!(%error, "the cached price table is unreadable; using the shipped one"))
        .ok()
}

fn shipped_bytes() -> anyhow::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(SHIPPED), &mut bytes)?;
    Ok(bytes)
}

fn load_shipped() -> Loaded {
    shipped_bytes().and_then(|bytes| parse_saved(&bytes, TableSource::Shipped)).unwrap_or_else(|error| {
        tracing::error!(%error, "the shipped price table is unreadable");
        Loaded { table: Arc::new(RateTable::default()), source: TableSource::Shipped, fetched_at_ms: 0 }
    })
}

/// Write through a temporary file in the same directory, so a crash never leaves half a file.
fn write_atomic(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = file.with_extension(format!("json.tmp-{}", uuid::Uuid::now_v7().simple()));
    std::fs::write(&temporary, bytes)?;
    std::fs::rename(&temporary, file).inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })
}

#[cfg(test)]
mod tests;
