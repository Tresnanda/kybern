//! Antigravity's account limits: the 5-hour and weekly quota windows.
//!
//! The one source is `agy` itself: `agy usage --json` (agy 1.5.25 and newer), or
//! `agy -p "/usage" --output-format json` for an older `agy`. Kybern never asks Google's
//! quota endpoints and never reads, renews or writes `agy`'s stored login: those endpoints
//! are undocumented, and using `agy`'s token against them is not something Google's terms
//! promise to allow.
//!
//! No `agy` command or documented file names the account's plan, so a read has no plan and
//! none is shown.
//!
//! A read is a process start of about 3 s, so an answer is cached per account for
//! `AGY_USAGE_FRESH` and reads of one account that arrive together share one process. The
//! daemon's usage monitor calls it in the background; nothing on a hot path does.
//!
//! Signed out: `agy usage` prints "Please sign in to view account usage" and exits, with no
//! browser. The account is asked again after `FAILURE_BACKOFF`, or at once after a sign-in
//! through Kybern ([`forget_sign_in_waits`]). An older `agy` runs `/usage` instead, and
//! there a signed-out account opens Google's sign-in page in the browser. That path runs with
//! do-nothing browser openers first on its `PATH` (`crate::no_browser`) and isn't started
//! again for that account for a wait that doubles from 5 minutes to an hour.
//!
//! Pauses and the answer cache are kept per account (its home folder and `agy` binary).

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use chrono::DateTime;
use kybern_protocol::UsageLimit;
use kybern_protocol::methods::LimitsStale;
use kybern_protocol::process::NoWindow;
use serde_json::Value;

use crate::claude::UsageUnread;

const FAILURE_BACKOFF: Duration = Duration::from_secs(2 * 60);
/// `agy usage` answers in about 3 s, an older `agy -p "/usage"` in 2-3 s.
const AGY_USAGE_TIMEOUT: Duration = Duration::from_secs(8);
/// An answer is reused this long, so reads never start `agy` more often than this.
const AGY_USAGE_FRESH: Duration = Duration::from_secs(60);
/// The first wait after an older `agy`'s `/usage` asked for a browser sign-in; it doubles up to `ASK_BACKOFF_MAX`.
const ASK_BACKOFF: Duration = Duration::from_secs(5 * 60);
const ASK_BACKOFF_MAX: Duration = Duration::from_secs(60 * 60);

/// One Antigravity account: the home folder `agy` keeps its login under, and the binary.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct AccountKey {
    home: PathBuf,
    binary: PathBuf,
}

impl AccountKey {
    pub(crate) fn new(home: &Path, binary: Option<&PathBuf>) -> Self {
        let binary = crate::binary::resolve(kybern_protocol::ProviderKind::Antigravity, binary)
            .ok()
            .or_else(|| binary.cloned())
            .unwrap_or_else(|| PathBuf::from("agy"));
        Self { home: home.to_path_buf(), binary }
    }
}

