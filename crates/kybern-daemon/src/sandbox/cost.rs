//! What boxes cost, and the monthly limit.
//!
//! One row per stretch a box is awake ([`RunningRow`]) with the hourly price when it began. An amount is the row's time
//! times that price: an estimate, because services also bill for disks, traffic and minimum times. A row says when its
//! box was last seen awake, so a stretch that ended while this machine was off or offline ends there and counts as "at
//! least" that much. Nothing is ever added for time that nobody saw.
//!
//! Both are about the sandboxes of all the user's machines: each counts its own, and hears what the others counted
//! (`shared::heard`).
//!
//! The limit is about new boxes only. [`admit`] is the one place that decides, one box at a time, right before the box is
//! asked for; [`may_create`] turns a no into a question in the thread. Waking a box and joining one never come here.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, anyhow, ensure};
use chrono::{DateTime, Duration, Utc};
use jiff::tz::TimeZone;
use kybern_protocol::*;
use kybern_store::{PreparedBoxRow, RunningRow, SandboxBoxRow, Store};
use serde_json::{Value, json};
use uuid::Uuid;

use super::service::{SandboxService, SizeFacts};
use super::shared::{self, heard};
use super::{lock, services, worker};
use crate::orchestrator::Orchestrator;
use crate::orchestrator::sandbox::SandboxRefusal;
use crate::state::AppState;

/// An awake box is looked at every 30 seconds. One that wasn't seen for this long may have stopped since.
const UNSEEN: Duration = Duration::minutes(2);
/// A new box counts for its whole first hour from the moment it may be created.
const HELD: Duration = Duration::hours(1);
/// How long a service's prices are remembered.
const PRICES_KEPT: Duration = Duration::hours(1);

/// How long a list of sandboxes waits to hear what their sizes have.
const SIZES_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

type Prices = (DateTime<Utc>, Vec<SizeFacts>);

#[derive(Default)]
pub struct Costs {
    prices: Mutex<HashMap<String, Prices>>,
    /// Held while it is decided whether a box may be created, so two never take the same room.
    deciding: Mutex<()>,
}

/// What a box costs while it runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Price {
    pub micros_per_hour: i64,
    pub currency: String,
}

/// The price of `size` now; `None` when the service doesn't say or doesn't answer.
pub async fn price(state: &AppState, service: &dyn SandboxService, size: Option<&str>) -> Option<Price> {
    let sizes = sizes(state, service).await?;
    let facts = size_of(&sizes, size)?;
    Some(Price { micros_per_hour: facts.price_micros_per_hour?, currency: facts.currency.clone()? })
}

/// What this box costs while it is awake, with a disk that grew.
pub async fn price_of_box(state: &AppState, row: &SandboxBoxRow) -> Option<Price> {
    let noted = &row.data["price"];
    if let (Some(micros_per_hour), Some(currency)) = (noted["micros"].as_i64(), noted["currency"].as_str()) {
        return Some(Price { micros_per_hour, currency: currency.into() });
    }
    price(state, state.sandboxes.service(&row.service).ok()?.as_ref(), row.size.as_deref()).await
}

/// What the service's sizes have and cost, asked for once an hour. `None` when it doesn't answer.
async fn sizes(state: &AppState, service: &dyn SandboxService) -> Option<Vec<SizeFacts>> {
    let now = state.sandboxes.now();
    let known = lock(&state.sandboxes.costs.prices).get(service.id()).filter(|(at, _)| now - *at < PRICES_KEPT).cloned();
    if let Some((_, sizes)) = known {
        return Some(sizes);
    }
    match service.sizes().await {
        Ok(sizes) => {
            lock(&state.sandboxes.costs.prices).insert(service.id().into(), (now, sizes.clone()));
            Some(sizes)
        }
        Err(error) => {
            tracing::info!(target: "kybern::sandbox", service = service.id(), %error, "could not read the prices of a service");
            None
        }
    }
}

/// The same for somebody who looks at sandboxes: what was heard last, however old, when the service takes long.
pub(super) async fn sizes_soon(state: &AppState, service: &dyn SandboxService) -> Vec<SizeFacts> {
    let fresh = tokio::time::timeout(SIZES_WAIT, sizes(state, service)).await.ok().flatten();
    fresh.or_else(|| lock(&state.sandboxes.costs.prices).get(service.id()).map(|(_, sizes)| sizes.clone())).unwrap_or_default()
}

/// The size a box has: without one asked for, the service's usual one.
pub(super) fn size_of<'a>(sizes: &'a [SizeFacts], size: Option<&str>) -> Option<&'a SizeFacts> {
    sizes.iter().find(|one| size.map_or(one.default, |size| one.id == size))
}

