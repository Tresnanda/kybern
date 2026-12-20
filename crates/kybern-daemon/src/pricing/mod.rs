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
//! parser reads, which parses to the same table. `shipped.rs` records when it was fetched: a cached copy older than
//! that is passed over for it. Regenerate both with
//! `cargo test -p kybern-daemon pricing::tests::regenerate_shipped_table -- --ignored`
//! (it downloads the document, or reads the file `KYBERN_LITELLM_JSON` names).
//!
//! A scratch daemon started with `KYBERN_PRICE_FEED_FAKE=<litellm-shaped.json>` refreshes from that file instead.
//!
//! **Warming.** Reading the table costs a gunzip and a parse of about 1 MB of JSON. The book never does that on the
//! caller's thread: the first `table`, `estimate`, `status` or `refresh` awaits it on the blocking pool. Nothing
//! loads it when the daemon starts: the first `usage.*` call does. `usage.limits` calls [`PriceBook::warm`], which
//! loads it in the background, and `usage.summary` awaits it (a few milliseconds the first time the Usage page
//! opens). Warming reads files only; it never builds the HTTP client or fetches.
mod estimate;
mod shipped;
mod table;

pub use estimate::{CategoryCost, CostSource, Estimate, Speed, Tokens, Usage};
pub use table::{ModelRate, RateTable, TokenRates, trim_document};

use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, RwLock},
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
use shipped::SHIPPED_FETCHED_AT_MS;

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

    async fn fetch_from(&self, url: &str, accept: &str) -> anyhow::Result<Value> {
        let mut response = self.client.get(url).header(reqwest::header::ACCEPT, accept).send().await?.error_for_status()?;
        anyhow::ensure!(
            response.content_length().is_none_or(|length| length <= MAX_BODY as u64),
            "the answer is larger than a price document"
        );
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            anyhow::ensure!(body.len() + chunk.len() <= MAX_BODY, "the answer is larger than a price document");
            body.extend_from_slice(&chunk);
        }
        let document: Value = tokio::task::spawn_blocking(move || serde_json::from_slice(&body)).await??;
        anyhow::ensure!(document.as_object().is_some_and(|models| !models.is_empty()), "the answer lists no models");
        Ok(document)
    }
}

impl PriceFeed for HttpPriceFeed {
    fn fetch(&self) -> BoxFuture<'_, anyhow::Result<Value>> {
        Box::pin(async move {
            let mut last = None;
            for (url, accept) in [(LITELLM_RATES_URL, "application/json"), (LITELLM_RATES_API_URL, "application/vnd.github.raw+json")] {
                match self.fetch_from(url, accept).await {
                    Ok(document) => return Ok(document),
                    Err(error) => last = Some(error.context(url)),
                }
            }
            Err(last.unwrap_or_else(|| anyhow::anyhow!("no price feed answered")))
        })
    }
}

/// A feed that answers with a set document, or fails without one: tests, and a scratch daemon started with
/// `KYBERN_PRICE_FEED_FAKE=<fixture.json>`. A gated feed waits for a permit before it answers.
#[derive(Default)]
pub struct FakePriceFeed {
    document: Mutex<Option<Value>>,
    gate: Option<tokio::sync::Semaphore>,
    pub asked: std::sync::atomic::AtomicUsize,
}

impl FakePriceFeed {
    pub fn new(document: Option<Value>) -> Self {
        Self { document: Mutex::new(document), ..Self::default() }
    }

    /// Answers only after [`FakePriceFeed::open`].
    pub fn gated(document: Option<Value>) -> Self {
        Self { gate: Some(tokio::sync::Semaphore::new(0)), ..Self::new(document) }
    }

    pub fn open(&self) {
        if let Some(gate) = &self.gate {
            gate.add_permits(1);
        }
    }

    pub fn set_document(&self, document: Option<Value>) {
        *self.document.lock().unwrap() = document;
    }