/// No reads for an account before `until`.
#[derive(Clone, Copy)]
struct Pause {
    until: Instant,
    cause: PauseCause,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PauseCause {
    /// A read failed.
    Failed,
    /// `agy` has no login.
    SignedOut,
}

static PAUSED: LazyLock<Mutex<HashMap<AccountKey, Pause>>> = LazyLock::new(Default::default);

/// An older `agy`'s `/usage` asked for a browser sign-in: it isn't started again before
/// `until`, and each further ask doubles the wait.
#[derive(Clone, Copy)]
struct SignInAsk {
    asks: u32,
    until: Instant,
}

static SIGN_IN_ASKS: LazyLock<Mutex<HashMap<AccountKey, SignInAsk>>> = LazyLock::new(Default::default);
/// The last answer per account, and when it was read.
static AGY_USAGE: LazyLock<Mutex<HashMap<AccountKey, UsageRead>>> = LazyLock::new(Default::default);
type UsageRead = (Instant, Vec<QuotaBucket>);
/// One read at a time per account: a second caller waits, then finds the first one's answer.
static IN_FLIGHT: LazyLock<Mutex<HashMap<AccountKey, Arc<tokio::sync::Mutex<()>>>>> = LazyLock::new(Default::default);

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct QuotaBucket {
    pub id: String,
    /// The group's display name: "Gemini Models", "Claude and GPT models".
    pub family: String,
    pub window: QuotaWindow,
    /// 0.0 to 1.0.
    pub used: f64,
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QuotaWindow {
    /// `5h`
    Session,
    /// `weekly`
    Week,
}

impl QuotaWindow {
    fn minutes(self) -> u64 {
        match self {
            QuotaWindow::Session => 300,
            QuotaWindow::Week => 10080,
        }
    }

    fn label(self) -> &'static str {
        match self {
            QuotaWindow::Session => "5-hour",
            QuotaWindow::Week => "Weekly",
        }
    }
}

/// When a window resets. A window with nothing used has not started: `agy` then answers the
/// time of the read plus the window (`now + 5h`, `now + 7d`), a new one on every read, so it
/// says nothing and is left out. The Unix epoch (`1970-01-01T00:00:00Z`) is what an unused
/// Claude or GPT bucket answers: no reset, never a date in the past.
fn reset_seconds(value: Option<&Value>, used: f64) -> Option<i64> {
    if used <= 0.0 {
        return None;
    }
    value.and_then(Value::as_str).and_then(|text| DateTime::parse_from_rfc3339(text).ok()).map(|at| at.timestamp()).filter(|at| *at > 0)
}

/// `agy usage --json` and `agy -p "/usage" --output-format json`: `command.data.groups[].buckets[]`
/// with `id`, `window`, `remaining_fraction` and `reset_time`, in groups with a `name`. A group
/// may have only one of the two windows.
pub(crate) fn parse_agy_usage(body: &Value) -> Vec<QuotaBucket> {
    let mut buckets = Vec::new();
    for group in body.pointer("/command/data/groups").and_then(Value::as_array).into_iter().flatten() {
        let family = group.get("name").and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty()).unwrap_or("Antigravity");
        for bucket in group.get("buckets").and_then(Value::as_array).into_iter().flatten() {
            if bucket.get("disabled").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let window = match bucket.get("window").and_then(Value::as_str) {
                Some("5h") => QuotaWindow::Session,
                Some("weekly") => QuotaWindow::Week,
                _ => continue,
            };
            let Some(remaining) = bucket.get("remaining_fraction").and_then(Value::as_f64).filter(|value| value.is_finite()) else {
                continue;
            };
            let id = bucket.get("id").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("{family}:{}", window.label()));
            let used = (1.0 - remaining).clamp(0.0, 1.0);
            buckets.push(QuotaBucket {
                id,
                family: family.to_string(),
                window,
                used,
                resets_at: reset_seconds(bucket.get("reset_time"), used),
            });
        }
    }
    buckets
}

/// Where a group sits in the list: the Gemini models, then Gemini 4 Argon, then Claude and GPT.
fn family_rank(family: &str) -> u8 {
    let family = family.to_lowercase();
    match (family.contains("gemini"), family.contains("argon")) {
        (true, false) => 0,
        (true, true) => 1,
        _ if family.contains("claude") || family.contains("gpt") => 2,
        _ => 3,
    }
}

/// Rows for the usage cache: `<group> · 5-hour|Weekly`, a group's 5-hour window
/// before its weekly one, the groups in `family_rank` order.
pub(crate) fn to_limits(buckets: &[QuotaBucket]) -> Vec<UsageLimit> {
    let mut sorted: Vec<&QuotaBucket> = buckets.iter().collect();
    sorted.sort_by(|a, b| {
        family_rank(&a.family)
            .cmp(&family_rank(&b.family))
            .then_with(|| a.family.cmp(&b.family))
            .then(a.window.minutes().cmp(&b.window.minutes()))
            .then_with(|| a.id.cmp(&b.id))
    });
    sorted
        .into_iter()
        .map(|bucket| UsageLimit {
            name: format!("{} · {}", bucket.family, bucket.window.label()),
            used_percent: (bucket.used * 1000.0).round() / 10.0,
            window_minutes: Some(bucket.window.minutes()),
            resets_at: bucket.resets_at,
        })
        .collect()
}

fn pause_of(key: &AccountKey) -> Option<Pause> {
    let mut paused = PAUSED.lock().ok()?;
    match paused.get(key).copied() {
        Some(pause) if Instant::now() < pause.until => Some(pause),
        Some(_) => {
            paused.remove(key);
            None
        }
        None => None,
    }
}

fn pause_until(key: &AccountKey, until: Instant, cause: PauseCause) -> Instant {
    if let Ok(mut paused) = PAUSED.lock() {
        paused.insert(key.clone(), Pause { until, cause });
    }
    until
}