// ---- running time ----

/// A box whose running time is counted.
pub struct Counted<'a> {
    pub id: Uuid,
    pub service: &'a str,
    pub project: ProjectId,
    pub size: Option<String>,
}

/// The box runs. `began`: when it was asked to; `None` when it was found running. Without an open stretch nobody knows
/// for how long it did then.
pub fn runs(state: &AppState, one: Counted<'_>, began: Option<DateTime<Utc>>) -> Result<()> {
    let now = state.sandboxes.now();
    state.store.sandbox_running_start(&RunningRow {
        box_id: one.id,
        service: one.service.into(),
        project_id: one.project,
        size: one.size,
        // Learned next to the start, which doesn't wait for it.
        price_micros_per_hour: None,
        currency: None,
        started_at: began.unwrap_or(now),
        seen_at: now,
        ended_at: None,
        at_least: began.is_none(),
    })?;
    let (state, box_id) = (state.clone(), one.id);
    tokio::spawn(async move {
        fill_prices(&state).await;
        noted(box_id, note_price(&state, box_id));
    });
    Ok(())
}

/// When a box that is found running began to, by what its service says. Time that is counted already isn't counted again.
/// `None`: nobody knows.
pub fn found_began(state: &AppState, box_id: Uuid, running_since: Option<DateTime<Utc>>) -> Option<DateTime<Utc>> {
    let since = running_since?.min(state.sandboxes.now());
    let counted = state.store.sandbox_running_since(since).ok()?;
    Some(counted.iter().filter(|row| row.box_id == box_id).filter_map(|row| row.ended_at).fold(since, DateTime::max))
}

/// The box's row says what it costs an hour, for whoever shows the box.
fn note_price(state: &AppState, box_id: Uuid) -> Result<()> {
    let Some(price) = state.store.sandbox_running_last_price(box_id)? else { return Ok(()) };
    // A prepared box has no such row yet.
    let Some(row) = state.store.sandbox_box(box_id)? else { return Ok(()) };
    let price = json!({ "micros": price.0, "currency": price.1 });
    if row.data["price"] != price {
        state.store.sandbox_box_update(box_id, |row| row.data["price"] = price)?;
    }
    Ok(())
}

/// What the GB a box's disk grew by cost an hour. Within what a plan includes they are free, so this is the most.
fn disk_micros(state: &AppState, box_id: Uuid, service: &dyn SandboxService) -> i64 {
    let per_gb = service.capabilities().grow_disk.and_then(|growth| growth.micros_per_gb_hour).unwrap_or(0);
    let grown = state.store.sandbox_box(box_id).ok().flatten().map_or(0, |row| super::disk::grown_gb(&row));
    per_gb.saturating_mul(i64::try_from(grown).unwrap_or(i64::MAX))
}

/// The box's disk is larger from now on: its running time is counted at the new price.
pub fn disk_grew(state: &AppState, box_id: Uuid) {
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
    stopped(state, box_id);
    let counted = Counted { id: box_id, service: &row.service, project: row.project_id, size: row.size.clone() };
    noted(box_id, runs(state, counted, Some(state.sandboxes.now())));
}

/// The box answered just now.
pub fn seen(state: &AppState, box_id: Uuid) {
    noted(box_id, state.store.sandbox_running_seen(box_id, state.sandboxes.now()));
}

/// Kybern stopped the box just now.
pub fn stopped(state: &AppState, box_id: Uuid) {
    noted(box_id, state.store.sandbox_running_end(box_id, state.sandboxes.now()).map(drop));
}

/// The box was found asleep or gone.
pub fn found_stopped(state: &AppState, box_id: Uuid) {
    noted(box_id, state.store.sandbox_running_settle(box_id, state.sandboxes.now(), UNSEEN));
}

fn noted(box_id: Uuid, done: Result<()>) {
    if let Err(error) = done {
        tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not note what a box costs");
    }
}

/// Look up the prices that are missing. One that a service gave no answer for is asked for again while its box runs.
pub async fn fill_prices(state: &AppState) {
    let since = state.sandboxes.now() - Duration::hours(1);
    for row in state.store.sandbox_running_unpriced(since).unwrap_or_default() {
        let Ok(service) = state.sandboxes.service(&row.service) else { continue };
        if let Some(price) = price(state, service.as_ref(), row.size.as_deref()).await {
            let micros = price.micros_per_hour + disk_micros(state, row.box_id, service.as_ref());
            let priced = state.store.sandbox_running_price(row.id, micros, &price.currency);
            noted(row.box_id, priced.and_then(|()| note_price(state, row.box_id)));
        }
    }
}

// ---- adding up ----