    pub fn asked(&self) -> usize {
        self.asked.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn from_fixture(path: &Path) -> anyhow::Result<Self> {
        Ok(Self::new(Some(serde_json::from_str(&std::fs::read_to_string(path)?)?)))
    }
}

impl PriceFeed for FakePriceFeed {
    fn fetch(&self) -> BoxFuture<'_, anyhow::Result<Value>> {
        self.asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(async move {
            if let Some(gate) = &self.gate {
                gate.acquire().await?.forget();
            }
            self.document.lock().unwrap().clone().ok_or_else(|| anyhow::anyhow!("the fake price feed has no document"))
        })
    }
}

/// Built on the first fetch, never before: a daemon that prices nothing builds no HTTP client.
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
    /// A fetch is running; claimed only by [`PriceBook::claim_refresh`].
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

/// The daemon-owned price table. Cheap to clone; inert until first used (the daemon's first `usage.*` call): it
/// reads no file, builds no HTTP client and fetches nothing before then.
#[derive(Clone)]
pub struct PriceBook {
    inner: Arc<BookInner>,
}

struct BookInner {
    cache_file: PathBuf,
    /// Filled once by [`PriceBook::ensure_loaded_at`], then replaced by each successful refresh.
    loaded: RwLock<Option<Loaded>>,
    first_load: tokio::sync::OnceCell<()>,
    state: Mutex<RefreshState>,
    feed: OnceLock<Arc<dyn PriceFeed>>,
}

/// Holds [`RefreshState::refreshing`]; clears it when dropped, also when a fetch panics or its task is cancelled.
struct RefreshClaim<'a>(&'a BookInner);

impl Drop for RefreshClaim<'_> {
    fn drop(&mut self) {
        self.0.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner).refreshing = false;
    }
}

impl PriceBook {
    /// A book that saves refreshed copies in `cache_dir` (the data dir's `cache/`).
    pub fn new(cache_dir: &Path) -> Self {
        Self {
            inner: Arc::new(BookInner {
                cache_file: cache_dir.join(CACHE_FILE),
                loaded: RwLock::new(None),
                first_load: tokio::sync::OnceCell::new(),
                state: Mutex::new(RefreshState::default()),
                feed: OnceLock::new(),
            }),
        }
    }

    /// A book that fetches from `feed` instead of the default feed.
    pub fn with_feed(cache_dir: &Path, feed: Arc<dyn PriceFeed>) -> Self {
        let book = Self::new(cache_dir);
        let _ = book.inner.feed.set(feed);
        book
    }

    fn feed(&self) -> Arc<dyn PriceFeed> {
        self.inner.feed.get_or_init(default_feed).clone()
    }

    /// Loads the table on the blocking pool in the background, so the first request that prices finds it ready.
    /// Reads files only. Does nothing outside a Tokio runtime.
    pub fn warm(&self) {
        if self.inner.first_load.initialized() {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let book = self.clone();
        runtime.spawn(async move { book.ensure_loaded_at(now_ms()).await });
    }

    /// Prices `usage` with the current table, and starts a background refresh when the table is a day old or
    /// does not list a priceable model.
    pub async fn estimate(&self, usage: &Usage<'_>) -> Estimate {
        let table = self.table().await;
        if table.is_unlisted(usage.model) && self.note_unlisted(usage.model, now_ms()) {
            let book = self.clone();
            tokio::spawn(async move { book.refresh_at(now_ms(), true).await });
        }
        table.estimate(usage)
    }

    /// Starts one forced background refresh when any of `models` (models [`RateTable::is_unlisted`] names, found
    /// while pricing many records from [`PriceBook::table`]) has not been checked against a fresh table yet.
    pub fn refresh_for_unlisted(&self, models: &[String]) {
        let now = now_ms();
        let mut due = false;
        for model in models {
            due |= self.note_unlisted(model, now);
        }
        if due && let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let book = self.clone();
            runtime.spawn(async move { book.refresh_at(now_ms(), true).await });
        }
    }