fn pause(key: &AccountKey, wait: Duration, cause: PauseCause) -> Instant {
    pause_until(key, Instant::now() + wait, cause)
}

fn clear_pause(key: &AccountKey) {
    if let Ok(mut paused) = PAUSED.lock() {
        paused.remove(key);
    }
}

/// Note that an older `agy`'s `/usage` asked for a browser sign-in; returns when it may run again.
fn note_sign_in_ask(key: &AccountKey) -> Instant {
    let Ok(mut asks) = SIGN_IN_ASKS.lock() else { return Instant::now() + ASK_BACKOFF };
    let count = asks.get(key).map_or(1, |ask| ask.asks.saturating_add(1));
    let until = Instant::now() + ASK_BACKOFF.saturating_mul(1 << (count - 1).min(4)).min(ASK_BACKOFF_MAX);
    asks.insert(key.clone(), SignInAsk { asks: count, until });
    until
}

/// When an older `agy`'s `/usage` may run for the account again, while it must not.
fn sign_in_ask_until(key: &AccountKey) -> Option<Instant> {
    let asks = SIGN_IN_ASKS.lock().ok()?;
    asks.get(key).map(|ask| ask.until).filter(|until| Instant::now() < *until)
}

/// Someone just signed in to `agy` through Kybern: drop every wait, so the next read runs at once.
pub fn forget_sign_in_waits() {
    if let Ok(mut asks) = SIGN_IN_ASKS.lock() {
        asks.clear();
    }
    if let Ok(mut paused) = PAUSED.lock() {
        paused.retain(|_, pause| pause.cause == PauseCause::Failed);
    }
}

fn unread(reason: LimitsStale, detail: impl Into<String>) -> UsageUnread {
    UsageUnread { reason, retry_at: None, detail: detail.into() }
}

fn throttled(until: Instant, detail: String) -> UsageUnread {
    let retry_at = chrono::Duration::from_std(until.saturating_duration_since(Instant::now())).ok().map(|wait| chrono::Utc::now() + wait);
    UsageUnread { reason: LimitsStale::Throttled, retry_at, detail }
}

/// Whether what `agy` wrote says it has no login: `agy usage` says "Please sign in to view
/// account usage" and exits; an older `agy`'s `/usage` prints "Authentication required" with a
/// sign-in URL and then waits a minute for the browser, so output is judged as soon as that
/// line arrives rather than at exit.
pub(crate) fn agy_signed_out(stdout: &[u8], stderr: &[u8]) -> bool {
    let text = format!("{}\n{}", String::from_utf8_lossy(stderr), String::from_utf8_lossy(stdout)).to_lowercase();
    text.contains("please sign in")
        || text.contains("authentication required")
        || text.contains("waiting for authentication")
        || text.contains("authentication failed or timed out")
}

/// Whether what `agy` wrote says it doesn't know `usage` (an `agy` older than 1.5.25 reads it as a stray argument).
fn agy_lacks_usage_command(stdout: &[u8], stderr: &[u8]) -> bool {
    let text = format!("{}\n{}", String::from_utf8_lossy(stderr), String::from_utf8_lossy(stdout)).to_lowercase();
    text.contains("unexpected argument") || text.contains("unknown command") || text.contains("unknown subcommand")
}

/// What one run of `agy` came to.
#[derive(Debug, Clone, PartialEq)]
enum AgyUsage {
    Read(Vec<QuotaBucket>),
    /// `agy` has no login.
    SignedOut,
    /// `agy` doesn't have the `usage` command.
    NoCommand,
    /// It failed, timed out or answered something else.
    Failed,
}

/// Run `agy` with `args` for the account and judge what it printed.
async fn run_agy(binary: &Path, env: &BTreeMap<String, String>, home: &Path, args: &[&str]) -> AgyUsage {
    let mut command = crate::binary::command(binary).no_window();
    command.args(args).current_dir(home).envs(env);
    super::account::print_home(&mut command, env);
    crate::no_browser::quiet(&mut command, env);
    let Ok(output) = crate::process_tree::output_within(&mut command, AGY_USAGE_TIMEOUT, agy_signed_out).await else {
        return AgyUsage::Failed;
    };
    if output.status.is_some_and(|status| status.success()) {
        let buckets = serde_json::from_slice::<Value>(&output.stdout).map(|body| parse_agy_usage(&body)).unwrap_or_default();
        if !buckets.is_empty() {
            return AgyUsage::Read(buckets);
        }
    }
    if agy_signed_out(&output.stdout, &output.stderr) {
        AgyUsage::SignedOut
    } else if agy_lacks_usage_command(&output.stdout, &output.stderr) {
        AgyUsage::NoCommand
    } else {
        AgyUsage::Failed
    }
}