#[derive(Default)]
struct Sum {
    amounts: BTreeMap<String, i64>,
    seconds: i64,
    at_least: bool,
}

impl Sum {
    fn add(&mut self, spend: &SandboxSpend) {
        for amount in &spend.amounts {
            *self.amounts.entry(amount.currency.clone()).or_default() += amount.micros;
        }
        self.seconds += spend.running_seconds;
        self.at_least |= spend.at_least;
    }

    fn done(self) -> SandboxSpend {
        SandboxSpend { amounts: money(self.amounts), at_least: self.at_least, running_seconds: self.seconds }
    }
}

fn money(amounts: BTreeMap<String, i64>) -> Vec<SandboxMoney> {
    amounts.into_iter().map(|(currency, micros)| SandboxMoney { currency, micros }).collect()
}

/// What one stretch cost between two moments.
#[derive(Clone)]
struct Part {
    box_id: Uuid,
    service: String,
    project: ProjectId,
    amount: Option<(String, i64)>,
    millis: i64,
    at_least: bool,
    awake: bool,
}

fn part(row: RunningRow, since: DateTime<Utc>, until: DateTime<Utc>, now: DateTime<Utc>) -> Option<Part> {
    let awake = row.ended_at.is_none() && now - row.seen_at <= UNSEEN;
    let end = row.ended_at.unwrap_or(if awake { now } else { row.seen_at });
    if row.started_at >= until || end < since {
        return None;
    }
    let millis = (end.min(until) - row.started_at.max(since)).num_milliseconds().max(0);
    let amount = row.price_micros_per_hour.zip(row.currency).map(|(price, currency)| {
        const HOUR: i128 = 3_600_000;
        let micros = (i128::from(price) * i128::from(millis) + HOUR / 2) / HOUR;
        (currency, i64::try_from(micros).unwrap_or(i64::MAX))
    });
    let at_least = row.at_least || amount.is_none() || (row.ended_at.is_none() && !awake);
    Some(Part { box_id: row.box_id, service: row.service, project: row.project_id, amount, millis, at_least, awake })
}

fn parts(orchestrator: &Orchestrator, since: DateTime<Utc>, until: DateTime<Utc>) -> Result<Vec<Part>> {
    let now = orchestrator.sandboxes().now();
    let rows = orchestrator.store().sandbox_running_since(since)?;
    Ok(rows.into_iter().filter_map(|row| part(row, since, until, now)).collect())
}

fn zone(name: Option<&str>) -> Result<TimeZone> {
    match name {
        Some(name) => TimeZone::get(name).map_err(|_| anyhow!("{name} is not a time zone")),
        None => Ok(TimeZone::system()),
    }
}

/// The month that `now` is in.
fn month(zone: &TimeZone, now: DateTime<Utc>) -> Result<(DateTime<Utc>, DateTime<Utc>)> {
    let first = day_of(zone, now)?.first_of_month();
    Ok((day_starts(zone, first)?, day_starts(zone, first.last_of_month().tomorrow()?)?))
}

/// The month `now` is in, where `name` says; this machine's time zone without one.
pub(super) fn month_in(name: Option<&str>, now: DateTime<Utc>) -> Result<(DateTime<Utc>, DateTime<Utc>)> {
    month(&zone(name).unwrap_or(TimeZone::UTC), now)
}

/// This machine's boxes that ran between two moments.
pub(super) fn boxes(orchestrator: &Orchestrator, since: DateTime<Utc>, until: DateTime<Utc>) -> Result<Vec<SandboxBoxCost>> {
    #[derive(Default)]
    struct Stretches {
        amounts: BTreeMap<String, i64>,
        millis: i64,
        at_least: bool,
    }
    let mut boxes = BTreeMap::<Uuid, (Stretches, Part)>::new();
    for part in parts(orchestrator, since, until)? {
        let one = boxes.entry(part.box_id).or_insert_with(|| (Stretches::default(), Part { amount: None, awake: false, ..part.clone() }));
        if let Some((currency, micros)) = part.amount {
            *one.0.amounts.entry(currency).or_default() += micros;
        }
        one.0.millis += part.millis;
        one.0.at_least |= part.at_least;
        one.1.awake |= part.awake;
    }
    let mut members = members(orchestrator.store())?;
    let mut boxes: Vec<_> = boxes
        .into_iter()
        .map(|(box_id, (stretches, part))| {
            let cost =
                SandboxSpend { amounts: money(stretches.amounts), at_least: stretches.at_least, running_seconds: stretches.millis / 1000 };
            let threads = members.remove(&box_id).unwrap_or_default();
            SandboxBoxCost { awake: part.awake, cost, ..unused(box_id, part.service, part.project, threads) }
        })
        .collect();
    boxes.iter_mut().try_for_each(|one| not_ahead(orchestrator.store(), one))?;
    Ok(boxes)
}