    /// The current table, refreshed in the background when it is a day old. Hold it to price many records alike.
    pub async fn table(&self) -> Arc<RateTable> {
        let now = now_ms();
        self.ensure_loaded_at(now).await;
        let (table, fetched_at_ms) = self.read_loaded(|loaded| (loaded.table.clone(), loaded.fetched_at_ms));
        let due = {
            let state = self.inner.state.lock().unwrap();
            !state.refreshing && refresh_due(fetched_at_ms, state.failed_at_ms, now, false)
        };
        if due {
            let book = self.clone();
            tokio::spawn(async move { book.refresh_at(now_ms(), false).await });
        }
        table
    }

    pub async fn status(&self) -> PricingStatus {
        self.ensure_loaded_at(now_ms()).await;
        self.read_loaded(|loaded| PricingStatus {
            source: loaded.source,
            fetched_at_ms: loaded.fetched_at_ms,
            known_models: loaded.table.len(),
        })
    }

    /// Fetches the document now when it is due: a day old, or with `force` a minute old. Returns whether the
    /// table was replaced. A failure keeps the current table. Only one fetch runs at a time; a call made while
    /// one runs returns `false` without fetching.
    pub async fn refresh(&self, force: bool) -> bool {
        self.refresh_at(now_ms(), force).await
    }

    /// Reads the table from disk once, on the blocking pool: the cache folder's copy or the shipped one. A
    /// refresh that finished first is kept.
    async fn ensure_loaded_at(&self, now_ms: i64) {
        self.inner
            .first_load
            .get_or_init(|| async {
                let cache_file = self.inner.cache_file.clone();
                let loaded = tokio::task::spawn_blocking(move || load_table(&cache_file, now_ms)).await.unwrap_or_else(|error| {
                    tracing::error!(%error, "loading the price table failed");
                    Loaded { table: Arc::default(), source: TableSource::Shipped, fetched_at_ms: 0 }
                });
                self.inner.loaded.write().unwrap().get_or_insert(loaded);
            })
            .await;
    }

    /// Reads the loaded table. Call [`PriceBook::ensure_loaded_at`] first.
    fn read_loaded<T>(&self, read: impl FnOnce(&Loaded) -> T) -> T {
        read(self.inner.loaded.read().unwrap().as_ref().expect("the price table is loaded first"))
    }

    /// A model released after the table was fetched would stay unpriced for a day: refetch once per such model.
    /// Returns whether to start a forced refresh for it now.
    fn note_unlisted(&self, model: &str, now_ms: i64) -> bool {
        let fetched_at_ms = self.read_loaded(|loaded| loaded.fetched_at_ms);
        let mut state = self.inner.state.lock().unwrap();
        if state.checked_unlisted.contains(model) {
            return false;
        }
        // A table fetched within the last minute is as new as a refetch would be.
        if now_ms - fetched_at_ms < RATES_REFRESH_FLOOR_MS {
            state.checked_unlisted.insert(model.to_string());
            return false;
        }
        // A running refresh checks it when it succeeds; after a failure, a later call retries.
        state.pending_unlisted.insert(model.to_string());
        !state.refreshing && refresh_due(fetched_at_ms, state.failed_at_ms, now_ms, true)
    }

    /// Claims the one running refresh, when one is due and none runs.
    fn claim_refresh(&self, now_ms: i64, force: bool) -> Option<RefreshClaim<'_>> {
        let fetched_at_ms = self.read_loaded(|loaded| loaded.fetched_at_ms);
        let mut state = self.inner.state.lock().unwrap();
        if state.refreshing || !refresh_due(fetched_at_ms, state.failed_at_ms, now_ms, force) {
            return None;
        }
        state.refreshing = true;
        Some(RefreshClaim(&self.inner))
    }

    async fn refresh_at(&self, now_ms: i64, force: bool) -> bool {
        self.ensure_loaded_at(now_ms).await;
        let Some(_claim) = self.claim_refresh(now_ms, force) else { return false };
        let cache_file = self.inner.cache_file.clone();
        let fetched = match self.feed().fetch().await {
            Ok(document) => tokio::task::spawn_blocking(move || {
                let document = trim_document(&document);
                let table = RateTable::parse(&document);
                anyhow::ensure!(!table.is_empty(), "the price document lists no priced model");
                let saved = SavedTable { fetched_at_ms: now_ms, document };
                if let Err(error) = serde_json::to_vec(&saved).map_err(anyhow::Error::from).and_then(|bytes| {
                    write_atomic(&cache_file, &bytes)?;
                    Ok(())
                }) {
                    tracing::warn!(%error, "could not save the refreshed price table");
                }
                Ok(table)
            })
            .await
            .map_err(anyhow::Error::from)
            .and_then(|parsed| parsed),
            Err(error) => Err(error),
        };
        match fetched {
            Ok(table) => {
                *self.inner.loaded.write().unwrap() =
                    Some(Loaded { table: Arc::new(table), source: TableSource::Fresh, fetched_at_ms: now_ms });
                let mut state = self.inner.state.lock().unwrap();
                state.failed_at_ms = None;
                let pending = std::mem::take(&mut state.pending_unlisted);
                state.checked_unlisted.extend(pending);
                true
            }
            Err(error) => {
                tracing::debug!(%error, "could not refresh the price table; keeping the current one");
                self.inner.state.lock().unwrap().failed_at_ms = Some(now_ms);
                false
            }
        }
    }
}