/// `agy usage --json`, or `agy -p "/usage" --output-format json` when `agy` has no `usage`
/// command: Google's own answer for the account, with no agent turn and no quota spent. The
/// older command can open a browser sign-in, so it isn't started again for an account that
/// asked for one until its wait is over ([`AgyUsage::SignedOut`] meanwhile).
async fn run_agy_usage(key: &AccountKey, env: &BTreeMap<String, String>, home: &Path) -> AgyUsage {
    let first = run_agy(&key.binary, env, home, &["usage", "--json"]).await;
    if first != AgyUsage::NoCommand {
        return first;
    }
    if sign_in_ask_until(key).is_some() {
        return AgyUsage::SignedOut;
    }
    let older = run_agy(&key.binary, env, home, &["-p", "/usage", "--output-format", "json"]).await;
    match older {
        AgyUsage::Read(_) => {
            if let Ok(mut asks) = SIGN_IN_ASKS.lock() {
                asks.remove(key);
            }
        }
        AgyUsage::SignedOut => {
            note_sign_in_ask(key);
        }
        _ => {}
    }
    older
}

fn cached(key: &AccountKey) -> Option<Vec<QuotaBucket>> {
    let cache = AGY_USAGE.lock().ok()?;
    cache.get(key).filter(|(at, _)| at.elapsed() < AGY_USAGE_FRESH).map(|(_, buckets)| buckets.clone())
}

/// The account's quota rows, or why they could not be read. `Err` keeps the last values and
/// says why. There is no plan: `agy` doesn't tell it.
pub async fn read_account_usage(
    home: &Path,
    binary: Option<&PathBuf>,
    env: &BTreeMap<String, String>,
) -> Result<Vec<UsageLimit>, UsageUnread> {
    // A named account's login is in its own profile.
    let home = super::account::account_home(env)
        .or_else(|| env.get("HOME").or_else(|| env.get("USERPROFILE")).map(PathBuf::from))
        .unwrap_or_else(|| home.to_path_buf());
    let key = AccountKey::new(&home, binary);
    // Reads of one account that arrive together wait for the first, then use its answer.
    let gate = IN_FLIGHT.lock().ok().map(|mut gates| gates.entry(key.clone()).or_default().clone());
    let _turn = match &gate {
        Some(gate) => Some(gate.lock().await),
        None => None,
    };
    if let Some(buckets) = cached(&key) {
        return limits_of(&buckets);
    }
    if let Some(pause) = pause_of(&key) {
        return Err(match pause.cause {
            PauseCause::Failed => throttled(pause.until, "Antigravity limit reads are paused after the last one failed".into()),
            PauseCause::SignedOut => unread(LimitsStale::SignedOut, "Antigravity is signed out"),
        });
    }
    match run_agy_usage(&key, env, &home).await {
        AgyUsage::Read(buckets) => {
            clear_pause(&key);
            if let Ok(mut cache) = AGY_USAGE.lock() {
                cache.insert(key.clone(), (Instant::now(), buckets.clone()));
            }
            limits_of(&buckets)
        }
        AgyUsage::SignedOut => {
            // Asked again soon: the caption clears within a couple of minutes of signing in.
            // An older `agy` that opened a browser waits for its own, longer backoff.
            let until = sign_in_ask_until(&key).unwrap_or_else(|| Instant::now() + FAILURE_BACKOFF);
            pause_until(&key, until, PauseCause::SignedOut);
            Err(unread(LimitsStale::SignedOut, "Antigravity is signed out"))
        }
        AgyUsage::NoCommand | AgyUsage::Failed => {
            pause(&key, FAILURE_BACKOFF, PauseCause::Failed);
            Err(unread(LimitsStale::Unavailable, "`agy usage` gave no limits"))
        }
    }
}

fn limits_of(buckets: &[QuotaBucket]) -> Result<Vec<UsageLimit>, UsageUnread> {
    let limits = to_limits(buckets);
    if limits.is_empty() { Err(unread(LimitsStale::Unavailable, "Antigravity reported no quota windows")) } else { Ok(limits) }
}