/// A sandbox that waits for its first thread is no prepared box.
pub(super) fn not_ahead(store: &Store, one: &mut SandboxBoxCost) -> Result<()> {
    one.prepared = one.prepared && store.sandbox_box(one.box_id)?.is_none();
    Ok(())
}

/// What the days of one box cost, by its id.
pub(super) type Days = BTreeMap<Uuid, Vec<SandboxDayCost>>;

/// What this machine's boxes cost between two moments, by the day in the time zone called `name`. A stretch that isn't known
/// whole leaves each of its days "at least".
pub(super) fn days(orchestrator: &Orchestrator, since: DateTime<Utc>, until: DateTime<Utc>, name: Option<&str>) -> Result<Days> {
    let (now, zone) = (orchestrator.sandboxes().now(), zone(name).unwrap_or(TimeZone::UTC));
    let mut days = BTreeMap::<Uuid, BTreeMap<jiff::civil::Date, Sum>>::new();
    for row in orchestrator.store().sandbox_running_since(since)? {
        let Some(whole) = part(row.clone(), since, until, now) else { continue };
        let from = row.started_at.max(since);
        let to = from + Duration::milliseconds(whole.millis);
        let box_days = days.entry(row.box_id).or_default();
        let mut day = day_of(&zone, from)?;
        loop {
            let next = day.tomorrow()?;
            let next_starts = day_starts(&zone, next)?;
            // Cut at midnight, and read like any other stretch.
            if let Some(part) = part(row.clone(), from.max(day_starts(&zone, day)?), to.min(next_starts), now) {
                let amounts = part.amount.into_iter().map(|(currency, micros)| SandboxMoney { currency, micros }).collect();
                let sum = box_days.entry(day).or_default();
                sum.add(&SandboxSpend { amounts, at_least: part.at_least, running_seconds: 0 });
                sum.seconds += part.millis;
            }
            if next_starts >= to {
                break;
            }
            day = next;
        }
    }
    let shown = |(day, mut sum): (jiff::civil::Date, Sum)| {
        sum.seconds /= 1000;
        SandboxDayCost { date: day.to_string(), cost: sum.done() }
    };
    Ok(days.into_iter().map(|(id, days)| (id, days.into_iter().map(shown).collect())).collect())
}

fn day_of(zone: &TimeZone, at: DateTime<Utc>) -> Result<jiff::civil::Date> {
    Ok(jiff::Timestamp::from_millisecond(at.timestamp_millis())?.to_zoned(zone.clone()).date())
}

fn day_starts(zone: &TimeZone, day: jiff::civil::Date) -> Result<DateTime<Utc>> {
    let at = day.to_zoned(zone.clone())?.timestamp().as_millisecond();
    DateTime::from_timestamp_millis(at).context("a day out of range")
}

/// The threads that were ever in each box.
pub(super) fn members(store: &Store) -> Result<HashMap<Uuid, Vec<ThreadId>>> {
    let mut members = HashMap::<Uuid, Vec<ThreadId>>::new();
    for (box_id, thread) in store.sandbox_box_members_ever()? {
        members.entry(box_id).or_default().push(thread);
    }
    Ok(members)
}

/// A box that cost nothing. One that never had a thread is a prepared one, or was made ahead ([`not_ahead`]).
pub(super) fn unused(box_id: Uuid, service: String, project_id: ProjectId, threads: Vec<ThreadId>) -> SandboxBoxCost {
    SandboxBoxCost { box_id, service, project_id, prepared: threads.is_empty(), threads, awake: false, cost: SandboxSpend::default() }
}