fn read_saved(bytes: &[u8]) -> anyhow::Result<SavedTable> {
    Ok(serde_json::from_slice(bytes)?)
}

fn loaded_from(saved: &SavedTable, source: TableSource, now_ms: i64) -> anyhow::Result<Loaded> {
    let table = RateTable::parse(&saved.document);
    anyhow::ensure!(!table.is_empty(), "the saved price document lists no priced model");
    // A clock that ran ahead when the copy was saved must not hold off refreshes.
    Ok(Loaded { table: Arc::new(table), source, fetched_at_ms: saved.fetched_at_ms.min(now_ms) })
}

/// The cache folder's copy when it was fetched no earlier than the shipped one, else the shipped copy. Also removes
/// temporary files an interrupted save left behind.
fn load_table(cache_file: &Path, now_ms: i64) -> Loaded {
    remove_stale_temporaries(cache_file);
    let cached = std::fs::read(cache_file).ok().and_then(|bytes| {
        read_saved(&bytes).inspect_err(|error| tracing::warn!(%error, "the cached price table is unreadable; using the shipped one")).ok()
    });
    if let Some(saved) = cached.filter(|saved| saved.fetched_at_ms.min(now_ms) >= SHIPPED_FETCHED_AT_MS)
        && let Ok(loaded) = loaded_from(&saved, TableSource::Cached, now_ms)
            .inspect_err(|error| tracing::warn!(%error, "the cached price table is unusable; using the shipped one"))
    {
        return loaded;
    }
    load_shipped(now_ms)
}

fn shipped_bytes() -> anyhow::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(SHIPPED), &mut bytes)?;
    Ok(bytes)
}

fn load_shipped(now_ms: i64) -> Loaded {
    shipped_bytes().and_then(|bytes| read_saved(&bytes)).and_then(|saved| loaded_from(&saved, TableSource::Shipped, now_ms)).unwrap_or_else(
        |error| {
            tracing::error!(%error, "the shipped price table is unreadable");
            Loaded { table: Arc::default(), source: TableSource::Shipped, fetched_at_ms: 0 }
        },
    )
}

fn temporary_prefix(file: &Path) -> Option<String> {
    Some(format!("{}.tmp-", file.file_name()?.to_str()?))
}

/// Write through a temporary file in the same directory, so a crash never leaves half a file.
fn write_atomic(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let prefix = temporary_prefix(file).ok_or_else(|| std::io::Error::other("the cache file has no name"))?;
    let temporary = file.with_file_name(format!("{prefix}{}", uuid::Uuid::now_v7().simple()));
    std::fs::write(&temporary, bytes)?;
    std::fs::rename(&temporary, file).inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })
}

/// Saves run only after the first load, so any temporary file present at load is left from an interrupted one.
fn remove_stale_temporaries(file: &Path) {
    let (Some(dir), Some(prefix)) = (file.parent(), temporary_prefix(file)) else { return };
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if entry.file_name().to_str().is_some_and(|name| name.starts_with(&prefix)) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests;