/// `sandboxes.cost`.
pub async fn cost(state: &AppState, params: SandboxesCostParams) -> Result<SandboxesCostResult, RpcError> {
    let orchestrator = &state.orchestrator;
    if let Some(name) = params.time_zone.as_deref() {
        zone(Some(name)).map_err(|error| RpcError::invalid_params(error.to_string()))?;
        heard::counts_in(state, name);
    }
    shared::refresh(state).await;
    let limit = state.settings.get().sandboxes.monthly_limit;
    let name = params.time_zone.or_else(|| limit.as_ref()?.time_zone.clone());
    let now = state.sandboxes.now();
    let (month_start, _) = month_in(name.as_deref(), now).map_err(RpcError::internal)?;
    let since = params.since.unwrap_or(month_start);
    let until = params.until.unwrap_or(now).max(since);
    let (others, silent) = if params.since.is_some() || params.until.is_some() {
        heard::between(state, since, until, name.as_deref()).await
    } else {
        (heard::this_month(&state.store, month_start, now).into_iter().flat_map(|report| report.boxes).collect(), false)
    };
    let result = || -> Result<SandboxesCostResult> {
        let here = state.store.projects_list()?;
        let keys = here.iter().map(|project| Ok((shared::key_of(&state.store, project)?, project.id))).collect::<Result<Vec<_>>>()?;
        let mut sandboxes = boxes(orchestrator, since, until)?;
        let mut names = HashMap::<ProjectId, Option<String>>::new();
        let mut by_day = BTreeMap::<String, Sum>::new();
        let mut add_days = |days: Vec<SandboxDayCost>| {
            for day in days {
                by_day.entry(day.date).or_default().add(&day.cost);
            }
        };
        days(orchestrator, since, until, name.as_deref())?.into_values().for_each(&mut add_days);
        for one in others {
            add_days(one.days);
            // The same project is one row, whichever machines have it.
            let same = keys.iter().find(|(key, _)| key.is_some() && *key == one.repo);
            let project_id = same.map_or(one.cost.project_id, |(_, id)| *id);
            names.insert(project_id, one.project_name);
            sandboxes.push(SandboxBoxCost { project_id, ..one.cost });
        }
        // One that did not run in this time only exists.
        sandboxes.retain(|one| one.cost.running_seconds > 0 || one.cost.at_least || one.awake);
        let (mut total, mut services, mut projects) = (Sum::default(), BTreeMap::<&str, Sum>::new(), BTreeMap::<ProjectId, Sum>::new());
        for one in &sandboxes {
            total.add(&one.cost);
            services.entry(&one.service).or_default().add(&one.cost);
            projects.entry(one.project_id).or_default().add(&one.cost);
        }
        total.at_least |= silent;
        let highest = |spend: &SandboxSpend| {
            std::cmp::Reverse((spend.amounts.iter().map(|money| money.micros).max().unwrap_or(0), spend.running_seconds))
        };
        let mut services: Vec<_> = services
            .into_iter()
            .map(|(service, sum)| SandboxServiceCost {
                service_name: services::name(service).into(),
                service: service.into(),
                cost: sum.done(),
            })
            .collect();
        services.sort_by_key(|row| highest(&row.cost));
        let mut projects: Vec<_> = projects
            .into_iter()
            .map(|(project_id, sum)| {
                let project = here.iter().find(|project| project.id == project_id).map(|project| project.name.clone());
                let project_name = project.or_else(|| names.remove(&project_id)?);
                SandboxProjectCost { project_id, project_name, cost: sum.done() }
            })
            .collect();
        projects.sort_by_key(|row| highest(&row.cost));
        sandboxes.sort_by_key(|row| highest(&row.cost));
        Ok(SandboxesCostResult {
            estimate: true,
            since,
            until,
            total: total.done(),
            services,
            projects,
            sandboxes,
            days: by_day.into_iter().map(|(date, sum)| SandboxDayCost { date, cost: sum.done() }).collect(),
            limit: limit.map(|limit| status(orchestrator, limit)).transpose()?,
        })
    };
    result().map_err(RpcError::internal)
}

// ---- the limit ----

/// Whether `limit` can be saved.
pub fn check_limit(limit: &SandboxMonthlyLimit) -> Result<()> {
    ensure!(limit.micros >= 0, "The monthly limit can't be below zero. Change it and save again.");
    ensure!(
        limit.currency.len() == 3 && limit.currency.bytes().all(|letter| letter.is_ascii_uppercase()),
        "Name the currency of the monthly limit with its three letters, such as USD."
    );
    zone(limit.time_zone.as_deref()).map(drop)
}

/// What [`admit`] wrote down when a box was let through.
fn held(data: &Value) -> Option<(DateTime<Utc>, i64, &str)> {
    let held = &data["held"];
    Some((held["at"].as_str()?.parse().ok()?, held["micros"].as_i64().unwrap_or(0), held["currency"].as_str().unwrap_or_default()))
}

fn hold(now: DateTime<Utc>, price: Option<&Price>) -> Value {
    json!({ "at": now, "micros": price.map(|price| price.micros_per_hour), "currency": price.map(|price| &price.currency) })
}

/// What this machine's boxes were counted for since the month began, by currency.
#[derive(Default)]
pub(super) struct Used {
    pub spent: BTreeMap<String, i64>,
    /// See [`SandboxLimitStatus::held_micros`].
    pub held: BTreeMap<String, i64>,
    pub at_least: bool,
}

pub(super) fn used(orchestrator: &Orchestrator, month_start: DateTime<Utc>, now: DateTime<Utc>) -> Result<Used> {
    let (mut used, mut spent) = (Used::default(), HashMap::<(Uuid, String), i64>::new());
    for part in parts(orchestrator, month_start, now.max(month_start))? {
        used.at_least |= part.at_least;
        if let Some((currency, micros)) = part.amount {
            *used.spent.entry(currency.clone()).or_default() += micros;
            *spent.entry((part.box_id, currency)).or_default() += micros;
        }
    }
    let store = orchestrator.store();
    let boxes = store.sandbox_boxes()?.into_iter().map(|row| (row.id, row.data));
    let prepared = store.sandbox_prepared(None)?.into_iter().map(|row| (row.id, row.data));
    for (id, data) in boxes.chain(prepared) {
        let Some((_, micros, currency)) = held(&data).filter(|(at, ..)| *at >= month_start && now - *at < HELD) else { continue };
        let left = micros - spent.get(&(id, currency.to_string())).copied().unwrap_or(0);
        if left > 0 {
            *used.held.entry(currency.into()).or_default() += left;
        }
    }
    Ok(used)
}

/// Where this month stands against `limit`, with the user's other machines as far as they were heard.
fn status(orchestrator: &Orchestrator, limit: SandboxMonthlyLimit) -> Result<SandboxLimitStatus> {
    let now = orchestrator.sandboxes().now();
    // The zone was checked when the limit was saved. A system that lost its time zones still gets a month.
    let (month_start, month_end) = month_in(limit.time_zone.as_deref(), now)?;
    let mut used = used(orchestrator, month_start, now)?;
    for report in heard::this_month(orchestrator.store(), month_start, now) {
        for one in report.boxes {
            used.at_least |= one.cost.cost.at_least;
            for amount in one.cost.cost.amounts {
                *used.spent.entry(amount.currency).or_default() += amount.micros;
            }
        }
        for held in report.held {
            *used.held.entry(held.currency).or_default() += held.micros;
        }
    }
    let of = |amounts: &BTreeMap<String, i64>| amounts.get(&limit.currency).copied().unwrap_or(0);
    let (spent_micros, held_micros, at_least) = (of(&used.spent), of(&used.held), used.at_least);
    let left_micros = (limit.micros - spent_micros - held_micros).max(0);
    Ok(SandboxLimitStatus { limit, spent_micros, held_micros, left_micros, at_least, reached: left_micros == 0, month_start, month_end })
}

/// The same against the limit the user set, if any. It is only certain that a box may be created once [`admit`] says so.
pub fn status_now(orchestrator: &Orchestrator) -> Result<Option<SandboxLimitStatus>> {
    orchestrator.settings().get().sandboxes.monthly_limit.map(|limit| status(orchestrator, limit)).transpose()
}

#[derive(Debug, Clone, PartialEq)]
pub enum Admission {
    Yes,
    /// The user has to allow it.
    AtLimit(Box<SandboxLimitStatus>),
}

/// Whether the box of this row may be created now. A yes counts against the limit from here on, before the box exists,
/// and holds while its creation is tried again.
pub fn admit(orchestrator: &Orchestrator, box_id: Uuid, price: Option<&Price>) -> Result<Admission> {
    let (store, now) = (orchestrator.store(), orchestrator.sandboxes().now());
    let _one = lock(&orchestrator.sandboxes().costs.deciding);
    let row = store.sandbox_box(box_id)?.context("no such box")?;
    if held(&row.data).is_some_and(|(at, ..)| now - at < HELD) {
        return Ok(Admission::Yes);
    }
    if row.data["limit_allowed"] != true
        && let Some(status) = status_now(orchestrator)?.filter(|status| status.reached)
    {
        return Ok(Admission::AtLimit(status.into()));
    }
    store.sandbox_box_update(box_id, |row| row.data["held"] = hold(now, price))?;
    Ok(Admission::Yes)
}

/// The same for a prepared box, whose row is written with the yes. Nobody is asked about one: at the limit there is none.
pub fn admit_prepared(orchestrator: &Orchestrator, mut row: PreparedBoxRow, price: Option<&Price>) -> Result<Option<PreparedBoxRow>> {
    let _one = lock(&orchestrator.sandboxes().costs.deciding);
    if status_now(orchestrator)?.is_some_and(|status| status.reached) {
        return Ok(None);
    }
    row.data["held"] = hold(orchestrator.sandboxes().now(), price);
    orchestrator.store().sandbox_prepared_insert(&row)?;
    Ok(Some(row))
}

/// The same for a box that is made before a thread needs it, whose row is written with the yes. Nobody is asked: the
/// user is there and reads the refusal.
pub fn admit_ahead(orchestrator: &Orchestrator, mut row: SandboxBoxRow, price: Option<&Price>) -> Result<Admission> {
    let _one = lock(&orchestrator.sandboxes().costs.deciding);
    if let Some(status) = status_now(orchestrator)?.filter(|status| status.reached) {
        return Ok(Admission::AtLimit(status.into()));
    }
    row.data["held"] = hold(orchestrator.sandboxes().now(), price);
    orchestrator.store().sandbox_box_insert_alone(&row)?;
    Ok(Admission::Yes)
}

/// Nothing is tried any more for a box that was never made, so it takes no room.
pub fn release(orchestrator: &Orchestrator, box_id: Uuid) {
    let released = orchestrator.store().sandbox_box_update(box_id, |row| {
        if row.service_box_id.is_none() {
            row.data["held"] = Value::Null;
        }
    });
    noted(box_id, released.map(drop));
}

// ---- asking ----

/// Whether the worker may create the box of `row` now. `false`: its threads show a question, and the answer brings the
/// worker back.
pub async fn may_create(state: &AppState, row: &SandboxBoxRow, service: &Arc<dyn SandboxService>) -> Result<bool> {
    let orchestrator = &state.orchestrator;
    let price = match state.settings.get().sandboxes.monthly_limit {
        Some(_) => {
            // Another machine may have made some just now.
            shared::refresh(state).await;
            price(state, service.as_ref(), row.size.as_deref()).await
        }
        None => None,
    };
    let status = match admit(orchestrator, row.id, price.as_ref())? {
        Admission::Yes => {
            // The limit was raised, or another month began, before anyone answered.
            let limit = state.settings.get().sandboxes.monthly_limit;
            let response = limit.map_or(json!({ "allow_once": true }), |limit| json!({ "limit_micros": limit.micros }));
            close_cards(orchestrator, row.id, &ApprovalDecision::Submit { response })?;
            return Ok(true);
        }
        Admission::AtLimit(status) => status,
    };
    let input = SandboxLimitCardInput {
        project_id: row.project_id,
        box_id: row.id,
        service: row.service.clone(),
        service_name: service.name().into(),
        price_micros_per_hour: price.as_ref().map(|price| price.micros_per_hour),
        currency: price.map(|price| price.currency),
        status: *status,
    };
    let summary =
        format!("Create another {} sandbox? This month's limit of {} is reached.", input.service_name, shown(&input.status.limit));
    let open = cards(orchestrator, row.id)?;
    for place in state.store.sandbox_box_threads(row.id)? {
        if open.iter().all(|card| card.thread_id != place.thread_id) {
            orchestrator.sandbox_card_open(place.thread_id, SANDBOX_LIMIT_TOOL, serde_json::to_value(&input)?, &summary)?;
        }
        if super::place::has_waiting(&state.store, place.thread_id) {
            orchestrator.sandbox_waits_for_answer(place.thread_id, true)?;
        }
    }
    Ok(false)
}

/// The open questions about one box.
fn cards(orchestrator: &Orchestrator, box_id: Uuid) -> Result<Vec<ApprovalRequest>> {
    let mut open = open_cards(orchestrator)?;
    open.retain(|card| card.input["box_id"].as_str().and_then(|id| id.parse().ok()) == Some(box_id));
    Ok(open)
}

fn open_cards(orchestrator: &Orchestrator) -> Result<Vec<ApprovalRequest>> {
    let mut open = orchestrator.store().approvals_pending(None)?;
    open.retain(|card| card.tool_name == SANDBOX_LIMIT_TOOL);
    Ok(open)
}

fn close_cards(orchestrator: &Orchestrator, box_id: Uuid, decision: &ApprovalDecision) -> Result<()> {
    cards(orchestrator, box_id)?.iter().try_for_each(|card| orchestrator.sandbox_card_close(card, decision.clone()))
}

/// The user answered a question about the limit.
pub fn answered(orchestrator: &Orchestrator, card: &ApprovalRequest, decision: ApprovalDecision) -> Result<()> {
    let asked: SandboxLimitCardInput = serde_json::from_value(card.input.clone())?;
    let ApprovalDecision::Submit { response } = &decision else {
        close_cards(orchestrator, asked.box_id, &decision)?;
        worker::give_up(orchestrator, asked.box_id, &reached(&asked));
        return Ok(());
    };
    if response["allow_once"] == true {
        orchestrator.store().sandbox_box_update(asked.box_id, |row| row.data["limit_allowed"] = true.into())?;
    } else {
        raise(orchestrator, response["limit_micros"].as_i64().context("the answer neither allows it once nor names a limit")?)?;
    }
    close_cards(orchestrator, asked.box_id, &decision)?;
    orchestrator.sandboxes().message_waits(card.thread_id);
    Ok(())
}

fn raise(orchestrator: &Orchestrator, micros: i64) -> Result<()> {
    let Some(limit) = orchestrator.settings().get().sandboxes.monthly_limit else { return Ok(()) };
    let next = status(orchestrator, SandboxMonthlyLimit { micros, ..limit })?;
    if next.reached {
        let used = SandboxMonthlyLimit { micros: next.spent_micros + next.held_micros, ..next.limit };
        let problem = Problem::new(ProblemKind::InvalidInput, "the new limit is not above what this month's sandboxes cost")
            .with_subject(sandbox_subjects::MONTHLY_LIMIT)
            .with_copy(
                "This limit is too low now",
                format!("Sandboxes cost about {} this month. Allow this one, or set a higher limit in Kybern's settings.", shown(&used)),
            );
        return Err(SandboxRefusal(problem).into());
    }
    orchestrator.settings().update(|settings| {
        let mut settings = settings.clone();
        settings.sandboxes.monthly_limit.as_mut()?.micros = micros;
        Some((settings, ()))
    })?;
    Ok(())
}

/// The limit changed, or time passed: look again at every sandbox that waits for an answer about it.
pub fn look_again(orchestrator: &Orchestrator) {
    for card in open_cards(orchestrator).unwrap_or_default() {
        orchestrator.sandboxes().message_waits(card.thread_id);
    }
}

fn reached(asked: &SandboxLimitCardInput) -> Problem {
    let status = &asked.status;
    let detail = format!("limit {} micros {}, spent {}", status.limit.micros, status.limit.currency, status.spent_micros);
    Problem::new(ProblemKind::Permission, detail)
        .with_subject(sandbox_subjects::MONTHLY_LIMIT)
        .with_copy(
            "Sandboxes reached your monthly limit",
            format!("Try again to allow this one, or raise the limit of {} in Settings → Sandboxes.", shown(&status.limit)),
        )
        .with_action(super::retry_action())
        .with_secondary(super::run_here_action())
}

/// An amount for people, to the cent.
pub fn shown(limit: &SandboxMonthlyLimit) -> String {
    let cents = (i128::from(limit.micros) + 5_000) / 10_000;
    let amount = format!("{}.{:02}", cents / 100, cents % 100);
    if limit.currency == "USD" { format!("${amount}") } else { format!("{amount} {}", limit.currency) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    #[test]
    fn a_month_begins_at_midnight_where_the_user_is() {
        let month_in = |name: &str, now: &str| month(&TimeZone::get(name).unwrap(), at(now)).unwrap();
        // New Year's Eve in Los Angeles is still December, and in Auckland it is January already.
        let now = "2026-12-31T12:00:00Z";
        assert_eq!(month_in("America/Los_Angeles", now), (at("2026-12-01T08:00:00Z"), at("2027-01-01T08:00:00Z")));
        assert_eq!(month_in("Pacific/Auckland", now), (at("2026-12-31T11:00:00Z"), at("2027-01-31T11:00:00Z")));
        // The clocks change during this one.
        assert_eq!(month_in("Europe/Berlin", "2026-03-31T12:00:00Z"), (at("2026-02-28T23:00:00Z"), at("2026-03-31T22:00:00Z")));
    }

    #[test]
    fn a_stretch_counts_only_what_lies_in_the_month_and_was_seen() {
        let row = |seen: &str, ended: Option<&str>| RunningRow {
            box_id: Uuid::nil(),
            service: "fake".into(),
            project_id: Uuid::nil(),
            size: None,
            price_micros_per_hour: Some(100_000),
            currency: Some("USD".into()),
            started_at: at("2026-11-30T20:00:00Z"),
            seen_at: at(seen),
            ended_at: ended.map(at),
            at_least: false,
        };
        let (since, now) = (at("2026-12-01T00:00:00Z"), at("2026-12-02T00:00:00Z"));
        let cost = |row| part(row, since, now, now).map(|part| (part.amount.unwrap().1, part.at_least));
        assert_eq!(cost(row("2026-12-01T06:00:00Z", Some("2026-12-01T06:00:00Z"))), Some((600_000, false)));
        assert_eq!(cost(row("2026-12-01T23:59:00Z", None)), Some((2_400_000, false)), "it runs");
        assert_eq!(cost(row("2026-12-01T12:00:00Z", None)), Some((1_200_000, true)), "nobody knows since noon");
        assert_eq!(cost(row("2026-11-30T21:00:00Z", Some("2026-11-30T21:00:00Z"))), None);
    }
}
